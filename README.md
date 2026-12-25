# RDP Stream Studio

RDP Stream Studio is a Docker-hosted broadcast control surface for streaming a
remote desktop without running OBS, ffmpeg, or a full livestream encoder on that
remote machine.

The original use case is cost-aware livestreaming from an Azure VM:

```text
Azure VM screen
  -> lightweight RDP or VNC session
  -> local Docker container
  -> ffmpeg livestream upload to YouTube, Twitch, or any RTMP endpoint
```

The VM only sends a remote desktop session. The container handles capture,
encoding, audio routing, and the final outbound livestream.

## Why This Exists

Running OBS or ffmpeg directly on a cloud VM can make the VM responsible for the
full livestream upload. For long-running streams, that can create avoidable cloud
egress costs and makes stream tuning harder to control.

RDP Stream Studio keeps the heavy streaming work outside the VM:

- connect to a remote desktop over RDP or raw VNC;
- view and control that session through an embedded noVNC browser surface;
- capture the same virtual display inside the container;
- stream the captured display to YouTube, Twitch, or another RTMP/RTMPS target.

It is not a replacement for OBS as a full production switcher. It is a focused
tool for turning a remote desktop session into a livestream from a machine you
control locally.

## Current Features

- Browser-based "Transmission Deck" UI.
- RDP, VNC and local MT5 (X11) sources.
- Embedded noVNC remote-control preview.
- RTMP/RTMPS stream setup for YouTube, Twitch, or a custom endpoint.
- 1080p30 and 720p30 profiles.
- Optional background music upload or YouTube music URL.
- PulseAudio routing inside the container.
- Redacted logs for RDP passwords and stream keys.
- Bottom log drawer with copy and UI-only clear controls.
- Docker runtime with FreeRDP, TigerVNC, Xvfb, x11vnc, noVNC, PulseAudio, and ffmpeg.

## Architecture

```text
apps/web
  React + Vite browser UI

apps/server
  Bun API and process supervisor

packages/shared
  TypeScript schemas and shared helpers

docker
  Container entrypoint for Xvfb, PulseAudio, noVNC, x11vnc, and the Bun server
```

At runtime, the server supervises two main process groups:

- `xfreerdp3` connects to the Windows VM and renders into the virtual X display.
- `xtigervncviewer` can alternatively connect to a raw VNC server and render
  into the same virtual X display.
- `ffmpeg` captures that virtual display and PulseAudio monitor source, then
  pushes the encoded stream to the configured RTMP endpoint.

## Quick Start

Install dependencies and verify the app:

```bash
bun install
bun test
bun run typecheck
bun run lint
bun run build
```

Build and run the Docker image:

```bash
docker build -t rdp-stream-studio .
docker run --rm -p 127.0.0.1:3000:3000 rdp-stream-studio
```

Open http://127.0.0.1:3000. The UI, API, preview at `/preview/vnc.html` and
WebSocket at `/preview/websockify` share one port. nginx forwards requests
inside the container. Keep the internal VNC and websockify ports private.
When upgrading from the two-port setup, remove the old 6080 mapping and
unset `PUBLIC_NOVNC_URL` to use the integrated preview.

noVNC is proxied through websockify with heartbeat pings enabled by default so
long-running browser control sessions are less likely to be dropped by idle
network intermediaries:

```text
WEBSOCKIFY_HEARTBEAT_SECONDS=30
```

## Stream MT5 from a local Selkies desktop

On a Linux Docker host with overlay2, a running desktop on display `:1` and
a persistent `/config` mount, run these commands from the repository root.
Copy the example once and edit `MT5_CONTAINER` to match the running desktop.

```bash
docker build -t rdp-stream-studio:local .
cp -n .env.example .env
# Edit .env before starting the launcher
./docker/run-local-x11.sh
```

The launcher reads literal KEY=value lines without shell expansion or quotes.
Exported variables override the file. Positional container and image names
override both. Use `X11_SOURCE_DISPLAY` and `X11_AUTHORITY_PATH` for a different
display and cookie path relative to /config. `STUDIO_DATA` names a persistent
Docker volume. Use a separate volume per instance. Optional `STUDIO_CPUS` and
`STUDIO_MEMORY` set Docker limits, for example 2 and 640m. A memory limit
also disables swap for Studio. Leave both blank for Docker defaults.

### Access options

- **Local**. Keep `BIND_ADDRESS=127.0.0.1` and `STUDIO_PORT=3000`. For a remote
  server run `ssh -N -L 3000:127.0.0.1:3000 user@host`, then open http://127.0.0.1:3000.
- **Trusted LAN**. Bind to the host's private interface and restrict access
  to trusted devices. Anyone who can reach Studio can control it. Prefer an
  authenticated HTTPS proxy even on a shared LAN.
- **Traefik**. With Traefik on the host network, keep the loopback defaults.
  Add the following to the file provider, substituting your hostname,
  entry point and existing authentication middleware. Configure DNS and TLS
  for your domain. Allow WebSocket upgrades and preserve the Host header.
  The router covers the entire hostname, including the preview and API.

```yaml
http:
  routers:
    stream:
      rule: Host(`stream.example.com`)
      entryPoints: [websecure]
      tls: {}
      middlewares: [your-auth]
      service: stream
  services:
    stream:
      loadBalancer:
        servers:
          - url: http://127.0.0.1:3000
```

For bridge-networked Traefik, use a shared private Docker network and the
Studio container name instead of the proxy's loopback. Leave `PREVIEW_PORT`
empty. If set, it publishes a second alias for the **whole** Studio gateway,
which needs the same protection. Only set `PUBLIC_NOVNC_URL` for an independently
protected preview. Studio itself has no login.

The X socket and Xauthority file are mounted read-only, but the cookie grants
broad access to the desktop. Only run a trusted Studio image. Restart the
launcher if the desktop replaces its socket or cookie. The launcher disables
automatic broadcast restart. Review the preview before starting a broadcast.

### Using the preview

1. Choose **Start Source → MT5 direct (local X11)**. Leave window mode selected
   and keep exactly one visible main window with WM_CLASS `terminal64.exe`.
2. Check the preview for account numbers, balances and trades. Other windows
   and separate dialogs are excluded. Minimise or close MT5 and the stream
   stops. Preview the same mode again before restarting. Desktop mode includes
   everything on screen, including unrelated apps and notifications.
3. Use Selkies for control. Studio mirrors changed areas to its own fixed
   canvas, preserving aspect ratio with black bars. The browser preview uses
   noVNC locally. Hidden tabs pause X11 preview and status polling while the encoder continues. The MT5 desktop needs no VNC service or open browser tab.
4. Start with **720p30** on shared CPUs. Select **1080p30** for extra detail
   if the source has sufficient resolution and the server has headroom.
   X11 audio defaults to silence. Check any saved music selection before going live.

For other deployments mount the X socket at `/tmp/.X11-unix/X1`, set
`X11_SOURCE_DISPLAY=:1` and point `X11_SOURCE_AUTHORITY` at the mounted
cookie file. Match the desktop hostname for local Xauthority entries.
Keep the Studio display separate (default `:99`). Without these settings
X11 is disabled.

Run the isolated test after building. It creates a synthetic desktop and a
loopback RTMP receiver, with external networking disabled.

```bash
docker run --rm -i --network none -e X11_SOURCE_DISPLAY=:1 \
  -e X11_SOURCE_AUTHORITY=/tmp/test-auth -e RDP_WIDTH=1280 -e RDP_HEIGHT=720 \
  --entrypoint bash rdp-stream-studio:local \
  -c '/entrypoint.sh >/tmp/start.log 2>&1 & python3 -u -' < docker/test-x11.py
```

## Streaming Defaults

- Resolution: 1920x1080
- FPS: 30
- Video codec: H.264 via `libx264`
- Audio codec: AAC
- Audio bitrate: 128 kbps
- Audio sample rate: 44.1 kHz
- Keyframe interval: 2 seconds
- Rate control: constrained bitrate with `-b:v`, `-maxrate`, and `-bufsize`
- Output profiles: 1080p30 at 6000 kbps by default, with a 720p30 at 3500 kbps
  fallback for stability.

The 720p profile captures the full 1920x1080 RDP display and scales it down in
ffmpeg, rather than cropping the desktop.

## Background Music

The stream modal can use no music, an uploaded audio file, or a YouTube music
video URL. New forms start with music off. The suggested URL is the Lofi Girl 3-hour jazz lofi mix:

```text
https://www.youtube.com/watch?v=CBSlu_VMS9U
```

For YouTube URLs, the server uses `yt-dlp` to cache the selected audio in
`MUSIC_UPLOAD_DIR` and then loops that cached file in ffmpeg. This avoids
long-running stream failures from expired signed media URLs.

The Docker image includes `yt-dlp` and Node.js for YouTube extraction. If you run
the server directly outside Docker, install `yt-dlp` and Node.js locally first.

Only use music that you are allowed to rebroadcast, and include the attribution
required by the source. For the default Lofi Girl source, include:

```text
Music provided by Lofi Girl: https://www.youtube.com/@LofiGirl
```

## Example YouTube RTMP Setup

In the app:

1. Click `Start Source`, choose `RDP`, and enter the Windows VM RDP details.
2. Wait for the noVNC preview to show the remote desktop.
3. Click `Start Stream`.
4. Choose `YouTube`.
5. Use YouTube's ingest URL, usually:

```text
rtmp://a.rtmp.youtube.com/live2
```

6. Paste your YouTube stream key.
7. Start the stream.

## Stream Recovery

When a stream starts, the server writes the last stream settings to
`MUSIC_UPLOAD_DIR/last-stream.json`. The app marks that record as stopped only
when the user explicitly stops the stream. If `ffmpeg` exits unexpectedly or the
container restarts while a stream was marked active, `/api/status` exposes a
redacted recovery summary and the UI shows `Restart Saved`.

Automatic restart is enabled by default. It retries interrupted streams with
backoff, and after a container restart it can recreate the saved RDP session
before restarting ffmpeg.

Useful restart controls:

```text
AUTO_RESTART_STREAM=true
AUTO_RESTART_MAX_ATTEMPTS=12
AUTO_RESTART_INITIAL_DELAY_MS=5000
AUTO_RESTART_MAX_DELAY_MS=60000
AUTO_RESTART_STARTUP_DELAY_MS=15000
AUTO_RESTART_RDP_WARMUP_MS=8000
AUTO_RESTART_STABLE_AFTER_MS=60000
```

The recovery file is written with `0600` permissions because it contains the
private stream key and source password needed for automatic restart. Keep
`MUSIC_UPLOAD_DIR` on trusted storage and do not commit or share
`last-stream.json`.

## Source Defaults

The app can prefill source fields from environment variables. Passwords are not
prefilled through runtime config.

```text
RDP_DEFAULT_HOST=rdp.example.com
RDP_DEFAULT_PORT=3389
RDP_DEFAULT_DOMAIN=
RDP_DEFAULT_USERNAME=
RDP_DEFAULT_WIDTH=1920
RDP_DEFAULT_HEIGHT=1080

VNC_DEFAULT_HOST=
VNC_DEFAULT_PORT=5900
VNC_DEFAULT_WIDTH=1920
VNC_DEFAULT_HEIGHT=1080
VNC_DEFAULT_SHARED=true
VNC_DEFAULT_VIEW_ONLY=false
```

VNC source mode expects a raw VNC/RFB endpoint such as `host:5900`. A noVNC web
URL, including this app's own browser preview URL, is not a raw VNC source.

## Security Notes

This is an early public version intended for trusted local or private-network
use.

- Do not expose the container directly to the public internet.
- Put authentication and TLS in front of it before any shared deployment.
- RDP/VNC passwords and stream keys are redacted in logs, but they are still handled
  by the running process in memory.
- The stream recovery file stores the last stream key and source password on disk
  so interrupted streams can be restarted automatically.
- Treat stream keys like passwords and rotate them if they are exposed.

## Roadmap Ideas

- Saved source profiles.
- Additional stream profiles beyond 720p30 and 1080p30.
- Hardware encoder support where available.
- Authentication for shared deployments.
- More robust audio mixing controls.
- SSE or WebSocket log streaming instead of polling.
