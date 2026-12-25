"""Offline integration check. Run only in a disposable Studio image with no mounts."""
import ctypes as c
import os
import subprocess as sp
import socket
import time
import json
import urllib.request as http
from urllib.error import HTTPError

def api(endpoint, body=None):
    payload = json.dumps(body).encode() if body is not None else None
    with http.urlopen("http://127.0.0.1:3000/api/" + endpoint, payload, timeout=12) as response:
        return json.load(response)

def wait_for(check):
    for _ in range(100):
        if check():
            return
        time.sleep(.05)
    raise AssertionError("condition timed out")

assert os.environ['X11_SOURCE_DISPLAY'] == ':1'
assert os.environ['X11_SOURCE_AUTHORITY'] == '/tmp/test-auth'
open('/tmp/test-auth', 'xb').close()
sp.Popen(['Xvfb', ':1', '-screen', '0', '1024x768x24', '-nolisten', 'tcp', '-ac'])
wait_for(lambda: os.path.exists('/tmp/.X11-unix/X1'))
sp.Popen(['openbox'], env=dict(os.environ, DISPLAY=':1'))
def listening(port):
    with socket.socket() as sock:
        return sock.connect_ex(("127.0.0.1", port)) == 0

wait_for(lambda: listening(3001) and listening(3000) and listening(6080))
from urllib.parse import urlparse, parse_qs, urljoin
settings = api("runtime-config")
assert settings["x11Enabled"]
preview = settings["noVncUrl"]
path = parse_qs(urlparse(preview).query)["path"][0]
assert urljoin(preview, path) == "/preview/websockify"
with http.urlopen("http://127.0.0.1:3000" + preview) as response:
    assert b"noVNC" in response.read()
try:
    api("sessions/connect", {"type":"x11"})
    raise AssertionError("captured with no MT5 window")
except HTTPError as e:
    assert e.code == 400
x = c.CDLL("libX11.so.6")
x.XOpenDisplay.restype = c.c_void_p
src = c.c_void_p(x.XOpenDisplay(b':1'))
dst = c.c_void_p(x.XOpenDisplay(b':99'))
assert src and dst
x.XGetImage.restype = c.c_void_p

def window(name, color):
    w = x.XCreateSimpleWindow(src, x.XDefaultRootWindow(src), 0, 0, 640, 480, 0, 0, color)
    x.XSetClassHint(src, w, (c.c_char_p * 2)(name, name))
    x.XMapRaised(src, w)
    x.XSync(src, 0)
    time.sleep(.25)
    return w

def pixel(display, y=360):
    img = c.c_void_p(x.XGetImage(display, x.XDefaultRootWindow(display), 640, y, 1, 1, -1, 2))
    value = x.XGetPixel(img, 0, 0)
    x.XDestroyImage(img)
    return value

target = window(b'terminal64.exe', 0xff0000)
cover = window(b'other', 0x00ff00)
assert pixel(src) == 0x00ff00
assert api("sessions/connect", {"type":"x11"})["source"] == "connected"
wait_for(lambda: pixel(dst) == 0xff0000)
assert pixel(src) == 0x00ff00
x.XResizeWindow(src, target, 640, 180)
x.XSync(src, 0)
wait_for(lambda: pixel(dst, 60) == 0 and pixel(dst) == 0xff0000)
x.XSetWindowBackground(src, target, 0x0000ff)
x.XClearWindow(src, target)
x.XSync(src, 0)
wait_for(lambda: pixel(dst) == 0x0000ff)
# Both the sender and the receiver run on loopback with Docker networking off.
for height, bitrate in [(720, 3500), (1080, 6000)]:
    width = height * 16 // 9
    url = 'rtmp://127.0.0.1:1935/live'
    path = f'/tmp/check-{height}.flv'
    receiver = sp.Popen(['ffmpeg', '-v', 'error', '-listen', '1', '-i', url + '/test',
                         '-c', 'copy', path])
    time.sleep(.4)
    api("stream/start", {"stream": {
        "ingestUrl": url, "streamKey": "test", "fps": 30,
        "resolution": {"width": width, "height": height}, "videoBitrateKbps": bitrate,
    }, "musicSource": {"kind":"none"}})
    time.sleep(4)
    if height == 720:
        api("stream/stop", {})
    else:
        x.XUnmapWindow(src, target)
        x.XSync(src, 0)
        wait_for(lambda: api("status")["stream"] == "failed")
    receiver.wait(timeout=10)
    info = json.loads(sp.check_output(['ffprobe', '-v', 'error', '-show_streams',
                                      '-of', 'json', path]))['streams']
    video = next(track for track in info if track['codec_type'] == 'video')
    assert (video['width'], video['height'], video['r_frame_rate']) == (width, height, '30/1')
    assert any(track['codec_name'] == 'aac' for track in info)
    print(f'PASS: {width}x{height} 30 fps with AAC via loopback RTMP')

x.XSync(src, 0)
wait_for(lambda: api("status")["source"] == "failed")
assert api("sessions/connect", {"type":"x11","mode":"desktop"})["source"] == "connected"
wait_for(lambda: pixel(dst) == 0x00ff00)
assert api("sessions/disconnect", {})["source"] == "idle"
print('PASS: missing window, occlusion, resize, redraw, unmap, desktop, disconnect')
