import { describe, expect, it } from 'vitest';
import {
  parseAlsaCaptureList,
  parseDshowDeviceList,
  parseV4l2DeviceList,
} from '../media/deviceDiscovery.js';

const PI4_V4L2_WITH_C930E = `
bcm2835-codec-decode (platform:bcm2835-codec):
\t/dev/video10
\t/dev/video11
\t/dev/video12
\t/dev/video18
\t/dev/video31
\t/dev/media1

bcm2835-isp (platform:bcm2835-isp):
\t/dev/video13
\t/dev/video14
\t/dev/video15
\t/dev/video16
\t/dev/video20
\t/dev/video21
\t/dev/video22
\t/dev/video23
\t/dev/media2
\t/dev/media3

rpivid (platform:rpivid):
\t/dev/video19
\t/dev/media0

Logitech Webcam C930e (usb-0000:01:00.0-1.1):
\t/dev/video2
\t/dev/video3
\t/dev/media4
`;

const PI4_V4L2_ONLY_PLATFORM = `
bcm2835-codec-decode (platform:bcm2835-codec):
\t/dev/video10
\t/dev/video11
\t/dev/media1

bcm2835-isp (platform:bcm2835-isp):
\t/dev/video13
\t/dev/video14
\t/dev/media2

rpivid (platform:rpivid):
\t/dev/video19
\t/dev/media0
`;

const MULTIPLE_USB_CAMERAS = `
bcm2835-codec-decode (platform:bcm2835-codec):
\t/dev/video10

USB2.0 PC CAMERA (usb-0000:01:00.0-1.1):
\t/dev/video0
\t/dev/video1

Logitech Webcam C930e (usb-0000:01:00.0-1.2):
\t/dev/video2
\t/dev/video3
`;

describe('parseV4l2DeviceList', () => {
  it('skips Pi 4 platform devices and discovers USB webcam on /dev/video2', () => {
    expect(parseV4l2DeviceList(PI4_V4L2_WITH_C930E)).toEqual({
      devicePath: '/dev/video2',
      name: 'Logitech Webcam C930e',
    });
  });

  it('returns null when only Pi platform devices exist', () => {
    expect(parseV4l2DeviceList(PI4_V4L2_ONLY_PLATFORM)).toBeNull();
  });

  it('respects case-insensitive match substring when multiple USB cameras exist', () => {
    expect(parseV4l2DeviceList(MULTIPLE_USB_CAMERAS, 'c930e')).toEqual({
      devicePath: '/dev/video2',
      name: 'Logitech Webcam C930e',
    });
    expect(parseV4l2DeviceList(MULTIPLE_USB_CAMERAS, 'nonexistent')).toBeNull();
  });
});

describe('parseAlsaCaptureList', () => {
  it('parses arecord -l output and returns plughw device and name', () => {
    const raw = `
**** List of CAPTURE Hardware Devices ****
card 2: C930e [Logitech Webcam C930e], device 0: USB Audio [USB Audio]
  Subdevices: 1/1
  Subdevice #0: subdevice #0
`;
    expect(parseAlsaCaptureList(raw)).toEqual({
      alsaDevice: 'plughw:2,0',
      name: 'Logitech Webcam C930e',
    });
    expect(parseAlsaCaptureList(raw, 'c930e')).toEqual({
      alsaDevice: 'plughw:2,0',
      name: 'Logitech Webcam C930e',
    });
    expect(parseAlsaCaptureList(raw, 'blue yeti')).toBeNull();
  });

  it('returns null when no capture devices exist', () => {
    expect(parseAlsaCaptureList('')).toBeNull();
    expect(
      parseAlsaCaptureList('arecord: device_list:274: no soundcards found...'),
    ).toBeNull();
  });
});

describe('parseDshowDeviceList', () => {
  it('parses modern FFmpeg single-line (video) / (audio) format', () => {
    const raw = `
[dshow @ 000001a1b2c3d4e0] "Integrated Webcam" (video)
[dshow @ 000001a1b2c3d4e0]   Alternative name "@device_pnp_\\\\?\\usb#vid_0bda"
[dshow @ 000001a1b2c3d4e0] "Logitech Webcam C930e" (video)
[dshow @ 000001a1b2c3d4e0]   Alternative name "@device_pnp_\\\\?\\usb#vid_046d"
[dshow @ 000001a1b2c3d4e0] "Microphone Array (Realtek)" (audio)
[dshow @ 000001a1b2c3d4e0]   Alternative name "@device_cm_{1234}"
[dshow @ 000001a1b2c3d4e0] "Microphone (Logitech Webcam C930e)" (audio)
[dshow @ 000001a1b2c3d4e0]   Alternative name "@device_cm_{5678}"
`;
    expect(parseDshowDeviceList(raw, 'c930e', 'c930e')).toEqual({
      videoName: 'Logitech Webcam C930e',
      audioName: 'Microphone (Logitech Webcam C930e)',
    });
    expect(parseDshowDeviceList(raw)).toEqual({
      videoName: 'Integrated Webcam',
      audioName: 'Microphone Array (Realtek)',
    });
  });

  it('parses legacy FFmpeg DirectShow sectioned format', () => {
    const raw = `
[dshow @ 000001a1b2c3d4e0] DirectShow video devices (some may be both video and audio devices)
[dshow @ 000001a1b2c3d4e0]  "Logitech Webcam C930e"
[dshow @ 000001a1b2c3d4e0]     Alternative name "@device_pnp_\\\\?\\usb#vid_046d"
[dshow @ 000001a1b2c3d4e0] DirectShow audio devices
[dshow @ 000001a1b2c3d4e0]  "Microphone (Logitech Webcam C930e)"
[dshow @ 000001a1b2c3d4e0]     Alternative name "@device_cm_{5678}"
`;
    expect(parseDshowDeviceList(raw)).toEqual({
      videoName: 'Logitech Webcam C930e',
      audioName: 'Microphone (Logitech Webcam C930e)',
    });
  });

  it('parses FFmpeg 8 [in#0 @ ...] DirectShow device lines', () => {
    const raw = `
[in#0 @ 0000027ad8ff1e80] "Logitech Webcam C930e" (video)
[in#0 @ 0000027ad8ff1e80]   Alternative name "@device_pnp_\\\\?\\usb#vid_046d"
[in#0 @ 0000027ad8ff1e80] "Microphone (Logitech Webcam C930e)" (audio)
[in#0 @ 0000027ad8ff1e80]   Alternative name "@device_cm_{B15B9E2F}"
`;
    expect(parseDshowDeviceList(raw)).toEqual({
      videoName: 'Logitech Webcam C930e',
      audioName: 'Microphone (Logitech Webcam C930e)',
    });
  });
});
