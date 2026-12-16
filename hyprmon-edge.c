/* hyprmon-edge.c — Omarchy-style screen-edge click zones for the
 * omarchy-scrolling-tile engine.
 *
 * Creates thin override-redirect InputOnly windows at the left/right edges of
 * every monitor (inside the tiling gap, below the panel). A left click there
 * atomically writes a "focus-edge" command into the engine's command.json IPC
 * file: on the clicked monitor the strip steps one window toward the edge;
 * on another monitor the engine activates the managed window closest to the
 * clicked edge. The click is swallowed by the edge window, so it never reaches
 * windows/desktop behind it.
 *
 * Gating: the engine writes hooks/edge-state every second with "enabled=0|1"
 * (tiling enabled on the active workspace) and "gap=<px>" (outer gap). Strips
 * are mapped only while enabled. Their width is the configured click width
 * (default 32px), widened to the gap when the gap is larger, so the whole
 * tiled edge-gap is always clickable too. A stale/missing file (extension
 * gone) keeps strips unmapped so clicks pass through to windows underneath.
 *
 * Pointer friction: at vertical monitor boundaries the cursor is "sticky" —
 * it hovers just short of the border (last pixel of the monitor being left,
 * inside that side's edge-click strip) until the user moves another
 * fric_px of motion, then releases. This makes the gap/edge-click zones
 * between monitors easy to target. Fast flicks pass straight through;
 * button-held drags are never fought.
 *
 * Usage: hyprmon-edge [--width N] [--top N] [--cmd PATH] [--state PATH] [--fric-px N] [--verbose]
 *   --width N    edge strip width in px            (default 32; widened to the gap if the gap is larger)
 *   --top N      top reserve to skip the panel     (default: _NET_WORKAREA y, else 40)
 *   --cmd PATH   command.json path                 (default: $XDG_CONFIG_HOME/omarchy-scrolling-tile@shirono/hooks/command.json)
 *   --state PATH gate file                         (default: sibling of --cmd, named "edge-state")
 *   --fric-px N  boundary friction buffer in px    (default 12; 0 disables friction)
 *   --verbose    log every command to stderr
 *
 * Single instance via flock on <hooks-dir>/hyprmon-edge.lock (next to --cmd;
 * the dir is created if missing — the helper may start before the extension).
 * Monitor hotplug/dock changes are picked up automatically (config timestamp
 * poll every ~4 s): strips are rebuilt when the monitor set changes.
 *
 * Build: gcc -O2 -o hyprmon-edge hyprmon-edge.c -lX11 -lXrandr
 *        (needs libx11-dev + libxrandr-dev on Debian/Ubuntu,
 *         libX11-devel + libXrandr-devel on Fedora)
 */
#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <X11/Xatom.h>
#include <X11/extensions/Xrandr.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <errno.h>
#include <signal.h>
#include <sys/file.h>
#include <sys/select.h>
#include <sys/stat.h>
#include <fcntl.h>
#include <time.h>
#include <sys/time.h>

static volatile sig_atomic_t g_stop = 0;

static void on_signal(int sig)
{
    (void)sig;
    g_stop = 1;
}

static int on_x_error(Display *dpy, XErrorEvent *ev)
{
    (void)dpy;
    (void)ev;
    g_stop = 1; /* connection loss or fatal X error: exit the loop */
    return 0;
}

static long now_ms(void)
{
    struct timeval tv;
    gettimeofday(&tv, NULL);
    return (long)tv.tv_sec * 1000L + (long)(tv.tv_usec / 1000L);
}

/* Read the top of _NET_WORKAREA (panel height). Returns fallback on failure. */
static int workarea_top(Display *dpy, int fallback)
{
    Atom type = None;
    int fmt = 0;
    unsigned long nitems = 0, after = 0;
    unsigned char *data = NULL;

    if (XGetWindowProperty(dpy, RootWindow(dpy, DefaultScreen(dpy)),
                           XInternAtom(dpy, "_NET_WORKAREA", False),
                           0, 4, False, XA_CARDINAL, &type, &fmt,
                           &nitems, &after, &data) == Success && data) {
        long *vals = (long *)data;
        int y = (fmt == 32 && nitems >= 2) ? (int)vals[1] : fallback;
        XFree(data);
        return y;
    }
    return fallback;
}

typedef struct {
    Window win;
    int monX;   /* monitor x offset — sent as monitorX so the WM maps it */
    char dir;   /* 'W' = left strip, 'E' = right strip */
} Strip;

typedef struct {
    int x0;     /* boundary x — the right monitor's origin */
    int mode;   /* 0 = free, 1 = holding R (cursor pinned at x0), 2 = holding L (pinned at x0-1) */
    int acc;    /* movement absorbed toward release, px */
    int last_x; /* pointer x on the previous poll */
} Bound;

typedef struct {
    Display *dpy;
    Window root;
    Strip *strips;
    int nstrips;
    int width;
    int click_px; /* configured click-strip width (width may grow to the gap) */
    int top;
    const char *cmdpath;
    const char *edgepath; /* hooks/edge-state gate file */
    int verbose;
    int enabled;          /* -1 unknown, 0 = strips unmapped, 1 = mapped */
    int fric_px;          /* boundary friction buffer (0 = off) */
    Bound *bounds;
    int nbounds;
    unsigned long last_config_ts;
} Edge;

static void write_command(Edge *e, int monX, char dir)
{
    char tmppath[4096];
    snprintf(tmppath, sizeof(tmppath), "%s.tmp", e->cmdpath);

    FILE *f = fopen(tmppath, "w");
    if (!f) {
        if (e->verbose) fprintf(stderr, "hyprmon-edge: cannot open %s: %s\n", tmppath, strerror(errno));
        return;
    }
    fprintf(f, "{\"action\":\"focus-edge\",\"monitorX\":%d,\"dir\":\"%c\",\"ts\":%ld}",
            monX, dir, now_ms());
    fclose(f);
    if (rename(tmppath, e->cmdpath) != 0 && e->verbose)
        fprintf(stderr, "hyprmon-edge: rename failed: %s\n", strerror(errno));
    if (e->verbose)
        fprintf(stderr, "hyprmon-edge: focus-edge monitorX=%d dir=%c\n", monX, dir);
}

static void destroy_strips(Edge *e)
{
    for (int i = 0; i < e->nstrips; i++) {
        if (e->strips[i].win) {
            XUnmapWindow(e->dpy, e->strips[i].win);
            XDestroyWindow(e->dpy, e->strips[i].win);
        }
    }
    free(e->strips);
    e->strips = NULL;
    e->nstrips = 0;
}

static void build_bounds(Edge *e);

/* (Re)create edge strips for the current monitor set. */
static int build_strips(Edge *e)
{
    destroy_strips(e);

    XSetWindowAttributes attrs;
    attrs.override_redirect = True;

    XRRScreenResources *res = XRRGetScreenResourcesCurrent(e->dpy, e->root);
    if (!res) {
        fprintf(stderr, "hyprmon-edge: XRRGetScreenResourcesCurrent failed\n");
        return 0;
    }
    int nmon = 0;
    XRRMonitorInfo *mons = XRRGetMonitors(e->dpy, e->root, True, &nmon);
    XRRFreeScreenResources(res);
    if (!mons || nmon <= 0) {
        if (mons) XRRFreeMonitors(mons);
        fprintf(stderr, "hyprmon-edge: no monitors found\n");
        return 0;
    }

    e->strips = calloc((size_t)nmon * 2, sizeof(Strip));
    if (!e->strips) { XRRFreeMonitors(mons); return 0; }

    int n = 0;
    for (int i = 0; i < nmon; i++) {
        XRRMonitorInfo *m = &mons[i];
        if (!m->primary && m->width <= 0 && m->height <= 0) continue;
        if (m->width < e->width * 2 + 4) continue; /* degenerate monitor */

        int h = m->height - e->top;
        if (h < 20) h = 20;
        int y = m->y + e->top;

        /* Left strip at the monitor's left edge. */
        Window wl = XCreateWindow(e->dpy, e->root, m->x, y, e->width, h, 0,
                                  CopyFromParent, InputOnly, CopyFromParent,
                                  0, NULL);
        XChangeWindowAttributes(e->dpy, wl, CWOverrideRedirect, &attrs);
        XStoreName(e->dpy, wl, "hyprmon-edge-L");
        XSelectInput(e->dpy, wl, ButtonPressMask);
        XMapWindow(e->dpy, wl);
        e->strips[n].win = wl;
        e->strips[n].monX = m->x;
        e->strips[n].dir = 'W';
        n++;

        /* Right strip at the monitor's right edge. */
        Window wr = XCreateWindow(e->dpy, e->root, m->x + m->width - e->width, y,
                                  e->width, h, 0, CopyFromParent, InputOnly,
                                  CopyFromParent, 0, NULL);
        XChangeWindowAttributes(e->dpy, wr, CWOverrideRedirect, &attrs);
        XStoreName(e->dpy, wr, "hyprmon-edge-R");
        XSelectInput(e->dpy, wr, ButtonPressMask);
        XMapWindow(e->dpy, wr);
        e->strips[n].win = wr;
        e->strips[n].monX = m->x; /* monitor origin, same as the W strip */
        e->strips[n].dir = 'E';
        n++;
    }
    XRRFreeMonitors(mons);
    e->nstrips = n;
    XFlush(e->dpy);

    /* Remember the config timestamp so we only rebuild on real changes. */
    XRRScreenResources *res2 = XRRGetScreenResourcesCurrent(e->dpy, e->root);
    if (res2) {
        e->last_config_ts = res2->configTimestamp;
        XRRFreeScreenResources(res2);
    }
    build_bounds(e);
    return n;
}

/* Read hooks/edge-state ("enabled=0|1", "gap=<px>"). Returns 1 only when
 * enabled AND fresh (<5 s old; the engine rewrites it every second while it
 * runs). Missing/stale file => 0: the extension is gone, keep strips down. */
static int read_edge_state(const char *path, int *gap_out)
{
    struct stat st;
    if (stat(path, &st) != 0) return 0;
    if (now_ms() - (long)st.st_mtime * 1000L > 5000L) return 0;

    FILE *f = fopen(path, "r");
    if (!f) return 0;
    char line[128];
    int enabled = 0;
    while (fgets(line, sizeof(line), f)) {
        if (!strncmp(line, "enabled=", 8)) enabled = (line[8] == '1');
        else if (!strncmp(line, "gap=", 4)) {
            int g = atoi(line + 4);
            if (g >= 0) *gap_out = g;
        }
    }
    fclose(f);
    return enabled;
}

/* Apply the gate: rebuild strips when the effective width changed, map/unmap
 * on enable. Effective width = configured click width, widened to the gap
 * when the gap is larger (the whole gap must stay clickable). */
static void sync_edge_state(Edge *e)
{
    int gap = e->width;
    int want = read_edge_state(e->edgepath, &gap);

    int want_w = e->click_px;
    if (gap >= 2 && gap <= 64 && gap > want_w) want_w = gap;
    if (want == 1 && want_w != e->width) {
        if (e->verbose) fprintf(stderr, "hyprmon-edge: click width %d (gap=%d), rebuilding strips\n", want_w, gap);
        e->width = want_w;
        build_strips(e);
    }

    if (want != e->enabled) {
        e->enabled = want;
        for (int i = 0; i < e->nstrips; i++) {
            if (!e->strips[i].win) continue;
            if (want) XMapWindow(e->dpy, e->strips[i].win);
            else XUnmapWindow(e->dpy, e->strips[i].win);
        }
        XFlush(e->dpy);
        if (e->verbose)
            fprintf(stderr, "hyprmon-edge: edge clicks %s\n", want ? "ON" : "OFF");
    }
}

/* Discover vertical monitor boundaries (b sits directly right of a) and
 * reset friction state for them. */
static void build_bounds(Edge *e)
{
    free(e->bounds);
    e->bounds = NULL;
    e->nbounds = 0;

    int nmon = 0;
    XRRMonitorInfo *mons = XRRGetMonitors(e->dpy, e->root, True, &nmon);
    if (!mons || nmon <= 0) { if (mons) XRRFreeMonitors(mons); return; }

    e->bounds = calloc((size_t)nmon * (size_t)nmon, sizeof(Bound));
    if (!e->bounds) { XRRFreeMonitors(mons); return; }

    Window rr, cw;
    int rx = 0, ry = 0, wx, wy;
    unsigned int mask;
    XQueryPointer(e->dpy, e->root, &rr, &cw, &rx, &ry, &wx, &wy, &mask);

    for (int i = 0; i < nmon; i++) {
        for (int j = 0; j < nmon; j++) {
            XRRMonitorInfo *a = &mons[i];
            XRRMonitorInfo *b = &mons[j];
            if (a == b) continue;
            if (a->x + a->width != b->x) continue; /* b directly right of a */
            if (a->y + a->height <= b->y || b->y + b->height <= a->y) continue; /* y overlap */
            e->bounds[e->nbounds].x0 = b->x;
            e->bounds[e->nbounds].mode = 0;
            e->bounds[e->nbounds].acc = 0;
            e->bounds[e->nbounds].last_x = rx;
            e->nbounds++;
        }
    }
    XRRFreeMonitors(mons);
    if (e->verbose && e->nbounds > 0)
        fprintf(stderr, "hyprmon-edge: %d pointer boundar%s (fric=%dpx)\n",
                e->nbounds, e->nbounds == 1 ? "y" : "ies", e->fric_px);
}

/* Pointer friction at monitor boundaries: crossing the edge is sticky — the
 * cursor hovers on the boundary pixel until the user has moved another
 * fric_px of motion, then releases. Single-poll jumps of >= fric_px (fast
 * flicks) pass straight through. Button-held drags are never fought. */
static void friction_step(Edge *e)
{
    if (e->fric_px <= 0 || e->nbounds <= 0) return;

    Window rr, cw;
    int rx, ry, wx, wy;
    unsigned int mask;
    if (!XQueryPointer(e->dpy, e->root, &rr, &cw, &rx, &ry, &wx, &wy, &mask)) return;

    const int btn = (mask & (Button1Mask | Button2Mask | Button3Mask |
                             Button4Mask | Button5Mask)) != 0;
    const int T = e->fric_px;

    for (int i = 0; i < e->nbounds; i++) {
        Bound *b = &e->bounds[i];
        const int x0 = b->x0;

        if (b->mode == 0) {
            if (!btn) {
                if (b->last_x < x0 && rx >= x0) {        /* entering from the left */
                    int over = rx - (x0 - 1);           /* px past the pin (x0-1) */
                    if (over < T) {
                        b->mode = 1;
                        b->acc = over;
                        XWarpPointer(e->dpy, None, e->root, 0, 0, 0, 0, x0 - 1, ry);
                        XFlush(e->dpy);
                    }
                } else if (b->last_x >= x0 && rx < x0) { /* entering from the right */
                    int under = x0 - rx;                /* px past the pin (x0) */
                    if (under < T) {
                        b->mode = 2;
                        b->acc = under;
                        XWarpPointer(e->dpy, None, e->root, 0, 0, 0, 0, x0, ry);
                        XFlush(e->dpy);
                    }
                }
            }
            b->last_x = rx;
            continue;
        }

        /* Holding just short of the boundary. */
        if (btn) { b->mode = 0; b->acc = 0; b->last_x = rx; continue; }

        if (b->mode == 1) {                             /* pin at x0-1 (left monitor) */
            if (rx < x0 - 1) { b->mode = 0; b->acc = 0; b->last_x = rx; continue; }
            b->acc += rx - (x0 - 1);
            if (b->acc >= T) { b->mode = 0; b->last_x = rx; continue; }
            XWarpPointer(e->dpy, None, e->root, 0, 0, 0, 0, x0 - 1, ry);
            XFlush(e->dpy);
        } else { /* mode == 2: pin at x0 (right monitor) */
            if (rx > x0) { b->mode = 0; b->acc = 0; b->last_x = rx; continue; }
            b->acc += x0 - rx;
            if (b->acc >= T) { b->mode = 0; b->last_x = rx; continue; }
            XWarpPointer(e->dpy, None, e->root, 0, 0, 0, 0, x0, ry);
            XFlush(e->dpy);
        }
        b->last_x = rx;
    }
}

/* Poll the RR config timestamp; rebuild strips if the monitor set changed. */
static void check_monitors(Edge *e)
{
    XRRScreenResources *res = XRRGetScreenResourcesCurrent(e->dpy, e->root);
    if (!res) return;
    unsigned long ts = res->configTimestamp;
    XRRFreeScreenResources(res);
    if (ts != e->last_config_ts) {
        if (e->verbose) fprintf(stderr, "hyprmon-edge: screen config changed, rebuilding\n");
        build_strips(e);
        e->enabled = -1; /* fresh strips are mapped; resync to the gate */
        sync_edge_state(e);
    }
}

static int strip_index(Edge *e, Window w)
{
    for (int i = 0; i < e->nstrips; i++)
        if (e->strips[i].win == w) return i;
    return -1;
}

/* Keep the strips on top. Cinnamon raises managed windows via
 * XRestackWindows on focus changes; override-redirect windows not in that
 * list sink below them, which would make edge clicks land on the app or
 * desktop window underneath instead of the strip. */
static void raise_strips(Edge *e)
{
    for (int i = 0; i < e->nstrips; i++)
        if (e->strips[i].win) XRaiseWindow(e->dpy, e->strips[i].win);
    XFlush(e->dpy);
}

int main(int argc, char **argv)
{
    int width = 32;
    int top = -1; /* -1 = read _NET_WORKAREA */
    const char *cmdpath = NULL;
    const char *edgepath = NULL;
    int fric_px = 12;
    int verbose = 0;

    for (int i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "--width") && i + 1 < argc) width = atoi(argv[++i]);
        else if (!strcmp(argv[i], "--top") && i + 1 < argc) top = atoi(argv[++i]);
        else if (!strcmp(argv[i], "--cmd") && i + 1 < argc) cmdpath = argv[++i];
        else if (!strcmp(argv[i], "--state") && i + 1 < argc) edgepath = argv[++i];
        else if (!strcmp(argv[i], "--fric-px") && i + 1 < argc) fric_px = atoi(argv[++i]);
        else if (!strcmp(argv[i], "--verbose")) verbose = 1;
        else {
            fprintf(stderr, "usage: hyprmon-edge [--width N] [--top N] [--cmd PATH] [--state PATH] [--fric-px N] [--verbose]\n");
            return 2;
        }
    }
    if (fric_px < 0) fric_px = 0;
    if (fric_px > 64) fric_px = 64;
    if (width < 2) width = 2;
    if (width > 128) width = 128;

    const char *home = getenv("HOME");
    if (!home) home = "/";
    const char *cfg = getenv("XDG_CONFIG_HOME");
    if (!cfg || !cfg[0]) {
        static char cfgbuf[4096];
        snprintf(cfgbuf, sizeof(cfgbuf), "%s/.config", home);
        cfg = cfgbuf;
    }

    static char cmdpath_buf[4224]; /* cfg (<=4096) + suffix + slack */
    if (!cmdpath) {
        snprintf(cmdpath_buf, sizeof(cmdpath_buf),
                 "%s/omarchy-scrolling-tile@shirono/hooks/command.json", cfg);
        cmdpath = cmdpath_buf;
    }

    /* The hooks dir (dirname of --cmd) holds the lock, the gate file and the
     * command file. Create it if missing: at login the helper can start
     * before the extension has run its own ensure-dir. */
    char hooksdir[4224];
    snprintf(hooksdir, sizeof(hooksdir), "%s", cmdpath);
    char *slash = strrchr(hooksdir, '/');
    if (!slash || slash == hooksdir) {
        fprintf(stderr, "hyprmon-edge: --cmd needs a directory, got %s\n", cmdpath);
        return 1;
    }
    *slash = '\0';
    mkdir(hooksdir, 0755); /* EEXIST is fine */

    char lockpath[4256]; /* hooksdir + "/hyprmon-edge.lock" + slack */
    snprintf(lockpath, sizeof(lockpath), "%s/hyprmon-edge.lock", hooksdir);

    static char edgepath_buf[4256];
    if (!edgepath) {
        /* Default: sibling of the command file (.../hooks/command.json -> .../hooks/edge-state). */
        snprintf(edgepath_buf, sizeof(edgepath_buf), "%s/edge-state", hooksdir);
        edgepath = edgepath_buf;
    }

    /* Single instance. */
    int lockfd = open(lockpath, O_CREAT | O_RDWR, 0644);
    if (lockfd < 0) {
        fprintf(stderr, "hyprmon-edge: cannot open lock %s: %s\n", lockpath, strerror(errno));
        return 1;
    }
    if (flock(lockfd, LOCK_EX | LOCK_NB) != 0) {
        /* Already running — exit quietly (autostart + manual start is fine). */
        return 0;
    }

    Display *dpy = XOpenDisplay(NULL);
    if (!dpy) {
        fprintf(stderr, "hyprmon-edge: cannot open display\n");
        return 1;
    }
    XSetErrorHandler(on_x_error);

    signal(SIGINT, on_signal);
    signal(SIGTERM, on_signal);

    Edge e;
    memset(&e, 0, sizeof(e));
    e.dpy = dpy;
    e.root = RootWindow(dpy, DefaultScreen(dpy));
    e.width = width;
    e.click_px = width;
    e.top = (top >= 0) ? top : workarea_top(dpy, 40);
    e.cmdpath = cmdpath;
    e.edgepath = edgepath;
    e.verbose = verbose;
    e.enabled = -1;
    e.fric_px = fric_px;

    if (build_strips(&e) <= 0) {
        XCloseDisplay(dpy);
        return 1;
    }
    if (verbose)
        fprintf(stderr, "hyprmon-edge: %d strips (width=%d top=%d cmd=%s)\n",
                e.nstrips, e.width, e.top, e.cmdpath);
    sync_edge_state(&e);

    int fd = ConnectionNumber(dpy);
    long tick = 0;

    while (!g_stop) {
        while (XPending(dpy) > 0) {
            XEvent ev;
            XNextEvent(dpy, &ev);
            if (ev.type == ButtonPress) {
                int idx = strip_index(&e, ev.xbutton.window);
                if (idx >= 0 && ev.xbutton.button == Button1) {
                    write_command(&e, e.strips[idx].monX, e.strips[idx].dir);
                    /* The focus change this triggers will restack windows;
                     * pull the strips back on top immediately. */
                    raise_strips(&e);
                }
                /* Any button is swallowed here; only left button acts. */
            }
        }

        /* Pointer friction at monitor boundaries (~200 Hz). */
        friction_step(&e);

        /* Wait up to 5 ms for X activity (signals interrupt select). */
        fd_set fds;
        FD_ZERO(&fds);
        FD_SET(fd, &fds);
        struct timeval tv;
        tv.tv_sec = 0;
        tv.tv_usec = 5000;
        int r = select(fd + 1, &fds, NULL, NULL, &tv);
        if (r < 0) {
            if (errno == EINTR) continue;
            break;
        }

        /* Apply the edge-click gate (enabled + gap width) ~every 100 ms. */
        if (++tick % 20 == 0) {
            sync_edge_state(&e);
            /* Keep the strips on top even if the WM sank them in between. */
            if (e.enabled) raise_strips(&e);
        }

        /* Re-check monitors ~every 400 ms (dock/undock, resolution changes). */
        if (tick % 80 == 0)
            check_monitors(&e);
    }

    if (verbose) fprintf(stderr, "hyprmon-edge: exiting\n");
    destroy_strips(&e);
    XCloseDisplay(dpy);
    close(lockfd);
    return 0;
}
