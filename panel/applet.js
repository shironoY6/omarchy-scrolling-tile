/* applet.js — strip-window-list@shirono
 *
 * Panel widget mirroring the omarchy-scrolling-tile scrolling strip.
 * Lives in the engine repo (panel/ subdir) and installs into Cinnamon's
 * applets dir as its own uuid — one project, two runtime failure domains.
 *
 * IPC contract (both files live in ~/.config/omarchy-scrolling-tile@shirono/hooks/):
 *   - IN:  tile-order.json — the engine's content-gated strip-order mirror:
 *          {ts, workspace (1-based), monitors:[{monitor (0-based),
 *          windows:[{key, xid, title, wmClass, parked}]}]}, windows in strip
 *          order. `parked` marks engine-minimized slots (dimmed in place);
 *          user-minimized windows are absent (out of the strip until restored).
 *          The engine only rewrites it when the order actually changed, so a
 *          FileMonitor wake-up always means a real order change.
 *   - OUT: command.json — {action:'activate-window', key, workspace, monitor,
 *          ts}; the engine polls (100 ms), consumes once and deletes. ts rides
 *          the shared stale guard (STALE_MS 10 s) so a click queued during an
 *          engine reload cannot fire later.
 *
 * Scope rule (user rule 2026-12-19): show only ±3 windows around the focused
 * one — max 7 icons (3 before, active, 3 after in strip order) — so the widget
 * stays compact no matter how long the strip gets. The focused window is
 * highlighted; when focus is not on this monitor's strip (other monitor /
 * workspace / desktop window) the head of the strip shows instead.
 *
 * v0.2.0 (2026-12-22): field test showed the directory file monitor can
 * silently stop delivering — the widget froze on a stale snapshot and the
 * parked slots never reappeared. The order read is now content-gated and a
 * 1 Hz poll acts as a fallback, so a missed inotify event can never freeze
 * it again. Visuals: subtle background pill + icon spacing, brighter parked
 * dimming (readable on the dark panel), accent underline on the focused icon.
 * The dimming also exposed the original "missing slots" bug: actor opacity
 * on this Cinnamon build is a 0-255 scale, so set_opacity(0.45) truncated to
 * 0 and the parked icons painted invisible — now scaled by x255.
 *
 * The strip `key` is the window's stable sequence (get_stable_sequence), the
 * same identity the engine's #windowKey uses — it maps straight back to the
 * live MetaWindow for the app icon and middle-click minimize.
 */

const St = imports.gi.St;
const GLib = imports.gi.GLib;
const Gio = imports.gi.Gio;
const Cinnamon = imports.gi.Cinnamon;
const Applet = imports.ui.applet;
const Mainloop = imports.mainloop;

const ENGINE_UUID = 'omarchy-scrolling-tile@shirono';
const ORDER_FILE = 'tile-order.json';
const COMMAND_FILE = 'command.json';

const SCOPE_RADIUS = 3;            // ±3 windows around the focused one (max 7)
const RELOAD_DEBOUNCE_MS = 50;     // coalesce rapid retile rewrites
const DIR_RETRY_SECONDS = 2;      // hooks dir may not exist yet on a fresh boot
const DIR_RETRY_MAX = 15;         // ... retry up to 30 s before giving up
const FALLBACK_ICON_SIZE = 22;
const POLL_SECONDS = 1;           // content-gated re-read; a missed inotify
                                  // event must never freeze the widget again

const PARKED_OPACITY = 0.6;       // readable on the dark panel (was 0.45)
const ACCENT_BLUE = 'rgb(31, 158, 222)'; // theme highlight, sampled from the panel

// Subtle pill behind the icon row so the widget reads as a unit on the dark
// panel instead of icons floating in the void (user direction 2026-12-22).
const ROW_STYLE = 'background-color: rgba(255, 255, 255, 0.06); border-radius: 6px; padding: 2px 3px;';
// Per-icon spacing rides in every button style (base, hover, focused) so the
// gaps survive the hover/focus style swaps.
const BTN_STYLE = 'margin: 0 2px;';
const FOCUSED_STYLE = BTN_STYLE + ' background-color: rgba(255, 255, 255, 0.20); border-radius: 4px; box-shadow: 0 2px 0 0 ' + ACCENT_BLUE + ';';
const HOVER_STYLE = BTN_STYLE + ' background-color: rgba(255, 255, 255, 0.10); border-radius: 4px;';

class StripWindowListApplet extends Applet.Applet {
    constructor(orientation, panelHeight, instance_id) {
        super(orientation, panelHeight, instance_id);

        this._monitorIndex = 0;        // set in on_applet_added_to_panel
        this._hooksDir = '';
        this._orderPath = '';
        this._commandPath = '';
        this._orderFile = null;
        this._snapshot = null;         // last parsed tile-order.json
        this._buttons = [];            // current icon buttons (rebuilt per render)
        this._winBySeq = Object.create(null); // stable sequence -> MetaWindow
        this._renderedFocusKey = '';   // focus key of the current render
        this._fileMonitor = null;
        this._orderFileMonitor = null; // file-level backup for the dir monitor
        this._rowBox = null;           // pill container holding the icon buttons
        this._lastRaw = '';            // last snapshot text (content gate)
        this._pollId = 0;
        this._destroyed = false;
        this._monitorRetryId = 0;
        this._focusId = 0;
        this._debounceId = 0;
    }

    // ---------------------------------------------------------------- lifecycle

    on_applet_added_to_panel() {
        this._monitorIndex = (this.panel && Number.isFinite(this.panel.monitorIndex))
            ? this.panel.monitorIndex : 0;

        this._hooksDir = `${GLib.get_user_config_dir()}/${ENGINE_UUID}/hooks`;
        this._orderPath = `${this._hooksDir}/${ORDER_FILE}`;
        this._commandPath = `${this._hooksDir}/${COMMAND_FILE}`;
        this._orderFile = Gio.File.new_for_path(this._orderPath);

        // Pill container: gives the icon row presence on the dark panel
        // instead of icons floating in the void (user direction 2026-12-22).
        // Hidden while the strip is empty (the applet disables itself then).
        this._rowBox = new St.BoxLayout({ style: ROW_STYLE, visible: false });
        this.actor.add_child(this._rowBox);

        this._setupFileMonitor();
        this._startPoll();
        // Focus changes do NOT rewrite tile-order.json (the content gate only
        // tracks the strip order), so the ±3 anchor and the highlight come from
        // the display itself — same signal Cinnamon's panel/keyboard use.
        this._focusId = global.display.connect('notify::focus-window',
            () => this._onFocusChanged());
        this._reload();
    }

    on_applet_removed_from_panel() {
        this._destroyed = true;
        if (this._pollId) {
            try { Mainloop.source_remove(this._pollId); } catch (e) {}
            this._pollId = 0;
        }
        if (this._fileMonitor) {
            try { this._fileMonitor.cancel(); } catch (e) {}
            this._fileMonitor = null;
        }
        if (this._orderFileMonitor) {
            try { this._orderFileMonitor.cancel(); } catch (e) {}
            this._orderFileMonitor = null;
        }
        if (this._monitorRetryId) {
            try { Mainloop.source_remove(this._monitorRetryId); } catch (e) {}
            this._monitorRetryId = 0;
        }
        if (this._focusId) {
            try { global.display.disconnect(this._focusId); } catch (e) {}
            this._focusId = 0;
        }
        if (this._debounceId) {
            try { Mainloop.source_remove(this._debounceId); } catch (e) {}
            this._debounceId = 0;
        }
        this._buttons = [];
        this._snapshot = null;
    }

    on_panel_icon_size_changed() {
        this._render();
    }

    // ------------------------------------------------------------ file watching

    _setupFileMonitor(attempts = 0) {
        try {
            const dirFile = Gio.File.new_for_path(this._hooksDir);
            if (!dirFile.query_exists(null)) {
                // Engine not up yet (fresh boot): retry instead of going blank.
                if (attempts < DIR_RETRY_MAX) {
                    this._monitorRetryId = Mainloop.timeout_add_seconds(DIR_RETRY_SECONDS, () => {
                        this._monitorRetryId = 0;
                        this._setupFileMonitor(attempts + 1);
                        return false;
                    });
                }
                return;
            }
            this._fileMonitor = dirFile.monitor_directory(Gio.FileMonitorFlags.NONE, null);
            this._fileMonitor.connect('changed', (fm, file) => {
                // The engine also rewrites status.json/edge-state every second —
                // only the order file matters here.
                if (file && file.get_basename() === ORDER_FILE) this._scheduleReload();
            });
            // File-level backup: if the directory monitor ever stops
            // delivering (seen in the field, v0.2.0), this still wakes us on
            // in-place rewrites. replace_contents may swap the inode, in which
            // case this goes quiet and the dir monitor + 1 Hz poll cover it.
            try {
                this._orderFileMonitor = this._orderFile.monitor_file(
                    Gio.FileMonitorFlags.NONE, null);
                this._orderFileMonitor.connect('changed', () => this._scheduleReload());
            } catch (e) {
                // File not there yet — the dir monitor and poll cover it.
            }
        } catch (e) {
            global.logError(`strip-window-list: file monitor failed: ${e}`);
        }
    }

    _scheduleReload() {
        if (this._debounceId) return;
        this._debounceId = Mainloop.timeout_add(RELOAD_DEBOUNCE_MS, () => {
            this._debounceId = 0;
            this._reload();
            return false;
        });
    }

    // v0.2.0: re-read once a second, gated on content — the guarantee that a
    // missed monitor event can never freeze the widget.
    _startPoll() {
        if (this._pollId) return;
        this._pollId = Mainloop.timeout_add_seconds(POLL_SECONDS, () => {
            this._pollId = 0;
            if (this._destroyed) return GLib.SOURCE_REMOVE;
            this._reload();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _reload() {
        // replace_contents writes are atomic, so a read never sees a torn file;
        // a parse failure means real corruption — drop to an empty strip rather
        // than keep showing a stale order.
        let raw = '';
        let snap = null;
        try {
            if (this._orderFile && this._orderFile.query_exists(null)) {
                const [ok, contents] = this._orderFile.load_contents(null);
                if (ok) {
                    raw = String(contents || '');
                    snap = JSON.parse(raw);
                }
            }
        } catch (e) {
            snap = null;
        }
        // Content gate: the engine only rewrites on real order changes, so an
        // identical read (the common case for the 1 Hz poll and duplicate
        // monitor events) must not rebuild the buttons. Comparing the raw text
        // is enough — the parsed snapshot is derived from it deterministically.
        if (raw === this._lastRaw) return;
        this._lastRaw = raw;
        this._snapshot = snap;
        this._render();
    }

    // -------------------------------------------------------------------- focus

    _currentFocusKey() {
        try {
            const w = global.display.get_focus_window();
            if (!w) return '';
            const s = w.get_stable_sequence ? w.get_stable_sequence() : 0;
            return s ? String(s) : '';
        } catch (e) {
            return '';
        }
    }

    _onFocusChanged() {
        const key = this._currentFocusKey();
        if (key === this._renderedFocusKey) return;
        this._render();
    }

    // ------------------------------------------------------------------- render

    _render() {
        this._renderedFocusKey = this._currentFocusKey();

        for (const b of this._buttons) {
            try { b.destroy(); } catch (e) {}
        }
        this._buttons = [];

        const snap = this._snapshot;
        const monitors = (snap && Array.isArray(snap.monitors)) ? snap.monitors : null;
        const entry = monitors
            ? monitors.find(m => m && m.monitor === this._monitorIndex)
            : null;
        const windows = (entry && Array.isArray(entry.windows)) ? entry.windows : [];

        if (!windows.length) {
            if (this._rowBox) this._rowBox.visible = false;
            this.set_applet_enabled(false);
            return;
        }

        this._winBySeq = this._collectWindows();
        const focusedIdx = windows.findIndex(w => String(w.key || '') === this._renderedFocusKey);
        const anchor = focusedIdx >= 0 ? focusedIdx : 0; // focus off this strip: show the head
        const start = Math.max(0, anchor - SCOPE_RADIUS);
        const end = Math.min(windows.length, anchor + SCOPE_RADIUS + 1);
        const size = this._currentIconSize();

        for (let i = start; i < end; i++) {
            const btn = this._makeButton(windows[i], size, i === anchor);
            this._buttons.push(btn);
            this._rowBox.add_child(btn);
        }
        if (this._rowBox) this._rowBox.visible = true;
        this.set_applet_enabled(true);
        this.actor.queue_relayout();
    }

    _makeButton(entry, size, focused) {
        const key = String(entry.key || '');
        const meta = this._winBySeq[key] || null;
        const icon = (meta && this._iconFor(meta, size)) || new St.Icon({
            icon_name: 'application-default-icon',
            icon_type: St.IconType.FULLCOLOR,
            icon_size: size,
        });

        const btn = new St.Bin({ reactive: true, track_hover: true });
        btn.set_child(icon);
        btn.set_style(BTN_STYLE); // icon spacing, survives the hover/focus swaps
        // NB: this Cinnamon build's actor opacity is a 0-255 scale (field
        // probe: default reads 255, set_opacity(0.6) truncated to 0 — the
        // parked slots rendered invisible). Scale the 0-1 intent accordingly.
        if (entry.parked) btn.set_opacity(Math.round(PARKED_OPACITY * 255));
        if (focused) {
            btn.set_style(FOCUSED_STYLE);
        } else {
            btn.connect('enter-event', a => a.set_style(HOVER_STYLE));
            btn.connect('leave-event', a => a.set_style(BTN_STYLE));
        }

        const title = String(entry.title || '');
        try { btn.set_tooltip_text(title || String(entry.wmClass || '') || key); } catch (e) {}

        btn.connect('button-press-event', (a, event) => this._onIconPress(entry, event));
        return btn;
    }

    // NB: not `_iconSize` — the Applet base class owns that field name.
    _currentIconSize() {
        let size = 0;
        try { size = this.getPanelIconSize(St.IconType.FULLCOLOR) || 0; } catch (e) {}
        if (!Number.isFinite(size) || size <= 0) size = FALLBACK_ICON_SIZE;
        return size;
    }

    // Same resolution chain as the window-list applet: the window's own app,
    // then the pid fallbacks, then a generic icon.
    _iconFor(meta, size) {
        try {
            const tracker = Cinnamon.WindowTracker.get_default();
            let app = tracker.get_window_app(meta);
            if (!app && typeof meta.get_pid === 'function') app = tracker.get_app_from_pid(meta.get_pid());
            if (!app && typeof meta.get_client_pid === 'function') app = tracker.get_app_from_pid(meta.get_client_pid());
            if (app) {
                try { return app.create_icon_texture_for_window(size, meta); } catch (e) {}
                try { return app.create_icon_texture(size); } catch (e) {}
            }
        } catch (e) {}
        return null;
    }

    // key -> live MetaWindow map, rebuilt per render (strip keys are stable
    // sequences; the map only feeds icons + middle-click minimize).
    _collectWindows() {
        const map = Object.create(null);
        let actors = [];
        try { actors = (global.get_window_actors && global.get_window_actors()) || []; } catch (e) {}
        for (const a of actors) {
            let w = null;
            try { w = (a && a.get_meta_window) ? a.get_meta_window() : null; } catch (e) {}
            if (!w) continue;
            try {
                const s = w.get_stable_sequence ? w.get_stable_sequence() : 0;
                if (s) map[String(s)] = w;
            } catch (e) {}
        }
        return map;
    }

    // ------------------------------------------------------------------- clicks

    _onIconPress(entry, event) {
        const button = event.get_button();
        if (button === 1) {
            this._activateEntry(entry);
        } else if (button === 2) {
            this._middleClickEntry(entry);
        }
        return true; // consumed — never bubbles to the applet box
    }

    // Left click (and middle click on a parked slot): hand the engine the strip
    // key; it restores-if-parked, focuses, and force-retiles so the focus-snap
    // rule pans the window fully into view.
    _activateEntry(entry) {
        const key = String(entry.key || '');
        if (!key) return;
        const cmd = { action: 'activate-window', key, ts: Date.now() };
        const ws = this._snapshot ? Number(this._snapshot.workspace) : NaN;
        if (Number.isFinite(ws) && ws > 0) cmd.workspace = ws; // 1-based, as the snapshot carries it
        cmd.monitor = this._monitorIndex;
        this._writeCommand(cmd);
    }

    // Middle click: parked slots restore through the engine (drop-winner claim +
    // pan-in, not a bare unminimize); live slots minimize — user-minimized
    // windows then leave the strip until restored elsewhere.
    _middleClickEntry(entry) {
        if (entry.parked) {
            this._activateEntry(entry);
            return;
        }
        const meta = this._winBySeq[String(entry.key || '')];
        if (!meta) return;
        try {
            let minimized = !!meta.minimized;
            if (!minimized && typeof meta.is_minimized === 'function') minimized = !!meta.is_minimized();
            if (minimized) return;
            if (typeof meta.can_minimize === 'function' && !meta.can_minimize()) return;
            meta.minimize();
        } catch (e) {}
    }

    _writeCommand(cmd) {
        try {
            const file = Gio.File.new_for_path(this._commandPath);
            // Atomic: the engine polls every 100 ms and must never see a partial
            // command (it consumes + deletes on successful parse).
            file.replace_contents(JSON.stringify(cmd), null, false,
                Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        } catch (e) {
            global.logError(`strip-window-list: command write failed: ${e}`);
        }
    }
}

function main(metadata, orientation, panel_height, instance_id) {
    return new StripWindowListApplet(orientation, panel_height, instance_id);
}