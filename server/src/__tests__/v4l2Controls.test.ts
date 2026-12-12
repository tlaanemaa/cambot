import { describe, expect, it } from 'vitest';
import { PRESET_CONFIGS } from '@cambot/shared';
import {
  orderControlsForReplay,
  parseV4l2Controls,
  parseV4l2MjpegModes,
  pickBestMode,
  setLinuxV4l2Control,
} from '../media/v4l2Controls.js';

const C930E_CONTROLS_OUTPUT = `
User Controls

                     brightness 0x00980900 (int)    : min=0 max=255 step=1 default=128 value=132
                       contrast 0x00980901 (int)    : min=0 max=255 step=1 default=128 value=128
                     saturation 0x00980902 (int)    : min=0 max=255 step=1 default=128 value=128
        white_balance_automatic 0x0098090c (bool)   : default=1 value=1
                           gain 0x00980913 (int)    : min=0 max=255 step=1 default=0 value=10
           power_line_frequency 0x00980918 (menu)   : min=0 max=2 default=2 value=2 (60 Hz)
\t\t\t\t0: Disabled
\t\t\t\t1: 50 Hz
\t\t\t\t2: 60 Hz
      white_balance_temperature 0x0098091a (int)    : min=2000 max=6500 step=1 default=4000 value=4000 flags=inactive
                      sharpness 0x0098091b (int)    : min=0 max=255 step=1 default=128 value=128
         backlight_compensation 0x0098091c (int)    : min=0 max=1 step=1 default=0 value=0
               hardware_version 0x009809ff (int)    : min=0 max=999 step=1 default=1 value=42 flags=read-only

Camera Controls

                  auto_exposure 0x009a0901 (menu)   : min=0 max=3 default=3 value=3 (Aperture Priority Mode)
\t\t\t\t1: Manual Mode
\t\t\t\t3: Aperture Priority Mode
         exposure_time_absolute 0x009a0902 (int)    : min=3 max=2047 step=1 default=250 value=250 flags=inactive
                   pan_absolute 0x009a0908 (int)    : min=-36000 max=36000 step=3600 default=0 value=0
                  tilt_absolute 0x009a0909 (int)    : min=-36000 max=36000 step=3600 default=0 value=0
                 focus_absolute 0x009a090a (int)    : min=0 max=250 step=5 default=0 value=0 flags=inactive
     focus_automatic_continuous 0x009a090c (bool)   : default=1 value=1
                  zoom_absolute 0x009a090d (int)    : min=100 max=500 step=1 default=100 value=150
                      led1_mode 0x0a046d05 (menu)   : min=0 max=3 default=0 value=0
\t\t\t\t0: Off
\t\t\t\t1: On
\t\t\t\t2: Blink
\t\t\t\t3: Auto
`;

const C930E_FORMATS_OUTPUT = `
ioctl: VIDIOC_ENUM_FMT
\tType: Video Capture

\t[0]: 'YUYV' (YUYV 4:2:2)
\t\tSize: Discrete 640x480
\t\t\tInterval: Discrete 0.033s (30.000 fps)
\t\tSize: Discrete 1920x1080
\t\t\tInterval: Discrete 0.200s (5.000 fps)
\t[1]: 'MJPG' (Motion-JPEG, compressed)
\t\tSize: Discrete 640x480
\t\t\tInterval: Discrete 0.033s (30.000 fps)
\t\t\tInterval: Discrete 0.067s (15.000 fps)
\t\tSize: Discrete 800x448
\t\t\tInterval: Discrete 0.033s (30.000 fps)
\t\t\tInterval: Discrete 0.067s (15.000 fps)
\t\tSize: Discrete 1280x720
\t\t\tInterval: Discrete 0.033s (30.000 fps)
\t\t\tInterval: Discrete 0.067s (15.000 fps)
\t\tSize: Discrete 1920x1080
\t\t\tInterval: Discrete 0.033s (30.000 fps)
\t\t\tInterval: Discrete 0.067s (15.000 fps)
`;

describe('parseV4l2Controls', () => {
  it('parses User and Camera controls, skips read-only, parses menu items and inactive flags, and assigns exact groups', () => {
    const controls = parseV4l2Controls(C930E_CONTROLS_OUTPUT);
    const byId = new Map(controls.map((c) => [c.id, c]));

    expect(byId.has('hardware_version')).toBe(false);

    // Grouping assertions
    const framingIds = ['zoom_absolute', 'pan_absolute', 'tilt_absolute'];
    const focusIds = ['focus_automatic_continuous', 'focus_absolute'];
    const imageIds = [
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
    ];

    for (const id of framingIds) {
      expect(byId.get(id)?.group).toBe('framing');
    }
    for (const id of focusIds) {
      expect(byId.get(id)?.group).toBe('focus');
    }
    for (const id of imageIds) {
      expect(byId.get(id)?.group).toBe('image');
    }
    expect(byId.get('led1_mode')?.group).toBe('other');

    // Field-level checks
    expect(byId.get('brightness')).toMatchObject({
      id: 'brightness',
      group: 'image',
      type: 'int',
      min: 0,
      max: 255,
      step: 1,
      defaultValue: 128,
      value: 132,
      inactive: false,
    });

    expect(byId.get('white_balance_automatic')).toMatchObject({
      id: 'white_balance_automatic',
      group: 'image',
      type: 'bool',
      defaultValue: 1,
      value: 1,
      inactive: false,
    });

    expect(byId.get('auto_exposure')).toMatchObject({
      id: 'auto_exposure',
      group: 'image',
      type: 'menu',
      defaultValue: 3,
      value: 3,
      inactive: false,
      menuItems: [
        { value: 1, label: 'Manual Mode' },
        { value: 3, label: 'Aperture Priority Mode' },
      ],
    });

    expect(byId.get('exposure_time_absolute')?.inactive).toBe(true);
    expect(byId.get('focus_absolute')?.inactive).toBe(true);
    expect(byId.get('white_balance_temperature')?.inactive).toBe(true);
    expect(byId.get('zoom_absolute')?.value).toBe(150);
  });
});

describe('orderControlsForReplay', () => {
  it('orders auto toggles before dependent controls, drops unknown IDs, and clamps values', () => {
    const controls = parseV4l2Controls(C930E_CONTROLS_OUTPUT);
    const ordered = orderControlsForReplay(controls, {
      exposure_time_absolute: 9999, // clamp to 2047
      focus_absolute: -10, // clamp to 0
      white_balance_temperature: 5000,
      brightness: 180,
      nonexistent_ctrl: 42, // drop
      auto_exposure: 2, // snap to valid menu value (1 or 3)
      focus_automatic_continuous: 5, // clamp bool to 1
      white_balance_automatic: 0,
    });

    const ids = ordered.map((item) => item.id);
    expect(ids).not.toContain('nonexistent_ctrl');

    expect(ids.indexOf('auto_exposure')).toBeLessThan(
      ids.indexOf('exposure_time_absolute'),
    );
    expect(ids.indexOf('focus_automatic_continuous')).toBeLessThan(
      ids.indexOf('focus_absolute'),
    );
    expect(ids.indexOf('white_balance_automatic')).toBeLessThan(
      ids.indexOf('white_balance_temperature'),
    );
    expect(ids.indexOf('auto_exposure')).toBeLessThan(ids.indexOf('brightness'));

    const map = new Map(ordered.map((item) => [item.id, item.value]));
    expect(map.get('exposure_time_absolute')).toBe(2047);
    expect(map.get('focus_absolute')).toBe(0);
    expect(map.get('white_balance_temperature')).toBe(5000);
    expect(map.get('brightness')).toBe(180);
    expect(map.get('focus_automatic_continuous')).toBe(1);
    expect(map.get('white_balance_automatic')).toBe(0);
    expect([1, 3]).toContain(map.get('auto_exposure'));
  });
});

describe('parseV4l2MjpegModes & pickBestMode', () => {
  it('extracts only MJPG discrete sizes and fps intervals', () => {
    const modes = parseV4l2MjpegModes(C930E_FORMATS_OUTPUT);
    expect(modes).toEqual([
      { width: 640, height: 480, fps: [30, 15] },
      { width: 800, height: 448, fps: [30, 15] },
      { width: 1280, height: 720, fps: [30, 15] },
      { width: 1920, height: 1080, fps: [30, 15] },
    ]);
  });

  it('picks exact 1280x720@30 for balanced, nearest 16:9 mode for low when 854x480 is absent, and falls back when empty', () => {
    const modes = parseV4l2MjpegModes(C930E_FORMATS_OUTPUT);

    expect(pickBestMode(modes, 'balanced')).toEqual({
      width: 1280,
      height: 720,
      fps: 30,
    });

    expect(pickBestMode(modes, 'low')).toEqual({
      width: 800,
      height: 448,
      fps: 15,
    });

    const modesWith864 = [
      { width: 640, height: 480, fps: [30, 15] },
      { width: 864, height: 480, fps: [30, 15] },
      { width: 1280, height: 720, fps: [30, 15] },
    ];
    expect(pickBestMode(modesWith864, 'low')).toEqual({
      width: 864,
      height: 480,
      fps: 15,
    });

    expect(pickBestMode([], 'crisp')).toEqual({
      width: PRESET_CONFIGS.crisp.width,
      height: PRESET_CONFIGS.crisp.height,
      fps: PRESET_CONFIGS.crisp.fps,
    });
  });
});

describe('setLinuxV4l2Control validation', () => {
  it('rejects unsafe control IDs and non-finite values before spawning v4l2-ctl', async () => {
    await expect(setLinuxV4l2Control('/dev/video2', 'brightness;rm', 100)).rejects.toThrow(
      /Invalid V4L2 control ID/,
    );
    await expect(setLinuxV4l2Control('/dev/video2', 'BRIGHTNESS', 100)).rejects.toThrow(
      /Invalid V4L2 control ID/,
    );
    await expect(setLinuxV4l2Control('/dev/video2', 'brightness', Number.NaN)).rejects.toThrow(
      /Invalid V4L2 control value/,
    );
    await expect(setLinuxV4l2Control('', 'brightness', 100)).rejects.toThrow(
      /devicePath/,
    );
  });
});
