import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StateStore } from '../state/stateStore.js';

describe('StateStore', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cambot-state-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('returns default state when state.json does not exist', async () => {
    const store = new StateStore(tempDir);
    const loaded = await store.load();

    expect(loaded).toEqual({
      cameraOff: false,
      preset: 'balanced',
      controlsByCamera: {},
    });
    expect(store.get()).toEqual(loaded);
  });

  it('persists cameraOff, preset, and per-camera controls across reloads', async () => {
    const store = new StateStore(tempDir);
    await store.load();

    await store.setCameraOff(true);
    await store.setPreset('low');
    await store.setCameraControl('cam-a', 'zoom_absolute', 150);
    await store.setCameraControl('cam-b', 'brightness', 120);

    const raw = await fs.readFile(path.join(tempDir, 'state.json'), 'utf8');
    expect(JSON.parse(raw)).toEqual({
      cameraOff: true,
      preset: 'low',
      controlsByCamera: {
        'cam-a': { zoom_absolute: 150 },
        'cam-b': { brightness: 120 },
      },
    });

    const reloadedStore = new StateStore(tempDir);
    const reloaded = await reloadedStore.load();
    expect(reloaded).toEqual({
      cameraOff: true,
      preset: 'low',
      controlsByCamera: {
        'cam-a': { zoom_absolute: 150 },
        'cam-b': { brightness: 120 },
      },
    });
  });

  it('clearCameraControls removes only the specified camera without touching others', async () => {
    const store = new StateStore(tempDir);
    await store.load();

    await store.setCameraControl('cam-a', 'zoom_absolute', 150);
    await store.setCameraControl('cam-b', 'brightness', 120);

    const afterClear = await store.clearCameraControls('cam-a');
    expect(afterClear.controlsByCamera).toEqual({
      'cam-b': { brightness: 120 },
    });

    const reloadedStore = new StateStore(tempDir);
    const reloaded = await reloadedStore.load();
    expect(reloaded.controlsByCamera).toEqual({
      'cam-b': { brightness: 120 },
    });
  });

  it('recovers cleanly from corrupt JSON and invalid field types without throwing', async () => {
    await fs.writeFile(path.join(tempDir, 'state.json'), '{broken', 'utf8');

    const corruptStore = new StateStore(tempDir);
    const fromCorrupt = await corruptStore.load();
    expect(fromCorrupt).toEqual({
      cameraOff: false,
      preset: 'balanced',
      controlsByCamera: {},
    });

    await fs.writeFile(
      path.join(tempDir, 'state.json'),
      JSON.stringify({
        cameraOff: 'yes',
        preset: 'invalid',
        controlsByCamera: {
          'cam-a': { zoom_absolute: 100, bad_ctrl: 'nan', inf_ctrl: null },
          'cam-bad': 'not-an-object',
        },
      }),
      'utf8',
    );

    const invalidTypesStore = new StateStore(tempDir);
    const fromInvalid = await invalidTypesStore.load();
    expect(fromInvalid).toEqual({
      cameraOff: false,
      preset: 'balanced',
      controlsByCamera: {
        'cam-a': { zoom_absolute: 100 },
      },
    });
  });

  it('serializes concurrent setCameraControl calls without losing updates or leaving .tmp files', async () => {
    const store = new StateStore(tempDir);
    await store.load();

    const updates = Array.from({ length: 20 }, (_, i) =>
      store.setCameraControl('cam-a', `ctrl_${i}`, i * 10),
    );
    await Promise.all(updates);

    const reloadedStore = new StateStore(tempDir);
    const reloaded = await reloadedStore.load();

    for (let i = 0; i < 20; i++) {
      expect(reloaded.controlsByCamera['cam-a'][`ctrl_${i}`]).toBe(i * 10);
    }

    const entries = await fs.readdir(tempDir);
    expect(entries.filter((name) => name.includes('.tmp'))).toEqual([]);
  });

  it('returns safe copies from get() so external mutations do not affect internal state', async () => {
    const store = new StateStore(tempDir);
    await store.load();
    await store.setCameraControl('cam-a', 'brightness', 50);

    const snapshot = store.get();
    snapshot.cameraOff = true;
    snapshot.controlsByCamera['cam-a'].brightness = 999;

    expect(store.get()).toEqual({
      cameraOff: false,
      preset: 'balanced',
      controlsByCamera: {
        'cam-a': { brightness: 50 },
      },
    });
  });
});
