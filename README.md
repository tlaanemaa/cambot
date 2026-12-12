# CamBot

A self-hosted, on-demand USB webcam viewer built for **Raspberry Pi** (Docker / Portainer) with a full-bleed dark **Cinema HUD** interface, automatic wake/sleep, fail-safe audio, auto-discovered hardware controls, snapshot gallery, and unattended self-recovery.

Built for remotely checking in on home over a VPN (such as WireGuard or UniFi Teleport) without leaving a USB webcam running hot 24/7. Tested with a **Logitech C930e** on a **Raspberry Pi 4B** (64-bit), and designed to work automatically with any standard Linux UVC webcam.

---

## Highlights

- **On-Demand Lifecycle (No 24/7 Wear):** Keeps the webcam closed (LED off, zero capture CPU) when nobody is watching. Opening the page wakes the camera and transitions to live only once the first video frame arrives; closing, backgrounding, or idling (`30m` default) puts the camera back to sleep after a configurable grace period (`20s` default) so page refreshes don't flap the hardware.
- **Cinema HUD Control Deck:** Full-bleed responsive viewport (`100dvh`) with symmetrically aligned telemetry pills (viewers, resolution, FPS, transport, Pi CPU & temperature) and an auto-hiding floating dock. Opening **Controls** or **Snaps** docks a side panel beside the video on desktop (or below the 16:9 frame on mobile) so menus never cover the live room view.
- **Multi-Protocol Streaming & Automatic Fallback:** Shares a single capture pipeline across any number of concurrent viewers via embedded [`go2rtc`](https://github.com/AlexxIT/go2rtc). Negotiates low-latency **WebRTC** first and falls back automatically to **MSE (fMP4)**, **HLS** (iOS Safari), or **MJPEG** over restrictive mobile data or hotel Wi-Fi—all over plain HTTP with no TLS cert hassle behind a VPN.
- **Fail-Safe Decoupled Audio:** Captures video and microphone audio as separate FFmpeg RTSP producers. Audio starts muted for smooth browser autoplay with one-tap unmute; if the USB microphone is missing, busy, or glitches, video keeps streaming uninterrupted.
- **Auto-Discovered UVC Controls:** Queries `v4l2-ctl` dynamically at runtime so the UI only exposes controls your connected camera actually supports (zoom, pan, tilt, focus, exposure, brightness, white balance, etc.). Swapping in a different USB webcam works automatically, and per-camera adjustments + quality presets (`480p` / `720p` / `1080p`) persist across sleep/wake, USB resets, and host reboots.
- **Instant Snapshots & Persistent Gallery:** One-click capture saves a timestamped JPEG to `/data/snapshots/`, pops up an instant preview with plain-HTTP download, and stores captures in a browsable gallery with delete and automatic count/size pruning.
- **Unattended 3-Tier Recovery Watchdog:** Monitors live byte flow and automatically recovers from stalls or USB re-enumeration (`/dev/video0` → `/dev/video2`) by escalating through:
  1. Capture pipeline restart (hardware `h264_v4l2m2m` → software `libx264` fallback)
  2. USB device reset (`usbreset` targeted to the camera node only)
  3. Optional USB hub power cycle (`uhubctl`, opt-in via `ALLOW_USB_POWER_CYCLE=true`)
- **Manual Overrides & Optional PIN Gate:** Shared server-persisted **Camera Off** switch, manual **Reset Camera** action, and an optional `ACCESS_PIN` gate if you want to restrict LAN access.

---

## Architecture

```mermaid
flowchart LR
  Browser["Browser (Desktop / Mobile)<br/>Cinema HUD + WebRTC / MSE / HLS / MJPEG"]

  subgraph Container["Single Docker Container (cambot)"]
    Server["Node.js / TypeScript Control Plane<br/>REST API · /ws Presence & Telemetry · /api/stream Proxy"]
    Go2Rtc["go2rtc (Loopback API & RTSP)<br/>WebRTC Fan-out · cambot + cambot_mjpeg"]
    FFV["ffmpeg Video Producer<br/>V4L2 / DirectShow → H.264"]
    FFA["ffmpeg Audio Producer (Decoupled)<br/>ALSA / DirectShow → Opus"]
    HW["Linux Hardware Tools<br/>v4l2-ctl · usbreset · uhubctl · /sys thermal"]
    Data["/data Volume<br/>state.json · snapshots/"]
  end

  Browser <-- "HTTP / WS :8080" --> Server
  Browser <-- "WebRTC UDP/TCP :8555" --> Go2Rtc
  Server <--> Go2Rtc
  Server --> FFV
  Server --> FFA
  FFV -- "RTSP TCP (127.0.0.1:8554)" --> Go2Rtc
  FFA -- "RTSP TCP (127.0.0.1:8554)" --> Go2Rtc
  Server --> HW
  Server <--> Data
```

---

## Quick Start (Docker / Portainer)

Prebuilt multi-arch images (`linux/arm64` for Raspberry Pi and `linux/amd64`) are published automatically to GitHub Container Registry:

```text
ghcr.io/tlaanemaa/cambot:latest
```

### Deploy via Docker Compose or Portainer

Use [`docker-compose.yml`](./docker-compose.yml) directly (or paste it into a Portainer Stack):

```yaml
services:
  cambot:
    image: ghcr.io/tlaanemaa/cambot:latest
    container_name: cambot
    restart: unless-stopped
    network_mode: host
    privileged: true
    volumes:
      - cambot_data:/data
    environment:
      PORT: "8080"
      WEBRTC_PORT: "8555"
      HOST_IP: "192.168.1.100" # Replace with your Pi / server static LAN IP
      ALLOW_USB_POWER_CYCLE: "true" # Only enable if no other USB peripherals (e.g. boot SSD) share the hub
      SLEEP_GRACE_SECONDS: "20"
      VIEWER_IDLE_TIMEOUT_MINUTES: "30"
      MAX_SNAPSHOTS: "100"
      MAX_SNAPSHOT_MB: "500"
      # ACCESS_PIN: "1234" # Optional LAN/VPN passcode

volumes:
  cambot_data:
```

Then open `http://<HOST_IP>:8080` from your local network or over your VPN.

> **Why `network_mode: host` and `privileged: true`?**
> - `network_mode: host` ensures WebRTC ICE candidates advertise your host's reachable LAN IP across routed VPN subnets (like WireGuard / UniFi Teleport) instead of an unreachable Docker bridge IP.
> - `privileged: true` allows dynamic `/dev/video*` discovery after USB re-enumeration, Pi 4 hardware H.264 encoding (`/dev/video11`), USB audio (`/dev/snd`), CPU temperature telemetry (`/sys/class/thermal`), and USB reset / `uhubctl` recovery without brittle hardcoded device paths.
> - **Warning on `ALLOW_USB_POWER_CYCLE`:** On Raspberry Pi 4B, the VL805 USB hub ports share ganged power. Only set `ALLOW_USB_POWER_CYCLE=true` when the webcam is the only USB device plugged in (not if you boot from a USB SSD).

---

## Keyboard Shortcuts

| Key | Action |
| --- | --- |
| `F` | Toggle fullscreen |
| `M` | Mute / unmute audio |
| `S` | Capture snapshot (when live) |
| `Esc` | Close snapshot preview or side deck |

---

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `8080` | External HTTP and WebSocket port (UI, API, `/ws`, and stream proxy) |
| `WEBRTC_PORT` | `8555` | `go2rtc` WebRTC TCP/UDP media port |
| `GO2RTC_PORT` | `1984` | Internal loopback `go2rtc` API port |
| `HOST_IP` | *(unset)* | Static LAN IP advertised as a WebRTC ICE candidate |
| `DATA_DIR` | `./data` (`/data` in Docker) | Persistent storage for `state.json` and `snapshots/` |
| `SLEEP_GRACE_SECONDS` | `20` | Delay before sleeping after the last active viewer leaves |
| `VIEWER_IDLE_TIMEOUT_MINUTES` | `30` | Inactivity timeout per tab before entering Standby (`0` disables) |
| `MAX_SNAPSHOTS` | `100` | Maximum stored snapshots before oldest-first pruning |
| `MAX_SNAPSHOT_MB` | `500` | Maximum snapshot directory size (MiB) before pruning |
| `ALLOW_USB_POWER_CYCLE` | `false` (`true` in compose) | Enable Tier 3 `uhubctl` USB hub power-cycle recovery |
| `ACCESS_PIN` | *(unset)* | Optional PIN gate protecting UI, API, `/ws`, and stream proxy |
| `CAMERA_MODE` | `auto` | Capture adapter: `auto`, `linux`, `windows`, or `mock` |
| `FFMPEG_PATH` | `.tools/ffmpeg(.exe)` or `ffmpeg` | Path or command name for `ffmpeg` |
| `GO2RTC_PATH` | `.tools/go2rtc(.exe)` or `go2rtc` | Path or command name for `go2rtc` (`/usr/local/bin/go2rtc` in Docker) |
| `CAMERA_DEVICE_MATCH` | *(unset)* | Case-insensitive substring filter for selecting a specific webcam |
| `AUDIO_DEVICE_MATCH` | *(unset)* | Case-insensitive substring filter for selecting a specific mic |
| `CAMERA_NAME` | *(unset)* | Explicit Windows DirectShow video device name override |
| `AUDIO_NAME` | *(unset)* | Explicit Windows DirectShow audio device name override |

---

## Local Development

CamBot is a TypeScript npm-workspaces monorepo (`shared/`, `server/`, `web/`).

### Prerequisites

- **Node.js 22+**
- **`ffmpeg`** on `PATH` (or placed in `.tools/ffmpeg.exe` on Windows):
  - Windows: `winget install Gyan.FFmpeg`
  - Debian/Ubuntu: `sudo apt install ffmpeg v4l-utils`

### Setup & Run

```bash
npm install
npm run setup:dev   # Downloads matching go2rtc binary into .tools/ and checks ffmpeg
npm run dev         # Starts backend (:8080) and Vite dev server (:5173) with hot reload
```

*(On Windows PowerShell with restricted script execution, use `npm.cmd` instead of `npm`.)*

### Synthetic Mock Mode (No Webcam Needed)

Test the complete Cinema HUD, wake/sleep lifecycle, simulated UVC controls, snapshots, and fault injection (`/api/dev/fault`) without a physical camera:

```bash
# Linux / macOS
CAMERA_MODE=mock npm run dev

# Windows PowerShell
$env:CAMERA_MODE = "mock"; npm.cmd run dev
```

You can also verify the production Linux container locally on any machine in mock mode:

```bash
docker build -t cambot:local .
docker run --rm -p 8080:8080 -e CAMERA_MODE=mock -e ALLOW_USB_POWER_CYCLE=false cambot:local
```

### Build & Test

```bash
npm run build   # Builds @cambot/shared, @cambot/server, and @cambot/web
npm test        # Runs server (Vitest + Supertest) and web (Vitest + Testing Library) suites
```

---

## Repository Layout

```text
shared/    Shared TypeScript domain models, quality presets, and WS/REST contracts
server/    Node.js control plane, go2rtc/FFmpeg supervision, V4L2/dshow/mock adapters, watchdog, API & proxy
web/       React + Vite + Tailwind Cinema HUD SPA and multi-transport stream player
scripts/   Cross-platform dev setup (`setup-dev.mjs`) and concurrent dev runner (`dev.mjs`)
docs/      Approved design specification and implementation plan
```
