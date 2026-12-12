# Home Webcam Viewer (`cambot`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a self-hosted, single-container web application that streams a USB webcam (Logitech C930e, extensible to any UVC camera) from a Raspberry Pi 4B via embedded `go2rtc` + `ffmpeg` with on-demand wake/sleep, fail-safe audio, auto-discovered V4L2 controls, persistent snapshots, unattended USB recovery, and a Cinema HUD web UI.

**Architecture:** An npm-workspaces TypeScript monorepo (`shared/`, `server/`, `web/`). The Node.js/Express control plane serves the React/Vite Cinema HUD UI, REST API, `/ws` presence/telemetry hub, and `/api/stream/*` proxy on one HTTP port (`8080`) while supervising a loopback `go2rtc` instance (WebRTC media on port `8555` via host networking) and pluggable camera adapters (`LinuxV4l2Adapter`, `WindowsDshowAdapter`, `MockCameraAdapter`). Video and audio run as decoupled FFmpeg producers so audio errors never interrupt video; state and snapshots persist under `/data`.

**Tech Stack:** TypeScript 5, Node.js 22+/24, Express 4, `ws`, `http-proxy`, React 19, Vite 6, Tailwind CSS 4, Lucide React, Vitest, Supertest, `go2rtc`, `ffmpeg`, `v4l-utils`, `uhubctl`, Docker multi-arch (`linux/arm64`, `linux/amd64`), GitHub Actions → GHCR.

**Spec:** `docs/superpowers/specs/2026-12-11-cambot-design.md`

## Global Constraints

- Target runtime: Raspberry Pi 4B Rev 1.4 (`aarch64`, Debian 11 bullseye, `/dev/video11` `h264_v4l2m2m`, VL805 hub `1-1`, static IP `192.168.1.100`) deployed via Portainer with `network_mode: host`, `restart: unless-stopped`, `privileged: true`, and `/data` volume.
- Windows dev runs natively (Node.js + Windows `ffmpeg` DirectShow + `.tools/go2rtc.exe`); PowerShell commands must invoke `npm.cmd` / `npx.cmd` when execution policy restricts `.ps1` shims.
- Plain HTTP compatibility (`http://192.168.1.100:8080` over UDR7 Teleport VPN): zero reliance on HTTPS-only browser APIs (use `<a download>` for snapshots, receive-only WebRTC + MSE/HLS/MJPEG fallback, no `.local` mDNS requirement).
- Defaults pinned by spec: `PORT=8080`, `WEBRTC_PORT=8555`, `GO2RTC_PORT=1984`, `SLEEP_GRACE_SECONDS=20`, `VIEWER_IDLE_TIMEOUT_MINUTES=30`, `MAX_SNAPSHOTS=100`, `MAX_SNAPSHOT_MB=500`, `ALLOW_USB_POWER_CYCLE=false` (true in Pi `docker-compose.yml`), `ACCESS_PIN` unset (disabled).
- All 6 camera states must be represented cleanly: `sleeping`, `waking`, `live`, `off`, `recovering`, `error`.
- Video pane must never be covered by Controls or Snapshots drawers (reflow beside video on desktop, below 16:9 video on mobile portrait); HUD overlays auto-hide after 3s idle when no panel is open.

## Review Focus

1. **Corrupt or truncated `/data/state.json` after unexpected Pi power loss:** `StateStore.load()` must fall back cleanly to defaults without throwing, and all saves must use atomic temp-file write + rename (tested in Task 2).
2. **USB webcam re-enumeration (`/dev/video2+`) alongside Pi 4 `/dev/video10..31` platform codecs, or unplugged camera:** `deviceDiscovery` must filter out `bcm2835-*` and `rpivid` devices, select the re-enumerated USB capture node, and return `null` cleanly without crashing when no USB camera is present (tested in Task 3 & Task 5).
3. **Multi-viewer handoff, quick refresh within 20s grace window, and one viewer idling out while another stays active:** Leaving/idling a viewer while `activeViewers >= 1` must never start the sleep timer; returning within 20s must cancel sleep without restarting capture (tested in Task 5).
4. **Audio device missing, busy (`EBUSY`), or crashing mid-stream:** Video must start and stay `live` uninterrupted while `audioStatus` moves to `'unavailable'` after 2 retries, and audio errors must never trigger video restart or USB recovery (tested in Task 5).
5. **Unsafe snapshot IDs (`../etc/passwd`) and `/api/stream/*` requests while `cameraOff` is true:** `SnapshotStore` must reject non-safe IDs, and stream proxy routes must return `409` without waking or proxying when `cameraOff` is active (tested in Task 2 & Task 6).

---

## File Map

- Root: `.gitignore`, `package.json`, `tsconfig.base.json`, `Dockerfile`, `docker-compose.yml`, `.github/workflows/docker-publish.yml`, `scripts/setup-dev.mjs`, `README.md`
- `shared/src/types.ts` — Shared domain types, presets, and WS/REST contracts.
- `server/src/config.ts` — Typed environment configuration loader.
- `server/src/state/stateStore.ts` — Atomic persistence for `cameraOff`, `preset`, and per-camera `controls`.
- `server/src/state/snapshotStore.ts` — JPEG storage, dimension parser, and retention pruning.
- `server/src/media/v4l2Controls.ts` — `v4l2-ctl` output parsers, grouping, and dependency-ordered replay planner.
- `server/src/media/deviceDiscovery.ts` — Linux V4L2/ALSA and Windows DirectShow device discovery parsers.
- `server/src/media/go2rtcManager.ts` — `go2rtc` config, supervision, stream API, stats, and snapshot grab.
- `server/src/media/cameraAdapters.ts` — `CameraAdapter` interface + Linux V4L2, Windows DirectShow, and Mock adapters.
- `server/src/lifecycle/presenceManager.ts` — Viewer visibility/idle tracking and WS ping eviction.
- `server/src/lifecycle/cameraController.ts` — State machine, timers, fail-safe audio, control replay, and 3-tier watchdog recovery.
- `server/src/telemetry/hostTelemetry.ts` — CPU, Pi thermal zone temperature, RAM, and uptime sampling.
- `server/src/http/app.ts` & `server/src/index.ts` — Express REST API, `/ws` hub, `/api/stream/*` HTTP/WS proxy, PIN gate, and bootstrap.
- `web/src/hooks/useCambotSocket.ts` — WS sync, Page Visibility, and 30-min viewer idle timer.
- `web/src/player/StreamPlayer.tsx` — WebRTC → MSE/HLS → MJPEG player with muted autoplay and transport reporting.
- `web/src/components/HudOverlays.tsx`, `StateOverlay.tsx`, `SideDeck.tsx`, `SnapshotModal.tsx`, `PinGate.tsx`, `web/src/App.tsx` — Cinema HUD interface.

---

### Task 1: Monorepo Scaffold, Shared Types & Config Loader

**Files:**
- Create: `.gitignore`
- Create: `package.json`
- Create: `tsconfig.base.json`
- Create: `shared/package.json`
- Create: `shared/tsconfig.json`
- Create: `shared/src/types.ts`
- Create: `server/package.json`
- Create: `server/tsconfig.json`
- Create: `server/vitest.config.ts`
- Create: `server/src/config.ts`
- Test: `server/src/__tests__/config.test.ts`

**Interfaces:**
- Consumes: None
- Produces:
  - `@cambot/shared` exports: `CameraState`, `QualityPreset`, `PRESET_CONFIGS`, `AudioStatus`, `StreamTransport`, `ControlGroup`, `CameraControl`, `SnapshotRecord`, `HostTelemetry`, `SystemStatusPayload`, `ClientWsMessage`, `ServerWsMessage`
  - `loadConfig(env?: NodeJS.ProcessEnv): AppConfig` in `server/src/config.ts`

- [ ] **Step 1: Scaffold workspace config files and `.gitignore`**

Create `.gitignore` (excluding `node_modules/`, `dist/`, `.superpowers/`, `.tools/`, `data/`, `*.log`), root `package.json` with npm workspaces `["shared", "server", "web"]` and scripts (`dev`, `build`, `test`, `setup:dev`), `tsconfig.base.json` (`target: "ES2022"`, `module: "NodeNext"`, `moduleResolution: "NodeNext"`, `strict: true`), `shared/package.json`, `server/package.json` (deps: `express`, `ws`, `http-proxy`, `zod`; devDeps: `typescript`, `tsx`, `vitest`, `supertest`, `@types/*`), and `server/vitest.config.ts`. Run `npm.cmd install`.

- [ ] **Step 2: Define shared domain contracts in `shared/src/types.ts`**

Export exact union types and interfaces:
- `CameraState = 'sleeping' | 'waking' | 'live' | 'off' | 'recovering' | 'error'`
- `QualityPreset = 'low' | 'balanced' | 'crisp'` and `PRESET_CONFIGS` (`low`: 854×480 @ 15fps 800k, `balanced`: 1280×720 @ 30fps 2000k, `crisp`: 1920×1080 @ 30fps 4000k)
- `AudioStatus = 'active' | 'unavailable' | 'disabled'`
- `StreamTransport = 'webrtc' | 'mse' | 'hls' | 'mjpeg'`
- `ControlGroup = 'framing' | 'focus' | 'image' | 'other'`
- `CameraControl`, `SnapshotRecord`, `HostTelemetry`, `SystemStatusPayload`
- `ClientWsMessage` (`hello`, `visibility`, `activity`, `wake`, `pong`) and `ServerWsMessage` (`status`, `controls`, `snapshots`, `telemetry`, `snapshotCreated`, `error`)

- [ ] **Step 3: Write the failing test in `server/src/__tests__/config.test.ts`**

```ts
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
});
```

- [ ] **Step 4: Run test to verify it fails**

Run: `npm.cmd test --workspace=server -- src/__tests__/config.test.ts`
Expected: FAIL because `../config.js` does not exist.

- [ ] **Step 5: Implement `loadConfig(env?: NodeJS.ProcessEnv): AppConfig` in `server/src/config.ts`**

Parse all spec env vars with `zod` or clean helpers, resolving `dataDir` (default `./data`), `ffmpegPath` (default `ffmpeg`), `go2rtcPath` (auto-checking `.tools/go2rtc(.exe)` then `go2rtc`), `cameraMode` (`'auto' | 'linux' | 'windows' | 'mock'`), `hostIp`, `cameraDeviceMatch`, `audioDeviceMatch`, `cameraName`, `audioName`.

- [ ] **Step 6: Run test and build shared package**

Run: `npm.cmd run build --workspace=shared; npm.cmd test --workspace=server -- src/__tests__/config.test.ts`
Expected: PASS (2 tests passed).

- [ ] **Step 7: Commit**

```powershell
git add .gitignore package.json package-lock.json tsconfig.base.json shared server/package.json server/tsconfig.json server/vitest.config.ts server/src/config.ts server/src/__tests__/config.test.ts
git commit -m "chore: scaffold monorepo, shared types, and server config"
```

---

### Task 2: Persistent State Store & Snapshot Store

**Files:**
- Create: `server/src/state/stateStore.ts`
- Create: `server/src/state/snapshotStore.ts`
- Test: `server/src/__tests__/stateStore.test.ts`
- Test: `server/src/__tests__/snapshotStore.test.ts`

**Interfaces:**
- Consumes: `QualityPreset`, `SnapshotRecord` from `@cambot/shared`
- Produces:
  - `PersistedState = { cameraOff: boolean; preset: QualityPreset; controlsByCamera: Record<string, Record<string, number>> }`
  - `StateStore` (`load()`, `get()`, `setCameraOff(off)`, `setPreset(preset)`, `setCameraControl(cameraKey, ctrlId, value)`, `clearCameraControls(cameraKey)`)
  - `SnapshotStore` (`init()`, `save(jpeg: Buffer)`, `list()`, `get(id)`, `getFilePath(id)`, `delete(id)`)

- [ ] **Step 1: Write failing tests for `StateStore` (including Review Focus #1: corrupt JSON recovery & atomic writes)**

In `server/src/__tests__/stateStore.test.ts`, assert:
- Fresh directory returns `{ cameraOff: false, preset: 'balanced', controlsByCamera: {} }`.
- Persisting `cameraOff`, `preset`, and per-camera control overrides survives a fresh `StateStore` instance reload; `clearCameraControls('cam-a')` removes only `'cam-a'` without touching `'cam-b'`.
- Corrupt/truncated `state.json` (`"{broken"`) does not throw on `load()` and falls back cleanly to defaults.

- [ ] **Step 2: Write failing tests for `SnapshotStore` (including Review Focus #5: unsafe ID rejection & oldest-first pruning)**

In `server/src/__tests__/snapshotStore.test.ts`, use a minimal valid JPEG buffer with a SOF0 header (e.g., 640×360) and assert:
- `save(buf)` writes a `.jpg` file, extracts `width: 640`, `height: 360`, `sizeBytes: buf.length`, and returns it first in `list()` (newest first).
- Exceeding `maxSnapshots: 3` automatically deletes the oldest snapshot file from disk and metadata list.
- Exceeding `maxBytes` prunes oldest snapshots until total size is within cap (always keeping the newly captured snapshot if it alone fits).
- `get('../etc/passwd')`, `getFilePath('..\\secret')`, and `delete('a/b')` return `null` / `false` and never access paths outside the snapshots directory.
- `delete(id)` removes both file and index entry.

- [ ] **Step 3: Run tests to verify they fail**

Run: `npm.cmd test --workspace=server -- src/__tests__/stateStore.test.ts src/__tests__/snapshotStore.test.ts`
Expected: FAIL with missing module errors.

- [ ] **Step 4: Implement `StateStore` in `server/src/state/stateStore.ts`**

Store JSON at `<dataDir>/state.json`. Write via `<dataDir>/state.json.<pid>.<rand>.tmp` + `fs.rename` (atomic replace; on Windows handle transient EPERM/EXDEV fallback safely). Serialize writes with an internal promise queue so concurrent slider tweaks never race.

- [ ] **Step 5: Implement `SnapshotStore` in `server/src/state/snapshotStore.ts`**

Store JPEGs under `<dataDir>/snapshots/` with strict regex ID validation `/^[a-zA-Z0-9_-]{8,64}$/`. Parse JPEG SOF0/SOF2 markers in a small pure helper `parseJpegDimensions(buf)` (fallback `{ width: 0, height: 0 }` if absent). Maintain `<dataDir>/snapshots/index.json` (rebuilding from `.jpg` files on `init()` if missing/corrupt) and prune oldest-first on every `save()`.

- [ ] **Step 6: Run tests to verify they pass**

Run: `npm.cmd test --workspace=server -- src/__tests__/stateStore.test.ts src/__tests__/snapshotStore.test.ts`
Expected: PASS.

- [ ] **Step 7: Commit**

```powershell
git add server/src/state server/src/__tests__/stateStore.test.ts server/src/__tests__/snapshotStore.test.ts
git commit -m "feat: add atomic state store and pruned snapshot store"
```

---

### Task 3: V4L2 Control Parser, Device Discovery & Host Telemetry

**Files:**
- Create: `server/src/media/v4l2Controls.ts`
- Create: `server/src/media/deviceDiscovery.ts`
- Create: `server/src/telemetry/hostTelemetry.ts`
- Test: `server/src/__tests__/v4l2Controls.test.ts`
- Test: `server/src/__tests__/deviceDiscovery.test.ts`
- Test: `server/src/__tests__/hostTelemetry.test.ts`

**Interfaces:**
- Consumes: `CameraControl`, `ControlGroup`, `HostTelemetry`, `QualityPreset`, `PRESET_CONFIGS` from `@cambot/shared`
- Produces:
  - `parseV4l2Controls(raw: string): CameraControl[]`
  - `parseV4l2MjpegModes(raw: string): Array<{ width: number; height: number; fps: number[] }>`
  - `pickBestMode(modes, preset: QualityPreset): { width: number; height: number; fps: number }`
  - `orderControlsForReplay(controls: CameraControl[], saved: Record<string, number>): Array<{ id: string; value: number }>`
  - `parseV4l2DeviceList(raw: string, match?: string): { devicePath: string; name: string } | null`
  - `parseAlsaCaptureList(raw: string, match?: string): { alsaDevice: string; name: string } | null`
  - `parseDshowDeviceList(raw: string, videoMatch?: string, audioMatch?: string): { videoName: string | null; audioName: string | null }`
  - `HostTelemetrySampler` (`sample(): Promise<HostTelemetry>`)

- [ ] **Step 1: Write failing tests in `v4l2Controls.test.ts`, `deviceDiscovery.test.ts`, and `hostTelemetry.test.ts`**

Test assertions to pin:
- `parseV4l2Controls`: parses real Logitech C930e `v4l2-ctl --list-ctrls-menus` output (User Controls + Camera Controls, `int`, `bool`, `menu` with numbered menu options, `flags=inactive`, skips `read-only` controls), groups `zoom_absolute`/`pan_absolute`/`tilt_absolute` under `'framing'`, `focus_*` under `'focus'`, exposure/brightness/white-balance under `'image'`, and unknown writable controls under `'other'`.
- `orderControlsForReplay`: places `auto_exposure`, `focus_automatic_continuous`, and `white_balance_automatic` BEFORE `exposure_time_absolute`, `focus_absolute`, and `white_balance_temperature`; drops control IDs not present in the connected camera's control list and clamps values within `[min, max]`.
- `pickBestMode`: selects exact 1280×720@30 for `balanced` when present, nearest 16:9 MJPEG mode (e.g. 800×448@15 or 864×480@15) for `low` when exact 854×480 is absent.
- `parseV4l2DeviceList` (**Review Focus #2**): given Pi 4 `v4l2-ctl --list-devices` containing `bcm2835-codec-decode` (`/dev/video10..31`), `bcm2835-isp`, `rpivid`, AND `Logitech Webcam C930e` on `/dev/video2` + `/dev/video3` (re-enumerated!), returns `{ devicePath: '/dev/video2', name: 'Logitech Webcam C930e' }`; returns `null` when only Pi platform devices exist.
- `parseAlsaCaptureList`: parses `arecord -l` output and returns `plughw:<card>,<dev>` for USB webcam mic (`C930e` / `USB`), ignoring non-USB cards; returns `null` if none found.
- `parseDshowDeviceList`: parses Windows FFmpeg `-list_devices true -f dshow -i dummy` output, auto-matching `"Logitech Webcam C930e"` (or first device) for both video and audio.
- `HostTelemetrySampler`: parses mocked `/sys/class/thermal/thermal_zone0/temp` (`"48215\n"` → `48.2`), returns `cpuTempC: null` when thermal file is missing (Windows), and reports finite `cpuPercent`, `memUsedMb`, `memTotalMb`, `hostUptimeSec`, `appUptimeSec`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm.cmd test --workspace=server -- src/__tests__/v4l2Controls.test.ts src/__tests__/deviceDiscovery.test.ts src/__tests__/hostTelemetry.test.ts`
Expected: FAIL with missing module errors.

- [ ] **Step 3: Implement `v4l2Controls.ts`, `deviceDiscovery.ts`, and `hostTelemetry.ts`**

Keep all parsers pure and side-effect-free, with thin async exec wrappers (`discoverLinuxVideoDevice`, `discoverLinuxAudioDevice`, `discoverWindowsDshowDevices`, `readLinuxV4l2Controls`, `setLinuxV4l2Control`) alongside them. Use `execFile` (never shell string interpolation) for every external command (`v4l2-ctl`, `arecord`, `ffmpeg`).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm.cmd test --workspace=server -- src/__tests__/v4l2Controls.test.ts src/__tests__/deviceDiscovery.test.ts src/__tests__/hostTelemetry.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add server/src/media/v4l2Controls.ts server/src/media/deviceDiscovery.ts server/src/telemetry/hostTelemetry.ts server/src/__tests__/v4l2Controls.test.ts server/src/__tests__/deviceDiscovery.test.ts server/src/__tests__/hostTelemetry.test.ts
git commit -m "feat: add V4L2 parsers, dynamic device discovery, and host telemetry"
```

---

### Task 4: `go2rtc` Manager & Pluggable Camera Adapters

**Files:**
- Create: `server/src/media/go2rtcManager.ts`
- Create: `server/src/media/cameraAdapters.ts`
- Test: `server/src/__tests__/go2rtcManager.test.ts`
- Test: `server/src/__tests__/cameraAdapters.test.ts`

**Interfaces:**
- Consumes: `AppConfig` (`server/src/config.ts`), parsers from Task 3, `@cambot/shared` types
- Produces:
  - `Go2RtcManager` (`start()`, `stop()`, `setStreamSources(streamName, sources[])`, `deleteStream(streamName)`, `getStreamStats(streamName): Promise<{ active: boolean; videoBytes: number; audioBytes: number; producerCount: number }>`, `grabSnapshotJpeg(streamName): Promise<Buffer>`, `getBaseUrl(): string`)
  - `CameraSessionInfo = { cameraKey: string; cameraName: string; videoSource: string; audioSource: string | null; resolution: string; fps: number; controlsSupported: boolean }`
  - `CameraAdapter` interface (`prepareSession(preset: QualityPreset, opts?: { preferSoftwareEncode?: boolean }): Promise<CameraSessionInfo | null>`, `getControls(): Promise<CameraControl[]>`, `setControl(id: string, value: number): Promise<CameraControl[]>`, `resetControlsToDefaults(): Promise<CameraControl[]>`, `resetUsbDevice(): Promise<boolean>`, `powerCycleUsbHub(): Promise<boolean>`)
  - `createCameraAdapter(config: AppConfig): CameraAdapter` (`LinuxV4l2Adapter`, `WindowsDshowAdapter`, `MockCameraAdapter`)

- [ ] **Step 1: Write failing tests in `go2rtcManager.test.ts` and `cameraAdapters.test.ts`**

Test assertions to pin:
- `buildGo2RtcConfig(config)`: generates valid YAML binding `api.listen: 127.0.0.1:<go2rtcPort>`, `webrtc.listen: :<webrtcPort>`, and `webrtc.candidates` including `<hostIp>:<webrtcPort>` when `hostIp` is set.
- `Go2RtcManager`: calls `PUT /api/streams?src=...&name=cambot` (supporting multiple `src` query params for decoupled video + audio sources!), `DELETE /api/streams?src=cambot`, parses `GET /api/streams` producer `receivers` / `medias` byte counters separately into `{ active, videoBytes, audioBytes, producerCount }`, and fetches JPEG bytes from `GET /api/frame.jpeg?src=cambot`.
- `LinuxV4l2Adapter`: constructs decoupled `exec:ffmpeg ...` video source string using `h264_v4l2m2m` (and switches to `libx264` fallback source string when `preferSoftwareEncode: true`) AND a separate `exec:ffmpeg ...` ALSA Opus audio source string; returns `audioSource: null` if no ALSA card is discovered.
- `WindowsDshowAdapter`: constructs decoupled `dshow` video (`libx264`) and audio (`libopus`) FFmpeg source strings using discovered device names.
- `MockCameraAdapter`: returns a live `testsrc2` FFmpeg video source + optional sine audio source, supports reading/setting/resetting simulated UVC controls (updating `inactive` flags on `focus_absolute` when `focus_automatic_continuous` toggles!), and exposes `injectFault('video-stall' | 'audio-fail' | 'clear')`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm.cmd test --workspace=server -- src/__tests__/go2rtcManager.test.ts src/__tests__/cameraAdapters.test.ts`
Expected: FAIL with missing module errors.

- [ ] **Step 3: Implement `go2rtcManager.ts` and `cameraAdapters.ts`**

Key design notes:
- Use `go2rtc`'s `exec:ffmpeg ...` source format (with `#video=h264` or raw RTSP/MPEG-TS/Nut stdout to `go2rtc`) — specifically `exec:ffmpeg -hide_banner -loglevel warning ... -f rtsp {output}` (go2rtc's built-in `{output}` placeholder natively pipes FFmpeg stdout into go2rtc with zero intermediate sockets and works identically on Linux and Windows!).
- For decoupled audio: register video as the primary source on stream `cambot` and audio on an independent source/stream (e.g., `cambot` composed from `videoSrc` + optional `audioSrc` via `setStreamSources('cambot', [videoSrc, audioSrc])`, OR if audio fails probe/runtime, re-register `cambot` with `[videoSrc]` only — wait: let's verify! In `go2rtc`, a stream with two `src` entries runs each producer independently; if one producer exits, `go2rtc` keeps the other producer streaming!). Also verify `getStreamStats()` inspects video producer bytes separately from audio producer bytes so audio failure never fools the video stall watchdog.
- In `LinuxV4l2Adapter.resetUsbDevice()`, resolve the sysfs USB bus/dev number from `/sys/class/video4linux/<dev>/device` and run `usbreset <bus>/<dev>` (falling back cleanly to `false` if unavailable). In `powerCycleUsbHub()`, run `uhubctl -l 1-1 -a cycle -d 3` only when `config.allowUsbPowerCycle === true`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm.cmd test --workspace=server -- src/__tests__/go2rtcManager.test.ts src/__tests__/cameraAdapters.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add server/src/media/go2rtcManager.ts server/src/media/cameraAdapters.ts server/src/__tests__/go2rtcManager.test.ts server/src/__tests__/cameraAdapters.test.ts
git commit -m "feat: add go2rtc manager and Linux/Windows/Mock camera adapters"
```

---

### Task 5: Viewer Presence Manager & Camera Lifecycle Controller

**Files:**
- Create: `server/src/lifecycle/presenceManager.ts`
- Create: `server/src/lifecycle/cameraController.ts`
- Test: `server/src/__tests__/presenceManager.test.ts`
- Test: `server/src/__tests__/cameraController.test.ts`

**Interfaces:**
- Consumes: `AppConfig`, `StateStore`, `Go2RtcManager`, `CameraAdapter`, `@cambot/shared` types
- Produces:
  - `PresenceManager` (`addViewer(id)`, `removeViewer(id)`, `setVisibility(id, visible)`, `setActivity(id, active)`, `markPong(id)`, `evictStale(nowMs)`, `getActiveCount()`, `getTotalCount()`, events: `'activeCountChanged'`)
  - `CameraController` (`init()`, `shutdown()`, `getStatus()`, `getControls()`, `onActiveViewersChanged(count)`, `setCameraOff(off)`, `setPreset(preset)`, `setControl(id, value)`, `resetControlsToDefaults()`, `manualReset()`, `captureSnapshot(): Promise<Buffer>`, `setFaultInjection?(mode)`, events: `'statusChanged'`, `'controlsChanged'`)

- [ ] **Step 1: Write failing tests in `presenceManager.test.ts` and `cameraController.test.ts`**

Using Vitest fake timers (`vi.useFakeTimers()`) and mocked `Go2RtcManager` + `CameraAdapter`, pin ALL lifecycle & Review Focus behaviors:
- **PresenceManager:**
  - Counts only viewers where `visible === true && active === true`.
  - Evicts viewers whose `lastPongAt` is >25s old and decrements `activeViewers`.
- **Wake, sleep grace & multi-viewer handoff (Review Focus #3):**
  - `activeViewers: 0 → 1` transitions `sleeping → waking → live` and calls `go2rtc.setStreamSources`.
  - `activeViewers: 2 → 1` (second viewer closes or goes `idle`) keeps camera `live` with zero sleep timer started.
  - `activeViewers: 1 → 0` starts the 20s grace timer; if `activeViewers` returns to `1` at `t=15s`, sleep is cancelled and `deleteStream` is never called.
  - If `activeViewers` stays `0` past `t=20s`, `deleteStream` is called and state returns to `sleeping`.
- **Camera Off override & persistence:**
  - `setCameraOff(true)` immediately stops stream, cancels grace/recovery timers, persists `cameraOff: true`, and refuses wake when `activeViewers` increases.
  - Reloading a fresh `CameraController` with persisted `cameraOff: true` boots directly into `off`.
  - `setCameraOff(false)` persists `cameraOff: false` and transitions to `waking → live` if `activeViewers > 0`, else `sleeping`.
- **Persisted preset & dependency-ordered control replay:**
  - On wake and after recovery, applies saved controls for `session.cameraKey` in dependency order (`auto_*` before manual sliders) and skips unsupported IDs.
  - `resetControlsToDefaults()` resets hardware controls and clears persisted overrides for that camera.
  - `setPreset('low')` persists `'low'` and restarts stream cleanly when `live`.
- **Decoupled fail-safe audio (Review Focus #4):**
  - When audio producer reports `audioBytes === 0` / fails while `videoBytes` keeps advancing, audio retries up to 2 times, then drops the audio source and sets `audioStatus: 'unavailable'` while state stays `live` and video is NEVER torn down or USB-reset.
- **Unplugged camera & 3-tier watchdog recovery (Review Focus #2):**
  - When `videoBytes` stalls for 12s while `live`, watchdog escalates: Tier 1 pipeline restart (2 tries) → Tier 2 `resetUsbDevice()` → Tier 3 `powerCycleUsbHub()` (only when `allowUsbPowerCycle` is true) → `error` state with exponential backoff `30s → 60s → 300s`.
  - When `prepareSession()` returns `null` (camera unplugged), controller transitions cleanly through `recovering` → `error` with message `"No USB camera detected"` without unhandled rejection.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm.cmd test --workspace=server -- src/__tests__/presenceManager.test.ts src/__tests__/cameraController.test.ts`
Expected: FAIL with missing module errors.

- [ ] **Step 3: Implement `PresenceManager` and `CameraController`**

Ensure all state transitions emit `'statusChanged'`, guard concurrent transitions with a serialized operation lock (so a rapid Camera Off click during Waking or Recovery never races), and clear all timers on `shutdown()`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm.cmd test --workspace=server -- src/__tests__/presenceManager.test.ts src/__tests__/cameraController.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add server/src/lifecycle server/src/__tests__/presenceManager.test.ts server/src/__tests__/cameraController.test.ts
git commit -m "feat: add viewer presence manager and camera lifecycle controller"
```

---

### Task 6: HTTP API, WebSocket Hub, Stream Proxy & Optional PIN Gate

**Files:**
- Create: `server/src/http/app.ts`
- Create: `server/src/index.ts`
- Test: `server/src/__tests__/httpApp.test.ts`

**Interfaces:**
- Consumes: `AppConfig`, `CameraController`, `PresenceManager`, `SnapshotStore`, `Go2RtcManager`, `HostTelemetrySampler`, `@cambot/shared` types
- Produces:
  - `createServerApp(deps): { app: Express; server: http.Server; close(): Promise<void> }`
  - Runnable entry point `server/src/index.ts` (loads config, starts stores, `go2rtc`, `CameraController`, HTTP/WS server on `PORT`, handles `SIGINT`/`SIGTERM`).

- [ ] **Step 1: Write failing tests in `server/src/__tests__/httpApp.test.ts`**

Using `supertest` and `ws` against `createServerApp` with mocked `Go2RtcManager` + `MockCameraAdapter`:
- `GET /api/health` returns `200 { ok: true, state }`.
- `GET /api/status` returns full `SystemStatusPayload` including `state`, `activeViewers`, `preset`, `audioStatus`, `cameraOff`.
- `POST /api/camera/off` with `{ off: true }` flips state to `'off'`; subsequent `GET /api/stream/stream.mjpeg` returns `409` (**Review Focus #5** — never proxies or wakes while Camera Off).
- `POST /api/snapshots` when `live` saves JPEG, returns `201` with `SnapshotRecord`; `GET /api/snapshots/:id/download` sets `Content-Disposition: attachment; filename="..."` and returns JPEG bytes; `GET /api/snapshots/..%2Fsecret` returns `400` or `404`; `DELETE /api/snapshots/:id` returns `204`.
- `POST /api/camera/preset` validates `'low' | 'balanced' | 'crisp'` (rejects invalid preset with `400`).
- `POST /api/camera/controls` applies `{ id, value }` and returns updated control list.
- WebSocket `/ws`: connecting sends initial `status`, `controls`, `snapshots`, `telemetry`; sending `{ type: 'visibility', visible: true }` + `{ type: 'activity', active: true }` wakes camera and broadcasts `status`; closing socket removes viewer.
- Optional `ACCESS_PIN`: when configured, `GET /api/status` returns `401` without cookie, `POST /api/auth/login` with valid PIN sets `HttpOnly; SameSite=Lax` cookie (no `Secure` flag so plain HTTP works!), and subsequent `GET /api/status` returns `200`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm.cmd test --workspace=server -- src/__tests__/httpApp.test.ts`
Expected: FAIL because `../http/app.js` does not exist.

- [ ] **Step 3: Implement `server/src/http/app.ts` and `server/src/index.ts`**

Key wiring:
- Attach two WebSocket upgrade handlers on the single `http.Server`:
  - `/ws` → handled by `WebSocketServer({ noServer: true })` (presence, 10s ping/25s eviction, 3s telemetry broadcast, state/control/snapshot events).
  - `/api/stream/*` → HTTP + WS proxy (`http-proxy`) stripping `/api/stream` prefix to `127.0.0.1:<GO2RTC_PORT>/api/*`, gated by PIN (if set) and rejecting with `409` when `cameraOff` is true.
- Serve static production frontend from `web/dist` when present (SPA fallback to `index.html` for non-`/api` routes).
- Expose `POST /api/dev/fault` only when `config.cameraMode === 'mock'`.
- Log clean, structured lifecycle & error lines to stdout/stderr for Portainer.

- [ ] **Step 4: Run all server tests**

Run: `npm.cmd test --workspace=server`
Expected: PASS (all server test suites green).

- [ ] **Step 5: Commit**

```powershell
git add server/src/http server/src/index.ts server/src/__tests__/httpApp.test.ts
git commit -m "feat: add Express API, WebSocket hub, stream proxy, and server entrypoint"
```

---

### Task 7: Cinema HUD Web App — Scaffold, Socket/Idle Hook & Multi-Transport Stream Player

**Files:**
- Create: `web/package.json`
- Create: `web/tsconfig.json`
- Create: `web/vite.config.ts`
- Create: `web/index.html`
- Create: `web/src/index.css`
- Create: `web/src/lib/api.ts`
- Create: `web/src/hooks/useCambotSocket.ts`
- Create: `web/src/player/StreamPlayer.tsx`
- Test: `web/src/__tests__/useCambotSocket.test.ts`
- Test: `web/src/__tests__/transportFallback.test.ts`

**Interfaces:**
- Consumes: `@cambot/shared` types, backend `/api/*`, `/ws`, `/api/stream/*`
- Produces:
  - `useCambotSocket()` returning `{ connected, authRequired, status, controls, snapshots, telemetry, isViewerIdle, wakeFromIdle, actions }`
  - `selectFallbackOrder(capabilities): StreamTransport[]` (pure helper: `['webrtc', 'mse', 'mjpeg']` on desktop/Android; `['webrtc', 'hls', 'mjpeg']` when `MediaSource` unavailable such as iOS Safari)
  - `<StreamPlayer active={boolean} muted={boolean} onTransportChange={...} onVideoMetrics={...} />`

- [ ] **Step 1: Scaffold `web/` with React 19, Vite 6, Tailwind CSS 4, Lucide React, and Vitest**

Configure `web/vite.config.ts` to proxy `/api` and `/ws` (with `ws: true`) to `http://127.0.0.1:8080` during local dev, and set up Vitest (`jsdom` environment). Install dependencies with `npm.cmd install`.

- [ ] **Step 2: Write failing tests in `useCambotSocket.test.ts` and `transportFallback.test.ts`**

Test assertions to pin:
- `selectFallbackOrder`: returns `['webrtc', 'mse', 'mjpeg']` when `hasWebRTC && hasMSE`, `['webrtc', 'hls', 'mjpeg']` when `hasWebRTC && !hasMSE && hasNativeHls`, and `['mjpeg']` when neither WebRTC nor MSE/HLS is supported.
- Idle timer helper (`createIdleTracker` used by `useCambotSocket`): fires `onIdle()` after `timeoutMinutes * 60_000` ms of inactivity; resets timer on pointer/keyboard/touch activity; `wake()` clears idle state and resumes timer; `timeoutMinutes === 0` never triggers idle.

- [ ] **Step 3: Run web tests to verify they fail**

Run: `npm.cmd test --workspace=web`
Expected: FAIL with missing modules.

- [ ] **Step 4: Implement `web/src/lib/api.ts`, `web/src/hooks/useCambotSocket.ts`, and `web/src/player/StreamPlayer.tsx`**

Key details:
- `StreamPlayer` implements `go2rtc`'s lightweight WebRTC WS signaling protocol (`/api/stream/ws?src=cambot` with `{ type: 'webrtc/offer', value: sdp }` / `{ type: 'webrtc/candidate', value }` using receive-only video+audio transceivers), with a **4-second connect timeout** that automatically advances to the next transport in `selectFallbackOrder(...)`:
  - **MSE:** connects `/api/stream/ws?src=cambot` sending `{ type: 'mse' }` and appends binary fMP4 segments into `MediaSource` `SourceBuffer`.
  - **HLS:** sets `<video src="/api/stream/stream.m3u8?src=cambot">` (native iOS Safari HLS).
  - **MJPEG:** renders `<img src="/api/stream/stream.mjpeg?src=cambot">` full-bleed (`object-contain`).
- Video always starts `muted` + `playsInline` + `autoPlay` so mobile & desktop browsers never block playback; toggling `muted` unmutes the live `<video>` element directly (disabled with tooltip in MJPEG mode).
- Measure real playback FPS and dimensions (`videoWidth`×`videoHeight`) via `requestVideoFrameCallback` (fallback to `video.videoWidth/Height`) for the top-left HUD pill.

- [ ] **Step 5: Run web tests to verify they pass**

Run: `npm.cmd test --workspace=web`
Expected: PASS.

- [ ] **Step 6: Commit**

```powershell
git add web/package.json web/tsconfig.json web/vite.config.ts web/index.html web/src/index.css web/src/lib web/src/hooks web/src/player web/src/__tests__ package-lock.json
git commit -m "feat: scaffold web app with WS presence/idle hook and multi-transport player"
```

---

### Task 8: Cinema HUD Web App — Reflowing Side Deck, Dynamic Controls, Snapshots & States

**Files:**
- Create: `web/src/components/HudOverlays.tsx`
- Create: `web/src/components/StateOverlay.tsx`
- Create: `web/src/components/SideDeck.tsx`
- Create: `web/src/components/SnapshotModal.tsx`
- Create: `web/src/components/PinGate.tsx`
- Create: `web/src/App.tsx`
- Create: `web/src/main.tsx`
- Test: `web/src/__tests__/uiComponents.test.tsx`

**Interfaces:**
- Consumes: `useCambotSocket`, `StreamPlayer`, `@cambot/shared` types
- Produces: Complete responsive Cinema HUD SPA building cleanly via `npm.cmd run build --workspace=web`

- [ ] **Step 1: Write failing component tests in `web/src/__tests__/uiComponents.test.tsx`**

Using `@testing-library/react`, assert:
- `StateOverlay` renders distinct UI and primary actions for `sleeping`/idle (`Wake Camera` button), `waking` (live `statusDetail`), `off` (`Camera Off` banner + `Turn Camera On` button), and `error`/`recovering` (`Reset Camera` button + error detail).
- `SideDeck` groups dynamic `CameraControl[]` by `framing`, `focus`, `image`, and `other`, disables controls flagged `inactive: true`, renders `int` sliders, `bool` toggles, and `menu` selects, and invokes `onResetDefaults` / `onResetCamera`.
- `SnapshotModal` renders a plain-HTTP `<a href="/api/snapshots/<id>/download" download>` link and invokes `onDelete(id)`.

- [ ] **Step 2: Run web tests to verify they fail**

Run: `npm.cmd test --workspace=web`
Expected: FAIL with missing components.

- [ ] **Step 3: Implement Cinema HUD components and `App.tsx`**

Honor the approved **Cinema HUD v2** mockup:
- **Layout:** Outer `h-dvh w-screen bg-[#080b10] flex flex-col md:flex-row overflow-hidden`.
  - Video pane (`flex-1 min-w-0 relative`) holds `<StreamPlayer>` + `<StateOverlay>` + `<HudOverlays>`.
  - When Controls or Snaps is open, `<SideDeck>` docks cleanly beside the video (`md:w-[280px] border-l border-slate-800`) on desktop or below the 16:9 video (`flex-1 border-t border-slate-800`) on mobile portrait — **0% overlap over the room feed**.
- **Aligned HUD pills & auto-hide:**
  - `top-left` pill (`top-3.5 left-3.5`): live emerald dot + state + `720p · 30fps · RTC` monospace readout.
  - `top-right` pill (`top-3.5 right-3.5`): `N watching · 48°C · 18%` (gracefully omitting temp when `null` on Windows), symmetrically aligned inside the video pane so it moves smoothly with the video right edge when the side deck opens.
  - Bottom floating glass dock (`bottom-3.5 left-1/2 -translate-x-1/2`): Audio mute/unmute (with subtle unavailable badge if `audioStatus !== 'active'` or transport is `mjpeg`), **Snap** primary button, **Snaps** tab button with count badge, **Controls** tab button, **Off** button, and **Fullscreen** toggle.
  - Auto-hides HUD after **3 seconds** of pointer inactivity when state is `live` and no panel/modal is open; reappears immediately on move/tap.
- **Snapshots UX:** Clicking **Snap** posts to `/api/snapshots`, immediately pops `<SnapshotModal>` with image preview, direct Download button, and Delete button; all saved snaps appear in the **Snaps** tab 2-column grid.
- **Keyboard shortcuts:** `F` fullscreen, `M` mute/unmute, `S` take snapshot, `Escape` close modal/side deck (ignored when typing in inputs).

- [ ] **Step 4: Run web tests and production Vite build**

Run: `npm.cmd test --workspace=web; npm.cmd run build --workspace=web`
Expected: PASS and `web/dist` builds with zero TypeScript or bundler errors.

- [ ] **Step 5: Commit**

```powershell
git add web/src web/package.json package-lock.json
git commit -m "feat: build Cinema HUD control deck UI, side deck, and snapshot gallery"
```

---

### Task 9: Windows Dev Setup, Multi-Arch Dockerfile, Portainer Compose & GHCR Action

**Files:**
- Create: `scripts/setup-dev.mjs`
- Create: `Dockerfile`
- Create: `docker-compose.yml`
- Create: `.github/workflows/docker-publish.yml`
- Modify: `README.md`

**Interfaces:**
- Consumes: Built `shared`, `server`, and `web` workspaces
- Produces: Complete Windows native dev workflow, Portainer-ready Docker stack, and automated multi-arch GHCR CI/CD workflow.

- [ ] **Step 1: Create `scripts/setup-dev.mjs`**

Downloads pinned `go2rtc` release (e.g., `v1.9.9`) for the current OS/arch (`win64` → `.tools/go2rtc.exe`, `linux_amd64` / `linux_arm64` → `.tools/go2rtc`) if missing, and checks whether `ffmpeg` is available on PATH (printing the exact `winget install Gyan.FFmpeg` one-liner on Windows if missing). Wire `npm.cmd run dev` in root `package.json` using `concurrently` (or a small Node runner) to start both `server` (`tsx watch`) and `web` (`vite`).

- [ ] **Step 2: Create multi-stage `Dockerfile`**

- **Builder stage (`node:22-bookworm-slim`):** copies `package*.json`, `shared/`, `server/`, `web/`, runs `npm ci`, builds `shared`, `web`, and `server`, prunes devDependencies.
- **Runtime stage (`node:22-bookworm-slim`):** installs `ffmpeg`, `v4l-utils`, `uhubctl`, `usbutils`, `alsa-utils`, `curl`, `ca-certificates`; downloads pinned `go2rtc` matching Docker's `TARGETARCH` (`arm64` / `amd64`) into `/usr/local/bin/go2rtc`; copies built artifacts; sets `DATA_DIR=/data`, `PORT=8080`, `WEBRTC_PORT=8555`; exposes `8080` & `8555`; defines `HEALTHCHECK` calling `http://127.0.0.1:8080/api/health`; runs `node server/dist/index.js`.

- [ ] **Step 3: Create Portainer-ready `docker-compose.yml`**

Defines service `cambot` using `image: ghcr.io/${GHCR_OWNER:-taavi}/cambot:latest`, `network_mode: host`, `restart: unless-stopped`, `privileged: true`, volume `cambot_data:/data`, and commented/documented environment variables (`PORT=8080`, `WEBRTC_PORT=8555`, `HOST_IP=192.168.1.100`, `ALLOW_USB_POWER_CYCLE=true`, `SLEEP_GRACE_SECONDS=20`, `VIEWER_IDLE_TIMEOUT_MINUTES=30`, `MAX_SNAPSHOTS=100`, `MAX_SNAPSHOT_MB=500`, optional `ACCESS_PIN`).

- [ ] **Step 4: Create `.github/workflows/docker-publish.yml`**

Two jobs:
1. `test`: checks out repo, Node 22, `npm ci`, runs `npm run build` and `npm test` on PRs and pushes.
2. `publish` (on push to `main` and `v*` tags, `needs: test`): sets up QEMU + Buildx, logs into `ghcr.io` with `GITHUB_TOKEN`, builds & pushes `linux/arm64,linux/amd64` with `docker/metadata-action` tags (`latest`, `sha-...`, semver tags).

- [ ] **Step 5: Update `README.md` with setup, Windows dev, and Portainer deployment guide**

Document:
- Architecture & features summary
- Local Windows development (`npm run setup:dev`, `winget install Gyan.FFmpeg`, `npm run dev`, `CAMERA_MODE=mock`)
- Portainer deployment on Raspberry Pi 4B (copy-paste `docker-compose.yml` + env var table)
- Troubleshooting tips (Teleport VPN subnet/IP, V4L2/audio inspection commands).

- [ ] **Step 6: Run full workspace build & test suite**

Run: `npm.cmd run build; npm.cmd test`
Expected: All builds (`shared`, `server`, `web`) succeed with 0 errors and all unit/integration tests pass.

- [ ] **Step 7: Commit**

```powershell
git add scripts/setup-dev.mjs Dockerfile docker-compose.yml .github/workflows/docker-publish.yml README.md package.json package-lock.json
git commit -m "chore: add dev setup script, multi-arch Dockerfile, Portainer compose, and GHCR workflow"
```
