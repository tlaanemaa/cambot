import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseJpegDimensions, SnapshotStore } from '../state/snapshotStore.js';

function createTestJpeg(width: number, height: number, totalSize?: number): Buffer {
  // Minimal JPEG: SOI (FF D8) + APP0 (FF E0, len 4, 'J','F') + SOF0 (FF C0, len 11) + EOI (FF D9)
  const header = Buffer.from([
    0xff, 0xd8, // SOI
    0xff, 0xc0, // SOF0
    0x00, 0x0b, // length = 11
    0x08, // precision = 8 bits
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x01, // 1 component
    0x01,
    0x11,
    0x00,
    0xff, 0xd9, // EOI
  ]);

  if (totalSize === undefined || totalSize <= header.length) {
    return header;
  }

  // Pad with a COM (FF FE) segment before SOF0 or trailing bytes after EOI
  const padded = Buffer.alloc(totalSize, 0x00);
  header.copy(padded, 0);
  return padded;
}

describe('parseJpegDimensions', () => {
  it('extracts width and height from SOF0 marker', () => {
    const buf = createTestJpeg(640, 360);
    expect(parseJpegDimensions(buf)).toEqual({ width: 640, height: 360 });
  });

  it('skips preceding APP0 and RST markers to read SOF2 dimensions', () => {
    const buf = Buffer.from([
      0xff, 0xd8, // SOI
      0xff, 0xe0, 0x00, 0x06, 0x4a, 0x46, 0x49, 0x46, // APP0 len=6
      0xff, 0xd0, // RST0 (standalone)
      0xff, 0xff, 0xc2, // SOF2 with 0xFF fill byte
      0x00, 0x0b, // length = 11
      0x08,
      0x04, 0x38, // height = 1080
      0x07, 0x80, // width = 1920
      0x01, 0x01, 0x11, 0x00,
      0xff, 0xd9, // EOI
    ]);
    expect(parseJpegDimensions(buf)).toEqual({ width: 1920, height: 1080 });
  });

  it('returns zero dimensions for non-JPEG buffers', () => {
    expect(parseJpegDimensions(Buffer.from('not a jpeg'))).toEqual({ width: 0, height: 0 });
    expect(parseJpegDimensions(Buffer.alloc(0))).toEqual({ width: 0, height: 0 });
  });
});

describe('SnapshotStore', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cambot-snap-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('saves JPEG snapshots with parsed dimensions, safe ID, and newest-first ordering', async () => {
    const store = new SnapshotStore(tempDir, { maxSnapshots: 100, maxSnapshotMb: 500 });
    await store.init();

    const jpeg1 = createTestJpeg(640, 360);
    const jpeg2 = createTestJpeg(1280, 720);

    const rec1 = await store.save(jpeg1);
    const rec2 = await store.save(jpeg2);

    expect(rec1.id).toMatch(/^[a-zA-Z0-9_-]{8,64}$/);
    expect(rec1.filename).toBe(`${rec1.id}.jpg`);
    expect(rec1.width).toBe(640);
    expect(rec1.height).toBe(360);
    expect(rec1.sizeBytes).toBe(jpeg1.length);

    expect(rec2.id).toMatch(/^[a-zA-Z0-9_-]{8,64}$/);
    expect(rec2.width).toBe(1280);
    expect(rec2.height).toBe(720);

    const list = store.list();
    expect(list.map((r) => r.id)).toEqual([rec2.id, rec1.id]);

    const filePath = store.getFilePath(rec1.id);
    expect(filePath).toBe(path.join(tempDir, 'snapshots', `${rec1.id}.jpg`));
    const diskBytes = await fs.readFile(filePath!);
    expect(diskBytes.equals(jpeg1)).toBe(true);
  });

  it('prunes oldest snapshots when exceeding maxSnapshots', async () => {
    const store = new SnapshotStore(tempDir, { maxSnapshots: 3, maxSnapshotMb: 500 });
    await store.init();

    const recs = [];
    for (let i = 0; i < 4; i++) {
      recs.push(await store.save(createTestJpeg(640, 360)));
    }

    const list = store.list();
    expect(list).toHaveLength(3);
    expect(list.map((r) => r.id)).toEqual([recs[3].id, recs[2].id, recs[1].id]);
    expect(store.get(recs[0].id)).toBeNull();
    expect(store.getFilePath(recs[0].id)).toBeNull();

    const files = await fs.readdir(path.join(tempDir, 'snapshots'));
    expect(files).not.toContain(`${recs[0].id}.jpg`);
  });

  it('prunes oldest snapshots when exceeding maxSnapshotMb while keeping the newest', async () => {
    // 0.2 MB = 209,715 bytes. Saving ~100KB buffers: 2 fit (~200KB), 3rd (~300KB) prunes oldest until <= 209,715 bytes
    const store = new SnapshotStore(tempDir, { maxSnapshots: 100, maxSnapshotMb: 0.2 });
    await store.init();

    const buf100k = createTestJpeg(640, 360, 100 * 1024);
    const r1 = await store.save(buf100k);
    const r2 = await store.save(buf100k);
    const r3 = await store.save(buf100k);

    const list = store.list();
    expect(list.map((r) => r.id)).toEqual([r3.id, r2.id]);
    expect(store.get(r1.id)).toBeNull();

    // Even if a single snapshot exceeds maxSnapshotMb, the newest snapshot is always kept
    const hugeBuf = createTestJpeg(640, 360, 250 * 1024);
    const r4 = await store.save(hugeBuf);
    expect(store.list().map((r) => r.id)).toEqual([r4.id]);
  });

  it('rejects unsafe IDs and never accesses paths outside snapshots directory', async () => {
    const store = new SnapshotStore(tempDir, { maxSnapshots: 100, maxSnapshotMb: 500 });
    await store.init();

    const rec = await store.save(createTestJpeg(640, 360));

    for (const unsafeId of ['../etc/passwd', '..\\secret', 'a/b', 'id.jpg', 'short', '']) {
      expect(store.get(unsafeId)).toBeNull();
      expect(store.getFilePath(unsafeId)).toBeNull();
      expect(await store.delete(unsafeId)).toBe(false);
    }

    expect(store.get(rec.id)).not.toBeNull();
  });

  it('deletes snapshot from disk and index, returning false for unknown IDs', async () => {
    const store = new SnapshotStore(tempDir, { maxSnapshots: 100, maxSnapshotMb: 500 });
    await store.init();

    const rec = await store.save(createTestJpeg(640, 360));
    const expectedPath = store.getFilePath(rec.id)!;

    expect(await store.delete(rec.id)).toBe(true);
    expect(store.get(rec.id)).toBeNull();
    expect(store.list()).toEqual([]);
    await expect(fs.stat(expectedPath)).rejects.toThrow();

    expect(await store.delete('missing_id_1234')).toBe(false);
  });

  it('rebuilds metadata gracefully when index.json is missing or corrupt', async () => {
    const store1 = new SnapshotStore(tempDir, { maxSnapshots: 100, maxSnapshotMb: 500 });
    await store1.init();

    const r1 = await store1.save(createTestJpeg(640, 360));
    const r2 = await store1.save(createTestJpeg(1280, 720));

    const indexPath = path.join(tempDir, 'snapshots', 'index.json');

    // Corrupt index.json
    await fs.writeFile(indexPath, '{not valid json', 'utf8');
    const store2 = new SnapshotStore(tempDir, { maxSnapshots: 100, maxSnapshotMb: 500 });
    await store2.init();

    const rebuiltFromCorrupt = store2.list();
    expect(rebuiltFromCorrupt).toHaveLength(2);
    expect(new Set(rebuiltFromCorrupt.map((r) => r.id))).toEqual(new Set([r1.id, r2.id]));
    const r2Rebuilt = store2.get(r2.id);
    expect(r2Rebuilt?.width).toBe(1280);
    expect(r2Rebuilt?.height).toBe(720);

    // Missing index.json
    await fs.unlink(indexPath);
    const store3 = new SnapshotStore(tempDir, { maxSnapshots: 100, maxSnapshotMb: 500 });
    await store3.init();

    const rebuiltFromMissing = store3.list();
    expect(rebuiltFromMissing).toHaveLength(2);
    expect(new Set(rebuiltFromMissing.map((r) => r.id))).toEqual(new Set([r1.id, r2.id]));
  });
});
