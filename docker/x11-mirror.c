/*
 * x11-mirror: mirror a remote X11 desktop, or only the MT5 terminal window,
 * onto the local studio display.
 *
 * Usage: x11-mirror window|desktop
 *   DISPLAY / XAUTHORITY   local destination display
 *   X11_SOURCE_DISPLAY     source display, e.g. :1
 *   X11_SOURCE_AUTHORITY   absolute path to the source cookie file
 *
 * Prints READY once the first frame is on the destination. Exits non-zero on
 * any failure, including loss of the source window. Window mode reads only the
 * XComposite pixmap of the matched window and never reads the source root.
 *
 * Build: gcc -O2 -Wall -Wextra -o x11-mirror x11-mirror.c \
 *          -lXcomposite -lXdamage -lXfixes -lXrender -lX11 -lm
 */
#define _GNU_SOURCE
#include <errno.h>
#include <math.h>
#include <poll.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include <X11/Xatom.h>
#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <X11/extensions/Xcomposite.h>
#include <X11/extensions/Xdamage.h>
#include <X11/extensions/Xfixes.h>
#include <X11/extensions/Xrender.h>

#define TARGET_CLASS "terminal64.exe"
#define FRAME_NS 33333334LL     /* at most 30 fps */
#define SETTLE_NS 150000000LL   /* time for the app to repaint after a bind */
#define IDLE_NS 1000000000LL    /* liveness check when nothing changes */
#define MAX_FAILURES 30

static Display *src, *dst;
static int window_mode;
static int src_error;

/* Source state. */
static Window src_root, src_win;
static Pixmap src_pix;
static int src_w, src_h, src_bw;
static Damage damage;
static XserverRegion region;
static int damage_event;
static Atom a_client_list, a_wm_state, a_net_state, a_net_hidden;

/* Destination state. */
static Window dst_root, dst_win;
static int dst_w, dst_h;
static Pixmap stage;
static Picture stage_pic, dst_pic;
static GC stage_gc, dst_gc;
static int stage_w, stage_h;
static int out_x, out_y, out_w, out_h;

__attribute__((noreturn, format(printf, 1, 2)))
static void die(const char *fmt, ...)
{
    va_list ap;

    fputs("x11-mirror: ", stderr);
    va_start(ap, fmt);
    vfprintf(stderr, fmt, ap);
    va_end(ap);
    fputc('\n', stderr);
    exit(1);
}

static int on_error(Display *d, XErrorEvent *e)
{
    /* Source windows can vanish at any time, so callers check src_error. */
    if (src && d == src) {
        src_error = e->error_code;
        return 0;
    }
    die("destination X error %d (request %d.%d)", e->error_code,
        e->request_code, e->minor_code);
    return 0;
}

static long long now_ns(void)
{
    struct timespec ts;

    clock_gettime(CLOCK_MONOTONIC, &ts);
    return ts.tv_sec * 1000000000LL + ts.tv_nsec;
}

/* Returns the item count of a format 32 property; *out needs XFree if set. */
static unsigned long get_longs(Window w, Atom prop, Atom type, long **out)
{
    Atom actual;
    int format;
    unsigned long count = 0, left = 0;
    unsigned char *data = NULL;

    *out = NULL;
    if (XGetWindowProperty(src, w, prop, 0, 65536, False, type, &actual,
                           &format, &count, &left, &data) != Success)
        return 0;
    if (actual != type || format != 32 || !data) {
        if (data)
            XFree(data);
        return 0;
    }
    *out = (long *)data;
    return count;
}

static int in_client_list(Window w)
{
    long *list;
    unsigned long i, n = get_longs(src_root, a_client_list, XA_WINDOW, &list);
    int found = 0;

    for (i = 0; i < n && !found; i++)
        found = (Window)list[i] == w;
    if (list)
        XFree(list);
    return found;
}

static int is_viewable(Window w)
{
    XWindowAttributes a;

    return XGetWindowAttributes(src, w, &a) && a.map_state == IsViewable &&
           a.class == InputOutput && !a.override_redirect;
}

static int is_target(Window w)
{
    XClassHint hint = {0};
    Window owner;
    long *v;
    unsigned long i, n;
    int ok;

    if (!is_viewable(w) || !XGetClassHint(src, w, &hint))
        return 0;
    ok = hint.res_class && strcmp(hint.res_class, TARGET_CLASS) == 0;
    if (hint.res_name)
        XFree(hint.res_name);
    if (hint.res_class)
        XFree(hint.res_class);
    if (!ok || XGetTransientForHint(src, w, &owner))
        return 0;

    n = get_longs(w, a_wm_state, a_wm_state, &v);
    if (n && v[0] != NormalState)
        ok = 0;
    if (v)
        XFree(v);

    n = get_longs(w, a_net_state, XA_ATOM, &v);
    for (i = 0; i < n; i++)
        if ((Atom)v[i] == a_net_hidden)
            ok = 0;
    if (v)
        XFree(v);
    return ok;
}

static Window find_target(void)
{
    long *list;
    unsigned long i, n = get_longs(src_root, a_client_list, XA_WINDOW, &list);
    Window match = None;
    int matches = 0;

    for (i = 0; i < n; i++) {
        if (is_target((Window)list[i])) {
            match = (Window)list[i];
            matches++;
        }
    }
    if (list)
        XFree(list);
    if (matches != 1)
        die("expected exactly one visible %s window, found %d", TARGET_CLASS,
            matches);
    return match;
}

static void check_target(void)
{
    if (window_mode && (!in_client_list(src_win) || !is_target(src_win)))
        die("source window lost");
}

static void check_format(Window w)
{
    XWindowAttributes a;

    if (!XGetWindowAttributes(src, w, &a))
        die("source window lost");
    if ((a.depth != 24 && a.depth != 32) || a.visual->red_mask != 0xff0000 ||
        a.visual->green_mask != 0xff00 || a.visual->blue_mask != 0xff)
        die("unsupported source pixel format (depth %d)", a.depth);
}

static void request_repaint(Window w)
{
    XWindowAttributes a;
    Window root, parent, *kids = NULL;
    unsigned int i, n = 0;

    if (!XGetWindowAttributes(src, w, &a) || a.map_state != IsViewable ||
        a.class != InputOutput)
        return;
    XClearArea(src, w, 0, 0, 0, 0, True);
    if (XQueryTree(src, w, &root, &parent, &kids, &n)) {
        for (i = 0; i < n; i++)
            request_repaint(kids[i]);
        if (kids)
            XFree(kids);
    }
}

/* Reads the source geometry and, in window mode, names its current pixmap. */
static int bind_source(void)
{
    Window r;
    int x, y;
    unsigned int w, h, bw, depth, pw, ph, pbw;
    GC gc;

    if (src_pix) {
        XFreePixmap(src, src_pix);
        src_pix = None;
    }
    if (!XGetGeometry(src, src_win, &r, &x, &y, &w, &h, &bw, &depth))
        return 0;
    if (window_mode) {
        XSync(src, False);
        src_error = 0;
        src_pix = XCompositeNameWindowPixmap(src, src_win);
        XSync(src, False);
        if (src_error) {
            src_pix = None;
            return 0;
        }
        if (!XGetGeometry(src, src_pix, &r, &x, &y, &pw, &ph, &pbw, &depth) ||
            pw != w + 2 * bw || ph != h + 2 * bw)
            return 0;
        /*
         * The server seeds a new composite pixmap with whatever was on screen
         * at that spot, which can include windows covering the terminal. Blank
         * it and have the app repaint, so those pixels are never mirrored.
         */
        gc = XCreateGC(src, src_pix, 0, NULL);
        XSetForeground(src, gc, 0);
        XFillRectangle(src, src_pix, gc, 0, 0, pw, ph);
        XFreeGC(src, gc);
        request_repaint(src_win);
        XSync(src, False);
    }
    src_w = (int)w;
    src_h = (int)h;
    src_bw = window_mode ? (int)bw : 0;
    return 1;
}

static void open_displays(void)
{
    const char *dst_name = getenv("DISPLAY");
    const char *src_name = getenv("X11_SOURCE_DISPLAY");
    const char *auth = getenv("X11_SOURCE_AUTHORITY");
    const char *old = getenv("XAUTHORITY");
    char *saved = NULL;

    if (!dst_name || !*dst_name)
        die("DISPLAY is not set");
    if (!src_name || !*src_name)
        die("X11_SOURCE_DISPLAY is not set");
    if (!auth || auth[0] != '/')
        die("X11_SOURCE_AUTHORITY must be an absolute path");
    if (access(auth, R_OK) != 0)
        die("cannot read X11_SOURCE_AUTHORITY: %s", strerror(errno));
    if (strcmp(dst_name, src_name) == 0)
        die("source and destination displays are the same");
    if (old && !(saved = strdup(old)))
        die("out of memory");

    if (!(dst = XOpenDisplay(dst_name)))
        die("cannot open destination display");
    if (setenv("XAUTHORITY", auth, 1) != 0)
        die("cannot set XAUTHORITY");
    if (!(src = XOpenDisplay(src_name)))
        die("cannot open source display");
    if (saved)
        setenv("XAUTHORITY", saved, 1);
    else
        unsetenv("XAUTHORITY");
    free(saved);
}

static void setup_source(void)
{
    int ev, err, major, minor;

    src_root = DefaultRootWindow(src);
    if (!XFixesQueryExtension(src, &ev, &err) ||
        !XFixesQueryVersion(src, &major, &minor) || major < 2)
        die("source display lacks XFixes 2");
    if (!XDamageQueryExtension(src, &damage_event, &err) ||
        !XDamageQueryVersion(src, &major, &minor))
        die("source display lacks XDamage");

    if (window_mode) {
        if (!XCompositeQueryExtension(src, &ev, &err) ||
            !XCompositeQueryVersion(src, &major, &minor) ||
            (major == 0 && minor < 2))
            die("source display lacks XComposite 0.2");
        a_client_list = XInternAtom(src, "_NET_CLIENT_LIST", False);
        a_wm_state = XInternAtom(src, "WM_STATE", False);
        a_net_state = XInternAtom(src, "_NET_WM_STATE", False);
        a_net_hidden = XInternAtom(src, "_NET_WM_STATE_HIDDEN", False);
        XSelectInput(src, src_root, PropertyChangeMask);
        src_win = find_target();
        XSelectInput(src, src_win, StructureNotifyMask | PropertyChangeMask);
        /* Catches changes made before the event selection took effect. */
        check_target();
    } else {
        src_win = src_root;
        XSelectInput(src, src_root, StructureNotifyMask);
    }
    check_format(src_win);

    XSync(src, False);
    src_error = 0;
    if (window_mode)
        XCompositeRedirectWindow(src, src_win, CompositeRedirectAutomatic);
    damage = XDamageCreate(src, src_win, XDamageReportNonEmpty);
    region = XFixesCreateRegion(src, NULL, 0);
    XSync(src, False);
    if (src_error)
        die("cannot set up source capture (X error %d)", src_error);
}

static void setup_destination(void)
{
    int ev, err, screen = DefaultScreen(dst);
    Visual *visual = DefaultVisual(dst, screen);
    XRenderPictFormat *format;
    XSetWindowAttributes a = {0};

    if (DefaultDepth(dst, screen) != 24 || visual->red_mask != 0xff0000 ||
        visual->green_mask != 0xff00 || visual->blue_mask != 0xff)
        die("destination display must be 24-bit RGB");
    if (!XRenderQueryExtension(dst, &ev, &err) ||
        !(format = XRenderFindVisualFormat(dst, visual)))
        die("destination display lacks XRender");

    dst_root = RootWindow(dst, screen);
    dst_w = DisplayWidth(dst, screen);
    dst_h = DisplayHeight(dst, screen);
    XSelectInput(dst, dst_root, StructureNotifyMask);

    a.override_redirect = True;
    a.background_pixel = BlackPixel(dst, screen);
    a.event_mask = ExposureMask;
    dst_win = XCreateWindow(dst, dst_root, 0, 0, dst_w, dst_h, 0, 24,
                            InputOutput, visual,
                            CWOverrideRedirect | CWBackPixel | CWEventMask, &a);
    XStoreName(dst, dst_win, "x11-mirror");
    dst_pic = XRenderCreatePicture(dst, dst_win, format, 0, NULL);
    dst_gc = XCreateGC(dst, dst_win, 0, NULL);
    XSetForeground(dst, dst_gc, BlackPixel(dst, screen));
}

static void layout(void)
{
    XTransform t = {{{0}}};

    if ((long long)dst_w * stage_h <= (long long)dst_h * stage_w) {
        out_w = dst_w;
        out_h = (int)((long long)stage_h * dst_w / stage_w);
    } else {
        out_h = dst_h;
        out_w = (int)((long long)stage_w * dst_h / stage_h);
    }
    if (out_w < 1)
        out_w = 1;
    if (out_h < 1)
        out_h = 1;
    out_x = (dst_w - out_w) / 2;
    out_y = (dst_h - out_h) / 2;

    t.matrix[0][0] = XDoubleToFixed((double)stage_w / out_w);
    t.matrix[1][1] = XDoubleToFixed((double)stage_h / out_h);
    t.matrix[2][2] = XDoubleToFixed(1.0);
    XRenderSetPictureTransform(dst, stage_pic, &t);
    XRenderSetPictureFilter(dst, stage_pic,
                            out_w == stage_w && out_h == stage_h
                                ? FilterNearest
                                : FilterBilinear,
                            NULL, 0);
}

static void resize_stage(int w, int h)
{
    XRenderPictureAttributes a = {0};

    if (stage) {
        XRenderFreePicture(dst, stage_pic);
        XFreeGC(dst, stage_gc);
        XFreePixmap(dst, stage);
    }
    stage_w = w;
    stage_h = h;
    stage = XCreatePixmap(dst, dst_win, w, h, 24);
    stage_gc = XCreateGC(dst, stage, 0, NULL);
    a.repeat = RepeatPad;
    stage_pic = XRenderCreatePicture(
        dst, stage, XRenderFindVisualFormat(dst, DefaultVisual(dst, DefaultScreen(dst))),
        CPRepeat, &a);
    layout();
}

/* Scales one rectangle of the staging pixmap onto the window. */
static void paint(int x, int y, int w, int h)
{
    double sx = (double)out_w / stage_w, sy = (double)out_h / stage_h;
    int x0 = (int)floor(x * sx) - 2, y0 = (int)floor(y * sy) - 2;
    int x1 = (int)ceil((x + w) * sx) + 2, y1 = (int)ceil((y + h) * sy) + 2;

    if (x0 < 0)
        x0 = 0;
    if (y0 < 0)
        y0 = 0;
    if (x1 > out_w)
        x1 = out_w;
    if (y1 > out_h)
        y1 = out_h;
    XRenderComposite(dst, PictOpSrc, stage_pic, None, dst_pic, x0, y0, 0, 0,
                     out_x + x0, out_y + y0, x1 - x0, y1 - y0);
}

static void paint_all(void)
{
    int right = dst_w - out_x - out_w, bottom = dst_h - out_y - out_h;

    if (out_y > 0)
        XFillRectangle(dst, dst_win, dst_gc, 0, 0, dst_w, out_y);
    if (bottom > 0)
        XFillRectangle(dst, dst_win, dst_gc, 0, out_y + out_h, dst_w, bottom);
    if (out_x > 0)
        XFillRectangle(dst, dst_win, dst_gc, 0, 0, out_x, dst_h);
    if (right > 0)
        XFillRectangle(dst, dst_win, dst_gc, out_x + out_w, 0, right, dst_h);
    paint(0, 0, stage_w, stage_h);
}

/* Returns 1 when a frame was drawn, 0 when nothing changed, -1 to rebind. */
static int mirror_frame(int full)
{
    XRectangle box = {0}, *rects;
    int count = 0, x = 0, y = 0, w = src_w, h = src_h;
    XImage *img;

    /* Clear damage before reading, so later drawing raises a new event. */
    XDamageSubtract(src, damage, None, region);
    if (!full) {
        rects = XFixesFetchRegionAndBounds(src, region, &count, &box);
        if (rects) {
            XFree(rects);
            x = box.x < 0 ? 0 : box.x;
            y = box.y < 0 ? 0 : box.y;
            w = box.x + box.width;
            h = box.y + box.height;
            w = (w > src_w ? src_w : w) - x;
            h = (h > src_h ? src_h : h) - y;
            if (count == 0 || w <= 0 || h <= 0)
                return 0;
        }
    }

    img = XGetImage(src, window_mode ? src_pix : src_root, src_bw + x,
                    src_bw + y, w, h, AllPlanes, ZPixmap);
    /* A pixmap outlives its window, so recheck before showing the pixels. */
    if (window_mode && !is_viewable(src_win))
        die("source window lost");
    if (!img)
        return -1;
    if (img->bits_per_pixel != 32)
        die("unsupported source image format");

    if (stage_w != src_w || stage_h != src_h)
        resize_stage(src_w, src_h);
    img->depth = 24;
    XPutImage(dst, stage, stage_gc, img, 0, 0, x, y, w, h);
    XDestroyImage(img);
    if (full)
        paint_all();
    else
        paint(x, y, w, h);
    XFlush(dst);
    return 1;
}

int main(int argc, char **argv)
{
    int dirty = 1, full = 1, rebind = 1, failures = 0, ready = 0;
    long long next = 0, checked;

    if (argc == 2 && strcmp(argv[1], "window") == 0)
        window_mode = 1;
    else if (argc != 2 || strcmp(argv[1], "desktop") != 0)
        die("usage: x11-mirror window|desktop");

    XSetErrorHandler(on_error);
    open_displays();
    setup_destination();
    setup_source();
    checked = now_ns();

    for (;;) {
        XEvent e;
        long long now, wait;
        int recheck = 0, repaint = 0;

        while (XPending(src)) {
            XNextEvent(src, &e);
            if (e.type == damage_event + XDamageNotify) {
                dirty = 1;
            } else if (e.type == DestroyNotify || e.type == UnmapNotify) {
                if (window_mode && e.xany.window == src_win)
                    die("source window lost");
            } else if (e.type == ConfigureNotify) {
                if (e.xconfigure.window == src_win &&
                    (e.xconfigure.width != src_w ||
                     e.xconfigure.height != src_h ||
                     (window_mode && e.xconfigure.border_width != src_bw)))
                    rebind = 1;
            } else if (e.type == PropertyNotify) {
                Atom p = e.xproperty.atom;

                if (e.xproperty.window == src_root) {
                    recheck |= p == a_client_list;
                } else if (e.xproperty.window == src_win) {
                    recheck |= p == XA_WM_CLASS || p == XA_WM_TRANSIENT_FOR ||
                               p == a_wm_state || p == a_net_state;
                    /* An unmapped and remapped frame gets a new pixmap. */
                    rebind |= p == a_wm_state;
                }
            }
        }
        while (XPending(dst)) {
            XNextEvent(dst, &e);
            if (e.type == ConfigureNotify && e.xconfigure.window == dst_root) {
                if (e.xconfigure.width != dst_w ||
                    e.xconfigure.height != dst_h) {
                    dst_w = e.xconfigure.width;
                    dst_h = e.xconfigure.height;
                    XResizeWindow(dst, dst_win, dst_w, dst_h);
                    if (stage)
                        layout();
                    repaint = 1;
                }
            } else if (e.type == Expose) {
                repaint = 1;
            }
        }
        if (repaint && stage) {
            paint_all();
            XFlush(dst);
        }

        now = now_ns();
        if (recheck || now - checked >= IDLE_NS) {
            check_target();
            XSync(src, False);
            checked = now;
        }

        if (rebind && now >= next) {
            if (bind_source()) {
                rebind = 0;
                full = dirty = 1;
                next = now_ns() + (window_mode ? SETTLE_NS : 0);
            } else {
                check_target();
                if (++failures > MAX_FAILURES)
                    die("cannot bind source pixmap");
                next = now + FRAME_NS;
            }
            continue;
        }

        if (dirty && !rebind && now >= next) {
            int r;

            next = now + FRAME_NS;
            if (!ready)
                XMapRaised(dst, dst_win);
            r = mirror_frame(full);
            if (r < 0) {
                check_target();
                if (++failures > MAX_FAILURES)
                    die("cannot read source image");
                rebind = 1;
                continue;
            }
            dirty = full = 0;
            failures = 0;
            if (r > 0 && !ready) {
                XSync(dst, False);
                if (puts("READY") == EOF || fflush(stdout) != 0)
                    die("cannot write to stdout");
                ready = 1;
            }
            continue;
        }

        wait = checked + IDLE_NS - now;
        if ((dirty || rebind) && next - now < wait)
            wait = next - now;
        if (wait > 0) {
            struct pollfd fds[2] = {
                {.fd = ConnectionNumber(src), .events = POLLIN},
                {.fd = ConnectionNumber(dst), .events = POLLIN},
            };

            if (poll(fds, 2, (int)((wait + 999999) / 1000000)) < 0 &&
                errno != EINTR)
                die("poll: %s", strerror(errno));
        }
    }
}
