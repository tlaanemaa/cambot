import type { ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import type {
  CameraControl,
  HostTelemetry,
  ServerWsMessage,
  SnapshotRecord,
  SystemStatusPayload,
} from '@cambot/shared';
import { type AppConfig, loadConfig } from '../config.js';
import { createServerApp } from '../http/app.js';
import { CameraController } from '../lifecycle/cameraController.js';
import { PresenceManager } from '../lifecycle/presenceManager.js';
import { MockCameraAdapter } from '../media/cameraAdapters.js';
import { Go2RtcManager } from '../media/go2rtcManager.js';
import { SnapshotStore } from '../state/snapshotStore.js';
import { StateStore } from '../state/stateStore.js';

function createTestJpeg(width = 1280, height = 720): Buffer {
  return Buffer.from([
    0xff, 0xd8, // SOI
    0xff, 0xc0, // SOF0
    0x00, 0x0b, // length = 11
    0x08, // precision
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x01,
    0x01,
    0x11,
    0x00,
    0xff, 0xd9, // EOI
  ]);
}

interface StubGo2Rtc {
  port: number;
  httpRequests: string[];
  wsRequests: string[];
  videoBytes: number;
  resetAllUpgradedSockets(): void;
  close(): Promise<void>;
}

async function startStubGo2Rtc(jpeg: Buffer): Promise<StubGo2Rtc> {
  const httpRequests: string[] = [];
  const wsRequests: string[] = [];
  const upgradeSockets = new Set<net.Socket>();
  let videoBytes = 1024;
  let streamSources: string[] = ['cambot'];

  const server = http.createServer((req, res) => {
    const reqUrl = req.url ?? '/';
    httpRequests.push(`${req.method ?? 'GET'} ${reqUrl}`);

    if (reqUrl.startsWith('/api/streams')) {
      if (req.method === 'PUT') {
        const parsed = new URL(reqUrl, 'http://127.0.0.1');
        streamSources = parsed.searchParams.getAll('src');
        res.writeHead(200).end('ok');
        return;
      }
      if (req.method === 'DELETE') {
        streamSources = [];
        res.writeHead(200).end('ok');
        return;
      }
      videoBytes += 2048;
      const body = streamSources.length > 0
        ? {
            cambot: {
              producers: [
                {
                  medias: ['video'],
                  receivers: [{ codec: { codec_type: 'video' }, bytes: videoBytes }],
                },
              ],
            },
          }
        : {};
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
      return;
    }

    if (reqUrl.startsWith('/api/frame.jpeg')) {
      res.writeHead(200, { 'Content-Type': 'image/jpeg' });
      res.end(jpeg);
      return;
    }

    if (reqUrl.startsWith('/api/stream.mjpeg')) {
      const boundaryHeader = Buffer.from(
        `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`,
      );
      const boundaryFooter = Buffer.from('\r\n--frame--\r\n');
      res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=frame' });
      res.end(Buffer.concat([boundaryHeader, jpeg, boundaryFooter]));
      return;
    }

    res.writeHead(404).end('not found');
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const reqUrl = req.url ?? '/';
    wsRequests.push(reqUrl);
    const tcpSocket = socket as net.Socket;
    upgradeSockets.add(tcpSocket);
    tcpSocket.once('close', () => {
      upgradeSockets.delete(tcpSocket);
    });
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (data) => {
        ws.send(`echo:${data.toString()}`);
      });
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;

  return {
    port: addr.port,
    httpRequests,
    wsRequests,
    get videoBytes() {
      return videoBytes;
    },
    resetAllUpgradedSockets() {
      for (const sock of upgradeSockets) {
        sock.resetAndDestroy();
      }
    },
    async close() {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

class WsMessageBuffer {
  private readonly messages: ServerWsMessage[] = [];
  private readonly waiters: Array<{
    predicate: (msg: ServerWsMessage) => boolean;
    resolve: (msg: ServerWsMessage) => void;
    reject: (err: Error) => void;
  }> = [];

  constructor(private readonly ws: WebSocket) {
    ws.on('message', (raw) => {
      const parsed = JSON.parse(raw.toString()) as ServerWsMessage;
      for (let i = 0; i < this.waiters.length; i += 1) {
        if (this.waiters[i].predicate(parsed)) {
          const [matched] = this.waiters.splice(i, 1);
          matched.resolve(parsed);
          return;
        }
      }
      this.messages.push(parsed);
    });
  }

  waitFor<T extends ServerWsMessage['type']>(
    type: T,
    predicate: (msg: Extract<ServerWsMessage, { type: T }>) => boolean = () => true,
    timeoutMs = 3000,
  ): Promise<Extract<ServerWsMessage, { type: T }>> {
    const check = (msg: ServerWsMessage): msg is Extract<ServerWsMessage, { type: T }> =>
      msg.type === type && predicate(msg as Extract<ServerWsMessage, { type: T }>);

    const existingIdx = this.messages.findIndex(check);
    if (existingIdx !== -1) {
      const [found] = this.messages.splice(existingIdx, 1);
      return Promise.resolve(found as Extract<ServerWsMessage, { type: T }>);
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === onResolve);
        if (idx !== -1) {
          this.waiters.splice(idx, 1);
        }
        reject(new Error(`Timed out waiting for WS message type "${type}"`));
      }, timeoutMs);

      const onResolve = (msg: ServerWsMessage) => {
        clearTimeout(timer);
        resolve(msg as Extract<ServerWsMessage, { type: T }>);
      };

      this.waiters.push({
        predicate: check,
        resolve: onResolve,
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
    });
  }
}

async function waitForWsOpen(ws: WebSocket): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', (err) => reject(err));
    ws.once('unexpected-response', (_req, res) => {
      reject(new Error(`HTTP ${res.statusCode ?? 0}`));
    });
  });
}

async function openRawWs(
  url: string,
  options?: WebSocket.ClientOptions,
): Promise<WebSocket> {
  const ws = new WebSocket(url, options);
  await waitForWsOpen(ws);
  return ws;
}

async function openWs(
  url: string,
  options?: WebSocket.ClientOptions,
): Promise<{
  ws: WebSocket;
  buffer: WsMessageBuffer;
}> {
  const ws = new WebSocket(url, options);
  const buffer = new WsMessageBuffer(ws);
  await waitForWsOpen(ws);
  return { ws, buffer };
}

async function closeWs(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) {
    return;
  }
  await new Promise<void>((resolve) => {
    ws.once('close', () => resolve());
    ws.close();
  });
}

describe('HTTP API, WebSocket Hub, Stream Proxy & PIN Gate', () => {
  let tempDir: string;
  let stubGo2Rtc: StubGo2Rtc;
  let testJpeg: Buffer;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cambot-http-test-'));
    testJpeg = createTestJpeg(1280, 720);
    stubGo2Rtc = await startStubGo2Rtc(testJpeg);
  });

  afterEach(async () => {
    await stubGo2Rtc.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  async function createTestHarness(
    envOverrides: Record<string, string> = {},
    opts: {
      webDistDir?: string;
      intervals?: { pingMs?: number; telemetryMs?: number };
      presenceTimeoutMs?: number;
      telemetrySampleFn?: () => Promise<HostTelemetry>;
    } = {},
  ) {
    const config: AppConfig = loadConfig({
      DATA_DIR: tempDir,
      GO2RTC_PORT: String(stubGo2Rtc.port),
      CAMERA_MODE: 'mock',
      SLEEP_GRACE_SECONDS: '1',
      ...envOverrides,
    });
    const stateStore = new StateStore(config.dataDir);
    const snapshotStore = new SnapshotStore(config.dataDir, {
      maxSnapshots: config.maxSnapshots,
      maxSnapshotMb: config.maxSnapshotMb,
    });
    await snapshotStore.init();

    const spawnFn = vi.fn(() => {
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
      proc.kill = vi.fn(() => {
        proc.killed = true;
        proc.exitCode = 0;
        queueMicrotask(() => proc.emit('exit', 0, 'SIGTERM'));
        return true;
      });
      return proc as unknown as ChildProcess;
    }) as unknown as typeof spawn;
    const go2rtc = new Go2RtcManager(config, { spawnFn, stopTimeoutMs: 50 });
    const adapter = new MockCameraAdapter(config);
    const presence = new PresenceManager({
      staleTimeoutMs: opts.presenceTimeoutMs ?? 25_000,
    });
    const controller = new CameraController({
      config,
      stateStore,
      go2rtc,
      adapter,
      timers: {
        watchdogPollMs: 60_000,
        videoStallMs: 60_000,
        audioRetryDelayMs: 60_000,
        usbResetWaitMs: 10,
        hubCycleWaitMs: 10,
        backoffMs: [50],
      },
    });
    await controller.init();

    const sampleMock = vi.fn(
      opts.telemetrySampleFn ??
        (async (): Promise<HostTelemetry> => ({
          cpuPercent: 18.4,
          cpuTempC: 48.2,
          memUsedMb: 512,
          memTotalMb: 7800,
          hostUptimeSec: 3600,
          appUptimeSec: 42,
        })),
    );

    const serverApp = createServerApp({
      config,
      controller,
      presence,
      snapshotStore,
      go2rtc,
      telemetrySampler: { sample: sampleMock },
      webDistDir: opts.webDistDir,
      intervals: opts.intervals,
    });

    await new Promise<void>((resolve) => {
      serverApp.server.listen(0, '127.0.0.1', () => resolve());
    });
    const { port } = serverApp.server.address() as AddressInfo;

    return {
      config,
      stateStore,
      snapshotStore,
      go2rtc,
      adapter,
      presence,
      controller,
      sampleMock,
      port,
      baseUrl: `http://127.0.0.1:${port}`,
      wsUrl: `ws://127.0.0.1:${port}/ws`,
      ...serverApp,
      async teardown() {
        await serverApp.close();
        await controller.shutdown();
      },
    };
  }

  it('serves health and full status payloads', async () => {
    const h = await createTestHarness();
    try {
      const health = await request(h.app).get('/api/health');
      expect(health.status).toBe(200);
      expect(health.body).toEqual({ ok: true, state: 'sleeping' });

      const status = await request(h.app).get('/api/status');
      expect(status.status).toBe(200);
      const body = status.body as SystemStatusPayload;
      expect(body).toMatchObject({
        state: 'sleeping',
        activeViewers: 0,
        totalViewers: 0,
        preset: 'balanced',
        audioStatus: 'disabled',
        cameraOff: false,
        controlsSupported: false,
        idleTimeoutMinutes: 30,
        sleepGraceSeconds: 1,
      });
    } finally {
      await h.teardown();
    }
  });

  it('toggles Camera Off and rejects stream HTTP & WS proxies with 409 without hitting go2rtc', async () => {
    const h = await createTestHarness();
    try {
      // Invalid body rejected
      const badOff = await request(h.app).post('/api/camera/off').send({ off: 'yes' });
      expect(badOff.status).toBe(400);

      // When cameraOff is false, HTTP stream proxy & WS upgrade rewrite /api/stream/* -> /api/*
      const proxiedHttp = await request(h.app).get('/api/stream/stream.mjpeg?src=cambot');
      expect(proxiedHttp.status).toBe(200);
      expect(stubGo2Rtc.httpRequests).toContain('GET /api/stream.mjpeg?src=cambot');

      const proxiedWs = await openRawWs(
        `ws://127.0.0.1:${h.port}/api/stream/ws?src=cambot`,
      );
      const echoPromise = new Promise<string>((resolve) => {
        proxiedWs.once('message', (d) => resolve(d.toString()));
      });
      proxiedWs.send('ping-webrtc');
      expect(await echoPromise).toBe('echo:ping-webrtc');
      expect(stubGo2Rtc.wsRequests).toContain('/api/ws?src=cambot');
      await closeWs(proxiedWs);

      // Flip Camera Off
      const offRes = await request(h.app).post('/api/camera/off').send({ off: true });
      expect(offRes.status).toBe(200);
      expect(offRes.body.state).toBe('off');
      expect(offRes.body.cameraOff).toBe(true);

      const httpCountBefore = stubGo2Rtc.httpRequests.length;
      const wsCountBefore = stubGo2Rtc.wsRequests.length;

      // Review Focus #5: HTTP & WS stream proxies return 409 without touching go2rtc
      const blockedHttp = await request(h.app).get('/api/stream/stream.mjpeg?src=cambot');
      expect(blockedHttp.status).toBe(409);
      expect(stubGo2Rtc.httpRequests.length).toBe(httpCountBefore);

      await expect(
        openWs(`ws://127.0.0.1:${h.port}/api/stream/ws?src=cambot`),
      ).rejects.toThrow('HTTP 409');
      expect(stubGo2Rtc.wsRequests.length).toBe(wsCountBefore);

      // Clear Camera Off
      const onRes = await request(h.app).post('/api/camera/off').send({ off: false });
      expect(onRes.status).toBe(200);
      expect(onRes.body.state).toBe('sleeping');
      expect(onRes.body.cameraOff).toBe(false);

      // Turning Camera Off blocks manualReset with 409
      await request(h.app).post('/api/camera/off').send({ off: true });
      const resetWhileOff = await request(h.app).post('/api/camera/reset');
      expect(resetWhileOff.status).toBe(409);
      await request(h.app).post('/api/camera/off').send({ off: false });
    } finally {
      await h.teardown();
    }
  });

  it('validates quality presets, camera controls, control reset, and manual reset', async () => {
    const h = await createTestHarness();
    try {
      const badPreset = await request(h.app)
        .post('/api/camera/preset')
        .send({ preset: 'ultra' });
      expect(badPreset.status).toBe(400);

      const goodPreset = await request(h.app)
        .post('/api/camera/preset')
        .send({ preset: 'crisp' });
      expect(goodPreset.status).toBe(200);
      expect(goodPreset.body.preset).toBe('crisp');

      // Modifying controls while sleeping returns 409
      const ctrlWhileSleeping = await request(h.app)
        .post('/api/camera/controls')
        .send({ id: 'zoom_absolute', value: 200 });
      expect(ctrlWhileSleeping.status).toBe(409);

      // Wake camera via presence so controls become writable
      h.presence.addViewer('v1', { visible: true, active: true });
      h.controller.onActiveViewersChanged(1, 1);
      await vi.waitFor(() => {
        expect(h.controller.getStatus().state).toBe('live');
      });

      const getCtrls = await request(h.app).get('/api/camera/controls');
      expect(getCtrls.status).toBe(200);
      expect(Array.isArray(getCtrls.body.controls)).toBe(true);
      expect(getCtrls.body.controls.length).toBeGreaterThan(0);

      // Invalid control payloads return 400
      const badCtrlType = await request(h.app)
        .post('/api/camera/controls')
        .send({ id: 'zoom_absolute', value: 'fast' });
      expect(badCtrlType.status).toBe(400);

      const missingId = await request(h.app)
        .post('/api/camera/controls')
        .send({ id: '', value: 200 });
      expect(missingId.status).toBe(400);

      const setCtrl = await request(h.app)
        .post('/api/camera/controls')
        .send({ id: 'zoom_absolute', value: 250 });
      expect(setCtrl.status).toBe(200);
      const updatedZoom = (setCtrl.body.controls as CameraControl[]).find(
        (c) => c.id === 'zoom_absolute',
      );
      expect(updatedZoom?.value).toBe(250);

      const resetCtrls = await request(h.app).post('/api/camera/controls/reset');
      expect(resetCtrls.status).toBe(200);
      const resetZoom = (resetCtrls.body.controls as CameraControl[]).find(
        (c) => c.id === 'zoom_absolute',
      );
      expect(resetZoom?.value).toBe(100);

      const resetSpy = vi.spyOn(h.controller, 'manualReset');
      const manualReset = await request(h.app).post('/api/camera/reset');
      expect(manualReset.status).toBe(200);
      expect(resetSpy).toHaveBeenCalledTimes(1);
      expect(manualReset.body.state).toBe('live');
    } finally {
      await h.teardown();
    }
  });

  it('captures, lists, serves, downloads, deletes snapshots and blocks unsafe IDs', async () => {
    const h = await createTestHarness();
    try {
      // Cannot capture while sleeping
      const sleepingSnap = await request(h.app).post('/api/snapshots');
      expect(sleepingSnap.status).toBe(409);

      // Wake camera via WebSocket client so we also assert WS snapshot broadcasts
      const { ws, buffer } = await openWs(h.wsUrl);
      await buffer.waitFor('status');
      ws.send(JSON.stringify({ type: 'hello', visible: true, active: true }));
      await buffer.waitFor('status', (m) => m.payload.state === 'live');

      const createRes = await request(h.app).post('/api/snapshots');
      expect(createRes.status).toBe(201);
      const record = createRes.body as SnapshotRecord;
      expect(record.width).toBe(1280);
      expect(record.height).toBe(720);
      expect(record.sizeBytes).toBe(testJpeg.length);
      expect(record.filename).toBe(`${record.id}.jpg`);

      const createdBroadcast = await buffer.waitFor('snapshotCreated');
      expect(createdBroadcast.payload.id).toBe(record.id);
      const listBroadcast = await buffer.waitFor(
        'snapshots',
        (m) => m.payload.length === 1,
      );
      expect(listBroadcast.payload[0].id).toBe(record.id);

      const listRes = await request(h.app).get('/api/snapshots');
      expect(listRes.status).toBe(200);
      expect(listRes.body.snapshots).toHaveLength(1);

      const viewRes = await request(h.app).get(`/api/snapshots/${record.id}`);
      expect(viewRes.status).toBe(200);
      expect(viewRes.headers['content-type']).toContain('image/jpeg');
      expect(Buffer.compare(viewRes.body as Buffer, testJpeg)).toBe(0);

      const downloadRes = await request(h.app).get(
        `/api/snapshots/${record.id}/download`,
      );
      expect(downloadRes.status).toBe(200);
      expect(downloadRes.headers['content-type']).toContain('image/jpeg');
      expect(downloadRes.headers['content-disposition']).toBe(
        `attachment; filename="${record.filename}"`,
      );
      expect(Buffer.compare(downloadRes.body as Buffer, testJpeg)).toBe(0);

      // Review Focus #5: unsafe IDs rejected with 400 or 404
      const unsafeGet = await request(h.app).get('/api/snapshots/..%2Fsecret');
      expect([400, 404]).toContain(unsafeGet.status);

      const unsafeDownload = await request(h.app).get(
        '/api/snapshots/..%2Fsecret/download',
      );
      expect([400, 404]).toContain(unsafeDownload.status);

      const unsafeDelete = await request(h.app).delete('/api/snapshots/..%2Fsecret');
      expect([400, 404]).toContain(unsafeDelete.status);

      const delRes = await request(h.app).delete(`/api/snapshots/${record.id}`);
      expect(delRes.status).toBe(204);

      const postDeleteBroadcast = await buffer.waitFor(
        'snapshots',
        (m) => m.payload.length === 0,
      );
      expect(postDeleteBroadcast.payload).toEqual([]);

      const missingAfterDel = await request(h.app).get(`/api/snapshots/${record.id}`);
      expect(missingAfterDel.status).toBe(404);

      const nonexistentGet = await request(h.app).get('/api/snapshots/nonexistent_1234');
      expect(nonexistentGet.status).toBe(404);

      await closeWs(ws);
    } finally {
      await h.teardown();
    }
  });

  it('wires /ws initial sync, hello/visibility/activity/wake, pings/eviction, telemetry, and disconnect', async () => {
    const h = await createTestHarness(
      {},
      {
        intervals: { pingMs: 35, telemetryMs: 45 },
        presenceTimeoutMs: 200,
      },
    );
    try {
      // No clients connected -> periodic telemetry should not sample unnecessarily
      await new Promise((r) => setTimeout(r, 90));
      expect(h.sampleMock).toHaveBeenCalledTimes(0);

      const { ws, buffer } = await openWs(h.wsUrl, { autoPong: false });
      const initStatus = await buffer.waitFor('status');
      const initControls = await buffer.waitFor('controls');
      const initSnapshots = await buffer.waitFor('snapshots');
      const initTelemetry = await buffer.waitFor('telemetry');

      expect(initStatus.payload.state).toBe('sleeping');
      expect(initStatus.payload.activeViewers).toBe(0);
      expect(initStatus.payload.totalViewers).toBe(1);
      expect(initControls.payload).toEqual([]);
      expect(initSnapshots.payload).toEqual([]);
      expect(initTelemetry.payload.cpuPercent).toBe(18.4);

      // Malformed WS message receives an error payload without disconnecting
      ws.send('{bad-json');
      const wsErr = await buffer.waitFor('error');
      expect(wsErr.message).toContain('Invalid JSON');

      // Sending hello wakes camera to live and broadcasts updated status & controls
      ws.send(JSON.stringify({ type: 'hello', visible: true, active: true }));
      const liveStatus = await buffer.waitFor(
        'status',
        (m) => m.payload.state === 'live',
      );
      expect(liveStatus.payload.activeViewers).toBe(1);
      const liveControls = await buffer.waitFor(
        'controls',
        (m) => m.payload.length > 0,
      );
      expect(liveControls.payload.length).toBeGreaterThan(0);

      // Keep alive with JSON pong while receiving ping + periodic telemetry
      const pingMsg = await buffer.waitFor('ping');
      expect(pingMsg.type).toBe('ping');
      ws.send(JSON.stringify({ type: 'pong' }));

      const nextTelemetry = await buffer.waitFor('telemetry');
      expect(nextTelemetry.payload.cpuTempC).toBe(48.2);

      // Backgrounding tab drops activeViewers to 0 while totalViewers remains 1
      ws.send(JSON.stringify({ type: 'visibility', visible: false }));
      const hiddenStatus = await buffer.waitFor(
        'status',
        (m) => m.payload.activeViewers === 0 && m.payload.totalViewers === 1,
      );
      expect(hiddenStatus.payload.activeViewers).toBe(0);

      // Restoring via wake restores activeViewers to 1
      ws.send(JSON.stringify({ type: 'wake' }));
      const wokenStatus = await buffer.waitFor(
        'status',
        (m) => m.payload.activeViewers === 1,
      );
      expect(wokenStatus.payload.activeViewers).toBe(1);

      // Activity idle drops activeViewers to 0; active=true restores it
      ws.send(JSON.stringify({ type: 'activity', active: false }));
      const idleStatus = await buffer.waitFor(
        'status',
        (m) => m.payload.activeViewers === 0 && m.payload.totalViewers === 1,
      );
      expect(idleStatus.payload.activeViewers).toBe(0);
      ws.send(JSON.stringify({ type: 'activity', active: true }));
      const activeAgainStatus = await buffer.waitFor(
        'status',
        (m) => m.payload.activeViewers === 1,
      );
      expect(activeAgainStatus.payload.activeViewers).toBe(1);

      // Closing socket removes viewer from PresenceManager
      await closeWs(ws);
      await vi.waitFor(() => {
        expect(h.presence.getTotalCount()).toBe(0);
        expect(h.presence.getActiveCount()).toBe(0);
      });

      // Silent socket (autoPong disabled and no JSON pong) gets evicted and terminated
      const { ws: silentWs } = await openWs(h.wsUrl, { autoPong: false });
      await new Promise<void>((resolve) => {
        silentWs.once('close', () => resolve());
      });
      expect(h.presence.getTotalCount()).toBe(0);

      // Unknown upgrade path rejected with 404
      await expect(openWs(`ws://127.0.0.1:${h.port}/unknown`)).rejects.toThrow(
        'HTTP 404',
      );
    } finally {
      await h.teardown();
    }
  });

  it('enforces optional ACCESS_PIN cookie auth on REST, stream proxy, and WS upgrades', async () => {
    const h = await createTestHarness({ ACCESS_PIN: '4321' });
    try {
      // Health & auth status remain accessible
      const health = await request(h.app).get('/api/health');
      expect(health.status).toBe(200);

      const authStatus = await request(h.app).get('/api/auth/status');
      expect(authStatus.status).toBe(200);
      expect(authStatus.body).toEqual({ authRequired: true, authenticated: false });

      // Protected REST & stream proxy return 401
      const unauthStatus = await request(h.app).get('/api/status');
      expect(unauthStatus.status).toBe(401);

      const unauthStream = await request(h.app).get('/api/stream/stream.mjpeg?src=cambot');
      expect(unauthStream.status).toBe(401);

      await expect(openWs(h.wsUrl)).rejects.toThrow('HTTP 401');
      await expect(
        openWs(`ws://127.0.0.1:${h.port}/api/stream/ws?src=cambot`),
      ).rejects.toThrow('HTTP 401');

      // Wrong PIN returns 401
      const wrongLogin = await request(h.app)
        .post('/api/auth/login')
        .send({ pin: '0000' });
      expect(wrongLogin.status).toBe(401);

      // Valid PIN issues HttpOnly, SameSite=Lax cookie with NO Secure attribute
      const goodLogin = await request(h.app)
        .post('/api/auth/login')
        .send({ pin: '4321' });
      expect(goodLogin.status).toBe(200);
      const setCookies = goodLogin.headers['set-cookie'];
      expect(Array.isArray(setCookies)).toBe(true);
      const authCookieHeader = (setCookies as unknown as string[])[0];
      expect(authCookieHeader).toContain('cambot_auth=');
      expect(authCookieHeader).toContain('HttpOnly');
      expect(authCookieHeader).toContain('SameSite=Lax');
      expect(authCookieHeader).toContain('Path=/');
      expect(authCookieHeader).not.toMatch(/;\s*Secure/i);

      const cookiePair = authCookieHeader.split(';')[0];

      // Cookie grants access to REST, WS, and stream proxy
      const authedAuthStatus = await request(h.app)
        .get('/api/auth/status')
        .set('Cookie', cookiePair);
      expect(authedAuthStatus.body).toEqual({ authRequired: true, authenticated: true });

      const authedStatus = await request(h.app)
        .get('/api/status')
        .set('Cookie', cookiePair);
      expect(authedStatus.status).toBe(200);

      const { ws } = await openWs(h.wsUrl, { headers: { Cookie: cookiePair } });
      await closeWs(ws);

      const logoutRes = await request(h.app)
        .post('/api/auth/logout')
        .set('Cookie', cookiePair);
      expect(logoutRes.status).toBe(200);
      const clearedCookie = (logoutRes.headers['set-cookie'] as unknown as string[])[0].split(';')[0];
      const postLogoutStatus = await request(h.app)
        .get('/api/status')
        .set('Cookie', clearedCookie);
      expect(postLogoutStatus.status).toBe(401);
    } finally {
      await h.teardown();
    }
  });

  it('registers /api/dev/fault only in mock mode, serves static SPA, and returns 502 on upstream proxy failure', async () => {
    const webDir = path.join(tempDir, 'web-dist');
    await fs.mkdir(path.join(webDir, 'assets'), { recursive: true });
    await fs.writeFile(path.join(webDir, 'index.html'), '<html><body>Cambot UI</body></html>');
    await fs.writeFile(path.join(webDir, 'assets', 'app.js'), 'console.log("ok");');

    // Mock mode: /api/dev/fault works; static SPA accessible even with ACCESS_PIN
    const mockHarness = await createTestHarness(
      { CAMERA_MODE: 'mock', ACCESS_PIN: '4321' },
      { webDistDir: webDir },
    );
    try {
      const login = await request(mockHarness.app)
        .post('/api/auth/login')
        .send({ pin: '4321' });
      const cookiePair = (login.headers['set-cookie'] as unknown as string[])[0].split(';')[0];

      const faultOk = await request(mockHarness.app)
        .post('/api/dev/fault')
        .set('Cookie', cookiePair)
        .send({ mode: 'video-stall' });
      expect(faultOk.status).toBe(200);
      expect(mockHarness.adapter.getFaultMode()).toBe('video-stall');

      const faultBad = await request(mockHarness.app)
        .post('/api/dev/fault')
        .set('Cookie', cookiePair)
        .send({ mode: 'bogus' });
      expect(faultBad.status).toBe(400);

      // Static files & SPA fallback remain accessible without PIN so <PinGate> renders
      const indexRes = await request(mockHarness.app).get('/');
      expect(indexRes.status).toBe(200);
      expect(indexRes.text).toContain('Cambot UI');

      const spaFallback = await request(mockHarness.app).get('/snapshots');
      expect(spaFallback.status).toBe(200);
      expect(spaFallback.text).toContain('Cambot UI');

      const unknownApi = await request(mockHarness.app)
        .get('/api/does-not-exist')
        .set('Cookie', cookiePair);
      expect(unknownApi.status).toBe(404);

      // Closing upstream go2rtc causes HTTP & pre-upgrade WS proxies to return 502 cleanly without crashing
      await stubGo2Rtc.close();
      const proxyErrRes = await request(mockHarness.app)
        .get('/api/stream/stream.mjpeg?src=cambot')
        .set('Cookie', cookiePair);
      expect(proxyErrRes.status).toBe(502);

      await expect(
        openWs(`ws://127.0.0.1:${mockHarness.port}/api/stream/ws?src=cambot`, {
          headers: { Cookie: cookiePair },
        }),
      ).rejects.toThrow('HTTP 502');
    } finally {
      await mockHarness.teardown();
    }

    // Non-mock mode: /api/dev/fault returns 404
    const linuxHarness = await createTestHarness({ CAMERA_MODE: 'linux' });
    try {
      const devFaultMissing = await request(linuxHarness.app)
        .post('/api/dev/fault')
        .send({ mode: 'video-stall' });
      expect(devFaultMissing.status).toBe(404);
    } finally {
      await linuxHarness.teardown();
    }
  });

  it('returns 500 when snapshotStore.delete throws and closes cleanly with active stream proxy sockets', async () => {
    const h = await createTestHarness();
    try {
      const deleteSpy = vi
        .spyOn(h.snapshotStore, 'delete')
        .mockRejectedValueOnce(new Error('disk I/O failure'));

      const res = await request(h.app).delete('/api/snapshots/valid_id_1234');
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: 'Internal server error' });
      expect(deleteSpy).toHaveBeenCalledWith('valid_id_1234');

      // Open an active proxied stream WS, establish data flow, and close server cleanly
      const activeStreamWs = await openRawWs(
        `ws://127.0.0.1:${h.port}/api/stream/ws?src=cambot`,
      );
      activeStreamWs.on('error', () => undefined);
      const echoPromise = new Promise<string>((resolve) => {
        activeStreamWs.once('message', (d) => resolve(d.toString()));
      });
      activeStreamWs.send('active-stream');
      expect(await echoPromise).toBe('echo:active-stream');

      await expect(h.close()).resolves.toBeUndefined();
      activeStreamWs.terminate();
    } finally {
      await h.teardown();
    }
  });

  it('destroys post-upgrade stream WS socket cleanly on upstream error without writing raw HTTP 502 bytes', async () => {
    const h = await createTestHarness();
    try {
      const rawClient = net.createConnection(h.port, '127.0.0.1');
      await new Promise<void>((resolve, reject) => {
        rawClient.once('connect', () => resolve());
        rawClient.once('error', reject);
      });

      const chunks: Buffer[] = [];
      let handshakeDone = false;
      let resolveHandshake!: () => void;
      const handshakePromise = new Promise<void>((resolve) => {
        resolveHandshake = resolve;
      });

      let postUpgradeData = Buffer.alloc(0);
      rawClient.on('data', (chunk: Buffer) => {
        if (!handshakeDone) {
          chunks.push(chunk);
          const combined = Buffer.concat(chunks);
          const headerEnd = combined.indexOf('\r\n\r\n');
          if (headerEnd !== -1) {
            handshakeDone = true;
            expect(combined.subarray(0, headerEnd).toString('utf8')).toContain(
              '101 Switching Protocols',
            );
            postUpgradeData = Buffer.concat([
              postUpgradeData,
              combined.subarray(headerEnd + 4),
            ]);
            resolveHandshake();
          }
        } else {
          postUpgradeData = Buffer.concat([postUpgradeData, chunk]);
        }
      });
      rawClient.on('error', () => undefined);

      rawClient.write(
        [
          'GET /api/stream/ws?src=cambot HTTP/1.1',
          `Host: 127.0.0.1:${h.port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version: 13',
          '',
          '',
        ].join('\r\n'),
      );

      await handshakePromise;

      const closedPromise = new Promise<void>((resolve) => {
        rawClient.once('close', () => resolve());
      });

      // Abruptly reset upstream socket after 101 upgrade -> triggers proxy.on('error')
      stubGo2Rtc.resetAllUpgradedSockets();
      await closedPromise;

      expect(postUpgradeData.toString('utf8')).not.toContain('HTTP/1.1 502');
      expect(postUpgradeData.length).toBe(0);
    } finally {
      await h.teardown();
    }
  });
});
