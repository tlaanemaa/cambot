import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { SnapshotRecord } from '@cambot/shared';
import { atomicWriteFile } from './atomicWrite.js';

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{8,64}$/;
const STANDALONE_MARKERS = new Set([0x01, 0xd8]); // TEM, SOI
const SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2]); // SOF0, SOF1, SOF2

export interface SnapshotStoreOptions {
  maxSnapshots: number;
  maxSnapshotMb: number;
}

/**
 * Extracts image width and height from JPEG SOF0/SOF1/SOF2 markers.
 * Returns zero dimensions for non-JPEG or unparseable buffers.
 */
export function parseJpegDimensions(buf: Buffer): { width: number; height: number } {
  if (!Buffer.isBuffer(buf) || buf.length < 4) {
    return { width: 0, height: 0 };
  }

  // Must begin with JPEG SOI marker (0xFF 0xD8).
  if (buf[0] !== 0xff || buf[1] !== 0xd8) {
    return { width: 0, height: 0 };
  }

  let offset = 2;
  while (offset + 1 < buf.length) {
    if (buf[offset] !== 0xff) {
      return { width: 0, height: 0 };
    }

    while (offset < buf.length && buf[offset] === 0xff) {
      offset++;
    }
    if (offset >= buf.length) {
      break;
    }

    const marker = buf[offset++];
    if (marker === 0x00) {
      continue;
    }

    // Skip standalone markers that carry no length field.
    if (STANDALONE_MARKERS.has(marker) || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }

    // Stop at EOI or SOS (frame header always precedes scan data).
    if (marker === 0xd9 || marker === 0xda) {
      break;
    }

    if (offset + 2 > buf.length) {
      break;
    }

    const segmentLength = buf.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > buf.length) {
      break;
    }

    if (SOF_MARKERS.has(marker)) {
      if (segmentLength < 7) {
        return { width: 0, height: 0 };
      }
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      return { width, height };
    }

    offset += segmentLength;
  }

  return { width: 0, height: 0 };
}

function isValidSnapshotId(id: string): boolean {
  return typeof id === 'string' && SAFE_ID_REGEX.test(id);
}

function isValidSnapshotRecord(raw: unknown): raw is SnapshotRecord {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return false;
  }
  const rec = raw as Record<string, unknown>;
  return (
    typeof rec.id === 'string' &&
    isValidSnapshotId(rec.id) &&
    rec.filename === `${rec.id}.jpg` &&
    typeof rec.createdAt === 'string' &&
    typeof rec.width === 'number' &&
    Number.isFinite(rec.width) &&
    rec.width >= 0 &&
    typeof rec.height === 'number' &&
    Number.isFinite(rec.height) &&
    rec.height >= 0 &&
    typeof rec.sizeBytes === 'number' &&
    Number.isFinite(rec.sizeBytes) &&
    rec.sizeBytes >= 0
  );
}

/**
 * Stores JPEG snapshots on disk with strict ID validation, index persistence,
 * corrupt-index recovery, and count/byte cap pruning.
 */
export class SnapshotStore {
  private readonly snapshotsDir: string;
  private readonly indexPath: string;
  private readonly maxSnapshots: number;
  private readonly maxBytes: number;
  private records: SnapshotRecord[] = [];
  private queue: Promise<void> = Promise.resolve();

  constructor(dataDir: string, options: SnapshotStoreOptions) {
    this.snapshotsDir = path.resolve(dataDir, 'snapshots');
    this.indexPath = path.join(this.snapshotsDir, 'index.json');
    this.maxSnapshots = Math.max(1, Math.floor(options.maxSnapshots));
    this.maxBytes = Math.max(0, Math.floor(options.maxSnapshotMb * 1024 * 1024));
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private resolveSnapshotPath(id: string): string | null {
    if (!isValidSnapshotId(id)) {
      return null;
    }
    const candidate = path.resolve(this.snapshotsDir, `${id}.jpg`);
    const relative = path.relative(this.snapshotsDir, candidate);
    if (
      relative === '' ||
      relative.startsWith('..') ||
      path.isAbsolute(relative) ||
      relative.includes(path.sep)
    ) {
      return null;
    }
    return candidate;
  }

  private async persistIndex(): Promise<void> {
    await atomicWriteFile(this.indexPath, JSON.stringify(this.records, null, 2));
  }

  private async generateUniqueId(): Promise<string> {
    const timestamp = new Date()
      .toISOString()
      .replace(/[-:.]/g, '')
      .replace('Z', '');
    for (let attempt = 0; attempt < 10; attempt++) {
      const id = `${timestamp}_${crypto.randomBytes(4).toString('hex')}`;
      const existing = this.records.some((r) => r.id === id);
      if (existing) {
        continue;
      }
      const filePath = this.resolveSnapshotPath(id);
      if (!filePath) {
        continue;
      }
      try {
        await fs.access(filePath);
      } catch {
        return id;
      }
    }
    return `snap_${crypto.randomBytes(8).toString('hex')}`;
  }

  private async pruneOverflow(): Promise<void> {
    let totalBytes = this.records.reduce((sum, r) => sum + r.sizeBytes, 0);

    while (
      this.records.length > this.maxSnapshots ||
      (this.records.length > 1 && totalBytes > this.maxBytes)
    ) {
      const removed = this.records.pop();
      if (!removed) {
        break;
      }
      totalBytes -= removed.sizeBytes;
      const filePath = this.resolveSnapshotPath(removed.id);
      if (filePath) {
        await fs.unlink(filePath).catch(() => undefined);
      }
    }
  }

  private async rebuildFromDisk(): Promise<SnapshotRecord[]> {
    const entries = await fs.readdir(this.snapshotsDir, { withFileTypes: true });
    const rebuilt: Array<{ record: SnapshotRecord; mtimeMs: number }> = [];

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.jpg')) {
        continue;
      }
      const id = entry.name.slice(0, -4);
      const filePath = this.resolveSnapshotPath(id);
      if (!filePath) {
        continue;
      }

      try {
        const [buf, stat] = await Promise.all([
          fs.readFile(filePath),
          fs.stat(filePath),
        ]);
        const { width, height } = parseJpegDimensions(buf);
        rebuilt.push({
          mtimeMs: stat.mtimeMs,
          record: {
            id,
            filename: `${id}.jpg`,
            createdAt: new Date(stat.mtimeMs).toISOString(),
            width,
            height,
            sizeBytes: buf.length,
          },
        });
      } catch {
        // Skip unreadable files during recovery.
      }
    }

    rebuilt.sort((a, b) => b.mtimeMs - a.mtimeMs || b.record.id.localeCompare(a.record.id));
    return rebuilt.map((item) => item.record);
  }

  async init(): Promise<void> {
    return this.enqueue(async () => {
      await fs.mkdir(this.snapshotsDir, { recursive: true });

      let loadedFromIndex = false;
      try {
        const raw = await fs.readFile(this.indexPath, 'utf8');
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          const validRecords: SnapshotRecord[] = [];
          for (const item of parsed) {
            if (!isValidSnapshotRecord(item)) {
              continue;
            }
            const filePath = this.resolveSnapshotPath(item.id);
            if (!filePath) {
              continue;
            }
            try {
              await fs.access(filePath);
              validRecords.push({ ...item });
            } catch {
              // Drop orphaned index entry whose file is missing.
            }
          }
          this.records = validRecords;
          loadedFromIndex = true;
        }
      } catch {
        loadedFromIndex = false;
      }

      if (!loadedFromIndex) {
        this.records = await this.rebuildFromDisk();
        await this.pruneOverflow();
        await this.persistIndex();
        return;
      }

      const prevCount = this.records.length;
      await this.pruneOverflow();
      if (this.records.length !== prevCount) {
        await this.persistIndex();
      }
    });
  }

  async save(jpeg: Buffer): Promise<SnapshotRecord> {
    return this.enqueue(async () => {
      await fs.mkdir(this.snapshotsDir, { recursive: true });

      const id = await this.generateUniqueId();
      const filePath = this.resolveSnapshotPath(id);
      if (!filePath) {
        throw new Error('Generated invalid snapshot path');
      }

      await atomicWriteFile(filePath, jpeg);

      const { width, height } = parseJpegDimensions(jpeg);
      const record: SnapshotRecord = {
        id,
        filename: `${id}.jpg`,
        createdAt: new Date().toISOString(),
        width,
        height,
        sizeBytes: jpeg.length,
      };

      this.records.unshift(record);
      await this.pruneOverflow();
      await this.persistIndex();

      return { ...record };
    });
  }

  list(): SnapshotRecord[] {
    return this.records.map((r) => ({ ...r }));
  }

  get(id: string): SnapshotRecord | null {
    if (!isValidSnapshotId(id)) {
      return null;
    }
    const found = this.records.find((r) => r.id === id);
    return found ? { ...found } : null;
  }

  getFilePath(id: string): string | null {
    const resolved = this.resolveSnapshotPath(id);
    if (!resolved) {
      return null;
    }
    if (!this.records.some((r) => r.id === id)) {
      return null;
    }
    return resolved;
  }

  async delete(id: string): Promise<boolean> {
    return this.enqueue(async () => {
      const resolved = this.resolveSnapshotPath(id);
      if (!resolved) {
        return false;
      }

      const idx = this.records.findIndex((r) => r.id === id);
      if (idx === -1) {
        return false;
      }

      this.records.splice(idx, 1);
      await fs.unlink(resolved).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') {
          throw err;
        }
      });
      await this.persistIndex();
      return true;
    });
  }
}
