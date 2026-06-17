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
