import type { SystemStatusPayload } from '@cambot/shared';
import { loadConfig } from './config.js';
import { createServerApp } from './http/app.js';
import { CameraController } from './lifecycle/cameraController.js';
import { PresenceManager } from './lifecycle/presenceManager.js';
import { createCameraAdapter } from './media/cameraAdapters.js';
import { Go2RtcManager } from './media/go2rtcManager.js';
import { SnapshotStore } from './state/snapshotStore.js';
import { StateStore } from './state/stateStore.js';
import { HostTelemetrySampler } from './telemetry/hostTelemetry.js';

function logInfo(event: string, data: Record<string, unknown> = {}): void {
  console.log(
    JSON.stringify({
      ts: new Date().toISOString(),
      level: 'info',
      event,
      ...data,
    }),
  );
}

function logError(event: string, data: Record<string, unknown> = {}): void {
  console.error(
    JSON.stringify({
      ts: new Date().toISOString(),
      level: 'error',
      event,
      ...data,
    }),
  );
}

async function main(): Promise<void> {
  const config = loadConfig();
  logInfo('startup_config', {
    port: config.port,
    webrtcPort: config.webrtcPort,
    go2rtcPort: config.go2rtcPort,
    dataDir: config.dataDir,
    cameraMode: config.cameraMode,
    sleepGraceSeconds: config.sleepGraceSeconds,
    viewerIdleTimeoutMinutes: config.viewerIdleTimeoutMinutes,
    maxSnapshots: config.maxSnapshots,
    maxSnapshotMb: config.maxSnapshotMb,
    allowUsbPowerCycle: config.allowUsbPowerCycle,
    pinEnabled: Boolean(config.accessPin),
    hostIp: config.hostIp ?? null,
  });

  const stateStore = new StateStore(config.dataDir);
  const snapshotStore = new SnapshotStore(config.dataDir, {
    maxSnapshots: config.maxSnapshots,
    maxSnapshotMb: config.maxSnapshotMb,
  });
  await snapshotStore.init();

  const telemetrySampler = new HostTelemetrySampler();
  const go2rtc = new Go2RtcManager(config);
  const adapter = createCameraAdapter(config);
  const presence = new PresenceManager();
  const controller = new CameraController({
    config,
    stateStore,
    go2rtc,
    adapter,
  });

  let lastLoggedKey = '';
  controller.on('statusChanged', (status: SystemStatusPayload) => {
    const key = `${status.state}|${status.statusDetail}|${status.audioStatus}|${status.cameraOff}|${status.preset}`;
    if (key === lastLoggedKey) {
      return;
    }
    lastLoggedKey = key;
    logInfo('camera_state', {
      state: status.state,
      detail: status.statusDetail,
      preset: status.preset,
      audioStatus: status.audioStatus,
      cameraOff: status.cameraOff,
      activeViewers: status.activeViewers,
      totalViewers: status.totalViewers,
    });
  });

  let serverApp: ReturnType<typeof createServerApp> | null = null;
  let shuttingDown = false;

  const shutdown = async (signal: string, exitCode = 0): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logInfo('shutdown_start', { signal });

    try {
      if (serverApp) {
        await serverApp.close();
      }
    } catch (err) {
      logError('shutdown_http_error', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    try {
      await controller.shutdown();
    } catch (err) {
      logError('shutdown_controller_error', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    try {
      await go2rtc.stop();
    } catch (err) {
      logError('shutdown_go2rtc_error', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    logInfo('shutdown_complete', { signal });
    process.exit(exitCode);
  };

  process.once('SIGINT', () => {
    void shutdown('SIGINT', 0);
  });
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM', 0);
  });

  try {
    await go2rtc.start();
    await controller.init();

    serverApp = createServerApp({
      config,
      controller,
      presence,
      snapshotStore,
      go2rtc,
      telemetrySampler,
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        serverApp?.server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        serverApp?.server.off('error', onError);
        resolve();
      };
      serverApp!.server.once('error', onError);
      serverApp!.server.once('listening', onListening);
      serverApp!.server.listen(config.port, '0.0.0.0');
    });

    logInfo('server_listening', {
      host: '0.0.0.0',
      port: config.port,
      webrtcPort: config.webrtcPort,
      go2rtcPort: config.go2rtcPort,
    });
  } catch (err) {
    logError('startup_failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    await shutdown('startup_failure', 1);
  }
}

void main();
