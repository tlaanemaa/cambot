import type { ReactElement } from 'react';
import {
  AlertTriangle,
  Loader2,
  Moon,
  PowerOff,
  RefreshCw,
} from 'lucide-react';
import type { SystemStatusPayload } from '@cambot/shared';

export interface StateOverlayProps {
  status: SystemStatusPayload | null;
  isViewerIdle: boolean;
  connected?: boolean;
  pendingAction?: 'power' | 'reset' | null;
  onWake: () => void;
  onTurnOn: () => void;
  onResetCamera: () => void;
}

interface VisualStateDescriptor {
  dotClass: string;
  badge: string;
  title: string;
  detail: string;
  icon: ReactElement;
  action?: {
    label: string;
    pendingLabel: string;
    disabled: boolean;
    variant: 'primary' | 'danger';
    onClick: () => void;
  };
}

function resolveVisualState(
  props: StateOverlayProps,
): VisualStateDescriptor | null {
  const {
    status,
    isViewerIdle,
    connected = true,
    pendingAction = null,
    onWake,
    onTurnOn,
    onResetCamera,
  } = props;

  if (!status) {
    return {
      dotClass: 'bg-slate-400 animate-pulse',
      badge: 'CONNECTING',
      title: 'Connecting to CamBot',
      detail: connected
        ? 'Synchronizing camera status…'
        : 'Establishing WebSocket link…',
      icon: <Loader2 className="h-7 w-7 animate-spin text-sky-400" />,
    };
  }

  if (status.state === 'off') {
    return {
      dotClass: 'bg-amber-400',
      badge: 'CAMERA OFF',
      title: 'Camera Off',
      detail:
        status.statusDetail ||
        'Camera stream and microphone are currently switched off.',
      icon: <PowerOff className="h-7 w-7 text-amber-400" />,
      action: {
        label: 'Turn Camera On',
        pendingLabel: 'Turning On…',
        disabled: pendingAction === 'power',
        variant: 'primary',
        onClick: onTurnOn,
      },
    };
  }

  if (status.state === 'error' || status.state === 'recovering') {
    const isRecovering = status.state === 'recovering';
    return {
      dotClass: isRecovering ? 'bg-red-500 animate-pulse' : 'bg-red-500',
      badge: isRecovering ? 'RECOVERING' : 'CAMERA ERROR',
      title: isRecovering ? 'Recovering Camera' : 'Camera Unavailable',
      detail:
        status.statusDetail ||
        'The camera stream stalled or failed to initialize.',
      icon: isRecovering ? (
        <RefreshCw className="h-7 w-7 animate-spin text-red-400" />
      ) : (
        <AlertTriangle className="h-7 w-7 text-red-400" />
      ),
      action: {
        label: 'Reset Camera',
        pendingLabel: 'Resetting…',
        disabled: pendingAction === 'reset',
        variant: 'danger',
        onClick: onResetCamera,
      },
    };
  }

  if (status.state === 'waking') {
    return {
      dotClass: 'bg-sky-400 animate-pulse',
      badge: 'WAKING UP',
      title: 'Waking Camera',
      detail: status.statusDetail || 'Starting camera stream…',
      icon: <Loader2 className="h-7 w-7 animate-spin text-sky-400" />,
    };
  }

  if (isViewerIdle || status.state === 'sleeping') {
    const idleWhileLive = isViewerIdle && status.state === 'live';
    return {
      dotClass: 'bg-slate-400',
      badge: idleWhileLive ? 'STANDBY' : 'SLEEPING',
      title: idleWhileLive ? 'Standby Mode' : 'Camera Sleeping',
      detail: idleWhileLive
        ? 'Stream paused during inactivity to save power and bandwidth.'
        : status.statusDetail ||
          'Camera enters low-power standby when nobody is watching.',
      icon: <Moon className="h-7 w-7 text-slate-300" />,
      action: {
        label: 'Wake Camera',
        pendingLabel: 'Waking…',
        disabled: false,
        variant: 'primary',
        onClick: onWake,
      },
    };
  }

  return null;
}

/**
 * Renders the centered Cinema HUD glass state card for all non-live and
 * viewer-idle states; returns null when actively streaming live.
 */
export function StateOverlay(props: StateOverlayProps): ReactElement | null {
  const descriptor = resolveVisualState(props);
  if (!descriptor) {
    return null;
  }

  const buttonClass =
    descriptor.action?.variant === 'danger'
      ? 'bg-red-500/20 text-red-200 border border-red-500/40 hover:bg-red-500/30'
      : 'bg-sky-400 text-slate-950 hover:bg-sky-300';

  return (
    <div className="hud-scroll absolute inset-0 z-10 flex items-center justify-center overflow-y-auto bg-[#080b10]/90 bg-[radial-gradient(ellipse_at_top,_rgba(56,189,248,0.12),_transparent_62%)] px-3 py-12 sm:px-4 sm:pt-14 sm:pb-20 backdrop-blur-sm">
      <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-950/85 px-4 py-4 text-center shadow-2xl backdrop-blur-md sm:px-6 sm:py-7">
        <div className="mb-2.5 inline-flex items-center gap-2 rounded-full border border-white/10 bg-slate-900/80 px-3 py-1 font-mono text-[10px] tracking-wider text-slate-300 sm:mb-4 sm:text-[11px]">
          <span className={`h-2 w-2 rounded-full ${descriptor.dotClass}`} />
          <span>{descriptor.badge}</span>
        </div>

        <div className="mx-auto mb-2 flex h-10 w-10 items-center justify-center rounded-full border border-slate-800 bg-slate-900/90 sm:mb-3 sm:h-12 sm:w-12">
          {descriptor.icon}
        </div>

        <h2 className="text-base font-semibold text-slate-50 sm:text-lg">
          {descriptor.title}
        </h2>
        <p className="mt-1 text-xs leading-relaxed text-slate-400 sm:mt-1.5 sm:text-sm">
          {descriptor.detail}
        </p>

        {descriptor.action ? (
          <div className="mt-3.5 sm:mt-5">
            <button
              type="button"
              disabled={descriptor.action.disabled}
              onClick={descriptor.action.onClick}
              className={`inline-flex items-center justify-center rounded-full px-5 py-2 text-xs font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-60 sm:text-sm ${buttonClass}`}
            >
              {descriptor.action.disabled
                ? descriptor.action.pendingLabel
                : descriptor.action.label}
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
