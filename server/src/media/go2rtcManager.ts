import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { AppConfig } from '../config.js';

export interface StreamStats {
  active: boolean;
  videoBytes: number;
  audioBytes: number;
  producerCount: number;
}

export interface Go2RtcManagerDeps {
  fetchFn?: typeof fetch;
  spawnFn?: typeof spawn;
  readyTimeoutMs?: number;
  readyPollIntervalMs?: number;
  restartDelayMs?: number;
  stopTimeoutMs?: number;
}

const VIDEO_CODECS = new Set([
  'H264',
  'H265',
  'HEVC',
  'VP8',
  'VP9',
  'AV1',
  'MJPEG',
  'JPEG',
  'RAW',
]);

const AUDIO_CODECS = new Set([
  'OPUS',
  'AAC',
  'MPEG4-GENERIC',
  'PCMU',
  'PCMA',
  'MP3',
  'FLAC',
  'L16',
  'PCM',
]);

function mediaKindFromMediaLines(medias: unknown): 'video' | 'audio' | null {
  if (!Array.isArray(medias)) {
    return null;
  }
  let sawVideo = false;
  let sawAudio = false;
  for (const entry of medias) {
    if (typeof entry !== 'string') {
      continue;
    }
    const lower = entry.trim().toLowerCase();
    if (lower.startsWith('video')) {
      sawVideo = true;
    } else if (lower.startsWith('audio')) {
      sawAudio = true;
    }
  }
  if (sawVideo && !sawAudio) {
    return 'video';
  }
  if (sawAudio && !sawVideo) {
    return 'audio';
  }
  return null;
}

function classifyReceiverMedia(
  receiver: Record<string, unknown>,
  medias: unknown,
  index: number,
): 'video' | 'audio' | null {
  const codec = receiver.codec;
  if (codec && typeof codec === 'object') {
    const codecRec = codec as Record<string, unknown>;
    if (typeof codecRec.codec_type === 'string') {
      const normalizedType = codecRec.codec_type.trim().toLowerCase();
      if (normalizedType === 'video' || normalizedType === 'audio') {
        return normalizedType;
      }
    }
    if (typeof codecRec.codec_name === 'string') {
      const upperName = codecRec.codec_name.trim().toUpperCase();
      if (VIDEO_CODECS.has(upperName)) {
        return 'video';
      }
      if (AUDIO_CODECS.has(upperName)) {
        return 'audio';
      }
    }
  }

  if (Array.isArray(medias) && typeof medias[index] === 'string') {
    const line = medias[index].trim().toLowerCase();
    if (line.startsWith('video')) {
      return 'video';
    }
    if (line.startsWith('audio')) {
      return 'audio';
    }
  }

  return mediaKindFromMediaLines(medias);
}

/**
 * Generates go2rtc YAML configuration with loopback API, loopback RTSP,
 * WebRTC listener, and optional static advertised candidate for LAN/VPN access.
 */
export function buildGo2RtcConfig(
  config: Pick<AppConfig, 'go2rtcPort' | 'webrtcPort' | 'hostIp'> & { ffmpegPath?: string },
): string {
  const lines = [
    'api:',
    `  listen: ${JSON.stringify(`127.0.0.1:${config.go2rtcPort}`)}`,
    '',
    'rtsp:',
    '  listen: "127.0.0.1:8554"',
    '',
    'webrtc:',
    `  listen: ${JSON.stringify(`:${config.webrtcPort}`)}`,
  ];

  const hostIp = config.hostIp?.trim();
  if (hostIp) {
    lines.push('  candidates:');
    lines.push(`    - ${JSON.stringify(`${hostIp}:${config.webrtcPort}`)}`);
  }

  const ffmpegBin = config.ffmpegPath?.trim();
  if (ffmpegBin && ffmpegBin !== 'ffmpeg') {
    lines.push('');
    lines.push('ffmpeg:');
    lines.push(`  bin: ${JSON.stringify(ffmpegBin.replace(/\\/g, '/'))}`);
  }

  lines.push('');
  lines.push('streams:');
  lines.push('  cambot: []');

  lines.push('');
  return lines.join('\n');
}

function isSelfTranscodeProducer(
  producer: Record<string, unknown>,
  streamName: string,
): boolean {
  const url = typeof producer.url === 'string' ? producer.url.trim() : '';
  if (!url) {
    return false;
  }
  return url.startsWith(`ffmpeg:${streamName}#`) || url.includes('#video=mjpeg');
}

/**
 * Extracts active state, producer count, and video/audio byte counters
 * from a go2rtc `GET /api/streams` JSON payload.
 */
export function parseGo2RtcStreamStats(
  streamsJson: unknown,
  streamName: string,
): StreamStats {
  const empty: StreamStats = {
    active: false,
    videoBytes: 0,
    audioBytes: 0,
    producerCount: 0,
  };

  if (!streamsJson || typeof streamsJson !== 'object') {
    return empty;
  }

  const streamsObj = streamsJson as Record<string, unknown>;
  if (!Object.hasOwn(streamsObj, streamName)) {
    return empty;
  }

  const streamEntry = streamsObj[streamName];
  if (!streamEntry || typeof streamEntry !== 'object') {
    return empty;
  }

  const producers = (streamEntry as Record<string, unknown>).producers;
  if (!Array.isArray(producers) || producers.length === 0) {
    return empty;
  }

  let videoBytes = 0;
  let audioBytes = 0;
  let producerCount = 0;

  for (const rawProducer of producers) {
    if (!rawProducer || typeof rawProducer !== 'object') {
      continue;
    }
    const producer = rawProducer as Record<string, unknown>;
    if (isSelfTranscodeProducer(producer, streamName)) {
      continue;
    }
    producerCount += 1;
    const receivers = producer.receivers;

    if (Array.isArray(receivers) && receivers.length > 0) {
      for (let i = 0; i < receivers.length; i += 1) {
        const rawReceiver = receivers[i];
        if (!rawReceiver || typeof rawReceiver !== 'object') {
          continue;
        }
        const receiver = rawReceiver as Record<string, unknown>;
        const bytes =
          typeof receiver.bytes === 'number' &&
          Number.isFinite(receiver.bytes) &&
          receiver.bytes >= 0
            ? receiver.bytes
            : 0;
        const kind = classifyReceiverMedia(receiver, producer.medias, i);
        if (kind === 'video') {
          videoBytes += bytes;
        } else if (kind === 'audio') {
          audioBytes += bytes;
        }
      }
    } else if (
      typeof producer.recv === 'number' &&
      Number.isFinite(producer.recv) &&
      producer.recv >= 0
    ) {
      const kind = mediaKindFromMediaLines(producer.medias);
      if (kind === 'video') {
        videoBytes += producer.recv;
      } else if (kind === 'audio') {
        audioBytes += producer.recv;
      }
    }
  }

  return {
    active: producerCount > 0,
    videoBytes,
    audioBytes,
    producerCount,
  };
}

function pipePrefixedLogs(
  stream: Readable | null,
  logFn: (line: string) => void,
  prefix = '[go2rtc]',
): void {
  if (!stream) {
    return;
  }
  let remainder = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    const combined = remainder + chunk;
    const lines = combined.split(/\r?\n/);
    remainder = lines.pop() ?? '';
    for (const line of lines) {
      if (line.trim().length > 0) {
        logFn(`${prefix} ${line}`);
      }
    }
  });
  stream.on('end', () => {
    if (remainder.trim().length > 0) {
      logFn(`${prefix} ${remainder}`);
    }
    remainder = '';
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Tokenizes a `go2rtc` `exec:` source command into `{ cmd, args }`, replacing
 * `{output}` with the local loopback RTSP publish URL (using TCP transport).
 */
export function parseExecSourceCommand(
  execSource: string,
  rtspUrl: string,
): { cmd: string; args: string[] } | null {
  if (!execSource.startsWith('exec:')) {
    return null;
  }
  const body = execSource.slice('exec:'.length).trim();
  if (!body) {
    return null;
  }

  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  if (tokens.length === 0) {
    return null;
  }

  const [cmd, ...rawArgs] = tokens;
  const hasRtspFormat = rawArgs.some(
    (arg, idx) => arg === '-f' && rawArgs[idx + 1] === 'rtsp',
  );
  const hasTransport = rawArgs.includes('-rtsp_transport');
  const args: string[] = [];
  for (const arg of rawArgs) {
    if (arg === '{output}') {
      if (hasRtspFormat && !hasTransport) {
        args.push('-rtsp_transport', 'tcp');
      }
      args.push(rtspUrl);
    } else {
      args.push(arg);
    }
  }

  return { cmd, args };
}

const RESTART_BACKOFF_MULTIPLIERS = [1, 2.5, 7.5, 15] as const;
const MAX_RESTART_DELAY_MS = 30_000;
const STREAM_CONTROL_TIMEOUT_MS = 5_000;
const SNAPSHOT_TIMEOUT_MS = 8_000;
const READY_PROBE_TIMEOUT_MS = 2_000;

/**
 * Supervises the local `go2rtc` process and exposes typed stream/snapshot REST operations.
 */
export class Go2RtcManager {
  private readonly config: AppConfig;
  private readonly fetchFn: typeof fetch;
  private readonly spawnFn: typeof spawn;
  private readonly readyTimeoutMs: number;
  private readonly readyPollIntervalMs: number;
  private readonly restartDelayMs: number;
  private readonly stopTimeoutMs: number;

  private child: ChildProcess | null = null;
  private readonly producerChildren = new Map<string, ChildProcess[]>();
  private running = false;
  private stopping = false;
  private startPromise: Promise<void> | null = null;
  private restartPromise: Promise<void> | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private restartBackoffIndex = 0;

  constructor(config: AppConfig, deps: Go2RtcManagerDeps = {}) {
    this.config = config;
    this.fetchFn = deps.fetchFn ?? globalThis.fetch;
    this.spawnFn = deps.spawnFn ?? spawn;
    this.readyTimeoutMs = deps.readyTimeoutMs ?? 5000;
    this.readyPollIntervalMs = deps.readyPollIntervalMs ?? 100;
    this.restartDelayMs = deps.restartDelayMs ?? 2000;
    this.stopTimeoutMs = deps.stopTimeoutMs ?? 3000;
  }

  getBaseUrl(): string {
    return `http://127.0.0.1:${this.config.go2rtcPort}`;
  }

  isRunning(): boolean {
    return this.running;
  }

  async start(): Promise<void> {
    if (this.running) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.stopping = false;
    this.restartBackoffIndex = 0;
    this.startPromise = this.launchAndWaitReady();
    try {
      await this.startPromise;
      if (this.stopping) {
        const lingeringChild = this.child;
        if (lingeringChild) {
          this.child = null;
          await this.terminateChild(lingeringChild);
        }
        this.running = false;
        return;
      }
      this.running = true;
    } finally {
      this.startPromise = null;
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.running = false;

    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }

    await this.stopAllProducers();

    const activeChild = this.child;
    if (activeChild) {
      this.child = null;
      await this.terminateChild(activeChild);
    }

    if (this.startPromise) {
      try {
        await this.startPromise;
      } catch {
        // Ignore startup errors when stopping
      }
    }

    if (this.restartPromise) {
      try {
        await this.restartPromise;
      } catch {
        // Ignore restart errors when stopping
      }
    }

    const leftoverChild = this.child;
    if (leftoverChild) {
      this.child = null;
      await this.terminateChild(leftoverChild);
    }
  }

  async setStreamSources(streamName: string, sources: string[]): Promise<void> {
    await this.stopStreamProducers(streamName);

    if (sources.length === 0) {
      return;
    }

    const execSources: string[] = [];
    const apiSources: string[] = [];
    for (const src of sources) {
      if (src.startsWith('exec:')) {
        execSources.push(src);
      } else {
        apiSources.push(src);
      }
    }

    if (apiSources.length > 0) {
      await this.deleteGo2RtcStream(streamName);
      const params = new URLSearchParams();
      params.set('name', streamName);
      for (const src of apiSources) {
        params.append('src', src);
      }

      const url = `${this.getBaseUrl()}/api/streams?${params.toString()}`;
      const res = await this.fetchFn(url, {
        method: 'PUT',
        signal: AbortSignal.timeout(STREAM_CONTROL_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new Error(`Failed to register go2rtc stream "${streamName}": HTTP ${res.status}`);
      }
    }

    if (execSources.length > 0) {
      // Ensure companion MJPEG/snapshot transcoder stream exists while live
      const mjpegName = `${streamName}_mjpeg`;
      const mjpegParams = new URLSearchParams({
        name: mjpegName,
        src: `ffmpeg:${streamName}#video=mjpeg`,
      });
      await this.fetchFn(`${this.getBaseUrl()}/api/streams?${mjpegParams.toString()}`, {
        method: 'PUT',
        signal: AbortSignal.timeout(STREAM_CONTROL_TIMEOUT_MS),
      }).catch(() => {});

      const rtspUrl = `rtsp://127.0.0.1:8554/${encodeURIComponent(streamName)}`;
      const spawned: ChildProcess[] = [];
      for (const execSrc of execSources) {
        const parsed = parseExecSourceCommand(execSrc, rtspUrl);
        if (!parsed) {
          continue;
        }
        const proc = this.spawnFn(parsed.cmd, parsed.args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        pipePrefixedLogs(
          proc.stdout,
          (line) => process.stdout.write(`${line}\n`),
          `[ffmpeg:${streamName}]`,
        );
        pipePrefixedLogs(
          proc.stderr,
          (line) => process.stderr.write(`${line}\n`),
          `[ffmpeg:${streamName}]`,
        );
        proc.on('error', (err) => {
          process.stderr.write(`[ffmpeg:${streamName}] spawn error: ${err.message}\n`);
        });
        spawned.push(proc);
      }
      if (spawned.length > 0) {
        this.producerChildren.set(streamName, spawned);
      }
    }
  }

  async deleteStream(streamName: string): Promise<void> {
    const hadProducers = (this.producerChildren.get(streamName)?.length ?? 0) > 0;
    await this.stopStreamProducers(streamName);

    // Pre-declared push streams (e.g. `cambot` in go2rtc.yaml) must stay registered in go2rtc
    // so subsequent RTSP publishes are accepted; tear down companion `_mjpeg` stream to stop retries while sleeping.
    if (hadProducers) {
      await this.deleteGo2RtcStream(`${streamName}_mjpeg`).catch(() => {});
      return;
    }

    await this.deleteGo2RtcStream(streamName);
  }

  private async deleteGo2RtcStream(streamName: string): Promise<void> {
    const params = new URLSearchParams({ src: streamName });
    const url = `${this.getBaseUrl()}/api/streams?${params.toString()}`;
    const res = await this.fetchFn(url, {
      method: 'DELETE',
      signal: AbortSignal.timeout(STREAM_CONTROL_TIMEOUT_MS),
    });
    if (!res.ok && res.status !== 404) {
      if (res.status === 400) {
        const body = await res.text().catch(() => '');
        if (/not exist|not found/i.test(body)) {
          return;
        }
      }
      throw new Error(`Failed to delete go2rtc stream "${streamName}": HTTP ${res.status}`);
    }
  }

  private async stopStreamProducers(streamName: string): Promise<void> {
    const procs = this.producerChildren.get(streamName);
    if (!procs || procs.length === 0) {
      return;
    }
    this.producerChildren.delete(streamName);
    await Promise.all(procs.map((proc) => this.terminateChild(proc)));
  }

  private async stopAllProducers(): Promise<void> {
    const names = [...this.producerChildren.keys()];
    await Promise.all(names.map((name) => this.stopStreamProducers(name)));
  }

  async getStreamStats(streamName: string): Promise<StreamStats> {
    const res = await this.fetchFn(`${this.getBaseUrl()}/api/streams`, {
      signal: AbortSignal.timeout(STREAM_CONTROL_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`Failed to read go2rtc streams: HTTP ${res.status}`);
    }
    const payload = await res.json();
    return parseGo2RtcStreamStats(payload, streamName);
  }

  async grabSnapshotJpeg(streamName: string): Promise<Buffer> {
    const mjpegStream = streamName.endsWith('_mjpeg') ? streamName : `${streamName}_mjpeg`;
    const params = new URLSearchParams({ src: mjpegStream });
    const url = `${this.getBaseUrl()}/api/frame.jpeg?${params.toString()}`;
    const res = await this.fetchFn(url, {
      signal: AbortSignal.timeout(SNAPSHOT_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`Failed to grab snapshot from go2rtc: HTTP ${res.status}`);
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length === 0) {
      throw new Error('Snapshot frame returned by go2rtc was empty');
    }
    return buffer;
  }

  private async launchAndWaitReady(): Promise<void> {
    await fs.mkdir(this.config.dataDir, { recursive: true });
    const configPath = path.join(this.config.dataDir, 'go2rtc.yaml');
    await fs.writeFile(configPath, buildGo2RtcConfig(this.config), 'utf8');

    if (this.stopping) {
      throw new Error('go2rtc startup cancelled');
    }

    const child = this.spawnFn(this.config.go2rtcPath, ['-config', configPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;

    pipePrefixedLogs(child.stdout, (line) => console.log(line));
    pipePrefixedLogs(child.stderr, (line) => console.error(line));

    let earlyFailure: Error | null = null;
    let ready = false;

    child.on('error', (err) => {
      console.error(`[go2rtc] process error: ${err.message}`);
      if (!ready && !earlyFailure) {
        earlyFailure = err;
      }
    });

    child.on('exit', (code, signal) => {
      if (this.child === child) {
        this.child = null;
      }

      if (!ready) {
        if (!earlyFailure && !this.stopping) {
          earlyFailure = new Error(
            `go2rtc exited before becoming ready (code=${String(code)}, signal=${String(signal)})`,
          );
        }
        return;
      }

      if (this.running && !this.stopping) {
        console.error(
          `[go2rtc] exited unexpectedly (code=${String(code)}, signal=${String(signal)}), scheduling restart in ${this.getRestartDelayMs()}ms`,
        );
        this.scheduleRestart();
      }
    });

    const deadline = Date.now() + this.readyTimeoutMs;
    while (!this.stopping && !earlyFailure) {
      try {
        const res = await this.fetchFn(`${this.getBaseUrl()}/api`, {
          signal: AbortSignal.timeout(READY_PROBE_TIMEOUT_MS),
        });
        if (res.ok) {
          ready = true;
          return;
        }
      } catch {
        // Not listening yet; keep polling until deadline
      }

      if (this.stopping || earlyFailure || Date.now() >= deadline) {
        break;
      }

      await sleep(this.readyPollIntervalMs);
    }

    if (this.child === child) {
      this.child = null;
    }
    await this.terminateChild(child);

    if (this.stopping) {
      throw new Error('go2rtc startup cancelled');
    }
    if (earlyFailure) {
      throw earlyFailure;
    }
    throw new Error(`go2rtc failed to become ready within ${this.readyTimeoutMs}ms`);
  }

  private getRestartDelayMs(): number {
    const idx = Math.min(
      this.restartBackoffIndex,
      RESTART_BACKOFF_MULTIPLIERS.length - 1,
    );
    const delay = Math.round(
      this.restartDelayMs * RESTART_BACKOFF_MULTIPLIERS[idx],
    );
    return Math.min(MAX_RESTART_DELAY_MS, delay);
  }

  private scheduleRestart(): void {
    if (this.restartTimer || !this.running || this.stopping) {
      return;
    }

    const delayMs = this.getRestartDelayMs();
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (
        !this.running ||
        this.stopping ||
        this.child ||
        this.startPromise ||
        this.restartPromise
      ) {
        return;
      }

      const attempt = this.launchAndWaitReady()
        .then(() => {
          this.restartBackoffIndex = 0;
        })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`[go2rtc] restart failed: ${msg}`);
          if (this.running && !this.stopping) {
            this.restartBackoffIndex = Math.min(
              this.restartBackoffIndex + 1,
              RESTART_BACKOFF_MULTIPLIERS.length - 1,
            );
            this.scheduleRestart();
          }
        })
        .finally(() => {
          if (this.restartPromise === attempt) {
            this.restartPromise = null;
          }
        });

      this.restartPromise = attempt;
    }, delayMs);
  }

  private async terminateChild(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.killed) {
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(killTimer);
        child.off('exit', onExit);
        resolve();
      };

      const onExit = () => finish();
      child.once('exit', onExit);

      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore if already exited
        }
        finish();
      }, this.stopTimeoutMs);

      try {
        child.kill('SIGTERM');
      } catch {
        finish();
      }
    });
  }
}
