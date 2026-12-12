export type CameraState =
  | 'sleeping'
  | 'waking'
  | 'live'
  | 'off'
  | 'recovering'
  | 'error';

export type QualityPreset = 'low' | 'balanced' | 'crisp';

export interface PresetConfig {
  width: number;
  height: number;
  fps: number;
  bitrateKbps: number;
  label: string;
}

export const PRESET_CONFIGS: Record<QualityPreset, PresetConfig> = {
  low: {
    width: 854,
    height: 480,
    fps: 15,
    bitrateKbps: 800,
    label: 'Travel (480p)',
  },
  balanced: {
    width: 1280,
    height: 720,
    fps: 30,
    bitrateKbps: 2000,
    label: 'Balanced (720p)',
  },
  crisp: {
    width: 1920,
    height: 1080,
    fps: 30,
    bitrateKbps: 4000,
    label: 'Crisp (1080p)',
  },
};

export type AudioStatus = 'active' | 'unavailable' | 'disabled';

export type StreamTransport = 'webrtc' | 'mse' | 'hls' | 'mjpeg';

export type ControlGroup = 'framing' | 'focus' | 'image' | 'other';

export interface CameraControlMenuItem {
  value: number;
  label: string;
}

export interface CameraControl {
  id: string;
  label: string;
  group: ControlGroup;
  type: 'int' | 'bool' | 'menu';
  min?: number;
  max?: number;
  step?: number;
  defaultValue: number;
  value: number;
  inactive: boolean;
  menuItems?: CameraControlMenuItem[];
}

export interface SnapshotRecord {
  id: string;
  filename: string;
  createdAt: string;
  width: number;
  height: number;
  sizeBytes: number;
}

export interface HostTelemetry {
  cpuPercent: number;
  cpuTempC: number | null;
  memUsedMb: number;
  memTotalMb: number;
  hostUptimeSec: number;
  appUptimeSec: number;
}

export interface SystemStatusPayload {
  state: CameraState;
  statusDetail: string;
  activeViewers: number;
  totalViewers: number;
  preset: QualityPreset;
  resolution: string;
  fps: number;
  bitrateKbps: number;
  audioStatus: AudioStatus;
  cameraName: string | null;
  cameraOff: boolean;
  controlsSupported: boolean;
  idleTimeoutMinutes: number;
  sleepGraceSeconds: number;
}

export type ClientWsMessage =
  | { type: 'hello'; visible: boolean; active: boolean }
  | { type: 'visibility'; visible: boolean }
  | { type: 'activity'; active: boolean }
  | { type: 'wake' }
  | { type: 'pong' };

export type ServerWsMessage =
  | { type: 'status'; payload: SystemStatusPayload }
  | { type: 'controls'; payload: CameraControl[] }
  | { type: 'snapshots'; payload: SnapshotRecord[] }
  | { type: 'snapshotCreated'; payload: SnapshotRecord }
  | { type: 'telemetry'; payload: HostTelemetry }
  | { type: 'ping' }
  | { type: 'error'; message: string };
