import {
  type ReactElement,
  type SyntheticEvent,
  useEffect,
  useRef,
  useState,
} from 'react';
import type { StreamTransport } from '@cambot/shared';

const CONNECT_TIMEOUT_MS = 4_000;
const HLS_CONNECT_TIMEOUT_MS = 6_000;
const MJPEG_RETRY_DELAY_MS = 2_000;
const MSE_MAX_LATENCY_SEC = 3;
const MSE_LIVE_EDGE_OFFSET_SEC = 0.3;
const MSE_MAX_BEHIND_SEC = 10;
const MSE_KEEP_HISTORY_SEC = 5;
const MSE_MAX_QUEUE_CHUNKS = 60;
const STREAM_SRC = 'cambot';

export interface TransportCapabilities {
  hasWebRTC: boolean;
  hasMSE: boolean;
  hasNativeHls: boolean;
}

export interface VideoMetrics {
  width: number;
  height: number;
  fps: number;
}

export interface StreamPlayerProps {
  active: boolean;
  muted: boolean;
  onTransportChange?: (transport: StreamTransport | null) => void;
  onVideoMetrics?: (metrics: VideoMetrics) => void;
  onAudioUnavailableReason?: (reason: string | null) => void;
}

interface Go2RtcWsMessage {
  type?: string;
  value?: unknown;
  error?: unknown;
}

/**
 * Pure transport priority selector:
 * WebRTC -> MSE -> MJPEG when MSE exists (desktop/Android);
 * WebRTC -> HLS -> MJPEG when MSE is absent and native HLS exists (iOS Safari).
 */
export function selectFallbackOrder(
  capabilities: TransportCapabilities,
): StreamTransport[] {
  const order: StreamTransport[] = [];
  if (capabilities.hasWebRTC) {
    order.push('webrtc');
  }
  if (capabilities.hasMSE) {
    order.push('mse');
  } else if (capabilities.hasNativeHls) {
    order.push('hls');
  }
  order.push('mjpeg');
  return order;
}

export function detectCapabilities(): TransportCapabilities {
  if (typeof window === 'undefined') {
    return { hasWebRTC: false, hasMSE: false, hasNativeHls: false };
  }

  const hasWebRTC = typeof window.RTCPeerConnection === 'function';

  const ms = window.MediaSource;
  const hasMSE =
    typeof ms === 'function' &&
    (typeof ms.isTypeSupported !== 'function' ||
      ms.isTypeSupported('video/mp4; codecs="avc1.42E01E"') ||
      ms.isTypeSupported('video/mp4; codecs="avc1.640029"'));

  let hasNativeHls = false;
  if (typeof document !== 'undefined') {
    const probe = document.createElement('video');
    if (typeof probe.canPlayType === 'function') {
      hasNativeHls =
        probe.canPlayType('application/vnd.apple.mpegurl') !== '' ||
        probe.canPlayType('application/x-mpegURL') !== '';
    }
  }

  return { hasWebRTC, hasMSE, hasNativeHls };
}

const MSE_CODEC_CANDIDATES = [
  'avc1.640029',
  'avc1.64002A',
  'avc1.640033',
  'avc1.64001F',
  'avc1.42E01E',
  'hvc1.1.6.L153.B0',
  'mp4a.40.2',
  'mp4a.40.5',
  'flac',
  'opus',
] as const;

function getSupportedMseCodecs(): string {
  if (
    typeof MediaSource === 'undefined' ||
    typeof MediaSource.isTypeSupported !== 'function'
  ) {
    return '';
  }
  return MSE_CODEC_CANDIDATES.filter((codec) =>
    MediaSource.isTypeSupported(`video/mp4; codecs="${codec}"`),
  ).join(',');
}

function streamWsUrl(): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/api/stream/ws?src=${STREAM_SRC}`;
}

function resetVideoElement(video: HTMLVideoElement | null): void {
  if (!video) {
    return;
  }
  video.pause();
  video.srcObject = null;
  if (video.hasAttribute('src')) {
    video.removeAttribute('src');
    video.load();
  }
}

export function StreamPlayer(props: StreamPlayerProps): ReactElement {
  const {
    active,
    muted,
    onTransportChange,
    onVideoMetrics,
    onAudioUnavailableReason,
  } = props;

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const mjpegErrorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const callbacksRef = useRef({
    onTransportChange,
    onVideoMetrics,
    onAudioUnavailableReason,
  });
  callbacksRef.current = {
    onTransportChange,
    onVideoMetrics,
    onAudioUnavailableReason,
  };

  const [useMjpeg, setUseMjpeg] = useState(false);
  const [mjpegKey, setMjpegKey] = useState(0);
  const [retryNonce, setRetryNonce] = useState(0);

  // Sync muted property dynamically without tearing down the stream.
  useEffect(() => {
    const video = videoRef.current;
    if (!video) {
      return;
    }
    video.muted = muted;
    if (!muted && active && !useMjpeg && video.paused) {
      void video.play().catch(() => {});
    }
  }, [muted, active, useMjpeg]);

  // Track decoded video resolution and FPS when playing via <video>.
  useEffect(() => {
    const video = videoRef.current;
    if (!active || useMjpeg || !video) {
      return;
    }

    let cancelled = false;
    let rvfcId: number | null = null;
    let frameCount = 0;
    let windowStartMs = 0;
    let lastFps = 0;

    const emitMetrics = (width: number, height: number, fps: number) => {
      if (width > 0 && height > 0) {
        callbacksRef.current.onVideoMetrics?.({ width, height, fps });
      }
    };

    const handleLoadedMetadata = () => {
      if (!cancelled) {
        emitMetrics(video.videoWidth, video.videoHeight, lastFps);
      }
    };

    video.addEventListener('loadedmetadata', handleLoadedMetadata);
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      emitMetrics(video.videoWidth, video.videoHeight, lastFps);
    }

    const rVfcVideo = video as HTMLVideoElement & {
      requestVideoFrameCallback?: (
        cb: (
          now: number,
          metadata: { width: number; height: number; expectedDisplayTime?: number },
        ) => void,
      ) => number;
      cancelVideoFrameCallback?: (handle: number) => void;
    };

    if (typeof rVfcVideo.requestVideoFrameCallback === 'function') {
      const tick = (
        now: number,
        metadata: { width: number; height: number },
      ) => {
        if (cancelled) {
          return;
        }
        if (windowStartMs === 0) {
          windowStartMs = now;
        } else {
          frameCount += 1;
          const elapsed = now - windowStartMs;
          if (elapsed >= 1_000) {
            lastFps = Math.round((frameCount * 1_000) / elapsed);
            frameCount = 0;
            windowStartMs = now;
            emitMetrics(
              metadata.width || video.videoWidth,
              metadata.height || video.videoHeight,
              lastFps,
            );
          }
        }
        rvfcId = rVfcVideo.requestVideoFrameCallback!(tick);
      };
      rvfcId = rVfcVideo.requestVideoFrameCallback(tick);
    }

    return () => {
      cancelled = true;
      video.removeEventListener('loadedmetadata', handleLoadedMetadata);
      if (rvfcId !== null && typeof rVfcVideo.cancelVideoFrameCallback === 'function') {
        rVfcVideo.cancelVideoFrameCallback(rvfcId);
      }
    };
  }, [active, useMjpeg]);

  // Transport connection & automatic fallback state machine.
  useEffect(() => {
    const video = videoRef.current;

    const clearMjpegErrorTimer = () => {
      if (mjpegErrorTimerRef.current !== null) {
        clearTimeout(mjpegErrorTimerRef.current);
        mjpegErrorTimerRef.current = null;
      }
    };

    if (!active) {
      clearMjpegErrorTimer();
      setUseMjpeg(false);
      resetVideoElement(video);
      callbacksRef.current.onTransportChange?.(null);
      callbacksRef.current.onAudioUnavailableReason?.(null);
      return;
    }

    if (!video) {
      return;
    }

    let cancelled = false;
    let currentCleanup: (() => void) | null = null;
    let mjpegRetryTimer: ReturnType<typeof setTimeout> | null = null;

    const order = selectFallbackOrder(detectCapabilities());

    const runAttempt = (index: number): void => {
      if (cancelled) {
        return;
      }

      if (index >= order.length) {
        // Restart fallback sequence after brief pause if everything failed.
        mjpegRetryTimer = setTimeout(() => {
          if (!cancelled) {
            runAttempt(0);
          }
        }, MJPEG_RETRY_DELAY_MS);
        return;
      }

      const transport = order[index];
      let advanced = false;
      let attemptFailedSync = false;
      let attemptCleanup: (() => void) | null = null;

      const advance = () => {
        if (cancelled || advanced) {
          return;
        }
        advanced = true;
        if (attemptCleanup) {
          const toClean = attemptCleanup;
          attemptCleanup = null;
          if (currentCleanup === toClean) {
            currentCleanup = null;
          }
          toClean();
        } else {
          attemptFailedSync = true;
        }
        runAttempt(index + 1);
      };

      if (transport === 'mjpeg') {
        clearMjpegErrorTimer();
        setUseMjpeg(true);
        setMjpegKey((k) => k + 1);
        resetVideoElement(video);
        callbacksRef.current.onTransportChange?.('mjpeg');
        callbacksRef.current.onAudioUnavailableReason?.('Audio N/A in MJPEG mode');
        return;
      }

      setUseMjpeg(false);

      if (transport === 'webrtc') {
        attemptCleanup = startWebRtcAttempt(video, {
          onConnected: () => {
            if (!cancelled) {
              callbacksRef.current.onTransportChange?.('webrtc');
              callbacksRef.current.onAudioUnavailableReason?.(null);
            }
          },
          onFail: advance,
        });
      } else if (transport === 'mse') {
        attemptCleanup = startMseAttempt(video, {
          onConnected: () => {
            if (!cancelled) {
              callbacksRef.current.onTransportChange?.('mse');
              callbacksRef.current.onAudioUnavailableReason?.(null);
            }
          },
          onFail: advance,
        });
      } else if (transport === 'hls') {
        attemptCleanup = startHlsAttempt(video, {
          onConnected: () => {
            if (!cancelled) {
              callbacksRef.current.onTransportChange?.('hls');
              callbacksRef.current.onAudioUnavailableReason?.(null);
            }
          },
          onFail: advance,
        });
      }

      if (attemptFailedSync) {
        attemptCleanup?.();
        attemptCleanup = null;
        return;
      }
      currentCleanup = attemptCleanup;
    };

    runAttempt(0);

    return () => {
      cancelled = true;
      clearMjpegErrorTimer();
      if (mjpegRetryTimer !== null) {
        clearTimeout(mjpegRetryTimer);
      }
      currentCleanup?.();
      currentCleanup = null;
      resetVideoElement(video);
      if (imgRef.current) {
        imgRef.current.removeAttribute('src');
      }
      callbacksRef.current.onTransportChange?.(null);
      callbacksRef.current.onAudioUnavailableReason?.(null);
    };
  }, [active, retryNonce]);

  const handleMjpegLoad = (event: SyntheticEvent<HTMLImageElement>) => {
    if (mjpegErrorTimerRef.current !== null) {
      clearTimeout(mjpegErrorTimerRef.current);
      mjpegErrorTimerRef.current = null;
    }
    const img = event.currentTarget;
    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      callbacksRef.current.onVideoMetrics?.({
        width: img.naturalWidth,
        height: img.naturalHeight,
        fps: 0,
      });
    }
  };

  const handleMjpegError = () => {
    if (!active || mjpegErrorTimerRef.current !== null) {
      return;
    }
    mjpegErrorTimerRef.current = setTimeout(() => {
      mjpegErrorTimerRef.current = null;
      setRetryNonce((n) => n + 1);
    }, MJPEG_RETRY_DELAY_MS);
  };

  return (
    <div className="relative h-full w-full overflow-hidden bg-[#080b10]">
      <video
        ref={videoRef}
        muted={muted}
        autoPlay
        playsInline
        className={
          useMjpeg ? 'hidden' : 'h-full w-full object-contain'
        }
      />
      {active && useMjpeg ? (
        <img
          ref={imgRef}
          key={mjpegKey}
          src={`/api/stream/stream.mjpeg?src=${STREAM_SRC}_mjpeg&_t=${mjpegKey}`}
          alt="Live camera stream"
          onLoad={handleMjpegLoad}
          onError={handleMjpegError}
          className="h-full w-full object-contain"
        />
      ) : null}
    </div>
  );
}

interface AttemptHandlers {
  onConnected: () => void;
  onFail: () => void;
}

interface AttemptLifecycle {
  isCleaned: () => boolean;
  isEstablished: () => boolean;
  cleanup: () => void;
  fail: () => void;
}

function createAttemptLifecycle(
  video: HTMLVideoElement,
  timeoutMs: number,
  handlers: AttemptHandlers,
  onCleanup: () => void,
): AttemptLifecycle {
  let cleaned = false;
  let established = false;
  let connectTimer: ReturnType<typeof setTimeout> | null = null;

  const markConnected = () => {
    if (cleaned || established) {
      return;
    }
    established = true;
    if (connectTimer !== null) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
    handlers.onConnected();
  };

  const cleanup = () => {
    if (cleaned) {
      return;
    }
    cleaned = true;
    if (connectTimer !== null) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
    video.removeEventListener('playing', markConnected);
    video.removeEventListener('loadeddata', markConnected);
    onCleanup();
    resetVideoElement(video);
  };

  const fail = () => {
    if (cleaned) {
      return;
    }
    cleanup();
    handlers.onFail();
  };

  connectTimer = setTimeout(fail, timeoutMs);
  video.addEventListener('playing', markConnected);
  video.addEventListener('loadeddata', markConnected);

  return {
    isCleaned: () => cleaned,
    isEstablished: () => established,
    cleanup,
    fail,
  };
}

function closeSocketSafely(ws: WebSocket): void {
  ws.onopen = null;
  ws.onmessage = null;
  ws.onerror = null;
  ws.onclose = null;
  if (
    ws.readyState === WebSocket.OPEN ||
    ws.readyState === WebSocket.CONNECTING
  ) {
    ws.close();
  }
}

function extractVideoSdpMid(
  answerSdp: string,
  pc: RTCPeerConnection,
): string | null {
  const match = /^a=mid:([^\r\n]+)/m.exec(answerSdp);
  if (match?.[1]) {
    const mid = match[1].trim();
    if (mid.length > 0) {
      return mid;
    }
  }
  const transceiverMid =
    typeof pc.getTransceivers === 'function'
      ? pc.getTransceivers()[0]?.mid
      : null;
  return transceiverMid && transceiverMid.length > 0 ? transceiverMid : null;
}

function startWebRtcAttempt(
  video: HTMLVideoElement,
  handlers: AttemptHandlers,
): () => void {
  let disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let remoteDescriptionSet = false;
  let answerSdp = '';
  const pendingCandidates: string[] = [];
  const pc = new RTCPeerConnection({ iceServers: [] });
  const ws = new WebSocket(streamWsUrl());
  const remoteStream = new MediaStream();

  const lifecycle = createAttemptLifecycle(
    video,
    CONNECT_TIMEOUT_MS,
    handlers,
    () => {
      if (disconnectTimer !== null) {
        clearTimeout(disconnectTimer);
        disconnectTimer = null;
      }
      pendingCandidates.length = 0;
      pc.ontrack = null;
      pc.onicecandidate = null;
      pc.onconnectionstatechange = null;
      pc.oniceconnectionstatechange = null;
      try {
        pc.close();
      } catch {
        // Ignore closed peer connection errors.
      }
      closeSocketSafely(ws);
    },
  );

  pc.addTransceiver('video', { direction: 'recvonly' });
  pc.addTransceiver('audio', { direction: 'recvonly' });

  pc.ontrack = (event) => {
    if (lifecycle.isCleaned()) {
      return;
    }
    const stream = event.streams?.[0] ?? remoteStream;
    if (!event.streams?.[0]) {
      remoteStream.addTrack(event.track);
    }
    if (video.srcObject !== stream) {
      video.srcObject = stream;
    }
    void video.play().catch(() => {});
  };

  pc.onicecandidate = (event) => {
    if (
      !lifecycle.isCleaned() &&
      event.candidate?.candidate &&
      ws.readyState === WebSocket.OPEN
    ) {
      ws.send(
        JSON.stringify({
          type: 'webrtc/candidate',
          value: event.candidate.candidate,
        }),
      );
    }
  };

  const handleStateChange = () => {
    if (lifecycle.isCleaned()) {
      return;
    }
    const connState = pc.connectionState;
    const iceState = pc.iceConnectionState;

    if (connState === 'failed' || iceState === 'failed') {
      lifecycle.fail();
      return;
    }

    if (connState === 'disconnected' || iceState === 'disconnected') {
      if (disconnectTimer === null) {
        disconnectTimer = setTimeout(() => {
          if (
            !lifecycle.isCleaned() &&
            (pc.connectionState === 'disconnected' ||
              pc.iceConnectionState === 'disconnected' ||
              pc.connectionState === 'failed' ||
              pc.iceConnectionState === 'failed')
          ) {
            lifecycle.fail();
          }
        }, 2_000);
      }
      return;
    }

    if (disconnectTimer !== null) {
      clearTimeout(disconnectTimer);
      disconnectTimer = null;
    }
  };

  pc.onconnectionstatechange = handleStateChange;
  pc.oniceconnectionstatechange = handleStateChange;

  ws.onopen = async () => {
    try {
      const offer = await pc.createOffer();
      if (lifecycle.isCleaned()) {
        return;
      }
      await pc.setLocalDescription(offer);
      if (lifecycle.isCleaned() || ws.readyState !== WebSocket.OPEN) {
        return;
      }
      ws.send(JSON.stringify({ type: 'webrtc/offer', value: offer.sdp }));
    } catch {
      lifecycle.fail();
    }
  };

  const addIceCandidateSafe = async (candidate: string): Promise<void> => {
    if (lifecycle.isCleaned()) {
      return;
    }
    const sdpMid = extractVideoSdpMid(answerSdp, pc);
    const candidateInit: RTCIceCandidateInit =
      sdpMid !== null
        ? { candidate, sdpMid }
        : { candidate, sdpMLineIndex: 0 };
    try {
      await pc.addIceCandidate(candidateInit);
    } catch {
      // Ignore late or incompatible ICE candidate.
    }
  };

  ws.onmessage = async (event) => {
    if (lifecycle.isCleaned() || typeof event.data !== 'string') {
      return;
    }
    let msg: Go2RtcWsMessage;
    try {
      msg = JSON.parse(event.data) as Go2RtcWsMessage;
    } catch {
      return;
    }

    if (msg.type === 'webrtc/answer' && typeof msg.value === 'string') {
      try {
        answerSdp = msg.value;
        await pc.setRemoteDescription({ type: 'answer', sdp: msg.value });
        if (lifecycle.isCleaned()) {
          return;
        }
        remoteDescriptionSet = true;
        const buffered = pendingCandidates.splice(0);
        for (const candidate of buffered) {
          if (lifecycle.isCleaned()) {
            return;
          }
          await addIceCandidateSafe(candidate);
        }
      } catch {
        lifecycle.fail();
      }
      return;
    }

    if (msg.type === 'webrtc/candidate' && typeof msg.value === 'string' && msg.value) {
      if (!remoteDescriptionSet) {
        pendingCandidates.push(msg.value);
        return;
      }
      await addIceCandidateSafe(msg.value);
      return;
    }

    if (msg.type === 'error') {
      lifecycle.fail();
    }
  };

  ws.onerror = () => {
    if (!lifecycle.isEstablished()) {
      lifecycle.fail();
    }
  };

  ws.onclose = () => {
    if (!lifecycle.isEstablished()) {
      lifecycle.fail();
    }
  };

  return lifecycle.cleanup;
}

function startMseAttempt(
  video: HTMLVideoElement,
  handlers: AttemptHandlers,
): () => void {
  let sourceBuffer: SourceBuffer | null = null;
  let pendingMime: string | null = null;
  const chunkQueue: ArrayBuffer[] = [];

  const ms = new MediaSource();
  const objectUrl = URL.createObjectURL(ms);
  const ws = new WebSocket(streamWsUrl());
  ws.binaryType = 'arraybuffer';

  const onError = () => lifecycle.fail();

  const flushQueue = () => {
    if (
      lifecycle.isCleaned() ||
      !sourceBuffer ||
      sourceBuffer.updating ||
      ms.readyState !== 'open'
    ) {
      return;
    }

    try {
      if (sourceBuffer.buffered.length > 0) {
        const start = sourceBuffer.buffered.start(0);
        const end = sourceBuffer.buffered.end(sourceBuffer.buffered.length - 1);

        if (video.currentTime > 0 && end - video.currentTime > MSE_MAX_LATENCY_SEC) {
          video.currentTime = Math.max(0, end - MSE_LIVE_EDGE_OFFSET_SEC);
        }

        if (end - start > MSE_MAX_BEHIND_SEC) {
          sourceBuffer.remove(start, end - MSE_KEEP_HISTORY_SEC);
          return;
        }
      }

      const next = chunkQueue.shift();
      if (next) {
        sourceBuffer.appendBuffer(next);
      }
    } catch {
      lifecycle.fail();
    }
  };

  const initSourceBuffer = (mime: string) => {
    if (lifecycle.isCleaned() || sourceBuffer || ms.readyState !== 'open') {
      return;
    }
    if (typeof MediaSource.isTypeSupported === 'function' && !MediaSource.isTypeSupported(mime)) {
      lifecycle.fail();
      return;
    }
    try {
      sourceBuffer = ms.addSourceBuffer(mime);
      sourceBuffer.mode = 'segments';
      sourceBuffer.addEventListener('updateend', flushQueue);
      sourceBuffer.addEventListener('error', onError);
      flushQueue();
    } catch {
      lifecycle.fail();
    }
  };

  const handleSourceOpen = () => {
    if (pendingMime) {
      initSourceBuffer(pendingMime);
    }
  };

  const lifecycle = createAttemptLifecycle(
    video,
    CONNECT_TIMEOUT_MS,
    handlers,
    () => {
      video.removeEventListener('error', onError);
      ms.removeEventListener('sourceopen', handleSourceOpen);
      if (sourceBuffer) {
        sourceBuffer.removeEventListener('updateend', flushQueue);
        sourceBuffer.removeEventListener('error', onError);
        sourceBuffer = null;
      }
      chunkQueue.length = 0;
      closeSocketSafely(ws);
      URL.revokeObjectURL(objectUrl);
    },
  );

  video.addEventListener('error', onError);
  ms.addEventListener('sourceopen', handleSourceOpen);

  video.src = objectUrl;
  void video.play().catch(() => {});

  ws.onopen = () => {
    if (!lifecycle.isCleaned()) {
      const codecs = getSupportedMseCodecs();
      ws.send(
        JSON.stringify(
          codecs ? { type: 'mse', value: codecs } : { type: 'mse' },
        ),
      );
    }
  };

  ws.onmessage = async (event) => {
    if (lifecycle.isCleaned()) {
      return;
    }

    if (typeof event.data === 'string') {
      let msg: Go2RtcWsMessage;
      try {
        msg = JSON.parse(event.data) as Go2RtcWsMessage;
      } catch {
        return;
      }

      if (msg.type === 'mse' && typeof msg.value === 'string') {
        pendingMime = msg.value;
        initSourceBuffer(msg.value);
        return;
      }

      if (msg.type === 'error') {
        lifecycle.fail();
      }
      return;
    }

    let buffer: ArrayBuffer | null = null;
    if (event.data instanceof ArrayBuffer) {
      buffer = event.data;
    } else if (event.data instanceof Blob) {
      buffer = await event.data.arrayBuffer();
      if (lifecycle.isCleaned()) {
        return;
      }
    }

    if (buffer) {
      if (chunkQueue.length >= MSE_MAX_QUEUE_CHUNKS) {
        lifecycle.fail();
        return;
      }
      chunkQueue.push(buffer);
      flushQueue();
    }
  };

  ws.onerror = onError;
  ws.onclose = onError;

  return lifecycle.cleanup;
}

function startHlsAttempt(
  video: HTMLVideoElement,
  handlers: AttemptHandlers,
): () => void {
  const onError = () => lifecycle.fail();
  const lifecycle = createAttemptLifecycle(
    video,
    HLS_CONNECT_TIMEOUT_MS,
    handlers,
    () => {
      video.removeEventListener('error', onError);
    },
  );

  video.addEventListener('error', onError);
  video.src = `/api/stream/stream.m3u8?src=${STREAM_SRC}`;
  void video.play().catch(() => {});

  return lifecycle.cleanup;
}
