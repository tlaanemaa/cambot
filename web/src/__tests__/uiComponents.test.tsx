import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CameraControl,
  HostTelemetry,
  SnapshotRecord,
  SystemStatusPayload,
} from '@cambot/shared';
import { cambotApi } from '../lib/api';
import { StateOverlay } from '../components/StateOverlay';
import { SideDeck, type DeckTab } from '../components/SideDeck';
import { SnapshotModal } from '../components/SnapshotModal';
import { PinGate } from '../components/PinGate';
import { HudOverlays } from '../components/HudOverlays';
import App from '../App';
import type { CambotSocketState } from '../hooks/useCambotSocket';

const mockUseCambotSocket = vi.fn<() => CambotSocketState>();

vi.mock('../hooks/useCambotSocket', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../hooks/useCambotSocket')>();
  return {
    ...actual,
    useCambotSocket: () => mockUseCambotSocket(),
  };
});

vi.mock('../player/StreamPlayer', () => ({
  StreamPlayer: ({
    active,
    muted,
  }: {
    active: boolean;
    muted: boolean;
  }) => (
    <div
      data-testid="mock-stream-player"
      data-active={String(active)}
      data-muted={String(muted)}
    />
  ),
}));

function makeStatus(
  overrides: Partial<SystemStatusPayload> = {},
): SystemStatusPayload {
  return {
    state: 'live',
    statusDetail: 'Streaming live',
    activeViewers: 2,
    totalViewers: 2,
    preset: 'balanced',
    resolution: '1280x720',
    fps: 30,
    bitrateKbps: 2000,
    audioStatus: 'active',
    cameraName: 'USB Cam',
    cameraOff: false,
    controlsSupported: true,
    idleTimeoutMinutes: 30,
    sleepGraceSeconds: 60,
    ...overrides,
  };
}

function makeSnapshots(): SnapshotRecord[] {
  return [
    {
      id: 'snap-abc12345',
      filename: 'cambot-20261212-120000.jpg',
      createdAt: '2026-12-12T12:00:00.000Z',
      width: 1280,
      height: 720,
      sizeBytes: 245_760,
    },
    {
      id: 'snap-def67890',
      filename: 'cambot-20261212-120500.jpg',
      createdAt: '2026-12-12T12:05:00.000Z',
      width: 1920,
      height: 1080,
      sizeBytes: 512_000,
    },
  ];
}

function makeControls(): CameraControl[] {
  return [
    {
      id: 'zoom_absolute',
      label: 'Zoom Absolute',
      group: 'framing',
      type: 'int',
      min: 100,
      max: 400,
      step: 10,
      defaultValue: 100,
      value: 140,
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
      max: 255,
      step: 5,
      defaultValue: 0,
      value: 50,
      inactive: true,
    },
    {
      id: 'power_line_frequency',
      label: 'Power Line Frequency',
      group: 'image',
      type: 'menu',
      defaultValue: 1,
      value: 1,
      inactive: false,
      menuItems: [
        { value: 0, label: 'Disabled' },
        { value: 1, label: '50 Hz' },
        { value: 2, label: '60 Hz' },
      ],
    },
    {
      id: 'custom_mode',
      label: 'Custom Mode',
      group: 'other',
      type: 'int',
      min: 0,
      max: 10,
      step: 1,
      defaultValue: 2,
      value: 2,
      inactive: false,
    },
  ];
}

function makeSocketState(
  overrides: Partial<CambotSocketState> = {},
): CambotSocketState {
  return {
    connected: true,
    authRequired: false,
    status: makeStatus(),
    controls: makeControls(),
    snapshots: makeSnapshots(),
    telemetry: {
      cpuPercent: 18,
      cpuTempC: 48.2,
      memUsedMb: 512,
      memTotalMb: 2048,
      hostUptimeSec: 3600,
      appUptimeSec: 120,
    },
    isViewerIdle: false,
    lastError: null,
    wakeFromIdle: vi.fn(),
    actions: {
      setCameraOff: vi.fn().mockResolvedValue(undefined),
      setPreset: vi.fn().mockResolvedValue(undefined),
      setControl: vi.fn().mockResolvedValue(true),
      resetControls: vi.fn().mockResolvedValue(undefined),
      resetCamera: vi.fn().mockResolvedValue(undefined),
      captureSnapshot: vi.fn().mockResolvedValue(makeSnapshots()[0]),
      deleteSnapshot: vi.fn().mockResolvedValue(undefined),
      loginPin: vi.fn().mockResolvedValue(true),
    },
    ...overrides,
  };
}

describe('Cinema HUD UI Components', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  describe('StateOverlay', () => {
    it('renders Standby / Sleeping screen when isViewerIdle is true and triggers onWake', () => {
      const onWake = vi.fn();
      render(
        <StateOverlay
          status={makeStatus({ state: 'live' })}
          isViewerIdle={true}
          onWake={onWake}
          onTurnOn={vi.fn()}
          onResetCamera={vi.fn()}
        />,
      );

      expect(
        screen.getByRole('heading', { name: /standby/i }),
      ).toBeInTheDocument();
      const wakeBtn = screen.getByRole('button', { name: 'Wake Camera' });
      fireEvent.click(wakeBtn);
      expect(onWake).toHaveBeenCalledTimes(1);
    });

    it('renders Standby / Sleeping screen when state is sleeping and triggers onWake', () => {
      const onWake = vi.fn();
      render(
        <StateOverlay
          status={makeStatus({
            state: 'sleeping',
            statusDetail: 'Camera sleeping',
          })}
          isViewerIdle={false}
          onWake={onWake}
          onTurnOn={vi.fn()}
          onResetCamera={vi.fn()}
        />,
      );

      expect(
        screen.getByRole('heading', { name: /sleeping/i }),
      ).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Wake Camera' }));
      expect(onWake).toHaveBeenCalledTimes(1);
    });

    it('renders waking state with live statusDetail', () => {
      render(
        <StateOverlay
          status={makeStatus({
            state: 'waking',
            statusDetail: 'Discovering camera…',
          })}
          isViewerIdle={false}
          onWake={vi.fn()}
          onTurnOn={vi.fn()}
          onResetCamera={vi.fn()}
        />,
      );

      expect(screen.getByText('Discovering camera…')).toBeInTheDocument();
    });

    it('renders Camera Off state with Turn Camera On button invoking onTurnOn', () => {
      const onTurnOn = vi.fn();
      render(
        <StateOverlay
          status={makeStatus({
            state: 'off',
            cameraOff: true,
            statusDetail: 'Camera switched off',
          })}
          isViewerIdle={false}
          onWake={vi.fn()}
          onTurnOn={onTurnOn}
          onResetCamera={vi.fn()}
        />,
      );

      expect(screen.getByText('Camera Off')).toBeInTheDocument();
      const btn = screen.getByRole('button', { name: 'Turn Camera On' });
      fireEvent.click(btn);
      expect(onTurnOn).toHaveBeenCalledTimes(1);
    });

    it.each(['error', 'recovering'] as const)(
      'renders %s state with statusDetail and Reset Camera button',
      (state) => {
        const onResetCamera = vi.fn();
        render(
          <StateOverlay
            status={makeStatus({
              state,
              statusDetail: 'USB bus stall detected',
            })}
            isViewerIdle={false}
            onWake={vi.fn()}
            onTurnOn={vi.fn()}
            onResetCamera={onResetCamera}
          />,
        );

        expect(screen.getByText('USB bus stall detected')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Reset Camera' }));
        expect(onResetCamera).toHaveBeenCalledTimes(1);
      },
    );

    it('uses my-auto safe centering on the card without items-center on the scroll wrapper', () => {
      const { container } = render(
        <StateOverlay
          status={makeStatus({ state: 'off', cameraOff: true })}
          isViewerIdle={false}
          onWake={vi.fn()}
          onTurnOn={vi.fn()}
          onResetCamera={vi.fn()}
        />,
      );

      const scrollWrapper = container.firstElementChild as HTMLElement;
      const card = scrollWrapper.firstElementChild as HTMLElement;
      expect(scrollWrapper).toHaveClass('overflow-y-auto');
      expect(scrollWrapper).not.toHaveClass('items-center');
      expect(card).toHaveClass('my-auto');
    });

    it('renders nothing (null) when state is live and not idle', () => {
      const { container } = render(
        <StateOverlay
          status={makeStatus({ state: 'live' })}
          isViewerIdle={false}
          onWake={vi.fn()}
          onTurnOn={vi.fn()}
          onResetCamera={vi.fn()}
        />,
      );

      expect(container.firstChild).toBeNull();
    });
  });

  describe('SideDeck', () => {
    it('renders tabbed header (Controls, Snaps (N)) and switches cleanly between tabs', () => {
      const snaps = makeSnapshots();
      function Harness() {
        const [tab, setTab] = useState<DeckTab>('controls');
        return (
          <SideDeck
            activeTab={tab}
            onTabChange={setTab}
            onClose={vi.fn()}
            preset="balanced"
            controls={makeControls()}
            controlsSupported={true}
            cameraState="live"
            snapshots={snaps}
            onSelectPreset={vi.fn()}
            onChangeControl={vi.fn()}
            onResetDefaults={vi.fn()}
            onResetCamera={vi.fn()}
            onSelectSnapshot={vi.fn()}
            onDeleteSnapshot={vi.fn()}
          />
        );
      }

      render(<Harness />);

      const controlsTab = screen.getByRole('tab', { name: 'Controls' });
      const snapsTab = screen.getByRole('tab', {
        name: `Snaps (${snaps.length})`,
      });
      expect(controlsTab).toHaveAttribute('aria-selected', 'true');
      expect(snapsTab).toHaveAttribute('aria-selected', 'false');
      expect(screen.getByText('Quality Preset')).toBeInTheDocument();

      fireEvent.click(snapsTab);
      expect(snapsTab).toHaveAttribute('aria-selected', 'true');
      expect(controlsTab).toHaveAttribute('aria-selected', 'false');
      expect(screen.queryByText('Quality Preset')).not.toBeInTheDocument();

      fireEvent.click(controlsTab);
      expect(controlsTab).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByText('Quality Preset')).toBeInTheDocument();
    });

    it('renders Quality Preset segmented selector and calls onSelectPreset', () => {
      const onSelectPreset = vi.fn();
      render(
        <SideDeck
          activeTab="controls"
          onTabChange={vi.fn()}
          onClose={vi.fn()}
          preset="balanced"
          controls={makeControls()}
          controlsSupported={true}
          cameraState="live"
          snapshots={[]}
          onSelectPreset={onSelectPreset}
          onChangeControl={vi.fn()}
          onResetDefaults={vi.fn()}
          onResetCamera={vi.fn()}
          onSelectSnapshot={vi.fn()}
          onDeleteSnapshot={vi.fn()}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /480p/i }));
      fireEvent.click(screen.getByRole('button', { name: /720p/i }));
      fireEvent.click(screen.getByRole('button', { name: /1080p/i }));

      expect(onSelectPreset).toHaveBeenNthCalledWith(1, 'low');
      expect(onSelectPreset).toHaveBeenNthCalledWith(2, 'balanced');
      expect(onSelectPreset).toHaveBeenNthCalledWith(3, 'crisp');
    });

    it('groups CameraControl[] under headings, disables inactive controls, debounces sliders (120ms), and calls reset callbacks', () => {
      vi.useFakeTimers();
      const onChangeControl = vi.fn();
      const onResetDefaults = vi.fn();
      const onResetCamera = vi.fn();

      render(
        <SideDeck
          activeTab="controls"
          onTabChange={vi.fn()}
          onClose={vi.fn()}
          preset="balanced"
          controls={makeControls()}
          controlsSupported={true}
          cameraState="live"
          snapshots={[]}
          onSelectPreset={vi.fn()}
          onChangeControl={onChangeControl}
          onResetDefaults={onResetDefaults}
          onResetCamera={onResetCamera}
          onSelectSnapshot={vi.fn()}
          onDeleteSnapshot={vi.fn()}
        />,
      );

      expect(screen.getByText('Framing')).toBeInTheDocument();
      expect(screen.getByText('Focus')).toBeInTheDocument();
      expect(screen.getByText('Exposure & Image')).toBeInTheDocument();
      expect(screen.getByText('Other')).toBeInTheDocument();

      const zoomSlider = screen.getByLabelText('Zoom Absolute') as HTMLInputElement;
      const focusToggle = screen.getByLabelText(
        'Focus Automatic Continuous',
      ) as HTMLInputElement;
      const focusSlider = screen.getByLabelText('Focus Absolute') as HTMLInputElement;
      const freqSelect = screen.getByLabelText(
        'Power Line Frequency',
      ) as HTMLSelectElement;

      expect(zoomSlider.type).toBe('range');
      expect(focusToggle.type).toBe('checkbox');
      expect(focusToggle).toBeChecked();
      expect(focusSlider).toBeDisabled();
      expect(freqSelect.tagName).toBe('SELECT');

      // Rapid slider updates should debounce to a single call after 120ms.
      fireEvent.change(zoomSlider, { target: { value: '180' } });
      fireEvent.change(zoomSlider, { target: { value: '220' } });
      expect(zoomSlider.value).toBe('220');
      expect(onChangeControl).not.toHaveBeenCalled();

      act(() => {
        vi.advanceTimersByTime(119);
      });
      expect(onChangeControl).not.toHaveBeenCalled();

      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(onChangeControl).toHaveBeenCalledTimes(1);
      expect(onChangeControl).toHaveBeenCalledWith('zoom_absolute', 220);

      // Immediate updates for bool and menu controls.
      fireEvent.click(focusToggle);
      expect(onChangeControl).toHaveBeenCalledWith(
        'focus_automatic_continuous',
        0,
      );

      fireEvent.change(freqSelect, { target: { value: '2' } });
      expect(onChangeControl).toHaveBeenCalledWith('power_line_frequency', 2);

      // Footer buttons.
      fireEvent.click(screen.getByRole('button', { name: 'Defaults' }));
      expect(onResetDefaults).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole('button', { name: /Reset Cam/i }));
      expect(onResetCamera).toHaveBeenCalledTimes(1);
    });

    it('renders empty-state message when controlsSupported is false without hiding presets or Reset Camera', () => {
      render(
        <SideDeck
          activeTab="controls"
          onTabChange={vi.fn()}
          onClose={vi.fn()}
          preset="balanced"
          controls={[]}
          controlsSupported={false}
          cameraState="live"
          snapshots={[]}
          onSelectPreset={vi.fn()}
          onChangeControl={vi.fn()}
          onResetDefaults={vi.fn()}
          onResetCamera={vi.fn()}
          onSelectSnapshot={vi.fn()}
          onDeleteSnapshot={vi.fn()}
        />,
      );

      expect(
        screen.getByText(/controls are not supported/i),
      ).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /480p/i })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /720p/i })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /1080p/i })).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: /Reset Cam/i }),
      ).toBeInTheDocument();
    });

    it('renders thumbnail grid in Snaps tab and clicking a snap calls onSelectSnapshot', () => {
      const snaps = makeSnapshots();
      const onSelectSnapshot = vi.fn();

      render(
        <SideDeck
          activeTab="snaps"
          onTabChange={vi.fn()}
          onClose={vi.fn()}
          preset="balanced"
          controls={[]}
          controlsSupported={true}
          cameraState="live"
          snapshots={snaps}
          onSelectPreset={vi.fn()}
          onChangeControl={vi.fn()}
          onResetDefaults={vi.fn()}
          onResetCamera={vi.fn()}
          onSelectSnapshot={onSelectSnapshot}
          onDeleteSnapshot={vi.fn()}
        />,
      );

      const firstImg = screen.getByAltText(`Snapshot ${snaps[0].filename}`);
      expect(firstImg).toHaveAttribute('src', cambotApi.snapshotUrl(snaps[0].id));

      fireEvent.click(firstImg.closest('button')!);
      expect(onSelectSnapshot).toHaveBeenCalledTimes(1);
      expect(onSelectSnapshot).toHaveBeenCalledWith(snaps[0]);
    });

    it('reverts optimistic localValues back to server control values when onChangeControl returns false or rejects', async () => {
      vi.useFakeTimers();
      const onChangeControl = vi
        .fn()
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(false)
        .mockRejectedValueOnce(new Error('V4L2 error'));

      render(
        <SideDeck
          activeTab="controls"
          onTabChange={vi.fn()}
          onClose={vi.fn()}
          preset="balanced"
          controls={makeControls()}
          controlsSupported={true}
          cameraState="live"
          snapshots={[]}
          onSelectPreset={vi.fn()}
          onChangeControl={onChangeControl}
          onResetDefaults={vi.fn()}
          onResetCamera={vi.fn()}
          onSelectSnapshot={vi.fn()}
          onDeleteSnapshot={vi.fn()}
        />,
      );

      const zoomSlider = screen.getByLabelText('Zoom Absolute') as HTMLInputElement;
      const focusToggle = screen.getByLabelText(
        'Focus Automatic Continuous',
      ) as HTMLInputElement;
      const freqSelect = screen.getByLabelText(
        'Power Line Frequency',
      ) as HTMLSelectElement;

      expect(zoomSlider.value).toBe('140');
      expect(focusToggle).toBeChecked();
      expect(freqSelect.value).toBe('1');

      // Slider optimistic update reverts after debounced onChangeControl resolves false
      fireEvent.change(zoomSlider, { target: { value: '260' } });
      expect(zoomSlider.value).toBe('260');

      await act(async () => {
        vi.advanceTimersByTime(120);
        await Promise.resolve();
      });
      expect(onChangeControl).toHaveBeenCalledWith('zoom_absolute', 260);
      expect(zoomSlider.value).toBe('140');

      // Bool toggle reverts when onChangeControl resolves false
      await act(async () => {
        fireEvent.click(focusToggle);
        await Promise.resolve();
      });
      expect(onChangeControl).toHaveBeenCalledWith('focus_automatic_continuous', 0);
      expect(focusToggle).toBeChecked();

      // Menu select reverts when onChangeControl rejects
      await act(async () => {
        fireEvent.change(freqSelect, { target: { value: '2' } });
        await Promise.resolve();
      });
      expect(onChangeControl).toHaveBeenCalledWith('power_line_frequency', 2);
      expect(freqSelect.value).toBe('1');
    });
  });

  describe('SnapshotModal', () => {
    it('renders full-size image, metadata, plain-HTTP download link, and Delete button', () => {
      const snap = makeSnapshots()[0];
      const onDelete = vi.fn();
      const onClose = vi.fn();

      render(
        <SnapshotModal
          snapshot={snap}
          onClose={onClose}
          onDelete={onDelete}
        />,
      );

      const dialog = screen.getByRole('dialog');
      expect(dialog).toHaveAttribute('aria-modal', 'true');

      const img = screen.getByAltText(`Snapshot ${snap.filename}`);
      expect(img).toHaveAttribute('src', cambotApi.snapshotUrl(snap.id));

      expect(screen.getByText(/1280\s*[×x]\s*720/)).toBeInTheDocument();
      expect(screen.getByText(snap.filename)).toBeInTheDocument();

      const downloadLink = screen.getByRole('link', { name: /download/i });
      expect(downloadLink).toHaveAttribute(
        'href',
        cambotApi.snapshotDownloadUrl(snap.id),
      );
      expect(downloadLink).toHaveAttribute('download', snap.filename);

      fireEvent.click(screen.getByRole('button', { name: /delete/i }));
      expect(onDelete).toHaveBeenCalledWith(snap.id);

      fireEvent.keyDown(window, { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(1);

      fireEvent.click(dialog);
      expect(onClose).toHaveBeenCalledTimes(2);
    });
  });

  describe('PinGate', () => {
    it('submits entered PIN via onSubmit and shows inline error when login returns false', async () => {
      const onSubmit = vi.fn().mockResolvedValue(false);

      render(<PinGate onSubmit={onSubmit} />);

      const input = screen.getByLabelText(/access pin/i);
      fireEvent.change(input, { target: { value: '1234' } });
      fireEvent.submit(input.closest('form')!);

      await waitFor(() => {
        expect(onSubmit).toHaveBeenCalledWith('1234');
      });

      expect(await screen.findByRole('alert')).toHaveTextContent(
        /incorrect pin/i,
      );
    });
  });

  describe('HudOverlays', () => {
    it('renders live status, video metrics, telemetry, and omits °C when cpuTempC is null', () => {
      const telemetryNoTemp: HostTelemetry = {
        cpuPercent: 24.4,
        cpuTempC: null,
        memUsedMb: 500,
        memTotalMb: 2048,
        hostUptimeSec: 100,
        appUptimeSec: 50,
      };

      render(
        <HudOverlays
          status={makeStatus({ activeViewers: 3, audioStatus: 'unavailable' })}
          telemetry={telemetryNoTemp}
          transport="mjpeg"
          videoMetrics={{ width: 1280, height: 720, fps: 0 }}
          isViewerIdle={false}
          muted={true}
          audioUnavailableReason="Audio N/A in MJPEG mode"
          capturing={false}
          snapshotsCount={4}
          activeTab={null}
          isFullscreen={false}
          hidden={false}
          onToggleMute={vi.fn()}
          onCaptureSnapshot={vi.fn()}
          onToggleTab={vi.fn()}
          onToggleCameraOff={vi.fn()}
          onToggleFullscreen={vi.fn()}
        />,
      );

      expect(screen.getByText('LIVE')).toBeInTheDocument();
      expect(screen.getByText('720p · 30fps · MJPEG')).toBeInTheDocument();
      expect(screen.getByText('3 watching')).toBeInTheDocument();
      expect(screen.getByText(/24%/)).toBeInTheDocument();
      expect(screen.queryByText(/°C/)).not.toBeInTheDocument();

      const audioBtn = screen.getByRole('button', { name: /audio/i });
      expect(audioBtn).toBeDisabled();
      expect(audioBtn).toHaveAttribute('title', 'Audio N/A in MJPEG mode');
    });

    it('renders top-left and top-right HUD pills in a wrapping flex container to prevent overlap on narrow screens', () => {
      render(
        <HudOverlays
          status={makeStatus({ activeViewers: 2 })}
          telemetry={{
            cpuPercent: 32,
            cpuTempC: 51,
            memUsedMb: 512,
            memTotalMb: 2048,
            hostUptimeSec: 100,
            appUptimeSec: 50,
          }}
          transport="webrtc"
          videoMetrics={{ width: 1280, height: 720, fps: 30 }}
          isViewerIdle={false}
          connected={false}
          muted={true}
          audioUnavailableReason={null}
          capturing={false}
          snapshotsCount={0}
          activeTab={null}
          isFullscreen={false}
          hidden={false}
          onToggleMute={vi.fn()}
          onCaptureSnapshot={vi.fn()}
          onToggleTab={vi.fn()}
          onToggleCameraOff={vi.fn()}
          onToggleFullscreen={vi.fn()}
        />,
      );

      const topBar = screen.getByTestId('hud-top-bar');
      const topLeft = screen.getByTestId('hud-top-left');
      const topRight = screen.getByTestId('hud-top-right');

      expect(topBar).toContainElement(topLeft);
      expect(topBar).toContainElement(topRight);
      expect(topBar).toHaveClass('flex', 'flex-wrap', 'justify-between', 'pointer-events-none');
      expect(topLeft).not.toHaveClass('absolute');
      expect(topRight).not.toHaveClass('absolute');
      expect(topLeft).toHaveClass('pointer-events-auto');
      expect(topRight).toHaveClass('pointer-events-auto');
      expect(screen.getByText('Reconnecting')).toBeInTheDocument();
    });
  });

  describe('App integration', () => {
    beforeEach(() => {
      mockUseCambotSocket.mockReset();
    });

    it('renders PinGate when authRequired is true', () => {
      mockUseCambotSocket.mockReturnValue(
        makeSocketState({ authRequired: true }),
      );

      render(<App />);
      expect(screen.getByLabelText(/access pin/i)).toBeInTheDocument();
      expect(screen.queryByTestId('mock-stream-player')).not.toBeInTheDocument();
    });

    it('auto-hides HUD after 3s of inactivity when live and no panel/modal open, and reveals on pointer move', () => {
      vi.useFakeTimers();
      mockUseCambotSocket.mockReturnValue(makeSocketState());

      render(<App />);

      const liveBadge = screen.getByText('LIVE');
      const topLeftPill = liveBadge.closest('[data-testid="hud-top-left"]')!;
      expect(topLeftPill.className).toContain('opacity-100');

      act(() => {
        vi.advanceTimersByTime(2999);
      });
      expect(topLeftPill.className).toContain('opacity-100');

      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(topLeftPill.className).toContain('opacity-0');

      fireEvent.pointerMove(window);
      expect(topLeftPill.className).toContain('opacity-100');
    });

    it('tears down StreamPlayer when viewer is idle and opens SnapshotModal on Snap click', async () => {
      const state = makeSocketState();
      mockUseCambotSocket.mockReturnValue(state);

      const { rerender } = render(<App />);

      expect(screen.getByTestId('mock-stream-player')).toHaveAttribute(
        'data-active',
        'true',
      );

      // Capturing snapshot opens modal cleanly.
      fireEvent.click(screen.getByRole('button', { name: /snap$/i }));
      await waitFor(() => {
        expect(state.actions.captureSnapshot).toHaveBeenCalledTimes(1);
      });
      expect(await screen.findByRole('dialog')).toBeInTheDocument();

      // Viewer idle disables StreamPlayer.
      mockUseCambotSocket.mockReturnValue(
        makeSocketState({ isViewerIdle: true }),
      );
      rerender(<App />);
      expect(screen.getByTestId('mock-stream-player')).toHaveAttribute(
        'data-active',
        'false',
      );
    });

    it('keeps HUD visible when SideDeck is open and handles keyboard shortcuts safely', async () => {
      vi.useFakeTimers();
      const state = makeSocketState();
      mockUseCambotSocket.mockReturnValue(state);

      render(<App />);

      // Open Controls side deck via dock button.
      fireEvent.click(screen.getByRole('button', { name: 'Controls' }));
      expect(screen.getByRole('tab', { name: 'Controls' })).toBeInTheDocument();

      // Advance well past 3s auto-hide: HUD must remain visible while deck is open.
      act(() => {
        vi.advanceTimersByTime(5_000);
      });
      const topLeftPill = screen
        .getByText('LIVE')
        .closest('[data-testid="hud-top-left"]')!;
      expect(topLeftPill.className).toContain('opacity-100');

      // Shortcuts ignored while focused inside <select> or <input>.
      const select = screen.getByLabelText('Power Line Frequency');
      fireEvent.keyDown(select, { key: 'm' });
      expect(screen.getByTestId('mock-stream-player')).toHaveAttribute(
        'data-muted',
        'true',
      );

      // Pressing M on window toggles mute.
      fireEvent.keyDown(window, { key: 'm' });
      expect(screen.getByTestId('mock-stream-player')).toHaveAttribute(
        'data-muted',
        'false',
      );

      // Pressing S on window captures snapshot and opens SnapshotModal.
      vi.useRealTimers();
      fireEvent.keyDown(window, { key: 's' });
      await waitFor(() => {
        expect(state.actions.captureSnapshot).toHaveBeenCalledTimes(1);
      });
      expect(await screen.findByRole('dialog')).toBeInTheDocument();

      // First Escape closes modal while keeping SideDeck open.
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(screen.getByRole('tab', { name: 'Controls' })).toBeInTheDocument();

      // Second Escape closes SideDeck.
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(
        screen.queryByRole('tab', { name: 'Controls' }),
      ).not.toBeInTheDocument();
    });

    it('catches captureSnapshot rejection cleanly and renders dismissible error banner', async () => {
      const state = makeSocketState({
        lastError: 'Snapshot failed on host',
      });
      state.actions.captureSnapshot = vi
        .fn()
        .mockRejectedValue(new Error('Snapshot failed on host'));
      mockUseCambotSocket.mockReturnValue(state);

      render(<App />);

      fireEvent.click(screen.getByRole('button', { name: 'Snap' }));
      await waitFor(() => {
        expect(state.actions.captureSnapshot).toHaveBeenCalledTimes(1);
      });

      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent('Snapshot failed on host');

      fireEvent.click(screen.getByRole('button', { name: 'Dismiss error' }));
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });
});
