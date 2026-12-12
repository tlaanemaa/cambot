import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config.js';
import {
  buildGo2RtcConfig,
  Go2RtcManager,
  parseGo2RtcStreamStats,
} from '../media/go2rtcManager.js';

function createFakeChildProcess() {
  const proc = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    killed: boolean;
    exitCode: number | null;
    kill: ReturnType<typeof vi.fn>;
  };
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.killed = false;
  proc.exitCode = null;
  proc.kill = vi.fn((signal?: NodeJS.Signals) => {
    proc.killed = true;
    proc.exitCode = 0;
    queueMicrotask(() => {
      proc.emit('exit', 0, signal ?? 'SIGTERM');
    });
    return true;
  });
  return proc;
}

describe('buildGo2RtcConfig', () => {
  it('generates YAML with loopback api, webrtc listen, and hostIp candidate when set', () => {
    const yaml = buildGo2RtcConfig({
      go2rtcPort: 1984,
      webrtcPort: 8555,
      hostIp: '192.168.1.100',
    });

    expect(yaml).toContain('api:');
    expect(yaml).toContain('  listen: "127.0.0.1:1984"');
    expect(yaml).toContain('webrtc:');
    expect(yaml).toContain('  listen: ":8555"');
    expect(yaml).toContain('  candidates:');
    expect(yaml).toContain('    - "192.168.1.100:8555"');
  });

  it('omits static IP candidate when hostIp is undefined', () => {
    const yaml = buildGo2RtcConfig({
      go2rtcPort: 1984,
      webrtcPort: 8555,
      hostIp: undefined,
    });

    expect(yaml).toContain('api:');
    expect(yaml).toContain('  listen: "127.0.0.1:1984"');
    expect(yaml).toContain('webrtc:');
    expect(yaml).toContain('  listen: ":8555"');
    expect(yaml).not.toContain('candidates:');
  });
});

describe('parseGo2RtcStreamStats', () => {
  it('sums video and audio bytes separately across decoupled producers', () => {
    const payload = {
      cambot: {
        producers: [
          {
            medias: ['video, sendonly, H264'],
            receivers: [{ bytes: 123456, codec: { codec_type: 'video' } }],
          },
          {
            medias: ['audio, sendonly, OPUS'],
            receivers: [{ bytes: 9876, codec: { codec_type: 'audio' } }],
          },
        ],
        consumers: [],
      },
    };

    expect(parseGo2RtcStreamStats(payload, 'cambot')).toEqual({
      active: true,
      videoBytes: 123456,
      audioBytes: 9876,
      producerCount: 2,
    });
  });

  it('returns inactive zero stats when stream is missing or has empty producers', () => {
    expect(parseGo2RtcStreamStats({}, 'cambot')).toEqual({
      active: false,
      videoBytes: 0,
      audioBytes: 0,
      producerCount: 0,
    });

    expect(parseGo2RtcStreamStats({ cambot: { producers: [] } }, 'cambot')).toEqual({
      active: false,
      videoBytes: 0,
      audioBytes: 0,
      producerCount: 0,
    });

    expect(parseGo2RtcStreamStats({ cambot: { producers: null } }, 'cambot')).toEqual({
      active: false,
      videoBytes: 0,
      audioBytes: 0,
      producerCount: 0,
    });

    expect(parseGo2RtcStreamStats(null, 'cambot')).toEqual({
      active: false,
      videoBytes: 0,
      audioBytes: 0,
      producerCount: 0,
    });
  });

  it('infers video and audio kinds from codec_name or producer medias when codec_type is absent', () => {
    const payload = {
      cambot: {
        producers: [
          {
            medias: ['video, sendonly, H264'],
            receivers: [{ bytes: 5000, codec: { codec_name: 'H264' } }],
          },
          {
            medias: ['audio, sendonly, OPUS'],
            receivers: [{ bytes: 1200 }],
          },
        ],
      },
    };

    expect(parseGo2RtcStreamStats(payload, 'cambot')).toEqual({
      active: true,
      videoBytes: 5000,
      audioBytes: 1200,
      producerCount: 2,
    });
  });
});

describe('Go2RtcManager', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(
      tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  it('exposes base URL and replaces stream sources via DELETE (tolerating 404) then PUT', async () => {
    const cfg = loadConfig({ GO2RTC_PORT: '1984' });
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    const manager = new Go2RtcManager(cfg, { fetchFn });
    expect(manager.getBaseUrl()).toBe('http://127.0.0.1:1984');

    await manager.setStreamSources('cambot', ['exec:v', 'exec:a']);

    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(fetchFn).toHaveBeenNthCalledWith(
      1,
      'http://127.0.0.1:1984/api/streams?src=cambot',
      { method: 'DELETE' },
    );
    expect(fetchFn).toHaveBeenNthCalledWith(
      2,
      'http://127.0.0.1:1984/api/streams?name=cambot&src=exec%3Av&src=exec%3Aa',
      { method: 'PUT' },
    );
  });

  it('deletes a stream via DELETE /api/streams?src=<name>', async () => {
    const cfg = loadConfig({ GO2RTC_PORT: '1984' });
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    const manager = new Go2RtcManager(cfg, { fetchFn });
    await manager.deleteStream('cambot');

    expect(fetchFn).toHaveBeenCalledWith(
      'http://127.0.0.1:1984/api/streams?src=cambot',
      { method: 'DELETE' },
    );
  });

  it('fetches stream stats via GET /api/streams', async () => {
    const cfg = loadConfig({ GO2RTC_PORT: '1984' });
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          cambot: {
            producers: [
              {
                medias: ['video, sendonly, H264'],
                receivers: [{ bytes: 4200, codec: { codec_type: 'video' } }],
              },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const manager = new Go2RtcManager(cfg, { fetchFn });
    const stats = await manager.getStreamStats('cambot');

    expect(fetchFn).toHaveBeenCalledWith('http://127.0.0.1:1984/api/streams');
    expect(stats).toEqual({
      active: true,
      videoBytes: 4200,
      audioBytes: 0,
      producerCount: 1,
    });
  });

  it('grabSnapshotJpeg returns JPEG Buffer and throws on non-2xx or empty body', async () => {
    const cfg = loadConfig({ GO2RTC_PORT: '1984' });
    const jpegBytes = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]);
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(jpegBytes, { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 502 }))
      .mockResolvedValueOnce(new Response(new Uint8Array(0), { status: 200 }));

    const manager = new Go2RtcManager(cfg, { fetchFn });

    const buf = await manager.grabSnapshotJpeg('cambot');
    expect(fetchFn).toHaveBeenNthCalledWith(
      1,
      'http://127.0.0.1:1984/api/frame.jpeg?src=cambot',
    );
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(buf).toEqual(Buffer.from(jpegBytes));

    await expect(manager.grabSnapshotJpeg('cambot')).rejects.toThrow(/502/);
    await expect(manager.grabSnapshotJpeg('cambot')).rejects.toThrow(/empty/i);
  });

  it('writes config, spawns go2rtc, polls /api, auto-restarts on unexpected exit, and stops cleanly', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cambot-go2rtc-'));
    tempDirs.push(dataDir);

    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });

    const yieldUntil = async (predicate: () => boolean) => {
      for (let i = 0; i < 200 && !predicate(); i += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (!predicate()) {
        throw new Error('Timed out waiting for async condition');
      }
    };

    const cfg = loadConfig({
      DATA_DIR: dataDir,
      GO2RTC_PATH: '/usr/local/bin/go2rtc',
      GO2RTC_PORT: '1984',
      WEBRTC_PORT: '8555',
      HOST_IP: '192.168.1.100',
    });

    const proc1 = createFakeChildProcess();
    const proc2 = createFakeChildProcess();
    const spawnFn = vi
      .fn()
      .mockReturnValueOnce(proc1)
      .mockReturnValueOnce(proc2);

    const fetchFn = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockResolvedValue(new Response('{}', { status: 200 }));

    const manager = new Go2RtcManager(cfg, {
      fetchFn,
      spawnFn: spawnFn as unknown as typeof import('node:child_process').spawn,
    });

    const startPromise = manager.start();
    await yieldUntil(() => fetchFn.mock.calls.length >= 1);
    await vi.advanceTimersByTimeAsync(200);
    await startPromise;

    const expectedYamlPath = path.join(dataDir, 'go2rtc.yaml');
    const writtenYaml = await fs.readFile(expectedYamlPath, 'utf8');
    expect(writtenYaml).toContain('127.0.0.1:1984');
    expect(writtenYaml).toContain('192.168.1.100:8555');
    expect(spawnFn).toHaveBeenCalledWith(
      '/usr/local/bin/go2rtc',
      ['-config', expectedYamlPath],
      expect.objectContaining({ stdio: ['ignore', 'pipe', 'pipe'] }),
    );

    // Unexpected crash triggers a single bounded restart after 2s
    proc1.emit('exit', 1, null);
    expect(spawnFn).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2100);
    await yieldUntil(() => spawnFn.mock.calls.length >= 2);
    expect(spawnFn).toHaveBeenCalledTimes(2);

    await manager.stop();
    expect(proc2.kill).toHaveBeenCalledWith('SIGTERM');

    // No further restarts after stop()
    await vi.advanceTimersByTimeAsync(5000);
    expect(spawnFn).toHaveBeenCalledTimes(2);
  });

  it('rejects start() early if go2rtc exits before becoming ready', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cambot-go2rtc-exit-'));
    tempDirs.push(dataDir);

    const cfg = loadConfig({ DATA_DIR: dataDir, GO2RTC_PORT: '1984' });
    const proc = createFakeChildProcess();
    const spawnFn = vi.fn().mockReturnValueOnce(proc);
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => {
      proc.emit('exit', 1, null);
      throw new Error('ECONNREFUSED');
    });

    const manager = new Go2RtcManager(cfg, {
      fetchFn,
      spawnFn: spawnFn as unknown as typeof import('node:child_process').spawn,
      readyPollIntervalMs: 10,
      readyTimeoutMs: 500,
    });

    await expect(manager.start()).rejects.toThrow(/exited before becoming ready/);
  });

  it('throws on non-404 HTTP errors from stream endpoints', async () => {
    const cfg = loadConfig({ GO2RTC_PORT: '1984' });
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 502 }));

    const manager = new Go2RtcManager(cfg, { fetchFn });

    await expect(manager.deleteStream('cambot')).rejects.toThrow(/500/);
    await expect(manager.setStreamSources('cambot', ['exec:v'])).rejects.toThrow(/503/);
    await expect(manager.getStreamStats('cambot')).rejects.toThrow(/502/);
  });
});
