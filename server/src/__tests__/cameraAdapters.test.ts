import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config.js';
import {
  buildLinuxAudioSource,
  buildLinuxVideoSource,
  buildWindowsAudioSource,
  buildWindowsVideoSource,
  createCameraAdapter,
  LinuxV4l2Adapter,
  MockCameraAdapter,
  WindowsDshowAdapter,
} from '../media/cameraAdapters.js';

describe('FFmpeg source builders', () => {
  it('buildLinuxVideoSource uses h264_v4l2m2m for hardware encode and libx264 for software encode', () => {
    const hw = buildLinuxVideoSource({
      ffmpegPath: 'ffmpeg',
      devicePath: '/dev/video2',
      width: 1280,
      height: 720,
      fps: 30,
      bitrateKbps: 2000,
      useHardwareEncode: true,
    });
    expect(hw).toMatch(/^exec:ffmpeg\b/);
    expect(hw).toContain(
      '-f v4l2 -input_format mjpeg -video_size 1280x720 -framerate 30 -i /dev/video2',
    );
    expect(hw).toContain('-c:v h264_v4l2m2m');
    expect(hw).toContain('-b:v 2000k');
    expect(hw).toContain('-f rtsp {output}');

    const sw = buildLinuxVideoSource({
      ffmpegPath: 'ffmpeg',
      devicePath: '/dev/video2',
      width: 1280,
      height: 720,
      fps: 30,
      bitrateKbps: 2000,
      useHardwareEncode: false,
    });
    expect(sw).toContain(
      '-c:v libx264 -preset ultrafast -tune zerolatency -profile:v baseline -x264-params repeat-headers=1',
    );
    expect(sw).not.toContain('h264_v4l2m2m');
    expect(sw).toContain('-f rtsp {output}');
  });

  it('buildLinuxAudioSource produces decoupled ALSA Opus RTSP command', () => {
    const audio = buildLinuxAudioSource({
      ffmpegPath: 'ffmpeg',
      alsaDevice: 'plughw:2,0',
    });

    expect(audio).toMatch(/^exec:ffmpeg\b/);
    expect(audio).toContain(
      '-f alsa -i plughw:2,0 -c:a libopus -ar 48000 -b:a 48k -f rtsp {output}',
    );
  });

  it('buildWindowsVideoSource and buildWindowsAudioSource produce decoupled dshow commands with clean device quoting', () => {
    const video = buildWindowsVideoSource({
      ffmpegPath: 'ffmpeg',
      videoName: 'Logitech Webcam C930e',
      width: 1280,
      height: 720,
      fps: 30,
      bitrateKbps: 2000,
    });
    expect(video).toMatch(/^exec:ffmpeg\b/);
    expect(video).toContain('-f dshow -vcodec mjpeg');
    expect(video).toContain('-i "video=Logitech Webcam C930e"');
    expect(video).toContain('-c:v libx264');
    expect(video).toContain('-x264-params repeat-headers=1');
    expect(video).toContain('-f rtsp {output}');

    const audio = buildWindowsAudioSource({
      ffmpegPath: 'C:\\tools\\ffmpeg.exe',
      audioName: 'Microphone (Logitech Webcam C930e)',
    });
    expect(audio).toMatch(/^exec:C:\/tools\/ffmpeg\.exe\b/);
    expect(audio).toContain('-f dshow');
    expect(audio).toContain('-i "audio=Microphone (Logitech Webcam C930e)"');
    expect(audio).toContain('-c:a libopus');
    expect(audio).toContain('-f rtsp {output}');
  });
});

describe('LinuxV4l2Adapter', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  it('returns null when no video device is discovered', async () => {
    const cfg = loadConfig({ CAMERA_MODE: 'linux' });
    const adapter = new LinuxV4l2Adapter(cfg, {
      discoverVideo: vi.fn().mockResolvedValue(null),
      discoverAudio: vi.fn(),
      readMjpegModes: vi.fn(),
    });

    await expect(adapter.prepareSession('balanced')).resolves.toBeNull();
  });

  it('returns audioSource: null when ALSA device is missing and defaults to libx264 with repeat-headers for stock Debian FFmpeg compatibility', async () => {
    const cfg = loadConfig({ CAMERA_MODE: 'linux' });
    const adapter = new LinuxV4l2Adapter(cfg, {
      discoverVideo: vi.fn().mockResolvedValue({
        devicePath: '/dev/video2',
        name: 'Logitech Webcam C930e',
        cameraKey: 'usb-logitech-c930e',
      }),
      discoverAudio: vi.fn().mockResolvedValue(null),
      readMjpegModes: vi.fn().mockResolvedValue([
        { width: 800, height: 448, fps: [30, 15] },
        { width: 1280, height: 720, fps: [30, 15] },
      ]),
    });

    const defaultSession = await adapter.prepareSession('balanced');
    expect(defaultSession).not.toBeNull();
    expect(defaultSession).toMatchObject({
      cameraKey: 'usb-logitech-c930e',
      cameraName: 'Logitech Webcam C930e',
      audioSource: null,
      resolution: '1280x720',
      fps: 30,
      bitrateKbps: 2000,
      controlsSupported: true,
    });
    expect(defaultSession?.videoSource).toContain('libx264');
    expect(defaultSession?.videoSource).toContain('-x264-params repeat-headers=1');
    expect(defaultSession?.videoSource).not.toContain('h264_v4l2m2m');

    const swSession = await adapter.prepareSession('balanced', {
      preferSoftwareEncode: true,
    });
    expect(swSession?.videoSource).toContain('libx264');
    expect(swSession?.videoSource).toContain('-x264-params repeat-headers=1');
    expect(swSession?.videoSource).not.toContain('h264_v4l2m2m');
  });

  it('gates uhubctl USB hub power cycle strictly behind allowUsbPowerCycle', async () => {
    const execDisabled = vi.fn().mockResolvedValue({ stdout: '', stderr: '' });
    const disabledCfg = loadConfig({
      CAMERA_MODE: 'linux',
      ALLOW_USB_POWER_CYCLE: 'false',
    });
    const disabledAdapter = new LinuxV4l2Adapter(disabledCfg, {
      execFileFn: execDisabled,
    });

    await expect(disabledAdapter.powerCycleUsbHub()).resolves.toBe(false);
    expect(execDisabled).not.toHaveBeenCalled();

    const execEnabled = vi.fn().mockResolvedValue({ stdout: '', stderr: '' });
    const enabledCfg = loadConfig({
      CAMERA_MODE: 'linux',
      ALLOW_USB_POWER_CYCLE: 'true',
    });
    const enabledAdapter = new LinuxV4l2Adapter(enabledCfg, {
      execFileFn: execEnabled,
    });

    await expect(enabledAdapter.powerCycleUsbHub()).resolves.toBe(true);
    expect(execEnabled).toHaveBeenCalledWith('uhubctl', [
      '-l',
      '1-1',
      '-a',
      'cycle',
      '-d',
      '3',
    ]);
  });

  it('locates sysfs busnum/devnum and runs usbreset on resetUsbDevice()', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cambot-sysfs-'));
    tempDirs.push(tmpRoot);

    const usbDeviceDir = path.join(tmpRoot, 'devices', '1-1.2');
    const usbInterfaceDir = path.join(usbDeviceDir, '1-1.2-if0');
    const videoClassDir = path.join(tmpRoot, 'class', 'video4linux', 'video2');
    await fs.mkdir(usbInterfaceDir, { recursive: true });
    await fs.mkdir(videoClassDir, { recursive: true });
    await fs.writeFile(path.join(usbDeviceDir, 'busnum'), '1\n', 'utf8');
    await fs.writeFile(path.join(usbDeviceDir, 'devnum'), '4\n', 'utf8');

    const execFileFn = vi.fn().mockResolvedValue({ stdout: '', stderr: '' });
    const cfg = loadConfig({ CAMERA_MODE: 'linux' });
    const adapter = new LinuxV4l2Adapter(cfg, {
      discoverVideo: vi.fn().mockResolvedValue({
        devicePath: '/dev/video2',
        name: 'Logitech Webcam C930e',
        cameraKey: 'usb-logitech-c930e',
      }),
      discoverAudio: vi.fn().mockResolvedValue(null),
      readMjpegModes: vi.fn().mockResolvedValue([]),
      execFileFn,
      sysfsRoot: path.join(tmpRoot, 'class', 'video4linux'),
      realpathFn: vi.fn().mockResolvedValue(usbInterfaceDir),
    });

    await adapter.prepareSession('balanced');
    await expect(adapter.resetUsbDevice()).resolves.toBe(true);
    expect(execFileFn).toHaveBeenCalledWith('usbreset', ['001/004']);
  });

  it('does not escalate usbreset to ancestor USB hubs when device usbreset fails', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cambot-sysfs-hub-'));
    tempDirs.push(tmpRoot);

    const usbHubDir = path.join(tmpRoot, 'devices', '1-1');
    const usbDeviceDir = path.join(usbHubDir, '1-1.2');
    const usbInterfaceDir = path.join(usbDeviceDir, '1-1.2-if0');
    const videoClassDir = path.join(tmpRoot, 'class', 'video4linux', 'video2');
    await fs.mkdir(usbInterfaceDir, { recursive: true });
    await fs.mkdir(videoClassDir, { recursive: true });
    await fs.writeFile(path.join(usbHubDir, 'busnum'), '1\n', 'utf8');
    await fs.writeFile(path.join(usbHubDir, 'devnum'), '2\n', 'utf8');
    await fs.writeFile(path.join(usbDeviceDir, 'busnum'), '1\n', 'utf8');
    await fs.writeFile(path.join(usbDeviceDir, 'devnum'), '4\n', 'utf8');

    const execFileFn = vi.fn().mockRejectedValue(new Error('usbreset failed'));
    const cfg = loadConfig({ CAMERA_MODE: 'linux' });
    const adapter = new LinuxV4l2Adapter(cfg, {
      discoverVideo: vi.fn().mockResolvedValue({
        devicePath: '/dev/video2',
        name: 'Logitech Webcam C930e',
        cameraKey: 'usb-logitech-c930e',
      }),
      discoverAudio: vi.fn().mockResolvedValue(null),
      readMjpegModes: vi.fn().mockResolvedValue([]),
      execFileFn,
      sysfsRoot: path.join(tmpRoot, 'class', 'video4linux'),
      realpathFn: vi.fn().mockResolvedValue(usbInterfaceDir),
    });

    await adapter.prepareSession('balanced');
    await expect(adapter.resetUsbDevice()).resolves.toBe(false);
    expect(execFileFn).toHaveBeenCalledTimes(1);
    expect(execFileFn).toHaveBeenCalledWith('usbreset', ['001/004']);
  });

  it('delegates setControl and resetControlsToDefaults to V4L2 helpers', async () => {
    const cfg = loadConfig({ CAMERA_MODE: 'linux' });
    const setControlFn = vi.fn().mockResolvedValue(undefined);
    const readControlsFn = vi
      .fn()
      .mockResolvedValueOnce([
        {
          id: 'focus_automatic_continuous',
          label: 'Focus Automatic Continuous',
          group: 'focus' as const,
          type: 'bool' as const,
          defaultValue: 1,
          value: 0,
          inactive: false,
        },
        {
          id: 'focus_absolute',
          label: 'Focus Absolute',
          group: 'focus' as const,
          type: 'int' as const,
          min: 0,
          max: 250,
          step: 5,
          defaultValue: 0,
          value: 120,
          inactive: false,
        },
      ])
      .mockResolvedValueOnce([
        {
          id: 'focus_automatic_continuous',
          label: 'Focus Automatic Continuous',
          group: 'focus' as const,
          type: 'bool' as const,
          defaultValue: 1,
          value: 1,
          inactive: false,
        },
        {
          id: 'focus_absolute',
          label: 'Focus Absolute',
          group: 'focus' as const,
          type: 'int' as const,
          min: 0,
          max: 250,
          step: 5,
          defaultValue: 0,
          value: 0,
          inactive: true,
        },
      ]);

    const adapter = new LinuxV4l2Adapter(cfg, {
      discoverVideo: vi.fn().mockResolvedValue({
        devicePath: '/dev/video2',
        name: 'Logitech Webcam C930e',
        cameraKey: 'usb-logitech-c930e',
      }),
      discoverAudio: vi.fn().mockResolvedValue(null),
      readMjpegModes: vi.fn().mockResolvedValue([]),
      readControls: readControlsFn,
      setControl: setControlFn,
    });

    await adapter.prepareSession('balanced');
    const reset = await adapter.resetControlsToDefaults();
    expect(setControlFn).toHaveBeenNthCalledWith(1, '/dev/video2', 'focus_absolute', 0);
    expect(setControlFn).toHaveBeenNthCalledWith(
      2,
      '/dev/video2',
      'focus_automatic_continuous',
      1,
    );
    expect(reset[0]?.value).toBe(1);
    expect(reset[1]?.inactive).toBe(true);
  });
});

describe('WindowsDshowAdapter', () => {
  it('discovers DirectShow devices and reports controlsSupported: false', async () => {
    const cfg = loadConfig({ CAMERA_MODE: 'windows' });
    const adapter = new WindowsDshowAdapter(cfg, {
      discoverDshow: vi.fn().mockResolvedValue({
        videoName: 'Logitech Webcam C930e',
        audioName: 'Microphone (Logitech Webcam C930e)',
      }),
    });

    const session = await adapter.prepareSession('balanced');
    expect(session).not.toBeNull();
    expect(session).toMatchObject({
      cameraName: 'Logitech Webcam C930e',
      resolution: '1280x720',
      fps: 30,
      bitrateKbps: 2000,
      controlsSupported: false,
    });
    expect(session?.videoSource).toContain('-i "video=Logitech Webcam C930e"');
    expect(session?.audioSource).toContain('-i "audio=Microphone (Logitech Webcam C930e)"');
    await expect(adapter.getControls()).resolves.toEqual([]);
  });

  it('returns null when no Windows video device is discovered', async () => {
    const cfg = loadConfig({ CAMERA_MODE: 'windows' });
    const adapter = new WindowsDshowAdapter(cfg, {
      discoverDshow: vi.fn().mockResolvedValue({
        videoName: null,
        audioName: null,
      }),
    });

    await expect(adapter.prepareSession('balanced')).resolves.toBeNull();
  });
});

describe('MockCameraAdapter', () => {
  it('prepares testsrc2 video and sine audio sources with controlsSupported: true', async () => {
    const cfg = loadConfig({ CAMERA_MODE: 'mock' });
    const adapter = new MockCameraAdapter(cfg);

    const session = await adapter.prepareSession('balanced');
    expect(session).not.toBeNull();
    expect(session).toMatchObject({
      cameraKey: 'mock-camera',
      resolution: '1280x720',
      fps: 30,
      bitrateKbps: 2000,
      controlsSupported: true,
    });
    expect(session?.videoSource).toContain('testsrc2');
    expect(session?.audioSource).toContain('sine');
  });

  it('exposes grouped realistic controls, updates inactive dependencies, and resets to defaults', async () => {
    const cfg = loadConfig({ CAMERA_MODE: 'mock' });
    const adapter = new MockCameraAdapter(cfg);

    const initial = await adapter.getControls();
    const ids = initial.map((c) => c.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        'zoom_absolute',
        'pan_absolute',
        'tilt_absolute',
        'focus_automatic_continuous',
        'focus_absolute',
        'auto_exposure',
        'exposure_time_absolute',
        'brightness',
        'contrast',
        'saturation',
      ]),
    );

    const initialFocus = initial.find((c) => c.id === 'focus_absolute');
    expect(initialFocus?.inactive).toBe(true);

    const afterManualFocus = await adapter.setControl('focus_automatic_continuous', 0);
    expect(afterManualFocus.find((c) => c.id === 'focus_absolute')?.inactive).toBe(false);

    await adapter.setControl('focus_absolute', 120);
    await adapter.setControl('brightness', 200);

    const afterAutoFocus = await adapter.setControl('focus_automatic_continuous', 1);
    expect(afterAutoFocus.find((c) => c.id === 'focus_absolute')?.inactive).toBe(true);

    const afterReset = await adapter.resetControlsToDefaults();
    for (const ctrl of afterReset) {
      expect(ctrl.value).toBe(ctrl.defaultValue);
    }
    expect(afterReset.find((c) => c.id === 'focus_absolute')?.inactive).toBe(true);
  });

  it('supports audio-fail and clear fault injection', async () => {
    const cfg = loadConfig({ CAMERA_MODE: 'mock' });
    const adapter = new MockCameraAdapter(cfg);

    const healthy = await adapter.prepareSession('balanced');
    expect(healthy?.audioSource).toContain('sine');

    adapter.injectFault('audio-fail');
    const audioFailed = await adapter.prepareSession('balanced');
    expect(audioFailed?.audioSource).not.toBeNull();
    expect(audioFailed?.audioSource).not.toBe(healthy?.audioSource);
    expect(audioFailed?.audioSource).not.toContain('sine');
    expect(audioFailed?.videoSource).toContain('testsrc2');

    adapter.injectFault('video-stall');
    const videoStalled = await adapter.prepareSession('balanced');
    expect(videoStalled?.videoSource).not.toContain('testsrc2');
    expect(videoStalled?.audioSource).toContain('sine');

    adapter.injectFault('clear');
    const restored = await adapter.prepareSession('balanced');
    expect(restored?.videoSource).toContain('testsrc2');
    expect(restored?.audioSource).toContain('sine');
  });
});

describe('createCameraAdapter', () => {
  it('selects adapter by cameraMode and platform', () => {
    expect(createCameraAdapter(loadConfig({ CAMERA_MODE: 'mock' }), 'linux')).toBeInstanceOf(
      MockCameraAdapter,
    );
    expect(createCameraAdapter(loadConfig({ CAMERA_MODE: 'auto' }), 'linux')).toBeInstanceOf(
      LinuxV4l2Adapter,
    );
    expect(createCameraAdapter(loadConfig({ CAMERA_MODE: 'auto' }), 'win32')).toBeInstanceOf(
      WindowsDshowAdapter,
    );
  });
});
