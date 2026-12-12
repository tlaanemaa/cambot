import type { ReactElement } from 'react';
import {
  Camera,
  Images,
  Loader2,
  Maximize2,
  Minimize2,
  Power,
  SlidersHorizontal,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type {
  HostTelemetry,
  StreamTransport,
  SystemStatusPayload,
} from '@cambot/shared';
import {
  formatResolutionLabel,
  formatTransportLabel,
} from '../lib/format';
import type { VideoMetrics } from '../player/StreamPlayer';
import type { DeckTab } from './SideDeck';

export interface HudOverlaysProps {
  status: SystemStatusPayload | null;
  telemetry: HostTelemetry | null;
  transport: StreamTransport | null;
  videoMetrics: VideoMetrics | null;
  isViewerIdle: boolean;
  connected?: boolean;
  muted: boolean;
  audioUnavailableReason: string | null;
  capturing: boolean;
  powerPending?: boolean;
  snapshotsCount: number;
  activeTab: DeckTab | null;
  isFullscreen: boolean;
  hidden: boolean;
  onToggleMute: () => void;
  onCaptureSnapshot: () => void;
  onToggleTab: (tab: DeckTab) => void;
  onToggleCameraOff: () => void;
  onToggleFullscreen: () => void;
}

interface TopLeftBadge {
  dotClass: string;
  label: string;
  metrics: string | null;
}

function resolveTopLeftBadge(
  status: SystemStatusPayload | null,
  isViewerIdle: boolean,
  transport: StreamTransport | null,
  videoMetrics: VideoMetrics | null,
): TopLeftBadge {
  if (!status) {
    return {
      dotClass: 'bg-slate-400 animate-pulse',
      label: 'CONNECTING',
      metrics: null,
    };
  }

  if (status.state === 'live' && !isViewerIdle) {
    const resLabel = formatResolutionLabel(
      status.resolution,
      status.preset,
      videoMetrics,
    );
    const fps =
      videoMetrics && videoMetrics.fps > 0 ? videoMetrics.fps : status.fps;
    const transportLabel = formatTransportLabel(transport);
    return {
      dotClass: 'bg-emerald-400 shadow-[0_0_8px_#34d399] animate-pulse',
      label: 'LIVE',
      metrics: `${resLabel} · ${fps}fps · ${transportLabel}`,
    };
  }

  if (status.state === 'waking') {
    return {
      dotClass: 'bg-sky-400 animate-pulse',
      label: 'WAKING',
      metrics: null,
    };
  }

  if (status.state === 'off') {
    return {
      dotClass: 'bg-amber-400',
      label: 'CAMERA OFF',
      metrics: null,
    };
  }

  if (status.state === 'error' || status.state === 'recovering') {
    return {
      dotClass: 'bg-red-500',
      label: status.state === 'recovering' ? 'RECOVERING' : 'ERROR',
      metrics: null,
    };
  }

  return {
    dotClass: 'bg-slate-400',
    label: isViewerIdle && status.state === 'live' ? 'STANDBY' : 'SLEEPING',
    metrics: null,
  };
}

/**
 * Renders the top-left stream pill, top-right viewer & Pi telemetry pill,
 * and bottom floating Cinema HUD action dock over the video pane.
 */
export function HudOverlays(props: HudOverlaysProps): ReactElement {
  const {
    status,
    telemetry,
    transport,
    videoMetrics,
    isViewerIdle,
    connected = true,
    muted,
    audioUnavailableReason,
    capturing,
    powerPending = false,
    snapshotsCount,
    activeTab,
    isFullscreen,
    hidden,
    onToggleMute,
    onCaptureSnapshot,
    onToggleTab,
    onToggleCameraOff,
    onToggleFullscreen,
  } = props;

  const isLiveAndActive = status?.state === 'live' && !isViewerIdle;
  const topLeft = resolveTopLeftBadge(
    status,
    isViewerIdle,
    transport,
    videoMetrics,
  );

  const audioDisabled =
    Boolean(audioUnavailableReason) || status?.audioStatus !== 'active';
  const audioTitle =
    audioUnavailableReason ??
    (status?.audioStatus === 'unavailable'
      ? 'Audio unavailable on host'
      : status?.audioStatus !== 'active'
        ? 'Audio inactive while camera is not live'
        : muted
          ? 'Unmute audio (M)'
          : 'Mute audio (M)');

  const visibilityClass = hidden
    ? 'opacity-0 pointer-events-none'
    : 'opacity-100';
  const topPillVisibilityClass = hidden
    ? 'opacity-0 pointer-events-none'
    : 'opacity-100 pointer-events-auto';
  const glassPill =
    'border border-white/10 bg-slate-950/75 text-slate-100 shadow-lg backdrop-blur-md transition-opacity duration-300';

  const telemetryText = telemetry
    ? telemetry.cpuTempC !== null
      ? `${telemetry.cpuTempC.toFixed(0)}°C · ${Math.round(telemetry.cpuPercent)}%`
      : `${Math.round(telemetry.cpuPercent)}% CPU`
    : null;

  return (
    <>
      <div
        data-testid="hud-top-bar"
        className="pointer-events-none absolute inset-x-2.5 top-2.5 z-20 flex flex-wrap items-start justify-between gap-2 sm:inset-x-3.5 sm:top-3.5"
      >
        <div
          data-testid="hud-top-left"
          className={`flex max-w-full flex-wrap items-center gap-x-2 gap-y-0.5 rounded-full px-2.5 py-1 sm:px-3 sm:py-1.5 font-mono text-[10px] sm:text-[11px] ${glassPill} ${topPillVisibilityClass}`}
        >
          <span className={`h-2 w-2 shrink-0 rounded-full ${topLeft.dotClass}`} />
          <span className="font-semibold tracking-wide text-slate-50">
            {topLeft.label}
          </span>
          {topLeft.metrics ? (
            <>
              <span className="text-white/25">|</span>
              <span className="text-slate-200">{topLeft.metrics}</span>
            </>
          ) : null}
        </div>

        <div
          data-testid="hud-top-right"
          className={`flex max-w-full flex-wrap items-center gap-x-2 gap-y-0.5 rounded-full px-2.5 py-1 sm:px-3 sm:py-1.5 font-mono text-[10px] sm:text-[11px] text-slate-300 ${glassPill} ${topPillVisibilityClass}`}
        >
          <span>{`${status?.activeViewers ?? 0} watching`}</span>
          {telemetryText ? (
            <>
              <span className="text-white/25">·</span>
              <span>{telemetryText}</span>
            </>
          ) : null}
          {!connected ? (
            <>
              <span className="text-white/25">·</span>
              <span className="text-amber-400">Reconnecting</span>
            </>
          ) : null}
        </div>
      </div>

      <div
        data-testid="hud-bottom-dock"
        className={`absolute bottom-2.5 sm:bottom-3.5 left-1/2 -translate-x-1/2 z-20 flex max-w-[calc(100%-1rem)] items-center gap-1 sm:gap-1.5 rounded-full px-2 py-1 sm:px-2.5 sm:py-1.5 text-xs ${glassPill} ${visibilityClass}`}
      >
        <button
          type="button"
          onClick={onToggleMute}
          disabled={audioDisabled}
          aria-pressed={!audioDisabled && !muted}
          aria-label={
            audioDisabled
              ? `Audio (${audioTitle})`
              : muted
                ? 'Unmute audio'
                : 'Mute audio'
          }
          title={audioTitle}
          className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1.5 text-slate-200 transition hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-45"
        >
          {muted || audioDisabled ? (
            <VolumeX className="h-3.5 w-3.5" />
          ) : (
            <Volume2 className="h-3.5 w-3.5 text-emerald-400" />
          )}
          <span className="hidden sm:inline">
            {audioDisabled ? 'Audio' : muted ? 'Muted' : 'Audio'}
          </span>
          {audioDisabled ? (
            <span className="rounded bg-white/10 px-1 py-0.2 text-[9px] font-mono text-slate-300">
              N/A
            </span>
          ) : null}
        </button>

        <button
          type="button"
          onClick={onCaptureSnapshot}
          disabled={!isLiveAndActive || capturing}
          aria-label="Snap"
          title="Capture snapshot (S)"
          className="inline-flex items-center gap-1.5 rounded-full bg-sky-400 px-3 py-1.5 font-semibold text-slate-950 transition hover:bg-sky-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-200 disabled:cursor-not-allowed disabled:bg-sky-400/35 disabled:text-slate-950/60"
        >
          {capturing ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Camera className="h-3.5 w-3.5" />
          )}
          <span>Snap</span>
        </button>

        <button
          type="button"
          onClick={() => onToggleTab('snaps')}
          aria-pressed={activeTab === 'snaps'}
          aria-label={`Snaps (${snapshotsCount})`}
          title="Snapshot gallery"
          className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1.5 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
            activeTab === 'snaps'
              ? 'bg-sky-400/20 text-sky-300'
              : 'text-slate-200 hover:bg-white/10'
          }`}
        >
          <Images className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Snaps</span>
          <span className="rounded-full bg-white/10 px-1.5 py-0.5 font-mono text-[10px] leading-none text-slate-200">
            {snapshotsCount}
          </span>
        </button>

        <button
          type="button"
          onClick={() => onToggleTab('controls')}
          aria-pressed={activeTab === 'controls'}
          aria-label="Controls"
          title="Camera controls"
          className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1.5 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
            activeTab === 'controls'
              ? 'bg-sky-400/20 text-sky-300'
              : 'text-slate-200 hover:bg-white/10'
          }`}
        >
          <SlidersHorizontal className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Controls</span>
        </button>

        <button
          type="button"
          onClick={onToggleCameraOff}
          disabled={status === null || powerPending}
          aria-label={status?.cameraOff ? 'Turn camera on' : 'Turn camera off'}
          title={status?.cameraOff ? 'Turn camera on' : 'Turn camera off'}
          className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1.5 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-45 ${
            status?.cameraOff
              ? 'text-amber-300 hover:bg-amber-500/15'
              : 'text-rose-400 hover:bg-rose-500/15'
          }`}
        >
          <Power className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">
            {status?.cameraOff ? 'On' : 'Off'}
          </span>
        </button>

        <button
          type="button"
          onClick={onToggleFullscreen}
          aria-label={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
          title={isFullscreen ? 'Exit fullscreen (F)' : 'Fullscreen (F)'}
          className="inline-flex items-center justify-center rounded-full p-1.5 text-slate-200 transition hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
        >
          {isFullscreen ? (
            <Minimize2 className="h-3.5 w-3.5" />
          ) : (
            <Maximize2 className="h-3.5 w-3.5" />
          )}
        </button>
      </div>
    </>
  );
}
