import {
  PRESET_CONFIGS,
  type QualityPreset,
  type StreamTransport,
} from '@cambot/shared';
import type { VideoMetrics } from '../player/StreamPlayer';

export function formatSnapshotTimestamp(
  iso: string,
  options: { includeYear?: boolean; includeSeconds?: boolean } = {},
): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return new Intl.DateTimeFormat(undefined, {
    ...(options.includeYear ? { year: 'numeric' } : {}),
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    ...(options.includeSeconds ? { second: '2-digit' } : {}),
  }).format(date);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatResolutionLabel(
  resolution: string | undefined,
  preset: QualityPreset,
  videoMetrics: VideoMetrics | null,
): string {
  if (videoMetrics && videoMetrics.height > 0) {
    return `${videoMetrics.height}p`;
  }
  if (resolution) {
    const match = /^\d+x(\d+)$/i.exec(resolution.trim());
    if (match) {
      return `${match[1]}p`;
    }
  }
  return `${PRESET_CONFIGS[preset].height}p`;
}

const TRANSPORT_LABELS: Record<StreamTransport, string> = {
  webrtc: 'RTC',
  mse: 'MSE',
  hls: 'HLS',
  mjpeg: 'MJPEG',
};

export function formatTransportLabel(transport: StreamTransport | null): string {
  return transport ? TRANSPORT_LABELS[transport] : '…';
}
