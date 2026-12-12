import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface DiscoveredVideoDevice {
  devicePath: string;
  name: string;
  cameraKey: string;
}

export interface DiscoveredAudioDevice {
  alsaDevice: string;
  name: string;
}

const V4L2_HEADER_WITH_BUS = /^(.+?)\s*\(([^()]+)\):\s*$/;
const V4L2_HEADER_SIMPLE = /^(.+):\s*$/;
const V4L2_VIDEO_NODE = /^\s+(\/dev\/video\d+)\s*$/;
const PLATFORM_NAME_PATTERN = /^(?:bcm2835|rpivid)/i;
const ALSA_CARD_PATTERN = /^card\s+(\d+):\s*([^,\[]+?)(?:\s*\[([^\]]+)\])?,\s*device\s+(\d+):/i;
const DSHOW_MODERN_PATTERN = /^(?:\[dshow[^\]]*\]\s*)?"([^"]+)"\s+\(([^)]+)\)\s*$/i;
const DSHOW_LEGACY_PATTERN = /^(?:\[dshow[^\]]*\]\s*)?"([^"]+)"\s*$/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function normalizeMatch(match?: string): string | undefined {
  const trimmed = match?.trim().toLowerCase();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function normalizeCameraKey(raw: string): string {
  const normalized = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (normalized.length === 0 || UNSAFE_KEYS.has(normalized)) {
    return 'usb-camera';
  }
  return normalized;
}

function extractExecOutput(err: unknown): string {
  if (err && typeof err === 'object') {
    const rec = err as { stdout?: unknown; stderr?: unknown };
    const stdout = typeof rec.stdout === 'string' ? rec.stdout : '';
    const stderr = typeof rec.stderr === 'string' ? rec.stderr : '';
    return `${stdout}\n${stderr}`.trim();
  }
  return '';
}

/**
 * Parses `v4l2-ctl --list-devices` output, skipping Raspberry Pi internal platform
 * codecs/ISP nodes and returning the first matching USB capture device node.
 */
export function parseV4l2DeviceList(
  raw: string,
  match?: string,
): { devicePath: string; name: string } | null {
  const needle = normalizeMatch(match);
  let currentName: string | null = null;
  let currentIsPlatform = false;
  let currentDevices: string[] = [];

  const blocks: Array<{ name: string; devicePath: string }> = [];

  const flushBlock = (): void => {
    if (currentName && !currentIsPlatform && currentDevices.length > 0) {
      blocks.push({ name: currentName, devicePath: currentDevices[0] });
    }
    currentName = null;
    currentIsPlatform = false;
    currentDevices = [];
  };

  for (const line of raw.split(/\r?\n/)) {
    if (line.trim().length === 0) {
      flushBlock();
      continue;
    }

    if (!/^\s/.test(line)) {
      flushBlock();
      const withBus = V4L2_HEADER_WITH_BUS.exec(line);
      if (withBus) {
        const name = withBus[1].trim();
        const busInfo = withBus[2].trim().toLowerCase();
        currentName = name;
        currentIsPlatform =
          busInfo.startsWith('platform:') || PLATFORM_NAME_PATTERN.test(name);
      } else {
        const simple = V4L2_HEADER_SIMPLE.exec(line);
        if (simple) {
          const name = simple[1].trim();
          currentName = name;
          currentIsPlatform = PLATFORM_NAME_PATTERN.test(name);
        }
      }
      continue;
    }

    const nodeMatch = V4L2_VIDEO_NODE.exec(line);
    if (nodeMatch && currentName) {
      currentDevices.push(nodeMatch[1]);
    }
  }
  flushBlock();

  for (const block of blocks) {
    if (
      !needle ||
      block.name.toLowerCase().includes(needle) ||
      block.devicePath.toLowerCase().includes(needle)
    ) {
      return block;
    }
  }

  return null;
}

/**
 * Parses `arecord -l` output and selects the first matching ALSA capture device.
 */
export function parseAlsaCaptureList(
  raw: string,
  match?: string,
): DiscoveredAudioDevice | null {
  const needle = normalizeMatch(match);

  for (const line of raw.split(/\r?\n/)) {
    const cardMatch = ALSA_CARD_PATTERN.exec(line.trim());
    if (!cardMatch) {
      continue;
    }

    const card = cardMatch[1];
    const shortName = cardMatch[2].trim();
    const longName = (cardMatch[3] ?? cardMatch[2]).trim();
    const device = cardMatch[4];
    const alsaDevice = `plughw:${card},${device}`;

    if (
      !needle ||
      longName.toLowerCase().includes(needle) ||
      shortName.toLowerCase().includes(needle)
    ) {
      return { alsaDevice, name: longName };
    }
  }

  return null;
}

/**
 * Parses FFmpeg `-list_devices true -f dshow -i dummy` output (supporting both modern
 * single-line `(video)`/`(audio)` tags and legacy sectioned headings).
 */
export function parseDshowDeviceList(
  raw: string,
  videoMatch?: string,
  audioMatch?: string,
): { videoName: string | null; audioName: string | null } {
  const videoDevices: string[] = [];
  const audioDevices: string[] = [];
  let legacySection: 'video' | 'audio' | null = null;

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }

    if (/DirectShow video devices/i.test(line)) {
      legacySection = 'video';
      continue;
    }
    if (/DirectShow audio devices/i.test(line)) {
      legacySection = 'audio';
      continue;
    }
    if (/(?:\]|^)\s*Alternative name\s+"/i.test(line)) {
      continue;
    }

    const modern = DSHOW_MODERN_PATTERN.exec(line);
    if (modern) {
      const name = modern[1];
      const kinds = modern[2].toLowerCase();
      if (kinds.includes('video')) {
        videoDevices.push(name);
      }
      if (kinds.includes('audio')) {
        audioDevices.push(name);
      }
      continue;
    }

    if (legacySection !== null) {
      const legacy = DSHOW_LEGACY_PATTERN.exec(line);
      if (legacy) {
        if (legacySection === 'video') {
          videoDevices.push(legacy[1]);
        } else {
          audioDevices.push(legacy[1]);
        }
      }
    }
  }

  const pick = (devices: string[], match?: string): string | null => {
    if (devices.length === 0) {
      return null;
    }
    const needle = normalizeMatch(match);
    if (!needle) {
      return devices[0];
    }
    return devices.find((name) => name.toLowerCase().includes(needle)) ?? null;
  };

  return {
    videoName: pick(videoDevices, videoMatch),
    audioName: pick(audioDevices, audioMatch),
  };
}

async function resolveLinuxCameraKey(devicePath: string, fallbackName: string): Promise<string> {
  const byIdDir = '/dev/v4l/by-id';
  try {
    const targetRealPath = await fs.realpath(devicePath);
    const entries = await fs.readdir(byIdDir);
    for (const entry of entries) {
      try {
        const entryRealPath = await fs.realpath(path.join(byIdDir, entry));
        if (entryRealPath === targetRealPath) {
          const stripped = entry.replace(/-video-index\d+$/i, '');
          return normalizeCameraKey(stripped);
        }
      } catch {
        // Ignore broken symlinks in /dev/v4l/by-id
      }
    }
  } catch {
    // /dev/v4l/by-id unavailable; fall back to normalized device name
  }

  return normalizeCameraKey(fallbackName);
}

export async function discoverLinuxVideoDevice(
  match?: string,
): Promise<DiscoveredVideoDevice | null> {
  let stdout = '';
  try {
    const res = await execFileAsync('v4l2-ctl', ['--list-devices']);
    stdout = res.stdout;
  } catch (err) {
    stdout = extractExecOutput(err);
    if (!stdout) {
      return null;
    }
  }

  const discovered = parseV4l2DeviceList(stdout, match);
  if (!discovered) {
    return null;
  }

  const cameraKey = await resolveLinuxCameraKey(discovered.devicePath, discovered.name);
  return {
    devicePath: discovered.devicePath,
    name: discovered.name,
    cameraKey,
  };
}

export async function discoverLinuxAudioDevice(
  match?: string,
): Promise<DiscoveredAudioDevice | null> {
  let stdout = '';
  try {
    const res = await execFileAsync('arecord', ['-l']);
    stdout = res.stdout;
  } catch (err) {
    stdout = extractExecOutput(err);
    if (!stdout) {
      return null;
    }
  }

  return parseAlsaCaptureList(stdout, match);
}

export async function discoverWindowsDshowDevices(
  ffmpegPath: string,
  videoMatch?: string,
  audioMatch?: string,
): Promise<{ videoName: string | null; audioName: string | null }> {
  let output = '';
  try {
    const res = await execFileAsync(ffmpegPath, [
      '-hide_banner',
      '-list_devices',
      'true',
      '-f',
      'dshow',
      '-i',
      'dummy',
    ]);
    output = `${res.stdout}\n${res.stderr}`;
  } catch (err) {
    output = extractExecOutput(err);
  }

  if (!output) {
    return { videoName: null, audioName: null };
  }

  return parseDshowDeviceList(output, videoMatch, audioMatch);
}
