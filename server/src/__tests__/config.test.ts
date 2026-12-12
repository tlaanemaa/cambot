import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';

describe('loadConfig', () => {
  it('applies spec defaults when env is empty', () => {
    const cfg = loadConfig({});
    expect(cfg.port).toBe(8080);
    expect(cfg.webrtcPort).toBe(8555);
    expect(cfg.go2rtcPort).toBe(1984);
    expect(cfg.sleepGraceSeconds).toBe(20);
    expect(cfg.viewerIdleTimeoutMinutes).toBe(30);
    expect(cfg.maxSnapshots).toBe(100);
    expect(cfg.maxSnapshotMb).toBe(500);
    expect(cfg.allowUsbPowerCycle).toBe(false);
    expect(cfg.cameraMode).toBe('auto');
    expect(cfg.accessPin).toBeUndefined();
  });

  it('parses overrides and clamps invalid numbers safely', () => {
    const cfg = loadConfig({
      PORT: '9090',
      WEBRTC_PORT: '9555',
      SLEEP_GRACE_SECONDS: '45',
      VIEWER_IDLE_TIMEOUT_MINUTES: '0',
      ALLOW_USB_POWER_CYCLE: 'true',
      CAMERA_MODE: 'mock',
      ACCESS_PIN: '1234',
    });
    expect(cfg.port).toBe(9090);
    expect(cfg.webrtcPort).toBe(9555);
    expect(cfg.sleepGraceSeconds).toBe(45);
    expect(cfg.viewerIdleTimeoutMinutes).toBe(0);
    expect(cfg.allowUsbPowerCycle).toBe(true);
    expect(cfg.cameraMode).toBe('mock');
    expect(cfg.accessPin).toBe('1234');
  });

  it('falls back safely on non-numeric or out-of-bounds env vars without producing NaN', () => {
    const cfg = loadConfig({
      PORT: 'abc',
      WEBRTC_PORT: '0',
      GO2RTC_PORT: '70000',
      SLEEP_GRACE_SECONDS: '-5',
      VIEWER_IDLE_TIMEOUT_MINUTES: '-10',
      MAX_SNAPSHOTS: 'nope',
      MAX_SNAPSHOT_MB: '-25',
      CAMERA_MODE: 'invalid-mode',
      ACCESS_PIN: '   ',
    });

    expect(cfg.port).toBe(8080);
    expect(cfg.webrtcPort).toBe(8555);
    expect(cfg.go2rtcPort).toBe(1984);
    expect(cfg.sleepGraceSeconds).toBe(0);
    expect(cfg.viewerIdleTimeoutMinutes).toBe(0);
    expect(cfg.maxSnapshots).toBe(100);
    expect(cfg.maxSnapshotMb).toBe(1);
    expect(cfg.cameraMode).toBe('auto');
    expect(cfg.accessPin).toBeUndefined();

    expect(Number.isNaN(cfg.port)).toBe(false);
    expect(Number.isNaN(cfg.sleepGraceSeconds)).toBe(false);
    expect(Number.isNaN(cfg.maxSnapshots)).toBe(false);
    expect(Number.isNaN(cfg.maxSnapshotMb)).toBe(false);
  });
});
