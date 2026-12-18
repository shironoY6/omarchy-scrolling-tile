/* hyprmon-edge.c — Omarchy-style screen-edge click zones for the
 * omarchy-scrolling-tile engine.
 *
 * Creates thin override-redirect InputOnly windows as 2px columns at the
 * exact left/right edges of every monitor, full screen height (y=0..bottom:
 * panel row and window area included). The strip sits ON the screen
 * boundary — the hard stop the pointer cannot overshoot — so aiming is the
 * boundary itself, no friction assist needed. A left click there atomically
 * writes a "focus-edge" command into the engine's command.json IPC file: on
 * the clicked monitor the strip steps one window toward the edge; on another
 * monitor the engine activates the managed window closest to the clicked
 * edge. The click is swallowed by the edge window, so it never reaches
 * windows/desktop behind it. Adjacent monitors get mirrored strips inside
 * the gap between them (each pixel column belongs to exactly one strip).
 *
 * Gating: the engine writes hooks/edge-state every second with "enabled=0|1"
 * (tiling enabled on the active workspace; other lines are ignored). Strips
 * are mapped only while enabled. A stale/missing file (extension gone) keeps
 * strips unmapped so clicks pass through to windows underneath.
 *
 * Usage: hyprmon-edge [--width N] [--top N] [--cmd PATH] [--state PATH] [--verbose]
 *   --width N       edge strip width in px            (default 2, min 2)
 *   --top N         top reserve in px                 (default 0: full height)
 *   --cmd PATH      command.json path                 (default: $XDG_CONFIG_HOME/omarchy-scrolling-tile@shirono/hooks/command.json)
 *   --state PATH    gate file                         (default: sibling of --cmd, named "edge-state")
 *   --verbose       log every command to stderr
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

typedef struct {
    Window win;
    int monX;   /* monitor x offset — sent as monitorX so the WM maps it */
    char dir;   /* 'W' = left strip, 'E' = right strip */
} Strip;

typedef struct {
    Display *dpy;
    Window root;
    Strip *strips;
    int nstrips;
    int width;      /* click-strip width in px (configured; not gap-widened) */
    int top;        /* top reserve in px (0 = full screen height) */
    const char *cmdpath;
    const char *edgepath; /* hooks/edge-state gate file */
    int verbose;
    int enabled;          /* -1 unknown, 0 = strips unmapped, 1 = mapped */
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
    return n;
}

/* Read hooks/edge-state ("enabled=0|1"; other lines are ignored). Returns 1
 * only when enabled AND fresh (<5 s old; the engine rewrites it every second
 * while it runs). Missing/stale file => 0: the extension is gone, keep
 * strips down. */
static int read_edge_state(const char *path)
{
    struct stat st;
    if (stat(path, &st) != 0) return 0;
    if (now_ms() - (long)st.st_mtime * 1000L > 5000L) return 0;

    FILE *f = fopen(path, "r");
    if (!f) return 0;
    char line[128];
    int enabled = 0;
    while (fgets(line, sizeof(line), f))
        if (!strncmp(line, "enabled=", 8)) enabled = (line[8] == '1');
    fclose(f);
    return enabled;
}

/* Apply the gate: map/unmap the strips on enable. Width is exactly the
 * configured value — strips stay thin ON the monitor edge, never widened
 * into the gap or the window area. */
static void sync_edge_state(Edge *e)
{
    int want = read_edge_state(e->edgepath);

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
    int width = 2;
    int top = 0;  /* 0 = full screen height, panel row included */
    const char *cmdpath = NULL;
    const char *edgepath = NULL;
    int verbose = 0;

    for (int i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "--width") && i + 1 < argc) width = atoi(argv[++i]);
        else if (!strcmp(argv[i], "--top") && i + 1 < argc) top = atoi(argv[++i]);
        else if (!strcmp(argv[i], "--cmd") && i + 1 < argc) cmdpath = argv[++i];
        else if (!strcmp(argv[i], "--state") && i + 1 < argc) edgepath = argv[++i];
        else if (!strcmp(argv[i], "--verbose")) verbose = 1;
        else {
            fprintf(stderr, "usage: hyprmon-edge [--width N] [--top N] [--cmd PATH] [--state PATH] [--verbose]\n");
            return 2;
        }
    }
    if (top < 0) top = 0;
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
    e.top = top;
    e.cmdpath = cmdpath;
    e.edgepath = edgepath;
    e.verbose = verbose;
    e.enabled = -1;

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

        /* Wait up to 100 ms for X activity (signals interrupt select). */
        fd_set fds;
        FD_ZERO(&fds);
        FD_SET(fd, &fds);
        struct timeval tv;
        tv.tv_sec = 0;
        tv.tv_usec = 100000;
        int r = select(fd + 1, &fds, NULL, NULL, &tv);
        if (r < 0) {
            if (errno == EINTR) continue;
            break;
        }

        /* Apply the edge-click gate + keep strips raised (~every 100 ms). */
        sync_edge_state(&e);
        if (e.enabled) raise_strips(&e);

        /* Re-check monitors ~every 400 ms (dock/undock, resolution changes). */
        if (++tick % 4 == 0)
            check_monitors(&e);
    }

    if (verbose) fprintf(stderr, "hyprmon-edge: exiting\n");
    destroy_strips(&e);
    XCloseDisplay(dpy);
    close(lockfd);
    return 0;
}
