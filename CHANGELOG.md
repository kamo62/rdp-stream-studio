## 0.3.0 - 2026-12-25 (Minor)

- Added opt-in local X11 capture for an MT5 window or the entire desktop,
  with a view-only preview, resize handling and explicit reconnection on source loss.
- Limited X11 encoder threads, refreshed changed regions and set the capture
  rate explicitly for 720p30 and 1080p30.
- Disabled music by default for new forms and kept saved preferences.
- Combined preview, WebSocket and Studio on one port. Remove legacy 6080 mappings.
- Added configurable deployment settings and paused hidden-tab polling and X11 preview.
- Added a Linux Docker launcher and an offline RTMP integration test.

## 0.2.0 - 2026-05-25 (Minor)

Release impact: Minor because this adds backward-compatible VNC source support,
new source configuration fields, Docker runtime dependencies, and recovery
payload support without breaking existing RDP clients.

- Added configurable RDP/VNC source selection with VNC host, port, optional
  password, display size, shared, and view-only options.
- Added TigerVNC runtime support while keeping noVNC as the browser control
  surface for the local virtual display.
- Added VNC stream recovery support and legacy RDP recovery compatibility.
- Added music-only or silent audio handling for VNC sources.
- Normalized the source host so a pasted URL (scheme, credentials, or path) is
  reduced to a bare hostname or IP, and rejected a host that includes a port.
