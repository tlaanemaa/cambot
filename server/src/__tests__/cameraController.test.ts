import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CameraControl, QualityPreset, SystemStatusPayload } from '@cambot/shared';
import { loadConfig, type AppConfig } from '../config.js';
import { CameraController } from '../lifecycle/cameraController.js';
import type {
  CameraAdapter,
  CameraSessionInfo,
  FaultInjectionMode,
} from '../media/cameraAdapters.js';
import type { StreamStats } from '../media/go2rtcManager.js';
import { StateStore } from '../state/stateStore.js';

function makeControls(): CameraControl[] {
  return [
    {
      id: 'zoom_absolute',
      label: 'Zoom Absolute',
      group: 'framing',
      type: 'int',
      min: 100,
      max: 500,
      step: 1,
      defaultValue: 100,
      value: 100,
      inactive: false,
    },
    {
      id: 'focus_automatic_continuous',
      label: 'Focus Automatic Continuous',
      group: 'focus',
      type: 'bool',
      defaultValue: 1,
      value: 1,
      inactive: false,
    },
    {
      id: 'focus_absolute',
      label: 'Focus Absolute',
      group: 'focus',
      type: 'int',
      min: 0,
      max: 250,
      step: 5,
      defaultValue: 0,
      value: 0,
      inactive: true,
    },
  ];
}

function makeSession(
  overrides: Partial<CameraSessionInfo> = {},
  preset: QualityPreset = 'balanced',
): CameraSessionInfo {
  const resMap: Record<QualityPreset, { res: string; fps: number; br: number }> = {
    low: { res: '854x480', fps: 15, br: 800 },
    balanced: { res: '1280x720', fps: 30, br: 2000 },
    crisp: { res: '1920x1080', fps: 30, br: 4000 },
  };
  const info = resMap[preset];
  return {
    cameraKey: 'usb-logitech-c930e',
    cameraName: 'Logitech Webcam C930e',
    videoSource: `exec:ffmpeg -video ${preset}`,
    audioSource: 'exec:ffmpeg -audio hw:1,0',
    resolution: info.res,
    fps: info.fps,
    bitrateKbps: info.br,
    controlsSupported: true,
    ...overrides,
  };
}

function createMockGo2Rtc() {
  return {
    setStreamSources: vi.fn(async (_name: string, _sources: string[]) => {}),
    deleteStream: vi.fn(async (_name: string) => {}),
    getStreamStats: vi.fn(
      async (_name: string): Promise<StreamStats> => ({
        active: true,
        videoBytes: 1000,
        audioBytes: 500,
        producerCount: 2,
      }),
    ),
    grabSnapshotJpeg: vi.fn(async (_name: string) => Buffer.from([0xff, 0xd8, 0xff, 0xd9])),
  };
}

function createMockAdapter(initialControls: CameraControl[] = makeControls()) {
  let controls = initialControls.map((c) => ({ ...c }));

  const adapter: CameraAdapter & {
    prepareSession: ReturnType<typeof vi.fn>;
    getControls: ReturnType<typeof vi.fn>;
    setControl: ReturnType<typeof vi.fn>;
    resetControlsToDefaults: ReturnType<typeof vi.fn>;
    resetUsbDevice: ReturnType<typeof vi.fn>;
    powerCycleUsbHub: ReturnType<typeof vi.fn>;
    injectFault: ReturnType<typeof vi.fn>;
  } = {
    prepareSession: vi.fn(async (preset: QualityPreset) => makeSession({}, preset)),
    getControls: vi.fn(async () => controls.map((c) => ({ ...c }))),
    setControl: vi.fn(async (id: string, value: number) => {
      const target = controls.find((c) => c.id === id);
      if (!target) {
        throw new Error(`Unknown control ${id}`);
      }
      target.value = value;
      const autoFocus = controls.find((c) => c.id === 'focus_automatic_continuous');
      const absFocus = controls.find((c) => c.id === 'focus_absolute');
      if (autoFocus && absFocus) {
        absFocus.inactive = autoFocus.value !== 0;
      }
      return controls.map((c) => ({ ...c }));
    }),
    resetControlsToDefaults: vi.fn(async () => {
      controls = controls.map((c) => ({ ...c, value: c.defaultValue }));
      return controls.map((c) => ({ ...c }));
    }),
    resetUsbDevice: vi.fn(async () => true),
    powerCycleUsbHub: vi.fn(async () => false),
    injectFault: vi.fn((_mode: FaultInjectionMode) => {}),
  };

  return adapter;
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

describe('CameraController', () => {
  let tempDir: string;
  let config: AppConfig;
  let stateStore: StateStore;

  beforeEach(async () => {
    vi.useFakeTimers();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cambot-ctrl-test-'));
    config = loadConfig({
      DATA_DIR: tempDir,
      SLEEP_GRACE_SECONDS: '20',
      VIEWER_IDLE_TIMEOUT_MINUTES: '30',
      ALLOW_USB_POWER_CYCLE: 'false',
    });
    stateStore = new StateStore(tempDir);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('wakes on first active viewer, holds live across multi-viewer handoff, cancels sleep before 20s, and sleeps at 20s', async () => {
    const go2rtc = createMockGo2Rtc();
    const adapter = createMockAdapter();
    const controller = new CameraController({ config, stateStore, go2rtc, adapter });

    const statuses: SystemStatusPayload[] = [];
    controller.on('statusChanged', (s: SystemStatusPayload) => statuses.push(s));

    await controller.init();
    expect(controller.getStatus().state).toBe('sleeping');
    await expect(controller.captureSnapshot()).rejects.toThrow(/sleeping/i);

    // 0 -> 1 active viewer triggers sleeping -> waking -> live
    controller.onActiveViewersChanged(1, 1);
    await flushMicrotasks();

    expect(controller.getStatus().state).toBe('live');
    expect(controller.getStatus().audioStatus).toBe('active');
    expect(controller.getStatus().cameraName).toBe('Logitech Webcam C930e');
    expect(go2rtc.setStreamSources).toHaveBeenCalledWith('cambot', [
      'exec:ffmpeg -video balanced',
      'exec:ffmpeg -audio hw:1,0',
      'ffmpeg:cambot#video=mjpeg',
    ]);
    expect(statuses.some((s) => s.state === 'waking')).toBe(true);
    expect(statuses.at(-1)?.state).toBe('live');

    // captureSnapshot delegates when live
    const jpeg = await controller.captureSnapshot();
    expect(jpeg.length).toBeGreaterThan(0);
    expect(go2rtc.grabSnapshotJpeg).toHaveBeenCalledWith('cambot');

    // Multi-viewer handoff: 2 -> 1 keeps stream live with zero sleep timer
    let videoBytes = 1000;
    let audioBytes = 500;
    go2rtc.getStreamStats.mockImplementation(async () => {
      videoBytes += 1000;
      audioBytes += 500;
      return { active: true, videoBytes, audioBytes, producerCount: 2 };
    });

    controller.onActiveViewersChanged(2, 2);
    controller.onActiveViewersChanged(1, 2);
    await vi.advanceTimersByTimeAsync(25_000);

    expect(controller.getStatus().state).toBe('live');
    expect(controller.getStatus().activeViewers).toBe(1);
    expect(controller.getStatus().totalViewers).toBe(2);
    expect(go2rtc.deleteStream).not.toHaveBeenCalled();

    // 1 -> 0 starts 20s grace timer; returning at 15s cancels sleep cleanly
    controller.onActiveViewersChanged(0, 1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(controller.getStatus().state).toBe('live');
    expect(go2rtc.deleteStream).not.toHaveBeenCalled();

    controller.onActiveViewersChanged(1, 1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(controller.getStatus().state).toBe('live');
    expect(go2rtc.deleteStream).not.toHaveBeenCalled();

    // Dropping to 0 for full 20s sleeps the camera
    controller.onActiveViewersChanged(0, 0);
    await vi.advanceTimersByTimeAsync(20_000);
    await flushMicrotasks();

    expect(controller.getStatus().state).toBe('sleeping');
    expect(controller.getStatus().audioStatus).toBe('disabled');
    expect(go2rtc.deleteStream).toHaveBeenCalledWith('cambot');

    await controller.shutdown();
  });

  it('enforces Camera Off override, persists across restarts, and wakes/sleeps cleanly when turned back on', async () => {
    const go2rtc = createMockGo2Rtc();
    const adapter = createMockAdapter();
    const controller = new CameraController({ config, stateStore, go2rtc, adapter });
    await controller.init();

    controller.onActiveViewersChanged(1, 1);
    await flushMicrotasks();
    expect(controller.getStatus().state).toBe('live');

    // Start grace timer then toggle Camera Off immediately
    controller.onActiveViewersChanged(0, 0);
    const offStatus = await controller.setCameraOff(true);
    expect(offStatus.state).toBe('off');
    expect(offStatus.cameraOff).toBe(true);
    expect(go2rtc.deleteStream).toHaveBeenCalledWith('cambot');

    // Viewers joining while Camera Off must NOT wake the camera
    controller.onActiveViewersChanged(1, 1);
    await flushMicrotasks();
    expect(controller.getStatus().state).toBe('off');
    expect(adapter.prepareSession).toHaveBeenCalledTimes(1);

    // Verify advancing past grace period does not change off state
    await vi.advanceTimersByTimeAsync(25_000);
    expect(controller.getStatus().state).toBe('off');
    await controller.shutdown();

    // Fresh controller boots directly into 'off' from persisted StateStore
    const go2rtc2 = createMockGo2Rtc();
    const adapter2 = createMockAdapter();
    const controller2 = new CameraController({
      config,
      stateStore: new StateStore(tempDir),
      go2rtc: go2rtc2,
      adapter: adapter2,
    });
    await controller2.init();
    expect(controller2.getStatus().state).toBe('off');
    expect(controller2.getStatus().cameraOff).toBe(true);

    // Turning Camera On with 0 active viewers returns to 'sleeping'
    const sleepStatus = await controller2.setCameraOff(false);
    expect(sleepStatus.state).toBe('sleeping');
    expect(sleepStatus.cameraOff).toBe(false);
    expect(adapter2.prepareSession).not.toHaveBeenCalled();

    // Turning Camera Off then back On while activeViewers > 0 wakes to 'live'
    await controller2.setCameraOff(true);
    controller2.onActiveViewersChanged(1, 1);
    await flushMicrotasks();
    expect(controller2.getStatus().state).toBe('off');

    const liveStatus = await controller2.setCameraOff(false);
    expect(liveStatus.state).toBe('live');
    expect(liveStatus.cameraOff).toBe(false);
    expect(adapter2.prepareSession).toHaveBeenCalledTimes(1);

    await controller2.shutdown();
  });

  it('aborts an in-flight wake cleanly when setCameraOff(true) arrives mid-discovery', async () => {
    let resolveSession!: (val: CameraSessionInfo | null) => void;
    const go2rtc = createMockGo2Rtc();
    const adapter = createMockAdapter();
    adapter.prepareSession.mockImplementationOnce(
      () =>
        new Promise<CameraSessionInfo | null>((resolve) => {
          resolveSession = resolve;
        }),
    );

    const controller = new CameraController({ config, stateStore, go2rtc, adapter });
    await controller.init();

    controller.onActiveViewersChanged(1, 1);
    await flushMicrotasks(2);
    expect(controller.getStatus().state).toBe('waking');

    const offPromise = controller.setCameraOff(true);
    resolveSession(makeSession());
    const status = await offPromise;

    expect(status.state).toBe('off');
    expect(go2rtc.setStreamSources).not.toHaveBeenCalled();
    await controller.shutdown();
  });

  it('replays persisted preset & controls in dependency order, skips unknown IDs, persists changes, resets defaults, and switches presets', async () => {
    await stateStore.load();
    await stateStore.setPreset('low');
    await stateStore.setCameraControl('usb-logitech-c930e', 'focus_absolute', 40);
    await stateStore.setCameraControl('usb-logitech-c930e', 'focus_automatic_continuous', 0);
    await stateStore.setCameraControl('usb-logitech-c930e', 'unknown_ctrl', 9);

    const go2rtc = createMockGo2Rtc();
    const adapter = createMockAdapter();
    const controller = new CameraController({ config, stateStore, go2rtc, adapter });
    const controlsEvents: CameraControl[][] = [];
    controller.on('controlsChanged', (ctrls: CameraControl[]) => controlsEvents.push(ctrls));

    await controller.init();
    controller.onActiveViewersChanged(1, 1);
    await flushMicrotasks(12);

    expect(adapter.prepareSession).toHaveBeenCalledWith('low', { preferSoftwareEncode: false });
    expect(adapter.setControl.mock.calls).toEqual([
      ['focus_automatic_continuous', 0],
      ['focus_absolute', 40],
    ]);
    expect(controller.getStatus().preset).toBe('low');

    // setControl persists under cameraKey and emits controlsChanged
    adapter.setControl.mockClear();
    const updated = await controller.setControl('zoom_absolute', 150);
    expect(updated.find((c) => c.id === 'zoom_absolute')?.value).toBe(150);
    expect(stateStore.get().controlsByCamera['usb-logitech-c930e']?.zoom_absolute).toBe(150);
    expect(controlsEvents.length).toBeGreaterThanOrEqual(2);

    // resetControlsToDefaults resets adapter controls and clears stored overrides
    const reset = await controller.resetControlsToDefaults();
    expect(adapter.resetControlsToDefaults).toHaveBeenCalledTimes(1);
    expect(reset.find((c) => c.id === 'zoom_absolute')?.value).toBe(100);
    expect(stateStore.get().controlsByCamera['usb-logitech-c930e']).toBeUndefined();

    // setPreset persists and restarts stream cleanly when live
    go2rtc.setStreamSources.mockClear();
    const crispStatus = await controller.setPreset('crisp');
    expect(crispStatus.preset).toBe('crisp');
    expect(crispStatus.state).toBe('live');
    expect(crispStatus.resolution).toBe('1920x1080');
    expect(stateStore.get().preset).toBe('crisp');
    expect(adapter.prepareSession).toHaveBeenLastCalledWith('crisp', {
      preferSoftwareEncode: false,
    });
    expect(go2rtc.setStreamSources).toHaveBeenCalledWith('cambot', [
      'exec:ffmpeg -video crisp',
      'exec:ffmpeg -audio hw:1,0',
      'ffmpeg:cambot#video=mjpeg',
    ]);

    await controller.shutdown();
  });

  it('retries failed audio up to 2 times then drops audio without interrupting live video or triggering USB recovery', async () => {
    const go2rtc = createMockGo2Rtc();
    let videoBytes = 0;
    go2rtc.getStreamStats.mockImplementation(async () => {
      videoBytes += 2000;
      return {
        active: true,
        videoBytes,
        audioBytes: 0,
        producerCount: 2,
      };
    });

    const adapter = createMockAdapter();
    const controller = new CameraController({
      config,
      stateStore,
      go2rtc,
      adapter,
      timers: {
        watchdogPollMs: 5_000,
        videoStallMs: 12_000,
        audioRetryDelayMs: 5_000,
      },
    });

    await controller.init();
    controller.onActiveViewersChanged(1, 1);
    await flushMicrotasks(12);

    expect(controller.getStatus().state).toBe('live');
    expect(controller.getStatus().audioStatus).toBe('active');
    expect(go2rtc.setStreamSources).toHaveBeenCalledTimes(1);

    // Poll 1 (5s): retry 1
    await vi.advanceTimersByTimeAsync(5_000);
    expect(controller.getStatus().state).toBe('live');
    expect(controller.getStatus().audioStatus).toBe('active');
    expect(go2rtc.setStreamSources).toHaveBeenCalledTimes(2);
    expect(go2rtc.setStreamSources).toHaveBeenLastCalledWith('cambot', [
      'exec:ffmpeg -video balanced',
      'exec:ffmpeg -audio hw:1,0',
      'ffmpeg:cambot#video=mjpeg',
    ]);

    // Poll 2 (10s): retry 2
    await vi.advanceTimersByTimeAsync(5_000);
    expect(controller.getStatus().state).toBe('live');
    expect(go2rtc.setStreamSources).toHaveBeenCalledTimes(3);
    expect(go2rtc.setStreamSources).toHaveBeenLastCalledWith('cambot', [
      'exec:ffmpeg -video balanced',
      'exec:ffmpeg -audio hw:1,0',
      'ffmpeg:cambot#video=mjpeg',
    ]);

    // Poll 3 (15s): drops audio source and keeps video live
    await vi.advanceTimersByTimeAsync(5_000);
    expect(controller.getStatus().state).toBe('live');
    expect(controller.getStatus().audioStatus).toBe('unavailable');
    expect(go2rtc.setStreamSources).toHaveBeenCalledTimes(4);
    expect(go2rtc.setStreamSources).toHaveBeenLastCalledWith('cambot', [
      'exec:ffmpeg -video balanced',
      'ffmpeg:cambot#video=mjpeg',
    ]);

    // Poll 4 (20s): remains stable video-only without re-registering or USB recovery
    await vi.advanceTimersByTimeAsync(5_000);
    expect(go2rtc.setStreamSources).toHaveBeenCalledTimes(4);
    expect(adapter.prepareSession).toHaveBeenCalledTimes(1);
    expect(adapter.resetUsbDevice).not.toHaveBeenCalled();
    expect(adapter.powerCycleUsbHub).not.toHaveBeenCalled();

    await controller.shutdown();
  });

  it('goes live immediately with audioStatus unavailable when no audio device is present', async () => {
    const go2rtc = createMockGo2Rtc();
    const adapter = createMockAdapter();
    adapter.prepareSession.mockResolvedValueOnce(makeSession({ audioSource: null }));

    const controller = new CameraController({ config, stateStore, go2rtc, adapter });
    await controller.init();
    controller.onActiveViewersChanged(1, 1);
    await flushMicrotasks(12);

    expect(controller.getStatus().state).toBe('live');
    expect(controller.getStatus().audioStatus).toBe('unavailable');
    expect(go2rtc.setStreamSources).toHaveBeenCalledWith('cambot', [
      'exec:ffmpeg -video balanced',
      'ffmpeg:cambot#video=mjpeg',
    ]);

    await controller.shutdown();
  });

  it('escalates 3-tier watchdog recovery (Tier 1 hw -> Tier 1 sw -> Tier 2 USB reset -> Tier 3 hub cycle) and runs exponential backoff 30s -> 60s -> 300s', async () => {
    const hubConfig = loadConfig({
      DATA_DIR: tempDir,
      ALLOW_USB_POWER_CYCLE: 'true',
    });
    const go2rtc = createMockGo2Rtc();
    // Video starts at 1000 bytes then stalls permanently
    go2rtc.getStreamStats.mockResolvedValue({
      active: true,
      videoBytes: 1000,
      audioBytes: 0,
      producerCount: 1,
    });

    const adapter = createMockAdapter();
    adapter.powerCycleUsbHub.mockResolvedValue(true);

    const controller = new CameraController({
      config: hubConfig,
      stateStore,
      go2rtc,
      adapter,
    });

    const statesSeen: string[] = [];
    controller.on('statusChanged', (s: SystemStatusPayload) => statesSeen.push(s.state));

    await controller.init();
    controller.onActiveViewersChanged(1, 1);
    await flushMicrotasks(12);
    expect(controller.getStatus().state).toBe('live');

    // Make all recovery attempts fail discovery so escalation runs cleanly end-to-end
    adapter.prepareSession.mockResolvedValue(null);

    // Polls at 5s, 10s, 15s -> at 15s, videoBytes stalled >= 12s -> triggers recovery
    await vi.advanceTimersByTimeAsync(15_000);
    await flushMicrotasks();

    // Recovery runs Tier 1 (hw + sw), Tier 2 (resetUsbDevice + 3s wait), Tier 3 (powerCycleUsbHub + 5s wait)
    expect(adapter.resetUsbDevice).toHaveBeenCalledTimes(1);
    // Still waiting 3s USB reset + 5s hub cycle
    await vi.advanceTimersByTimeAsync(3_000);
    await flushMicrotasks();
    expect(adapter.powerCycleUsbHub).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5_000);
    await flushMicrotasks();

    // Verify exact Tier 1 call options: hw first, then sw
    expect(adapter.prepareSession).toHaveBeenNthCalledWith(1, 'balanced', {
      preferSoftwareEncode: false,
    });
    expect(adapter.prepareSession).toHaveBeenNthCalledWith(2, 'balanced', {
      preferSoftwareEncode: false,
    });
    expect(adapter.prepareSession).toHaveBeenNthCalledWith(3, 'balanced', {
      preferSoftwareEncode: true,
    });
    expect(adapter.prepareSession).toHaveBeenCalledTimes(5); // wake + t1.1 + t1.2 + t2 + t3

    expect(statesSeen).toContain('recovering');
    expect(controller.getStatus().state).toBe('error');
    expect(controller.getStatus().statusDetail).toContain('No USB camera detected');

    // Exponential backoff: 30s -> 60s -> 300s
    adapter.prepareSession.mockClear();

    await vi.advanceTimersByTimeAsync(29_999);
    expect(adapter.prepareSession).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(adapter.prepareSession).toHaveBeenCalledTimes(1);
    expect(controller.getStatus().state).toBe('error');

    await vi.advanceTimersByTimeAsync(59_999);
    expect(adapter.prepareSession).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(adapter.prepareSession).toHaveBeenCalledTimes(2);
    expect(controller.getStatus().state).toBe('error');

    await vi.advanceTimersByTimeAsync(299_999);
    expect(adapter.prepareSession).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(adapter.prepareSession).toHaveBeenCalledTimes(3);

    // Cancelling backoff when all viewers leave stops retries
    controller.onActiveViewersChanged(0, 0);
    await vi.advanceTimersByTimeAsync(400_000);
    expect(adapter.prepareSession).toHaveBeenCalledTimes(3);

    await controller.shutdown();
  });

  it('skips Tier 3 hub power cycle when allowUsbPowerCycle is false and recovers softly across stalled restarts', async () => {
    const go2rtc = createMockGo2Rtc();
    go2rtc.getStreamStats.mockResolvedValue({
      active: true,
      videoBytes: 1000,
      audioBytes: 0,
      producerCount: 2,
    });

    const adapter = createMockAdapter();
    await stateStore.load();
    await stateStore.setCameraControl('usb-logitech-c930e', 'zoom_absolute', 200);

    const controller = new CameraController({ config, stateStore, go2rtc, adapter });
    await controller.init();
    controller.onActiveViewersChanged(1, 1);
    await flushMicrotasks(12);

    // Soft-fail cycle 1: stalled 15s -> Tier 1 Attempt 1 (hw), goes live but still 0 bytes
    await vi.advanceTimersByTimeAsync(15_000);
    await flushMicrotasks();
    expect(adapter.prepareSession).toHaveBeenLastCalledWith('balanced', {
      preferSoftwareEncode: false,
    });

    // Soft-fail cycle 2: stalled 15s -> Tier 1 Attempt 2 (sw)
    await vi.advanceTimersByTimeAsync(15_000);
    await flushMicrotasks();
    expect(adapter.prepareSession).toHaveBeenLastCalledWith('balanced', {
      preferSoftwareEncode: true,
    });

    // Soft-fail cycle 3: stalled 15s -> Tier 2 (USB reset + 3s wait)
    adapter.setControl.mockClear();
    await vi.advanceTimersByTimeAsync(15_000);
    await flushMicrotasks();
    expect(adapter.resetUsbDevice).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3_000);
    await flushMicrotasks();
    // Replays persisted controls after USB reset recovery
    expect(adapter.setControl).toHaveBeenCalledWith('zoom_absolute', 200);

    // Soft-fail cycle 4: allowUsbPowerCycle is false -> skips Tier 3 and enters error
    await vi.advanceTimersByTimeAsync(15_000);
    await flushMicrotasks();
    expect(adapter.powerCycleUsbHub).not.toHaveBeenCalled();
    expect(controller.getStatus().state).toBe('error');

    // Backoff is cancelled if Camera Off is toggled
    await controller.setCameraOff(true);
    adapter.prepareSession.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(adapter.prepareSession).not.toHaveBeenCalled();

    await controller.shutdown();
  });

  it('handles unplugged camera on wake without unhandled rejection and executes manualReset cleanly', async () => {
    const go2rtc = createMockGo2Rtc();
    const adapter = createMockAdapter();
    adapter.prepareSession.mockResolvedValueOnce(null);

    const controller = new CameraController({ config, stateStore, go2rtc, adapter });
    await controller.init();

    controller.onActiveViewersChanged(1, 1);
    await flushMicrotasks();

    expect(controller.getStatus().state).toBe('error');
    expect(controller.getStatus().statusDetail).toContain('No USB camera detected');

    // manualReset recovers via Tier 1 -> Tier 2 if Tier 1 fails
    adapter.prepareSession
      .mockResolvedValueOnce(null) // Tier 1 hw
      .mockResolvedValueOnce(null) // Tier 1 sw
      .mockResolvedValueOnce(makeSession()); // Tier 2 after USB reset

    const resetPromise = controller.manualReset();
    await flushMicrotasks();
    expect(adapter.resetUsbDevice).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3_000);
    const resetStatus = await resetPromise;

    expect(resetStatus.state).toBe('live');

    // manualReset refuses cleanly when Camera Off is enabled
    await controller.setCameraOff(true);
    adapter.prepareSession.mockClear();
    adapter.resetUsbDevice.mockClear();
    await expect(controller.manualReset()).rejects.toThrow(/off/i);
    expect(adapter.prepareSession).not.toHaveBeenCalled();
    expect(adapter.resetUsbDevice).not.toHaveBeenCalled();

    await controller.shutdown();
  });

  it('delegates setFaultInjection and re-applies sources immediately when live', async () => {
    const go2rtc = createMockGo2Rtc();
    const adapter = createMockAdapter();
    const controller = new CameraController({ config, stateStore, go2rtc, adapter });

    await controller.init();
    controller.onActiveViewersChanged(1, 1);
    await flushMicrotasks(12);
    expect(controller.getStatus().state).toBe('live');

    go2rtc.setStreamSources.mockClear();
    await controller.setFaultInjection('audio-fail');

    expect(adapter.injectFault).toHaveBeenCalledWith('audio-fail');
    expect(adapter.prepareSession).toHaveBeenCalledTimes(2);
    expect(go2rtc.setStreamSources).toHaveBeenCalledTimes(1);
    expect(controller.getStatus().state).toBe('live');

    await controller.shutdown();
  });

  it('recovers video-only when audio crashes mid-stream after initially producing bytes, and guards controls when inactive', async () => {
    const go2rtc = createMockGo2Rtc();
    let videoBytes = 0;
    let pollIndex = 0;
    go2rtc.getStreamStats.mockImplementation(async () => {
      pollIndex += 1;
      videoBytes += 1500;
      return {
        active: true,
        videoBytes,
        // Poll 1 advances audio to 500, then audio freezes at 500 mid-stream
        audioBytes: 500,
        producerCount: 2,
      };
    });

    const adapter = createMockAdapter();
    const controller = new CameraController({ config, stateStore, go2rtc, adapter });
    await controller.init();

    // Controls cannot be modified while sleeping
    await expect(controller.setControl('zoom_absolute', 150)).rejects.toThrow(/sleeping/i);
    await expect(controller.resetControlsToDefaults()).rejects.toThrow(/sleeping/i);

    controller.onActiveViewersChanged(1, 1);
    await flushMicrotasks();

    // Poll 1 (5s): audio advances 0 -> 500 (healthy)
    await vi.advanceTimersByTimeAsync(5_000);
    expect(controller.getStatus().audioStatus).toBe('active');
    expect(go2rtc.setStreamSources).toHaveBeenCalledTimes(1);

    // Poll 2 (10s): audio stuck at 500 -> Retry 1
    await vi.advanceTimersByTimeAsync(5_000);
    expect(go2rtc.setStreamSources).toHaveBeenCalledTimes(2);

    // Poll 3 (15s): audio still stuck at 500 -> Retry 2
    await vi.advanceTimersByTimeAsync(5_000);
    expect(go2rtc.setStreamSources).toHaveBeenCalledTimes(3);

    // Poll 4 (20s): drops audio source while keeping state 'live'
    await vi.advanceTimersByTimeAsync(5_000);
    expect(controller.getStatus().state).toBe('live');
    expect(controller.getStatus().audioStatus).toBe('unavailable');
    expect(go2rtc.setStreamSources).toHaveBeenLastCalledWith('cambot', [
      'exec:ffmpeg -video balanced',
      'ffmpeg:cambot#video=mjpeg',
    ]);
    expect(pollIndex).toBe(5);
    expect(adapter.resetUsbDevice).not.toHaveBeenCalled();

    // Shutdown deletes active stream and stops all future polling/sleep timers
    go2rtc.deleteStream.mockClear();
    await controller.shutdown();
    expect(go2rtc.deleteStream).toHaveBeenCalledWith('cambot');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(go2rtc.getStreamStats).toHaveBeenCalledTimes(5);
  });

  it('wakes cleanly with active watchdog when a viewer reconnects while sleep deleteStream is awaiting', async () => {
    const go2rtc = createMockGo2Rtc();
    let resolveDelete!: () => void;
    go2rtc.deleteStream.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveDelete = resolve;
        }),
    );

    const adapter = createMockAdapter();
    const controller = new CameraController({ config, stateStore, go2rtc, adapter });
    await controller.init();

    controller.onActiveViewersChanged(1, 1);
    await flushMicrotasks();
    expect(controller.getStatus().state).toBe('live');

    // Drop to 0 and let 20s sleep grace expire so deleteStream starts awaiting
    controller.onActiveViewersChanged(0, 0);
    await vi.advanceTimersByTimeAsync(20_000);
    await flushMicrotasks(4);
    expect(go2rtc.deleteStream).toHaveBeenCalledTimes(1);

    // Viewer reconnects while deleteStream is still in flight
    controller.onActiveViewersChanged(1, 1);
    resolveDelete();
    await flushMicrotasks(12);

    expect(controller.getStatus().state).toBe('live');
    expect(controller.getStatus().activeViewers).toBe(1);
    expect(adapter.prepareSession).toHaveBeenCalledTimes(2);
    expect(go2rtc.setStreamSources).toHaveBeenCalledTimes(2);

    // Watchdog must still be running on the newly woken stream
    go2rtc.getStreamStats.mockClear();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(go2rtc.getStreamStats).toHaveBeenCalledTimes(1);

    await controller.shutdown();
  });

  it('ignores stale in-flight getStreamStats responses spanning setPreset and setFaultInjection restarts', async () => {
    const go2rtc = createMockGo2Rtc();
    let resolveStalePresetPoll!: (stats: StreamStats) => void;
    let resolveStaleFaultPoll!: (stats: StreamStats) => void;
    let pollCount = 0;

    go2rtc.getStreamStats.mockImplementation(() => {
      pollCount += 1;
      if (pollCount === 1) {
        return Promise.resolve({
          active: true,
          videoBytes: 50_000,
          audioBytes: 1_000,
          producerCount: 2,
        });
      }
      if (pollCount === 2) {
        return new Promise<StreamStats>((resolve) => {
          resolveStalePresetPoll = resolve;
        });
      }
      if (pollCount >= 3 && pollCount <= 6) {
        const idx = pollCount - 2;
        return Promise.resolve({
          active: true,
          videoBytes: idx * 1_000,
          audioBytes: idx * 200,
          producerCount: 2,
        });
      }
      if (pollCount === 7) {
        return new Promise<StreamStats>((resolve) => {
          resolveStaleFaultPoll = resolve;
        });
      }
      const idx = pollCount - 6;
      return Promise.resolve({
        active: true,
        videoBytes: idx * 1_000,
        audioBytes: idx * 200,
        producerCount: 2,
      });
    });

    const adapter = createMockAdapter();
    const controller = new CameraController({ config, stateStore, go2rtc, adapter });
    await controller.init();

    controller.onActiveViewersChanged(1, 1);
    await flushMicrotasks();

    // Poll 1 advances videoBytes to 50_000
    await vi.advanceTimersByTimeAsync(5_000);
    // Poll 2 starts and hangs in flight
    await vi.advanceTimersByTimeAsync(5_000);
    await flushMicrotasks(2);
    expect(pollCount).toBe(2);

    // Switch preset while Poll 2 is in flight -> restarts stream with counter reset to 0
    await controller.setPreset('crisp');
    expect(controller.getStatus().state).toBe('live');

    // Stale Poll 2 resolves with old stream's 100_000 byte count
    resolveStalePresetPoll({
      active: true,
      videoBytes: 100_000,
      audioBytes: 2_000,
      producerCount: 2,
    });
    await flushMicrotasks();

    // New crisp stream starts cleanly from 1_000 -> 4_000 over 20s (> 12s stall threshold)
    await vi.advanceTimersByTimeAsync(20_000);
    await flushMicrotasks();
    expect(controller.getStatus().state).toBe('live');
    expect(adapter.prepareSession).toHaveBeenCalledTimes(2);
    expect(adapter.resetUsbDevice).not.toHaveBeenCalled();

    // Poll 7 starts and hangs in flight across setFaultInjection('clear')
    await vi.advanceTimersByTimeAsync(5_000);
    await flushMicrotasks(2);
    expect(pollCount).toBe(7);

    await controller.setFaultInjection('clear');
    expect(controller.getStatus().state).toBe('live');

    resolveStaleFaultPoll({
      active: true,
      videoBytes: 250_000,
      audioBytes: 5_000,
      producerCount: 2,
    });
    await flushMicrotasks();

    // New stream advances from 1_000 -> 4_000 over 20s without triggering false stall
    await vi.advanceTimersByTimeAsync(20_000);
    await flushMicrotasks();
    expect(controller.getStatus().state).toBe('live');
    expect(adapter.prepareSession).toHaveBeenCalledTimes(3);
    expect(adapter.resetUsbDevice).not.toHaveBeenCalled();

    await controller.shutdown();
  });

  it('skips stall recovery during the 20s sleep grace window and sleeps or resumes cleanly', async () => {
    const go2rtc = createMockGo2Rtc();
    let statsFrozen = false;
    let videoBytes = 1_000;
    let audioBytes = 500;

    go2rtc.getStreamStats.mockImplementation(async () => {
      if (statsFrozen) {
        return { active: false, videoBytes: 0, audioBytes: 0, producerCount: 0 };
      }
      videoBytes += 2_000;
      audioBytes += 500;
      return { active: true, videoBytes, audioBytes, producerCount: 2 };
    });

    const adapter = createMockAdapter();
    const controller = new CameraController({ config, stateStore, go2rtc, adapter });
    await controller.init();

    controller.onActiveViewersChanged(1, 1);
    await flushMicrotasks();
    expect(controller.getStatus().state).toBe('live');

    // Initial poll succeeds at 5s
    await vi.advanceTimersByTimeAsync(5_000);
    expect(controller.getStatus().state).toBe('live');

    // Last viewer leaves: go2rtc stops exec: producers -> stats freeze/inactive
    statsFrozen = true;
    controller.onActiveViewersChanged(0, 0);

    // Advance 18s (past videoStallMs 12s, before sleepGraceSeconds 20s)
    await vi.advanceTimersByTimeAsync(18_000);
    await flushMicrotasks();

    expect(controller.getStatus().state).toBe('live');
    expect(adapter.resetUsbDevice).not.toHaveBeenCalled();
    expect(adapter.prepareSession).toHaveBeenCalledTimes(1);
    expect(go2rtc.deleteStream).not.toHaveBeenCalled();

    // At 20s total grace elapsed, camera sleeps cleanly
    await vi.advanceTimersByTimeAsync(2_000);
    await flushMicrotasks();

    expect(controller.getStatus().state).toBe('sleeping');
    expect(go2rtc.deleteStream).toHaveBeenCalledWith('cambot');
    expect(adapter.resetUsbDevice).not.toHaveBeenCalled();

    // Wake again, leave -> return at 18s cancels sleep cleanly with fresh stall window
    statsFrozen = false;
    controller.onActiveViewersChanged(1, 1);
    await flushMicrotasks();
    expect(controller.getStatus().state).toBe('live');

    await vi.advanceTimersByTimeAsync(5_000);
    statsFrozen = true;
    controller.onActiveViewersChanged(0, 0);

    await vi.advanceTimersByTimeAsync(18_000);
    await flushMicrotasks();
    expect(controller.getStatus().state).toBe('live');

    // Viewer returns at 18s while producer is still warming up (0 bytes on first poll, then restarts at lower byte count)
    controller.onActiveViewersChanged(1, 1);
    await vi.advanceTimersByTimeAsync(2_000); // t=20s (2s after return < 12s stall)
    await flushMicrotasks();
    expect(controller.getStatus().state).toBe('live');

    // Producer restarts with fresh lower byte counters
    go2rtc.getStreamStats.mockImplementation(async () => {
      videoBytes = 800;
      audioBytes = 200;
      return { active: true, videoBytes, audioBytes, producerCount: 2 };
    });
    await vi.advanceTimersByTimeAsync(5_000);
    await flushMicrotasks();

    expect(controller.getStatus().state).toBe('live');
    expect(controller.getStatus().audioStatus).toBe('active');
    expect(adapter.resetUsbDevice).not.toHaveBeenCalled();
    expect(adapter.prepareSession).toHaveBeenCalledTimes(2);

    await controller.shutdown();
  });

  it('yields cleanly inside runRecoveryLadder if last viewer leaves before USB reset', async () => {
    const go2rtc = createMockGo2Rtc();
    go2rtc.getStreamStats.mockResolvedValue({
      active: true,
      videoBytes: 1000,
      audioBytes: 0,
      producerCount: 1,
    });

    const adapter = createMockAdapter();
    const controller = new CameraController({ config, stateStore, go2rtc, adapter });
    await controller.init();

    controller.onActiveViewersChanged(1, 1);
    await flushMicrotasks();
    expect(controller.getStatus().state).toBe('live');

    // Stall at 15s triggers recovery; pause Tier 1 prepareSession and disconnect last viewer mid-step
    let resolveRecoveryStart!: (session: CameraSessionInfo | null) => void;
    adapter.prepareSession.mockImplementationOnce(
      () =>
        new Promise<CameraSessionInfo | null>((resolve) => {
          resolveRecoveryStart = resolve;
        }),
    );

    await vi.advanceTimersByTimeAsync(15_000);
    await flushMicrotasks(2);
    expect(controller.getStatus().state).toBe('recovering');

    controller.onActiveViewersChanged(0, 0);
    resolveRecoveryStart(null);
    await flushMicrotasks(8);

    expect(adapter.resetUsbDevice).not.toHaveBeenCalled();
    expect(adapter.powerCycleUsbHub).not.toHaveBeenCalled();
    expect(controller.getStatus().state).toBe('sleeping');

    await controller.shutdown();
  });

  it('stays in waking until go2rtc reports videoBytes > 0 before transitioning to live', async () => {
    const go2rtc = createMockGo2Rtc();
    let statsPollCount = 0;
    go2rtc.getStreamStats.mockImplementation(async () => {
      statsPollCount += 1;
      if (statsPollCount < 4) {
        return { active: false, videoBytes: 0, audioBytes: 0, producerCount: 0 };
      }
      return { active: true, videoBytes: 42_000, audioBytes: 2_000, producerCount: 2 };
    });

    const adapter = createMockAdapter();
    const controller = new CameraController({
      config,
      stateStore,
      go2rtc,
      adapter,
      timers: { streamReadyPollMs: 250, streamReadyTimeoutMs: 5_000 },
    });
    await controller.init();

    controller.onActiveViewersChanged(1, 1);
    await flushMicrotasks();

    // Still waking while ffmpeg opens camera and produces 0 bytes
    expect(controller.getStatus().state).toBe('waking');
    expect(controller.getStatus().statusDetail).toContain('Waiting for first video frame');

    await vi.advanceTimersByTimeAsync(500);
    await flushMicrotasks();
    expect(controller.getStatus().state).toBe('waking');

    // On 4th poll (750ms), videoBytes > 0 -> transitions to live
    await vi.advanceTimersByTimeAsync(250);
    await flushMicrotasks(12);
    expect(controller.getStatus().state).toBe('live');

    await controller.shutdown();
  });
});
