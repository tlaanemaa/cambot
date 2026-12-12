import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  type CameraControl,
  PRESET_CONFIGS,
  type QualityPreset,
} from '@cambot/shared';
import type { AppConfig } from '../config.js';
import {
  type DiscoveredAudioDevice,
  type DiscoveredVideoDevice,
  discoverLinuxAudioDevice,
  discoverLinuxVideoDevice,
  discoverWindowsDshowDevices,
} from './deviceDiscovery.js';
import {
  pickBestMode,
  readLinuxMjpegModes,
  readLinuxV4l2Controls,
  setLinuxV4l2Control,
  type V4l2MjpegMode,
} from './v4l2Controls.js';

const execFileAsync = promisify(execFile);

export interface CameraSessionInfo {
  cameraKey: string;
  cameraName: string;
  videoSource: string;
  audioSource: string | null;
  resolution: string;
  fps: number;
  bitrateKbps: number;
  controlsSupported: boolean;
}

export type FaultInjectionMode = 'video-stall' | 'audio-fail' | 'clear';

export interface CameraAdapter {
  prepareSession(
    preset: QualityPreset,
    opts?: { preferSoftwareEncode?: boolean },
  ): Promise<CameraSessionInfo | null>;
  getControls(): Promise<CameraControl[]>;
  setControl(id: string, value: number): Promise<CameraControl[]>;
  resetControlsToDefaults(): Promise<CameraControl[]>;
  resetUsbDevice(): Promise<boolean>;
  powerCycleUsbHub(): Promise<boolean>;
  injectFault?(mode: FaultInjectionMode): void;
}

export interface LinuxV4l2AdapterDeps {
  discoverVideo?: (match?: string) => Promise<DiscoveredVideoDevice | null>;
  discoverAudio?: (match?: string) => Promise<DiscoveredAudioDevice | null>;
  readMjpegModes?: (devicePath: string) => Promise<V4l2MjpegMode[]>;
  readControls?: (devicePath: string) => Promise<CameraControl[]>;
  setControl?: (devicePath: string, controlId: string, value: number) => Promise<void>;
  execFileFn?: (
    file: string,
    args: string[],
  ) => Promise<{ stdout: string; stderr: string }>;
  sysfsRoot?: string;
  readFileFn?: (filePath: string) => Promise<string>;
  realpathFn?: (filePath: string) => Promise<string>;
}

export interface WindowsDshowAdapterDeps {
  discoverDshow?: (
    ffmpegPath: string,
    videoMatch?: string,
    audioMatch?: string,
  ) => Promise<{ videoName: string | null; audioName: string | null }>;
}

const PRIORITY_RESET_CONTROLS = new Set([
  'auto_exposure',
  'focus_automatic_continuous',
  'white_balance_automatic',
]);

function formatExecArg(arg: string): string {
  const cleaned = arg.replace(/["\r\n]/g, '').replace(/\\/g, '/');
  if (/\s/.test(cleaned)) {
    return `"${cleaned}"`;
  }
  return cleaned;
}

function sanitizeQuotedName(name: string): string {
  return name.replace(/["\r\n]/g, '').trim();
}

function normalizeCameraKey(raw: string): string {
  const normalized = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return normalized.length > 0 ? normalized : 'camera';
}

function cloneControls(controls: CameraControl[]): CameraControl[] {
  return controls.map((ctrl) => ({
    ...ctrl,
    ...(ctrl.menuItems
      ? { menuItems: ctrl.menuItems.map((item) => ({ ...item })) }
      : {}),
  }));
}

export function buildLinuxVideoSource(params: {
  ffmpegPath: string;
  devicePath: string;
  width: number;
  height: number;
  fps: number;
  bitrateKbps: number;
  useHardwareEncode: boolean;
}): string {
  const gop = Math.max(1, Math.round(params.fps));
  const encoderArgs = params.useHardwareEncode
    ? `-c:v h264_v4l2m2m -b:v ${params.bitrateKbps}k -pix_fmt yuv420p -g ${gop}`
    : `-c:v libx264 -preset ultrafast -tune zerolatency -profile:v baseline -x264-params repeat-headers=1 -b:v ${params.bitrateKbps}k -pix_fmt yuv420p -g ${gop}`;

  return [
    `exec:${formatExecArg(params.ffmpegPath)}`,
    '-hide_banner',
    '-loglevel warning',
    `-f v4l2 -input_format mjpeg -video_size ${params.width}x${params.height} -framerate ${params.fps} -i ${formatExecArg(params.devicePath)}`,
    '-an',
    encoderArgs,
    '-f rtsp {output}',
  ].join(' ');
}

export function buildLinuxAudioSource(params: {
  ffmpegPath: string;
  alsaDevice: string;
}): string {
  return [
    `exec:${formatExecArg(params.ffmpegPath)}`,
    '-hide_banner',
    '-loglevel warning',
    `-f alsa -i ${formatExecArg(params.alsaDevice)} -c:a libopus -ar 48000 -b:a 48k -f rtsp {output}`,
  ].join(' ');
}

export function buildWindowsVideoSource(params: {
  ffmpegPath: string;
  videoName: string;
  width: number;
  height: number;
  fps: number;
  bitrateKbps: number;
}): string {
  const gop = Math.max(1, Math.round(params.fps));
  const safeVideoName = sanitizeQuotedName(params.videoName);

  return [
    `exec:${formatExecArg(params.ffmpegPath)}`,
    '-hide_banner',
    '-loglevel warning',
    `-f dshow -vcodec mjpeg -video_size ${params.width}x${params.height} -framerate ${params.fps} -i "video=${safeVideoName}"`,
    '-an',
    `-c:v libx264 -preset ultrafast -tune zerolatency -profile:v baseline -x264-params repeat-headers=1 -b:v ${params.bitrateKbps}k -pix_fmt yuv420p -g ${gop}`,
    '-f rtsp {output}',
  ].join(' ');
}

export function buildWindowsAudioSource(params: {
  ffmpegPath: string;
  audioName: string;
}): string {
  const safeAudioName = sanitizeQuotedName(params.audioName);

  return [
    `exec:${formatExecArg(params.ffmpegPath)}`,
    '-hide_banner',
    '-loglevel warning',
    `-f dshow -i "audio=${safeAudioName}" -c:a libopus -ar 48000 -b:a 48k -f rtsp {output}`,
  ].join(' ');
}

export class LinuxV4l2Adapter implements CameraAdapter {
  private readonly config: AppConfig;
  private readonly discoverVideo: (match?: string) => Promise<DiscoveredVideoDevice | null>;
  private readonly discoverAudio: (match?: string) => Promise<DiscoveredAudioDevice | null>;
  private readonly readMjpegModes: (devicePath: string) => Promise<V4l2MjpegMode[]>;
  private readonly readControls: (devicePath: string) => Promise<CameraControl[]>;
  private readonly setV4l2Control: (
    devicePath: string,
    controlId: string,
    value: number,
  ) => Promise<void>;
  private readonly execFileFn: (
    file: string,
    args: string[],
  ) => Promise<{ stdout: string; stderr: string }>;
  private readonly sysfsRoot: string;
  private readonly readFileFn: (filePath: string) => Promise<string>;
  private readonly realpathFn: (filePath: string) => Promise<string>;

  private currentDevicePath: string | null = null;

  constructor(config: AppConfig, deps: LinuxV4l2AdapterDeps = {}) {
    this.config = config;
    this.discoverVideo = deps.discoverVideo ?? discoverLinuxVideoDevice;
    this.discoverAudio = deps.discoverAudio ?? discoverLinuxAudioDevice;
    this.readMjpegModes = deps.readMjpegModes ?? readLinuxMjpegModes;
    this.readControls = deps.readControls ?? readLinuxV4l2Controls;
    this.setV4l2Control = deps.setControl ?? setLinuxV4l2Control;
    this.execFileFn =
      deps.execFileFn ?? ((file, args) => execFileAsync(file, args));
    this.sysfsRoot = deps.sysfsRoot ?? '/sys/class/video4linux';
    this.readFileFn =
      deps.readFileFn ?? ((filePath) => fs.readFile(filePath, 'utf8'));
    this.realpathFn = deps.realpathFn ?? ((filePath) => fs.realpath(filePath));
  }

  async prepareSession(
    preset: QualityPreset,
    opts?: { preferSoftwareEncode?: boolean },
  ): Promise<CameraSessionInfo | null> {
    const video = await this.discoverVideo(this.config.cameraDeviceMatch);
    if (!video) {
      this.currentDevicePath = null;
      return null;
    }

    this.currentDevicePath = video.devicePath;

    let modes: V4l2MjpegMode[] = [];
    try {
      modes = await this.readMjpegModes(video.devicePath);
    } catch {
      modes = [];
    }

    const mode = pickBestMode(modes, preset);
    const presetCfg = PRESET_CONFIGS[preset];
    // Stock Debian FFmpeg's h264_v4l2m2m omits SDP sprop-parameter-sets and does not repeat
    // SPS/PPS on keyframes over RTSP, breaking WebRTC/MSE/snapshots on Raspberry Pi 4B.
    const useHardwareEncode = false;

    const videoSource = buildLinuxVideoSource({
      ffmpegPath: this.config.ffmpegPath,
      devicePath: video.devicePath,
      width: mode.width,
      height: mode.height,
      fps: mode.fps,
      bitrateKbps: presetCfg.bitrateKbps,
      useHardwareEncode,
    });

    let audioSource: string | null = null;
    try {
      const audio = await this.discoverAudio(this.config.audioDeviceMatch);
      if (audio) {
        audioSource = buildLinuxAudioSource({
          ffmpegPath: this.config.ffmpegPath,
          alsaDevice: audio.alsaDevice,
        });
      }
    } catch {
      audioSource = null;
    }

    return {
      cameraKey: video.cameraKey,
      cameraName: video.name,
      videoSource,
      audioSource,
      resolution: `${mode.width}x${mode.height}`,
      fps: mode.fps,
      bitrateKbps: presetCfg.bitrateKbps,
      controlsSupported: true,
    };
  }

  async getControls(): Promise<CameraControl[]> {
    if (!this.currentDevicePath) {
      return [];
    }
    return this.readControls(this.currentDevicePath);
  }

  async setControl(id: string, value: number): Promise<CameraControl[]> {
    if (!this.currentDevicePath) {
      throw new Error('No active Linux video device');
    }
    await this.setV4l2Control(this.currentDevicePath, id, value);
    return this.readControls(this.currentDevicePath);
  }

  async resetControlsToDefaults(): Promise<CameraControl[]> {
    if (!this.currentDevicePath) {
      return [];
    }

    const controls = await this.readControls(this.currentDevicePath);
    const changed = controls.filter((ctrl) => ctrl.value !== ctrl.defaultValue);

    const regularControls = changed.filter(
      (ctrl) => !PRIORITY_RESET_CONTROLS.has(ctrl.id),
    );
    const priorityControls = changed.filter((ctrl) =>
      PRIORITY_RESET_CONTROLS.has(ctrl.id),
    );

    // Apply regular manual values before re-enabling auto toggles when possible,
    // and unlock manual mode first if a priority control defaults to manual.
    for (const ctrl of priorityControls) {
      const unlocksManual =
        ctrl.id === 'auto_exposure'
          ? ctrl.defaultValue === 1
          : ctrl.defaultValue === 0;
      if (unlocksManual) {
        await this.setV4l2Control(
          this.currentDevicePath,
          ctrl.id,
          ctrl.defaultValue,
        );
      }
    }

    for (const ctrl of regularControls) {
      try {
        await this.setV4l2Control(
          this.currentDevicePath,
          ctrl.id,
          ctrl.defaultValue,
        );
      } catch (err) {
        if (!ctrl.inactive) {
          throw err;
        }
      }
    }

    for (const ctrl of priorityControls) {
      const unlocksManual =
        ctrl.id === 'auto_exposure'
          ? ctrl.defaultValue === 1
          : ctrl.defaultValue === 0;
      if (!unlocksManual) {
        await this.setV4l2Control(
          this.currentDevicePath,
          ctrl.id,
          ctrl.defaultValue,
        );
      }
    }

    return this.readControls(this.currentDevicePath);
  }

  async resetUsbDevice(): Promise<boolean> {
    let devicePath = this.currentDevicePath;
    if (!devicePath) {
      try {
        const discovered = await this.discoverVideo(this.config.cameraDeviceMatch);
        devicePath = discovered?.devicePath ?? null;
      } catch {
        devicePath = null;
      }
    }

    if (!devicePath) {
      return false;
    }

    const baseName = path.basename(devicePath);
    if (!/^video\d+$/.test(baseName)) {
      return false;
    }

    let target: string | null = null;
    try {
      const deviceLink = path.join(this.sysfsRoot, baseName, 'device');
      let currentDir = await this.realpathFn(deviceLink);

      for (let level = 0; level <= 4; level += 1) {
        const busPath = path.join(currentDir, 'busnum');
        const devPath = path.join(currentDir, 'devnum');

        try {
          const [busRaw, devRaw] = await Promise.all([
            this.readFileFn(busPath),
            this.readFileFn(devPath),
          ]);
          const bus = busRaw.trim();
          const dev = devRaw.trim();
          if (/^\d+$/.test(bus) && /^\d+$/.test(dev)) {
            target = `${bus.padStart(3, '0')}/${dev.padStart(3, '0')}`;
            break;
          }
        } catch {
          // Walk up to parent sysfs node
        }

        const parentDir = path.dirname(currentDir);
        if (parentDir === currentDir) {
          break;
        }
        currentDir = parentDir;
      }
    } catch {
      return false;
    }

    if (!target) {
      return false;
    }

    try {
      await this.execFileFn('usbreset', [target]);
      return true;
    } catch {
      return false;
    }
  }

  async powerCycleUsbHub(): Promise<boolean> {
    if (!this.config.allowUsbPowerCycle) {
      return false;
    }
    try {
      await this.execFileFn('uhubctl', ['-l', '1-1', '-a', 'cycle', '-d', '3']);
      return true;
    } catch {
      return false;
    }
  }
}

export class WindowsDshowAdapter implements CameraAdapter {
  private readonly config: AppConfig;
  private readonly discoverDshow: (
    ffmpegPath: string,
    videoMatch?: string,
    audioMatch?: string,
  ) => Promise<{ videoName: string | null; audioName: string | null }>;

  constructor(config: AppConfig, deps: WindowsDshowAdapterDeps = {}) {
    this.config = config;
    this.discoverDshow = deps.discoverDshow ?? discoverWindowsDshowDevices;
  }

  async prepareSession(
    preset: QualityPreset,
    _opts?: { preferSoftwareEncode?: boolean },
  ): Promise<CameraSessionInfo | null> {
    const videoMatch = this.config.cameraName ?? this.config.cameraDeviceMatch;
    const audioMatch = this.config.audioName ?? this.config.audioDeviceMatch;
    const devices = await this.discoverDshow(
      this.config.ffmpegPath,
      videoMatch,
      audioMatch,
    );

    if (!devices.videoName) {
      return null;
    }

    const presetCfg = PRESET_CONFIGS[preset];
    // Standard UVC 480p 16:9 width on Windows DirectShow is 848x480 (multiple of 16)
    const width = preset === 'low' && presetCfg.width === 854 ? 848 : presetCfg.width;
    const videoSource = buildWindowsVideoSource({
      ffmpegPath: this.config.ffmpegPath,
      videoName: devices.videoName,
      width,
      height: presetCfg.height,
      fps: presetCfg.fps,
      bitrateKbps: presetCfg.bitrateKbps,
    });
    const audioSource = devices.audioName
      ? buildWindowsAudioSource({
          ffmpegPath: this.config.ffmpegPath,
          audioName: devices.audioName,
        })
      : null;

    return {
      cameraKey: `dshow-${normalizeCameraKey(devices.videoName)}`,
      cameraName: devices.videoName,
      videoSource,
      audioSource,
      resolution: `${width}x${presetCfg.height}`,
      fps: presetCfg.fps,
      bitrateKbps: presetCfg.bitrateKbps,
      controlsSupported: false,
    };
  }

  async getControls(): Promise<CameraControl[]> {
    return [];
  }

  async setControl(_id: string, _value: number): Promise<CameraControl[]> {
    return [];
  }

  async resetControlsToDefaults(): Promise<CameraControl[]> {
    return [];
  }

  async resetUsbDevice(): Promise<boolean> {
    return false;
  }

  async powerCycleUsbHub(): Promise<boolean> {
    return false;
  }
}

function createInitialMockControls(): CameraControl[] {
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
      id: 'pan_absolute',
      label: 'Pan Absolute',
      group: 'framing',
      type: 'int',
      min: -36000,
      max: 36000,
      step: 3600,
      defaultValue: 0,
      value: 0,
      inactive: false,
    },
    {
      id: 'tilt_absolute',
      label: 'Tilt Absolute',
      group: 'framing',
      type: 'int',
      min: -36000,
      max: 36000,
      step: 3600,
      defaultValue: 0,
      value: 0,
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
    {
      id: 'auto_exposure',
      label: 'Auto Exposure',
      group: 'image',
      type: 'menu',
      min: 1,
      max: 3,
      step: 1,
      defaultValue: 3,
      value: 3,
      inactive: false,
      menuItems: [
        { value: 1, label: 'Manual Mode' },
        { value: 3, label: 'Aperture Priority Mode' },
      ],
    },
    {
      id: 'exposure_time_absolute',
      label: 'Exposure Time Absolute',
      group: 'image',
      type: 'int',
      min: 3,
      max: 2047,
      step: 1,
      defaultValue: 250,
      value: 250,
      inactive: true,
    },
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
    {
      id: 'contrast',
      label: 'Contrast',
      group: 'image',
      type: 'int',
      min: 0,
      max: 255,
      step: 1,
      defaultValue: 128,
      value: 128,
      inactive: false,
    },
    {
      id: 'saturation',
      label: 'Saturation',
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
}

export class MockCameraAdapter implements CameraAdapter {
  private readonly config: AppConfig;
  private controls: CameraControl[] = createInitialMockControls();
  private faultMode: FaultInjectionMode = 'clear';

  constructor(config: AppConfig) {
    this.config = config;
  }

  injectFault(mode: FaultInjectionMode): void {
    this.faultMode = mode;
  }

  getFaultMode(): FaultInjectionMode {
    return this.faultMode;
  }

  async prepareSession(
    preset: QualityPreset,
    _opts?: { preferSoftwareEncode?: boolean },
  ): Promise<CameraSessionInfo | null> {
    const presetCfg = PRESET_CONFIGS[preset];
    const gop = Math.max(1, Math.round(presetCfg.fps));
    const ffmpeg = formatExecArg(this.config.ffmpegPath);

    const videoSource =
      this.faultMode === 'video-stall'
        ? `exec:${ffmpeg} -hide_banner -loglevel error -f lavfi -i __cambot_fault_video_stall__ -f rtsp {output}`
        : [
            `exec:${ffmpeg}`,
            '-hide_banner',
            '-loglevel warning',
            `-re -f lavfi -i testsrc2=size=${presetCfg.width}x${presetCfg.height}:rate=${presetCfg.fps}`,
            '-an',
            `-c:v libx264 -preset ultrafast -tune zerolatency -profile:v baseline -x264-params repeat-headers=1 -b:v ${presetCfg.bitrateKbps}k -pix_fmt yuv420p -g ${gop}`,
            '-f rtsp {output}',
          ].join(' ');

    const audioSource =
      this.faultMode === 'audio-fail'
        ? `exec:${ffmpeg} -hide_banner -loglevel error -f alsa -i __cambot_fault_audio_fail__ -f rtsp {output}`
        : [
            `exec:${ffmpeg}`,
            '-hide_banner',
            '-loglevel warning',
            '-re -f lavfi -i sine=frequency=440:sample_rate=48000',
            '-c:a libopus -ar 48000 -b:a 48k -f rtsp {output}',
          ].join(' ');

    return {
      cameraKey: 'mock-camera',
      cameraName: 'Mock Camera (Test Source)',
      videoSource,
      audioSource,
      resolution: `${presetCfg.width}x${presetCfg.height}`,
      fps: presetCfg.fps,
      bitrateKbps: presetCfg.bitrateKbps,
      controlsSupported: true,
    };
  }

  async getControls(): Promise<CameraControl[]> {
    return cloneControls(this.controls);
  }

  async setControl(id: string, value: number): Promise<CameraControl[]> {
    const target = this.controls.find((ctrl) => ctrl.id === id);
    if (!target) {
      throw new Error(`Unknown mock camera control: ${id}`);
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`Invalid control value for ${id}: ${String(value)}`);
    }

    if (target.type === 'bool') {
      target.value = value !== 0 ? 1 : 0;
    } else if (target.type === 'menu' && target.menuItems && target.menuItems.length > 0) {
      const exact = target.menuItems.find((item) => item.value === value);
      if (exact) {
        target.value = exact.value;
      } else {
        let nearest = target.menuItems[0].value;
        let bestDiff = Math.abs(nearest - value);
        for (const item of target.menuItems) {
          const diff = Math.abs(item.value - value);
          if (diff < bestDiff) {
            bestDiff = diff;
            nearest = item.value;
          }
        }
        target.value = nearest;
      }
    } else {
      const min = target.min ?? -Infinity;
      const max = target.max ?? Infinity;
      target.value = Math.round(Math.min(max, Math.max(min, value)));
    }

    this.syncDependentInactiveFlags();
    return cloneControls(this.controls);
  }

  async resetControlsToDefaults(): Promise<CameraControl[]> {
    for (const ctrl of this.controls) {
      ctrl.value = ctrl.defaultValue;
    }
    this.syncDependentInactiveFlags();
    return cloneControls(this.controls);
  }

  async resetUsbDevice(): Promise<boolean> {
    return true;
  }

  async powerCycleUsbHub(): Promise<boolean> {
    return this.config.allowUsbPowerCycle;
  }

  private syncDependentInactiveFlags(): void {
    const autoFocus = this.controls.find(
      (ctrl) => ctrl.id === 'focus_automatic_continuous',
    );
    const manualFocus = this.controls.find((ctrl) => ctrl.id === 'focus_absolute');
    if (autoFocus && manualFocus) {
      manualFocus.inactive = autoFocus.value !== 0;
    }

    const autoExposure = this.controls.find((ctrl) => ctrl.id === 'auto_exposure');
    const manualExposure = this.controls.find(
      (ctrl) => ctrl.id === 'exposure_time_absolute',
    );
    if (autoExposure && manualExposure) {
      manualExposure.inactive = autoExposure.value !== 1;
    }
  }
}

export function createCameraAdapter(
  config: AppConfig,
  platform: NodeJS.Platform = process.platform,
): CameraAdapter {
  switch (config.cameraMode) {
    case 'mock':
      return new MockCameraAdapter(config);
    case 'linux':
      return new LinuxV4l2Adapter(config);
    case 'windows':
      return new WindowsDshowAdapter(config);
    case 'auto':
    default:
      if (platform === 'linux') {
        return new LinuxV4l2Adapter(config);
      }
      if (platform === 'win32') {
        return new WindowsDshowAdapter(config);
      }
      return new MockCameraAdapter(config);
  }
}
