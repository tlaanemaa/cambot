import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CameraControl,
  HostTelemetry,
  SnapshotRecord,
  SystemStatusPayload,
} from '@cambot/shared';
import { createIdleTracker, useCambotSocket } from '../hooks/useCambotSocket';

const MIN_MS = 60_000;

describe('createIdleTracker', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('fires onIdle after 30 minutes of inactivity and sets isIdle to true', () => {
    const onIdle = vi.fn();
    const tracker = createIdleTracker({ timeoutMinutes: 30, onIdle });

    expect(tracker.isIdle()).toBe(false);

    vi.advanceTimersByTime(29 * MIN_MS + 59_999);
    expect(onIdle).not.toHaveBeenCalled();
    expect(tracker.isIdle()).toBe(false);

    vi.advanceTimersByTime(1);
    expect(onIdle).toHaveBeenCalledTimes(1);
    expect(tracker.isIdle()).toBe(true);

    tracker.destroy();
  });

  it('resets the 30-minute timer on recordActivity', () => {
    const onIdle = vi.fn();
    const tracker = createIdleTracker({ timeoutMinutes: 30, onIdle });

    vi.advanceTimersByTime(20 * MIN_MS);
    tracker.recordActivity();

    // 10 minutes later (30 min total): must NOT have fired yet.
    vi.advanceTimersByTime(10 * MIN_MS);
    expect(onIdle).not.toHaveBeenCalled();
    expect(tracker.isIdle()).toBe(false);

    // 19m59s more (29m59s since activity): still not idle.
    vi.advanceTimersByTime(19 * MIN_MS + 59_999);
    expect(onIdle).not.toHaveBeenCalled();

    // At 30m after last activity: fires.
    vi.advanceTimersByTime(1);
    expect(onIdle).toHaveBeenCalledTimes(1);
    expect(tracker.isIdle()).toBe(true);

    tracker.destroy();
  });

  it('does not auto-wake on recordActivity once idle; wake() clears idle and restarts timer', () => {
    const onIdle = vi.fn();
    const onWake = vi.fn();
    const tracker = createIdleTracker({ timeoutMinutes: 30, onIdle, onWake });

    vi.advanceTimersByTime(30 * MIN_MS);
    expect(tracker.isIdle()).toBe(true);
    expect(onIdle).toHaveBeenCalledTimes(1);

    tracker.recordActivity();
    expect(tracker.isIdle()).toBe(true);
    expect(onWake).not.toHaveBeenCalled();

    tracker.wake();
    expect(tracker.isIdle()).toBe(false);
    expect(onWake).toHaveBeenCalledTimes(1);

    // Timer restarted cleanly for another 30 minutes.
    vi.advanceTimersByTime(29 * MIN_MS);
    expect(tracker.isIdle()).toBe(false);
    vi.advanceTimersByTime(1 * MIN_MS);
    expect(tracker.isIdle()).toBe(true);
    expect(onIdle).toHaveBeenCalledTimes(2);

    tracker.destroy();
  });

  it('disables idle timeout completely when timeoutMinutes is 0', () => {
    const onIdle = vi.fn();
    const tracker = createIdleTracker({ timeoutMinutes: 0, onIdle });

    vi.advanceTimersByTime(24 * 60 * MIN_MS);
    expect(onIdle).not.toHaveBeenCalled();
    expect(tracker.isIdle()).toBe(false);

    tracker.recordActivity();
    vi.advanceTimersByTime(24 * 60 * MIN_MS);
    expect(onIdle).not.toHaveBeenCalled();

    tracker.destroy();
  });

  it('dynamically reschedules on setTimeoutMinutes and ignores no-op updates', () => {
    const onIdle = vi.fn();
    const tracker = createIdleTracker({ timeoutMinutes: 30, onIdle });

    // Advance 5 minutes, call setTimeoutMinutes with unchanged 30 -> should NOT reset elapsed time
    vi.advanceTimersByTime(5 * MIN_MS);
    tracker.setTimeoutMinutes(30);

    // Changing to 10 minutes reschedules from now
    tracker.setTimeoutMinutes(10);
    vi.advanceTimersByTime(9 * MIN_MS);
    expect(onIdle).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1 * MIN_MS);
    expect(onIdle).toHaveBeenCalledTimes(1);
    expect(tracker.isIdle()).toBe(true);

    // Setting timeout to 0 disables after wake
    tracker.wake();
    tracker.setTimeoutMinutes(0);
    vi.advanceTimersByTime(120 * MIN_MS);
    expect(onIdle).toHaveBeenCalledTimes(1);
    expect(tracker.isIdle()).toBe(false);

    tracker.destroy();
  });

  it('clears all timers on destroy()', () => {
    const onIdle = vi.fn();
    const tracker = createIdleTracker({ timeoutMinutes: 30, onIdle });

    tracker.destroy();
    vi.advanceTimersByTime(60 * MIN_MS);
    expect(onIdle).not.toHaveBeenCalled();
    expect(tracker.isIdle()).toBe(false);

    // Subsequent calls after destroy remain safe no-ops
    tracker.recordActivity();
    tracker.setTimeoutMinutes(5);
    vi.advanceTimersByTime(10 * MIN_MS);
    expect(onIdle).not.toHaveBeenCalled();
  });
});

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly url: string;
  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  addEventListener(type: string, cb: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(cb);
  }

  removeEventListener(type: string, cb: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(cb);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = MockWebSocket.CLOSED;
    this.dispatch('close', { code: 1000, reason: 'normal' });
  }

  simulateOpen(): void {
    this.readyState = MockWebSocket.OPEN;
    this.dispatch('open', {});
  }

  simulateMessage(payload: unknown): void {
    this.dispatch('message', { data: JSON.stringify(payload) });
  }

  simulateUnexpectedClose(): void {
    this.readyState = MockWebSocket.CLOSED;
    this.dispatch('close', { code: 1006, reason: 'lost' });
  }

  private dispatch(type: string, event: unknown): void {
    for (const cb of this.listeners.get(type) ?? []) {
      cb(event);
    }
  }
}

const sampleStatus: SystemStatusPayload = {
  state: 'live',
  statusDetail: 'Streaming live',
  activeViewers: 1,
  totalViewers: 1,
  preset: 'balanced',
  resolution: '1280x720',
  fps: 30,
  bitrateKbps: 2000,
  audioStatus: 'active',
  cameraName: 'Logitech C930e',
  cameraOff: false,
  controlsSupported: true,
  idleTimeoutMinutes: 30,
  sleepGraceSeconds: 20,
};

const sampleControls: CameraControl[] = [
  {
    id: 'brightness',
    label: 'Brightness',
    group: 'image',
    type: 'int',
    min: 0,
    max: 255,
    step: 1,
    defaultValue: 128,
    value: 128,
    inactive: false,
  },
];

const sampleSnap1: SnapshotRecord = {
  id: '20261212_001',
  filename: '20261212_001.jpg',
  createdAt: '2026-12-12T10:00:00.000Z',
  width: 1280,
  height: 720,
  sizeBytes: 42000,
};

const sampleSnap2: SnapshotRecord = {
  id: '20261212_002',
  filename: '20261212_002.jpg',
  createdAt: '2026-12-12T10:05:00.000Z',
  width: 1280,
  height: 720,
  sizeBytes: 45000,
};

const sampleTelemetry: HostTelemetry = {
  cpuPercent: 18,
  cpuTempC: 48.2,
  memUsedMb: 512,
  memTotalMb: 7800,
  hostUptimeSec: 3600,
  appUptimeSec: 120,
};

describe('useCambotSocket', () => {
  const originalWebSocket = globalThis.WebSocket;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    MockWebSocket.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.stubGlobal('WebSocket', originalWebSocket);
    vi.stubGlobal('fetch', originalFetch);
    vi.restoreAllMocks();
  });

  it('waits for PIN login when authRequired and authenticated is false, then connects /ws and syncs state', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ authRequired: true, authenticated: false }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, authRequired: true, authenticated: true }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const { result, unmount } = renderHook(() => useCambotSocket());

    await waitFor(() => {
      expect(result.current.authRequired).toBe(true);
    });
    expect(MockWebSocket.instances).toHaveLength(0);

    let loginResult = false;
    await act(async () => {
      loginResult = await result.current.actions.loginPin('1234');
    });
    expect(loginResult).toBe(true);

    await waitFor(() => {
      expect(result.current.authRequired).toBe(false);
      expect(MockWebSocket.instances).toHaveLength(1);
    });

    const ws = MockWebSocket.instances[0];
    expect(ws.url).toMatch(/^wss?:\/\/.*\/ws$/);

    act(() => {
      ws.simulateOpen();
    });

    expect(result.current.connected).toBe(true);
    expect(JSON.parse(ws.sent[0])).toEqual({
      type: 'hello',
      visible: true,
      active: true,
    });

    act(() => {
      ws.simulateMessage({ type: 'status', payload: sampleStatus });
      ws.simulateMessage({ type: 'controls', payload: sampleControls });
      ws.simulateMessage({ type: 'snapshots', payload: [sampleSnap1] });
      ws.simulateMessage({ type: 'snapshotCreated', payload: sampleSnap2 });
      // Duplicate snapshotCreated should not create duplicate entry
      ws.simulateMessage({ type: 'snapshotCreated', payload: sampleSnap2 });
      ws.simulateMessage({ type: 'telemetry', payload: sampleTelemetry });
      ws.simulateMessage({ type: 'ping' });
    });

    expect(result.current.status).toEqual(sampleStatus);
    expect(result.current.controls).toEqual(sampleControls);
    expect(result.current.snapshots.map((s) => s.id)).toEqual([
      '20261212_002',
      '20261212_001',
    ]);
    expect(result.current.telemetry).toEqual(sampleTelemetry);
    expect(ws.sent.map((m) => JSON.parse(m))).toContainEqual({ type: 'pong' });

    unmount();
  });

  it('sends activity:false on idle, wake+activity:true on wakeFromIdle, and reconnects with backoff', async () => {
    vi.useFakeTimers();

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ authRequired: false, authenticated: true }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result, unmount } = renderHook(() => useCambotSocket());

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(MockWebSocket.instances).toHaveLength(1);
    const ws1 = MockWebSocket.instances[0];

    act(() => {
      ws1.simulateOpen();
      ws1.simulateMessage({
        type: 'status',
        payload: { ...sampleStatus, idleTimeoutMinutes: 10 },
      });
    });

    // Advance 10 minutes without interaction -> viewer becomes idle
    act(() => {
      vi.advanceTimersByTime(10 * MIN_MS);
    });

    expect(result.current.isViewerIdle).toBe(true);
    expect(ws1.sent.map((m) => JSON.parse(m))).toContainEqual({
      type: 'activity',
      active: false,
    });

    // wakeFromIdle clears idle state and notifies server
    act(() => {
      result.current.wakeFromIdle();
    });

    expect(result.current.isViewerIdle).toBe(false);
    const sentMessages = ws1.sent.map((m) => JSON.parse(m));
    expect(sentMessages).toContainEqual({ type: 'wake' });
    expect(sentMessages).toContainEqual({ type: 'activity', active: true });

    // Unexpected close triggers exponential backoff: 1s -> 2s -> 5s
    act(() => {
      ws1.simulateUnexpectedClose();
    });
    expect(result.current.connected).toBe(false);

    act(() => {
      vi.advanceTimersByTime(999);
    });
    expect(MockWebSocket.instances).toHaveLength(1);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(MockWebSocket.instances).toHaveLength(2);

    act(() => {
      MockWebSocket.instances[1].simulateUnexpectedClose();
      vi.advanceTimersByTime(1999);
    });
    expect(MockWebSocket.instances).toHaveLength(2);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(MockWebSocket.instances).toHaveLength(3);

    act(() => {
      MockWebSocket.instances[2].simulateUnexpectedClose();
      vi.advanceTimersByTime(4999);
    });
    expect(MockWebSocket.instances).toHaveLength(3);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(MockWebSocket.instances).toHaveLength(4);

    unmount();
  });

  it('forwards actions to REST API with same-origin credentials, handles 204/401, and sends visibilitychange', async () => {
    const fetchMock = vi
      .fn()
      // 1. getAuthStatus
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ authRequired: false, authenticated: true }),
      })
      // 2. captureSnapshot -> 201
      .mockResolvedValueOnce({
        ok: true,
        status: 201,
        json: async () => sampleSnap1,
      })
      // 3. deleteSnapshot -> 204
      .mockResolvedValueOnce({
        ok: true,
        status: 204,
      })
      // 4. setPreset -> 401 session expired
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        json: async () => ({ error: 'Authentication required' }),
      });

    vi.stubGlobal('fetch', fetchMock);

    const { result, unmount } = renderHook(() => useCambotSocket());

    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });

    const ws = MockWebSocket.instances[0];
    act(() => {
      ws.simulateOpen();
    });

    // Simulate page visibility change to hidden
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(ws.sent.map((m) => JSON.parse(m))).toContainEqual({
      type: 'visibility',
      visible: false,
    });

    // Capture snapshot adds record to state
    await act(async () => {
      const snap = await result.current.actions.captureSnapshot();
      expect(snap).toEqual(sampleSnap1);
    });
    expect(result.current.snapshots).toEqual([sampleSnap1]);
    expect(fetchMock.mock.calls[1][0]).toBe('/api/snapshots');
    expect(fetchMock.mock.calls[1][1]).toMatchObject({
      method: 'POST',
      credentials: 'same-origin',
    });

    // Delete snapshot handles 204 empty response cleanly
    await act(async () => {
      await result.current.actions.deleteSnapshot(sampleSnap1.id);
    });
    expect(result.current.snapshots).toEqual([]);
    expect(fetchMock.mock.calls[2][0]).toBe('/api/snapshots/20261212_001');
    expect(fetchMock.mock.calls[2][1]).toMatchObject({
      method: 'DELETE',
      credentials: 'same-origin',
    });

    // 401 on an action restores authRequired=true and records error
    await act(async () => {
      await result.current.actions.setPreset('low');
    });
    expect(result.current.authRequired).toBe(true);
    expect(result.current.lastError).toBe('Authentication required');

    // Restore visibilityState getter
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });
    unmount();
  });

  it('wakes idle tracker on PIN unlock after sitting idle and returns boolean from setControl', async () => {
    vi.useFakeTimers();

    const fetchMock = vi
      .fn()
      // 1. getAuthStatus -> authRequired
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ authRequired: true, authenticated: false }),
      })
      // 2. loginPin -> success
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, authRequired: true, authenticated: true }),
      })
      // 3. setControl -> success
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          controls: [{ ...sampleControls[0], value: 180 }],
        }),
      })
      // 4. setControl -> 400 error
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        json: async () => ({ error: 'Control out of range' }),
      });

    vi.stubGlobal('fetch', fetchMock);

    const { result, unmount } = renderHook(() => useCambotSocket());

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.authRequired).toBe(true);

    // Sit idle on <PinGate> past default 30-minute timeout
    act(() => {
      vi.advanceTimersByTime(30 * MIN_MS);
    });
    expect(result.current.isViewerIdle).toBe(true);

    // Unlock with PIN: must clear isViewerIdle and connect WS with hello active: true
    let loggedIn = false;
    await act(async () => {
      loggedIn = await result.current.actions.loginPin('1234');
    });
    expect(loggedIn).toBe(true);
    expect(result.current.isViewerIdle).toBe(false);
    expect(result.current.authRequired).toBe(false);
    expect(MockWebSocket.instances).toHaveLength(1);

    const ws = MockWebSocket.instances[0];
    act(() => {
      ws.simulateOpen();
    });
    expect(JSON.parse(ws.sent[0])).toEqual({
      type: 'hello',
      visible: true,
      active: true,
    });

    // setControl returns true on success and false (with lastError) on failure
    let okResult = false;
    await act(async () => {
      okResult = await result.current.actions.setControl('brightness', 180);
    });
    expect(okResult).toBe(true);
    expect(result.current.controls[0].value).toBe(180);
    expect(result.current.lastError).toBeNull();

    let failResult = true;
    await act(async () => {
      failResult = await result.current.actions.setControl('brightness', 999);
    });
    expect(failResult).toBe(false);
    expect(result.current.lastError).toBe('Control out of range');

    unmount();
  });
});
