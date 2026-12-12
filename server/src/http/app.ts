import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import httpProxy from 'http-proxy';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import type {
  CameraControl,
  QualityPreset,
  ServerWsMessage,
  SystemStatusPayload,
} from '@cambot/shared';
import type { AppConfig } from '../config.js';
import type { CameraController } from '../lifecycle/cameraController.js';
import type { PresenceManager } from '../lifecycle/presenceManager.js';
import type { Go2RtcManager } from '../media/go2rtcManager.js';
import type { SnapshotStore } from '../state/snapshotStore.js';
import type { HostTelemetrySampler } from '../telemetry/hostTelemetry.js';

export interface ServerAppDeps {
  config: AppConfig;
  controller: CameraController;
  presence: PresenceManager;
  snapshotStore: SnapshotStore;
  go2rtc: Pick<Go2RtcManager, 'getBaseUrl'>;
  telemetrySampler: Pick<HostTelemetrySampler, 'sample'>;
  webDistDir?: string;
  intervals?: {
    pingMs?: number;
    telemetryMs?: number;
  };
}

export interface ServerAppInstance {
  app: Express;
  server: http.Server;
  close(): Promise<void>;
}

const AUTH_COOKIE_NAME = 'cambot_auth';
const AUTH_COOKIE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const SAFE_SNAPSHOT_ID_REGEX = /^[a-zA-Z0-9_-]{8,64}$/;
const DEFAULT_PING_MS = 10_000;
const DEFAULT_TELEMETRY_MS = 3_000;

const loginBodySchema = z.object({
  pin: z.string(),
});

const cameraOffBodySchema = z.object({
  off: z.boolean(),
});

const presetBodySchema = z.object({
  preset: z.enum(['low', 'balanced', 'crisp']),
});

const controlBodySchema = z.object({
  id: z.string().trim().min(1),
  value: z.number().finite(),
});

const faultBodySchema = z.object({
  mode: z.enum(['video-stall', 'audio-fail', 'clear']),
});

const clientWsMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello'), visible: z.boolean(), active: z.boolean() }),
  z.object({ type: z.literal('visibility'), visible: z.boolean() }),
  z.object({ type: z.literal('activity'), active: z.boolean() }),
  z.object({ type: z.literal('wake') }),
  z.object({ type: z.literal('pong') }),
]);

function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) {
    return cookies;
  }
  for (const part of header.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const key = part.slice(0, eqIndex).trim();
    const rawValue = part.slice(eqIndex + 1).trim();
    if (!key) {
      continue;
    }
    try {
      cookies[key] = decodeURIComponent(rawValue);
    } catch {
      cookies[key] = rawValue;
    }
  }
  return cookies;
}

function computePinToken(secret: Buffer, pin: string): string {
  return crypto.createHmac('sha256', secret).update(pin, 'utf8').digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function createPinAuth(accessPin: string | undefined) {
  if (!accessPin) {
    return {
      enabled: false,
      isAuthenticated: (_req: http.IncomingMessage) => true,
      verifyPin: (_pin: string) => true,
      setAuthCookie: (_res: Response) => {},
      clearAuthCookie: (_res: Response) => {},
    };
  }

  const secret = crypto.randomBytes(32);
  const expectedToken = computePinToken(secret, accessPin);

  return {
    enabled: true,
    isAuthenticated(req: http.IncomingMessage): boolean {
      const cookies = parseCookies(req.headers.cookie);
      const token = cookies[AUTH_COOKIE_NAME];
      if (!token) {
        return false;
      }
      return safeEqualHex(token, expectedToken);
    },
    verifyPin(pin: string): boolean {
      const candidate = computePinToken(secret, pin);
      return safeEqualHex(candidate, expectedToken);
    },
    setAuthCookie(res: Response): void {
      res.cookie(AUTH_COOKIE_NAME, expectedToken, {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        secure: false,
        maxAge: AUTH_COOKIE_MAX_AGE_MS,
      });
    },
    clearAuthCookie(res: Response): void {
      res.clearCookie(AUTH_COOKIE_NAME, {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
      });
    },
  };
}

function rewriteStreamProxyUrl(rawUrl: string): string {
  if (!rawUrl.startsWith('/api/stream')) {
    return rawUrl.startsWith('/api')
      ? rawUrl
      : `/api${rawUrl.startsWith('/') ? '' : '/'}${rawUrl}`;
  }
  const suffix = rawUrl.slice('/api/stream'.length);
  if (suffix === '' || suffix === '/') {
    return '/api';
  }
  if (suffix.startsWith('/?')) {
    return `/api${suffix.slice(1)}`;
  }
  return `/api${suffix}`;
}

function rejectUpgrade(socket: Duplex, statusCode: number, reason: string): void {
  if (!socket.destroyed && socket.writable) {
    socket.write(
      `HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
  }
  socket.destroy();
}

function isServerResponse(target: unknown): target is http.ServerResponse {
  return (
    target !== null &&
    typeof target === 'object' &&
    'writeHead' in target &&
    typeof (target as http.ServerResponse).writeHead === 'function'
  );
}

function isDuplexSocket(target: unknown): target is Duplex {
  return (
    target !== null &&
    typeof target === 'object' &&
    'destroy' in target &&
    typeof (target as Duplex).destroy === 'function'
  );
}

function errorDetail(err: unknown, fallback: string): string {
  return err instanceof Error && err.message.trim().length > 0 ? err.message : fallback;
}

function isStateConflictError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const msg = err.message.toLowerCase();
  return (
    msg.includes('shut down') ||
    msg.includes('switched off') ||
    msg.includes('camera off') ||
    msg.includes('while camera is') ||
    msg.includes('not supported')
  );
}

export function createServerApp(deps: ServerAppDeps): ServerAppInstance {
  const { config, controller, presence, snapshotStore, go2rtc, telemetrySampler } = deps;
  const app = express();
  app.disable('x-powered-by');

  const server = http.createServer(app);
  const pinAuth = createPinAuth(config.accessPin);

  const proxy = httpProxy.createProxyServer({ ws: true });
  const pendingUpgradeSockets = new WeakSet<Duplex>();

  proxy.on('proxyReqWs', (proxyReq, _req, socket) => {
    proxyReq.once('upgrade', () => {
      pendingUpgradeSockets.delete(socket);
    });
    proxyReq.once('response', () => {
      pendingUpgradeSockets.delete(socket);
    });
  });

  proxy.on('error', (err, _req, resOrSocket) => {
    if (isServerResponse(resOrSocket)) {
      if (!resOrSocket.headersSent) {
        resOrSocket.writeHead(502, { 'Content-Type': 'application/json' });
        resOrSocket.end(
          JSON.stringify({
            error: 'Stream proxy error',
            detail: err.message,
          }),
        );
      } else if (!resOrSocket.writableEnded) {
        resOrSocket.end();
      }
      return;
    }

    if (isDuplexSocket(resOrSocket)) {
      if (pendingUpgradeSockets.has(resOrSocket)) {
        pendingUpgradeSockets.delete(resOrSocket);
        rejectUpgrade(resOrSocket, 502, 'Bad Gateway');
      } else {
        resOrSocket.destroy();
      }
    }
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const activeProxySockets = new Set<Duplex>();
  const viewerSockets = new Map<string, WebSocket>();
  const readyClients = new Set<WebSocket>();

  proxy.on('open', (proxySocket) => {
    activeProxySockets.add(proxySocket);
    proxySocket.once('close', () => {
      activeProxySockets.delete(proxySocket);
    });
  });
  let closed = false;
  let closePromise: Promise<void> | null = null;
  let telemetryInFlight = false;

  const sendWs = (ws: WebSocket, message: ServerWsMessage): void => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
    }
  };

  const broadcastWs = (message: ServerWsMessage): void => {
    if (readyClients.size === 0) {
      return;
    }
    const serialized = JSON.stringify(message);
    for (const client of readyClients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(serialized);
      }
    }
  };

  let lastSyncedActive = presence.getActiveCount();
  let lastSyncedTotal = presence.getTotalCount();

  const syncPresence = (): void => {
    const active = presence.getActiveCount();
    const total = presence.getTotalCount();
    if (active !== lastSyncedActive || total !== lastSyncedTotal) {
      lastSyncedActive = active;
      lastSyncedTotal = total;
      controller.onActiveViewersChanged(active, total);
    }
  };

  const onActiveCountChanged = (): void => {
    syncPresence();
  };
  const onStatusChanged = (payload: SystemStatusPayload): void => {
    broadcastWs({ type: 'status', payload });
  };
  const onControlsChanged = (payload: CameraControl[]): void => {
    broadcastWs({ type: 'controls', payload });
  };

  presence.on('activeCountChanged', onActiveCountChanged);
  controller.on('statusChanged', onStatusChanged);
  controller.on('controlsChanged', onControlsChanged);

  const sendInitialTelemetry = async (ws: WebSocket): Promise<void> => {
    try {
      const payload = await telemetrySampler.sample();
      if (!closed && ws.readyState === WebSocket.OPEN) {
        sendWs(ws, { type: 'telemetry', payload });
      }
    } catch {
      // Ignore transient initial telemetry failure
    }
  };

  wss.on('connection', (ws) => {
    const viewerId = crypto.randomUUID();
    viewerSockets.set(viewerId, ws);

    presence.addViewer(viewerId, { visible: false, active: false });
    syncPresence();

    readyClients.add(ws);
    sendWs(ws, { type: 'status', payload: controller.getStatus() });
    sendWs(ws, { type: 'controls', payload: controller.getControls() });
    sendWs(ws, { type: 'snapshots', payload: snapshotStore.list() });
    void sendInitialTelemetry(ws);

    ws.on('pong', () => {
      presence.markPong(viewerId);
    });

    ws.on('message', (raw) => {
      let parsedJson: unknown;
      try {
        const text = typeof raw === 'string' ? raw : raw.toString('utf8');
        parsedJson = JSON.parse(text);
      } catch {
        sendWs(ws, { type: 'error', message: 'Invalid JSON message' });
        return;
      }

      const parsed = clientWsMessageSchema.safeParse(parsedJson);
      if (!parsed.success) {
        sendWs(ws, { type: 'error', message: 'Invalid WebSocket message payload' });
        return;
      }

      const msg = parsed.data;
      switch (msg.type) {
        case 'hello':
          presence.addViewer(viewerId, { visible: msg.visible, active: msg.active });
          syncPresence();
          break;
        case 'visibility':
          presence.setVisibility(viewerId, msg.visible);
          presence.markPong(viewerId);
          syncPresence();
          break;
        case 'activity':
          presence.setActivity(viewerId, msg.active);
          presence.markPong(viewerId);
          syncPresence();
          break;
        case 'wake':
          presence.addViewer(viewerId, { visible: true, active: true });
          syncPresence();
          break;
        case 'pong':
          presence.markPong(viewerId);
          break;
      }
    });

    const cleanupViewer = () => {
      readyClients.delete(ws);
      if (viewerSockets.get(viewerId) === ws) {
        viewerSockets.delete(viewerId);
        presence.removeViewer(viewerId);
        syncPresence();
      }
    };

    ws.on('close', cleanupViewer);
    ws.on('error', cleanupViewer);
  });

  const pingMs = deps.intervals?.pingMs ?? DEFAULT_PING_MS;
  const pingTimer =
    pingMs > 0
      ? setInterval(() => {
          if (closed) {
            return;
          }
          const evicted = presence.evictStale();
          if (evicted.length > 0) {
            for (const id of evicted) {
              const sock = viewerSockets.get(id);
              viewerSockets.delete(id);
              if (sock) {
                readyClients.delete(sock);
                if (sock.readyState !== WebSocket.CLOSED) {
                  sock.terminate();
                }
              }
            }
            syncPresence();
          }

          for (const sock of viewerSockets.values()) {
            if (sock.readyState === WebSocket.OPEN) {
              sock.ping();
              sendWs(sock, { type: 'ping' });
            }
          }
        }, pingMs)
      : null;

  const telemetryMs = deps.intervals?.telemetryMs ?? DEFAULT_TELEMETRY_MS;
  const telemetryTimer =
    telemetryMs > 0
      ? setInterval(() => {
          if (closed || telemetryInFlight || wss.clients.size === 0) {
            return;
          }
          telemetryInFlight = true;
          void telemetrySampler
            .sample()
            .then((payload) => {
              if (!closed && wss.clients.size > 0) {
                broadcastWs({ type: 'telemetry', payload });
              }
            })
            .catch(() => undefined)
            .finally(() => {
              telemetryInFlight = false;
            });
        }, telemetryMs)
      : null;

  server.on('upgrade', (req, socket, head) => {
    let pathname = '/';
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }

    if (pathname === '/ws') {
      if (!pinAuth.isAuthenticated(req)) {
        rejectUpgrade(socket, 401, 'Unauthorized');
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
      return;
    }

    if (pathname === '/api/stream' || pathname.startsWith('/api/stream/')) {
      if (!pinAuth.isAuthenticated(req)) {
        rejectUpgrade(socket, 401, 'Unauthorized');
        return;
      }
      if (controller.getStatus().cameraOff) {
        rejectUpgrade(socket, 409, 'Conflict');
        return;
      }
      activeProxySockets.add(socket);
      pendingUpgradeSockets.add(socket);
      socket.once('close', () => {
        activeProxySockets.delete(socket);
        pendingUpgradeSockets.delete(socket);
      });
      req.url = rewriteStreamProxyUrl(req.url ?? '/api/stream');
      proxy.ws(req, socket, head, { target: go2rtc.getBaseUrl() });
      return;
    }

    rejectUpgrade(socket, 404, 'Not Found');
  });

  const requireAuth = (req: Request, res: Response, next: NextFunction): void => {
    if (!pinAuth.isAuthenticated(req)) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    next();
  };

  // Mount stream proxy BEFORE express.json() so proxied requests retain raw streams.
  app.use('/api/stream', requireAuth, (req, res) => {
    if (controller.getStatus().cameraOff) {
      res.status(409).json({ error: 'Camera is switched off' });
      return;
    }
    req.url = rewriteStreamProxyUrl(req.originalUrl || req.url);
    proxy.web(req, res, { target: go2rtc.getBaseUrl() });
  });

  app.use('/api', express.json());

  // Unauthenticated public API endpoints
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, state: controller.getStatus().state });
  });

  app.get('/api/auth/status', (req, res) => {
    res.json({
      authRequired: pinAuth.enabled,
      authenticated: pinAuth.isAuthenticated(req),
    });
  });

  app.post('/api/auth/login', (req, res) => {
    if (!pinAuth.enabled) {
      res.json({ ok: true, authRequired: false, authenticated: true });
      return;
    }

    const parsed = loginBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid request: expected { pin: string }' });
      return;
    }

    if (!pinAuth.verifyPin(parsed.data.pin)) {
      res.status(401).json({ error: 'Invalid PIN' });
      return;
    }

    pinAuth.setAuthCookie(res);
    res.json({ ok: true, authRequired: true, authenticated: true });
  });

  app.post('/api/auth/logout', (_req, res) => {
    pinAuth.clearAuthCookie(res);
    res.json({
      ok: true,
      authRequired: pinAuth.enabled,
      authenticated: !pinAuth.enabled,
    });
  });

  // Protected API routes
  const apiRouter = express.Router();
  apiRouter.use(requireAuth);

  apiRouter.get('/status', (_req, res) => {
    res.json(controller.getStatus());
  });

  apiRouter.post('/camera/off', async (req, res, next) => {
    const parsed = cameraOffBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid request: expected { off: boolean }' });
      return;
    }
    try {
      const status = await controller.setCameraOff(parsed.data.off);
      res.json(status);
    } catch (err) {
      next(err);
    }
  });

  apiRouter.post('/camera/preset', async (req, res, next) => {
    const parsed = presetBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: "Invalid preset: expected 'low' | 'balanced' | 'crisp'",
      });
      return;
    }
    try {
      const status = await controller.setPreset(parsed.data.preset as QualityPreset);
      res.json(status);
    } catch (err) {
      next(err);
    }
  });

  apiRouter.get('/camera/controls', (_req, res) => {
    res.json({ controls: controller.getControls() });
  });

  apiRouter.post('/camera/controls', async (req, res) => {
    const parsed = controlBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid request: expected { id: string, value: finite number }',
      });
      return;
    }
    try {
      const controls = await controller.setControl(parsed.data.id, parsed.data.value);
      res.json({ controls });
    } catch (err) {
      const statusCode = isStateConflictError(err) ? 409 : 400;
      res.status(statusCode).json({ error: errorDetail(err, 'Failed to set control') });
    }
  });

  apiRouter.post('/camera/controls/reset', async (_req, res) => {
    try {
      const controls = await controller.resetControlsToDefaults();
      res.json({ controls });
    } catch (err) {
      const statusCode = isStateConflictError(err) ? 409 : 400;
      res.status(statusCode).json({ error: errorDetail(err, 'Failed to reset controls') });
    }
  });

  apiRouter.post('/camera/reset', async (_req, res) => {
    try {
      const status = await controller.manualReset();
      res.json(status);
    } catch (err) {
      const statusCode = isStateConflictError(err) ? 409 : 500;
      res.status(statusCode).json({ error: errorDetail(err, 'Failed to reset camera') });
    }
  });

  const serveSnapshotFile = async (
    req: Request,
    res: Response,
    opts: { download: boolean },
  ): Promise<void> => {
    const id = req.params.id;
    if (!SAFE_SNAPSHOT_ID_REGEX.test(id)) {
      res.status(400).json({ error: 'Invalid snapshot ID' });
      return;
    }

    const record = snapshotStore.get(id);
    const filePath = snapshotStore.getFilePath(id);
    if (!record || !filePath) {
      res.status(404).json({ error: 'Snapshot not found' });
      return;
    }

    try {
      const jpeg = await fs.readFile(filePath);
      res.setHeader('Content-Type', 'image/jpeg');
      if (opts.download) {
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${record.filename}"`,
        );
      }
      res.send(jpeg);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        res.status(404).json({ error: 'Snapshot not found' });
        return;
      }
      res.status(500).json({ error: 'Failed to read snapshot' });
    }
  };

  apiRouter.get('/snapshots', (_req, res) => {
    res.json({ snapshots: snapshotStore.list() });
  });

  apiRouter.post('/snapshots', async (_req, res) => {
    const status = controller.getStatus();
    if (status.state !== 'live') {
      res.status(409).json({
        error: `Cannot capture snapshot while camera is ${status.state}`,
      });
      return;
    }

    let jpeg: Buffer;
    try {
      jpeg = await controller.captureSnapshot();
    } catch (err) {
      const statusCode = isStateConflictError(err) ? 409 : 502;
      res
        .status(statusCode)
        .json({ error: errorDetail(err, 'Failed to capture snapshot') });
      return;
    }

    try {
      const record = await snapshotStore.save(jpeg);
      broadcastWs({ type: 'snapshotCreated', payload: record });
      broadcastWs({ type: 'snapshots', payload: snapshotStore.list() });
      res.status(201).json(record);
    } catch (err) {
      res.status(500).json({ error: errorDetail(err, 'Failed to save snapshot') });
    }
  });

  apiRouter.get('/snapshots/:id', async (req, res, next) => {
    try {
      await serveSnapshotFile(req, res, { download: false });
    } catch (err) {
      next(err);
    }
  });

  apiRouter.get('/snapshots/:id/download', async (req, res, next) => {
    try {
      await serveSnapshotFile(req, res, { download: true });
    } catch (err) {
      next(err);
    }
  });

  apiRouter.delete('/snapshots/:id', async (req, res, next) => {
    const id = req.params.id;
    if (!SAFE_SNAPSHOT_ID_REGEX.test(id)) {
      res.status(400).json({ error: 'Invalid snapshot ID' });
      return;
    }
    try {
      const deleted = await snapshotStore.delete(id);
      if (!deleted) {
        res.status(404).json({ error: 'Snapshot not found' });
        return;
      }
      broadcastWs({ type: 'snapshots', payload: snapshotStore.list() });
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  if (config.cameraMode === 'mock') {
    apiRouter.post('/dev/fault', async (req, res, next) => {
      const parsed = faultBodySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: "Invalid fault mode: expected 'video-stall' | 'audio-fail' | 'clear'",
        });
        return;
      }
      try {
        await controller.setFaultInjection(parsed.data.mode);
        res.json({
          ok: true,
          mode: parsed.data.mode,
          status: controller.getStatus(),
        });
      } catch (err) {
        next(err);
      }
    });
  }

  app.use('/api', apiRouter);
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  const resolvedWebDistDir =
    deps.webDistDir ?? path.resolve(import.meta.dirname, '../../../web/dist');
  const indexHtmlPath = path.join(resolvedWebDistDir, 'index.html');
  if (fsSync.existsSync(resolvedWebDistDir)) {
    app.use(express.static(resolvedWebDistDir));
    app.get('*', (req, res, next) => {
      if (
        req.path === '/ws' ||
        req.path === '/api' ||
        req.path.startsWith('/api/')
      ) {
        next();
        return;
      }
      if (!fsSync.existsSync(indexHtmlPath)) {
        next();
        return;
      }
      res.sendFile(indexHtmlPath);
    });
  }

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (
      err instanceof SyntaxError &&
      'status' in err &&
      (err as { status?: number }).status === 400
    ) {
      res.status(400).json({ error: 'Invalid JSON body' });
      return;
    }
    res.status(500).json({ error: 'Internal server error' });
  });

  const close = (): Promise<void> => {
    if (closePromise) {
      return closePromise;
    }
    closed = true;

    if (pingTimer) {
      clearInterval(pingTimer);
    }
    if (telemetryTimer) {
      clearInterval(telemetryTimer);
    }

    presence.off('activeCountChanged', onActiveCountChanged);
    controller.off('statusChanged', onStatusChanged);
    controller.off('controlsChanged', onControlsChanged);

    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        // Ignore already-closed sockets
      }
    }
    readyClients.clear();
    viewerSockets.clear();

    proxy.removeAllListeners();
    proxy.on('error', () => {});
    for (const sock of activeProxySockets) {
      try {
        sock.destroy();
      } catch {
        // Ignore already-destroyed proxy sockets
      }
    }
    activeProxySockets.clear();
    proxy.close();

    closePromise = (async () => {
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });

      if (server.listening) {
        await new Promise<void>((resolve, reject) => {
          server.close((err) => {
            if (err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') {
              reject(err);
              return;
            }
            resolve();
          });
          server.closeAllConnections?.();
        });
      }
    })();

    return closePromise;
  };

  return { app, server, close };
}
