import fs from 'node:fs/promises';
import path from 'node:path';
import type { QualityPreset } from '@cambot/shared';
import { atomicWriteFile } from './atomicWrite.js';

export interface PersistedState {
  cameraOff: boolean;
  preset: QualityPreset;
  controlsByCamera: Record<string, Record<string, number>>;
}

const VALID_PRESETS = new Set<QualityPreset>(['low', 'balanced', 'crisp']);
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function createDefaultState(): PersistedState {
  return {
    cameraOff: false,
    preset: 'balanced',
    controlsByCamera: {},
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneState(state: PersistedState): PersistedState {
  const controlsByCamera: Record<string, Record<string, number>> = {};
  for (const [camKey, ctrls] of Object.entries(state.controlsByCamera)) {
    if (UNSAFE_KEYS.has(camKey)) {
      continue;
    }
    controlsByCamera[camKey] = { ...ctrls };
  }
  return {
    cameraOff: state.cameraOff,
    preset: state.preset,
    controlsByCamera,
  };
}

function sanitizeLoadedState(raw: unknown): PersistedState {
  if (!isPlainObject(raw)) {
    return createDefaultState();
  }

  const cameraOff = typeof raw.cameraOff === 'boolean' ? raw.cameraOff : false;
  const preset =
    typeof raw.preset === 'string' && VALID_PRESETS.has(raw.preset as QualityPreset)
      ? (raw.preset as QualityPreset)
      : 'balanced';

  const controlsByCamera: Record<string, Record<string, number>> = {};
  if (isPlainObject(raw.controlsByCamera)) {
    for (const [camKey, rawCtrls] of Object.entries(raw.controlsByCamera)) {
      if (UNSAFE_KEYS.has(camKey) || !isPlainObject(rawCtrls)) {
        continue;
      }
      const camCtrls: Record<string, number> = {};
      for (const [ctrlId, val] of Object.entries(rawCtrls)) {
        if (UNSAFE_KEYS.has(ctrlId)) {
          continue;
        }
        if (typeof val === 'number' && Number.isFinite(val)) {
          camCtrls[ctrlId] = val;
        }
      }
      if (Object.keys(camCtrls).length > 0) {
        controlsByCamera[camKey] = camCtrls;
      }
    }
  }

  return {
    cameraOff,
    preset,
    controlsByCamera,
  };
}

/**
 * Manages persisted user settings (`state.json`) with defensive validation,
 * serialized mutations, and atomic temp-file writes.
 */
export class StateStore {
  private readonly statePath: string;
  private state: PersistedState = createDefaultState();
  private queue: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.statePath = path.resolve(dataDir, 'state.json');
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async persist(nextState: PersistedState): Promise<void> {
    await atomicWriteFile(this.statePath, JSON.stringify(nextState, null, 2));
    this.state = nextState;
  }

  async load(): Promise<PersistedState> {
    return this.enqueue(async () => {
      try {
        const raw = await fs.readFile(this.statePath, 'utf8');
        const parsed: unknown = JSON.parse(raw);
        this.state = sanitizeLoadedState(parsed);
      } catch {
        this.state = createDefaultState();
      }
      return cloneState(this.state);
    });
  }

  get(): PersistedState {
    return cloneState(this.state);
  }

  async setCameraOff(off: boolean): Promise<PersistedState> {
    return this.enqueue(async () => {
      const nextState = cloneState(this.state);
      nextState.cameraOff = Boolean(off);
      await this.persist(nextState);
      return cloneState(this.state);
    });
  }

  async setPreset(preset: QualityPreset): Promise<PersistedState> {
    return this.enqueue(async () => {
      const nextState = cloneState(this.state);
      nextState.preset = VALID_PRESETS.has(preset) ? preset : 'balanced';
      await this.persist(nextState);
      return cloneState(this.state);
    });
  }

  async setCameraControl(
    cameraKey: string,
    ctrlId: string,
    value: number,
  ): Promise<PersistedState> {
    return this.enqueue(async () => {
      if (
        !UNSAFE_KEYS.has(cameraKey) &&
        !UNSAFE_KEYS.has(ctrlId) &&
        typeof value === 'number' &&
        Number.isFinite(value)
      ) {
        const nextState = cloneState(this.state);
        const existing = nextState.controlsByCamera[cameraKey] ?? {};
        nextState.controlsByCamera[cameraKey] = {
          ...existing,
          [ctrlId]: value,
        };
        await this.persist(nextState);
      }
      return cloneState(this.state);
    });
  }

  async clearCameraControls(cameraKey: string): Promise<PersistedState> {
    return this.enqueue(async () => {
      if (!UNSAFE_KEYS.has(cameraKey) && cameraKey in this.state.controlsByCamera) {
        const nextState = cloneState(this.state);
        delete nextState.controlsByCamera[cameraKey];
        await this.persist(nextState);
      }
      return cloneState(this.state);
    });
  }
}
