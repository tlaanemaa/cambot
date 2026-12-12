import { createElement } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  selectFallbackOrder,
  StreamPlayer,
  type TransportCapabilities,
} from '../player/StreamPlayer';

describe('selectFallbackOrder', () => {
  const cases: Array<{
    name: string;
    capabilities: TransportCapabilities;
    expected: string[];
  }> = [
    {
      name: 'desktop/Android with WebRTC and MSE',
      capabilities: { hasWebRTC: true, hasMSE: true, hasNativeHls: false },
      expected: ['webrtc', 'mse', 'mjpeg'],
    },
    {
      name: 'iOS Safari with WebRTC and native HLS but no MSE',
      capabilities: { hasWebRTC: true, hasMSE: false, hasNativeHls: true },
      expected: ['webrtc', 'hls', 'mjpeg'],
    },
    {
      name: 'prefers MSE over native HLS when both WebRTC and MSE are available',
      capabilities: { hasWebRTC: true, hasMSE: true, hasNativeHls: true },
      expected: ['webrtc', 'mse', 'mjpeg'],
    },
    {
      name: 'falls back to MJPEG only when no advanced media APIs exist',
      capabilities: { hasWebRTC: false, hasMSE: false, hasNativeHls: false },
      expected: ['mjpeg'],
    },
    {
      name: 'uses MSE then MJPEG when WebRTC is unavailable',
      capabilities: { hasWebRTC: false, hasMSE: true, hasNativeHls: false },
      expected: ['mse', 'mjpeg'],
    },
    {
      name: 'uses native HLS then MJPEG when WebRTC and MSE are unavailable',
      capabilities: { hasWebRTC: false, hasMSE: false, hasNativeHls: true },
      expected: ['hls', 'mjpeg'],
    },
    {
      name: 'uses WebRTC then MJPEG when neither MSE nor native HLS exists',
      capabilities: { hasWebRTC: true, hasMSE: false, hasNativeHls: false },
      expected: ['webrtc', 'mjpeg'],
    },
    {
      name: 'prefers MSE over native HLS when WebRTC is unavailable',
      capabilities: { hasWebRTC: false, hasMSE: true, hasNativeHls: true },
      expected: ['mse', 'mjpeg'],
    },
  ];

  it.each(cases)('$name', ({ capabilities, expected }) => {
    expect(selectFallbackOrder(capabilities)).toEqual(expected);
  });
});

class FakePeerConnection {
  static instances: FakePeerConnection[] = [];
  connectionState: RTCPeerConnectionState = 'new';
  iceConnectionState: RTCIceConnectionState = 'new';
  ontrack: ((ev: RTCTrackEvent) => void) | null = null;
  onicecandidate: ((ev: RTCPeerConnectionIceEvent) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  closed = false;
  transceivers: Array<{ kind: string; direction?: string }> = [];

  constructor() {
    FakePeerConnection.instances.push(this);
  }

  addTransceiver(kind: string, init?: RTCRtpTransceiverInit): void {
    this.transceivers.push({ kind, direction: init?.direction });
  }

  getTransceivers(): Array<{ mid: string | null }> {
    return this.transceivers.map(() => ({ mid: null }));
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'offer', sdp: 'v=0\r\n' };
  }

  async setLocalDescription(): Promise<void> {}
  async setRemoteDescription(): Promise<void> {}
  async addIceCandidate(): Promise<void> {}

  close(): void {
    this.closed = true;
    this.connectionState = 'closed';
  }
}

class FakeStreamSocket {
  static instances: FakeStreamSocket[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly url: string;
  readyState = FakeStreamSocket.CONNECTING;
  binaryType = 'blob';
  closed = false;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeStreamSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = FakeStreamSocket.CLOSED;
  }
}

describe('StreamPlayer transport runtime', () => {
  const originalRtc = window.RTCPeerConnection;
  const originalMs = window.MediaSource;
  const originalWs = globalThis.WebSocket;
  const originalMediaStream = globalThis.MediaStream;

  beforeEach(() => {
    vi.useFakeTimers();
    FakePeerConnection.instances = [];
    FakeStreamSocket.instances = [];
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('');
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    window.RTCPeerConnection = originalRtc;
    window.MediaSource = originalMs;
    globalThis.WebSocket = originalWs;
    globalThis.MediaStream = originalMediaStream;
    vi.restoreAllMocks();
  });

  it('falls back from WebRTC after 4000ms timeout to MJPEG when MSE/HLS are absent and reports audio reason', () => {
    window.RTCPeerConnection =
      FakePeerConnection as unknown as typeof RTCPeerConnection;
    window.MediaSource = undefined as unknown as typeof MediaSource;
    globalThis.WebSocket = FakeStreamSocket as unknown as typeof WebSocket;
    globalThis.MediaStream = class {} as unknown as typeof MediaStream;

    const onTransportChange = vi.fn();
    const onAudioUnavailableReason = vi.fn();

    const { container, rerender } = render(
      createElement(StreamPlayer, {
        active: true,
        muted: true,
        onTransportChange,
        onAudioUnavailableReason,
      }),
    );

    expect(FakePeerConnection.instances).toHaveLength(1);
    expect(FakePeerConnection.instances[0].transceivers).toEqual([
      { kind: 'video', direction: 'recvonly' },
      { kind: 'audio', direction: 'recvonly' },
    ]);
    expect(FakeStreamSocket.instances[0].url).toContain('/api/stream/ws?src=cambot');

    // Before 4000ms: still trying WebRTC, no MJPEG image rendered
    act(() => {
      vi.advanceTimersByTime(3999);
    });
    expect(container.querySelector('img')).toBeNull();

    // At 4000ms: tears down WebRTC and switches to MJPEG
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(FakePeerConnection.instances[0].closed).toBe(true);
    expect(FakeStreamSocket.instances[0].closed).toBe(true);

    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    expect(img?.getAttribute('src')).toMatch(
      /^\/api\/stream\/stream\.mjpeg\?src=cambot_mjpeg&_t=\d+$/,
    );
    expect(onTransportChange).toHaveBeenLastCalledWith('mjpeg');
    expect(onAudioUnavailableReason).toHaveBeenLastCalledWith(
      'Audio N/A in MJPEG mode',
    );

    // When active becomes false, tears down MJPEG and clears transport/reason
    rerender(
      createElement(StreamPlayer, {
        active: false,
        muted: true,
        onTransportChange,
        onAudioUnavailableReason,
      }),
    );
    expect(container.querySelector('img')).toBeNull();
    expect(onTransportChange).toHaveBeenLastCalledWith(null);
    expect(onAudioUnavailableReason).toHaveBeenLastCalledWith(null);
  });

  it('retries transport negotiation after MJPEG image load error', () => {
    window.RTCPeerConnection = undefined as unknown as typeof RTCPeerConnection;
    window.MediaSource = undefined as unknown as typeof MediaSource;
    globalThis.WebSocket = FakeStreamSocket as unknown as typeof WebSocket;

    const { container } = render(
      createElement(StreamPlayer, {
        active: true,
        muted: true,
      }),
    );

    const img = container.querySelector('img');
    expect(img).not.toBeNull();

    // Enable WebRTC before triggering MJPEG error to prove retry restarts from top of order
    window.RTCPeerConnection =
      FakePeerConnection as unknown as typeof RTCPeerConnection;
    globalThis.MediaStream = class {} as unknown as typeof MediaStream;

    act(() => {
      fireEvent.error(img!);
    });

    act(() => {
      vi.advanceTimersByTime(2000);
    });

    expect(FakePeerConnection.instances).toHaveLength(1);
  });

  it('buffers early webrtc/candidate messages until setRemoteDescription resolves and extracts sdpMid from answer SDP', async () => {
    window.RTCPeerConnection =
      FakePeerConnection as unknown as typeof RTCPeerConnection;
    window.MediaSource = undefined as unknown as typeof MediaSource;
    globalThis.WebSocket = FakeStreamSocket as unknown as typeof WebSocket;
    globalThis.MediaStream = class {} as unknown as typeof MediaStream;

    render(
      createElement(StreamPlayer, {
        active: true,
        muted: true,
      }),
    );

    const pc = FakePeerConnection.instances[0];
    const ws = FakeStreamSocket.instances[0];

    let resolveRemoteDesc!: () => void;
    vi.spyOn(pc, 'setRemoteDescription').mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveRemoteDesc = resolve;
        }),
    );
    const addIceSpy = vi.spyOn(pc, 'addIceCandidate').mockResolvedValue(undefined);

    ws.readyState = FakeStreamSocket.OPEN;
    await act(async () => {
      await ws.onopen?.();
    });

    // Candidate arrives before answer -> buffered
    await act(async () => {
      await ws.onmessage?.({
        data: JSON.stringify({
          type: 'webrtc/candidate',
          value: 'candidate:early-pre-answer',
        }),
      } as MessageEvent);
    });
    expect(addIceSpy).not.toHaveBeenCalled();

    // Answer arrives (setRemoteDescription stays pending)
    let answerHandlingPromise!: Promise<void> | void;
    act(() => {
      answerHandlingPromise = ws.onmessage?.({
        data: JSON.stringify({
          type: 'webrtc/answer',
          value: [
            'v=0',
            'm=video 9 UDP/TLS/RTP/SAVPF 96',
            'a=mid:video0',
            'm=audio 9 UDP/TLS/RTP/SAVPF 111',
            'a=mid:audio1',
            '',
          ].join('\r\n'),
        }),
      } as MessageEvent);
    });

    // Candidate arrives while setRemoteDescription is still pending -> still buffered
    await act(async () => {
      await ws.onmessage?.({
        data: JSON.stringify({
          type: 'webrtc/candidate',
          value: 'candidate:while-srd-pending',
        }),
      } as MessageEvent);
    });
    expect(addIceSpy).not.toHaveBeenCalled();

    // Resolve setRemoteDescription -> buffered candidates flush in order with sdpMid: 'video0'
    await act(async () => {
      resolveRemoteDesc();
      await answerHandlingPromise;
    });

    expect(addIceSpy).toHaveBeenCalledTimes(2);
    expect(addIceSpy).toHaveBeenNthCalledWith(1, {
      candidate: 'candidate:early-pre-answer',
      sdpMid: 'video0',
    });
    expect(addIceSpy).toHaveBeenNthCalledWith(2, {
      candidate: 'candidate:while-srd-pending',
      sdpMid: 'video0',
    });

    // Subsequent candidate after remoteDescriptionSet arrives directly
    await act(async () => {
      await ws.onmessage?.({
        data: JSON.stringify({
          type: 'webrtc/candidate',
          value: 'candidate:after-srd',
        }),
      } as MessageEvent);
    });
    expect(addIceSpy).toHaveBeenNthCalledWith(3, {
      candidate: 'candidate:after-srd',
      sdpMid: 'video0',
    });
  });

  it('falls back to sdpMLineIndex: 0 when answer SDP and transceiver have no sdpMid', async () => {
    window.RTCPeerConnection =
      FakePeerConnection as unknown as typeof RTCPeerConnection;
    window.MediaSource = undefined as unknown as typeof MediaSource;
    globalThis.WebSocket = FakeStreamSocket as unknown as typeof WebSocket;
    globalThis.MediaStream = class {} as unknown as typeof MediaStream;

    render(
      createElement(StreamPlayer, {
        active: true,
        muted: true,
      }),
    );

    const pc = FakePeerConnection.instances[0];
    const ws = FakeStreamSocket.instances[0];
    const addIceSpy = vi.spyOn(pc, 'addIceCandidate').mockResolvedValue(undefined);

    ws.readyState = FakeStreamSocket.OPEN;
    await act(async () => {
      await ws.onopen?.();
      await ws.onmessage?.({
        data: JSON.stringify({
          type: 'webrtc/answer',
          value: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n',
        }),
      } as MessageEvent);
      await ws.onmessage?.({
        data: JSON.stringify({
          type: 'webrtc/candidate',
          value: 'candidate:no-mid',
        }),
      } as MessageEvent);
    });

    expect(addIceSpy).toHaveBeenCalledWith({
      candidate: 'candidate:no-mid',
      sdpMLineIndex: 0,
    });
  });
});
