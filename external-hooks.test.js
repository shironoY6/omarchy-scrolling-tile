// external-hooks.test.js — deterministic tests for the v0.764 (Phase 2) IPC
// surface of external-hooks.js: the content-gated tile-order.json mirror and
// the activate-window action dispatch.
//
// The module reads `imports.gi.Gio` / `imports.gi.GLib` / `imports.mainloop`
// at require time, so the harness stubs global.imports with an IN-MEMORY
// filesystem before requiring it — no real disk, no real timers, no flake.
// File writes are counted per path so "did not rewrite" is asserted against
// the write counter (byte-equality alone would miss a same-ms ts rewrite).

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { after: afterAll } = require('node:test');

const HOOKS_PATH = path.join(__dirname, 'external-hooks.js');
const CFG = '/virtual-config';
const UUID = 'test-uuid';

// The module references `global.logError` dynamically at CALL time, so the
// stubs must stay installed for the harness's lifetime. Snapshot the pristine
// globals ONCE (module load) so nested harnesses cannot capture each other's
// stubs as "original".
const ORIG = { imports: global.imports, log: global.log, logError: global.logError };
afterAll(() => {
    if (ORIG.imports === undefined) delete global.imports; else global.imports = ORIG.imports;
    global.log = ORIG.log;
    global.logError = ORIG.logError;
});

function makeHooksHarness(ctx = {}) {
    const files = new Map();      // path -> string contents
    const dirs = new Set();       // directory paths
    const writeCount = new Map(); // path -> replace_contents call count
    const errors = [];
    const sources = new Map();    // id -> { ms, cb }
    let nextId = 1;
    let failWrites = false;       // harness toggle: make replace_contents throw

    const Gio = {
        FileCreateFlags: { REPLACE_DESTINATION: 1 },
        File: {
            new_for_path(p) {
                return {
                    query_exists() { return files.has(p) || dirs.has(p); },
                    make_directory_with_parents() {
                        const parts = p.split('/');
                        let cur = '';
                        for (const part of parts) {
                            cur = cur ? `${cur}/${part}` : part;
                            dirs.add(cur);
                        }
                    },
                    load_contents() {
                        if (!files.has(p)) return [false, null];
                        return [true, files.get(p)];
                    },
                    replace_contents(data) {
                        if (failWrites) throw new Error('simulated IO failure');
                        writeCount.set(p, (writeCount.get(p) || 0) + 1);
                        files.set(p, String(data));
                    },
                    delete() { files.delete(p); dirs.delete(p); },
                };
            },
        },
    };
    const GLib = { get_user_config_dir: () => CFG };
    const mainloop = {
        timeout_add(ms, cb) { const id = nextId++; sources.set(id, { ms, cb }); return id; },
        source_remove(id) { sources.delete(id); },
    };

    const oldImports = global.imports;
    global.imports = { gi: { Gio, GLib }, mainloop };
    // log/logError are referenced DYNAMICALLY at call time, so they stay
    // installed past the require — a top-level after() restores them.
    global.log = () => {};
    global.logError = (m) => errors.push(String(m));
    delete require.cache[HOOKS_PATH];
    let ExternalHooks;
    try {
        ExternalHooks = require(HOOKS_PATH).ExternalHooks;
    } finally {
        global.imports = oldImports;
    }

    const hooks = new ExternalHooks(UUID, ctx);
    const baseDir = `${CFG}/${UUID}/hooks`;
    const tileOrderPath = `${baseDir}/tile-order.json`;
    const commandPath = `${baseDir}/command.json`;
    return {
        hooks,
        errors,
        baseDir,
        tileOrderPath,
        commandPath,
        // Run every registered Mainloop source once (the 100ms poll).
        poll() { for (const s of sources.values()) s.cb(); },
        readTileOrder() { return files.has(tileOrderPath) ? files.get(tileOrderPath) : undefined; },
        tileOrderWrites() { return writeCount.get(tileOrderPath) || 0; },
        writeCommand(payload) { files.set(commandPath, JSON.stringify(payload)); },
        commandFileExists() { return files.has(commandPath); },
        set failWrites(v) { failWrites = !!v; },
    };
}

function snapshotFixture() {
    return {
        workspace: 1,
        monitors: [
            {
                monitor: 0,
                windows: [
                    { key: '1', xid: null, title: 'A', wmClass: 'fa', parked: false },
                    { key: '2', xid: null, title: 'B', wmClass: 'fb', parked: true },
                ],
            },
            {
                monitor: 1,
                windows: [
                    { key: '3', xid: null, title: 'C', wmClass: 'fc', parked: false },
                ],
            },
        ],
    };
}

function makeCtx(snap) {
    const calls = [];
    return {
        calls,
        getStatusSnapshot: () => ({ active: { tilingEnabled: true }, outerGapPx: 0 }),
        getTileOrderSnapshot: () => snap,
        activateWindow: (ws, mon, key) => calls.push({ ws, mon, key }),
    };
}

// ---------------------------------------------------------------- writer gate

test('tile-order mirror: no write until a retile marks it dirty', t => {
    const snap = snapshotFixture();
    const ctx = makeCtx(snap);
    const h = makeHooksHarness(ctx);
    t.after(() => { try { h.hooks.destroy(); } catch (e) {} });

    // Poll WITHOUT a retile: the constructor's 'init' refresh must not touch
    // the mirror (only status is dirty at init).
    h.poll();
    assert.strictEqual(h.readTileOrder(), undefined,
        'init must not write tile-order.json');

    h.hooks.requestStatusRefresh('retile');
    h.poll();
    const text = h.readTileOrder();
    assert.ok(text, 'a retile-dirty poll wrote the mirror');
    const parsed = JSON.parse(text);
    assert.strictEqual(typeof parsed.ts, 'number', 'ts rides along');
    assert.strictEqual(parsed.workspace, 1);
    assert.deepStrictEqual(parsed.monitors, snap.monitors,
        'monitors payload equals the snapshot, in strip order');
});

test('tile-order mirror: identical content never rewrites (write counter)', t => {
    const snap = snapshotFixture();
    const ctx = makeCtx(snap);
    const h = makeHooksHarness(ctx);
    t.after(() => { try { h.hooks.destroy(); } catch (e) {} });

    h.hooks.requestStatusRefresh('retile');
    h.poll();
    assert.ok(h.readTileOrder(), 'the first retile wrote the mirror');
    const first = h.readTileOrder();
    assert.strictEqual(h.tileOrderWrites(), 1);

    // Two more retiles with UNCHANGED content: the content gate must suppress
    // the rewrite entirely (no applet wake-ups). ts advancing between writes
    // is irrelevant — the gate compares the monitors payload only. The write
    // counter is the robust discriminator (byte-equality alone could miss a
    // same-millisecond ts rewrite).
    h.hooks.requestStatusRefresh('retile');
    h.poll();
    h.hooks.requestStatusRefresh('retile');
    h.poll();
    assert.strictEqual(h.tileOrderWrites(), 1,
        'unchanged content must not rewrite the file');
    assert.strictEqual(h.readTileOrder(), first, 'bytes unchanged');
});

test('tile-order mirror: changed content rewrites', t => {
    const snap = snapshotFixture();
    const ctx = makeCtx(snap);
    const h = makeHooksHarness(ctx);
    t.after(() => { try { h.hooks.destroy(); } catch (e) {} });

    h.hooks.requestStatusRefresh('retile');
    h.poll();
    const first = h.readTileOrder();

    // Reorder the strip (a real content change) and flip a parked flag.
    snap.monitors[0].windows.reverse();
    snap.monitors[0].windows[0].parked = true;
    h.hooks.requestStatusRefresh('retile');
    h.poll();
    const second = h.readTileOrder();
    assert.notStrictEqual(second, first, 'changed content rewrote the file');
    assert.strictEqual(h.tileOrderWrites(), 2);
    const parsed = JSON.parse(second);
    assert.deepStrictEqual(parsed.monitors[0].windows.map(w => w.key), ['2', '1']);
    assert.strictEqual(parsed.monitors[0].windows[0].parked, true);
});

test('tile-order mirror: an IO failure does not advance the gate', t => {
    const snap = snapshotFixture();
    const ctx = makeCtx(snap);
    const h = makeHooksHarness(ctx);
    t.after(() => { try { h.hooks.destroy(); } catch (e) {} });

    h.failWrites = true;
    h.hooks.requestStatusRefresh('retile');
    h.poll();
    assert.strictEqual(h.readTileOrder(), undefined, 'failed write leaves no file');
    assert.ok(h.errors.some(e => e.includes('tile-order')),
        'the failure was logged, not swallowed silently');

    // Recovery: the next retile retries and succeeds (the gate only advances
    // on success).
    h.failWrites = false;
    h.hooks.requestStatusRefresh('retile');
    h.poll();
    assert.ok(h.readTileOrder(), 'the retry after the failure wrote the mirror');
});

test('tile-order mirror: a throwing or missing snapshot callback is tolerated', t => {
    // Throwing callback: no file, no crash; the dirty flag is consumed.
    const ctxThrow = {
        getStatusSnapshot: () => null,
        getTileOrderSnapshot: () => { throw new Error('engine busy'); },
    };
    const h1 = makeHooksHarness(ctxThrow);
    t.after(() => { try { h1.hooks.destroy(); } catch (e) {} });
    h1.hooks.requestStatusRefresh('retile');
    h1.poll();
    assert.strictEqual(h1.readTileOrder(), undefined);

    // Missing callback entirely: also a clean no-op.
    const ctxBare = { getStatusSnapshot: () => null };
    const h2 = makeHooksHarness(ctxBare);
    t.after(() => { try { h2.hooks.destroy(); } catch (e) {} });
    h2.hooks.requestStatusRefresh('retile');
    h2.poll();
    assert.strictEqual(h2.readTileOrder(), undefined);
});

test('tile-order mirror: destroy() flushes a dirty mirror', t => {
    const snap = snapshotFixture();
    const ctx = makeCtx(snap);
    const h = makeHooksHarness(ctx);
    h.hooks.requestStatusRefresh('retile');
    // NO poll — destroy must flush.
    h.hooks.destroy();
    assert.ok(h.readTileOrder(), 'destroy flushed the dirty mirror');
});

// ------------------------------------------------------ activate-window action

test('activate-window: dispatches with 1-based workspace -> 0-based index', t => {
    const ctx = makeCtx(snapshotFixture());
    const h = makeHooksHarness(ctx);
    t.after(() => { try { h.hooks.destroy(); } catch (e) {} });

    h.hooks.execute({ action: 'activate-window', key: '42', workspace: 1 });
    assert.deepStrictEqual(ctx.calls, [{ ws: 0, mon: null, key: '42' }],
        'workspace:1 maps to ws index 0; absent monitor stays null');

    ctx.calls.length = 0;
    h.hooks.execute({ action: 'activate-strip-window', key: '7', monitor: 2 });
    assert.deepStrictEqual(ctx.calls, [{ ws: 0, mon: 2, key: '7' }],
        'the alias action works; explicit monitor passes through');
});

test('activate-window: missing or empty key is a no-op', t => {
    const ctx = makeCtx(snapshotFixture());
    const h = makeHooksHarness(ctx);
    t.after(() => { try { h.hooks.destroy(); } catch (e) {} });

    h.hooks.execute({ action: 'activate-window' });
    h.hooks.execute({ action: 'activate-window', key: '' });
    h.hooks.execute({ action: 'activate-window', key: null });
    assert.deepStrictEqual(ctx.calls, [], 'no key -> no dispatch');
});

test('activate-window: stale ts is dropped, fresh ts fires', t => {
    const ctx = makeCtx(snapshotFixture());
    const h = makeHooksHarness(ctx);
    t.after(() => { try { h.hooks.destroy(); } catch (e) {} });

    h.hooks.execute({ action: 'activate-window', key: '42', ts: Date.now() - 60000 });
    assert.deepStrictEqual(ctx.calls, [], 'a stale command must not fire');

    h.hooks.execute({ action: 'activate-window', key: '42', ts: Date.now() });
    assert.deepStrictEqual(ctx.calls, [{ ws: 0, mon: null, key: '42' }],
        'a fresh command fires');
});

test('command file: activate-window is consumed once and deleted', t => {
    const ctx = makeCtx(snapshotFixture());
    const h = makeHooksHarness(ctx);
    t.after(() => { try { h.hooks.destroy(); } catch (e) {} });

    // The applet writes the command file; the 100ms poll consumes it.
    h.writeCommand({ action: 'activate-window', key: '9', workspace: 2 });
    h.poll();
    assert.deepStrictEqual(ctx.calls, [{ ws: 1, mon: null, key: '9' }],
        'the file command dispatched with the 1-based workspace mapped');
    assert.strictEqual(h.commandFileExists(), false,
        'the command file was consumed and deleted');
    // A second poll must not re-fire the deleted command.
    h.poll();
    assert.strictEqual(ctx.calls.length, 1, 'consume-once held');
});

// ------------------------------------------------------ toggle-fullscreen action

test('toggle-fullscreen: dispatches to ctx.toggleFullscreenFocused (in-process and file IPC)', t => {
    const ctx = makeCtx(snapshotFixture());
    let fsCalls = 0;
    ctx.toggleFullscreenFocused = () => { fsCalls++; };
    const h = makeHooksHarness(ctx);
    t.after(() => { try { h.hooks.destroy(); } catch (e) {} });

    h.hooks.execute({ action: 'toggle-fullscreen' });
    assert.strictEqual(fsCalls, 1, 'the in-process action reaches the engine ctx');

    // The file-IPC route (tile-hookctl.sh / external tools) dispatches the same.
    h.writeCommand({ action: 'toggle-fullscreen' });
    h.poll();
    assert.strictEqual(fsCalls, 2, 'command.json dispatches the same action');
    assert.strictEqual(h.commandFileExists(), false, 'consume-once held');
});
