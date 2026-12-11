# Product Spec: Home Webcam Viewer

## Overview
A self-hosted web application that streams a USB webcam (**Logitech C930e**) connected to a **Raspberry Pi** (running Docker/Portainer) to a webpage. The primary use case is remotely checking in on my home while away on a **2-week trip**. I will develop/test it on **Windows**, then deploy it to the Linux Raspberry Pi.

## Core Requirements

### 1. On-Demand Camera Lifecycle (No 24/7 Wear)
- **Auto on/off:** The camera stays powered off when nobody is watching (camera LED off, minimal heat/wear).
- **Automatic wake & sleep:** Opening the webpage wakes the camera and starts streaming; closing or backgrounding the page puts the camera back to sleep after a short grace period (so quick refreshes don't flap the camera).
- **Multiple viewers:** More than one device/tab should be able to watch at the same time without conflicting over the camera.
- **Manual override:** A manual Privacy / Force-Off toggle in the UI to keep the camera off regardless of open tabs.

### 2. Remote-Friendly Live Viewing
- Smooth, low-latency live video accessible from desktop and mobile browsers.
- Must work reliably over imperfect travel connections (mobile data, hotel Wi-Fi), with graceful degradation if network conditions are restrictive.
- Ability to grab a quick still snapshot on demand.

### 3. Unattended Reliability (2-Week Trip)
- Must run reliably for weeks without physical access to the Raspberry Pi.
- Automatic recovery if the stream freezes, drops, or the USB camera locks up or re-enumerates.
- A manual "Reset Camera" action in the webpage in case I need to force a recovery remotely.
- Automatic restart if the app crashes or the Pi reboots.

### 4. Polished, "Cool" Web Experience
- Modern, sleek "control deck" aesthetic—not just a bare video box on a plain page.
- Full-bleed responsive video feed with clean, auto-hiding controls and fullscreen support.
- Distinct, well-designed states for **Standby / Sleeping**, **Waking Up**, **Live**, **Privacy Off**, and **Error / Recovering**.
- Live status & telemetry display (camera state, active viewer count, stream framerate/quality, and Raspberry Pi health/temperature).
- Remote camera adjustments exposed in the UI (e.g., zoom/pan/tilt, focus, brightness/exposure, and quality/resolution presets).

### 5. Environment & Deployment Constraints
- Runs as a containerized app deployable via **Portainer** on a **Raspberry Pi (Linux)** with the Logitech C930e plugged in.
- Needs a smooth local workflow on **Windows** for building and testing before deploying to the Pi.

## Open Questions to Clarify Before Designing
- Which Raspberry Pi model I'm using.
- How I will access the app remotely during the trip and what level of login/access control is needed.
- Whether audio is needed or video-only.