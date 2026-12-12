import fs from 'node:fs';
import path from 'node:path';

export type CameraMode = 'auto' | 'linux' | 'windows' | 'mock';

export interface AppConfig {
  port: number;
  webrtcPort: number;
  go2rtcPort: number;
  dataDir: string;
  sleepGraceSeconds: number;
  viewerIdleTimeoutMinutes: number;
  maxSnapshots: number;
  maxSnapshotMb: number;
  allowUsbPowerCycle: boolean;
  cameraMode: CameraMode;
  accessPin: string | undefined;
  ffmpegPath: string;
  go2rtcPath: string;
  hostIp: string | undefined;
  cameraDeviceMatch: string | undefined;
  audioDeviceMatch: string | undefined;
  cameraName: string | undefined;
  audioName: string | undefined;
}

const VALID_CAMERA_MODES = new Set<CameraMode>(['auto', 'linux', 'windows', 'mock']);

function trimToUndefined(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseStrictInt(raw: string | undefined): number | null {
  const trimmed = trimToUndefined(raw);
  if (trimmed === undefined || !/^-?\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parsePort(raw: string | undefined, defaultPort: number): number {
  const parsed = parseStrictInt(raw);
  if (parsed === null || parsed < 1 || parsed > 65535) {
    return defaultPort;
  }
  return parsed;
}

function parseClampedInt(
  raw: string | undefined,
  defaultValue: number,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const parsed = parseStrictInt(raw);
  if (parsed === null) {
    return defaultValue;
  }
  return Math.min(max, Math.max(min, parsed));
}

function parseBool(raw: string | undefined, defaultValue: boolean): boolean {
  const normalized = trimToUndefined(raw)?.toLowerCase();
  if (normalized === undefined) {
    return defaultValue;
  }
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no') {
    return false;
  }
  return defaultValue;
}

function parseCameraMode(raw: string | undefined): CameraMode {
  const normalized = trimToUndefined(raw)?.toLowerCase();
  if (normalized && VALID_CAMERA_MODES.has(normalized as CameraMode)) {
    return normalized as CameraMode;
  }
  return 'auto';
}

function resolveToolPath(envValue: string | undefined, toolName: string): string {
  const explicit = trimToUndefined(envValue);
  if (explicit !== undefined) {
    return explicit;
  }

  const binNames =
    process.platform === 'win32'
      ? [`${toolName}.exe`, toolName]
      : [toolName, `${toolName}.exe`];

  const roots = [process.cwd(), path.resolve(import.meta.dirname, '../..')];
  for (const root of roots) {
    for (const binName of binNames) {
      const candidate = path.resolve(root, '.tools', binName);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }

  return toolName;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    port: parsePort(env.PORT, 8080),
    webrtcPort: parsePort(env.WEBRTC_PORT, 8555),
    go2rtcPort: parsePort(env.GO2RTC_PORT, 1984),
    dataDir: trimToUndefined(env.DATA_DIR) ?? './data',
    sleepGraceSeconds: parseClampedInt(env.SLEEP_GRACE_SECONDS, 20, 0),
    viewerIdleTimeoutMinutes: parseClampedInt(env.VIEWER_IDLE_TIMEOUT_MINUTES, 30, 0),
    maxSnapshots: parseClampedInt(env.MAX_SNAPSHOTS, 100, 1),
    maxSnapshotMb: parseClampedInt(env.MAX_SNAPSHOT_MB, 500, 1),
    allowUsbPowerCycle: parseBool(env.ALLOW_USB_POWER_CYCLE, false),
    cameraMode: parseCameraMode(env.CAMERA_MODE),
    accessPin: trimToUndefined(env.ACCESS_PIN),
    ffmpegPath: resolveToolPath(env.FFMPEG_PATH, 'ffmpeg'),
    go2rtcPath: resolveToolPath(env.GO2RTC_PATH, 'go2rtc'),
    hostIp: trimToUndefined(env.HOST_IP),
    cameraDeviceMatch: trimToUndefined(env.CAMERA_DEVICE_MATCH),
    audioDeviceMatch: trimToUndefined(env.AUDIO_DEVICE_MATCH),
    cameraName: trimToUndefined(env.CAMERA_NAME),
    audioName: trimToUndefined(env.AUDIO_NAME),
  };
}
