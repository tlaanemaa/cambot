# Home Webcam Viewer (`cambot`) — Design Document

**Date:** 2026-12-11
**Status:** Approved

---

## 1. Intent & Why

Build a self-hosted web application that streams a USB webcam (**Logitech C930e**, extensible to other UVC webcams) attached to a **Raspberry Pi 4B** (`tuutipi`, static IP `192.168.1.100`) so the owner can remotely check in on their home during a **2-week trip** via their Ubiquiti Dream Router 7's built-in **UniFi Teleport** VPN.

The camera must not run 24/7 (avoiding continuous heat, wear, and an always-on LED): it wakes automatically when someone opens the page and goes back to sleep shortly after the last viewer leaves. Because there will be no physical access to the Pi during the trip (and the Pi runs a weekly scheduled reboot on Tuesday nights), unattended reliability and self-recovery are first-class requirements alongside a sleek, polished "Cinema HUD" control-deck web experience.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- **On-demand camera lifecycle:** Wake automatically (~1–2s) when an active visible viewer opens the page; turn off cleanly (camera LED off) after a short grace period (default **20s**) once the last active viewer closes, backgrounds the tab, or idles out (default **30 minutes** of inactivity).
- **Multi-viewer support:** Multiple devices/tabs watch the same live feed simultaneously without camera contention or duplicated capture/encoding load.
- **Manual Camera Off override:** A shared, server-persisted **Camera Off** switch (all viewers are equal) that keeps the camera off regardless of open tabs and survives container restarts and weekly Pi reboots.
- **Remote-friendly live video + fail-safe audio:** Low-latency live streaming across desktop and mobile browsers (including iOS Safari and Android Chrome) over Teleport VPN / mobile data / hotel Wi-Fi, with automatic transport fallback (WebRTC → MSE/fMP4 or HLS → MJPEG). Audio from the camera's mic is muted by default with one-tap unmute and strictly decoupled so an audio glitch never takes down video.
- **Dynamic, camera-agnostic controls:** Auto-discover supported UVC controls from the connected camera at runtime (V4L2 on Linux) so only usable controls appear for the C930e and swapping in a different USB webcam works automatically. Includes quality presets (`480p`, `720p`, `1080p`), server-side persistence of both the active preset and per-camera control tweaks across sleep/reboots/USB resets, and a one-click reset to camera defaults.
- **Snapshots + persistent gallery:** Instant snapshot capture saved to a persistent volume, immediately shown in a preview with download, plus an in-app gallery to view full-size, download, and delete past snaps (with automatic storage cap pruning).
- **Unattended reliability:** Watchdog detects stalled/crashed video streams and runs progressive recovery (restart pipeline → USB device reset → Pi USB hub power cycle via `uhubctl`), also triggerable manually via a **Reset Camera** button. Survives weekly Pi reboots via `restart: unless-stopped`.
- **Polished Cinema HUD UI:** Full-bleed dark-first video viewport with aligned floating glass HUD pills, auto-hiding dock, reflowing side/bottom panel (zero overlap over the video feed), 5 distinct system states, and live stream + Raspberry Pi telemetry.
- **Smooth Windows dev & GHCR/Portainer deploy:** Run natively on Windows against the real C930e during development (plus a synthetic test-camera mode for hardware-free/Docker testing), publish multi-arch (`linux/arm64` + `linux/amd64`) images to GHCR via GitHub Actions, and deploy via Portainer on the Pi.

### Non-Goals
- Continuous 24/7 recording, NVR timelines, motion detection, or push alerts.
- Multi-user accounts, roles, or adversarial access control between viewers (UDR7 Teleport VPN provides the private network boundary; an optional simple env-var PIN is sufficient if ever needed on LAN).
- External cloud relays, SaaS dependencies, or VictoriaLogs integration (standard container stdout/stderr logs viewed in Portainer are sufficient).
- Passing a Windows USB webcam into Docker Desktop / WSL2 (native Windows dev handles real webcam testing; local Docker on Windows uses synthetic camera mode).

### Anti-Goals (Failure Modes to Actively Prevent)
- **Stuck-awake camera:** A killed phone tab or dropped mobile connection leaving the camera active/hot for hours or days.
- **Audio breaking video:** Any ALSA/mic error, lock, or disconnect preventing or interrupting the video stream.
- **Brittle device/control hardcoding:** Hardcoding `/dev/video0` (breaks permanently if USB re-enumerates to `/dev/video2`) or hardcoding C930e-only controls that fail on other webcams.
- **Obscured live view:** Floating drawers/menus covering part of the room while adjusting controls or viewing snapshots.
- **HTTPS-only browser assumptions:** Breaking snapshots, playback, or fullscreen over plain `http://192.168.1.100:<port>`.

---

## 3. Environment & Hardware Constraints

- **Deployment host:** Raspberry Pi 4 Model B Rev 1.4, 8 GB RAM (`7.6 GiB`), 64-bit `aarch64`, Debian GNU/Linux 11 (bullseye), kernel `6.1.21-v8+`, Docker `28.3.2`, Portainer, static LAN IP `192.168.1.100`.
- **Hardware encoding:** Pi 4B exposes `bcm2835-codec` hardware H.264 encoder on `/dev/video11` (`h264_v4l2m2m`), with `/dev/video10..31` occupied by platform codec/ISP devices.
- **USB bus:** Only the built-in VIA Labs VL805 hub (`1-1`, `2109:3431`) is present with no other USB peripherals attached (Pi boots from SD card). Therefore, `uhubctl` hub power cycling is safe during emergency recovery and will not disconnect storage or other devices.
- **Weekly cron reboot:** Pi reboots automatically once per week (Tuesday night). Container must auto-start cleanly (`restart: unless-stopped`), restore persisted `cameraOff` state, and initialize cleanly to `sleeping` (or `off`).
- **Networking & remote access:** Accessed on LAN and remotely via UDR7 UniFi Teleport (WireGuard VPN). Teleport places clients on a routed VPN subnet and does not reliably forward `.local` mDNS, so access uses `http://192.168.1.100:<port>`. Container runs with `network_mode: host` on Linux so WebRTC ICE candidates advertise the Pi's reachable LAN IP rather than an unreachable Docker bridge IP.
- **Primary camera:** Logitech C930e (USB UVC video + USB UAC microphone), currently attached to the Windows development PC and moved to the Pi for hardware verification/deployment.
- **Development host:** Windows (native Node.js + Windows `ffmpeg` DirectShow for real C930e testing).

---

## 4. Approaches Considered

1. **Single-Container Control Plane (Node.js/TypeScript + React/Vite) + Embedded `go2rtc` + `ffmpeg` *(Selected)***
   - One GHCR image bundles our TypeScript backend/UI with `go2rtc` and `ffmpeg`. Our controller owns lifecycle, viewer presence, Camera Off state, dynamic V4L2 controls, snapshots, telemetry, and watchdog/USB recovery. `go2rtc` owns multi-viewer fan-out and transport negotiation (WebRTC first for sub-second latency and iOS Safari support, with automatic MSE/HLS/MJPEG fallback).
   - *Trade-off:* Bundles `go2rtc` + `ffmpeg` (~180 MB image) and talks to `go2rtc` over localhost, in exchange for battle-tested cross-browser WebRTC/MSE/HLS/MJPEG streaming without hand-rolling RTP/ICE/SRTP.
2. **Pure `ffmpeg` → WebSocket fMP4 / HLS + MJPEG Fallback (No WebRTC)**
   - Fewer binaries and purely HTTP/TCP, but noticeably higher latency (~1.5–4s vs ~0.3–0.5s) and poor iOS Safari compatibility (iPhone Safari lacks classic MSE, forcing slower HLS or audio-less MJPEG).
3. **Two-Container Stack: Official `MediaMTX` + Custom Controller/UI**
   - Clean upstream separation, but splitting lifecycle, Camera Off override, dynamic preset switching, USB recovery, and local Windows dev across two containers adds fragile hook coordination for a solo appliance.

**Decision:** Approach 1 was selected by the user. TypeScript (Node.js backend + React/Vite frontend) is proposed by the designer as a single-language stack across Windows dev and Linux deployment.

---

## 5. System Design

### 5.1 Single-Port Architecture & Process Topology

```
Browser (Desktop / Mobile over LAN or UDR7 Teleport)
   │
   ├── HTTP/WS :8080 ──► Node.js Control Plane + Static React UI
   │                        ├── REST API (/api/*)
   │                        ├── Presence & Telemetry WS (/ws)
   │                        ├── Stream Signaling/Fallback Proxy (/api/stream/*) ──► go2rtc (127.0.0.1:1984)
   │                        ├── Camera Adapter (Linux V4L2 / Windows dshow / Mock) ──► ffmpeg (video) + ffmpeg (audio)
   │                        ├── V4L2 Control Manager (v4l2-ctl)
   │                        ├── Watchdog & Recovery (usbreset / uhubctl)
   │                        └── Snapshot Store + State Persistence (/data)
   │
   └── WebRTC Media :8555 (UDP/TCP, host network) ◄──► go2rtc
```

- **External interface:** Single HTTP/WS port (default `8080`, env `PORT`) serves the web UI, REST API, WebSocket state/presence channel, and proxied `go2rtc` signaling/MSE/HLS/MJPEG endpoints. WebRTC media uses a single dedicated port (default `8555` UDP+TCP, env `WEBRTC_PORT`) via host networking so Teleport WireGuard clients connect directly without random ephemeral ports.
- **Process supervision:** Node.js launches and supervises `go2rtc` (bound to `127.0.0.1:1984`), restarting it automatically if it ever exits unexpectedly, and tears down all child processes cleanly on `SIGTERM`/`SIGINT`.
- **Optional LAN PIN *(designer call)*:** Disabled by default (`ACCESS_PIN` unset). If set, a lightweight cookie/header gate protects UI and API endpoints without external auth dependencies.

### 5.2 Camera State Machine & On-Demand Lifecycle

States:
- `sleeping` — Camera closed, LED off, zero capture CPU.
- `waking` — Starting discovery and capture pipeline; broadcasts human-readable `statusDetail` (e.g., `"Discovering camera…"`, `"Starting video stream…"`).
- `live` — Video frames actively flowing through `go2rtc`.
- `off` — Manual **Camera Off** override active; persisted to `/data/state.json`.
- `recovering` — Watchdog or manual Reset Camera executing progressive recovery; broadcasts step detail.
- `error` — Recovery exhausted for current cycle; shows error detail, manual **Reset Camera** button, and backs off before automatic retry (30s → 60s → 300s) while viewers remain present.

**Viewer presence, idle timeout & leak prevention:**
- Each browser tab connects to `/ws` and reports both visibility (`visible` | `hidden` via Page Visibility API) and activity state (`active` | `idle`), plus responds to server WebSocket pings (10s interval; dead sockets terminated and evicted after 25s).
- **Viewer idle auto-sleep:** If a visible tab receives no pointer, keyboard, or touch interaction for **30 minutes** (`VIEWER_IDLE_TIMEOUT_MINUTES`, default `30`, `0` to disable), that viewer transitions to `idle`, detaches from the live stream, and displays the **Standby / Sleeping** screen with a one-click **Wake / Resume Watching** button. Other active viewers continue watching uninterrupted.
- Only connected tabs that are both `visible` and `active` count as **active viewers** (`activeViewers`).
- `0 → 1` active viewers (when state is `sleeping`): immediately transitions to `waking → live`.
- `1 → 0` active viewers (when state is `live` or `waking`): starts a **20-second grace timer** (`SLEEP_GRACE_SECONDS`, default `20`). If an active viewer returns before expiry, the timer cancels with zero interruption; otherwise capture stops cleanly and state returns to `sleeping` (camera LED off).
- Toggling **Camera Off** immediately cancels timers, stops capture, writes `cameraOff: true` to `/data/state.json`, and moves to `off`. Any viewer can click **Turn Camera On**, which persists `cameraOff: false` and transitions to `waking` (if active viewers > 0) or `sleeping`.

### 5.3 Media Pipeline & Fail-Safe Decoupled Audio

**Camera adapters (pluggable interface):**
1. **Linux V4L2 Adapter (Production on Pi 4B):**
   - **Dynamic video discovery:** Scans V4L2 devices (`v4l2-ctl --list-devices` / `/dev/v4l/by-id/*`), filtering out platform devices (`bcm2835-*`, `rpivid`, `/dev/video10+`) and selecting the first capture-capable USB video node (or matching `CAMERA_DEVICE_MATCH` if configured). Re-runs on every wake and recovery so `/dev/video0` → `/dev/video2` re-enumeration never breaks the app.
   - **Dynamic audio discovery:** Inspects ALSA capture devices (`arecord -l`) for a USB audio capture card matching the webcam (or `AUDIO_DEVICE_MATCH` override), yielding `plughw:<card>,<dev>`.
   - **Video capture & encoding (`ffmpeg` → `go2rtc`):**
     - Captures MJPEG from the V4L2 camera at the best supported resolution/fps matching the active quality preset:
       - `low` (**Travel**): `854x480` (or nearest 16:9 like `800x448` / `640x360` reported by camera), 15 fps, ~800 kbps.
       - `balanced` (**Default**): `1280x720`, 24–30 fps, ~2000 kbps.
       - `crisp` (**HQ**): `1920x1080`, 24–30 fps, ~4000 kbps.
     - Queries `v4l2-ctl --list-formats-ext` to pick an exact camera-supported MJPEG mode so `ffmpeg` never fails on an unsupported resolution.
     - Encodes H.264 (Baseline/Constrained profile, `yuv420p`, frequent keyframes ~1s for fast join/recovery) via Pi 4 hardware encoder `h264_v4l2m2m` (`/dev/video11`), with automatic fallback to `libx264 -preset ultrafast -tune zerolatency` if hardware encode is unavailable or errors on startup.
   - **Decoupled audio capture (`ffmpeg` → `go2rtc`):**
     - Runs as an **independent producer** feeding the `go2rtc` stream alongside the video producer (or separate `cambot_audio` merged by `go2rtc` into the main stream).
     - Encodes ALSA input to Opus (`48000 Hz`, mono/stereo as supported, ~48 kbps) for WebRTC + AAC fallback compatibility if needed.
     - **Fail-safe rule:** Audio startup failures, missing USB mic, `EBUSY`, or runtime crashes **never** stop, restart, or delay the video pipeline. Audio attempts up to 2 quiet retries; if still failing, it stops cleanly and sets `audioStatus: "unavailable"` for the current wake session while video continues uninterrupted.
2. **Windows Native Adapter (`CAMERA_MODE=auto` on `win32`):**
   - Discovers DirectShow devices via `ffmpeg -list_devices true -f dshow -i dummy` (auto-matching Logitech C930e or first video device, configurable via `CAMERA_NAME` / `AUDIO_NAME`).
   - Runs decoupled DirectShow video (`libx264`) and audio (`libopus`) producers into a local Windows `go2rtc.exe` binary.
   - Because Windows lacks V4L2, exposes simulated/read-only-indicated camera controls (while quality presets, wake/sleep, audio, snapshots, telemetry, and UI work live against the real C930e).
3. **Synthetic / Mock Adapter (`CAMERA_MODE=mock`, or fallback when no hardware camera is detected in dev/Docker-on-Windows):**
   - Uses `ffmpeg` `testsrc2` with a live timestamp overlay + optional soft audio stream into `go2rtc`.
   - Exposes a full realistic set of simulated UVC controls (zoom/pan/tilt/focus/exposure/brightness) and a dev-only fault injection endpoint to test watchdog stall recovery and audio-failure fallback deterministically.

**Client transport negotiation:**
- Browsers connect to **WebRTC** first (receive-only `RTCPeerConnection`, muted `<video autoplay playsinline>` for zero autoplay friction on mobile/desktop).
- If WebRTC fails to reach `connected`/playing within ~4 seconds (e.g., strict hotel firewall blocking UDP over VPN), the player automatically falls back to **MSE/fMP4** over WebSocket (or **HLS** on iOS Safari where classic MSE isn't available), and finally **MJPEG** if video decoding/MSE fails.
- The active transport (`WebRTC`, `MSE`, `HLS`, `MJPEG`) is shown in the top-left HUD pill. Note: audio is available on WebRTC/MSE/HLS; on MJPEG fallback the audio button displays "Audio N/A in MJPEG mode".

### 5.4 Dynamic UVC Camera Controls

- On Linux camera wake, the backend runs `v4l2-ctl -d <device> --list-ctrls-menus` and parses all writable controls (`int`, `bool`, `menu`) with `id`, `label`, `min`, `max`, `step`, `default`, `value`, `inactive`, and `menuItems`.
- Controls are grouped cleanly for the UI:
  - **Framing / PTZ:** `zoom_absolute`, `pan_absolute`, `tilt_absolute`
  - **Focus:** `focus_automatic_continuous`, `focus_absolute`
  - **Exposure & Image:** `auto_exposure`, `exposure_time_absolute`, `brightness`, `contrast`, `saturation`, `sharpness`, `gain`, `white_balance_automatic`, `white_balance_temperature`, `backlight_compensation`, `power_line_frequency`
  - **Other:** Any additional writable V4L2 control exposed by a different webcam automatically appears here.
- Dependency awareness: when an auto toggle (e.g., `focus_automatic_continuous` or `auto_exposure`) changes, the backend re-reads control metadata so dependent manual sliders reflect their active/inactive state accurately.
- Changes are debounced in the UI (~120ms while dragging sliders), applied via `v4l2-ctl --set-ctrl`, persisted to `/data/state.json` under the connected camera's identity (e.g., V4L2 bus/card/serial or `by-id` key), and broadcast over `/ws` so all open viewers stay in sync.
- **Persistence & replay across sleep, reboots, and USB resets:** `/data/state.json` stores `cameraOff`, the active `preset`, and per-camera `controls` overrides. On every wake, container restart, Tuesday night Pi reboot, or USB power-cycle recovery, the backend re-applies saved overrides for the detected camera in **dependency order** (mode/auto toggles such as `auto_exposure`, `focus_automatic_continuous`, and `white_balance_automatic` first, then dependent manual sliders such as `exposure_time_absolute`, `focus_absolute`, `white_balance_temperature`, and PTZ/image sliders), silently skipping any control ID unsupported by the attached camera so swapping in a different webcam starts clean without errors.
- **Defaults** button resets all writable controls to their V4L2-reported defaults and clears that camera's saved control overrides in `/data/state.json`.
- Switching **Quality Preset** (`480p` / `720p` / `1080p`) persists the selected preset, cleanly restarts the video producer (~1s seamless reconnect), and syncs the active preset across all viewers.

### 5.5 Watchdog, Recovery & Manual Reset

- While state is `live`, a watchdog polls `go2rtc` stream health (producer byte/frame counters) every **5 seconds**.
- If video bytes/frames stop advancing for **12 seconds** (or the video `ffmpeg` exits unexpectedly):
  1. **Tier 1 — Pipeline restart (up to 2 tries):** Kill capture processes, re-discover `/dev/video*` and ALSA card, restart pipeline.
  2. **Tier 2 — USB device reset (Linux):** Locate the camera's USB bus/device path via sysfs and issue a USB port reset (`usbreset` / `USBDEVFS_RESET` ioctl), wait 3s, re-discover, restart.
  3. **Tier 3 — USB hub power cycle (Pi 4B, gated by `ALLOW_USB_POWER_CYCLE=true`):** Run `uhubctl -l 1-1 -a cycle -d 3` to cut and restore 5V power on the Pi 4B USB hub, wait 5s for enumeration, re-discover, restart.
  4. **Backoff:** If all tiers fail, enter `error` state and retry automatically on an exponential schedule (`30s`, `60s`, `300s`) as long as active viewers are present.
- **Manual Reset Camera button:** Available in the Controls panel footer and on the Error state screen; triggers Tier 1 → Tier 2 (or direct USB reset if already wedged) with live status messages shown in the UI.

### 5.6 Snapshots & Persistent Gallery

- Stored in `/data/snapshots/` as `<timestamp>-<id>.jpg` with a lightweight index (or sidecar JSON/directory metadata) containing `id`, `createdAt`, `width`, `height`, `sizeBytes`.
- **Capture flow:** Clicking **Snap** (when `live`) fetches a high-quality JPEG frame from `go2rtc` (`/api/frame.jpeg`), saves it to `/data/snapshots/`, broadcasts updated gallery count/item, and opens a compact instant-preview card/modal with **Download** (direct `<a href="/api/snapshots/:id/download" download>` — plain-HTTP compatible) and **Delete** buttons.
- **Gallery:** Lives in the **Snaps** tab of the reflowing side deck—shows a clean 2-column thumbnail grid with timestamps; clicking any thumbnail opens a full-size lightbox preview with Download and Delete.
- **Storage cap:** Configurable `MAX_SNAPSHOTS` (default `100`) and `MAX_SNAPSHOT_MB` (default `500`); oldest snapshots are automatically pruned after each new capture.

### 5.7 Telemetry

Broadcast every **3 seconds** over `/ws` when at least one client is connected:
- **Camera/Stream:** `state`, `statusDetail`, `activeViewers`, `preset`, `resolution`, `fps`, `bitrateKbps`, `transport` (reported/known per client), `audioStatus` (`active` | `unavailable` | `disabled`), `cameraName`, `cameraOff`.
- **Host / Pi Health:** CPU usage %, CPU temperature °C (from `/sys/class/thermal/thermal_zone0/temp` on Linux; `null` on Windows), memory used/total, host & app uptime.

### 5.8 Cinema HUD UI (Approved v2 Design)

- **Aesthetic:** Dark-first (`#080b10` canvas, translucent frosted glass pills, crisp monospace telemetry readouts, semantic status dots: emerald Live, sky Waking, slate Sleeping, amber Camera Off, red Error/Recovering).
- **Default watching layout:** Full-bleed responsive video pane with symmetrically pinned top HUD pills (`top-left`: LIVE dot + resolution/fps/transport; `top-right`: viewer count + Pi temp/CPU) and a floating bottom dock (`Audio mute/unmute`, `Snap`, `Snaps badge`, `Controls`, `Camera Off`, `Fullscreen`). All HUD elements auto-hide after **3 seconds** of pointer/touch inactivity (reappearing on move/tap) unless a panel is open.
- **Reflowing side deck (Zero Video Overlap):**
  - **Desktop:** Clicking `Controls` or `Snaps` docks a `280px` panel beside the video, smoothly resizing the video container via flex layout so 100% of the camera frame remains unobstructed and the top-right HUD pill tracks the video pane's right edge cleanly.
  - **Mobile portrait:** The 16:9 video stays pinned at the top while the `Controls` / `Snaps` panel occupies the space cleanly below it—zero overlap over the room view.
- **5 Distinct System States:** Dedicated, calm full-viewport state overlays for **Standby / Sleeping**, **Waking Up** (live progress step), **Live**, **Camera Off** (explicit banner + one-click **Turn Camera On**), and **Error / Recovering** (live recovery step + **Reset Camera**).

### 5.9 Deployment, CI/CD & Dev Workflow

- **Repository layout:**
  - `server/` — Node.js + TypeScript control plane, adapters, API/WS, tests.
  - `web/` — React + Vite + TypeScript Cinema HUD frontend.
  - `Dockerfile` — Multi-stage build (builds `web` + `server`, installs `ffmpeg`, `v4l-utils`, `uhubctl`, `usbutils`, `alsa-utils`, and downloads pinned `go2rtc` for `TARGETARCH`).
  - `docker-compose.yml` — Portainer-ready compose file using `ghcr.io/<owner>/<repo>:latest`, `network_mode: host`, `restart: unless-stopped`, `privileged: true` (required for dynamic `/dev/video*` re-enumeration, `/dev/video11` hardware encoder, `/dev/snd`, `/sys/class/thermal`, and `uhubctl`), and persistent volume `./data:/data` (or named volume `cambot_data:/data`).
  - `.github/workflows/docker-publish.yml` — Builds & pushes `linux/arm64` and `linux/amd64` images to GHCR on push to `main` and git tags.
  - `.gitignore` — Excludes `node_modules/`, `dist/`, `.superpowers/`, local data/binaries.
- **Windows native dev workflow:**
  - One-time setup script downloads matching Windows `go2rtc.exe` (into gitignored `.tools/`) and verifies `ffmpeg` on PATH.
  - `npm run dev` starts both the Node.js backend (auto-detecting the attached C930e via DirectShow, or `CAMERA_MODE=mock`) and Vite dev server with HMR.
- **Logging:** Clean, readable structured logs to stdout/stderr viewable directly in Portainer.

---

## 6. Left to the Builder

The following implementation details are intentionally left to the engineering plan and builder:
- Choice of Node.js HTTP/WS libraries (e.g., Fastify or Express + `ws`) and frontend styling/icon libraries (e.g., Tailwind CSS + Lucide icons).
- Exact internal directory/module structure, TypeScript build config, and unit/integration test framework (e.g., Vitest).
- Exact `go2rtc` YAML/API integration details (e.g., dynamic stream registration via REST API vs generated config) and exact FFmpeg flag tuning for `h264_v4l2m2m` on Pi 4 Bullseye.
- Exact visual polish tokens (spacing, animations, typography scale, keyboard shortcuts such as `F` for fullscreen, `M` for mute, `S` for snapshot).
- Exact optional `ACCESS_PIN` session cookie implementation.
