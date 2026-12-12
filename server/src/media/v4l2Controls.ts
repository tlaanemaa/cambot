import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  type CameraControl,
  type CameraControlMenuItem,
  type ControlGroup,
  PRESET_CONFIGS,
  type QualityPreset,
} from '@cambot/shared';

const execFileAsync = promisify(execFile);

export interface V4l2MjpegMode {
  width: number;
  height: number;
  fps: number[];
}

const FRAMING_CONTROLS = new Set(['zoom_absolute', 'pan_absolute', 'tilt_absolute']);
const FOCUS_CONTROLS = new Set(['focus_automatic_continuous', 'focus_absolute']);
const IMAGE_CONTROLS = new Set([
  'auto_exposure',
  'exposure_time_absolute',
  'brightness',
  'contrast',
  'saturation',
  'sharpness',
  'gain',
  'white_balance_automatic',
  'white_balance_temperature',
  'backlight_compensation',
  'power_line_frequency',
]);

const REPLAY_PRIORITY_CONTROLS = new Set([
  'auto_exposure',
  'focus_automatic_continuous',
  'white_balance_automatic',
]);

const CONTROL_ID_PATTERN = /^[a-z0-9_]+$/;
const CONTROL_LINE_PATTERN = /^\s*([a-z0-9_]+)\s+0x[0-9a-f]+\s+\(([^)]+)\)\s*:\s*(.+)$/i;
const MENU_ITEM_PATTERN = /^\s+(-?\d+):\s*(.+)$/;
const FORMAT_HEADER_PATTERN = /^\s*\[\d+\]:\s*'([^']+)'/;
const SIZE_DISCRETE_PATTERN = /^\s*Size:\s*Discrete\s+(\d+)x(\d+)/i;
const INTERVAL_DISCRETE_PATTERN = /^\s*Interval:\s*Discrete\s+[\d.]+s\s*\(([\d.]+)\s*fps\)/i;

function getControlGroup(id: string): ControlGroup {
  if (FRAMING_CONTROLS.has(id)) {
    return 'framing';
  }
  if (FOCUS_CONTROLS.has(id)) {
    return 'focus';
  }
  if (IMAGE_CONTROLS.has(id)) {
    return 'image';
  }
  return 'other';
}

function formatControlLabel(id: string): string {
  return id
    .split('_')
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function extractIntAttr(attrs: string, name: string): number | undefined {
  const match = new RegExp(`(?:^|\\s)${name}=(-?\\d+)(?=\\s|$)`).exec(attrs);
  if (!match) {
    return undefined;
  }
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function extractFlags(attrs: string): string[] {
  const match = /(?:^|\s)flags=([^\r\n]+)$/.exec(attrs);
  if (!match) {
    return [];
  }
  return match[1]
    .split(/[\s,]+/)
    .map((flag) => flag.trim().toLowerCase())
    .filter((flag) => flag.length > 0);
}

/**
 * Parses `v4l2-ctl --list-ctrls-menus` stdout into normalized, grouped controls.
 * Read-only and unsupported control types are omitted.
 */
export function parseV4l2Controls(raw: string): CameraControl[] {
  const controls: CameraControl[] = [];
  let currentMenuControl: CameraControl | null = null;

  for (const line of raw.split(/\r?\n/)) {
    const menuMatch = MENU_ITEM_PATTERN.exec(line);
    if (menuMatch && currentMenuControl) {
      const value = Number(menuMatch[1]);
      const label = menuMatch[2].trim();
      if (Number.isSafeInteger(value) && label.length > 0) {
        const items: CameraControlMenuItem[] = currentMenuControl.menuItems ?? [];
        items.push({ value, label });
        currentMenuControl.menuItems = items;
      }
      continue;
    }

    const ctrlMatch = CONTROL_LINE_PATTERN.exec(line);
    if (!ctrlMatch) {
      if (line.trim().length > 0) {
        currentMenuControl = null;
      }
      continue;
    }

    currentMenuControl = null;
    const id = ctrlMatch[1].toLowerCase();
    const rawType = ctrlMatch[2].trim().toLowerCase();
    const attrs = ctrlMatch[3];

    if (rawType !== 'int' && rawType !== 'bool' && rawType !== 'menu') {
      continue;
    }

    const flags = extractFlags(attrs);
    if (flags.includes('read-only')) {
      continue;
    }

    const value = extractIntAttr(attrs, 'value');
    const defaultValue = extractIntAttr(attrs, 'default');
    if (value === undefined || defaultValue === undefined) {
      continue;
    }

    const min = extractIntAttr(attrs, 'min');
    const max = extractIntAttr(attrs, 'max');
    const step = extractIntAttr(attrs, 'step');

    const control: CameraControl = {
      id,
      label: formatControlLabel(id),
      group: getControlGroup(id),
      type: rawType,
      ...(min !== undefined ? { min } : {}),
      ...(max !== undefined ? { max } : {}),
      ...(step !== undefined ? { step } : {}),
      defaultValue,
      value,
      inactive: flags.includes('inactive'),
      ...(rawType === 'menu' ? { menuItems: [] } : {}),
    };

    controls.push(control);
    if (rawType === 'menu') {
      currentMenuControl = control;
    }
  }

  return controls;
}

function clampControlValue(control: CameraControl, rawValue: number): number {
  if (control.type === 'bool') {
    return Math.round(Math.min(1, Math.max(0, rawValue)));
  }

  if (control.type === 'menu' && control.menuItems && control.menuItems.length > 0) {
    const exact = control.menuItems.find((item) => item.value === rawValue);
    if (exact) {
      return exact.value;
    }
    let nearest = control.menuItems[0].value;
    let bestDiff = Math.abs(nearest - rawValue);
    for (const item of control.menuItems) {
      const diff = Math.abs(item.value - rawValue);
      if (diff < bestDiff) {
        bestDiff = diff;
        nearest = item.value;
      }
    }
    return nearest;
  }

  const min = control.min ?? -Infinity;
  const max = control.max ?? Infinity;
  return Math.round(Math.min(max, Math.max(min, rawValue)));
}

/**
 * Orders saved controls for safe replay: automatic mode toggles first (so manual
 * controls become writable before their values are applied), dropping unknown IDs
 * and clamping values to valid control bounds.
 */
export function orderControlsForReplay(
  controls: CameraControl[],
  saved: Record<string, number>,
): Array<{ id: string; value: number }> {
  const byId = new Map(controls.map((control) => [control.id, control]));
  const priorityItems: Array<{ id: string; value: number }> = [];
  const regularItems: Array<{ id: string; value: number }> = [];

  for (const [id, rawValue] of Object.entries(saved)) {
    const control = byId.get(id);
    if (!control || typeof rawValue !== 'number' || !Number.isFinite(rawValue)) {
      continue;
    }

    const item = { id, value: clampControlValue(control, rawValue) };
    if (REPLAY_PRIORITY_CONTROLS.has(id)) {
      priorityItems.push(item);
    } else {
      regularItems.push(item);
    }
  }

  return [...priorityItems, ...regularItems];
}

/**
 * Parses `v4l2-ctl --list-formats-ext` output and extracts discrete MJPG resolutions and fps.
 */
export function parseV4l2MjpegModes(raw: string): V4l2MjpegMode[] {
  const modes: V4l2MjpegMode[] = [];
  const bySizeKey = new Map<string, V4l2MjpegMode>();
  let inMjpeg = false;
  let currentMode: V4l2MjpegMode | null = null;

  for (const line of raw.split(/\r?\n/)) {
    const formatMatch = FORMAT_HEADER_PATTERN.exec(line);
    if (formatMatch) {
      inMjpeg = formatMatch[1].toUpperCase() === 'MJPG';
      currentMode = null;
      continue;
    }

    if (!inMjpeg) {
      continue;
    }

    const sizeMatch = SIZE_DISCRETE_PATTERN.exec(line);
    if (sizeMatch) {
      const width = Number(sizeMatch[1]);
      const height = Number(sizeMatch[2]);
      if (width > 0 && height > 0) {
        const key = `${width}x${height}`;
        let mode = bySizeKey.get(key);
        if (!mode) {
          mode = { width, height, fps: [] };
          bySizeKey.set(key, mode);
          modes.push(mode);
        }
        currentMode = mode;
      } else {
        currentMode = null;
      }
      continue;
    }

    const intervalMatch = INTERVAL_DISCRETE_PATTERN.exec(line);
    if (intervalMatch && currentMode) {
      const parsedFps = Math.round(Number(intervalMatch[1]) * 100) / 100;
      if (Number.isFinite(parsedFps) && parsedFps > 0 && !currentMode.fps.includes(parsedFps)) {
        currentMode.fps.push(parsedFps);
        currentMode.fps.sort((a, b) => b - a);
      }
    }
  }

  return modes;
}

function pickBestFps(availableFps: number[], targetFps: number): number {
  if (availableFps.length === 0) {
    return targetFps;
  }

  let best = availableFps[0];
  let bestDiff = Math.abs(best - targetFps);
  for (const fps of availableFps) {
    const diff = Math.abs(fps - targetFps);
    if (diff < bestDiff || (diff === bestDiff && fps > best)) {
      best = fps;
      bestDiff = diff;
    }
  }
  return best;
}

/**
 * Selects the closest MJPG mode for the requested quality preset, strongly preferring
 * matching aspect ratio (16:9) before comparing resolution distance.
 */
export function pickBestMode(
  modes: V4l2MjpegMode[],
  preset: QualityPreset,
): { width: number; height: number; fps: number } {
  const target = PRESET_CONFIGS[preset];
  if (modes.length === 0) {
    return { width: target.width, height: target.height, fps: target.fps };
  }

  const validModes = modes.filter((m) => m.width > 0 && m.height > 0);
  if (validModes.length === 0) {
    return { width: target.width, height: target.height, fps: target.fps };
  }

  const withFps = validModes.filter((m) => m.fps.length > 0);
  const candidates = withFps.length > 0 ? withFps : validModes;
  const targetAspect = target.width / target.height;

  let bestMode = candidates[0];
  let bestScore = Number.POSITIVE_INFINITY;

  for (const mode of candidates) {
    const aspectDiff = Math.abs(mode.width / mode.height - targetAspect);
    const resDiff = Math.abs(mode.width - target.width) + Math.abs(mode.height - target.height);
    const score = aspectDiff * 2000 + resDiff;

    if (score < bestScore) {
      bestScore = score;
      bestMode = mode;
    }
  }

  return {
    width: bestMode.width,
    height: bestMode.height,
    fps: pickBestFps(bestMode.fps, target.fps),
  };
}

export async function readLinuxV4l2Controls(devicePath: string): Promise<CameraControl[]> {
  const { stdout } = await execFileAsync('v4l2-ctl', ['-d', devicePath, '--list-ctrls-menus']);
  return parseV4l2Controls(stdout);
}

export async function readLinuxMjpegModes(devicePath: string): Promise<V4l2MjpegMode[]> {
  const { stdout } = await execFileAsync('v4l2-ctl', ['-d', devicePath, '--list-formats-ext']);
  return parseV4l2MjpegModes(stdout);
}

export async function setLinuxV4l2Control(
  devicePath: string,
  controlId: string,
  value: number,
): Promise<void> {
  if (!devicePath || devicePath.trim().length === 0) {
    throw new Error('devicePath must not be empty');
  }
  if (!CONTROL_ID_PATTERN.test(controlId)) {
    throw new Error(`Invalid V4L2 control ID: ${controlId}`);
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Invalid V4L2 control value: ${String(value)}`);
  }

  await execFileAsync('v4l2-ctl', [
    '-d',
    devicePath,
    '--set-ctrl',
    `${controlId}=${Math.trunc(value)}`,
  ]);
}
