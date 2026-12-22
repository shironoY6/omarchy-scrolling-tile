/* engine-reset.test.js — engine-level reset/retile coverage with a small GJS stub. */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');

const enginePath = require.resolve('./engine');

function intersectRect(a, b) {
    if (!a || !b) return null;
    const x = Math.max(a.x, b.x);
    const y = Math.max(a.y, b.y);
    const right = Math.min(a.x + a.width, b.x + b.width);
    const bottom = Math.min(a.y + a.height, b.y + b.height);
    if (right <= x || bottom <= y) return null;
    return { x, y, width: right - x, height: bottom - y };
}

class FakeWindow {
    constructor(key, ws, mon, rect) {
        this.key = String(key);
        this.ws = ws;
        this.mon = mon;
        this.rect = Object.assign({}, rect);
        this.minimized = false;
        this.unminimizeCalls = 0;
        this.activateCalls = 0;
        this.focusCalls = 0;
        this.window_type = 0;
        this.fullscreen = false;
    }
    get_stable_sequence() { return Number(this.key); }
    get_workspace() { return { index: () => this.ws }; }
    get_monitor() { return this.mon; }
    get_frame_rect() { return Object.assign({}, this.rect); }
    get_client_pid() { return this.pid || 1000 + Number(this.key); }
    get_wm_class() { return this.wmClass || `fake-${this.key}`; }
    connect(name, cb) {
        if (!this._handlers) this._handlers = {};
        this._handlers[name] = cb;
        return 1;
    }
    fire(name, ...args) {
        const cb = this._handlers && this._handlers[name];
        if (cb) cb(...args);
    }
    disconnect() {}
    minimize() { this.minimized = true; }
    unminimize() { this.unminimizeCalls++; this.minimized = false; }
    lower() {}
    activate() { this.activateCalls++; }
    focus() { this.focusCalls++; }
    // Muffin 6.6.3 API surface (verified against Meta-0.typelib): the
    // fullscreen state flips via make_fullscreen / unmake_fullscreen —
    // toggle_fullscreen was REMOVED in 6.6 (the dead-Super+F live bug: the
    // engine called a method that no longer exists). Do NOT re-add it here;
    // the fake must mirror the real API or the test stops being
    // discriminative.
    make_fullscreen() { this.fullscreen = true; }
    unmake_fullscreen() { this.fullscreen = false; }
    is_fullscreen() { return !!this.fullscreen; }
}

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function makeHarness(options = {}) {
    const monitors = options.monitors || [
        { x: 0, y: 0, width: 1000, height: 1000 },
        { x: 3000, y: 0, width: 800, height: 900 },
    ];
    const usable = monitors.map(g => ({ x: g.x, y: g.y + 30, width: g.width, height: g.height - 30 }));
    const tiling = usable.map(g => ({ x: g.x + 13, y: g.y + 13, width: g.width - 26, height: g.height - 26 }));
    const windows = [];
    const counts = options.counts || [4, 4];
    let key = 1;
    monitors.forEach((g, mon) => {
        const n = counts[mon] || 0;
        for (let i = 0; i < n; i++) {
            const width = Math.max(100, Math.floor((g.width - 100) / Math.max(1, n)));
            windows.push(new FakeWindow(key++, 0, mon, {
                x: g.x + i * Math.floor(g.width / Math.max(1, n + 1)),
                y: g.y + 30,
                width,
                height: g.height - 30,
            }));
        }
    });
    const state = {
        version: 2,
        workspaces: { 0: { enabled: true, gapsDisabled: false, sides: { 0: { monitors: {} } } } },
        windowFlags: {},
    };
    const settings = {
        enableHotkeys: false,
        favPositionsEnabled: false,
        tilingDefaultEnabled: true,
        scrollingDefaultEnabled: true,
        scrollingVisibleColumns: 2,
        innerGap: 18,
        outerGap: options.outerGap === undefined ? 13 : options.outerGap,
        minTileSizePx: 120,
        minimizeOffscreenWindows: options.minimizeOffscreenWindows !== false,
        snapPeekPx: 72,
        ghostSliverPx: 18,
        debugRetileLog: false,
    };
    const harness = {
        monitors, usable, tiling, windows, state, settings,
        saves: [], ghostInstances: [], hooks: null, snapCalls: [], logInstances: [],
        focusWindow: windows.find(w => w.mon === 0 && w.key === '2') || windows[0] || null,
    };

    const display = {
        _handlers: {},
        connect(name, cb) {
            if (!this._handlers[name]) this._handlers[name] = [];
            this._handlers[name].push(cb);
            return 1;
        },
        disconnect() {},
        get_n_monitors() { return monitors.length; },
        get_monitor_geometry(mon) { return monitors[mon] ? Object.assign({}, monitors[mon]) : null; },
        get_focus_window() { return harness.focusWindow; },
    };
    // Fire a MetaDisplay signal the way Muffin does (instance first).
    harness.fireDisplay = (name, ...args) => {
        for (const cb of (display._handlers[name] || []).slice()) cb(display, ...args);
    };
    const workspaceManager = {
        connect() { return 1; },
        disconnect() {},
        get_active_workspace_index() { return 0; },
        get_active_workspace() { return null; },
    };
    const stage = { connect() { return 1; }, disconnect() {} };
    const timers = new Map();
    let nextTimerId = 1;
    const mainloop = {
        timeout_add(delay, callback) {
            const id = nextTimerId++;
            timers.set(id, { delay, callback });
            return id;
        },
        source_remove(id) { timers.delete(id); },
    };
    harness.pendingTimerIds = () => Array.from(timers.keys());
    harness.pendingTimerDelays = () => Array.from(timers.values()).map(timer => timer.delay);
    harness.pendingTimerDelay = id => (timers.get(id) || {}).delay;
    if (typeof options.setup === 'function') options.setup(harness);
    harness.runTimer = (id) => {
        const timer = timers.get(id);
        if (!timer) return false;
        timers.delete(id);
        timer.callback();
        return true;
    };
    harness.runNextTimer = () => {
        const next = timers.entries().next();
        if (next.done) return false;
        const [id, timer] = next.value;
        timers.delete(id);
        timer.callback();
        return true;
    };
    const settingsModule = {
        BindingDirection: { IN: 1 },
        ExtensionSettings: class {
            constructor() {
                this.settingsData = Object.fromEntries(
                    Object.entries(settings).map(([key, value]) => [key, { value }]));
            }
            bindProperty() {}
        },
    };
    const wu = {
        listAllMetaWindows: () => windows,
        listTilingCandidates: () => windows,
        // Mirror the real gate + isFullscreen() (window-utils.js:259): a
        // fullscreen window is OUT of the tileable set (it covers the work
        // area; the strip re-flows without it). The real isFullscreen checks
        // the .fullscreen property FIRST, then the is_fullscreen() method —
        // the stub mirrors both so the legacy-toggle fallback test below can
        // exercise a window that only has the old-style property/method set.
        isWindowTileableExcludingMinimized: w => !!(w && !(w.fullscreen || (typeof w.is_fullscreen === 'function' && w.is_fullscreen()))),
        isWindowTileable: () => true,
        isFullscreen: w => !!(w && (w.fullscreen || (typeof w.is_fullscreen === 'function' && w.is_fullscreen()))),
        isMinimized: w => !!(w && w.minimized),
        canMinimize: () => true,
        getUsableScreenArea: mon => usable[mon] ? Object.assign({}, usable[mon]) : null,
        applyOuterGapToArea: (area, g) => {
            if (!area) return null;
            const gg = Math.max(0, Math.floor(Number(g) || 0));
            return { x: area.x + gg, y: area.y + gg, width: area.width - 2 * gg, height: area.height - 2 * gg };
        },
        getTilingWorkArea: (mon, g) => {
            const u = usable[mon];
            if (!u) return null;
            const gg = Math.max(0, Math.floor(Number(g) || 0));
            return { x: u.x + gg, y: u.y + gg, width: u.width - 2 * gg, height: u.height - 2 * gg };
        },
        snapToRect(w, rect) {
            harness.snapCalls.push({ key: String(w.key), rect: Object.assign({}, rect) });
            w.rect = Object.assign({}, rect);
        },
        setPerfAB() {},
        getPerfStats: () => ({ skippedSame: 0, moves: 0 }),
        resetPerfStats() {},
    };
    class StateIO {
        loadState() { return state; }
        saveState(next) { harness.saves.push(clone(next)); }
    }
    class Hooks {
        constructor(uuid, ctx) {
            harness.hooks = ctx;
            this.ctx = ctx;
        }
        requestStatusRefresh() {}
        destroy() {}
    }
    class Ghosts {
        constructor() {
            this.entries = new Map();
            this.onActivate = null;
            harness.ghostInstances.push(this);
        }
        ensure(key, w, slice, target) { this.entries.set(String(key), { slice, target, window: w }); }
        destroy(key) { this.entries.delete(String(key)); }
        destroyAll() { this.entries.clear(); }
        windowOf(key) {
            const entry = this.entries.get(String(key));
            return entry && entry.window;
        }
        get count() { return this.entries.size; }
        debugDump() { return []; }
    }
    class Log {
        constructor() { harness.logInstances.push(this); this.lines = []; }
        line(msg) { this.lines.push(String(msg)); }
        close() {}
    }
    class Hotkeys {
        enable() {}
        disable() {}
    }

    const stubs = {
        './hyprmon/window-utils': wu,
        './hyprmon/tiling-state-io': { TilingStateIO: StateIO },
        './hyprmon/window-grabs': { connectWindowGrabs(sm, handlers) { harness.grabs = handlers; } },
        './hyprmon/forced-float-rules': { compileForcedFloatRules: () => [] },
        './external-hooks': { ExternalHooks: Hooks },
        './hotkeys': { Hotkeys },
        './file-log': { EngineLog: Log },
        './ghost-preview': { GhostPreview: Ghosts, intersectRect },
    };
    const oldLoad = Module._load;
    const oldImports = global.imports;
    const oldDisplay = global.display;
    const oldWorkspaceManager = global.workspace_manager;
    const oldStage = global.stage;
    const oldLog = global.log;
    const oldLogError = global.logError;
    Module._load = function(request, parent, isMain) {
        if (parent && parent.filename === enginePath && stubs[request]) return stubs[request];
        return oldLoad.apply(this, arguments);
    };
    global.imports = {
        gi: {
            Meta: { WindowType: { NORMAL: 0 } },
            Clutter: {
                EventType: { BUTTON_PRESS: 1, BUTTON_RELEASE: 2, KEY_PRESS: 3, KEY_RELEASE: 4 },
                ModifierType: { MOD1_MASK: 8, CONTROL_MASK: 4, META_1_MASK: 8 },
            },
            Cinnamon: {},
            GLib: { get_user_config_dir: () => '/tmp', PRIORITY_DEFAULT: 0 },
        },
        ui: { main: { notify() {} }, settings: settingsModule },
        mainloop,
    };
    global.display = display;
    global.workspace_manager = workspaceManager;
    global.stage = stage;
    global.log = () => {};
    global.logError = () => {};
    delete require.cache[enginePath];
    let Engine;
    try {
        Engine = require(enginePath).Engine;
    } finally {
        Module._load = oldLoad;
        global.imports = oldImports;
        global.log = oldLog;
        global.logError = oldLogError;
    }
    harness.Engine = Engine;
    harness.engine = new Engine('reset-test');
    harness.restore = () => {
        try { harness.engine.destroy(); } catch (e) {}
        global.display = oldDisplay;
        global.workspace_manager = oldWorkspaceManager;
        global.stage = oldStage;
        if (oldImports === undefined) delete global.imports;
        else global.imports = oldImports;
    };
    return harness;
}

function monitorsState(harness, mon) {
    const monitors = harness.state.workspaces[0].sides[0].monitors;
    const key = String(mon);
    if (!monitors[key]) {
        monitors[key] = {
            scrolling: true,
            widths: {},
            autoWidths: [],
            order: null,
            orderIdent: null,
            settledOrder: null,
            coords: {},
            pin: null,
        };
    }
    return monitors[key];
}

function geometry(harness) {
    return harness.windows.map(w => [w.key, w.rect.x, w.rect.y, w.rect.width, w.rect.height]);
}

function seedArrangementMemory(harness, mon) {
    const st = monitorsState(harness, mon);
    const window = harness.windows.find(w => w.mon === mon);
    const key = window ? window.key : `saved-${mon}`;
    const identity = window ? `${key}:fake-${key}` : `saved:${mon}`;
    const rect = { x: 1, y: 2, width: 300, height: 400 };
    st.widths = { [key]: 999 };
    st.autoWidths = [key];
    st.order = [key];
    st.orderIdent = [identity];
    st.settledOrder = [key];
    st.coords = { [key]: rect };
    st.pin = { key, rect };
}

test('engine scoped reset clears only the focused monitor and uses the outer-gap band area', t => {
    const h = makeHarness();
    t.after(() => h.restore());
    for (const mon of [0, 1, 4]) seedArrangementMemory(h, mon);
    // A removed monitor's preference is layout-level state and must survive.
    monitorsState(h, 4).scrolling = false;
    const expectedOrder = { 0: ['1'], 1: ['5'], 4: ['saved-4'] };
    const expectedIdent = { 0: ['1:fake-1'], 1: ['5:fake-5'], 4: ['saved:4'] };
    const seededWidths = { 0: { 1: 999 }, 1: { 5: 999 }, 4: { 'saved-4': 999 } };
    const seededRect = { x: 1, y: 2, width: 300, height: 400 };
    h.state.workspaces[0].sides[1] = {
        monitors: { 7: clone(monitorsState(h, 4)) },
    };
    h.state.workspaces[0].sides[1].monitors[7].scrolling = false;

    // The harness focus sits on a mon0 window: the reset must clear mon0
    // ONLY — every other monitor keeps its arrangement (v0.761 scoping).
    assert.strictEqual(h.hooks.resetLayout(0), true);
    const resetSave = h.saves.find(s => {
        const m = s.workspaces[0].sides[0].monitors;
        return m[0] && m[0].settledOrder === null;
    });
    assert.ok(resetSave, 'reset persisted the cleared state before re-tile');
    const cleared = resetSave.workspaces[0].sides[0].monitors;
    {
        const st = cleared['0'];
        assert.ok(st, 'reset snapshot has the focused monitor');
        assert.deepStrictEqual(clone(st.widths), {});
        assert.deepStrictEqual(st.autoWidths, []);
        assert.deepStrictEqual(st.order, expectedOrder[0]);
        assert.deepStrictEqual(st.orderIdent, expectedIdent[0]);
        assert.strictEqual(st.settledOrder, null);
        assert.deepStrictEqual(clone(st.coords), {});
        assert.strictEqual(st.pin, null);
    }
    for (const mon of [1, 4]) {
        const st = cleared[String(mon)];
        assert.ok(st, `reset snapshot has monitor ${mon}`);
        assert.deepStrictEqual(clone(st.widths), seededWidths[mon],
            `untouched monitor ${mon} keeps its widths`);
        assert.deepStrictEqual(st.autoWidths, [mon === 1 ? '5' : 'saved-4']);
        assert.deepStrictEqual(st.settledOrder, [mon === 1 ? '5' : 'saved-4'],
            `untouched monitor ${mon} keeps its settled order`);
        assert.deepStrictEqual(clone(st.coords), { [mon === 1 ? '5' : 'saved-4']: seededRect });
        assert.deepStrictEqual(clone(st.pin), { key: mon === 1 ? '5' : 'saved-4', rect: seededRect });
        assert.deepStrictEqual(st.order, expectedOrder[mon]);
        assert.deepStrictEqual(st.orderIdent, expectedIdent[mon]);
    }
    const removed = monitorsState(h, 4);
    assert.deepStrictEqual(clone(removed.widths), seededWidths[4]);
    assert.strictEqual(removed.settledOrder !== null, true);
    assert.strictEqual(removed.scrolling, false, 'reset preserves scrolling preference');
    // The saved sideview entry for a NON-focused monitor is untouched too.
    const savedSide = resetSave.workspaces[0].sides[1].monitors[7];
    assert.deepStrictEqual(savedSide.order, ['saved-4'], 'reset preserves order on every persisted side');
    assert.deepStrictEqual(savedSide.orderIdent, ['saved:4']);
    assert.deepStrictEqual(clone(savedSide.widths), seededWidths[4]);
    assert.deepStrictEqual(savedSide.autoWidths, ['saved-4']);
    assert.notStrictEqual(savedSide.settledOrder, null);
    assert.deepStrictEqual(clone(savedSide.coords), { 'saved-4': seededRect });
    assert.deepStrictEqual(clone(savedSide.pin), { key: 'saved-4', rect: seededRect });
    assert.strictEqual(savedSide.scrolling, false);

    // Second reset with focus on a mon1 window: mon1 gets cleared now, and
    // mon0 keeps the fresh engine state its first reset+retile stamped.
    // NOTE: the first retile rewrites the untouched monitors' orderIdent to
    // the live pid:wm_class identities, so the preservation assertions below
    // compare against the state captured right BEFORE the second reset —
    // "reset preserves order/orderIdent" means exactly that, whatever they
    // happen to hold at reset time.
    const mon0StateAfterFirst = clone(monitorsState(h, 0));
    const mon1BeforeSecond = clone(monitorsState(h, 1));
    const mon1Window = h.windows.find(w => w.mon === 1);
    h.focusWindow = mon1Window;
    const saveStart2 = h.saves.length;
    assert.strictEqual(h.hooks.resetLayout(0), true);
    const secondSave = h.saves.slice(saveStart2).find(s => {
        const m = s.workspaces[0].sides[0].monitors;
        return m[1] && m[1].settledOrder === null;
    });
    assert.ok(secondSave, 'the focused-monitor reset persisted the mon1 clearing');
    const m2 = secondSave.workspaces[0].sides[0].monitors;
    assert.deepStrictEqual(clone(m2['1'].widths), {});
    assert.deepStrictEqual(m2['1'].autoWidths, []);
    assert.deepStrictEqual(m2['1'].coords, {});
    assert.strictEqual(m2['1'].pin, null);
    assert.deepStrictEqual(m2['1'].order, mon1BeforeSecond.order);
    assert.deepStrictEqual(m2['1'].orderIdent, mon1BeforeSecond.orderIdent);
    assert.notStrictEqual(m2['0'].settledOrder, null, 'the untouched monitor keeps its settled order');
    assert.deepStrictEqual(clone(m2['0'].widths), clone(mon0StateAfterFirst.widths),
        'the untouched monitor keeps its widths');

    // outerGap=13 insets the tiling area and the canonical band honors it
    // (v0.769): reset plans land on the inset area, not the usable area.
    for (const w of h.windows) {
        const area = h.tiling[w.mon];
        assert.strictEqual(w.rect.y, area.y);
        assert.strictEqual(w.rect.height, area.height);
    }
});

test('engine reset without attributable focus falls back to the all-monitors sweep', t => {
    const h = makeHarness();
    t.after(() => h.restore());
    for (const mon of [0, 1]) seedArrangementMemory(h, mon);
    h.state.workspaces[0].sides[1] = {
        monitors: { 7: clone(monitorsState(h, 1)) },
    };
    // No focus and no pending activation target: there is no signal for
    // WHICH monitor the reset belongs to, so the legacy all-monitors sweep
    // (every connected + persisted monitor, every persisted side) applies.
    h.focusWindow = null;
    assert.strictEqual(h.hooks.resetLayout(0), true);
    const resetSave = h.saves.find(s => {
        const m = s.workspaces[0].sides[0].monitors;
        return m[0] && m[0].settledOrder === null && m[1] && m[1].settledOrder === null;
    });
    assert.ok(resetSave, 'unattributable focus clears every monitor');
    const cleared = resetSave.workspaces[0].sides[0].monitors;
    for (const mon of [0, 1]) {
        const st = cleared[String(mon)];
        assert.deepStrictEqual(clone(st.widths), {});
        assert.deepStrictEqual(st.autoWidths, []);
        assert.strictEqual(st.settledOrder, null);
        assert.deepStrictEqual(clone(st.coords), {});
        assert.strictEqual(st.pin, null);
    }
    const savedSide = resetSave.workspaces[0].sides[1].monitors[7];
    assert.deepStrictEqual(clone(savedSide.widths), {});
    assert.strictEqual(savedSide.settledOrder, null);
    assert.strictEqual(savedSide.pin, null);
});

test('engine reset attributes an unfocused reset to the pending activation target', t => {
    const h = makeHarness();
    t.after(() => h.restore());
    for (const mon of [0, 1]) seedArrangementMemory(h, mon);
    // A ghost click marks the activation target; focus resolution then fails
    // (null). The target's monitor must own the reset, not the fallback.
    const mon1Window = h.windows.find(w => w.mon === 1);
    const ghosts = h.ghostInstances[0];
    ghosts.ensure(mon1Window.key, mon1Window, { x: 0, y: 0, width: 18, height: 100 }, null);
    ghosts.onActivate(mon1Window.key);
    h.focusWindow = null;
    assert.strictEqual(h.hooks.resetLayout(0), true);
    const resetSave = h.saves.find(s => {
        const m = s.workspaces[0].sides[0].monitors;
        return m[1] && m[1].settledOrder === null;
    });
    assert.ok(resetSave, 'the target monitor got cleared');
    const cleared = resetSave.workspaces[0].sides[0].monitors;
    assert.deepStrictEqual(clone(cleared['1'].widths), {});
    assert.strictEqual(cleared['1'].pin, null);
    assert.notStrictEqual(cleared['0'].settledOrder, null,
        'the non-target monitor keeps its arrangement');
    assert.notDeepStrictEqual(clone(cleared['0'].widths), {});
});

test('engine startup rebuild uses the canonical band despite a cropped focus', t => {
    const h = makeHarness({
        monitors: [{ x: 0, y: 0, width: 1000, height: 1000 }],
        counts: [4], outerGap: 13, minimizeOffscreenWindows: false,
    });
    t.after(() => h.restore());

    const st = monitorsState(h, 0);
    st.order = h.windows.map(w => w.key);
    const cropped = h.windows[0];
    cropped.rect.x = -300;
    h.focusWindow = cropped;

    assert.strictEqual(h.runNextTimer(), true, 'startup retile timer was scheduled');
    for (const w of h.windows) {
        assert.strictEqual(w.rect.y, h.tiling[0].y,
            'a cropped startup focus must not drop the canonical band; the band honors outerGap');
        assert.strictEqual(w.rect.height, h.tiling[0].height);
    }
});

test('engine startup restore keeps a deferred window in the strip', t => {
    const h = makeHarness({
        monitors: [{ x: 0, y: 0, width: 1000, height: 1000 }],
        counts: [4], outerGap: 0,
        setup(harness) {
            const st = monitorsState(harness, 0);
            st.order = harness.windows.map(w => w.key);
            st.orderIdent = harness.windows.map(w => `${1000 + Number(w.key)}:fake-${w.key}`);
            const target = harness.windows[2];
            target.minimized = true;
            target.unminimize = function () { this.unminimizeCalls++; };
        },
    });
    t.after(() => h.restore());

    const target = h.windows[2];
    const st = monitorsState(h, 0);
    assert.strictEqual(target.unminimizeCalls, 1, 'startup requested the restore');
    assert.strictEqual(target.minimized, true, 'the fake compositor hop is still pending');

    const startupRetile = h.pendingTimerIds().find(id => h.pendingTimerDelay(id) === 150);
    assert.ok(startupRetile, 'startup retile timer');
    assert.strictEqual(h.runTimer(startupRetile), true);
    assert.ok(st.settledOrder && st.settledOrder.includes(target.key),
        'the pending startup restore must not temporarily drop the strip slot');
    assert.strictEqual(target.unminimizeCalls, 1, 'startup must not re-assert unminimize');

    target.minimized = false;
    h.hooks.retileWorkspace(0, true);
    assert.ok(st.settledOrder.includes(target.key));
    const area = h.usable[0];
    assert.ok(target.rect.x >= area.x && target.rect.x + target.rect.width <= area.x + area.width);
});

test('engine ordinary retile preserves the canonical band with a cropped async frame', t => {
    const h = makeHarness({
        monitors: [{ x: 0, y: 0, width: 1000, height: 1000 }],
        counts: [4], outerGap: 13, minimizeOffscreenWindows: false,
    });
    t.after(() => h.restore());

    h.hooks.resetLayout(0);
    const cropped = h.windows[0];
    cropped.rect = { x: -300, y: 43, width: 400, height: 944 };
    // A different real focus changes the requested pan, so this is an ordinary
    // re-tile rather than the identical-plan fast path. It must not mistake the
    // cropped frame for a request to return to the legacy inset planner.
    h.focusWindow = h.windows[3];
    h.hooks.retileWorkspace(0, false);

    for (const w of h.windows) {
        assert.strictEqual(w.rect.y, h.tiling[0].y);
        assert.strictEqual(w.rect.height, h.tiling[0].height);
    }
});

test('engine repeated reset is deterministic and soft widths stay soft', t => {
    const h = makeHarness({ minimizeOffscreenWindows: false });
    t.after(() => h.restore());

    h.hooks.resetLayout(0);
    const firstGeometry = geometry(h);
    const firstOrder = [0, 1].map(mon => monitorsState(h, mon).settledOrder.slice());
    const firstFinalWidths = [0, 1].map(mon => clone(monitorsState(h, mon).widths));
    const firstFinalAuto = [0, 1].map(mon => monitorsState(h, mon).autoWidths.slice());

    // Model the engine's own width stamps after applyRects. They must remain
    // soft on a normal re-tile and must not turn into user-pinned widths.
    for (const mon of [0, 1]) {
        const st = monitorsState(h, mon);
        const keys = h.windows.filter(w => w.mon === mon).map(w => w.key);
        st.autoWidths = keys.slice();
        for (const w of h.windows.filter(w => w.mon === mon)) {
            st.widths[w.key] = Math.floor(w.rect.width) + h.settings.innerGap;
        }
    }
    const softWidths = [0, 1].map(mon => clone(monitorsState(h, mon).widths));
    h.hooks.retileWorkspace(0, true);
    assert.deepStrictEqual(geometry(h), firstGeometry, 'soft re-tile changed final geometry');
    for (const mon of [0, 1]) {
        const st = monitorsState(h, mon);
        assert.deepStrictEqual(clone(st.widths), softWidths[mon], 'soft width values drifted');
        assert.deepStrictEqual(st.autoWidths, h.windows.filter(w => w.mon === mon).map(w => w.key));
    }

    // v0.761: reset is scoped to the focused monitor (default focus = mon0),
    // so the second reset clears mon0 only and must leave mon1's soft state
    // completely untouched — widths, provenance, settled order, everything.
    const saveStart = h.saves.length;
    const preservedSecondOrder = [0, 1].map(mon => clone(monitorsState(h, mon).order));
    const preservedSecondIdent = [0, 1].map(mon => clone(monitorsState(h, mon).orderIdent));
    const untouchedSecondState = [0, 1].map(mon => clone(monitorsState(h, mon)));
    h.hooks.resetLayout(0);
    const secondResetSave = h.saves.slice(saveStart).find(s => {
        const m = s.workspaces[0].sides[0].monitors;
        return m[0] && m[0].settledOrder === null;
    });
    assert.ok(secondResetSave, 'second reset persisted cleared state before re-tile');
    const secondMonitors = secondResetSave.workspaces[0].sides[0].monitors;
    {
        const st = secondMonitors['0'];
        assert.deepStrictEqual(clone(st.widths), {});
        assert.deepStrictEqual(st.autoWidths, []);
        assert.deepStrictEqual(st.order, preservedSecondOrder[0]);
        assert.deepStrictEqual(st.orderIdent, preservedSecondIdent[0]);
        assert.deepStrictEqual(clone(st.coords), {});
        assert.strictEqual(st.pin, null);
    }
    {
        const st = secondMonitors['1'];
        assert.deepStrictEqual(clone(st.widths), untouchedSecondState[1].widths,
            'the untouched monitor keeps its soft widths');
        assert.deepStrictEqual(st.autoWidths, untouchedSecondState[1].autoWidths);
        assert.deepStrictEqual(st.order, preservedSecondOrder[1]);
        assert.deepStrictEqual(st.orderIdent, preservedSecondIdent[1]);
        assert.deepStrictEqual(clone(st.coords), untouchedSecondState[1].coords);
        assert.deepStrictEqual(clone(st.pin), untouchedSecondState[1].pin);
        assert.deepStrictEqual(st.settledOrder, untouchedSecondState[1].settledOrder);
    }
    assert.deepStrictEqual(geometry(h), firstGeometry, 'second reset changed final geometry');
    assert.deepStrictEqual([0, 1].map(mon => monitorsState(h, mon).settledOrder.slice()), firstOrder);
    {
        // mon0 was cleared and re-derived: it must land on the identical
        // first-reset result (determinism) with engine-soft provenance.
        const st = monitorsState(h, 0);
        assert.deepStrictEqual(clone(st.widths), firstFinalWidths[0], 'reset changed final soft widths');
        assert.deepStrictEqual(st.autoWidths, firstFinalAuto[0], 'reset changed soft-width provenance');
        for (const key of Object.keys(st.widths)) {
            assert.ok(st.autoWidths.includes(key), `reset width ${key} must remain engine-soft`);
        }
    }
    {
        // mon1 keeps exactly the soft state the re-tile left behind.
        const st = monitorsState(h, 1);
        assert.deepStrictEqual(clone(st.widths), softWidths[1], 'untouched monitor soft widths drifted');
        assert.deepStrictEqual(st.autoWidths, h.windows.filter(w => w.mon === 1).map(w => w.key));
    }
});

test('engine canonical applyRects emits only final-pan ghost lanes', t => {
    const h = makeHarness({ monitors: [{ x: 0, y: 0, width: 1000, height: 1000 }], counts: [4], outerGap: 0 });
    t.after(() => h.restore());
    h.focusWindow = h.windows[1];
    h.hooks.resetLayout(0);

    const ghosts = h.ghostInstances[0];
    assert.ok(ghosts.entries.size > 0, 'crossing slots should have ghosts');
    for (const [key, entry] of ghosts.entries) {
        // v0.771/772 SEAM-EXACT END LANE: this fresh left-end pan realizes a
        // single crossing side whose lane covers the marker straddle minus one
        // gap half (straddle 54 + gapHalfB 9 - innerGap 18 = 45), ending
        // exactly one innerGap before the first full frame. The old v0.768
        // 2xghostW cap clipped it to 36px and left a 9px wallpaper void.
        assert.strictEqual(entry.slice.width, 45);
        const w = h.windows.find(candidate => candidate.key === key);
        assert.ok(w, `ghost for unknown window ${key}`);
        assert.ok(!w.minimized || w.rect.width > 0);
    }
    // A fully off-view slot has no final intersection and therefore no lane.
    // The fake window list is ordered a,b,c,d; at the fresh left end d is
    // off-view while c is the right crossing slot.
    assert.ok(!ghosts.entries.has('4'), 'fully offscreen d must not get a ghost');
    assert.ok(ghosts.entries.has('3'), 'partially visible c should get a ghost');
});

test('engine deferred unminimize keeps the strip slot and width truth stable', t => {
    const h = makeHarness({
        monitors: [{ x: 0, y: 0, width: 1000, height: 1000 }],
        counts: [4], outerGap: 0,
    });
    t.after(() => h.restore());
    h.focusWindow = h.windows[1];
    h.hooks.resetLayout(0);

    const target = h.windows[2];
    const ghosts = h.ghostInstances[0];
    assert.ok(target.minimized, 'the crossing slot starts engine-minimized');
    assert.ok(ghosts.entries.has(target.key));
    const st = monitorsState(h, 0);
    const beforeSettled = st.settledOrder.slice();
    st.widths = { [target.key]: 777 };
    st.autoWidths = [target.key];

    // Model Muffin's unmap->map hop: unminimize() has been requested, but the
    // window is still minimized when the next engine re-tile arrives.
    target.unminimize = function () { this.unminimizeCalls++; };
    ghosts.onActivate(target.key);
    assert.strictEqual(target.unminimizeCalls, 1);
    assert.strictEqual(target.minimized, true);

    h.hooks.retileWorkspace(0, true);
    assert.deepStrictEqual(st.settledOrder, beforeSettled,
        'a transient minimized restore must not drop or reorder the strip slot');
    assert.strictEqual(st.widths[target.key], 777,
        'a restoring frame must not be learned as a live width');
    assert.strictEqual(target.unminimizeCalls, 1, 'restore must not be re-asserted');

    // The compositor completes the hop; the next apply may finally retire the
    // restoring membership and place the window on its planned rect.
    target.minimized = false;
    h.hooks.retileWorkspace(0, true);
    assert.strictEqual(target.unminimizeCalls, 1);
    const r = target.rect;
    const area = h.usable[0];
    assert.ok(r.x >= area.x && r.x + r.width <= area.x + area.width,
        'the completed restore is revealed by the explicit activation target');
});

test('engine restoring retile bypasses no-focus and identical-plan early returns', t => {
    const h = makeHarness({
        monitors: [{ x: 0, y: 0, width: 1000, height: 1000 }],
        counts: [4], outerGap: 0,
    });
    t.after(() => h.restore());
    h.focusWindow = h.windows[1];
    h.hooks.resetLayout(0);
    const target = h.windows[2];
    const ghosts = h.ghostInstances[0];
    assert.ok(ghosts.entries.has(target.key));

    target.unminimize = function () { this.unminimizeCalls++; };
    ghosts.onActivate(target.key);
    assert.strictEqual(target.minimized, true);
    const deferredActivations = h.pendingTimerIds().filter(id => {
        const delay = h.pendingTimerDelay(id);
        return delay === 150 || delay === 600 || delay === 1200;
    });
    assert.strictEqual(deferredActivations.length, 3,
        'the restore queued its delayed focus and re-assertions');

    // Reset clears the old activation intent but keeps the deferred restore in
    // the strip. Establish a no-focus plan while that restore is still pending.
    h.focusWindow = null;
    h.hooks.resetLayout(0);
    for (const id of deferredActivations) {
        assert.ok(!h.pendingTimerIds().includes(id), 'reset cancelled the stale delayed activation');
    }
    assert.strictEqual(target.unminimizeCalls, 1, 'reset must not repeat an in-flight unminimize');
    const snapsBefore = h.snapCalls.filter(call => call.key === target.key).length;

    // Muffin has now mapped the window, but no apply pass has observed it yet.
    // An ordinary retile must still reconcile it instead of taking either the
    // no-focus or identical-plan fast path.
    target.minimized = false;
    h.hooks.retileWorkspace(0, false);
    assert.ok(h.snapCalls.filter(call => call.key === target.key).length > snapsBefore,
        'the pending restore must reach applyRects despite an identical plan');
    assert.strictEqual(target.unminimizeCalls, 1, 'completion must not repeat unminimize');
    assert.strictEqual(target.activateCalls, 0, 'reset left no delayed focus callback to run');
});

test('engine explicit activation target overrides stale non-null focus', t => {
    const h = makeHarness({
        monitors: [{ x: 0, y: 0, width: 1000, height: 1000 }],
        counts: [4], outerGap: 0,
    });
    t.after(() => h.restore());
    h.focusWindow = h.windows[1];
    h.hooks.resetLayout(0);
    const target = h.windows[2];
    const ghosts = h.ghostInstances[0];
    assert.ok(ghosts.entries.has(target.key));

    ghosts.onActivate(target.key);
    assert.strictEqual(target.minimized, false);
    // Muffin still reports the old window as focused during the async hop.
    h.focusWindow = h.windows[1];
    h.hooks.retileWorkspace(0, true);

    const r = target.rect;
    const area = h.usable[0];
    assert.ok(r.x >= area.x && r.x + r.width <= area.x + area.width,
        'the clicked target, not stale focus, owns the reveal pan');
});

test('engine newer activation cancels the previous pointer follow-through', t => {
    const h = makeHarness({
        monitors: [{ x: 0, y: 0, width: 1000, height: 1000 }],
        counts: [4], outerGap: 0, minimizeOffscreenWindows: false,
    });
    t.after(() => h.restore());
    assert.strictEqual(h.runNextTimer(), true, 'startup retile timer');
    h.focusWindow = h.windows[1];

    assert.strictEqual(h.hooks.focusNeighborPointer(0, 0, 'right'), true);
    const firstIds = h.pendingTimerIds().filter(id => h.pendingTimerDelay(id) === 350);
    assert.strictEqual(firstIds.length, 1);

    assert.strictEqual(h.hooks.focusNeighborPointer(0, 0, 'left'), true);
    const secondIds = h.pendingTimerIds().filter(id => h.pendingTimerDelay(id) === 350);
    assert.strictEqual(secondIds.length, 1);
    assert.ok(!h.pendingTimerIds().includes(firstIds[0]), 'old pointer timer was cancelled');

    h.hooks.resetLayout(0);
    assert.ok(!h.pendingTimerIds().includes(secondIds[0]), 'reset cancels pointer follow-through');
});

test('engine click pointer follow-through is reset-cancellable', t => {
    const h = makeHarness({
        monitors: [{ x: 0, y: 0, width: 1000, height: 1000 }],
        counts: [4], outerGap: 13, minimizeOffscreenWindows: false,
    });
    t.after(() => h.restore());
    assert.strictEqual(h.runNextTimer(), true, 'startup retile timer');

    // v0.769: the band now honors outerGap, so a fully-tiled window sits
    // flush inside the work area and clicks on it are skipped by design
    // (click-activation only disturbs the layout for NOT fully visible
    // windows). Crop the pressed window into the outer-gap margin so the
    // press targets a partially-outside window, as before.
    const pressed = h.windows[0];
    pressed.rect.y = h.usable[0].y;
    pressed.rect.height += 13;

    h.hooks.onXClick(100, 100, 1, true, 1);
    h.hooks.onXClick(100, 100, 1, false, 2);
    const pointerIds = h.pendingTimerIds().filter(id => h.pendingTimerDelay(id) === 350);
    assert.strictEqual(pointerIds.length, 1, 'click release queued pointer follow-through');
    h.hooks.resetLayout(0);
    assert.ok(!h.pendingTimerIds().includes(pointerIds[0]));
});

test('engine newer activation cancels stale delayed activation', t => {
    const h = makeHarness({
        monitors: [{ x: 0, y: 0, width: 1000, height: 1000 }],
        counts: [4], outerGap: 0,
    });
    t.after(() => h.restore());
    const startup = h.pendingTimerIds().find(id => h.pendingTimerDelay(id) === 150);
    assert.ok(startup);
    h.runTimer(startup);
    h.focusWindow = h.windows[1];
    h.hooks.resetLayout(0);

    const target = h.windows[2];
    const ghosts = h.ghostInstances[0];
    assert.ok(ghosts.entries.has(target.key));
    target.unminimize = function () { this.unminimizeCalls++; this.minimized = false; };
    ghosts.onActivate(target.key);
    const oldActivation = h.pendingTimerIds().find(id => h.pendingTimerDelay(id) === 1200);
    const oldFirstHop = h.pendingTimerIds().filter(id => h.pendingTimerDelay(id) === 150);
    assert.ok(oldActivation, 'restore queued its delayed re-assert');
    assert.ok(oldFirstHop.length > 0, 'restore queued its delayed focus');

    assert.strictEqual(h.hooks.focusNeighborPointer(0, 0, 'left'), true);
    assert.ok(!h.pendingTimerIds().includes(oldActivation),
        'a newer activation cancelled the old re-assert timer');
    for (const id of oldFirstHop) h.runTimer(id);
    assert.strictEqual(target.activateCalls, 0,
        'a stale delayed focus must not activate the previous target');
});

test('engine newer activation cancels minimize recheck probes', t => {
    const h = makeHarness({
        monitors: [
            { x: 0, y: 0, width: 1000, height: 1000 },
            { x: 3000, y: 0, width: 800, height: 900 },
        ],
        counts: [4, 1], outerGap: 0,
    });
    t.after(() => h.restore());
    const startup = h.pendingTimerIds().find(id => h.pendingTimerDelay(id) === 150);
    assert.ok(startup);
    h.runTimer(startup);
    h.focusWindow = h.windows[1];
    h.hooks.resetLayout(0);
    const minimized = h.windows.find(w => w.mon === 0 && w.minimized);
    assert.ok(minimized, 'the reset layout has an engine-minimized slot');

    // A cross-monitor edge activation stamps intentional input without
    // restoring the minimized slot. The following retile arms its probes.
    h.focusWindow = h.windows[4];
    h.hooks.focusEdgeMonitor(0, 'W', 0, 101);
    h.hooks.retileWorkspace(0, true);
    const recheckIds = h.pendingTimerIds().filter(id => {
        const delay = h.pendingTimerDelay(id);
        return delay === 400 || delay === 700;
    });
    assert.ok(recheckIds.length >= 2,
        `expected minimize recheck probes, got ${JSON.stringify(h.pendingTimerDelays())}`);

    h.hooks.focusEdgeMonitor(0, 'W', 0, 102);
    for (const id of recheckIds) {
        assert.ok(!h.pendingTimerIds().includes(id),
            'a newer activation must cancel an older restore probe');
    }
});

test('engine pending async minimize hop keeps the strip slot (D2)', t => {
    const h = makeHarness({
        monitors: [{ x: 0, y: 0, width: 1000, height: 1000 }],
        counts: [4], outerGap: 0,
        setup(harness) {
            const st = monitorsState(harness, 0);
            st.order = harness.windows.map(w => w.key);
            st.orderIdent = harness.windows.map(w => `${1000 + Number(w.key)}:fake-${w.key}`);
            // Model Muffin's ASYNC minimize hop: the call is recorded, but the
            // window stays mapped (minimized=false) until the test lands it.
            for (const w of harness.windows) {
                w.minimizeCalls = 0;
                w.minimize = function () { this.minimizeCalls++; };
            }
        },
    });
    t.after(() => h.restore());
    h.focusWindow = h.windows[1];
    h.hooks.resetLayout(0);

    // The off-view slots park; their minimize hops are still in flight.
    const parked = h.windows.filter(w => w.minimizeCalls > 0);
    assert.ok(parked.length > 0, 'the reset layout minimizes the off-view slots');
    for (const w of parked) {
        assert.strictEqual(w.minimizeCalls, 1,
            `key=${w.key}: the hop must be issued exactly once — the retile-end ` +
            'reconcile must not mistake the pending hop for an external restore ' +
            'and clear the membership (the v0.761 oscillation)');
        assert.strictEqual(w.minimized, false, 'the fake compositor hop is still pending');
    }

    // The retile-end reconcile must NOT classify a pending hop as an external
    // restore: it keeps membership and arms the bounded follow-up instead of
    // scheduling a competing retile. Run every pending retile/probe timer and
    // confirm no window is re-minimized behind the pending hop.
    const before = parked.map(w => w.minimizeCalls);
    for (let guard = 0; guard < 24 && h.runNextTimer(); guard++) { /* drain */ }
    parked.forEach((w, i) => {
        assert.strictEqual(w.minimizeCalls, before[i],
            `key=${w.key}: draining pending timers must not re-minimize a pending hop`);
    });

    // The follow-up probe resolved the hop once the window maps: a landed hop
    // leaves the window honestly engine-minimized, still in the strip.
    for (const w of parked) w.minimized = true;
    h.hooks.retileWorkspace(0, true);
    for (const w of parked) {
        assert.strictEqual(w.minimized, true, 'the landed hop keeps the window minimized');
        assert.strictEqual(w.minimizeCalls, 1, 'a settled engine-minimized slot is not re-minimized');
    }
    const st = monitorsState(h, 0);
    for (const w of parked) {
        assert.ok(!st.settledOrder || st.settledOrder.includes(w.key),
            `key=${w.key}: a pending/landed minimize hop must not drop the strip slot`);
    }
});

test('engine activation-pan strip with a hard pin and clamped frames fills the canonical band (symptom B)', t => {
    const h = makeHarness({
        monitors: [{ x: 0, y: 0, width: 1000, height: 1000 }],
        counts: [2], outerGap: 13, minimizeOffscreenWindows: false,
    });
    t.after(() => h.restore());

    const st = monitorsState(h, 0);
    st.widths = { 1: 300 }; // USER pin — authoritative, not in autoWidths
    st.autoWidths = [];
    const w1 = h.windows[0], w2 = h.windows[1];
    h.focusWindow = w2;

    // Warm-up retile: consumes the startup-rebuild flag (untrustedPrevOffset)
    // and records the remembered band layout, like a strip that has been on
    // screen before the pan.
    h.hooks.retileWorkspace(0, true);

    // Symptom-B inputs (live geometry, 2026-12-22): a USER-pinned width on the
    // first slot plus realized frames Muffin clamped narrow on both windows,
    // and the focus left CROPPED at the left edge. A click on the cropped
    // strip sets the activation intent; the retile that follows is the
    // activation pan. Pre-v0.763 that shape routed to the legacy snap
    // planner (activation intent broke preserveCanonicalBand, the cropped
    // focus set snapSide), which retained the realized/override widths
    // without redistribution (unf0 = 0 -> the budget share applied to
    // nobody) and left the leftover as an edge void. The canonical band —
    // now the DEFAULT for ordinary retiles — keeps the explicit pin and
    // re-shares the rest, filling the band edge to edge.
    w1.rect = { x: 0, y: 30, width: 300, height: 970 };
    w2.rect = { x: -150, y: 30, width: 300, height: 970 }; // cropped focus
    h.hooks.onXClick(50, 500, 1, true, 1); // press on the cropped strip -> activation intent
    h.hooks.retileWorkspace(0, true);

    // v0.770: the band is FLUSH horizontally (usable x/width — the window
    // edges sit on the physical monitor edge, no outerGap void) and INSET
    // vertically (gap-applied y/height).
    const band = {
        x: h.usable[0].x,
        y: h.tiling[0].y,
        width: h.usable[0].width,
        height: h.tiling[0].height,
    };
    assert.strictEqual(w1.rect.x, band.x, 'the pinned window stays flush at the band edge (no left void)');
    assert.strictEqual(w1.rect.y, band.y);
    assert.strictEqual(w1.rect.height, band.height);
    assert.strictEqual(w2.rect.x + w2.rect.width, band.x + band.width,
        'the focus window is flush right — the band is FILLED, no edge void');
    assert.strictEqual(w2.rect.y, band.y);
    assert.strictEqual(w2.rect.height, band.height);
    assert.strictEqual(w2.rect.x - (w1.rect.x + w1.rect.width), 18, 'inner seam');
    // The explicit pin survives verbatim: width-truth must not touch a USER
    // stamp, and no soft stamp was invented for the re-shared window.
    assert.deepStrictEqual(clone(st.widths), { 1: 300 });
    assert.deepStrictEqual(st.autoWidths, []);
});

test('engine width-truth skips a width-only echo when a pan moves the frame (D4)', t => {
    const h = makeHarness({
        monitors: [{ x: 0, y: 0, width: 1000, height: 1000 }],
        counts: [4], outerGap: 0, minimizeOffscreenWindows: false,
    });
    t.after(() => h.restore());

    const startup = h.pendingTimerIds().find(id => h.pendingTimerDelay(id) === 150);
    assert.ok(startup, 'startup retile timer was scheduled');
    h.runTimer(startup);

    // The applied plan widths — the same numbers the engine recorded for the
    // echo guard. A stale soft table sits 60px above the honest value (frame
    // + innerGap): past the 24px tolerance, so a pass without the echo guard
    // would re-stamp the table to frame+gap.
    const st = monitorsState(h, 0);
    const appliedWidth = {};
    for (const w of h.windows) appliedWidth[w.key] = Math.floor(w.rect.width);
    for (const w of h.windows) st.widths[w.key] = appliedWidth[w.key] + 60;
    st.autoWidths = h.windows.map(w => w.key);

    // A PAN moves every frame's x WITHOUT changing any width: the frame is
    // still the engine's own snap echoed back. The width-only echo guard must
    // skip it — the old x-AND-width guard read the pan as independent evidence
    // and re-stamped the table (the D4 width ratchet).
    for (const w of h.windows) w.rect.x += 60;
    h.hooks.retileWorkspace(0, false);

    for (const w of h.windows) {
        assert.strictEqual(st.widths[w.key], appliedWidth[w.key] + 60,
            `key=${w.key}: a panned echo frame must not re-stamp the soft width`);
    }
    assert.deepStrictEqual(st.autoWidths, h.windows.map(w => w.key));
});

test('engine startup wipe clears session-scoped arrangement but keeps identity order', t => {
    const h = makeHarness({
        monitors: [{ x: 0, y: 0, width: 1000, height: 1000 }],
        counts: [2],
        setup(harness) {
            const st = monitorsState(harness, 0);
            st.widths = { 1: 999, 2: 888 };
            st.autoWidths = ['1', '2'];
            st.order = ['1', '2'];
            st.orderIdent = ['1001:fake-1', '1002:fake-2'];
            st.settledOrder = ['1', '2'];
            st.coords = { 1: { x: 1, y: 2, width: 300, height: 400 } };
            st.pin = { key: '2', rect: { x: 5, y: 6, width: 70, height: 80 } };
        },
    });
    t.after(() => h.restore());

    // The constructor's session wipe runs on the loaded state: window-keyed
    // arrangement (order, widths, coords, pin) is cleared...
    const st = monitorsState(h, 0);
    assert.strictEqual(st.order, null, 'startup wipe clears the session-scoped order');
    assert.deepStrictEqual(clone(st.widths), {}, 'startup wipe clears the width table');
    // ...and the soft-width PROVENANCE is wiped WITH the table it describes
    // (v0.763): surviving auto-key entries pointed at cleared widths.
    assert.deepStrictEqual(st.autoWidths, [], 'startup wipe clears the soft-width provenance');
    assert.deepStrictEqual(clone(st.coords), {}, 'startup wipe clears the manual coords');
    assert.strictEqual(st.pin, null, 'startup wipe drops the retired pin');
    // Identity order is NOT session-scoped — it resumes across restarts by
    // design (v0.713), and the wipe must leave it alone.
    assert.deepStrictEqual(st.orderIdent, ['1001:fake-1', '1002:fake-2']);
    assert.deepStrictEqual(st.settledOrder, ['1', '2']);
});

test('engine reset re-derives the strip order from identity rank, not parked frames (D5)', t => {
    const h = makeHarness({
        monitors: [{ x: 0, y: 0, width: 1000, height: 1000 }],
        counts: [4], outerGap: 0, minimizeOffscreenWindows: false,
    });
    t.after(() => h.restore());

    const startup = h.pendingTimerIds().find(id => h.pendingTimerDelay(id) === 150);
    assert.ok(startup, 'startup retile timer was scheduled');
    h.runTimer(startup);

    const st = monitorsState(h, 0);
    assert.deepStrictEqual(st.settledOrder, ['1', '2', '3', '4'],
        'the startup retile settled the identity/x order');
    // On a fresh state the first retile creates the monitor entry only via
    // the settled-order persist (the ident block above it still saw null);
    // the NEXT reflow persists the identity order. Same as a fresh install:
    // orderIdent lands on the second reflow.
    assert.strictEqual(st.orderIdent, null,
        'the first retile on a fresh state has no identity order yet');
    h.hooks.retileWorkspace(0, true);
    const identBefore = st.orderIdent;
    assert.ok(Array.isArray(identBefore) && identBefore.length === 4,
        'the second retile persisted the identity order');
    assert.deepStrictEqual(identBefore, ['1001:fake-1', '1002:fake-2', '1003:fake-3', '1004:fake-4']);

    // A pan parks the frames anywhere: reorder the live x order to [4,2,3,1].
    // Reset clears settledOrder but preserves orderIdent; without the
    // identity-rank tier the derivation read those PARKED frames as the new
    // order, flipped the strip, and overwrote orderIdent with the lie.
    const park = { 4: 0, 2: 250, 3: 500, 1: 750 };
    for (const w of h.windows) {
        w.rect = { x: park[w.key], y: h.usable[0].y, width: 200, height: h.usable[0].height };
    }

    h.hooks.resetLayout(0);

    assert.deepStrictEqual(st.settledOrder, ['1', '2', '3', '4'],
        'post-reset order comes from the identity rank, never the parked x pixels');
    assert.deepStrictEqual(st.orderIdent, identBefore,
        'the identity order survives the reset unchanged');
    // The strip relaid in identity order (focus '2' between '1' and '3').
    const xOrder = h.windows.slice().sort((a, b) => a.rect.x - b.rect.x).map(w => w.key);
    assert.deepStrictEqual(xOrder, ['1', '2', '3', '4'], 'the x order follows the identity order');
});

test('engine pending minimize hop never re-stamps soft widths (D4+D2)', t => {
    const h = makeHarness({
        monitors: [{ x: 0, y: 0, width: 1000, height: 1000 }],
        counts: [4], outerGap: 0,
        setup(harness) {
            const st = monitorsState(harness, 0);
            st.order = harness.windows.map(w => w.key);
            st.orderIdent = harness.windows.map(w => `${1000 + Number(w.key)}:fake-${w.key}`);
            // Model Muffin's ASYNC minimize hop: the call is recorded, but the
            // window stays mapped (minimized=false) until the test lands it.
            for (const w of harness.windows) {
                w.minimizeCalls = 0;
                w.minimize = function () { this.minimizeCalls++; };
            }
        },
    });
    t.after(() => h.restore());
    h.focusWindow = h.windows[1];
    h.hooks.resetLayout(0);

    const parked = h.windows.filter(w => w.minimizeCalls > 0);
    assert.ok(parked.length > 0, 'the reset layout minimizes the off-view slots');

    // A stale soft width far from any honest value, plus a TRANSITIONAL frame
    // (a Muffin clamp of our own plan) that differs from the park snap the
    // engine recorded: neither is evidence. Width-truth must skip the pending
    // hop — reading it is what ping-ponged the width table 310<->933 within
    // 36ms (engine.log 2026-12-21 10:09).
    const st = monitorsState(h, 0);
    for (const w of parked) {
        st.widths[w.key] = 999;
        w.rect = { x: w.rect.x, y: h.usable[0].y, width: 200, height: h.usable[0].height };
    }
    st.autoWidths = parked.map(w => w.key);

    h.hooks.retileWorkspace(0, true);

    for (const w of parked) {
        assert.strictEqual(st.widths[w.key], 999,
            `key=${w.key}: a mid-hop transitional frame must not re-stamp the soft width`);
        assert.strictEqual(w.minimizeCalls, 1, 'the pending hop is not re-issued');
        assert.strictEqual(w.minimized, false, 'the fake compositor hop is still pending');
    }
});

// ---------------------------------------------------------------- v0.764 Phase 2: strip-window-list IPC

test('tile-order mirror snapshot reflects strip order and parked flags', t => {
    const h = makeHarness({
        monitors: [
            { x: 0, y: 0, width: 1000, height: 1000 },
            { x: 1000, y: 0, width: 800, height: 900 },
        ],
        counts: [4, 1], outerGap: 0,
    });
    t.after(() => h.restore());
    const startup = h.pendingTimerIds().find(id => h.pendingTimerDelay(id) === 150);
    assert.ok(startup);
    h.runTimer(startup);
    h.focusWindow = h.windows[1];
    h.hooks.resetLayout(0);

    const snap = h.hooks.getTileOrderSnapshot();
    assert.ok(snap, 'the snapshot builder returned a value');
    assert.strictEqual(snap.workspace, 1);
    assert.strictEqual(snap.monitors.length, 2, 'both monitors appear');

    const mon0 = snap.monitors.find(e => e.monitor === 0);
    const mon1 = snap.monitors.find(e => e.monitor === 1);
    assert.strictEqual(mon0.windows.length, 4);
    assert.strictEqual(mon1.windows.length, 1);

    // Strip order == the order the planner committed: the band planner packs
    // in strip order, so the persisted settledOrder IS the strip order.
    assert.deepStrictEqual(mon0.windows.map(w => w.key), monitorsState(h, 0).settledOrder);
    assert.deepStrictEqual(mon1.windows.map(w => w.key), ['5']);

    // parked mirrors the engine's own truth (status.json engineMinimized),
    // and the reset actually parked something to prove the flag.
    const parkedSet = new Set(h.hooks.getStatusSnapshot().engineMinimized);
    const all = mon0.windows.concat(mon1.windows);
    assert.ok(all.some(w => parkedSet.has(w.key)), 'the reset parked at least one slot');
    for (const entry of all) {
        assert.strictEqual(entry.parked, parkedSet.has(entry.key),
            `key=${entry.key}: parked must match engineMinimized membership`);
        assert.strictEqual(entry.wmClass, `fake-${entry.key}`);
        assert.strictEqual(entry.title, '', 'FakeWindow carries no title');
        assert.strictEqual(entry.xid, null, 'Muffin 6.6 exposes no X window id');
    }
});

test('activate-window restores a parked slot and pans it into view', t => {
    const h = makeHarness({
        monitors: [{ x: 0, y: 0, width: 1000, height: 1000 }],
        counts: [4], outerGap: 0,
    });
    t.after(() => h.restore());
    const startup = h.pendingTimerIds().find(id => h.pendingTimerDelay(id) === 150);
    assert.ok(startup);
    h.runTimer(startup);
    h.focusWindow = h.windows[1];
    h.hooks.resetLayout(0);
    const parkedWin = h.windows.find(w => w.mon === 0 && w.minimized);
    assert.ok(parkedWin, 'the reset parked a slot');
    const parkedKey = parkedWin.key;
    // The reset's own sweep may have restored-and-re-parked this slot, so the
    // absolute unminimize count is not 0/1 — assert the DELTA the activation adds.
    const unminBefore = parkedWin.unminimizeCalls;

    assert.strictEqual(h.hooks.activateWindow(0, null, parkedKey), true);
    assert.strictEqual(parkedWin.unminimizeCalls, unminBefore + 1,
        'the activation requested exactly one restore');
    assert.strictEqual(parkedWin.minimized, false, 'the fake unminimize is synchronous');

    // The delayed activation: focus + forced retile (pan-in). The activation
    // timer is the newest 150 ms timer.
    const ids = h.pendingTimerIds().filter(id => h.pendingTimerDelay(id) === 150);
    assert.ok(ids.length >= 1, 'the delayed activation was scheduled');
    h.runTimer(ids[ids.length - 1]);
    assert.ok(parkedWin.activateCalls >= 1 || parkedWin.focusCalls >= 1,
        'the window was activated');

    // The focus-snap rule revealed the target: fully inside the usable band.
    const u = h.usable[0];
    assert.ok(parkedWin.rect.x >= u.x, 'the window was panned into the band');
    assert.ok(parkedWin.rect.x + parkedWin.rect.width <= u.x + u.width,
        'the window is fully revealed — no off-view remainder');

    // The retile-end reconcile completed the async restore: the slot left
    // engineMinimized and the mirror agrees.
    const parkedSet = new Set(h.hooks.getStatusSnapshot().engineMinimized);
    assert.ok(!parkedSet.has(parkedKey), 'the restored slot left engineMinimized');
    const snap = h.hooks.getTileOrderSnapshot();
    const entry = snap.monitors[0].windows.find(e => e.key === parkedKey);
    assert.ok(entry, 'the window is still in the strip');
    assert.strictEqual(entry.parked, false);
});

test('activate-window on a live window focuses and pans without a restore', t => {
    const h = makeHarness({
        monitors: [{ x: 0, y: 0, width: 1000, height: 1000 }],
        counts: [4], outerGap: 0,
    });
    t.after(() => h.restore());
    const startup = h.pendingTimerIds().find(id => h.pendingTimerDelay(id) === 150);
    assert.ok(startup);
    h.runTimer(startup);
    h.focusWindow = h.windows[1];
    h.hooks.resetLayout(0);
    const liveWin = h.windows.find(w => w.mon === 0 && !w.minimized && w !== h.focusWindow);
    assert.ok(liveWin, 'a live non-focused window exists');

    assert.strictEqual(h.hooks.activateWindow(0, null, liveWin.key), true);
    assert.strictEqual(liveWin.unminimizeCalls, 0, 'a live window is not restored');

    const ids = h.pendingTimerIds().filter(id => h.pendingTimerDelay(id) === 150);
    assert.ok(ids.length >= 1);
    h.runTimer(ids[ids.length - 1]);
    assert.ok(liveWin.activateCalls >= 1 || liveWin.focusCalls >= 1, 'the window was activated');

    const u = h.usable[0];
    assert.ok(liveWin.rect.x >= u.x && liveWin.rect.x + liveWin.rect.width <= u.x + u.width,
        'the focus-snap rule revealed the live window');
});

test('activate-window with an unknown key is a no-op', t => {
    const h = makeHarness({ counts: [2] });
    t.after(() => h.restore());
    assert.strictEqual(h.hooks.activateWindow(0, null, '99999'), false);
});

// v0.765: identity carryover on window recreation. An app restart destroys
// the window and spawns a new one under a fresh stable sequence AND a fresh
// pid — without carryover it merged into the strip TAIL by x-rank with
// default widths (observed: a restarted Telegram "swapped the order and
// went 1:1"). The departure is parked on 'unmanaged'; the newborn reclaims
// the slot's rank and explicit width on 'window-created'.
function seedRestartArrangement(h) {
    let guard = 0;
    while (h.runNextTimer() && guard++ < 100) {} // consume startup retile + rebuild
    const st = monitorsState(h, 0);
    st.widths = { 1: 585 };
    st.autoWidths = [];
    st.order = null;
    st.settledOrder = ['1', '2'];
    st.orderIdent = ['1001:fake-1', '1002:fake-2'];
    return st;
}

test('recreated window (app restart) reclaims its slot rank and explicit width', t => {
    const h = makeHarness({ counts: [2, 0] });
    t.after(() => h.restore());
    const st = seedRestartArrangement(h);

    // The app restarts: old window destroyed, then a same-class window
    // appears with a fresh stable sequence AND a fresh pid.
    const old = h.windows.find(w => w.key === '1');
    h.windows.splice(h.windows.indexOf(old), 1);
    old.fire('unmanaged');
    assert.strictEqual(st.widths['1'], undefined, 'unmanaged cleanup drops the departed width');

    // Intermediate retile while only the survivor remains — in production
    // unmanage and create are seconds apart and the retile lands between
    // them, rewriting settledOrder/orderIdent WITHOUT the departed key.
    let guard = 0;
    while (h.runNextTimer() && guard++ < 100) {}
    assert.deepStrictEqual(clone(st.settledOrder), ['2'],
        'the intermediate retile settles the survivor-only strip');

    const reborn = new FakeWindow('20', 0, 0, { x: 0, y: 30, width: 900, height: 970 });
    reborn.wmClass = 'fake-1'; // fresh pid (1020), SAME class as the departed window
    h.windows.push(reborn);
    h.fireDisplay('window-created', reborn);
    guard = 0;
    while (h.runNextTimer() && guard++ < 100) {}

    assert.strictEqual(st.widths['20'], 585, 'explicit width carried to the reborn key');
    assert.strictEqual(st.widths['1'], undefined, 'departed width entry stays gone');
    const other = h.windows.find(w => w.key === '2');
    assert.ok(reborn.rect.x < other.rect.x,
        `reborn reclaims the departed slot (reborn x=${reborn.rect.x}, other x=${other.rect.x})`);
    // Stored widths are CELL widths (frame + innerGap); the planner renders
    // cell - padding on non-touching edges. Leftmost cell: only the right
    // seam pads (gapHalf = 9), so the carried 585 cell realizes as 576.
    assert.strictEqual(reborn.rect.width, 585 - 9, 'the carried width is honored by the planner');
});

test('recreated window carries width when unmanage ran detached (ws=null)', t => {
    const h = makeHarness({ counts: [2, 0] });
    t.after(() => h.restore());
    const st = seedRestartArrangement(h);

    const old = h.windows.find(w => w.key === '1');
    h.windows.splice(h.windows.indexOf(old), 1);
    old.ws = null; // Muffin detached the window before the unmanaged signal
    old.fire('unmanaged');
    // Cleanup skipped: the width entry survives under the departed key —
    // the observed widths/6=585 survivor of the Telegram incident.
    assert.strictEqual(st.widths['1'], 585, 'detached unmanage skips the width cleanup');
    let guard = 0;
    while (h.runNextTimer() && guard++ < 100) {}

    const reborn = new FakeWindow('20', 0, 0, { x: 0, y: 30, width: 900, height: 970 });
    reborn.wmClass = 'fake-1';
    h.windows.push(reborn);
    h.fireDisplay('window-created', reborn);
    guard = 0;
    while (h.runNextTimer() && guard++ < 100) {}

    assert.strictEqual(st.widths['20'], 585, 'width carried even though the entry was never cleaned');
    assert.strictEqual(st.widths['1'], undefined, 'departed width entry moved, not duplicated');
    const other = h.windows.find(w => w.key === '2');
    assert.ok(reborn.rect.x < other.rect.x, 'reborn reclaims the departed slot');
    assert.strictEqual(reborn.rect.width, 585 - 9, 'the carried width is honored by the planner');
});

// ---------------------------------------------------------------------------
// v0.773: Super+F fullscreen toggle. A fullscreen window is OUT of the
// tileable set (window-utils gate), so the strip re-flows around it and the
// pure-shrink guard keeps orderIdent intact. Toggling back re-merges the
// window by its identity rank: same slot, learned width.
// ---------------------------------------------------------------------------

test('Super+F fullscreen toggle: leaves the strip, returns to its slot (v0.773)', t => {
    const h = makeHarness({ counts: [3, 0] });
    t.after(() => h.restore());
    // Pass 1 settles the strip (writes settledOrder); pass 2 persists the
    // identity order (the first snapshot runs with monSt still null, so
    // orderIdent lands one retile later — same as production startup).
    h.hooks.retileWorkspace(0, true);
    h.hooks.retileWorkspace(0, true);
    const st = monitorsState(h, 0);
    const win1 = h.windows.find(w => w.key === '1');
    assert.ok(st.orderIdent && st.orderIdent.length === 3, 'startup settled a 3-window strip');
    const identBefore = clone(st.orderIdent);
    const widthBefore = win1.rect.width;
    let guard = 0;

    // Focus win1 (the harness default focus is win2) and toggle it fullscreen.
    h.focusWindow = win1;
    let snapsBeforeFs = h.snapCalls.length;
    assert.strictEqual(h.hooks.toggleFullscreenFocused(), true);
    assert.strictEqual(win1.fullscreen, true);

    // Run the debounced 'fullscreen-toggle' retile: the planner must skip the
    // fullscreen window entirely (no snap for its key) while the survivors
    // keep their identity order.
    guard = 0;
    while (h.runNextTimer() && guard++ < 100) {}
    assert.deepStrictEqual(
        h.snapCalls.slice(snapsBeforeFs).filter(c => c.key === '1'), [],
        'the fullscreen window is not re-planned');
    assert.deepStrictEqual(clone(st.orderIdent), identBefore,
        'fullscreen departure keeps the identity order intact (pure-shrink guard)');

    // Toggle back: the window re-merges by identity rank into its old slot.
    snapsBeforeFs = h.snapCalls.length;
    assert.strictEqual(h.hooks.toggleFullscreenFocused(), true);
    assert.strictEqual(win1.fullscreen, false);
    guard = 0;
    while (h.runNextTimer() && guard++ < 100) {}
    assert.ok(h.snapCalls.slice(snapsBeforeFs).filter(c => c.key === '1').length > 0,
        'the returning window is re-planned into the strip');
    assert.strictEqual(win1.rect.width, widthBefore,
        'the returning window lands back at its pre-fullscreen width');
    assert.deepStrictEqual(clone(st.orderIdent), identBefore,
        'identity order unchanged across the whole cycle');
});

test('Super+F fallback: legacy Muffin builds without make/unmake_fullscreen still toggle (v0.773)', t => {
    const h = makeHarness({ counts: [3, 0] });
    t.after(() => h.restore());
    h.hooks.retileWorkspace(0, true);
    h.hooks.retileWorkspace(0, true);
    const win1 = h.windows.find(w => w.key === '1');
    assert.ok(win1, 'harness has a mon0 window');

    // Simulate an older Muffin build: no make_fullscreen / unmake_fullscreen /
    // is_fullscreen at all — only the legacy toggle_fullscreen(). Shadow the
    // 6.6 methods with undefined so the engine's typeof checks fall through
    // to the legacy branch.
    win1.make_fullscreen = undefined;
    win1.unmake_fullscreen = undefined;
    win1.is_fullscreen = undefined;
    win1.toggle_fullscreen = function () { this.fullscreen = !this.fullscreen; };

    h.focusWindow = win1;
    assert.strictEqual(h.hooks.toggleFullscreenFocused(), true);
    assert.strictEqual(win1.fullscreen, true, 'legacy toggle_fullscreen() entered fullscreen');
    assert.strictEqual(h.hooks.toggleFullscreenFocused(), true);
    assert.strictEqual(win1.fullscreen, false, 'legacy toggle_fullscreen() exited fullscreen');

    // And a window with NO fullscreen API at all must return false silently
    // (the pre-v0.773 live bug shape — now unreachable on 6.6, kept as a pin).
    const win2 = h.windows.find(w => w.key === '2');
    win2.make_fullscreen = undefined;
    win2.unmake_fullscreen = undefined;
    win2.is_fullscreen = undefined;
    win2.toggle_fullscreen = undefined;
    h.focusWindow = win2;
    assert.strictEqual(h.hooks.toggleFullscreenFocused(), false,
        'no fullscreen API → silent false, no throw');
});

// ---------------------------------------------------------------------------
// v0.766: resize travel guard — a plain click on a resize border starts AND
// ends a RESIZING grab with zero travel. Before the guard that click stamped
// frame+innerGap as a USER width and the push retile realized it one
// seam-half wider: the +9px-per-click ratchet (engine.log 12-22 11:18,
// Nemo 955 -> 1009 over seven clicks on mon1's left edge).
// ---------------------------------------------------------------------------

function grabHarnessWithStrip(t) {
    const h = makeHarness();
    t.after(() => h.restore());
    const st = monitorsState(h, 0);
    h.hooks.retileWorkspace(0, true);
    const w = h.windows.find(x => x.mon === 0 && x.key === '1');
    assert.ok(w, 'harness has a mon0 window');
    assert.ok(h.grabs && typeof h.grabs.onResizeBegin === 'function', 'grab handlers captured');
    return { h, st, w };
}

test('engine zero-travel resize-end stamps no USER width (v0.766)', t => {
    const { h, st, w } = grabHarnessWithStrip(t);
    st.widths['1'] = 500; // sentinel: a stamp would replace it with frame+innerGap
    h.grabs.onResizeBegin(w);
    h.grabs.onResizeEnd(w); // pure click: identical frame at begin and end
    assert.strictEqual(st.widths['1'], 500, 'zero-travel border click must not re-stamp');
});

test('engine sub-4px resize travel is treated as a stray click (v0.766)', t => {
    const { h, st, w } = grabHarnessWithStrip(t);
    st.widths['1'] = 500;
    h.grabs.onResizeBegin(w);
    w.rect = Object.assign({}, w.rect, { width: w.rect.width + 2 });
    h.grabs.onResizeEnd(w);
    assert.strictEqual(st.widths['1'], 500, '2px of travel is within the stray-click tolerance');
});

test('engine genuine resize-end stamps frame+innerGap and leaves autoWidths (v0.766)', t => {
    const { h, st, w } = grabHarnessWithStrip(t);
    h.grabs.onResizeBegin(w);
    w.rect = Object.assign({}, w.rect, { width: w.rect.width + 30 });
    const expect = w.rect.width + h.settings.innerGap;
    h.grabs.onResizeEnd(w);
    assert.strictEqual(st.widths['1'], expect, 'a real resize stamps frame+innerGap as a USER width');
    assert.ok(!(st.autoWidths || []).includes('1'), 'the resized width takes ownership, leaving autoWidths');
});

test('engine resize-end logs begin/end frames for forensics (v0.766)', t => {
    const { h, w } = grabHarnessWithStrip(t);
    h.grabs.onResizeBegin(w);
    h.grabs.onResizeEnd(w);
    const lines = (h.logInstances[0] || { lines: [] }).lines;
    assert.ok(lines.some(l => /^resize-end ws=0 mon=0 key=1\b/.test(l)),
        `resize-end logged: ${JSON.stringify(lines.filter(l => l.startsWith('resize-end')))}`);
});

test('engine resize-push retile joins the canonical band contract (v0.770)', t => {
    // Incident shape (engine.log 12-22 16:30 mon1): a 4-window strip with
    // hard USER pins on the two OUTER windows. Pre-v0.770 the resize-end
    // push retile opted OUT of the band contract (!pushKey) and ran the
    // legacy solver: it froze the pins, collapsed the autos to min-lane
    // frames (111px) and overflowed the band until frame-settle gave up
    // (DIVERGED, overlapping neighbours). v0.770: the push retile JOINS
    // the band — the fresh resize width is a hard override kept verbatim,
    // the remaining auto gets the canonical pan-independent share.
    const h = makeHarness({
        monitors: [{ x: 0, y: 0, width: 1900, height: 1000 }],
        counts: [4], outerGap: 13, minimizeOffscreenWindows: false,
    });
    t.after(() => h.restore());

    const st = monitorsState(h, 0);
    st.widths = { 1: 950, 4: 800 }; // USER pins on the outer windows
    st.autoWidths = [];
    const [w1, w2, w3, w4] = h.windows;

    // Warm-up retile: canonical band landing [950, 896, 896, 800] — the
    // min-base page is [w1,w2]: 1900 - 950 - 54 (two ghost sides) = 896.
    h.hooks.retileWorkspace(0, true);
    const warmW3 = w3.rect.width;
    assert.ok(warmW3 > 120, 'the warm-up strip shares the band, no lane collapse');

    // A real resize on window 2, then the push retile it triggers.
    h.grabs.onResizeBegin(w2);
    w2.rect = Object.assign({}, w2.rect, { width: 600 });
    h.grabs.onResizeEnd(w2);

    // The resize stamps frame+innerGap as a USER-owned width...
    assert.strictEqual(st.widths['2'], 600 + h.settings.innerGap);
    // ...and the push retile REALIZED it on the band. The realized frame is
    // the cell width minus the inner-gap padding of the cell edges that do
    // NOT touch the band edge, so w2 lands in [600, 618] and w3 — re-shared
    // to the new canonical budget [950, 618, 1046, 800] (page [w3,w4]:
    // 1900 - 800 - 54 = 1046) — in [1028, 1046]. The legacy solver froze
    // the realized width or collapsed the lane instead; either way w3 would
    // sit far outside this range.
    assert.ok(w2.rect.width >= 600 && w2.rect.width <= 600 + h.settings.innerGap,
        `the resize override is kept verbatim (got ${w2.rect.width})`);
    assert.ok(w3.rect.width >= 1028 && w3.rect.width <= 1046,
        `w3 re-shared to the canonical budget (got ${w3.rect.width}, warm-up ${warmW3})`);
    // No lane collapse anywhere — the legacy solver's signature.
    for (const w of h.windows) {
        assert.ok(w.rect.width > 120, `no min-lane collapse (key=${w.key}: ${w.rect.width})`);
    }
    // The pins survive verbatim (cell widths 950/800; frames pad down to
    // 932/782 when their inner cell edges take gap padding).
    assert.ok(w1.rect.width >= 932 && w1.rect.width <= 950, `pin 1 kept (got ${w1.rect.width})`);
    assert.ok(w4.rect.width >= 782 && w4.rect.width <= 800, `pin 4 kept (got ${w4.rect.width})`);
    // Strip order holds and neighbours do not overlap.
    assert.ok(w1.rect.x <= w2.rect.x && w2.rect.x <= w3.rect.x && w3.rect.x <= w4.rect.x,
        'strip order preserved');
    assert.ok(w2.rect.x >= w1.rect.x + w1.rect.width, 'w1/w2 do not overlap');
    assert.ok(w3.rect.x >= w2.rect.x + w2.rect.width, 'w2/w3 do not overlap');
    assert.ok(w4.rect.x >= w3.rect.x + w3.rect.width, 'w3/w4 do not overlap');
});
