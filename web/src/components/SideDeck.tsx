import { type ReactElement, useEffect, useId, useRef, useState } from 'react';
import { Download, RotateCcw, Trash2, X } from 'lucide-react';
import {
  type CameraControl,
  type CameraState,
  type ControlGroup,
  PRESET_CONFIGS,
  type QualityPreset,
  type SnapshotRecord,
} from '@cambot/shared';
import { cambotApi } from '../lib/api';
import { formatSnapshotTimestamp } from '../lib/format';

export type DeckTab = 'controls' | 'snaps';

export interface SideDeckProps {
  activeTab: DeckTab;
  onTabChange: (tab: DeckTab) => void;
  onClose: () => void;
  preset: QualityPreset;
  controls: CameraControl[];
  controlsSupported: boolean;
  cameraState?: CameraState | null;
  cameraOff?: boolean;
  snapshots: SnapshotRecord[];
  onSelectPreset: (preset: QualityPreset) => void;
  onChangeControl: (id: string, value: number) => Promise<boolean> | boolean | void;
  onResetDefaults: () => void;
  onResetCamera: () => void;
  onSelectSnapshot: (snapshot: SnapshotRecord) => void;
  onDeleteSnapshot: (id: string) => void;
}

const SLIDER_DEBOUNCE_MS = 120;

const PRESET_OPTIONS: ReadonlyArray<{
  key: QualityPreset;
  shortLabel: string;
}> = [
  { key: 'low', shortLabel: '480p' },
  { key: 'balanced', shortLabel: '720p' },
  { key: 'crisp', shortLabel: '1080p' },
];

const GROUP_ORDER: ReadonlyArray<{
  key: ControlGroup;
  heading: string;
}> = [
  { key: 'framing', heading: 'Framing' },
  { key: 'focus', heading: 'Focus' },
  { key: 'image', heading: 'Exposure & Image' },
  { key: 'other', heading: 'Other' },
];

/**
 * Docked 280px desktop / bottom-half mobile reflow panel hosting quality presets,
 * grouped camera controls with 120ms slider debouncing, and the snapshot gallery.
 */
export function SideDeck(props: SideDeckProps): ReactElement {
  const {
    activeTab,
    onTabChange,
    onClose,
    preset,
    controls,
    controlsSupported,
    cameraState = 'live',
    cameraOff = false,
    snapshots,
    onSelectPreset,
    onChangeControl,
    onResetDefaults,
    onResetCamera,
    onSelectSnapshot,
    onDeleteSnapshot,
  } = props;

  const baseId = useId();
  const [localValues, setLocalValues] = useState<Record<string, number>>({});
  const debounceTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(
    new Map(),
  );
  const requestSeqRef = useRef<Map<string, number>>(new Map());
  const mountedRef = useRef(true);

  // Drop cached local overrides once server updates arrive for controls not mid-drag.
  useEffect(() => {
    setLocalValues((prev) => {
      const next: Record<string, number> = {};
      for (const id of Object.keys(prev)) {
        if (debounceTimersRef.current.has(id)) {
          next[id] = prev[id];
        }
      }
      return next;
    });
  }, [controls]);

  // Clear pending debounce timers on unmount.
  useEffect(() => {
    mountedRef.current = true;
    const timers = debounceTimersRef.current;
    return () => {
      mountedRef.current = false;
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const clearPendingTimers = () => {
    for (const timer of debounceTimersRef.current.values()) {
      clearTimeout(timer);
    }
    debounceTimersRef.current.clear();
  };

  const commitControlChange = async (
    id: string,
    value: number,
  ): Promise<void> => {
    const seq = (requestSeqRef.current.get(id) ?? 0) + 1;
    requestSeqRef.current.set(id, seq);

    let ok = true;
    try {
      const result = await onChangeControl(id, value);
      if (result === false) {
        ok = false;
      }
    } catch {
      ok = false;
    }

    if (!mountedRef.current) {
      return;
    }

    if (
      !ok &&
      requestSeqRef.current.get(id) === seq &&
      !debounceTimersRef.current.has(id)
    ) {
      setLocalValues((prev) => {
        if (!Object.hasOwn(prev, id)) {
          return prev;
        }
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }
  };

  const handleSliderChange = (id: string, value: number) => {
    requestSeqRef.current.set(id, (requestSeqRef.current.get(id) ?? 0) + 1);
    setLocalValues((prev) => ({ ...prev, [id]: value }));
    const existing = debounceTimersRef.current.get(id);
    if (existing !== undefined) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      debounceTimersRef.current.delete(id);
      void commitControlChange(id, value);
    }, SLIDER_DEBOUNCE_MS);
    debounceTimersRef.current.set(id, timer);
  };

  const handleImmediateControl = (id: string, value: number) => {
    const existing = debounceTimersRef.current.get(id);
    if (existing !== undefined) {
      clearTimeout(existing);
      debounceTimersRef.current.delete(id);
    }
    setLocalValues((prev) => ({ ...prev, [id]: value }));
    void commitControlChange(id, value);
  };

  const handleResetDefaults = () => {
    clearPendingTimers();
    requestSeqRef.current.clear();
    setLocalValues({});
    onResetDefaults();
  };

  const controlsWritable = cameraState === 'live' && !cameraOff;

  return (
    <aside
      aria-label="Camera side deck"
      className="flex min-h-0 flex-1 w-full flex-col border-t border-slate-800 bg-[#0f141e] md:h-full md:w-[280px] md:flex-none md:border-t-0 md:border-l"
    >
      <div className="flex shrink-0 items-center gap-1.5 border-b border-slate-800 px-3 py-2.5">
        <div role="tablist" aria-label="Deck tabs" className="flex flex-1 gap-1">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'controls'}
            onClick={() => onTabChange('controls')}
            className={`flex-1 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
              activeTab === 'controls'
                ? 'bg-slate-800 text-slate-50'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Controls
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'snaps'}
            onClick={() => onTabChange('snaps')}
            className={`flex-1 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
              activeTab === 'snaps'
                ? 'bg-slate-800 text-slate-50'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            {`Snaps (${snapshots.length})`}
          </button>
        </div>

        <button
          type="button"
          onClick={onClose}
          aria-label="Close panel"
          className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-slate-400 transition hover:bg-slate-800 hover:text-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {activeTab === 'controls' ? (
        <>
          <div className="hud-scroll flex-1 space-y-4 overflow-y-auto p-3.5 text-xs text-slate-200">
            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <span className="font-medium text-slate-300">
                  Quality Preset
                </span>
                <span className="font-mono text-[11px] text-sky-300">
                  {PRESET_CONFIGS[preset].label}
                </span>
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                {PRESET_OPTIONS.map((option) => {
                  const active = preset === option.key;
                  return (
                    <button
                      key={option.key}
                      type="button"
                      aria-pressed={active}
                      title={PRESET_CONFIGS[option.key].label}
                      onClick={() => onSelectPreset(option.key)}
                      className={`rounded-md border px-2 py-1.5 font-mono text-[11px] font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
                        active
                          ? 'border-sky-400 bg-sky-400/15 font-semibold text-sky-100'
                          : 'border-slate-700/80 bg-slate-900/70 text-slate-400 hover:border-slate-600 hover:text-slate-200'
                      }`}
                    >
                      {option.shortLabel}
                    </button>
                  );
                })}
              </div>
            </div>

            {!controlsSupported ? (
              <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3 text-[11.5px] leading-relaxed text-slate-400">
                Camera hardware controls are not supported on this host. Quality
                presets and camera reset remain available.
              </div>
            ) : controls.length === 0 ? (
              <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3 text-[11.5px] leading-relaxed text-slate-400">
                {controlsWritable
                  ? 'No adjustable camera controls reported.'
                  : 'Camera controls become interactive while streaming live.'}
              </div>
            ) : (
              <div className="space-y-4">
                {GROUP_ORDER.map(({ key, heading }) => {
                  const groupControls = controls.filter(
                    (ctrl) => ctrl.group === key,
                  );
                  if (groupControls.length === 0) {
                    return null;
                  }

                  return (
                    <section key={key} aria-label={heading} className="space-y-2.5">
                      <h3 className="border-b border-slate-800/80 pb-1 text-[10px] font-semibold tracking-wider text-slate-400 uppercase">
                        {heading}
                      </h3>
                      <div className="space-y-3">
                        {groupControls.map((ctrl) => {
                          const inputId = `${baseId}-${ctrl.id}`;
                          const currentValue =
                            localValues[ctrl.id] ?? ctrl.value;
                          const isDisabled =
                            ctrl.inactive || !controlsWritable;

                          if (ctrl.type === 'bool') {
                            const checked = currentValue !== 0;
                            return (
                              <div
                                key={ctrl.id}
                                className="flex items-center justify-between gap-3"
                              >
                                <label
                                  htmlFor={inputId}
                                  className={`cursor-pointer text-[11.5px] ${
                                    isDisabled
                                      ? 'text-slate-500'
                                      : 'text-slate-200'
                                  }`}
                                >
                                  {ctrl.label}
                                </label>
                                <label className="relative inline-flex cursor-pointer items-center">
                                  <input
                                    id={inputId}
                                    type="checkbox"
                                    checked={checked}
                                    disabled={isDisabled}
                                    onChange={(e) =>
                                      handleImmediateControl(
                                        ctrl.id,
                                        e.target.checked ? 1 : 0,
                                      )
                                    }
                                    className="peer sr-only"
                                  />
                                  <span className="h-5 w-9 rounded-full bg-slate-700 transition peer-checked:bg-sky-400 peer-focus-visible:ring-2 peer-focus-visible:ring-sky-400 peer-disabled:cursor-not-allowed peer-disabled:opacity-45" />
                                  <span className="pointer-events-none absolute top-0.5 left-0.5 h-4 w-4 rounded-full bg-white transition-transform peer-checked:translate-x-4" />
                                </label>
                              </div>
                            );
                          }

                          if (ctrl.type === 'menu') {
                            return (
                              <div key={ctrl.id} className="space-y-1">
                                <label
                                  htmlFor={inputId}
                                  className={`block text-[11.5px] ${
                                    isDisabled
                                      ? 'text-slate-500'
                                      : 'text-slate-200'
                                  }`}
                                >
                                  {ctrl.label}
                                </label>
                                <select
                                  id={inputId}
                                  value={currentValue}
                                  disabled={isDisabled}
                                  onChange={(e) =>
                                    handleImmediateControl(
                                      ctrl.id,
                                      Number(e.target.value),
                                    )
                                  }
                                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-50"
                                >
                                  {(ctrl.menuItems ?? []).map((item) => (
                                    <option key={item.value} value={item.value}>
                                      {item.label}
                                    </option>
                                  ))}
                                </select>
                              </div>
                            );
                          }

                          return (
                            <div key={ctrl.id} className="space-y-1">
                              <div className="flex items-center justify-between gap-2 text-[11.5px]">
                                <label
                                  htmlFor={inputId}
                                  className={
                                    isDisabled
                                      ? 'text-slate-500'
                                      : 'text-slate-200'
                                  }
                                >
                                  {ctrl.label}
                                </label>
                                <span className="font-mono text-[11px] text-sky-300">
                                  {currentValue}
                                </span>
                              </div>
                              <input
                                id={inputId}
                                type="range"
                                min={ctrl.min ?? 0}
                                max={ctrl.max ?? 100}
                                step={ctrl.step ?? 1}
                                value={currentValue}
                                disabled={isDisabled}
                                onChange={(e) =>
                                  handleSliderChange(
                                    ctrl.id,
                                    Number(e.target.value),
                                  )
                                }
                                className="h-1.5 w-full cursor-pointer accent-sky-400 disabled:cursor-not-allowed disabled:opacity-45"
                              />
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  );
                })}
              </div>
            )}
          </div>

          <div className="flex shrink-0 gap-2 border-t border-slate-800 px-3 py-2.5">
            <button
              type="button"
              onClick={handleResetDefaults}
              disabled={
                !controlsSupported ||
                controls.length === 0 ||
                !controlsWritable
              }
              className="flex-1 rounded-lg border border-slate-700 bg-slate-800/80 px-2.5 py-1.5 text-[11px] font-semibold text-slate-200 transition hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-45"
            >
              Defaults
            </button>
            <button
              type="button"
              onClick={onResetCamera}
              disabled={cameraOff}
              className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg border border-red-500/30 bg-red-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-red-200 transition hover:bg-red-500/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-400 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <RotateCcw className="h-3 w-3" />
              <span>Reset Cam</span>
            </button>
          </div>
        </>
      ) : (
        <div className="hud-scroll flex-1 overflow-y-auto p-3.5 text-xs text-slate-300">
          {snapshots.length === 0 ? (
            <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 text-center text-[11.5px] leading-relaxed text-slate-400">
              No snapshots yet. Click Snap while live to save a frame.
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-2.5">
              {snapshots.map((snap) => (
                <div
                  key={snap.id}
                  className="overflow-hidden rounded-lg border border-slate-800 bg-slate-900/70"
                >
                  <button
                    type="button"
                    onClick={() => onSelectSnapshot(snap)}
                    className="group block aspect-video w-full overflow-hidden bg-slate-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
                  >
                    <img
                      src={cambotApi.snapshotUrl(snap.id)}
                      alt={`Snapshot ${snap.filename}`}
                      loading="lazy"
                      className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-105"
                    />
                  </button>
                  <div className="flex items-center justify-between gap-1 px-2 py-1.5 text-[10px] text-slate-400">
                    <span className="truncate" title={snap.createdAt}>
                      {formatSnapshotTimestamp(snap.createdAt)}
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      <a
                        href={cambotApi.snapshotDownloadUrl(snap.id)}
                        download={snap.filename}
                        aria-label={`Download ${snap.filename}`}
                        title="Download snapshot"
                        className="rounded p-1 text-sky-300 transition hover:bg-slate-800 hover:text-sky-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
                      >
                        <Download className="h-3 w-3" />
                      </a>
                      <button
                        type="button"
                        onClick={() => onDeleteSnapshot(snap.id)}
                        aria-label={`Delete ${snap.filename}`}
                        title="Delete snapshot"
                        className="rounded p-1 text-slate-400 transition hover:bg-rose-500/15 hover:text-rose-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </aside>
  );
}
