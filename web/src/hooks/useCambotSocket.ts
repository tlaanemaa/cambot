import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  CameraControl,
  ClientWsMessage,
  HostTelemetry,
  QualityPreset,
  ServerWsMessage,
  SnapshotRecord,
  SystemStatusPayload,
} from '@cambot/shared';
import { CambotApiError, cambotApi } from '../lib/api';

const MAX_TIMER_MS = 2_147_483_647;
const DEFAULT_IDLE_TIMEOUT_MINUTES = 30;
const POINTER_MOVE_THROTTLE_MS = 5_000;
const RECONNECT_BACKOFF_MS = [1_000, 2_000, 5_000] as const;

export interface IdleTrackerOptions {
  timeoutMinutes: number;
  onIdle: () => void;
  onWake?: () => void;
}

export interface IdleTracker {
  recordActivity(): void;
  wake(): void;
  setTimeoutMinutes(minutes: number): void;
  isIdle(): boolean;
  destroy(): void;
}

function normalizeTimeoutMinutes(minutes: number): number {
  if (!Number.isFinite(minutes) || minutes <= 0) {
    return 0;
  }
  return minutes;
}

/**
 * Pure inactivity timer helper that tracks viewer idle state, ignores activity
 * while already idle until explicit wake(), and disables scheduling when timeout is 0.
 */
export function createIdleTracker(options: IdleTrackerOptions): IdleTracker {
  let timeoutMinutes = normalizeTimeoutMinutes(options.timeoutMinutes);
  let idle = false;
  let destroyed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const scheduleTimer = (): void => {
    clearTimer();
    if (destroyed || idle || timeoutMinutes <= 0) {
      return;
    }
    const delayMs = Math.min(timeoutMinutes * 60_000, MAX_TIMER_MS);
    timer = setTimeout(() => {
      timer = null;
      if (destroyed || idle) {
        return;
      }
      idle = true;
      options.onIdle();
    }, delayMs);
  };

  scheduleTimer();

  return {
    recordActivity(): void {
      if (destroyed || idle) {
        return;
      }
      scheduleTimer();
    },

    wake(): void {
      if (destroyed) {
        return;
      }
      idle = false;
      scheduleTimer();
      options.onWake?.();
    },

    setTimeoutMinutes(minutes: number): void {
      const next = normalizeTimeoutMinutes(minutes);
      if (destroyed || next === timeoutMinutes) {
        return;
      }
      timeoutMinutes = next;
      if (next === 0) {
        clearTimer();
        return;
      }
      if (!idle) {
        scheduleTimer();
      }
    },

    isIdle(): boolean {
      return idle;
    },

    destroy(): void {
      destroyed = true;
      clearTimer();
    },
  };
}

export interface CambotActions {
  setCameraOff(off: boolean): Promise<void>;
  setPreset(preset: QualityPreset): Promise<void>;
  setControl(id: string, value: number): Promise<boolean>;
  resetControls(): Promise<void>;
  resetCamera(): Promise<void>;
  captureSnapshot(): Promise<SnapshotRecord>;
  deleteSnapshot(id: string): Promise<void>;
  loginPin(pin: string): Promise<boolean>;
}

export interface CambotSocketState {
  connected: boolean;
  authRequired: boolean;
  status: SystemStatusPayload | null;
  controls: CameraControl[];
  snapshots: SnapshotRecord[];
  telemetry: HostTelemetry | null;
  isViewerIdle: boolean;
  lastError: string | null;
  wakeFromIdle: () => void;
  actions: CambotActions;
}

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }
  return fallback;
}

function prependSnapshotUnique(
  prev: SnapshotRecord[],
  item: SnapshotRecord,
): SnapshotRecord[] {
  return [item, ...prev.filter((entry) => entry.id !== item.id)];
}

/**
 * Manages optional PIN authentication, WebSocket state synchronization,
 * Page Visibility reporting, and viewer inactivity auto-sleep.
 */
export function useCambotSocket(): CambotSocketState {
  const [connected, setConnected] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);
  const [authReady, setAuthReady] = useState(false);
  const [status, setStatus] = useState<SystemStatusPayload | null>(null);
  const [controls, setControls] = useState<CameraControl[]>([]);
  const [snapshots, setSnapshots] = useState<SnapshotRecord[]>([]);
  const [telemetry, setTelemetry] = useState<HostTelemetry | null>(null);
  const [isViewerIdle, setIsViewerIdle] = useState(false);
  const [lastError, setLastError] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const idleTrackerRef = useRef<IdleTracker | null>(null);

  const sendWs = useCallback((message: ClientWsMessage): void => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
    }
  }, []);

  // Initialize idle tracker, visibility listener, and activity listeners once.
  useEffect(() => {
    const tracker = createIdleTracker({
      timeoutMinutes: DEFAULT_IDLE_TIMEOUT_MINUTES,
      onIdle: () => {
        setIsViewerIdle(true);
        sendWs({ type: 'activity', active: false });
      },
      onWake: () => {
        setIsViewerIdle(false);
        sendWs({ type: 'wake' });
        sendWs({ type: 'activity', active: true });
      },
    });
    idleTrackerRef.current = tracker;

    let lastPointerMoveAt = 0;

    const handleActivity = () => {
      tracker.recordActivity();
    };

    const handlePointerMove = () => {
      const now = Date.now();
      if (now - lastPointerMoveAt < POINTER_MOVE_THROTTLE_MS) {
        return;
      }
      lastPointerMoveAt = now;
      tracker.recordActivity();
    };

    const handleVisibilityChange = () => {
      const visible = document.visibilityState === 'visible';
      sendWs({ type: 'visibility', visible });
      if (visible) {
        tracker.recordActivity();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pointerdown', handleActivity, { passive: true });
    window.addEventListener('pointermove', handlePointerMove, { passive: true });
    window.addEventListener('keydown', handleActivity);
    window.addEventListener('touchstart', handleActivity, { passive: true });
    window.addEventListener('wheel', handleActivity, { passive: true });

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pointerdown', handleActivity);
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('keydown', handleActivity);
      window.removeEventListener('touchstart', handleActivity);
      window.removeEventListener('wheel', handleActivity);
      tracker.destroy();
      idleTrackerRef.current = null;
    };
  }, [sendWs]);

  // Check initial auth status on mount.
  useEffect(() => {
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const checkAuth = async () => {
      try {
        const res = await cambotApi.getAuthStatus();
        if (cancelled) {
          return;
        }
        if (res.authRequired && !res.authenticated) {
          setAuthRequired(true);
          setAuthReady(false);
        } else {
          setAuthRequired(false);
          setAuthReady(true);
        }
        setLastError(null);
      } catch (err) {
        if (cancelled) {
          return;
        }
        setLastError(errorMessage(err, 'Failed to reach CamBot server'));
        retryTimer = setTimeout(() => {
          void checkAuth();
        }, RECONNECT_BACKOFF_MS[0]);
      }
    };

    void checkAuth();

    return () => {
      cancelled = true;
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
      }
    };
  }, []);

  // Connect and maintain /ws once authenticated.
  useEffect(() => {
    if (!authReady || authRequired) {
      return;
    }

    let disposed = false;
    let reconnectAttempt = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let currentWs: WebSocket | null = null;

    const clearReconnectTimer = () => {
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const connect = () => {
      if (disposed) {
        return;
      }

      const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${wsProto}//${window.location.host}/ws`);
      currentWs = ws;
      wsRef.current = ws;

      let openedThisAttempt = false;

      const handleOpen = () => {
        if (disposed || wsRef.current !== ws) {
          return;
        }
        openedThisAttempt = true;
        reconnectAttempt = 0;
        setConnected(true);
        setLastError(null);

        const visible = document.visibilityState === 'visible';
        const active = !(idleTrackerRef.current?.isIdle() ?? false);
        sendWs({ type: 'hello', visible, active });
      };

      const handleMessage = (event: MessageEvent) => {
        if (disposed || wsRef.current !== ws || typeof event.data !== 'string') {
          return;
        }

        let msg: ServerWsMessage;
        try {
          msg = JSON.parse(event.data) as ServerWsMessage;
        } catch {
          return;
        }

        switch (msg.type) {
          case 'status':
            setStatus(msg.payload);
            idleTrackerRef.current?.setTimeoutMinutes(
              msg.payload.idleTimeoutMinutes,
            );
            break;
          case 'controls':
            setControls(msg.payload);
            break;
          case 'snapshots':
            setSnapshots(msg.payload);
            break;
          case 'snapshotCreated':
            setSnapshots((prev) => prependSnapshotUnique(prev, msg.payload));
            break;
          case 'telemetry':
            setTelemetry(msg.payload);
            break;
          case 'ping':
            sendWs({ type: 'pong' });
            break;
          case 'error':
            setLastError(msg.message);
            break;
        }
      };

      const handleClose = () => {
        ws.removeEventListener('open', handleOpen);
        ws.removeEventListener('message', handleMessage);
        ws.removeEventListener('close', handleClose);

        if (wsRef.current === ws) {
          wsRef.current = null;
        }
        if (disposed) {
          return;
        }

        setConnected(false);

        const delay =
          RECONNECT_BACKOFF_MS[
            Math.min(reconnectAttempt, RECONNECT_BACKOFF_MS.length - 1)
          ];
        reconnectAttempt += 1;
        clearReconnectTimer();
        reconnectTimer = setTimeout(connect, delay);

        // If upgrade closed before opening, verify whether PIN auth expired.
        if (!openedThisAttempt) {
          void cambotApi
            .getAuthStatus()
            .then((auth) => {
              if (!disposed && auth.authRequired && !auth.authenticated) {
                clearReconnectTimer();
                setAuthRequired(true);
                setAuthReady(false);
              }
            })
            .catch(() => {
              // Transient network failure; reconnect loop handles recovery.
            });
        }
      };

      ws.addEventListener('open', handleOpen);
      ws.addEventListener('message', handleMessage);
      ws.addEventListener('close', handleClose);
    };

    connect();

    return () => {
      disposed = true;
      clearReconnectTimer();
      if (currentWs) {
        if (wsRef.current === currentWs) {
          wsRef.current = null;
        }
        currentWs.close();
      }
      setConnected(false);
    };
  }, [authReady, authRequired, sendWs]);

  const wakeFromIdle = useCallback(() => {
    idleTrackerRef.current?.wake();
  }, []);

  const handleApiError = useCallback((err: unknown, fallback: string): string => {
    if (err instanceof CambotApiError && err.status === 401) {
      setAuthRequired(true);
      setAuthReady(false);
    }
    const msg = errorMessage(err, fallback);
    setLastError(msg);
    return msg;
  }, []);

  const actions = useMemo<CambotActions>(
    () => ({
      async setCameraOff(off: boolean): Promise<void> {
        setLastError(null);
        try {
          const next = await cambotApi.setCameraOff(off);
          setStatus(next);
        } catch (err) {
          handleApiError(err, 'Failed to update camera power state');
        }
      },

      async setPreset(preset: QualityPreset): Promise<void> {
        setLastError(null);
        try {
          const next = await cambotApi.setPreset(preset);
          setStatus(next);
        } catch (err) {
          handleApiError(err, 'Failed to change quality preset');
        }
      },

      async setControl(id: string, value: number): Promise<boolean> {
        setLastError(null);
        try {
          const next = await cambotApi.setControl(id, value);
          setControls(next);
          return true;
        } catch (err) {
          handleApiError(err, 'Failed to update camera control');
          return false;
        }
      },

      async resetControls(): Promise<void> {
        setLastError(null);
        try {
          const next = await cambotApi.resetControls();
          setControls(next);
        } catch (err) {
          handleApiError(err, 'Failed to reset camera controls');
        }
      },

      async resetCamera(): Promise<void> {
        setLastError(null);
        try {
          const next = await cambotApi.resetCamera();
          setStatus(next);
        } catch (err) {
          handleApiError(err, 'Failed to reset camera');
        }
      },

      async captureSnapshot(): Promise<SnapshotRecord> {
        setLastError(null);
        try {
          const record = await cambotApi.captureSnapshot();
          setSnapshots((prev) => prependSnapshotUnique(prev, record));
          return record;
        } catch (err) {
          handleApiError(err, 'Failed to capture snapshot');
          throw err;
        }
      },

      async deleteSnapshot(id: string): Promise<void> {
        setLastError(null);
        try {
          await cambotApi.deleteSnapshot(id);
          setSnapshots((prev) => prev.filter((item) => item.id !== id));
        } catch (err) {
          handleApiError(err, 'Failed to delete snapshot');
        }
      },

      async loginPin(pin: string): Promise<boolean> {
        setLastError(null);
        try {
          const ok = await cambotApi.loginPin(pin);
          if (ok) {
            idleTrackerRef.current?.wake();
            setIsViewerIdle(false);
            setAuthRequired(false);
            setAuthReady(true);
          }
          return ok;
        } catch (err) {
          setLastError(errorMessage(err, 'Failed to verify PIN'));
          return false;
        }
      },
    }),
    [handleApiError],
  );

  return {
    connected,
    authRequired,
    status,
    controls,
    snapshots,
    telemetry,
    isViewerIdle,
    lastError,
    wakeFromIdle,
    actions,
  };
}
