# Architecture

```text
Browser WebUI
  -> Bun API
  -> Xvfb virtual display
  -> xfreerdp to Windows/Azure VM OR xtigervncviewer to a raw VNC server
  -> x11vnc + noVNC for browser control
  -> ffmpeg captures Xvfb and PulseAudio
  -> RTMP/RTMPS to YouTube/Twitch
```

The app keeps OBS and livestream encoding off the remote desktop. The remote
machine emits only an RDP or VNC desktop session. The container handles capture,
optional music mixing, and public livestream upload.

## Runtime Processes

- `Xvfb` creates a stable 1920x1080 virtual display.
- `xfreerdp` renders the Windows session into that display.
- `xtigervncviewer` can render a raw VNC source into that display instead.
- `x11vnc` exposes the same display as VNC.
- `noVNC` lets the browser control the VNC session.
- `ffmpeg` captures the virtual display and PulseAudio monitor source.

For VNC sources, remote audio is intentionally out of scope. The stream uses the
configured music source or a generated silent audio input.

## v1 Boundaries

- Webcam overlay is intentionally out of v1.
- Background music is supported as an uploaded looping audio file.
- Hardware encoding is intentionally out of v1 for portability.
