import type { ChildProcess, spawn } from 'node:child_process';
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
  parseExecSourceCommand,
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
  it('generates YAML with loopback api, loopback rtsp, webrtc listen, and hostIp candidate when set', () => {
    const yaml = buildGo2RtcConfig({
      go2rtcPort: 1984,
      webrtcPort: 8555,
      hostIp: '192.168.1.100',
    });

    expect(yaml).toContain('api:');
    expect(yaml).toContain('  listen: "127.0.0.1:1984"');
    expect(yaml).toContain('rtsp:');
    expect(yaml).toContain('  listen: "127.0.0.1:8554"');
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
    expect(yaml).toContain('rtsp:');
    expect(yaml).toContain('  listen: "127.0.0.1:8554"');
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

  it('ignores self-referential ffmpeg MJPEG transcode producers so they never double-count or mask primary stalls', () => {
    const withPrimary = {
      cambot: {
        producers: [
          {
            url: 'exec:ffmpeg -i /dev/video0 -c:v h264_v4l2m2m -f rtsp {output}',
            medias: ['video, sendonly, H264'],
            receivers: [{ bytes: 25000, codec: { codec_type: 'video' } }],
          },
          {
            url: 'ffmpeg:cambot#video=mjpeg',
            medias: ['video, sendonly, JPEG'],
            receivers: [{ bytes: 999999, codec: { codec_type: 'video' } }],
          },
        ],
      },
    };

    expect(parseGo2RtcStreamStats(withPrimary, 'cambot')).toEqual({
      active: true,
      videoBytes: 25000,
      audioBytes: 0,
      producerCount: 1,
    });

    const onlyTranscode = {
      cambot: {
        producers: [
          {
            url: 'ffmpeg:cambot#video=mjpeg',
            medias: ['video, sendonly, JPEG'],
            receivers: [{ bytes: 8888, codec: { codec_type: 'video' } }],
          },
        ],
      },
    };

    expect(parseGo2RtcStreamStats(onlyTranscode, 'cambot')).toEqual({
      active: false,
      videoBytes: 0,
      audioBytes: 0,
      producerCount: 0,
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

  it('registers non-exec sources via DELETE + PUT and spawns exec: producers directly pushing RTSP TCP', async () => {
    const cfg = loadConfig({ GO2RTC_PORT: '1984' });
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    const spawnedProcs: ReturnType<typeof createFakeChildProcess>[] = [];
    const spawnFn = vi.fn(() => {
      const proc = createFakeChildProcess();
      spawnedProcs.push(proc);
      return proc as unknown as ChildProcess;
    }) as unknown as typeof spawn;

    const manager = new Go2RtcManager(cfg, { fetchFn, spawnFn, stopTimeoutMs: 50 });
    expect(manager.getBaseUrl()).toBe('http://127.0.0.1:1984');

    await manager.setStreamSources('cambot', [
      'exec:ffmpeg -f dshow -i "video=Logitech Webcam C930e" -f rtsp {output}',
      'exec:ffmpeg -f dshow -i "audio=Mic" -f rtsp {output}',
      'ffmpeg:cambot#video=mjpeg',
    ]);

    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(fetchFn).toHaveBeenNthCalledWith(
      1,
      'http://127.0.0.1:1984/api/streams?src=cambot',
      expect.objectContaining({
        method: 'DELETE',
        signal: expect.any(AbortSignal),
      }),
    );
    expect(fetchFn).toHaveBeenNthCalledWith(
      2,
      'http://127.0.0.1:1984/api/streams?name=cambot&src=ffmpeg%3Acambot%23video%3Dmjpeg',
      expect.objectContaining({
        method: 'PUT',
        signal: expect.any(AbortSignal),
      }),
    );
    expect(fetchFn).toHaveBeenNthCalledWith(
      3,
      'http://127.0.0.1:1984/api/streams?name=cambot_mjpeg&src=ffmpeg%3Acambot%23video%3Dmjpeg',
      expect.objectContaining({
        method: 'PUT',
        signal: expect.any(AbortSignal),
      }),
    );
    expect(spawnFn).toHaveBeenCalledTimes(2);
    expect(spawnFn).toHaveBeenNthCalledWith(
      1,
      'ffmpeg',
      [
        '-f',
        'dshow',
        '-i',
        'video=Logitech Webcam C930e',
        '-f',
        'rtsp',
        '-rtsp_transport',
        'tcp',
        'rtsp://127.0.0.1:8554/cambot',
      ],
      expect.objectContaining({ stdio: ['ignore', 'pipe', 'pipe'] }),
    );
    expect(parseExecSourceCommand('exec:ffmpeg -i "a b" -f rtsp {output}', 'rtsp://127.0.0.1:8554/cambot')).toEqual({
      cmd: 'ffmpeg',
      args: ['-i', 'a b', '-f', 'rtsp', '-rtsp_transport', 'tcp', 'rtsp://127.0.0.1:8554/cambot'],
    });

    await manager.deleteStream('cambot');
    expect(spawnedProcs[0].kill).toHaveBeenCalled();
    expect(spawnedProcs[1].kill).toHaveBeenCalled();
  });

  it('deletes a stream via DELETE /api/streams?src=<name> with timeout signal', async () => {
    const cfg = loadConfig({ GO2RTC_PORT: '1984' });
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    const manager = new Go2RtcManager(cfg, { fetchFn });
    await manager.deleteStream('cambot');

    expect(fetchFn).toHaveBeenCalledWith(
      'http://127.0.0.1:1984/api/streams?src=cambot',
      expect.objectContaining({
        method: 'DELETE',
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it('tolerates go2rtc v1.9.9 HTTP 400 "yaml: path not exist" on deleteStream', async () => {
    const cfg = loadConfig({ GO2RTC_PORT: '1984' });
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('yaml: path not exist\n', { status: 400 }));

    const manager = new Go2RtcManager(cfg, { fetchFn });
    await expect(manager.deleteStream('cambot')).resolves.toBeUndefined();
  });

  it('fetches stream stats via GET /api/streams with timeout signal', async () => {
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

    expect(fetchFn).toHaveBeenCalledWith(
      'http://127.0.0.1:1984/api/streams',
      expect.objectContaining({
        signal: expect.any(AbortSignal),
      }),
    );
    expect(stats).toEqual({
      active: true,
      videoBytes: 4200,
      audioBytes: 0,
      producerCount: 1,
    });
  });

  it('grabSnapshotJpeg returns JPEG Buffer with timeout signal and throws on non-2xx or empty body', async () => {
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
      'http://127.0.0.1:1984/api/frame.jpeg?src=cambot_mjpeg',
      expect.objectContaining({
        signal: expect.any(AbortSignal),
      }),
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
    expect(writtenYaml).toContain('127.0.0.1:8554');
    expect(writtenYaml).toContain('192.168.1.100:8555');
    expect(fetchFn).toHaveBeenCalledWith(
      'http://127.0.0.1:1984/api',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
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
    await expect(manager.setStreamSources('cambot', ['ffmpeg:cambot#video=mjpeg'])).rejects.toThrow(/503/);
    await expect(manager.getStreamStats('cambot')).rejects.toThrow(/502/);
  });

  it('handles stop() during in-flight start() cleanly leaving running === false', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cambot-go2rtc-race-'));
    tempDirs.push(dataDir);

    const cfg = loadConfig({ DATA_DIR: dataDir, GO2RTC_PORT: '1984' });
    const proc = createFakeChildProcess();
    const spawnFn = vi.fn().mockReturnValue(proc);

    let resolveProbe!: (res: Response) => void;
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveProbe = resolve;
        }),
    );

    const manager = new Go2RtcManager(cfg, {
      fetchFn,
      spawnFn: spawnFn as unknown as typeof import('node:child_process').spawn,
    });

    const startPromise = manager.start();
    await vi.waitFor(() => {
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    const stopPromise = manager.stop();
    // Simulate ready probe resolving right as stop() was called
    resolveProbe(new Response('{}', { status: 200 }));

    await stopPromise;
    await expect(startPromise).resolves.toBeUndefined();
    expect(manager.isRunning()).toBe(false);
    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('retries failed restart attempts with bounded exponential backoff (2s -> 5s -> 15s -> 30s)', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cambot-go2rtc-backoff-'));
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

    const cfg = loadConfig({ DATA_DIR: dataDir, GO2RTC_PORT: '1984' });
    const procs = Array.from({ length: 6 }, () => createFakeChildProcess());
    const spawnFn = vi.fn();
    for (const p of procs) {
      spawnFn.mockReturnValueOnce(p);
    }

    let probeCall = 0;
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => {
      probeCall += 1;
      // Initial start (call 1) and final recovery (call 6) succeed; calls 2-5 fail via early child exit
      if (probeCall === 1 || probeCall >= 6) {
        return new Response('{}', { status: 200 });
      }
      const failedProc = procs[probeCall - 1];
      failedProc.exitCode = 1;
      failedProc.emit('exit', 1, null);
      throw new Error('ECONNREFUSED');
    });

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const manager = new Go2RtcManager(cfg, {
      fetchFn,
      spawnFn: spawnFn as unknown as typeof import('node:child_process').spawn,
    });

    const startPromise = manager.start();
    await yieldUntil(() => fetchFn.mock.calls.length >= 1);
    await startPromise;
    expect(manager.isRunning()).toBe(true);

    // Crash initial process -> schedules 1st restart at 2s
    procs[0].emit('exit', 1, null);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(spawnFn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await yieldUntil(() => spawnFn.mock.calls.length === 2);
    await yieldUntil(() =>
      errorSpy.mock.calls.filter((c) => String(c[0]).includes('restart failed')).length === 1,
    );
    expect(vi.getTimerCount()).toBe(1);
    expect(manager.isRunning()).toBe(true);

    // 2nd attempt scheduled at 5s
    await vi.advanceTimersByTimeAsync(4_999);
    expect(spawnFn).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await yieldUntil(() => spawnFn.mock.calls.length === 3);
    await yieldUntil(() =>
      errorSpy.mock.calls.filter((c) => String(c[0]).includes('restart failed')).length === 2,
    );
    expect(vi.getTimerCount()).toBe(1);

    // 3rd attempt scheduled at 15s
    await vi.advanceTimersByTimeAsync(14_999);
    expect(spawnFn).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    await yieldUntil(() => spawnFn.mock.calls.length === 4);
    await yieldUntil(() =>
      errorSpy.mock.calls.filter((c) => String(c[0]).includes('restart failed')).length === 3,
    );
    expect(vi.getTimerCount()).toBe(1);

    // 4th attempt scheduled at 30s (cap)
    await vi.advanceTimersByTimeAsync(29_999);
    expect(spawnFn).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    await yieldUntil(() => spawnFn.mock.calls.length === 5);
    await yieldUntil(() =>
      errorSpy.mock.calls.filter((c) => String(c[0]).includes('restart failed')).length === 4,
    );
    expect(vi.getTimerCount()).toBe(1);

    // 5th attempt stays capped at 30s and succeeds
    await vi.advanceTimersByTimeAsync(29_999);
    expect(spawnFn).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(1);
    await yieldUntil(() => spawnFn.mock.calls.length === 6);
    await yieldUntil(() => fetchFn.mock.calls.length >= 6);
    await yieldUntil(() => vi.getTimerCount() === 0);
    expect(manager.isRunning()).toBe(true);

    errorSpy.mockRestore();
    await manager.stop();
  });
});
