import { EventEmitter } from 'node:events';
import {
  type AudioStatus,
  type CameraControl,
  type CameraState,
  PRESET_CONFIGS,
  type QualityPreset,
  type SystemStatusPayload,
} from '@cambot/shared';
import type { AppConfig } from '../config.js';
import type {
  CameraAdapter,
  CameraSessionInfo,
  FaultInjectionMode,
} from '../media/cameraAdapters.js';
import type { Go2RtcManager, StreamStats } from '../media/go2rtcManager.js';
import { orderControlsForReplay } from '../media/v4l2Controls.js';
import type { StateStore } from '../state/stateStore.js';

export type Go2RtcControlClient = Pick<
  Go2RtcManager,
  'setStreamSources' | 'deleteStream' | 'getStreamStats' | 'grabSnapshotJpeg'
>;

export interface CameraControllerTimers {
  watchdogPollMs?: number;
  videoStallMs?: number;
  audioRetryDelayMs?: number;
  usbResetWaitMs?: number;
  hubCycleWaitMs?: number;
  backoffMs?: number[];
  streamReadyPollMs?: number;
  streamReadyTimeoutMs?: number;
}

export interface CameraControllerDeps {
  config: AppConfig;
  stateStore: StateStore;
  go2rtc: Go2RtcControlClient;
  adapter: CameraAdapter;
  streamName?: string;
  timers?: CameraControllerTimers;
}

interface ResolvedTimers {
  watchdogPollMs: number;
  videoStallMs: number;
  audioRetryDelayMs: number;
  usbResetWaitMs: number;
  hubCycleWaitMs: number;
  backoffMs: number[];
  streamReadyPollMs: number;
  streamReadyTimeoutMs: number;
}

type StartAttemptResult =
  | { ok: true; session: CameraSessionInfo; initialVideoBytes: number }
  | { ok: false; cancelled: boolean; errorDetail: string };

const DEFAULT_STREAM_NAME = 'cambot';
const DEFAULT_WATCHDOG_POLL_MS = 5_000;
const DEFAULT_VIDEO_STALL_MS = 12_000;
const DEFAULT_AUDIO_RETRY_DELAY_MS = 5_000;
const DEFAULT_USB_RESET_WAIT_MS = 3_000;
const DEFAULT_HUB_CYCLE_WAIT_MS = 5_000;
const DEFAULT_BACKOFF_MS = [30_000, 60_000, 300_000];
const DEFAULT_STREAM_READY_POLL_MS = 250;
const DEFAULT_STREAM_READY_TIMEOUT_MS = 8_000;
const MAX_AUDIO_RETRIES = 2;

function cloneControls(controls: CameraControl[]): CameraControl[] {
  return controls.map((ctrl) => ({
    ...ctrl,
    ...(ctrl.menuItems
      ? { menuItems: ctrl.menuItems.map((item) => ({ ...item })) }
      : {}),
  }));
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message.trim().length > 0
    ? err.message
    : fallback;
}

/**
 * Coordinates camera wake/sleep lifecycle, multi-viewer sleep grace, persisted
 * Camera Off & quality preset state, dependency-ordered UVC control replay,
 * fail-safe decoupled audio, and 3-tier watchdog recovery.
 */
export class CameraController extends EventEmitter {
  private readonly config: AppConfig;
  private readonly stateStore: StateStore;
  private readonly go2rtc: Go2RtcControlClient;
  private readonly adapter: CameraAdapter;
  private readonly streamName: string;
  private readonly timers: ResolvedTimers;

  private state: CameraState = 'sleeping';
  private statusDetail = 'Camera sleeping';
  private activeViewers = 0;
  private totalViewers = 0;
  private preset: QualityPreset = 'balanced';
  private cameraOff = false;
  private audioStatus: AudioStatus = 'disabled';
  private session: CameraSessionInfo | null = null;
  private controls: CameraControl[] = [];

  private opQueue: Promise<void> = Promise.resolve();
  private opGeneration = 0;
  private initialized = false;
  private isShutdown = false;
  private wakePending = false;

  private sleepTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private backoffTimer: ReturnType<typeof setTimeout> | null = null;
  private activeSleepAbort: (() => void) | null = null;

  private lastVideoBytes = 0;
  private videoResetPending = false;
  private lastVideoProgressAt = 0;
  private lastAudioBytes = 0;
  private audioResetPending = false;
  private lastAudioProgressAt = 0;
  private audioRetries = 0;
  private audioActiveInStream = false;

  private recoveryStage = 0;
  private backoffIndex = 0;

  constructor(deps: CameraControllerDeps) {
    super();
    this.config = deps.config;
    this.stateStore = deps.stateStore;
    this.go2rtc = deps.go2rtc;
    this.adapter = deps.adapter;
    this.streamName = deps.streamName ?? DEFAULT_STREAM_NAME;

    const backoff = deps.timers?.backoffMs;
    this.timers = {
      watchdogPollMs: deps.timers?.watchdogPollMs ?? DEFAULT_WATCHDOG_POLL_MS,
      videoStallMs: deps.timers?.videoStallMs ?? DEFAULT_VIDEO_STALL_MS,
      audioRetryDelayMs: deps.timers?.audioRetryDelayMs ?? DEFAULT_AUDIO_RETRY_DELAY_MS,
      usbResetWaitMs: deps.timers?.usbResetWaitMs ?? DEFAULT_USB_RESET_WAIT_MS,
      hubCycleWaitMs: deps.timers?.hubCycleWaitMs ?? DEFAULT_HUB_CYCLE_WAIT_MS,
      backoffMs:
        backoff && backoff.length > 0 ? [...backoff] : [...DEFAULT_BACKOFF_MS],
      streamReadyPollMs: deps.timers?.streamReadyPollMs ?? DEFAULT_STREAM_READY_POLL_MS,
      streamReadyTimeoutMs:
        deps.timers?.streamReadyTimeoutMs ?? DEFAULT_STREAM_READY_TIMEOUT_MS,
    };
  }

  async init(): Promise<void> {
    const persisted = await this.stateStore.load();
    this.initialized = true;
    this.cameraOff = persisted.cameraOff;
    this.preset = persisted.preset;
    this.session = null;
    this.controls = [];
    this.audioActiveInStream = false;
    this.audioStatus = 'disabled';

    if (this.cameraOff) {
      this.setState('off', 'Camera switched off');
    } else {
      this.setState('sleeping', 'Camera sleeping');
      if (this.activeViewers > 0 && !this.isShutdown) {
        this.scheduleWake();
      }
    }
  }

  async shutdown(): Promise<void> {
    if (this.isShutdown) {
      return;
    }

    this.isShutdown = true;
    this.opGeneration += 1;
    this.wakePending = false;
    this.clearAllTimers();
    this.abortActiveSleep();

    await this.enqueue(async () => {
      await this.safeDeleteStream();
      this.session = null;
      this.controls = [];
      this.audioActiveInStream = false;
      this.audioStatus = 'disabled';
    });
  }

  getStatus(): SystemStatusPayload {
    const presetCfg = PRESET_CONFIGS[this.preset];
    return {
      state: this.state,
      statusDetail: this.statusDetail,
      activeViewers: this.activeViewers,
      totalViewers: this.totalViewers,
      preset: this.preset,
      resolution: this.session?.resolution ?? `${presetCfg.width}x${presetCfg.height}`,
      fps: this.session?.fps ?? presetCfg.fps,
      bitrateKbps: this.session?.bitrateKbps ?? presetCfg.bitrateKbps,
      audioStatus: this.audioStatus,
      cameraName: this.session?.cameraName ?? null,
      cameraOff: this.cameraOff,
      controlsSupported: this.session?.controlsSupported ?? false,
      idleTimeoutMinutes: this.config.viewerIdleTimeoutMinutes,
      sleepGraceSeconds: this.config.sleepGraceSeconds,
    };
  }

  getControls(): CameraControl[] {
    return cloneControls(this.controls);
  }

  onActiveViewersChanged(activeCount: number, totalCount?: number): void {
    const prevActive = this.activeViewers;
    const prevTotal = this.totalViewers;
    const nextActive = Math.max(0, Math.trunc(activeCount));
    const nextTotal =
      totalCount !== undefined ? Math.max(0, Math.trunc(totalCount)) : nextActive;

    this.activeViewers = nextActive;
    this.totalViewers = nextTotal;

    const countsChanged = prevActive !== nextActive || prevTotal !== nextTotal;

    if (this.isShutdown) {
      return;
    }

    if (!this.initialized) {
      return;
    }

    if (this.cameraOff) {
      if (countsChanged) {
        this.emitStatus();
      }
      return;
    }

    if (nextActive > 0) {
      const hadSleepTimer = this.sleepTimer !== null;
      this.clearSleepTimer();
      if (hadSleepTimer || (prevActive === 0 && this.state === 'live')) {
        const now = Date.now();
        this.lastVideoProgressAt = now;
        this.lastAudioProgressAt = now;
        this.videoResetPending = true;
        this.audioResetPending = true;
      }
      if (countsChanged) {
        this.emitStatus();
      }
      if (
        this.state === 'sleeping' ||
        (prevActive === 0 && this.state === 'error')
      ) {
        this.clearBackoffTimer();
        this.scheduleWake();
      }
      return;
    }

    // nextActive === 0
    this.clearBackoffTimer();
    this.backoffIndex = 0;
    if (countsChanged) {
      this.emitStatus();
    }
    if (
      this.state === 'live' ||
      this.state === 'waking' ||
      this.state === 'recovering'
    ) {
      this.startSleepTimer();
    }
  }

  async setCameraOff(off: boolean): Promise<SystemStatusPayload> {
    if (this.isShutdown) {
      return this.getStatus();
    }

    this.opGeneration += 1;
    this.wakePending = false;
    this.clearAllTimers();
    this.abortActiveSleep();
    this.cameraOff = Boolean(off);

    return this.enqueue(async () => {
      if (this.isShutdown) {
        return this.getStatus();
      }

      const token = this.opGeneration;
      const persisted = await this.stateStore.setCameraOff(off);
      this.cameraOff = persisted.cameraOff;

      if (this.cameraOff) {
        await this.safeDeleteStream();
        this.clearSessionState();
        this.recoveryStage = 0;
        this.backoffIndex = 0;
        this.setState('off', 'Camera switched off');
        return this.getStatus();
      }

      // Turning Camera On
      this.recoveryStage = 0;
      this.backoffIndex = 0;

      if (this.activeViewers > 0) {
        if (this.state !== 'live') {
          await this.performWake(token);
        }
        return this.getStatus();
      }

      if (this.state !== 'sleeping') {
        await this.safeDeleteStream();
        this.clearSessionState();
        this.setState('sleeping', 'Camera sleeping');
      } else {
        this.emitStatus();
      }
      return this.getStatus();
    });
  }

  async setPreset(preset: QualityPreset): Promise<SystemStatusPayload> {
    if (!Object.hasOwn(PRESET_CONFIGS, preset)) {
      throw new Error(`Invalid quality preset: ${String(preset)}`);
    }
    if (this.isShutdown) {
      return this.getStatus();
    }

    return this.enqueue(async () => {
      if (this.isShutdown) {
        return this.getStatus();
      }

      const prevPreset = this.preset;
      const persisted = await this.stateStore.setPreset(preset);
      this.preset = persisted.preset;

      if (this.cameraOff || this.state === 'off' || this.state === 'sleeping') {
        this.emitStatus();
        return this.getStatus();
      }

      if (this.state === 'live' && prevPreset === this.preset) {
        this.emitStatus();
        return this.getStatus();
      }

      this.opGeneration += 1;
      const token = this.opGeneration;
      this.stopWatchdog();
      this.clearBackoffTimer();
      this.recoveryStage = 0;
      this.backoffIndex = 0;

      await this.safeDeleteStream();
      if (!this.isTokenActive(token)) {
        return this.getStatus();
      }

      this.setState('waking', 'Applying quality preset…');
      const result = await this.attemptStart(token, { preferSoftwareEncode: false });
      if (!result.ok) {
        if (!result.cancelled && this.isTokenActive(token)) {
          this.enterErrorState(result.errorDetail);
        }
        return this.getStatus();
      }

      this.enterLiveState(result.session, result.initialVideoBytes);
      return this.getStatus();
    });
  }

  async setControl(id: string, value: number): Promise<CameraControl[]> {
    this.assertControlsWritable();

    return this.enqueue(async () => {
      this.assertControlsWritable();
      const session = this.session!;

      const updated = await this.adapter.setControl(id, value);
      this.controls = cloneControls(updated);
      const applied = this.controls.find((ctrl) => ctrl.id === id);
      const persistedValue = applied ? applied.value : value;

      await this.stateStore.setCameraControl(
        session.cameraKey,
        id,
        persistedValue,
      );
      this.emit('controlsChanged', this.getControls());
      return this.getControls();
    });
  }

  async resetControlsToDefaults(): Promise<CameraControl[]> {
    this.assertControlsWritable();

    return this.enqueue(async () => {
      this.assertControlsWritable();
      const session = this.session!;

      const reset = await this.adapter.resetControlsToDefaults();
      await this.stateStore.clearCameraControls(session.cameraKey);
      this.controls = cloneControls(reset);
      this.emit('controlsChanged', this.getControls());
      return this.getControls();
    });
  }

  async manualReset(): Promise<SystemStatusPayload> {
    if (this.isShutdown) {
      throw new Error('Camera controller is shut down');
    }
    if (this.cameraOff) {
      throw new Error('Cannot reset camera while Camera Off is enabled');
    }

    this.opGeneration += 1;
    this.wakePending = false;
    this.clearSleepTimer();
    this.clearBackoffTimer();
    this.stopWatchdog();
    this.abortActiveSleep();

    return this.enqueue(async () => {
      if (this.isShutdown) {
        throw new Error('Camera controller is shut down');
      }
      if (this.cameraOff) {
        throw new Error('Cannot reset camera while Camera Off is enabled');
      }

      const token = this.opGeneration;
      this.recoveryStage = 0;
      this.backoffIndex = 0;
      await this.runRecoveryLadder(token, { manual: true });
      return this.getStatus();
    });
  }

  async captureSnapshot(): Promise<Buffer> {
    if (this.state !== 'live') {
      throw new Error(`Cannot capture snapshot while camera is ${this.state}`);
    }
    return this.go2rtc.grabSnapshotJpeg(this.streamName);
  }

  async setFaultInjection(mode: FaultInjectionMode): Promise<void> {
    this.adapter.injectFault?.(mode);
    if (this.isShutdown || this.cameraOff || this.state !== 'live') {
      return;
    }

    await this.enqueue(async () => {
      if (this.isShutdown || this.cameraOff || this.state !== 'live') {
        return;
      }
      this.opGeneration += 1;
      const token = this.opGeneration;
      this.stopWatchdog();
      const result = await this.attemptStart(token, { preferSoftwareEncode: false });
      if (!result.ok) {
        if (!result.cancelled && this.isTokenActive(token)) {
          this.stopWatchdog();
          this.enterErrorState(result.errorDetail);
        }
        return;
      }
      this.recoveryStage = 0;
      this.enterLiveState(result.session, result.initialVideoBytes);
    });
  }

  private assertControlsWritable(): void {
    if (this.isShutdown) {
      throw new Error('Camera controller is shut down');
    }
    if (this.cameraOff) {
      throw new Error('Camera is switched off');
    }
    if (this.state !== 'live' || !this.session) {
      throw new Error(`Cannot modify controls while camera is ${this.state}`);
    }
    if (!this.session.controlsSupported) {
      throw new Error('Camera controls are not supported on this device');
    }
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opQueue.then(fn, fn);
    this.opQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private isTokenActive(token: number): boolean {
    return !this.isShutdown && !this.cameraOff && token === this.opGeneration;
  }

  private setState(state: CameraState, statusDetail: string): void {
    this.state = state;
    this.statusDetail = statusDetail;
    this.emitStatus();
  }

  private emitStatus(): void {
    this.emit('statusChanged', this.getStatus());
  }

  private clearSessionState(): void {
    this.session = null;
    this.audioActiveInStream = false;
    this.audioStatus = 'disabled';
    if (this.controls.length > 0) {
      this.controls = [];
      this.emit('controlsChanged', []);
    }
  }

  private scheduleWake(): void {
    if (this.wakePending || this.isShutdown || this.cameraOff) {
      return;
    }
    this.wakePending = true;
    void this.enqueue(async () => {
      this.wakePending = false;
      if (
        this.isShutdown ||
        this.cameraOff ||
        this.activeViewers === 0 ||
        (this.state !== 'sleeping' && this.state !== 'error')
      ) {
        return;
      }
      const token = this.opGeneration;
      await this.performWake(token);
    });
  }

  private async performWake(token: number): Promise<void> {
    if (!this.isTokenActive(token)) {
      return;
    }

    this.recoveryStage = 0;
    this.setState('waking', 'Discovering camera…');
    const result = await this.attemptStart(token, { preferSoftwareEncode: false });
    if (!result.ok) {
      if (!result.cancelled && this.isTokenActive(token)) {
        await this.safeDeleteStream();
        this.enterErrorState(result.errorDetail);
      }
      return;
    }

    this.backoffIndex = 0;
    this.enterLiveState(result.session, result.initialVideoBytes);
  }

  private async attemptStart(
    token: number,
    opts: { preferSoftwareEncode: boolean },
  ): Promise<StartAttemptResult> {
    let session: CameraSessionInfo | null;
    try {
      session = await this.adapter.prepareSession(this.preset, {
        preferSoftwareEncode: opts.preferSoftwareEncode,
      });
    } catch (err: unknown) {
      return {
        ok: false,
        cancelled: !this.isTokenActive(token),
        errorDetail: errorMessage(err, 'Camera discovery failed'),
      };
    }

    if (!this.isTokenActive(token)) {
      return { ok: false, cancelled: true, errorDetail: 'Operation cancelled' };
    }

    if (!session) {
      return {
        ok: false,
        cancelled: false,
        errorDetail: 'No USB camera detected',
      };
    }

    this.session = session;
    await this.replaySavedControls(session, token);
    if (!this.isTokenActive(token)) {
      return { ok: false, cancelled: true, errorDetail: 'Operation cancelled' };
    }

    if (this.state === 'waking') {
      this.setState('waking', 'Starting video stream…');
    }

    const sources = this.buildStreamSources(
      session.videoSource,
      session.audioSource,
    );

    try {
      await this.go2rtc.setStreamSources(this.streamName, sources);
    } catch (err: unknown) {
      if (!this.isTokenActive(token)) {
        await this.safeDeleteStream();
        return { ok: false, cancelled: true, errorDetail: 'Operation cancelled' };
      }
      return {
        ok: false,
        cancelled: false,
        errorDetail: errorMessage(err, 'Failed to start media stream'),
      };
    }

    if (!this.isTokenActive(token)) {
      await this.safeDeleteStream();
      return { ok: false, cancelled: true, errorDetail: 'Operation cancelled' };
    }

    if (this.state === 'waking') {
      this.setState('waking', 'Waiting for first video frame…');
    }

    const readyBytes = await this.waitForVideoReady(token);
    if (!this.isTokenActive(token)) {
      await this.safeDeleteStream();
      return { ok: false, cancelled: true, errorDetail: 'Operation cancelled' };
    }
    if (readyBytes === null) {
      await this.safeDeleteStream();
      return {
        ok: false,
        cancelled: false,
        errorDetail: 'Video stream produced no frames',
      };
    }

    return { ok: true, session, initialVideoBytes: readyBytes };
  }

  private async waitForVideoReady(token: number): Promise<number | null> {
    const deadline = Date.now() + this.timers.streamReadyTimeoutMs;
    while (this.isTokenActive(token)) {
      try {
        const stats = await this.go2rtc.getStreamStats(this.streamName);
        if (!this.isTokenActive(token)) {
          return null;
        }
        if (stats.videoBytes > 0) {
          return stats.videoBytes;
        }
      } catch {
        // Keep polling until deadline
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return null;
      }
      const completed = await this.cancellableWait(
        Math.min(this.timers.streamReadyPollMs, remaining),
        token,
      );
      if (!completed) {
        return null;
      }
    }
    return null;
  }

  private async replaySavedControls(
    session: CameraSessionInfo,
    token: number,
  ): Promise<void> {
    if (!session.controlsSupported) {
      if (this.controls.length > 0) {
        this.controls = [];
        this.emit('controlsChanged', []);
      }
      return;
    }

    let currentControls: CameraControl[] = [];
    try {
      currentControls = await this.adapter.getControls();
    } catch {
      currentControls = [];
    }
    if (!this.isTokenActive(token)) {
      return;
    }

    const saved = this.stateStore.get().controlsByCamera[session.cameraKey] ?? {};
    const ordered = orderControlsForReplay(currentControls, saved);

    for (const item of ordered) {
      if (!this.isTokenActive(token)) {
        return;
      }
      try {
        const updated = await this.adapter.setControl(item.id, item.value);
        if (updated.length > 0) {
          currentControls = updated;
        }
      } catch {
        // Continue replaying remaining controls if one control rejects
      }
    }

    if (!this.isTokenActive(token)) {
      return;
    }

    this.controls = cloneControls(currentControls);
    this.emit('controlsChanged', this.getControls());
  }

  private enterLiveState(session: CameraSessionInfo, initialVideoBytes = 0): void {
    this.session = session;
    this.audioActiveInStream = session.audioSource !== null;
    this.audioStatus = session.audioSource !== null ? 'active' : 'unavailable';
    this.resetWatchdogCounters(initialVideoBytes);
    this.setState('live', 'Streaming live');
    this.scheduleWatchdogPoll();

    if (this.activeViewers === 0 && !this.sleepTimer) {
      this.startSleepTimer();
    }
  }

  private enterErrorState(detail: string): void {
    this.clearSleepTimer();
    this.stopWatchdog();
    this.clearSessionState();
    this.recoveryStage = 0;
    this.setState('error', detail);
    this.scheduleBackoffIfViewersPresent();
  }

  private resetWatchdogCounters(initialVideoBytes = 0): void {
    const now = Date.now();
    this.lastVideoBytes = initialVideoBytes;
    this.videoResetPending = false;
    this.lastVideoProgressAt = now;
    this.lastAudioBytes = 0;
    this.audioResetPending = false;
    this.lastAudioProgressAt = now;
    this.audioRetries = 0;
  }

  private evaluateByteAdvance(
    currentBytes: number,
    prevBytes: number,
    resetPending: boolean,
  ): { advanced: boolean; nextLastBytes: number; nextResetPending: boolean } {
    if (currentBytes > prevBytes) {
      return { advanced: true, nextLastBytes: currentBytes, nextResetPending: false };
    }
    if (resetPending) {
      if (currentBytes > 0 && currentBytes < prevBytes) {
        return { advanced: true, nextLastBytes: currentBytes, nextResetPending: false };
      }
      if (currentBytes === 0) {
        return { advanced: false, nextLastBytes: 0, nextResetPending: false };
      }
      return { advanced: false, nextLastBytes: prevBytes, nextResetPending: true };
    }
    return { advanced: false, nextLastBytes: prevBytes, nextResetPending: false };
  }

  private scheduleWatchdogPoll(): void {
    this.stopWatchdog();
    if (this.isShutdown || this.cameraOff || this.state !== 'live') {
      return;
    }

    this.watchdogTimer = setTimeout(() => {
      this.watchdogTimer = null;
      void this.onWatchdogTick();
    }, this.timers.watchdogPollMs);
  }

  private buildStreamSources(
    videoSource: string,
    audioSource: string | null,
  ): string[] {
    const mjpegSource = `ffmpeg:${this.streamName}#video=mjpeg`;
    return audioSource
      ? [videoSource, audioSource, mjpegSource]
      : [videoSource, mjpegSource];
  }

  private async onWatchdogTick(): Promise<void> {
    if (this.isShutdown || this.cameraOff || this.state !== 'live' || !this.session) {
      return;
    }

    if (this.activeViewers === 0 || this.sleepTimer !== null) {
      this.scheduleWatchdogPoll();
      return;
    }

    const tickToken = this.opGeneration;
    let stats: StreamStats;
    try {
      stats = await this.go2rtc.getStreamStats(this.streamName);
    } catch {
      stats = {
        active: false,
        videoBytes: this.lastVideoBytes,
        audioBytes: this.lastAudioBytes,
        producerCount: 0,
      };
    }

    if (
      this.isShutdown ||
      this.cameraOff ||
      this.state !== 'live' ||
      tickToken !== this.opGeneration ||
      !this.session
    ) {
      return;
    }

    if (this.activeViewers === 0 || this.sleepTimer !== null) {
      this.scheduleWatchdogPoll();
      return;
    }

    const now = Date.now();
    const videoCheck = this.evaluateByteAdvance(
      stats.videoBytes,
      this.lastVideoBytes,
      this.videoResetPending,
    );
    this.lastVideoBytes = videoCheck.nextLastBytes;
    this.videoResetPending = videoCheck.nextResetPending;

    if (videoCheck.advanced) {
      this.lastVideoProgressAt = now;
      this.recoveryStage = 0;
      this.backoffIndex = 0;

      if (this.audioActiveInStream && this.session.audioSource) {
        const audioCheck = this.evaluateByteAdvance(
          stats.audioBytes,
          this.lastAudioBytes,
          this.audioResetPending,
        );
        this.lastAudioBytes = audioCheck.nextLastBytes;
        this.audioResetPending = audioCheck.nextResetPending;

        if (audioCheck.advanced) {
          this.lastAudioProgressAt = now;
          this.audioRetries = 0;
        } else if (now - this.lastAudioProgressAt >= this.timers.audioRetryDelayMs) {
          await this.handleAudioStall(tickToken, now);
        }
      }
    } else if (now - this.lastVideoProgressAt >= this.timers.videoStallMs) {
      void this.enqueue(async () => {
        if (
          this.isShutdown ||
          this.cameraOff ||
          this.state !== 'live' ||
          tickToken !== this.opGeneration
        ) {
          return;
        }
        await this.runRecoveryLadder(tickToken, { manual: false });
      });
      return;
    }

    if (
      !this.isShutdown &&
      !this.cameraOff &&
      this.state === 'live' &&
      tickToken === this.opGeneration
    ) {
      this.scheduleWatchdogPoll();
    }
  }

  private async handleAudioStall(tickToken: number, now: number): Promise<void> {
    await this.enqueue(async () => {
      if (
        this.isShutdown ||
        this.cameraOff ||
        this.state !== 'live' ||
        tickToken !== this.opGeneration ||
        !this.session ||
        !this.audioActiveInStream ||
        !this.session.audioSource
      ) {
        return;
      }

      if (this.audioRetries < MAX_AUDIO_RETRIES) {
        this.audioRetries += 1;
        this.audioResetPending = true;
        this.videoResetPending = true;
        this.lastAudioProgressAt = now;
        try {
          await this.go2rtc.setStreamSources(
            this.streamName,
            this.buildStreamSources(
              this.session.videoSource,
              this.session.audioSource,
            ),
          );
        } catch {
          // Audio failures never restart video or trigger USB recovery
        }
        return;
      }

      this.audioActiveInStream = false;
      this.audioStatus = 'unavailable';
      this.lastAudioBytes = 0;
      this.audioResetPending = false;
      this.videoResetPending = true;
      try {
        await this.go2rtc.setStreamSources(
          this.streamName,
          this.buildStreamSources(this.session.videoSource, null),
        );
      } catch {
        // Ignore transient go2rtc failure; keep video state live
      }
      this.emitStatus();
    });
  }

  private async yieldRecoveryIfIdle(token: number): Promise<void> {
    if (!this.isTokenActive(token)) {
      return;
    }
    this.clearSleepTimer();
    this.clearBackoffTimer();
    await this.safeDeleteStream();
    if (!this.isTokenActive(token)) {
      return;
    }
    this.clearSessionState();
    this.recoveryStage = 0;
    this.backoffIndex = 0;
    this.setState('sleeping', 'Camera sleeping');
  }

  private async runRecoveryLadder(
    token: number,
    opts: { manual: boolean },
  ): Promise<void> {
    if (!this.isTokenActive(token)) {
      return;
    }
    if (!opts.manual && this.activeViewers === 0) {
      return;
    }

    this.stopWatchdog();
    await this.safeDeleteStream();
    if (!this.isTokenActive(token)) {
      return;
    }
    if (!opts.manual && this.activeViewers === 0) {
      await this.yieldRecoveryIfIdle(token);
      return;
    }

    this.audioActiveInStream = false;
    let lastErrorDetail = 'Video recovery failed';

    const pipelineSteps: Array<{
      minStage: number;
      nextStage: number;
      preferSoftwareEncode: boolean;
      detail: string;
    }> = [
      {
        minStage: 0,
        nextStage: 1,
        preferSoftwareEncode: false,
        detail: opts.manual
          ? 'Manual reset — restarting capture…'
          : 'Video stalled — restarting capture…',
      },
      {
        minStage: 1,
        nextStage: 2,
        preferSoftwareEncode: true,
        detail: 'Video stalled — restarting capture (software encode)…',
      },
    ];

    for (const step of pipelineSteps) {
      if (this.recoveryStage > step.minStage) {
        continue;
      }
      if (!opts.manual && this.activeViewers === 0) {
        await this.yieldRecoveryIfIdle(token);
        return;
      }
      this.setState('recovering', step.detail);
      const res = await this.attemptStart(token, {
        preferSoftwareEncode: step.preferSoftwareEncode,
      });
      if (res.ok) {
        this.recoveryStage = step.nextStage;
        this.enterLiveState(res.session, res.initialVideoBytes);
        return;
      }
      if (res.cancelled || !this.isTokenActive(token)) {
        return;
      }
      lastErrorDetail = res.errorDetail;
    }

    const hardwareTiers: Array<{
      enabled: boolean;
      maxStage: number;
      nextStage: number;
      detail: string;
      waitMs: number;
      action: () => Promise<boolean>;
    }> = [
      {
        enabled: true,
        maxStage: 2,
        nextStage: 3,
        detail: 'Resetting USB camera…',
        waitMs: this.timers.usbResetWaitMs,
        action: () => this.adapter.resetUsbDevice(),
      },
      {
        enabled: this.config.allowUsbPowerCycle,
        maxStage: 3,
        nextStage: 4,
        detail: 'Power cycling USB hub…',
        waitMs: this.timers.hubCycleWaitMs,
        action: () => this.adapter.powerCycleUsbHub(),
      },
    ];

    for (const tier of hardwareTiers) {
      if (!tier.enabled || this.recoveryStage > tier.maxStage) {
        continue;
      }
      if (!opts.manual && this.activeViewers === 0) {
        await this.yieldRecoveryIfIdle(token);
        return;
      }
      const outcome = await this.runHardwareResetTier(token, tier);
      if (outcome.recovered) {
        return;
      }
      if (outcome.cancelled) {
        return;
      }
      if (outcome.errorDetail) {
        lastErrorDetail = outcome.errorDetail;
      }
    }

    await this.safeDeleteStream();
    if (!this.isTokenActive(token)) {
      return;
    }

    this.enterErrorState(lastErrorDetail);
  }

  private async runHardwareResetTier(
    token: number,
    tier: {
      nextStage: number;
      detail: string;
      waitMs: number;
      action: () => Promise<boolean>;
    },
  ): Promise<{ recovered: boolean; cancelled: boolean; errorDetail?: string }> {
    this.setState('recovering', tier.detail);
    let actionOk = false;
    try {
      actionOk = await tier.action();
    } catch {
      actionOk = false;
    }
    if (!this.isTokenActive(token)) {
      return { recovered: false, cancelled: true };
    }
    if (!actionOk) {
      return { recovered: false, cancelled: false };
    }

    const waited = await this.cancellableWait(tier.waitMs, token);
    if (!waited) {
      return { recovered: false, cancelled: true };
    }

    const res = await this.attemptStart(token, { preferSoftwareEncode: false });
    if (res.ok) {
      this.recoveryStage = tier.nextStage;
      this.enterLiveState(res.session, res.initialVideoBytes);
      return { recovered: true, cancelled: false };
    }
    if (res.cancelled || !this.isTokenActive(token)) {
      return { recovered: false, cancelled: true };
    }
    return { recovered: false, cancelled: false, errorDetail: res.errorDetail };
  }

  private scheduleBackoffIfViewersPresent(): void {
    this.clearBackoffTimer();
    if (
      this.isShutdown ||
      this.cameraOff ||
      this.activeViewers === 0 ||
      this.state !== 'error'
    ) {
      return;
    }

    const idx = Math.min(this.backoffIndex, this.timers.backoffMs.length - 1);
    const delayMs = this.timers.backoffMs[idx];

    this.backoffTimer = setTimeout(() => {
      this.backoffTimer = null;
      void this.enqueue(async () => {
        if (
          this.isShutdown ||
          this.cameraOff ||
          this.activeViewers === 0 ||
          this.state !== 'error'
        ) {
          return;
        }

        const token = this.opGeneration;
        this.setState('recovering', 'Retrying camera connection…');
        const result = await this.attemptStart(token, {
          preferSoftwareEncode: false,
        });
        if (!result.ok) {
          if (!result.cancelled && this.isTokenActive(token)) {
            this.backoffIndex = Math.min(
              this.backoffIndex + 1,
              this.timers.backoffMs.length - 1,
            );
            this.enterErrorState(result.errorDetail);
          }
          return;
        }

        this.recoveryStage = 0;
        this.backoffIndex = 0;
        this.enterLiveState(result.session, result.initialVideoBytes);
      });
    }, delayMs);
  }

  private startSleepTimer(): void {
    if (
      this.sleepTimer ||
      this.isShutdown ||
      this.cameraOff ||
      this.activeViewers > 0
    ) {
      return;
    }

    const graceMs = this.config.sleepGraceSeconds * 1000;
    this.sleepTimer = setTimeout(() => {
      this.sleepTimer = null;
      void this.enqueue(async () => {
        if (
          this.isShutdown ||
          this.cameraOff ||
          this.activeViewers > 0 ||
          this.state === 'sleeping' ||
          this.state === 'off'
        ) {
          return;
        }

        this.opGeneration += 1;
        const sleepToken = this.opGeneration;
        this.stopWatchdog();
        this.clearBackoffTimer();
        await this.safeDeleteStream();
        if (this.isShutdown || this.cameraOff) {
          return;
        }

        this.clearSessionState();
        this.recoveryStage = 0;
        this.backoffIndex = 0;
        this.setState('sleeping', 'Camera sleeping');

        if (this.activeViewers > 0 && sleepToken === this.opGeneration) {
          await this.performWake(sleepToken);
        }
      });
    }, graceMs);
  }

  private clearSleepTimer(): void {
    if (this.sleepTimer) {
      clearTimeout(this.sleepTimer);
      this.sleepTimer = null;
    }
  }

  private stopWatchdog(): void {
    if (this.watchdogTimer) {
      clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private clearBackoffTimer(): void {
    if (this.backoffTimer) {
      clearTimeout(this.backoffTimer);
      this.backoffTimer = null;
    }
  }

  private clearAllTimers(): void {
    this.clearSleepTimer();
    this.stopWatchdog();
    this.clearBackoffTimer();
  }

  private abortActiveSleep(): void {
    if (this.activeSleepAbort) {
      this.activeSleepAbort();
      this.activeSleepAbort = null;
    }
  }

  private cancellableWait(ms: number, token: number): Promise<boolean> {
    if (ms <= 0) {
      return Promise.resolve(this.isTokenActive(token));
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const finish = (ok: boolean) => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        this.activeSleepAbort = null;
        resolve(ok && this.isTokenActive(token));
      };

      this.activeSleepAbort = () => finish(false);
      timer = setTimeout(() => finish(true), ms);
    });
  }

  private async safeDeleteStream(): Promise<void> {
    try {
      await this.go2rtc.deleteStream(this.streamName);
    } catch {
      // Ignore delete failures during cleanup
    }
  }
}
