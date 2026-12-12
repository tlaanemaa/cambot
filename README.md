# Cambot — Self-Hosted Home Webcam Viewer

A self-hosted web application that streams a USB webcam (**Logitech C930e**) connected to a **Raspberry Pi 4B** (running Docker/Portainer) to a responsive web interface. Built for checking in on home while traveling, with local Windows development support and unattended multi-week reliability on Linux.

## Features & Architecture

- **Cinema HUD Web UI (`web/`):** Full-bleed live viewer (`100dvh`) with auto-hiding controls, distinct states (**Sleeping**, **Waking**, **Live**, **Camera Off**, **Recovering**, **Error**), quality presets (`low` 480p / `balanced` 720p / `crisp` 1080p), snapshot capture + gallery, live Pi telemetry, and optional PIN lock.
- **On-Demand Camera Lifecycle (`server/`):** Wakes the webcam when at least one active viewer tab is visible, shares one capture stream across multiple viewers via `go2rtc`, sleeps after a configurable grace period (`SLEEP_GRACE_SECONDS`, default `20s`), and auto-idles inactive tabs (`VIEWER_IDLE_TIMEOUT_MINUTES`, default `30m`).
- **Transport Fallback:** Negotiates low-latency WebRTC first and falls back automatically to MSE, HLS, or MJPEG snapshots over restrictive travel networks.
- **Fail-Safe Decoupled Audio:** Captures webcam video and microphone audio as separate `go2rtc` sources so an ALSA/microphone failure never prevents video streaming.
- **Dynamic V4L2 Controls:** Discovers supported UVC controls (`v4l2-ctl`) at runtime (pan, tilt, zoom, focus, exposure, brightness, etc.), persists overrides in `/data/state.json`, and replays them in dependency order on wake.
- **3-Tier Recovery Watchdog:** Automatically recovers from stalled or dropped streams via (1) `go2rtc` pipeline restart, (2) USB device reset (`USBDEVFS_RESET`), and (3) optional VL805 hub power-cycle (`uhubctl`, gated by `ALLOW_USB_POWER_CYCLE`).

## Local Development on Windows

### Prerequisites

- Node.js 22+
- `ffmpeg` on `PATH` (for live Windows DirectShow webcam capture):
  ```powershell
  winget install Gyan.FFmpeg
  ```
  *(Restart your terminal after installing `ffmpeg`, or use `CAMERA_MODE=mock` if no webcam is attached.)*

### Setup & Run

```powershell
npm.cmd install
npm.cmd run setup:dev
npm.cmd run dev
```

- `npm.cmd run setup:dev` downloads `go2rtc` (`v1.9.9`) into `.tools/go2rtc.exe` and verifies `ffmpeg`.
- `npm.cmd run dev` starts the backend (`http://localhost:8080`) and Vite frontend (`http://localhost:5173`, proxying `/api` and `/ws` to `8080`) concurrently.

### Mock Mode (No Camera Required)

To run the full UI and server lifecycle with simulated video/audio, fault injection (`/api/dev/fault`), and synthetic controls:

```powershell
$env:CAMERA_MODE = "mock"
npm.cmd run dev
```

## Deploying to Raspberry Pi 4B (Portainer + GHCR)

The CI workflow builds multi-arch images (`linux/arm64` and `linux/amd64`) and pushes them to `ghcr.io/tlaanemaa/cambot:latest`.

1. In **Portainer**, create a new **Stack** and paste [`docker-compose.yml`](./docker-compose.yml) (or deploy from your Git repository):
   - Uses `network_mode: host` for direct WebRTC ICE/UDP media (`8555/tcp`, `8555/udp`) and `8080/tcp` HTTP/WS.
   - Uses `privileged: true` for `/dev/video*`, `/dev/snd/*`, USB `ioctl` reset, and `uhubctl` hub power cycling.
   - Persists snapshots, `Camera Off` state, quality preset, and V4L2 control overrides in the `cambot_data` volume (`/data`).
   - Uses `restart: unless-stopped` so the container automatically comes back after power loss or scheduled Tuesday reboots while preserving persisted `Camera Off` state.
2. Adjust `HOST_IP` (default `192.168.1.100`) and optionally uncomment `ACCESS_PIN` before deploying.
3. Connect remotely via **UniFi Teleport VPN** and open:
   ```text
   http://192.168.1.100:8080
   ```

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `8080` | HTTP and WebSocket server port |
| `WEBRTC_PORT` | `8555` | `go2rtc` WebRTC TCP/UDP listen port |
| `GO2RTC_PORT` | `1984` | Internal `go2rtc` API port (loopback) |
| `DATA_DIR` | `./data` (`/data` in Docker) | Persistent storage directory for `state.json` and `snapshots/` |
| `SLEEP_GRACE_SECONDS` | `20` | Grace delay before sleeping after last viewer leaves |
| `VIEWER_IDLE_TIMEOUT_MINUTES` | `30` | Idle viewer inactivity timeout (`0` disables) |
| `MAX_SNAPSHOTS` | `100` | Maximum stored JPEG snapshots before FIFO pruning |
| `MAX_SNAPSHOT_MB` | `500` | Maximum snapshot directory size in MiB before pruning |
| `ALLOW_USB_POWER_CYCLE` | `false` (`true` in `docker-compose.yml`) | Allow Tier 3 `uhubctl` USB hub power-cycle recovery |
| `CAMERA_MODE` | `auto` | Capture mode: `auto`, `linux`, `windows`, or `mock` |
| `ACCESS_PIN` | *(unset)* | Optional PIN to protect UI, API, WebSocket, and stream proxy |
| `HOST_IP` | *(unset)* | Host LAN/VPN IP advertised as a WebRTC ICE candidate |
| `FFMPEG_PATH` | `ffmpeg` | Path or command name for `ffmpeg` |
| `GO2RTC_PATH` | `.tools/go2rtc(.exe)` or `go2rtc` (`/usr/local/bin/go2rtc` in Docker) | Path or command name for `go2rtc` |
| `CAMERA_DEVICE_MATCH` | *(unset)* | Substring filter to select a specific webcam device |
| `AUDIO_DEVICE_MATCH` | *(unset)* | Substring filter to select a specific microphone device |
| `CAMERA_NAME` | *(unset)* | Explicit DirectShow video device name override (Windows) |
| `AUDIO_NAME` | *(unset)* | Explicit DirectShow audio device name override (Windows) |

## Testing the Linux Container Locally (Mock Mode)

```powershell
docker build -t cambot:local .
docker run --rm -p 8080:8080 -e CAMERA_MODE=mock -e ALLOW_USB_POWER_CYCLE=false cambot:local
```

Then open `http://localhost:8080` or check `http://localhost:8080/api/health`.
