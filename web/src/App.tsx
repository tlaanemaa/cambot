import {
  type ReactElement,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { AlertCircle, X } from 'lucide-react';
import type { SnapshotRecord, StreamTransport } from '@cambot/shared';
import { HudOverlays } from './components/HudOverlays';
import { PinGate } from './components/PinGate';
import { type DeckTab, SideDeck } from './components/SideDeck';
import { SnapshotModal } from './components/SnapshotModal';
import { StateOverlay } from './components/StateOverlay';
import { useCambotSocket } from './hooks/useCambotSocket';
import { StreamPlayer, type VideoMetrics } from './player/StreamPlayer';

const HUD_AUTO_HIDE_MS = 3_000;

function isInteractiveInputTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  );
}

/**
 * Main Cinema HUD v2 application shell coordinating WebSocket camera state,
 * reflowing desktop/mobile SideDeck, auto-hiding HUD overlays, and keyboard shortcuts.
 */
export default function App(): ReactElement {
  const {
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
  } = useCambotSocket();

  const rootRef = useRef<HTMLDivElement | null>(null);
  const [deckTab, setDeckTab] = useState<DeckTab | null>(null);
  const [activeSnapshot, setActiveSnapshot] = useState<SnapshotRecord | null>(
    null,
  );
  const [muted, setMuted] = useState(true);
  const [transport, setTransport] = useState<StreamTransport | null>(null);
  const [videoMetrics, setVideoMetrics] = useState<VideoMetrics | null>(null);
  const [audioUnavailableReason, setAudioUnavailableReason] = useState<
    string | null
  >(null);
  const [capturing, setCapturing] = useState(false);
  const [deletingSnapshot, setDeletingSnapshot] = useState(false);
  const [pendingOverlayAction, setPendingOverlayAction] = useState<
    'power' | 'reset' | null
  >(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [hudIdleHidden, setHudIdleHidden] = useState(false);
  const [dismissedError, setDismissedError] = useState<string | null>(null);

  const isLiveAndActive = status?.state === 'live' && !isViewerIdle;
  const canAutoHideHud =
    isLiveAndActive && deckTab === null && activeSnapshot === null;
  const hudHidden = canAutoHideHud && hudIdleHidden;

  useEffect(() => {
    setDismissedError(null);
  }, [lastError]);

  useEffect(() => {
    if (!isLiveAndActive) {
      setVideoMetrics(null);
    }
  }, [isLiveAndActive]);

  useEffect(() => {
    const handleFullscreenChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
    };
  }, []);

  // Auto-hide HUD pills and floating dock after 3s of pointer/touch inactivity.
  useEffect(() => {
    if (!canAutoHideHud) {
      setHudIdleHidden(false);
      return;
    }

    let timer: ReturnType<typeof setTimeout> | null = null;

    const resetTimer = () => {
      setHudIdleHidden(false);
      if (timer !== null) {
        clearTimeout(timer);
      }
      timer = setTimeout(() => {
        setHudIdleHidden(true);
      }, HUD_AUTO_HIDE_MS);
    };

    resetTimer();

    window.addEventListener('pointermove', resetTimer, { passive: true });
    window.addEventListener('pointerdown', resetTimer, { passive: true });
    window.addEventListener('touchstart', resetTimer, { passive: true });
    window.addEventListener('keydown', resetTimer);

    return () => {
      if (timer !== null) {
        clearTimeout(timer);
      }
      window.removeEventListener('pointermove', resetTimer);
      window.removeEventListener('pointerdown', resetTimer);
      window.removeEventListener('touchstart', resetTimer);
      window.removeEventListener('keydown', resetTimer);
    };
  }, [canAutoHideHud]);

  const toggleFullscreen = useCallback(async () => {
    const container = rootRef.current;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (
        container &&
        typeof container.requestFullscreen === 'function'
      ) {
        await container.requestFullscreen();
      }
    } catch {
      // Ignore blocked or unsupported fullscreen requests (e.g., mobile Safari).
    }
  }, []);

  const handleCaptureSnapshot = useCallback(async () => {
    if (!isLiveAndActive || capturing) {
      return;
    }
    setCapturing(true);
    try {
      const record = await actions.captureSnapshot();
      setActiveSnapshot(record);
    } catch {
      // Error surfaced via lastError state.
    } finally {
      setCapturing(false);
    }
  }, [actions, capturing, isLiveAndActive]);

  const handleDeleteSnapshot = useCallback(
    async (id: string) => {
      setDeletingSnapshot(true);
      try {
        await actions.deleteSnapshot(id);
        setActiveSnapshot((prev) => (prev?.id === id ? null : prev));
      } finally {
        setDeletingSnapshot(false);
      }
    },
    [actions],
  );

  const handleToggleCameraOff = useCallback(async () => {
    if (!status || pendingOverlayAction === 'power') {
      return;
    }
    setPendingOverlayAction('power');
    try {
      await actions.setCameraOff(!status.cameraOff);
    } finally {
      setPendingOverlayAction(null);
    }
  }, [actions, pendingOverlayAction, status]);

  const handleTurnCameraOn = useCallback(async () => {
    if (pendingOverlayAction === 'power') {
      return;
    }
    setPendingOverlayAction('power');
    try {
      await actions.setCameraOff(false);
    } finally {
      setPendingOverlayAction(null);
    }
  }, [actions, pendingOverlayAction]);

  const handleResetCamera = useCallback(async () => {
    if (pendingOverlayAction === 'reset') {
      return;
    }
    setPendingOverlayAction('reset');
    try {
      await actions.resetCamera();
    } finally {
      setPendingOverlayAction(null);
    }
  }, [actions, pendingOverlayAction]);

  const handleToggleTab = useCallback((tab: DeckTab) => {
    setDeckTab((prev) => (prev === tab ? null : tab));
  }, []);

  // Global HUD keyboard shortcuts (ignored while typing or adjusting form controls).
  useEffect(() => {
    if (authRequired) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) {
        return;
      }
      if (isInteractiveInputTarget(event.target)) {
        return;
      }

      if (event.key === 'Escape') {
        if (activeSnapshot === null && deckTab !== null) {
          setDeckTab(null);
        }
        return;
      }

      const lower = event.key.toLowerCase();
      if (lower === 'f') {
        event.preventDefault();
        void toggleFullscreen();
      } else if (lower === 'm') {
        event.preventDefault();
        setMuted((prev) => !prev);
      } else if (lower === 's') {
        if (isLiveAndActive && !capturing) {
          event.preventDefault();
          void handleCaptureSnapshot();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [
    activeSnapshot,
    authRequired,
    capturing,
    deckTab,
    handleCaptureSnapshot,
    isLiveAndActive,
    toggleFullscreen,
  ]);

  if (authRequired) {
    return (
      <PinGate onSubmit={actions.loginPin} externalError={lastError} />
    );
  }

  const visibleError =
    lastError && lastError !== dismissedError ? lastError : null;

  const videoPaneLayoutClass =
    deckTab !== null
      ? 'w-full aspect-video shrink-0 md:aspect-auto md:flex-1'
      : 'flex-1';

  return (
    <div
      ref={rootRef}
      className="flex h-dvh w-screen flex-col overflow-hidden bg-[#080b10] text-slate-100 md:flex-row"
    >
      <div
        className={`relative flex min-w-0 items-center justify-center overflow-hidden bg-[#06090e] ${videoPaneLayoutClass}`}
      >
        <StreamPlayer
          active={isLiveAndActive}
          muted={muted}
          onTransportChange={setTransport}
          onVideoMetrics={setVideoMetrics}
          onAudioUnavailableReason={setAudioUnavailableReason}
        />

        <StateOverlay
          status={status}
          isViewerIdle={isViewerIdle}
          connected={connected}
          pendingAction={pendingOverlayAction}
          onWake={wakeFromIdle}
          onTurnOn={() => {
            void handleTurnCameraOn();
          }}
          onResetCamera={() => {
            void handleResetCamera();
          }}
        />

        <HudOverlays
          status={status}
          telemetry={telemetry}
          transport={transport}
          videoMetrics={videoMetrics}
          isViewerIdle={isViewerIdle}
          connected={connected}
          muted={muted}
          audioUnavailableReason={audioUnavailableReason}
          capturing={capturing}
          powerPending={pendingOverlayAction === 'power'}
          snapshotsCount={snapshots.length}
          activeTab={deckTab}
          isFullscreen={isFullscreen}
          hidden={hudHidden}
          onToggleMute={() => setMuted((prev) => !prev)}
          onCaptureSnapshot={() => {
            void handleCaptureSnapshot();
          }}
          onToggleTab={handleToggleTab}
          onToggleCameraOff={() => {
            void handleToggleCameraOff();
          }}
          onToggleFullscreen={() => {
            void toggleFullscreen();
          }}
        />

        {visibleError ? (
          <div
            role="alert"
            className="absolute top-14 left-1/2 z-30 flex max-w-[calc(100%-2rem)] -translate-x-1/2 items-center gap-2 rounded-full border border-red-500/40 bg-red-950/85 px-3.5 py-1.5 text-xs text-red-100 shadow-lg backdrop-blur-md"
          >
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-red-400" />
            <span className="truncate">{visibleError}</span>
            <button
              type="button"
              onClick={() => setDismissedError(visibleError)}
              aria-label="Dismiss error"
              className="rounded-full p-0.5 text-red-200 transition hover:bg-red-500/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-400"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : null}
      </div>

      {deckTab !== null ? (
        <SideDeck
          activeTab={deckTab}
          onTabChange={setDeckTab}
          onClose={() => setDeckTab(null)}
          preset={status?.preset ?? 'balanced'}
          controls={controls}
          controlsSupported={status?.controlsSupported ?? true}
          cameraState={status?.state ?? null}
          cameraOff={status?.cameraOff ?? false}
          snapshots={snapshots}
          onSelectPreset={(preset) => {
            void actions.setPreset(preset);
          }}
          onChangeControl={(id, value) => {
            void actions.setControl(id, value);
          }}
          onResetDefaults={() => {
            void actions.resetControls();
          }}
          onResetCamera={() => {
            void handleResetCamera();
          }}
          onSelectSnapshot={setActiveSnapshot}
          onDeleteSnapshot={(id) => {
            void handleDeleteSnapshot(id);
          }}
        />
      ) : null}

      <SnapshotModal
        snapshot={activeSnapshot}
        deleting={deletingSnapshot}
        onClose={() => setActiveSnapshot(null)}
        onDelete={(id) => {
          void handleDeleteSnapshot(id);
        }}
      />
    </div>
  );
}
