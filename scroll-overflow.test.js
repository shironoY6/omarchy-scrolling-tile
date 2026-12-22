/* scroll-overflow.test.js — unit tests for scrolling-layout.js.
 * Run: node --test scroll-overflow.test.js
 *
 * Covers:
 *  - park mode (v0.689 classic behavior) regression: index panning,
 *    proportional override scaling, park-on-edge containment.
 *  - overflow mode (v0.692): anchor-first layout (focused window computed
 *    exactly, other positions derived from sizes), oversized windows keep
 *    their width, minimal-motion focus panning, previously focused window
 *    stays visible, per-side park/overflow flags, clamp-aware realization:
 *    `crossingKeys` (in-view windows reaching past the work area => caller
 *    lowers them to the very bottom) and anchor peek slack (`peekPx`).
 *  - focus hold (v0.694): activating an already-realized (overflow-cut)
 *    window holds the previous offset — zero motion, only the raise.
 *  - realized-rect gate (v0.695): the hold only applies when the focused
 *    window's realized rect is (nearly) fully on the monitor; a peek-sliver
 *    window parked off-view is panned into view on activation.
 *  - neighbour-mask gate (v0.696): the hold declines when raising the focus
 *    would COMPLETELY cover an in-view neighbour (full mask => pan); a partial
 *    overlap is the tolerated "behind" state and still holds.
 *  - snap mode (v0.698): the user's activation rule — focus snaps flush to
 *    the work-area edge on the side it came from, learned width overrides
 *    win over realized widths (realized is the fallback), the strip is
 *    re-placed around it in order, cut windows are crossing/parked for
 *    lowering; no peek slack, no slice yield, no push.
 *  - cropped-activation sliver (v0.708): `snapPeekPx` moves the activation
 *    snap inland so the cropped-side neighbour keeps a clickable ghost sliver;
 *    flush snap is the fallback (no neighbour / no room / sliver 0).
 */
'use strict';

// Stub the GJS environment before loading the module chain.
global.imports = { gi: { Meta: {} }, ui: { main: {} }, mainloop: {} };

const test = require('node:test');
const assert = require('node:assert');
const { computeScrollLayout, computeRevealEdgeShrink, minOnscreenBandPx, compareWindowsByPosition, clampPinRect, clampRectExact, computeRepositionLayout, rectFullyInWorkArea, keyAtPoint, monitorAtPoint, rectTouchesOtherMonitor, computeGhostSliver, slotKeepsGhost } = require('./hyprmon/scrolling-layout');

const WA = { x: 0, y: 0, width: 1920, height: 1040 };

function layout(opts) {
    return computeScrollLayout(Object.assign({ workArea: WA, columns: 2, minWidth: 40, innerGap: 0 }, opts));
}

function rectOf(res, key) {
    const r = res.rectByKey[String(key)];
    assert.ok(r, `no rect for ${key}`);
    return r;
}

// ---------------------------------------------------------------------------
// Park mode (regression: classic v0.689 behavior must be untouched)
// ---------------------------------------------------------------------------

test('park: equal split, focus index pans, off-view parked on edge', () => {
    const res = layout({
        winKeys: ['w0', 'w1', 'w2'],
        focusIndex: 1,
    });
    assert.strictEqual(res.offset, 1);
    // visible = 2 => each fills half the work area
    assert.strictEqual(rectOf(res, 'w1').x, 0);
    assert.strictEqual(rectOf(res, 'w1').width, 960);
    assert.strictEqual(rectOf(res, 'w2').x, 960);
    // w0 is off-view: parked exactly on the leftmost visible window (w1)
    assert.deepStrictEqual(res.offscreenKeys, ['w0']);
    assert.deepStrictEqual(rectOf(res, 'w0'), rectOf(res, 'w1'));
});

test('park: oversized overrides are scaled down proportionally', () => {
    const res = layout({
        winKeys: ['w0', 'w1'],
        focusIndex: 0,
        columns: 2,
        widthOverrides: { w0: 1500, w1: 1500 },
    });
    // 1500+1500 > 1920 => scaled to fill exactly
    assert.strictEqual(rectOf(res, 'w0').width, 960);
    assert.strictEqual(rectOf(res, 'w1').width, 960);
    assert.deepStrictEqual(res.offscreenKeys, []);
});

test('park: override + unfixed share the remainder', () => {
    const res = layout({
        winKeys: ['w0', 'w1', 'w2'],
        focusIndex: 0,
        columns: 2,
        widthOverrides: { w0: 1200 },
    });
    assert.strictEqual(rectOf(res, 'w0').width, 1200);
    assert.strictEqual(rectOf(res, 'w1').width, 720);
});

// ---------------------------------------------------------------------------
// Overflow mode (v0.691)
// ---------------------------------------------------------------------------

test('overflow: oversized window keeps its width and protrudes', () => {
    const res = layout({
        mode: 'overflow',
        winKeys: ['w0', 'w1', 'w2'],
        focusIndex: 0,
        columns: 2,
        widthOverrides: { w0: 2500 },
    });
    // w0 keeps 2500 (NOT scaled to 1920) and protrudes past the right edge
    const r0 = rectOf(res, 'w0');
    assert.strictEqual(r0.width, 2500);
    assert.strictEqual(r0.x, 0);
    // w1/w2 are off-view (right); parked by default, still reported offscreen.
    // (Parked rects copy the edge window's rect wholesale, so the unfixed
    // slot width only becomes observable once a parked window pans in.)
    assert.deepStrictEqual(res.offscreenKeys.slice().sort(), ['w1', 'w2']);
    // Only the focused window is in view => nothing crosses => nothing to lower.
    assert.deepStrictEqual(res.crossingKeys, []);
    // parked == copied on the edge visible window (w0)
    assert.deepStrictEqual(rectOf(res, 'w1'), rectOf(res, 'w0'));
});

test('overflow: minimal pan keeps previously focused window visible', () => {
    // widths 1920/1000/1000, view at offset 0 shows w0; focus w1.
    const res = layout({
        mode: 'overflow',
        winKeys: ['w0', 'w1', 'w2'],
        focusIndex: 1,
        prevOffset: 0,
        columns: 3,
        widthOverrides: { w0: 1920, w1: 1000, w2: 1000 },
    });
    // feasible offsets to fully show w1: [cum2-1920, cum1] = [1000, 1920];
    // minimal motion from 0 => 1000 (w1's right edge snapped to screen edge)
    assert.strictEqual(res.offset, 1000);
    const r1 = rectOf(res, 'w1');
    assert.strictEqual(r1.x, 920);
    assert.strictEqual(r1.x + r1.width, 1920); // right edge at screen edge
    // w0 stays partially visible on the left (NOT yanked off-screen)
    const r0 = rectOf(res, 'w0');
    assert.ok(r0.x < 0 && r0.x + r0.width > 0, 'w0 partially visible');
    assert.ok(!res.offscreenKeys.includes('w0'), 'w0 is in view');
    // w2 fully off-view right => parked by default
    assert.ok(res.offscreenKeys.includes('w2'));
});

test('overflow: focus right-end window snaps its right edge, keeps neighbor', () => {
    const res = layout({
        mode: 'overflow',
        winKeys: ['w0', 'w1', 'w2'],
        focusIndex: 2,
        prevOffset: 0,
        columns: 3,
        widthOverrides: { w0: 1920, w1: 1000, w2: 1000 },
    });
    // feasible: offset in [cum3-1920, cum2] = [2000, 2920], clamped to
    // maxOffset 2000 => 2000
    assert.strictEqual(res.offset, 2000);
    const r2 = rectOf(res, 'w2');
    assert.strictEqual(r2.x + r2.width, 1920); // right edge snapped
    // w1 remains partially visible at the left
    const r1 = rectOf(res, 'w1');
    assert.ok(r1.x < 0 && r1.x + r1.width > 0);
    assert.ok(!res.offscreenKeys.includes('w1'));
});

test('overflow: oversized focused window is left-aligned', () => {
    const res = layout({
        mode: 'overflow',
        winKeys: ['w0', 'w1', 'w2'],
        focusIndex: 1,
        prevOffset: 0,
        columns: 3,
        widthOverrides: { w0: 800, w1: 2500, w2: 800 },
    });
    // cum = [0, 800, 3300, 4100]; w1 wider than viewport => left-align at
    // cum[1] = 800 (<= maxOffset 2180)
    assert.strictEqual(res.offset, 800);
    const r1 = rectOf(res, 'w1');
    assert.strictEqual(r1.x, 0);
    assert.strictEqual(r1.width, 2500); // protrudes right, keeps width
    // w0 fully off-view left, w2 fully off-view right
    assert.deepStrictEqual(res.offscreenKeys.slice().sort(), ['w0', 'w2']);
});

test('overflow: parkLeft/parkRight false place off-view windows at true position', () => {
    const res = layout({
        mode: 'overflow',
        parkLeft: false,
        parkRight: false,
        winKeys: ['w0', 'w1', 'w2'],
        focusIndex: 1,
        prevOffset: 0,
        columns: 3,
        widthOverrides: { w0: 1920, w1: 1000, w2: 1000 },
    });
    assert.strictEqual(res.offset, 1000);
    // w2 at its TRUE strip position (x = cum2 - offset = 1920), not parked
    const r2 = rectOf(res, 'w2');
    assert.strictEqual(r2.x, 1920);
    assert.strictEqual(r2.width, 1000);
    // still reported offscreen so the caller lowers them
    assert.ok(res.offscreenKeys.includes('w2'));
    // w0 partially visible stays in view
    assert.ok(!res.offscreenKeys.includes('w0'));
});

test('overflow: park on inner side while overflowing on the outer side', () => {
    // left neighbor monitor exists (parkLeft), right side is screen edge
    // (parkRight false)
    const res = layout({
        mode: 'overflow',
        parkLeft: true,
        parkRight: false,
        winKeys: ['w0', 'w1', 'w2'],
        focusIndex: 2,
        prevOffset: 0,
        columns: 3,
        widthOverrides: { w0: 1920, w1: 1000, w2: 1000 },
    });
    assert.strictEqual(res.offset, 2000);
    // w0 fully off-view LEFT => parked on the edge visible window (w1)
    const r0 = rectOf(res, 'w0');
    const r1 = rectOf(res, 'w1');
    assert.deepStrictEqual(r0, r1);
    // v0.693: w1 is cut on the parking (left) side => the WM clamps it
    // flush-left keeping its width (realized 0..1000). The focused w2 must
    // not mask it: it is pushed to x=1000 and yields width to the remaining
    // space (1920 - 1000 = 920 >= minW).
    assert.strictEqual(rectOf(res, 'w2').x, 1000);
    assert.strictEqual(rectOf(res, 'w2').x + rectOf(res, 'w2').width, 1920);
});

test('overflow: no focus keeps previous pan, clamped to strip end', () => {
    const res = layout({
        mode: 'overflow',
        winKeys: ['w0', 'w1', 'w2'],
        focusIndex: null,
        prevOffset: 5,
        columns: 2,
        widthOverrides: { w0: 2500 },
    });
    // no-focus set at off0 = clamp(5, 0, n-visible=1) = 1 => {w1,w2} have
    // no overrides; the v0.757 ghost budget reserves laneW(18)+gapHalf(0)=18
    // for the predicted LEFT ghost side => slotW = floor((1920-18)/2) = 951;
    // widths [2500, 951, 951], maxOffset 2482
    assert.strictEqual(res.offset, 5);
    const r0 = rectOf(res, 'w0');
    assert.strictEqual(r0.x, -5); // protrudes slightly left
    // clamped when previous pan exceeds the strip end
    const res2 = layout({
        mode: 'overflow',
        winKeys: ['w0', 'w1', 'w2'],
        focusIndex: null,
        prevOffset: 9999,
        columns: 2,
        widthOverrides: { w0: 2500 },
    });
    assert.strictEqual(res2.offset, 2482); // maxOffset = cum[3] - 1920
});

test('overflow: single window fills work area, oversized keeps width', () => {
    const res1 = layout({ mode: 'overflow', winKeys: ['w0'], focusIndex: 0 });
    assert.strictEqual(res1.offset, 0);
    assert.strictEqual(rectOf(res1, 'w0').width, 1920);
    const res2 = layout({ mode: 'overflow', winKeys: ['w0'], focusIndex: 0, widthOverrides: { w0: 2400 } });
    assert.strictEqual(rectOf(res2, 'w0').width, 2400);
    assert.deepStrictEqual(res2.offscreenKeys, []);
});

test('overflow: default mode stays park (module default)', () => {
    // same input as the oversized test but WITHOUT mode:'overflow' =>
    // classic proportional scaling kicks in
    const res = layout({
        winKeys: ['w0', 'w1'],
        focusIndex: 0,
        columns: 2,
        widthOverrides: { w0: 2500 },
    });
    assert.ok(rectOf(res, 'w0').width < 2500, 'park mode scales oversized overrides');
});

// ---------------------------------------------------------------------------
// Overflow mode: clamp-aware realization (v0.692)
//   Muffin clamps programmatic geometry to the X screen, so protrusion via
//   API is impossible. In-view windows that reach past the work area are
//   reported in `crossingKeys` (caller lowers them to the very bottom);
//   off-view overflow-side windows keep their TRUE strip position (the WM
//   clamps it). The anchor keeps `peekPx` of slack at an overflow-side edge
//   when a neighbour sits off-view there, so the clamped neighbour shows a
//   clickable sliver inside the slack.
// ---------------------------------------------------------------------------

test('overflow: in-view window reaching past the work area is a crossing key', () => {
    const res = layout({
        mode: 'overflow',
        winKeys: ['w0', 'w1', 'w2', 'w3'],
        focusIndex: 2,
        prevOffset: 0,
        columns: 4,
        widthOverrides: { w0: 500, w1: 500, w2: 500, w3: 500 },
    });
    // total 2000 > 1920 => w3 reaches past the right edge while in view
    assert.strictEqual(res.offset, 0);
    assert.deepStrictEqual(res.crossingKeys, ['w3']);
    // w0/w1/w2 fully inside the work area => normal stacking
    assert.ok(!res.crossingKeys.includes('w0'));
    assert.ok(!res.crossingKeys.includes('w1'));
    assert.ok(!res.crossingKeys.includes('w2'));
    assert.deepStrictEqual(res.offscreenKeys, []);
});

test('overflow: the focused window is never a crossing key', () => {
    // Oversized focused window protrudes right, but must stay visible on top.
    const res = layout({
        mode: 'overflow',
        winKeys: ['w0', 'w1'],
        focusIndex: 0,
        columns: 2,
        widthOverrides: { w0: 2500, w1: 400 },
    });
    // w0 = 2500 wide, left-aligned, protrudes past the right edge.
    assert.ok(rectOf(res, 'w0').x + rectOf(res, 'w0').width > 1920);
    assert.ok(!res.crossingKeys.includes('w0'), 'focused window is never lowered');
});

test('overflow: snapped focus keeps peek slack when neighbour is off-view on overflow side', () => {
    const res = layout({
        mode: 'overflow',
        parkLeft: true,
        parkRight: false,
        peekPx: 150,
        screen: { left: 0, right: 1920 }, // no gap => full 150px slack
        winKeys: ['w0', 'w1', 'w2'],
        focusIndex: 1,
        prevOffset: 0,
        columns: 3,
        widthOverrides: { w0: 1920, w1: 1000, w2: 1000 },
    });
    // Initial anchor would snap w1's right edge to the screen edge
    // (offset 1000 = loBound); w2 sits off-view right => pull back 150.
    assert.strictEqual(res.offset, 1150);
    // Focus keeps 150px of slack between its cut edge and the screen edge.
    const r1 = rectOf(res, 'w1');
    assert.strictEqual(r1.x, 770);
    assert.strictEqual(r1.x + r1.width, 1770); // 1920 - 150
    // w2 now overlaps the viewport: it crosses the edge => lowered by the
    // caller; the WM clamps it so the leftover in the slack is clickable.
    assert.ok(!res.offscreenKeys.includes('w2'), 'w2 is in view (slack pulled it in)');
    assert.ok(res.crossingKeys.includes('w2'));
});

test('overflow: screen-edge gap reduces the peek slack', () => {
    const res = layout({
        mode: 'overflow',
        parkLeft: true,
        parkRight: false,
        peekPx: 150,
        // Work area ends 18px before the screen edge => only 132px pull-back.
        screen: { left: 0, right: 1938 },
        winKeys: ['w0', 'w1', 'w2'],
        focusIndex: 1,
        prevOffset: 0,
        columns: 3,
        widthOverrides: { w0: 1920, w1: 1000, w2: 1000 },
    });
    assert.strictEqual(res.offset, 1132);
    const r1 = rectOf(res, 'w1');
    assert.strictEqual(r1.x, 788);
    assert.strictEqual(r1.x + r1.width, 1788); // screen edge 1938 - 150 slack
});

test('overflow: parking side never slacks (sliver would sit on neighbor monitor)', () => {
    const res = layout({
        mode: 'overflow',
        parkLeft: true,  // inner edge: neighbor monitor
        parkRight: false,
        peekPx: 150,
        screen: { left: 0, right: 1920 },
        winKeys: ['w0', 'w1', 'w2'],
        focusIndex: 2,
        prevOffset: 0,
        columns: 3,
        widthOverrides: { w0: 1920, w1: 1000, w2: 1000 },
    });
    // w0 is off-view LEFT on a parking side => no slack pull-down, parked.
    assert.strictEqual(res.offset, 2000);
    assert.deepStrictEqual(rectOf(res, 'w0'), rectOf(res, 'w1'));
    assert.ok(res.offscreenKeys.includes('w0'));
    // w1 partially visible at the left => crossing (lowered, never masks).
    assert.ok(res.crossingKeys.includes('w1'));
});

test('overflow: slack clamped when the focus fills the viewport (no room to pan)', () => {
    const res = layout({
        mode: 'overflow',
        parkLeft: true,
        parkRight: false,
        peekPx: 150,
        screen: { left: 0, right: 1920 },
        winKeys: ['w0', 'w1', 'w2'],
        focusIndex: 0,
        prevOffset: 0,
        columns: 3,
        widthOverrides: { w0: 1920, w1: 1000, w2: 1000 },
    });
    // loBound == hiBound == 0: no feasible motion => offset stays 0 and the
    // focus remains fully visible; w1 stays off-view (parked/true position).
    assert.strictEqual(res.offset, 0);
    assert.strictEqual(rectOf(res, 'w0').width, 1920);
    assert.ok(res.offscreenKeys.includes('w1'));
});

test('overflow: mid-range anchor does not slack; in-view neighbour just crosses', () => {
    const res = layout({
        mode: 'overflow',
        parkLeft: true,
        parkRight: false,
        peekPx: 150,
        screen: { left: 0, right: 1920 },
        winKeys: ['w0', 'w1', 'w2'],
        focusIndex: 1,
        prevOffset: 1400, // mid feasible range => no edge snap => no slack
        columns: 3,
        widthOverrides: { w0: 1920, w1: 1000, w2: 1000 },
    });
    assert.strictEqual(res.offset, 1400);
    // w2 is in view and crosses the right edge; w0 crosses the left edge.
    // Both are lowered by the caller (never mask other windows).
    assert.deepStrictEqual(res.crossingKeys, ['w0', 'w2']);
    assert.deepStrictEqual(res.offscreenKeys, []);
});

test('overflow: off-view overflow-side window keeps true position, no raise', () => {
    const res = layout({
        mode: 'overflow',
        parkLeft: false,
        parkRight: false,
        peekPx: 0, // no slack requested
        winKeys: ['w0', 'w1', 'w2'],
        focusIndex: 1,
        prevOffset: 0,
        columns: 3,
        widthOverrides: { w0: 1920, w1: 1000, w2: 1000 },
    });
    // w2 fully off-view right => TRUE strip position (x = cum2 - offset).
    const r2 = rectOf(res, 'w2');
    assert.strictEqual(r2.x, 1920);
    assert.strictEqual(r2.width, 1000);
    assert.ok(res.offscreenKeys.includes('w2'));
    // peekKeys no longer exist: nothing is ever raised over the focus.
    assert.strictEqual(res.peekKeys, undefined);
});

// ---------------------------------------------------------------------------
// Overflow mode: overlap-free focus (v0.693)
//   Muffin clamps a parking-side-cut neighbour back onto the work-area edge
//   keeping its width, so its realized rect slides into the focused window.
//   The focus is pushed clear of that realized rect (yielding width at the
//   monitor edge); an infeasible push is reverted.
// ---------------------------------------------------------------------------

test('overflow: focus is pushed beside the clamped parking-side neighbour (live Brave case)', () => {
    // Mirrors the live mon1 strip: widths [slot, 910, 1142], focus the
    // right-end window. w1 is cut on the parking (left) side; the WM clamps
    // it flush-left (realized 0..910), so the focused w2 must land at x=910
    // (right beside it) and yield width at the monitor edge.
    const res = layout({
        mode: 'overflow',
        parkLeft: true,
        parkRight: true,
        winKeys: ['w0', 'w1', 'w2'],
        focusIndex: 2,
        prevOffset: 2000,
        columns: 2,
        widthOverrides: { w1: 910, w2: 1142 },
    });
    // cum = [0, 960, 1870, 3012]; anchor snaps to maxOffset 1092.
    assert.strictEqual(res.offset, 1092);
    // w1 virtual -132..778 => crossing (lowered), realized flush-left 0..910.
    assert.ok(res.crossingKeys.includes('w1'));
    // w0 fully off-view left => parked on w1 (invisible under it).
    assert.deepStrictEqual(rectOf(res, 'w0'), rectOf(res, 'w1'));
    // w2 pushed clear of w1's realized rect and yielding at the edge.
    const r2 = rectOf(res, 'w2');
    assert.strictEqual(r2.x, 910);
    assert.strictEqual(r2.x + r2.width, 1920);
    assert.ok(r2.width < 1142, 'focus yielded width to fit beside the neighbour');
});

test('overflow: infeasible push is reverted (focus keeps its virtual rect)', () => {
    // w0 is 1920 wide and cut on the parking side => realized 0..1920 fills
    // the whole viewport. No clear spot exists for the focus at >= minW, so
    // the push is reverted and w1 keeps its virtual rect (the overlap is
    // accepted; w0 is lowered by the crossing rule).
    const res = layout({
        mode: 'overflow',
        parkLeft: true,
        parkRight: false,
        winKeys: ['w0', 'w1', 'w2'],
        focusIndex: 1,
        prevOffset: 1400,
        columns: 3,
        widthOverrides: { w0: 1920, w1: 1000, w2: 1000 },
    });
    assert.strictEqual(res.offset, 1400);
    const r1 = rectOf(res, 'w1');
    assert.strictEqual(r1.x, 520);  // virtual position, not pushed
    assert.strictEqual(r1.width, 1000);
    assert.ok(res.crossingKeys.includes('w0'));
});

// ---------------------------------------------------------------------------
// Overflow mode: focus hold / zero-motion activate (v0.694)
//   Activating a window whose virtual slot is already realized on-screen —
//   cut on the overflow side only, so the WM clamps it flush at the monitor
//   edge while lowered behind its neighbour — holds the previous offset:
//   no re-pan, no width yield, no push. The transition is just the raise.
// ---------------------------------------------------------------------------

test('overflow: focus hold — activating an overflow-cut window costs zero motion', () => {
    // The live case: strip [910, 1142] at offset 0 => the wide window's slot
    // is cut on the overflow (right) side; the WM clamps it flush-right
    // (fully on-screen, lowered behind its neighbour). Activating it must
    // hold offset 0 — the anchor would otherwise re-pan to 168 and pass 4
    // would push + yield width: motion relative to the neighbour.
    const res = layout({
        mode: 'overflow',
        parkLeft: true,
        parkRight: false,
        monitor: { x: 0, right: 1920 },
        peekPx: 150,
        screen: { left: 0, right: 1920 },
        winKeys: ['w0', 'w1'],
        focusIndex: 1,
        prevOffset: 0,
        columns: 2,
        widthOverrides: { w0: 910, w1: 1142 },
        // w1 is realized clamped flush-right on the monitor (the "behind"
        // state): realized rect fully on-screen => hold applies.
        focusRealized: { x: 778, width: 1142 },
    });
    assert.strictEqual(res.offset, 0); // held, NOT re-panned to loBound 168
    // w1 keeps its virtual rect (cut right, WM clamps flush) and FULL width:
    // no yield, no push.
    const r1 = rectOf(res, 'w1');
    assert.strictEqual(r1.x, 910);
    assert.strictEqual(r1.width, 1142);
    // Focus is never lowered; w0 is untouched => nothing to lower.
    assert.deepStrictEqual(res.crossingKeys, []);
    assert.deepStrictEqual(res.offscreenKeys, []);
    const r0 = rectOf(res, 'w0');
    assert.strictEqual(r0.x, 0);
    assert.strictEqual(r0.width, 910);
});

test('overflow: focus hold skips peek slack (zero motion beats the sliver)', () => {
    // Same hold, but the focus HAS an off-view overflow-side neighbour: the
    // slack pass would pull the offset forward to show its sliver. Held
    // focus wins — the offset stays at the previous pan.
    const res = layout({
        mode: 'overflow',
        parkLeft: true,
        parkRight: false,
        monitor: { x: 0, right: 1920 },
        peekPx: 150,
        screen: { left: 0, right: 1920 },
        winKeys: ['w0', 'w1', 'w2'],
        focusIndex: 1,
        prevOffset: 0,
        columns: 2,
        widthOverrides: { w0: 910, w1: 1142, w2: 400 },
        focusRealized: { x: 778, width: 1142 },
    });
    // Anchor would be 132 (loBound) and slack would pull to 150; hold keeps 0.
    assert.strictEqual(res.offset, 0);
    const r1 = rectOf(res, 'w1');
    assert.strictEqual(r1.x, 910);
    assert.strictEqual(r1.width, 1142);
    // w2 stays off-view right at its TRUE position (overflow side => lowered).
    assert.ok(res.offscreenKeys.includes('w2'));
    assert.strictEqual(rectOf(res, 'w2').x, 2052);
});

test('overflow: focus hold declines when the clamped focus would fully mask an in-view neighbour', () => {
    // Live case (v0.696): strip [956, 886, 1156] at offset 0 (nemo, terminal,
    // brave). The wide window's virtual slot is cut on the overflow side and
    // Muffin clamps it flush-right, fully on-screen but lowered behind the
    // other two. A bare raise would COMPLETELY cover the middle neighbour —
    // the terminal ends up behind the focus, which the user rejected. The
    // hold must decline: the anchor pans so the middle neighbour realizes
    // flush-left (visible on top of the parked left neighbour) and the focus
    // is pushed clear of it, fully visible at the right edge.
    const res = layout({
        mode: 'overflow',
        parkLeft: true,
        parkRight: false,
        monitor: { x: 0, right: 1920 },
        screen: { left: 0, right: 1920 },
        winKeys: ['w0', 'w1', 'w2'],
        focusIndex: 2,
        prevOffset: 0,
        columns: 2,
        widthOverrides: { w0: 956, w1: 886, w2: 1156 },
        // w2 realized clamped flush-right: passes the v0.695 on-monitor gate,
        // so only the neighbour-masking check can decline the hold here.
        focusRealized: { x: 764, width: 1156 },
    });
    assert.strictEqual(res.offset, 1078); // loBound pan, NOT the held 0
    const r2 = rectOf(res, 'w2');
    assert.strictEqual(r2.x, 886); // pushed clear of the flush-left neighbour
    assert.strictEqual(r2.width, 1034); // yielded width, still fully visible
    assert.strictEqual(r2.x + r2.width, 1920);
    const r1 = rectOf(res, 'w1');
    assert.strictEqual(r1.x, -122); // virtual slot cut left => WM realizes flush-left
    assert.ok(res.crossingKeys.includes('w1'));
    assert.ok(res.offscreenKeys.includes('w0')); // nemo parked under the copier
});

test('overflow: minor overlap still holds (neighbour not fully masked)', () => {
    // Counterpart of the test above, rightmost focus: the clamped focus
    // (778..1920) covers only the RIGHT part of the in-view middle neighbour
    // (400..1300 => 400..778 stays visible beside it). That partial mask is
    // the tolerated "behind" state — zero-motion hold applies.
    const res = layout({
        mode: 'overflow',
        parkLeft: true,
        parkRight: false,
        monitor: { x: 0, right: 1920 },
        screen: { left: 0, right: 1920 },
        winKeys: ['w0', 'w1', 'w2'],
        focusIndex: 2,
        prevOffset: 0,
        columns: 2,
        widthOverrides: { w0: 400, w1: 900, w2: 1142 },
        focusRealized: { x: 778, width: 1142 },
    });
    assert.strictEqual(res.offset, 0); // held: w1 is NOT fully masked by 778..1920
    const r1 = rectOf(res, 'w1');
    assert.strictEqual(r1.x, 400);
    assert.strictEqual(r1.width, 900);
    const r2 = rectOf(res, 'w2');
    assert.strictEqual(r2.x, 1300); // virtual slot kept, full width (no yield/push)
    assert.strictEqual(r2.width, 1142);
});

test('overflow: parking-side cut is never held (focus pans into view)', () => {
    // w0's slot at prevOffset is cut on the PARKING (left) side: holding it
    // would keep the realized rect clamped over the viewport (masking). The
    // hold declines and the anchor pans w0 fully into view instead.
    const res = layout({
        mode: 'overflow',
        parkLeft: true,
        parkRight: false,
        monitor: { x: 0, right: 1920 },
        winKeys: ['w0', 'w1'],
        focusIndex: 0,
        prevOffset: 100,
        columns: 2,
        widthOverrides: { w0: 910, w1: 1142 },
    });
    assert.strictEqual(res.offset, 0); // anchor pan, NOT the held 100
    assert.strictEqual(rectOf(res, 'w0').x, 0); // fully visible
});

test('overflow: fully off-view focus is not held (panned into view)', () => {
    // w2 does not intersect the viewport at prevOffset (nothing visible to
    // activate) => no hold; the anchor pans it into view.
    const res = layout({
        mode: 'overflow',
        parkLeft: true,
        parkRight: false,
        monitor: { x: 0, right: 1920 },
        winKeys: ['w0', 'w1', 'w2'],
        focusIndex: 2,
        prevOffset: 0,
        columns: 2,
        widthOverrides: { w0: 910, w1: 1142, w2: 910 },
    });
    assert.strictEqual(res.offset, 1042); // maxOffset: w2 snapped right
    // w1's virtual slot is cut on the parking (left) side => realized
    // flush-left 0..1142. The anchor put w2 at 1010..1920, so the v0.693
    // push moves it clear (yielding width at the monitor edge): overlap-free.
    const r2 = rectOf(res, 'w2');
    assert.strictEqual(r2.x, 1142);
    assert.strictEqual(r2.x + r2.width, 1920); // fully visible
    assert.ok(r2.width < 910, 'focus yielded width beside the clamped neighbour');
});

// ---------------------------------------------------------------------------
// v0.760: UNTRUSTED PREV OFFSET — the reset-layout sliver fix.
//   The engine DELETES the pan memory on reset-layout (and the first startup
//   plan starts from an empty #scrollOffsets), so the planner receives a
//   prevOffset of 0 that is a MEANINGLESS placeholder — NOT "the focus was
//   realized there". The focus-hold pass (above) would still fire off that
//   ghost offset and pin the strip, stranding the focused window as a
//   right-edge sliver. `untrustedPrevOffset` stands the hold down on those
//   re-derived strips; the anchor pan + peek slack produce the sane layout.
//   Live repro: 2026-12-19 21:15:30 reset on mon0 — strip [1,6,7,5], focus 7
//   realized at 55..677 from the OLD pan; the hold pinned offset 0 and the
//   focus's virtual slot (1752..2680) clamped to a ~141px sliver.
// ---------------------------------------------------------------------------

// Exact inputs of the live reset plan (Node replay `/tmp/opencode/replay-dbg.js`).
const RESET_LIVE = {
    winKeys: ['1', '6', '7', '5'],
    workArea: { x: 18, y: 58, width: 1884, height: 1004 },
    columns: 2,
    focusIndex: 2,
    prevOffset: 0, // cleared by reset — a ghost, not a real pan
    innerGap: 18,
    widthOverrides: {},
    softWidthKeys: null,
    minWidth: 120,
    mode: 'overflow',
    snapSide: null,
    pushKey: null,
    holdAnchor: false,
    realizedByKey: Object.create(null), // reset rebuilds: nothing realized trusted
    parkLeft: false,
    parkRight: false,
    screen: { left: 0, right: 1920 },
    monitor: { x: 0, y: 0, width: 1920, height: 1080, right: 1920, bottom: 1080 },
    // the focus's live frame sits at the OLD pan (fully on-screen): the v0.695
    // gate "approves" it even though it corresponds to offset 0 NOWHERE.
    focusRealized: { x: 55, width: 622 },
    peekPx: 150,
    minSlicePx: 150,
    snapPeekPx: 72,
    minimizeOffscreen: true,
    ghostSliverPx: 18,
    monitors: [{ x: 0, y: 0, width: 1920, height: 1080 }],
};

test('overflow: stale prevOffset control — WITHOUT the flag the hold pins the sliver', () => {
    // Regression capture of the bug: with no `untrustedPrevOffset` the hold
    // fires off the cleared prevOff=0 and the focus (virtual slot 1752..2680)
    // is clamped to a right-edge sliver. Asserting the buggy baseline proves
    // the flag is exactly what changes the outcome.
    const res = layout(RESET_LIVE);
    assert.strictEqual(res.offset, 0); // held at the ghost offset
    const r7 = rectOf(res, '7');
    assert.strictEqual(r7.x, 1761); // clamped sliver at the right edge
    assert.ok(r7.x + r7.width > 1902, 'focus slot protrudes past the work area (sliver)');
});

test('overflow: untrustedPrevOffset stands the hold down — anchor pan is sane', () => {
    // Same inputs + the flag: the hold declines, the anchor pan (778) plus the
    // peek slack stand => offset 910, the focus FULLY visible, off-view windows
    // parked. This is the reset layout v0.760 produces.
    const res = layout(Object.assign({}, RESET_LIVE, { untrustedPrevOffset: true }));
    assert.strictEqual(res.offset, 910);
    const r7 = rectOf(res, '7');
    assert.strictEqual(r7.x, 851);
    assert.strictEqual(r7.x + r7.width, 1761); // fully inside 18..1902
    assert.ok(r7.x >= 18 && r7.x + r7.width <= 1902, 'focus fully visible, no sliver');
    assert.ok(res.offscreenKeys.includes('1') && res.offscreenKeys.includes('5'),
        'off-view windows parked');
});

// ---------------------------------------------------------------------------
// v0.695: realized-rect gate on the focus hold
// ---------------------------------------------------------------------------

test('overflow: focus hold declines when focus is realized off-view (peek sliver)', () => {
    // The v0.694 hold fired on ANY overflow-cut slot intersecting the
    // viewport — including a window parked off-view with just a peek sliver
    // (realized rect protruding far past the monitor edge). Activating it
    // then froze it off-screen ("no windows move"). The gate declines: the
    // anchor pans the focus fully into view (yielding width beside the
    // clamped parking-side neighbour, v0.693 rules). The slice here is
    // 220px = 19% of the width — below the v0.697 25% slice gate, so the
    // gate still pans instead of holding the cut-at-edge view.
    const res = layout({
        mode: 'overflow',
        parkLeft: true,
        parkRight: false,
        monitor: { x: 0, right: 1920 },
        peekPx: 150,
        screen: { left: 0, right: 1920 },
        winKeys: ['w0', 'w1'],
        focusIndex: 1,
        prevOffset: 0,
        columns: 2,
        widthOverrides: { w0: 1700, w1: 1142 },
        // live peek state: realized rect mostly off the monitor's right edge
        focusRealized: { x: 1752, width: 1142 },
    });
    assert.strictEqual(res.offset, 922); // anchor loBound, NOT the held 0
    const r1 = rectOf(res, 'w1');
    assert.strictEqual(r1.x + r1.width, 1920); // fully visible, no protrusion
});

test('overflow: focus hold declines without a realized rect (pan is the safe minimum)', () => {
    // Same hold case as above but the caller could not read the focused
    // window's frame rect (gone / unknown): declining is safe — the anchor
    // pans the focus into view instead of freezing an unknown state.
    const res = layout({
        mode: 'overflow',
        parkLeft: true,
        parkRight: false,
        monitor: { x: 0, right: 1920 },
        peekPx: 150,
        screen: { left: 0, right: 1920 },
        winKeys: ['w0', 'w1'],
        focusIndex: 1,
        prevOffset: 0,
        columns: 2,
        widthOverrides: { w0: 1700, w1: 1142 },
    });
    assert.strictEqual(res.offset, 922);
    const r1 = rectOf(res, 'w1');
    assert.strictEqual(r1.x + r1.width, 1920); // fully visible
});
// ---------------------------------------------------------------------------
// v0.697: guaranteed overflow slice + slice-gated focus hold
// ---------------------------------------------------------------------------

test('overflow: guaranteed slice shrinks preceding columns when slack is thinner', () => {
    // 800+800 leaves 320px slack on a 1920 area; with minSlicePx 400 the two
    // preceding columns yield proportionally (80 each) so the cut window keeps
    // its full 400px slice instead of a 320px sliver.
    const res = layout({
        mode: 'overflow',
        parkLeft: true,
        parkRight: false,
        monitor: { x: 0, right: 1920 },
        screen: { left: 0, right: 1920 },
        winKeys: ['w0', 'w1', 'w2'],
        widthOverrides: { w0: 800, w1: 800, w2: 400 },
        minSlicePx: 400,
    });
    assert.strictEqual(rectOf(res, 'w0').width, 760);
    assert.strictEqual(rectOf(res, 'w1').x, 760);
    assert.strictEqual(rectOf(res, 'w1').width, 760);
    const r2 = rectOf(res, 'w2');
    assert.strictEqual(r2.x, 1520);
    assert.strictEqual(r2.width, 400);
    assert.strictEqual(r2.x + r2.width, 1920); // guaranteed slice reached
});

test('overflow: guaranteed slice is a no-op when slack already covers it', () => {
    // 600+600 leaves 720px slack >= minSlicePx 150: user-dragged widths stay.
    const res = layout({
        mode: 'overflow',
        parkLeft: true,
        parkRight: false,
        monitor: { x: 0, right: 1920 },
        screen: { left: 0, right: 1920 },
        winKeys: ['w0', 'w1', 'w2'],
        widthOverrides: { w0: 600, w1: 600, w2: 900 },
        minSlicePx: 150,
    });
    assert.strictEqual(rectOf(res, 'w0').width, 600);
    assert.strictEqual(rectOf(res, 'w1').width, 600);
    assert.strictEqual(rectOf(res, 'w2').width, 900);
});

test('overflow: slice gate holds a substantially-visible overflow focus in place (v0.697)', () => {
    // Live mon1 strip: Personal 606 + Terminal 910 + Brave 1142 on a 1884 area.
    // Brave's slot shows 368px = 32% of its width and its realized rect
    // protrudes past the monitor edge (v0.695 would pan). The slice gate holds:
    // offset stays 0, all three columns stay side by side, only the raise.
    const res = layout({
        mode: 'overflow',
        workArea: { x: 1938, y: 58, width: 1884, height: 1004 },
        parkLeft: true,
        parkRight: false,
        monitor: { x: 1920, right: 3840 },
        screen: { left: 0, right: 3840 },
        peekPx: 150,
        minSlicePx: 150,
        winKeys: ['p', 't', 'b'],
        focusIndex: 2,
        prevOffset: 0,
        columns: 2,
        widthOverrides: { p: 606, t: 910, b: 1142 },
        focusRealized: { x: 3432, width: 1156 },
    });
    assert.strictEqual(res.offset, 0); // held, NOT panned to 774
    const rp = rectOf(res, 'p');
    const rt = rectOf(res, 't');
    const rb = rectOf(res, 'b');
    assert.strictEqual(rp.x, 1938);
    assert.strictEqual(rt.x, 1938 + 606);
    assert.strictEqual(rb.x, 1938 + 606 + 910); // starts at Terminal's right edge
    assert.strictEqual(rb.width, 1142);         // keeps width, protrudes cut
});

test('overflow: fully off-view slot still pans even with a protruding realized rect', () => {
    // Four columns: the focus slot starts past the viewport at the previous
    // offset (slice 0) — the slice gate cannot earn a hold, activation pans.
    const res = layout({
        mode: 'overflow',
        parkLeft: true,
        parkRight: false,
        monitor: { x: 0, right: 1920 },
        screen: { left: 0, right: 1920 },
        peekPx: 150,
        winKeys: ['w0', 'w1', 'w2', 'w3'],
        focusIndex: 3,
        prevOffset: 0,
        columns: 2,
        widthOverrides: { w0: 1900, w1: 1900, w2: 1900, w3: 800 },
        focusRealized: { x: 1900, width: 800 },
    });
    assert.notStrictEqual(res.offset, 0);
    const r3 = rectOf(res, 'w3');
    assert.ok(r3.x >= 0 && r3.x + r3.width <= 1920, 'focus panned fully into view');
});

// ---------------------------------------------------------------------------
// v0.698: snap mode — the user's activation rule.
//   Focus fully realized on the monitor => the CALLER holds (zero motion) and
//   never reaches this mode. Otherwise the focus snaps flush to the work-area
//   edge on the side it came from, keeping its REALIZED width, and the rest
//   of the strip is placed adjacently around it in strip order.
// ---------------------------------------------------------------------------

test('snap: left anchor lands flush-left, strip follows in order, widths realized', () => {
    // Live mon1 case: nemo dragged onto mon0 (1411..2008), terminal and brave
    // on mon1. Clicking nemo snaps it flush-left; terminal lands beside it,
    // brave after it (cut on the overflow side => crossing => lowered).
    const res = layout({
        mode: 'snap',
        snapSide: 'left',
        parkLeft: true,
        parkRight: false,
        workArea: { x: 1938, y: 58, width: 1884, height: 1004 },
        winKeys: ['n', 't', 'b'],
        focusIndex: 0,
        realizedByKey: {
            n: { x: 1411, width: 597 },
            t: { x: 2023, width: 886 },
            b: { x: 2908, width: 944 },
        },
    });
    assert.strictEqual(res.offset, 0);
    // nemo flush at the work-area left edge, keeping its realized width.
    assert.strictEqual(rectOf(res, 'n').x, 1938);
    assert.strictEqual(rectOf(res, 'n').width, 597);
    // terminal beside it, brave beside terminal — widths kept.
    assert.strictEqual(rectOf(res, 't').x, 1938 + 597);
    assert.strictEqual(rectOf(res, 't').width, 886);
    assert.strictEqual(rectOf(res, 'b').x, 1938 + 597 + 886);
    assert.strictEqual(rectOf(res, 'b').width, 944);
    // brave reaches past the work area while in view => crossing (caller
    // lowers it behind the other monitor's windows); nothing is parked.
    assert.deepStrictEqual(res.crossingKeys, ['b']);
    assert.deepStrictEqual(res.offscreenKeys, []);
    // the anchor is never lowered
    assert.ok(!res.crossingKeys.includes('n'));
});

test('snap: right anchor lands flush-right, neighbours line up left in order', () => {
    // Clicking the right-cut brave: it snaps flush-right; terminal beside it;
    // nemo (no longer fitting) is cut on the parking (left) side => crossing;
    // a fourth window fully off-view left parks under the edge window.
    const res = layout({
        mode: 'snap',
        snapSide: 'right',
        parkLeft: true,
        parkRight: false,
        workArea: { x: 1938, y: 58, width: 1884, height: 1004 },
        winKeys: ['a', 'n', 't', 'b'],
        focusIndex: 3,
        realizedByKey: {
            a: { x: 995, width: 400 },
            n: { x: 1395, width: 597 },
            t: { x: 1992, width: 886 },
            b: { x: 2878, width: 944 },
        },
    });
    // total 2827 => offset 943; brave flush-right keeping its width.
    assert.strictEqual(res.offset, 943);
    const rb = rectOf(res, 'b');
    assert.strictEqual(rb.x + rb.width, 1938 + 1884);
    assert.strictEqual(rb.width, 944);
    // terminal fully visible, directly beside the anchor.
    assert.strictEqual(rectOf(res, 't').x, 1992);
    assert.strictEqual(rectOf(res, 't').x + rectOf(res, 't').width, rb.x);
    // nemo cut on the left => in view but crossing (lowered, never masks).
    assert.strictEqual(rectOf(res, 'n').x, 1395);
    assert.ok(res.crossingKeys.includes('n'));
    assert.ok(!res.crossingKeys.includes('b'), 'the anchor is never lowered');
    // a fully off-view left parks on the leftmost visible window.
    assert.deepStrictEqual(res.offscreenKeys, ['a']);
    assert.deepStrictEqual(rectOf(res, 'a'), rectOf(res, 'n'));
});

test('snap: learned overrides win over realized widths (v0.698 precedence)', () => {
    // The width the user last chose (drag-learned override) is the promise;
    // the realized frame is only the fallback for windows WITHOUT an
    // override. Override-first also stabilizes realization-loss windows
    // (gnome-terminal's resize increment): the engine keeps requesting the
    // learned width instead of chasing the grid-constrained realized one.
    const res = layout({
        mode: 'snap',
        snapSide: 'left',
        winKeys: ['a', 'b'],
        focusIndex: 1,
        widthOverrides: { a: 700, b: 700 },
        realizedByKey: { a: { x: 0, width: 500 }, b: { x: 500, width: 1200 } },
    });
    assert.strictEqual(rectOf(res, 'b').x, 0);       // anchor flush-left
    assert.strictEqual(rectOf(res, 'b').width, 700); // override, not realized 1200
    // a no longer fits left of the anchor => parked (parkLeft default)
    assert.deepStrictEqual(res.offscreenKeys, ['a']);
    assert.deepStrictEqual(rectOf(res, 'a'), rectOf(res, 'b'));

    // Fallback: without an override the realized width is used (un-padded;
    // inner-gap padding is re-applied by applyInnerGapsToRect below).
    const res2 = layout({
        mode: 'snap',
        snapSide: 'left',
        winKeys: ['a', 'b'],
        focusIndex: 1,
        realizedByKey: { a: { x: 0, width: 500 }, b: { x: 500, width: 1200 } },
    });
    assert.strictEqual(rectOf(res2, 'b').width, 1200); // realized fallback
});

test('snap: right anchor right-aligns a narrow strip (negative offset)', () => {
    // Strip narrower than the viewport: the right snap uses a negative offset
    // so the whole strip hugs the right edge — the anchor still touches it.
    const res = layout({
        mode: 'snap',
        snapSide: 'right',
        winKeys: ['a', 'b'],
        focusIndex: 1,
        realizedByKey: { a: { x: 0, width: 300 }, b: { x: 300, width: 400 } },
    });
    assert.strictEqual(res.offset, -1220); // total 700 - 1920
    const rb = rectOf(res, 'b');
    assert.strictEqual(rb.x + rb.width, 1920);
    assert.strictEqual(rb.width, 400);
    assert.strictEqual(rectOf(res, 'a').x + rectOf(res, 'a').width, rb.x);
    assert.deepStrictEqual(res.offscreenKeys, []);
    assert.deepStrictEqual(res.crossingKeys, []);
});

test('snap: no peek slack and no slice yield (the snapped edge is the promise)', () => {
    // Overflow mode would pull the anchor back for a peek sliver and shrink
    // preceding columns to guarantee the cut window a slice; snap mode does
    // neither — widths and the flush edge are exact.
    const res = layout({
        mode: 'snap',
        snapSide: 'left',
        parkLeft: true,
        parkRight: false,
        peekPx: 150,
        minSlicePx: 400,
        screen: { left: 0, right: 1920 },
        winKeys: ['a', 'b', 'c'],
        focusIndex: 0,
        widthOverrides: { a: 800, b: 800, c: 900 },
    });
    assert.strictEqual(res.offset, 0);
    assert.strictEqual(rectOf(res, 'a').x, 0);    // flush, no slack pull-back
    assert.strictEqual(rectOf(res, 'a').width, 800); // no slice yield
    assert.strictEqual(rectOf(res, 'b').width, 800);
    assert.strictEqual(rectOf(res, 'c').width, 900);
    // c is cut on the overflow side in view => crossing (lowered).
    assert.deepStrictEqual(res.crossingKeys, ['c']);
    // snapPeekPx absent => the v0.708 sliver also stands down: the edge stays
    // flush even though the overflow peek slack (peekPx) is requested.
});

// ---------------------------------------------------------------------------
// v0.708: cropped-activation sliver (`snapPeekPx`) — activating a cropped
// window must not hide the neighbour on the cropped side; it keeps a thin
// clickable ghost sliver instead. Flush snap is the fallback.
// ---------------------------------------------------------------------------

test('snap sliver: a cropped-left activation keeps a ghost sliver of the left neighbour', () => {
    // User's case: order [brave, terminal, nemo]; with nemo active terminal is
    // cropped on the left. Activating terminal must NOT snap it flush-left (that
    // would hide brave): the anchor moves inland by snapPeekPx, so brave becomes
    // a crossing window => the caller minimizes + ghosts it as a thin clickable
    // sliver, while terminal stays fully visible.
    const res = layout({
        mode: 'snap',
        snapSide: 'left',
        snapPeekPx: 36,
        parkLeft: true,
        parkRight: false,
        winKeys: ['brave', 'terminal', 'nemo'],
        focusIndex: 1,
        widthOverrides: { brave: 900, terminal: 1500, nemo: 600 },
    });
    // flush-left would be offset 900 (cum[1]); inland by 36 => 864.
    assert.strictEqual(res.offset, 864);
    const rt = rectOf(res, 'terminal');
    assert.strictEqual(rt.x, 36);                    // 36px inland from the edge
    assert.strictEqual(rt.width, 1500);
    assert.ok(rt.x + rt.width <= 1920, 'the focus stays fully visible');
    // brave straddles the left work-area edge by exactly the sliver => crossing.
    assert.ok(res.crossingKeys.includes('brave'));
    assert.strictEqual(rectOf(res, 'brave').x + rectOf(res, 'brave').width, 36);
    // nemo is still cut on the overflow (right) side => crossing, not parked.
    assert.ok(res.crossingKeys.includes('nemo'));
    assert.deepStrictEqual(res.offscreenKeys, []);
    // the anchor is never lowered
    assert.ok(!res.crossingKeys.includes('terminal'));
});

test('snap sliver: a cropped-right activation keeps a ghost sliver of the right neighbour', () => {
    const res = layout({
        mode: 'snap',
        snapSide: 'right',
        snapPeekPx: 36,
        parkLeft: true,
        parkRight: false,
        winKeys: ['a', 't', 'b'],
        focusIndex: 1,
        widthOverrides: { a: 600, t: 1000, b: 500 },
    });
    // flush-right = cum[2] - wa.width = 1600 - 1920 = -320; inland by 36 => -284.
    assert.strictEqual(res.offset, -284);
    const rt = rectOf(res, 't');
    assert.strictEqual(rt.x + rt.width, 1920 - 36);   // right edge 36px inland
    assert.strictEqual(rt.width, 1000);
    // b straddles the right work-area edge by exactly the sliver => crossing ghost.
    assert.ok(res.crossingKeys.includes('b'));
    assert.strictEqual(rectOf(res, 'b').x, 1920 - 36);
    // a fully visible on the left, untouched; nothing parked.
    assert.strictEqual(rectOf(res, 'a').x, 284);
    assert.ok(!res.crossingKeys.includes('a'));
    assert.deepStrictEqual(res.offscreenKeys, []);
});

test('snap sliver: no neighbour on the cropped side falls back to the flush snap', () => {
    // b is the LAST window and cropped-right: there is no right neighbour to
    // keep clickable, so the anchor stays flush-right (v0.698) — an inland
    // shift would only open a wallpaper band at the screen edge.
    const res = layout({
        mode: 'snap',
        snapSide: 'right',
        snapPeekPx: 36,
        winKeys: ['a', 'b'],
        focusIndex: 1,
        widthOverrides: { a: 300, b: 400 },
    });
    assert.strictEqual(res.offset, -1220);  // flush-right, unchanged by the sliver
    const rb = rectOf(res, 'b');
    assert.strictEqual(rb.x + rb.width, 1920);
});

test('snap sliver: a focus too wide to move inland falls back to flush', () => {
    // Focus 1900 of a 1920 area: room = 20 < 36. Moving inland would cut the
    // focus itself, so the anchor stays flush-left and the focus keeps its
    // full width on screen.
    const res = layout({
        mode: 'snap',
        snapSide: 'left',
        snapPeekPx: 36,
        winKeys: ['a', 'b'],
        focusIndex: 0,
        widthOverrides: { a: 1900, b: 800 },
    });
    assert.strictEqual(res.offset, 0);
    assert.strictEqual(rectOf(res, 'a').x, 0);
    assert.strictEqual(rectOf(res, 'a').width, 1900);
});

// ---------------------------------------------------------------------------
// snapToRect no-op gate (v0.701) — window-utils helper
// ---------------------------------------------------------------------------

const { isAtRect } = require('./hyprmon/window-utils');

test('perf: a realized rect within tolerance is a no-op (grid windows stop re-moving each retile)', () => {
    const target = { x: 969, y: 58, width: 933, height: 1004 };
    // within SNAP_TOL => nothing is issued
    assert.ok(isAtRect({ x: 969, y: 58, width: 931, height: 1003 }, target));
    // gnome-terminal's grid realizes 926 wide => still a real difference, so it moves
    assert.ok(!isAtRect({ x: 969, y: 58, width: 926, height: 1003 }, target));
    // 3px off on one axis => moves
    assert.ok(!isAtRect({ x: 969, y: 61, width: 933, height: 1004 }, target));
    // missing data never counts as "already there"
    assert.ok(!isAtRect(null, target));
    assert.ok(!isAtRect(target, null));
});

test('perf: the A/B switch reproduces the pre-v0.701 decision on a grid-constrained window', () => {
    const { setPerfAB, resetPerfStats, getPerfStats, isAtRectExact } = require('./hyprmon/window-utils');
    const target = { x: 969, y: 58, width: 933, height: 1004 };

    // Within tolerance but not exactly equal: this is the case the two tests disagree on,
    // and the one the measurement showed does NOT occur for gnome-terminal — its grid
    // realizes 926 wide against a 933 target, which is 7px, so it moves in both arms.
    const nearRealized = { x: 969, y: 58, width: 931, height: 1003 };
    assert.ok(isAtRect(nearRealized, target));
    assert.ok(!isAtRectExact(nearRealized, target));

    // A true grid-constrained mismatch: both tests agree it must move.
    const gridRealized = { x: 969, y: 58, width: 926, height: 1003 };
    assert.ok(!isAtRect(gridRealized, target));
    assert.ok(!isAtRectExact(gridRealized, target));

    resetPerfStats();
    setPerfAB(true);
    assert.ok(getPerfStats().abOff === true);
    setPerfAB(false);
    assert.ok(getPerfStats().abOff === false);

    // Counters are zeroed for an isolated measurement, but the A/B mode survives it.
    const st = getPerfStats();
    st.moves = 5;
    setPerfAB(true);
    resetPerfStats();
    assert.ok(st.moves === 0 && st.noopUs === 0);
    assert.ok(st.abOff === true);
    setPerfAB(false);
});

test('snap: neighbours come from the strip ORDER, not physical positions', () => {
    // Live bug this guards: physically brave sat right beside nemo, but the
    // strip order is nemo -> terminal -> brave. Activating nemo snaps it
    // flush-left, and the window beside it must be the ORDER neighbour
    // (terminal) — never the one that happened to sit there before.
    const wa = { x: 18, y: 58, width: 1884, height: 1004 };
    const res = layout({
        mode: 'snap',
        snapSide: 'left',
        parkLeft: true,
        parkRight: false,
        workArea: wa,
        innerGap: 0,
        winKeys: ['n', 't', 'b'],           // order: nemo, terminal, brave
        focusIndex: 0,
        realizedByKey: {
            n: { x: -858, width: 933 },     // off-view left => the snap fires
            b: { x: 951, width: 944 },      // physically beside nemo
            t: { x: 1450, width: 926 },     // physically further right
        },
    });
    assert.strictEqual(res.offset, 0);
    assert.strictEqual(rectOf(res, 'n').x, wa.x);
    // ORDER neighbour beside the anchor, not the physical one
    assert.strictEqual(rectOf(res, 't').x, wa.x + 933);
    assert.strictEqual(rectOf(res, 't').width, 926);
    assert.strictEqual(rectOf(res, 'b').x, wa.x + 933 + 926);
    assert.strictEqual(rectOf(res, 'b').width, 944);
    // brave is cut on the overflow side (crossing => lowered); terminal keeps
    // its whole area.
    assert.deepStrictEqual(res.crossingKeys, ['b']);
    assert.deepStrictEqual(res.offscreenKeys, []);
    assert.ok(!res.crossingKeys.includes('t'), 'order neighbour stays fully visible');
});

// ---------------------------------------------------------------------------
// Visible-overlap check (v0.702) — the zero-motion gate must not bless a
// resize-left arrangement
// ---------------------------------------------------------------------------

const { realizedStripOverlaps } = require('./hyprmon/scrolling-layout');

const VIEW = { viewLeft: 18, viewRight: 1902, tol: 8 };

test('overlap: in order but overlapping (what an interactive resize leaves) is detected', () => {
    // The user dragged nemo's right edge: nemo keeps its x, gains width, and now
    // covers the next window in strip order. Order alone would bless this.
    const rects = {
        t: { x: 18, width: 926 },      // ends at 944
        n: { x: 969, width: 933 },     // ends at 1902 (fully visible)
        b: { x: 1500, width: 400 },    // in order, in view, inside n
    };
    assert.ok(realizedStripOverlaps(['t', 'n', 'b'], rects, VIEW));
});

test('overlap: a valid strip (slots end to end with the inner gap) is not flagged', () => {
    const rects = {
        t: { x: 18, width: 926 },
        n: { x: 969, width: 933 },
        b: { x: 1911, width: 400 },    // past the viewport: not compared
    };
    assert.ok(!realizedStripOverlaps(['t', 'n', 'b'], rects, VIEW));
});

test('overlap: rounding within tolerance is not an overlap', () => {
    const rects = {
        a: { x: 18, width: 926 },   // ends at 944
        b: { x: 939, width: 400 },  // 5px inside: sub-gap rounding, allowed
    };
    assert.ok(!realizedStripOverlaps(['a', 'b'], rects, VIEW));
    rects.b.x = 935;                // 9px inside: a real overlap
    assert.ok(realizedStripOverlaps(['a', 'b'], rects, VIEW));
});

test('overlap: the tolerated hidden park overlap (parked window sharing its copier rect) is skipped', () => {
    const rects = {
        p: { x: 969, width: 933 },  // off-view window, copies n's rect by design
        n: { x: 969, width: 933 },
    };
    assert.ok(realizedStripOverlaps(['p', 'n'], rects, VIEW));
    assert.ok(!realizedStripOverlaps(['p', 'n'], rects, Object.assign({}, VIEW, { parkedKeys: ['p'] })));
});

test('overlap: pairs where either window is off-view are not "visible" overlap', () => {
    // A window whose rect does not reach the viewport at all cannot be masking
    // anything: it is the parked/off-view state, not a visible overlap.
    const rects = {
        a: { x: -933, width: 933 },  // ends at 0, entirely left of viewLeft=18
        b: { x: 18, width: 933 },
    };
    assert.ok(!realizedStripOverlaps(['a', 'b'], rects, VIEW));
    // A rect that still reaches the viewport IS visible, so covering a neighbour is
    // a visible overlap even when most of it hangs off-screen.
    rects.a.x = -500;                // 433px inside the viewport
    assert.ok(realizedStripOverlaps(['a', 'b'], rects, VIEW));
    // missing data is never treated as overlapping
    assert.ok(!realizedStripOverlaps(['a', 'b'], { a: null, b: { x: 18, width: 933 } }, VIEW));
});

test('overlap: same x span but different rows is not a visible overlap', () => {
    // A stacked pair: the rects collide on x but never cover each other on screen.
    const rects = {
        a: { x: 18, y: 58, width: 926, height: 461 },
        b: { x: 18, y: 543, width: 933, height: 461 },
    };
    assert.ok(!realizedStripOverlaps(['a', 'b'], rects, VIEW));
    // Same rows, so the x collision is a real visible overlap.
    rects.b.y = 510; // a ends at 519, b starts 9px inside it
    assert.ok(realizedStripOverlaps(['a', 'b'], rects, VIEW));
    // Sub-tolerance row rounding is not an overlap.
    rects.b.y = 515;
    assert.ok(!realizedStripOverlaps(['a', 'b'], rects, VIEW));
});


// ---------------------------------------------------------------------------
// Reveal edge shrink (v0.703): fill as it is, shrink only, within the limit
// ---------------------------------------------------------------------------

const LIVE_WA = { x: 18, y: 58, width: 1884, height: 1004 };
const LIVE_KEYS = ['747', '147', '608']; // nemo -> terminal -> brave
const LIVE_RZ = {
    '747': { x: -125, y: 58, width: 924, height: 1004 },
    '147': { x: 817, y: 58, width: 1078, height: 1004 },
    '608': { x: 1829, y: 58, width: 73, height: 1004 },
};
const LIVE_OPTS = {
    winKeys: LIVE_KEYS,
    workArea: LIVE_WA,
    columns: 2,
    innerGap: 18,
    minWidth: 120,
    widthOverrides: { '147': 1094, '608': 1173 },
    realizedByKey: LIVE_RZ,
    offset: 152,
    parkLeft: true,
    parkRight: false,
};

test('band floor: clamp(width/4, 10, 75) is Muffin\'s mandatory on-screen band', () => {
    assert.strictEqual(minOnscreenBandPx(1173), 75);
    assert.strictEqual(minOnscreenBandPx(400), 75);   // 100 -> clamped
    assert.strictEqual(minOnscreenBandPx(100), 25);
    assert.strictEqual(minOnscreenBandPx(40), 10);    // 10 -> clamped up
    assert.strictEqual(minOnscreenBandPx(30), 10);
    assert.strictEqual(minOnscreenBandPx(0), 0);
});

test('reveal edge: the live 1+2 state needs 86px, so a 60px limit refuses', () => {
    const p = computeRevealEdgeShrink(Object.assign({}, LIVE_OPTS, { maxShrinkPx: 60 }));
    assert.strictEqual(p.qualifies, false);
    assert.strictEqual(p.side, 'right');
    assert.strictEqual(p.revealKey, '608');
    assert.strictEqual(p.bandPx, 75);
    assert.strictEqual(p.needPx, 93);                 // band + inner gap
    assert.strictEqual(p.freePx, 7);                  // terminal stops 7px before the edge
    assert.strictEqual(p.deficitPx, 86);
    assert.ok(p.reason.includes('over the 60px limit'));
    assert.deepStrictEqual(p.yields, []);             // reported, not applied
});

test('reveal edge: within the limit the yield is proportional and never a grow', () => {
    const p = computeRevealEdgeShrink(Object.assign({}, LIVE_OPTS, { maxShrinkPx: 100 }));
    assert.strictEqual(p.qualifies, true);
    assert.strictEqual(p.reason, 'ok');
    assert.strictEqual(p.yields.length, 2);           // the two in-view windows
    assert.strictEqual(p.yields.reduce((s, y) => s + y.px, 0), p.deficitPx);
    for (const y of p.yields) {
        assert.ok(y.to <= y.from, `${y.key} would grow`);
        assert.ok(y.to >= LIVE_OPTS.minWidth, `${y.key} below the tile minimum`);
    }
});

test('reveal edge: a band region that is already uncovered does nothing', () => {
    const p = computeRevealEdgeShrink({
        winKeys: ['a', 'b', 'c'],
        workArea: { x: 0, y: 0, width: 1920, height: 1040 },
        columns: 2, innerGap: 18, minWidth: 120,
        widthOverrides: { a: 960, b: 960, c: 500 },
        realizedByKey: {
            a: { x: 0, y: 0, width: 500, height: 1040 },
            b: { x: 969, y: 0, width: 858, height: 1040 },
        },
        offset: 0, maxShrinkPx: 60, parkLeft: true, parkRight: false,
    });
    assert.strictEqual(p.qualifies, false);
    assert.strictEqual(p.deficitPx, 0);
    assert.strictEqual(p.reason, 'band region already free');
    assert.deepStrictEqual(p.yields, []);
});

test('reveal edge: the tile minimum can block the whole yield', () => {
    const keys = Array.from({ length: 17 }, (_, i) => `w${i}`);
    const ov = {};
    for (let i = 0; i < 16; i++) ov[`w${i}`] = 120;
    ov.w16 = 400;
    const p = computeRevealEdgeShrink({
        winKeys: keys,
        workArea: { x: 0, y: 0, width: 1920, height: 1040 },
        columns: 2, innerGap: 18, minWidth: 120,
        widthOverrides: ov, realizedByKey: null, offset: 0, maxShrinkPx: 120,
        parkLeft: true, parkRight: false,
    });
    assert.strictEqual(p.qualifies, false);
    assert.strictEqual(p.reason, 'the tile minimum blocks the yield');
    assert.deepStrictEqual(p.yields, []);
});

test('reveal edge: a window before the visible windows cannot be opened by shrinking', () => {
    const p = computeRevealEdgeShrink({
        winKeys: ['a', 'b', 'c'],
        workArea: { x: 0, y: 0, width: 1920, height: 1040 },
        columns: 2, innerGap: 18, minWidth: 120,
        widthOverrides: { a: 1000, b: 1200, c: 1200 },
        realizedByKey: null, offset: 1000, maxShrinkPx: 60,
        parkLeft: false, parkRight: true,
    });
    assert.strictEqual(p.qualifies, false);
    assert.strictEqual(p.side, 'left');
    assert.strictEqual(p.reason, 'cannot be freed by shrinking (the window is before the visible windows; pan instead)');
    assert.deepStrictEqual(p.yields, []);
});

test('reveal edge: parking sides are not candidates (the region belongs to the neighbour)', () => {
    const p = computeRevealEdgeShrink({
        winKeys: ['a', 'b', 'c'],
        workArea: { x: 0, y: 0, width: 1920, height: 1040 },
        columns: 2, innerGap: 18, minWidth: 120,
        widthOverrides: { a: 960, b: 960, c: 960 },
        realizedByKey: null, offset: 0, maxShrinkPx: 60,
        parkLeft: true, parkRight: true,
    });
    assert.strictEqual(p.qualifies, false);
    assert.strictEqual(p.reason, 'no window reaches an overflow edge (band region already free)');
});

test('reveal edge: applying it holds the pan, so the band region stays free', () => {
    const plan = computeRevealEdgeShrink(Object.assign({}, LIVE_OPTS, { maxShrinkPx: 100 }));
    assert.strictEqual(plan.qualifies, true);

    // Apply the plan the way the hotkey does: overrides + a retile that holds the anchor.
    const applied = Object.assign({}, LIVE_OPTS.widthOverrides);
    for (const y of plan.yields) applied[y.key] = y.to;

    const res = computeScrollLayout({
        winKeys: LIVE_KEYS,
        workArea: LIVE_WA,
        columns: 2,
        innerGap: 18,
        minWidth: 120,
        widthOverrides: applied,
        realizedByKey: LIVE_RZ,
        focusIndex: LIVE_KEYS.indexOf('147'),
        prevOffset: LIVE_OPTS.offset,
        mode: 'overflow',
        holdAnchor: true,
        parkLeft: true,
        parkRight: false,
        screen: { x: 0, y: 0, width: 1920, height: 1080 },
        monitor: { x: 0, y: 0, width: 1920, height: 1080 },
        peekPx: 150,
        minSlicePx: 150,
        focusRealized: { x: 817, width: 1078 },
    });

    assert.strictEqual(res.offset, LIVE_OPTS.offset);   // nothing re-panned
    const br = res.rectByKey['608'];
    const edge = LIVE_WA.x + LIVE_WA.width;
    const slice = edge - br.x;                        // what Muffin keeps on screen
    assert.ok(slice >= plan.bandPx, `band shows ${slice}px, needs ${plan.bandPx}px`);
    // The in-view windows stop before the band region: the sliver is not covered.
    const tn = res.rectByKey['147'];
    assert.ok(tn.x + tn.width <= br.x - LIVE_OPTS.innerGap, 'band region covered by terminal');
    // The shrink is the whole change: the strip did not grow.
    const totalApplied = LIVE_KEYS.reduce((s, k) => s + applied[k], 0);
    const totalBefore = LIVE_KEYS.reduce((s, k) => s + (LIVE_OPTS.widthOverrides[k] || 942), 0);
    assert.ok(totalApplied < totalBefore, 'the strip grew');
});

test('reveal edge: without the held anchor the snap re-pan covers the band again', () => {
    const applied = { '147': 1048, '608': 1173, '747': 902 };
    const res = computeScrollLayout({
        winKeys: LIVE_KEYS,
        workArea: LIVE_WA,
        columns: 2,
        innerGap: 18,
        minWidth: 120,
        widthOverrides: applied,
        realizedByKey: LIVE_RZ,
        focusIndex: 1,
        prevOffset: LIVE_OPTS.offset,
        mode: 'snap',
        snapSide: 'right',
        parkLeft: true,
        parkRight: false,
        screen: { x: 0, y: 0, width: 1920, height: 1080 },
        monitor: { x: 0, y: 0, width: 1920, height: 1080 },
        peekPx: 150,
        minSlicePx: 150,
    });
    // The focus lands flush on the right edge => the band window is off-view again.
    const edge = LIVE_WA.x + LIVE_WA.width;
    assert.ok(res.rectByKey['147'].x + res.rectByKey['147'].width >= edge - 1);
    assert.ok(res.crossingKeys.indexOf('608') === -1 && res.offscreenKeys.indexOf('608') >= 0);
    assert.ok(res.rectByKey['608'].x >= edge);
});

// v0.704: GRAB-SAFE RETILE. The model places every window by its cumulative
// strip position, so it can never put a neighbour past the focus: a user-visible
// swap is only possible when the model is applied while the focus is frozen by a
// live grab — Muffin records the requested geometry, but the X window stays where
// the grab holds it, and the neighbours then land around a position the grabbed
// window cannot occupy. The caller therefore skips the retile while a strip window
// is grabbed and lets the grab-end force-recompute place the strip in order around
// the grabbed window's real final position. These cases pin the invariant.
test('grab-safe: the snap never places a neighbour past the focus (order is preserved)', () => {
    const keys = ['147', '608'];                 // terminal, brave
    const wa = { x: 18, y: 58, width: 1884, height: 1004 };
    const res = computeScrollLayout({
        winKeys: keys,
        workArea: wa,
        columns: 2,
        innerGap: 18,
        minWidth: 120,
        widthOverrides: { '147': 1070, '608': 1173 },
        realizedByKey: {
            '147': { x: 18, y: 58, width: 1061, height: 1004 },     // fully visible, left
            '608': { x: 1732, y: 58, width: 1170, height: 1004 },   // sliver at the right edge
        },
        focusIndex: 1,
        prevOffset: 0,
        mode: 'snap',
        snapSide: 'right',
        parkLeft: true,
        parkRight: false,
        screen: { x: 0, y: 0, width: 1920, height: 1080 },
        monitor: { x: 0, y: 0, width: 1920, height: 1080 },
        peekPx: 150,
        minSlicePx: 150,
    });
    const edge = wa.x + wa.width;
    const brave = res.rectByKey['608'];
    const term = res.rectByKey['147'];
    assert.ok(Math.abs((brave.x + brave.width) - edge) <= 1, 'focus is not flush on the right edge');
    assert.ok(term.x < brave.x, 'terminal placed past brave: the strip order inverted');
    // The strip is wider than the view, so exactly one window is cut — and it is
    // the one NOT focused, on its own side.
    assert.ok(term.x < wa.x - 1, 'terminal should be the cut window at the left edge');
    // The snap WOULD move the focus (from its edge sliver at 1732 to the flush-right
    // slot at 729). That motion is what a live grab prevents, so applying the model
    // mid-grab leaves brave where the grab holds it while terminal is placed from the
    // slot brave cannot reach — the observed swap.
    assert.ok(brave.x < 1732, 'the snap must move the focus (hence the mid-grab skip)');
});

test('grab-safe: the pre-grab view is held; the snap flip only belongs to after the grab', () => {
    const keys = ['147', '608'];                 // terminal, brave
    const wa = { x: 18, y: 58, width: 1884, height: 1004 };
    const realized = {
        '147': { x: 18, y: 58, width: 1061, height: 1004 },      // terminal fully visible, left
        '608': { x: 1732, y: 58, width: 1170, height: 1004 },    // brave: the edge sliver
    };
    const base = {
        winKeys: keys,
        workArea: wa,
        columns: 2,
        innerGap: 18,
        minWidth: 120,
        widthOverrides: { '147': 1061, '608': 1170 },
        realizedByKey: realized,
        focusIndex: 1,
        prevOffset: 0,
        parkLeft: true,
        parkRight: false,
        screen: { x: 0, y: 0, width: 1920, height: 1080 },
        monitor: { x: 0, y: 0, width: 1920, height: 1080 },
        peekPx: 150,
        minSlicePx: 150,
    };

    // What the user saw before the grab: the focus hold keeps the pan, so terminal
    // stays fully visible on the left and brave keeps its edge sliver.
    const held = computeScrollLayout(Object.assign(base, { mode: 'overflow' }));
    assert.ok(held.offset === 0, 'the held pre-grab pan must not move');
    assert.ok(Math.abs(held.rectByKey['147'].x - 18) <= 1, 'terminal moved while the view was held');

    // What the snap would do if it ran DURING the grab: brave cannot move (the grab
    // holds it), so the flip lands on terminal alone — its visible slot is replaced
    // by the position derived from a slot brave can never reach. That is the swap,
    // and it is why the retile is skipped until the grab ends.
    const snap = computeScrollLayout(Object.assign(base, { mode: 'snap', snapSide: 'right' }));
    assert.ok(snap.offset > held.offset, 'the snap re-panned the strip');
    assert.ok(snap.rectByKey['147'].x < wa.x - 1, 'terminal cut at the left edge by the snap');
    assert.ok(held.rectByKey['147'].x !== snap.rectByKey['147'].x,
        'the mid-grab retile re-places the only movable window');
});

// v0.704: PUSH-ON-RESIZE. The resized window keeps the position the grab left it
// at; the rest of the strip is placed end-to-end around it, so the width it gains
// pushes the neighbours away from it. Both cases the user described:
//   - brave (last) expanding pushes terminal and nemo to the left;
//   - terminal (middle) expanding toward the right pushes brave right by the same.
const PUSH_WA = { x: 18, y: 58, width: 1884, height: 1004 };
const pushCall = (opts) => computeScrollLayout(Object.assign({
    winKeys: ['747', '147', '608'],          // nemo -> terminal -> brave
    workArea: PUSH_WA,
    columns: 2,
    innerGap: 18,
    minWidth: 120,
    parkLeft: true,
    parkRight: false,
    screen: { x: 0, y: 0, width: 1920, height: 1080 },
    monitor: { x: 0, y: 0, width: 1920, height: 1080 },
    peekPx: 150,
    minSlicePx: 150,
}, opts));

test('push: the resized window keeps its position and pushes earlier windows left', () => {
    const before = pushCall({
        realizedByKey: {
            '747': { x: -700, y: 58, width: 760, height: 1004 },
            '147': { x: 352, y: 58, width: 1078, height: 1004 },
            '608': { x: 1121, y: 58, width: 1187, height: 1004 },
        },
        focusIndex: 2,
        prevOffset: 700,
        mode: 'snap',
        snapSide: 'right',
        pushKey: '608',
    });
    // The drag grew brave by 400px at its left edge: origin moves left, width grows.
    const after = pushCall({
        realizedByKey: {
            '747': { x: -700, y: 58, width: 760, height: 1004 },
            '147': { x: 352, y: 58, width: 1078, height: 1004 },
            '608': { x: 721, y: 58, width: 1587, height: 1004 },
        },
        focusIndex: 2,
        prevOffset: before.offset,
        mode: 'snap',
        snapSide: 'right',
        pushKey: '608',
    });
    // The model reproduces the anchor's own position in both passes (that is what a
    // grabbed window cannot do when the snap re-anchors it on the screen edge).
    assert.ok(before.rectByKey['608'].x === 1121 && after.rectByKey['608'].x === 721,
        'the anchor must be placed where the user left it');
    const dTerm = after.rectByKey['147'].x - before.rectByKey['147'].x;
    const dNemo = after.rectByKey['747'].x - before.rectByKey['747'].x;
    assert.ok(dTerm === -400 && dNemo === -400,
        `neighbours must be pushed left by the width gained (terminal ${dTerm}, nemo ${dNemo})`);
    // Pushed far enough, terminal leaves the work area: the push "pushes it off".
    assert.ok(after.rectByKey['147'].x < PUSH_WA.x, 'terminal should be pushed past the left edge');
});

test('push: a middle window expanding toward the right pushes the later windows right', () => {
    const before = pushCall({
        realizedByKey: {
            '747': { x: -733, y: 58, width: 760, height: 1004 },
            '147': { x: 18, y: 58, width: 1078, height: 1004 },
            '608': { x: 1105, y: 58, width: 1187, height: 1004 },
        },
        focusIndex: 1,
        prevOffset: 760,
        mode: 'snap',
        snapSide: 'left',
        pushKey: '147',
    });
    const after = pushCall({
        realizedByKey: {
            '747': { x: -733, y: 58, width: 760, height: 1004 },
            '147': { x: 18, y: 58, width: 1278, height: 1004 },
            '608': { x: 1105, y: 58, width: 1187, height: 1004 },
        },
        focusIndex: 1,
        prevOffset: before.offset,
        mode: 'snap',
        snapSide: 'left',
        pushKey: '147',
    });
    // Terminal keeps its position (it is the anchor); brave is pushed as much as
    // terminal gained. nemo is before the anchor and the growth is away from it.
    assert.ok(after.rectByKey['147'].x === before.rectByKey['147'].x, 'the anchor moved');
    assert.ok(after.rectByKey['608'].x - before.rectByKey['608'].x === 200,
        'brave must be pushed right by exactly what terminal gained');
    assert.ok(after.rectByKey['747'].x === before.rectByKey['747'].x,
        'a window on the far side of the growth must not move');
});

test('push: a pushed window stays pushed (no park-on-edge copy)', () => {
    const res = pushCall({
        realizedByKey: {
            '747': { x: -1200, y: 58, width: 760, height: 1004 },
            '147': { x: 352, y: 58, width: 1078, height: 1004 },
            '608': { x: 1121, y: 58, width: 1187, height: 1004 },
        },
        focusIndex: 2,
        prevOffset: 700,
        mode: 'snap',
        snapSide: 'right',
        pushKey: '608',
    });
    assert.ok(res.offscreenKeys.indexOf('747') >= 0, 'nemo must be reported off-view');
    assert.ok(res.rectByKey['747'].x < PUSH_WA.x, 'nemo keeps its pushed position, not the edge rect');
    assert.ok(res.rectByKey['747'].x !== res.rectByKey['147'].x,
        'the pushed window must not copy the edge window rect');
});

// ---------------------------------------------------------------------------
// v0.706: pass-4 push safety (the "hover shoves the focus onto a neighbour" bug)
// ---------------------------------------------------------------------------

test('v0.706: minimize-offscreen disables the pass-4 push (ghost neighbours are not obstacles)', () => {
    // Same geometry as the v0.693 park/overflow test above (w1 cut on the
    // parking side, focus w2 pushed to x=1000 when the clamped neighbour is
    // really on screen) — but with minimize-offscreen ON the cut neighbour is
    // minimized with a ghost, has no on-screen rect, and the push must stand
    // down: the focused window keeps its anchor spot (zero motion on hover).
    const opts = {
        mode: 'overflow',
        parkLeft: true,
        parkRight: false,
        winKeys: ['w0', 'w1', 'w2'],
        focusIndex: 2,
        prevOffset: 0,
        columns: 3,
        widthOverrides: { w0: 1920, w1: 1000, w2: 1000 },
        minimizeOffscreen: true,
    };
    const res = layout(opts);
    assert.strictEqual(rectOf(res, 'w2').x, 920, 'focus keeps its anchor spot, no phantom push');
    const resOld = layout(Object.assign({}, opts, { minimizeOffscreen: false }));
    assert.strictEqual(rectOf(resOld, 'w2').x, 1000, 'setting off keeps the v0.693 push');
});

test('v0.706: hovered focus keeps its realized spot, no overlap with the in-view neighbour', () => {
    // User repro shape: strip [wide, focus, cut-right], focus fully visible.
    // The cut-right neighbour used to become a flush-right obstacle and shove
    // the focus left ON TOP of the wide neighbour (nemo onto Brave).
    const res = layout({
        mode: 'overflow',
        winKeys: ['w0', 'w1', 'w2'],
        focusIndex: 1,
        prevOffset: 0,
        columns: 2,
        minimizeOffscreen: true,
        realizedByKey: {
            w0: { x: 0, width: 950 },
            w1: { x: 950, width: 600 },
            w2: { x: 1550, width: 600 },
        },
        focusRealized: { x: 950, width: 600 },
    });
    const r0 = rectOf(res, 'w0');
    const r1 = rectOf(res, 'w1');
    assert.strictEqual(r1.x, 950, 'focus stays where it was realized');
    assert.ok(r1.x + r1.width <= r0.x + r0.width + 1 || r0.x + r0.width <= r1.x + 1,
        'focus must not overlap the in-view neighbour');
});

test('v0.706: a push that would land on another window reverts (old lower/park mode)', () => {
    // With the setting off the v0.693 push still runs, but it may never trade
    // one overlap for a worse one: the pushed spot overlaps w0 here, so the
    // push reverts and the focus keeps its anchor rect.
    const res = layout({
        mode: 'overflow',
        winKeys: ['w0', 'w1', 'w2'],
        focusIndex: 1,
        prevOffset: 0,
        columns: 2,
        widthOverrides: { w0: 900, w1: 600, w2: 600 },
    });
    const r0 = rectOf(res, 'w0');
    const r1 = rectOf(res, 'w1');
    assert.strictEqual(r1.x, 900, 'push reverted: focus keeps its anchor spot');
    assert.ok(!(r1.x < r0.x + r0.width && r0.x < r1.x + r1.width),
        'no overlap between focus and the in-view neighbour');
});

// ---------------------------------------------------------------------------
// v0.707: strip-order fallback sorts by PHYSICAL position, not sequence key.
//   The session reset nulls the persisted order on every cinnamon restart and
//   Muffin reassigns the stable-sequence keys, so a key sort has no relationship
//   to the user's arrangement. The live bug: restoring the ghosted Nemo dropped
//   it mid-strip (between Brave and Terminal) instead of back into its arranged
//   leftmost slot, because the fallback sorted by the reassigned keys.
// ---------------------------------------------------------------------------

test('order: physical x decides the strip order even when keys disagree (the Nemo ghost-restore bug)', () => {
    // Live arrangement: Nemo leftmost, Terminal middle, Brave rightmost — but the
    // reassigned keys sort Brave FIRST and Nemo last. A key sort would put Nemo
    // mid/last-strip; the x sort must recover [nemo, terminal, brave].
    const wins = [
        { rect: { x: 2919, y: 90 }, key: 6 },   // terminal (physically middle)
        { rect: { x: 3500, y: 90 }, key: 1 },   // brave (physically right, lowest key)
        { rect: { x: 2397, y: 90 }, key: 5 },   // nemo (physically left, highest-ish key)
    ];
    const sorted = wins.slice().sort(compareWindowsByPosition);
    assert.deepStrictEqual(sorted.map(w => w.key), [5, 6, 1],
        'order must follow x positions: nemo, terminal, brave');
});

test('order: equal x falls back to y, then to the numeric key', () => {
    // Same x: the upper window sorts first.
    const byY = [{ rect: { x: 100, y: 500 }, key: 9 }, { rect: { x: 100, y: 90 }, key: 2 }]
        .slice().sort(compareWindowsByPosition);
    assert.deepStrictEqual(byY.map(w => w.key), [2, 9]);
    // Same x AND y: deterministic numeric-key tie-break.
    const byKey = [{ rect: { x: 100, y: 90 }, key: 7 }, { rect: { x: 100, y: 90 }, key: 3 }]
        .slice().sort(compareWindowsByPosition);
    assert.deepStrictEqual(byKey.map(w => w.key), [3, 7]);
});

test('order: a window with no readable frame falls back to the key, never crashes', () => {
    // An unmapped window can have no frame rect. When EITHER side lacks a rect
    // the comparator falls back to the numeric key, so the sort stays total and
    // deterministic instead of throwing or NaN-ordering.
    // Two unreadable frames: pure key tie-break.
    const nulls = [{ rect: null, key: 4 }, { rect: null, key: 1 }]
        .slice().sort(compareWindowsByPosition);
    assert.deepStrictEqual(nulls.map(w => w.key), [1, 4], 'null-rect windows order by key');
    // Mixed readable/unreadable: still a total, stable order (no crash, no NaN).
    const mixed = [
        { rect: null, key: 4 },
        { rect: { x: 500, y: 90 }, key: 8 },
        { rect: null, key: 1 },
    ].slice().sort(compareWindowsByPosition);
    assert.strictEqual(mixed.length, 3);
    // The fallback is the key, so with 1 < 4 < 8 the order is fully determined.
    assert.deepStrictEqual(mixed.map(w => w.key), [1, 4, 8]);
});

test('order: sorting is stable and order-independent (input permutation gives the same strip)', () => {
    // The strip order must not depend on the order the windows were discovered in.
    const a = { rect: { x: 2397, y: 90 }, key: 5 };
    const b = { rect: { x: 2919, y: 90 }, key: 6 };
    const c = { rect: { x: 3500, y: 90 }, key: 1 };
    const p1 = [a, b, c].slice().sort(compareWindowsByPosition).map(w => w.key);
    const p2 = [c, a, b].slice().sort(compareWindowsByPosition).map(w => w.key);
    const p3 = [b, c, a].slice().sort(compareWindowsByPosition).map(w => w.key);
    assert.deepStrictEqual(p1, [5, 6, 1]);
    assert.deepStrictEqual(p2, p1);
    assert.deepStrictEqual(p3, p1);
});

// ---------------------------------------------------------------------------
// v0.723/v0.724: manual reposition (computeRepositionLayout)
// ---------------------------------------------------------------------------

function reposition(opts) {
    return computeRepositionLayout(Object.assign({ workArea: WA, innerGap: 0, minWidth: 40 }, opts));
}

test('reposition: pin keeps its dropped rect, neighbours reflow in strip order', () => {
    const res = reposition({
        winKeys: ['w0', 'w1', 'w2', 'w3'],
        pinnedKey: 'w1',
        pinnedRect: { x: 500, y: 100, width: 600, height: 800 },
    });
    assert.ok(res);
    // Strip order in, strip order out — reposition never reorders.
    assert.deepStrictEqual(res.keysInOrder, ['w0', 'w1', 'w2', 'w3']);
    assert.deepStrictEqual(res.offscreenKeys, []);
    assert.deepStrictEqual(res.crossingKeys, []);
    assert.strictEqual(res.offset, 0);
    // The pin: exactly where it was dropped (clamped, y/height kept).
    assert.deepStrictEqual(rectOf(res, 'w1'), { x: 500, y: 100, width: 600, height: 800 });
    // Left side (earlier in order): fills right-to-left from the pin, evenly.
    assert.deepStrictEqual(rectOf(res, 'w0'), { x: 0, y: 0, width: 500, height: 1040 });
    // Right side (later in order): fills left-to-right from the pin, evenly.
    assert.deepStrictEqual(rectOf(res, 'w2'), { x: 1100, y: 0, width: 410, height: 1040 });
    assert.deepStrictEqual(rectOf(res, 'w3'), { x: 1510, y: 0, width: 410, height: 1040 });
});

test('reposition: width overrides win on each side', () => {
    const res = reposition({
        winKeys: ['w0', 'w1', 'w2', 'w3'],
        pinnedKey: 'w1',
        pinnedRect: { x: 500, y: 100, width: 600, height: 800 },
        widthOverrides: { w0: 300, w3: 500 },
    });
    assert.deepStrictEqual(rectOf(res, 'w0'), { x: 200, y: 0, width: 300, height: 1040 });
    assert.deepStrictEqual(rectOf(res, 'w2'), { x: 1100, y: 0, width: 320, height: 1040 });
    assert.deepStrictEqual(rectOf(res, 'w3'), { x: 1420, y: 0, width: 500, height: 1040 });
});

test('reposition: dropped rect is clamped into the work area', () => {
    const res = reposition({
        winKeys: ['w0', 'w1'],
        pinnedKey: 'w0',
        pinnedRect: { x: 1800, y: 900, width: 300, height: 400 },
    });
    // x clamped to wa.width - width, y clamped to wa.height - height.
    assert.deepStrictEqual(rectOf(res, 'w0'), { x: 1620, y: 640, width: 300, height: 400 });
    // The pin sits at the right edge: the remaining side has zero space and parks.
    assert.deepStrictEqual(res.offscreenKeys, ['w1']);
    assert.deepStrictEqual(rectOf(res, 'w1'), { x: 1620, y: 640, width: 300, height: 400 });
});

test('reposition: overflowing side keeps widths — the overflow becomes a sliver', () => {
    const res = reposition({
        winKeys: ['w0', 'w1', 'w2', 'w3'],
        pinnedKey: 'w0',
        pinnedRect: { x: 100, y: 0, width: 400, height: 1040 },
        minWidth: 500,
    });
    // v0.724: neighbours KEEP their widths (here: the even-split minimum of
    // 500). The right side overflows (3 x 500 > 1420), so w3 reaches past the
    // work area and is reported as crossing — the engine minimizes it and its
    // visible sliver gets a ghost. Nothing is squeezed or parked.
    assert.deepStrictEqual(res.offscreenKeys, []);
    assert.deepStrictEqual(res.crossingKeys, ['w3']);
    assert.deepStrictEqual(rectOf(res, 'w1'), { x: 500, y: 0, width: 500, height: 1040 });
    assert.deepStrictEqual(rectOf(res, 'w2'), { x: 1000, y: 0, width: 500, height: 1040 });
    // w3 keeps its 500px width and hangs 80px past the work-area edge.
    assert.deepStrictEqual(rectOf(res, 'w3'), { x: 1500, y: 0, width: 500, height: 1040 });
});

test('reposition: kept widths undershooting leave the gap at the outer edge', () => {
    const res = reposition({
        winKeys: ['w0', 'w1', 'w2', 'w3'],
        pinnedKey: 'w1',
        pinnedRect: { x: 500, y: 100, width: 600, height: 800 },
        realizedByKey: { w0: { x: 0, width: 200 }, w2: { x: 0, width: 300 }, w3: { x: 0, width: 250 } },
    });
    assert.deepStrictEqual(res.offscreenKeys, []);
    assert.deepStrictEqual(res.crossingKeys, []);
    // Left side: w0 keeps 200 against 500 of space — no stretching, the
    // 300px undershoot is wallpaper at the OUTER (left) edge.
    assert.deepStrictEqual(rectOf(res, 'w0'), { x: 300, y: 0, width: 200, height: 1040 });
    // Right side: 300 + 250 kept against 820 — 270px gap at the right edge.
    assert.deepStrictEqual(rectOf(res, 'w2'), { x: 1100, y: 0, width: 300, height: 1040 });
    assert.deepStrictEqual(rectOf(res, 'w3'), { x: 1400, y: 0, width: 250, height: 1040 });
});

test('reposition: override wins over realized width, realized over even split', () => {
    const res = reposition({
        winKeys: ['w0', 'w1', 'w2', 'w3'],
        pinnedKey: 'w1',
        pinnedRect: { x: 500, y: 100, width: 600, height: 800 },
        widthOverrides: { w0: 350 },
        realizedByKey: { w0: { x: 0, width: 200 }, w2: { x: 0, width: 300 } },
    });
    // Override beats the realized width.
    assert.deepStrictEqual(rectOf(res, 'w0'), { x: 150, y: 0, width: 350, height: 1040 });
    // Realized width beats the even split.
    assert.deepStrictEqual(rectOf(res, 'w2'), { x: 1100, y: 0, width: 300, height: 1040 });
    // No width anywhere: w3 splits the leftover evenly (820 - 300 = 520).
    assert.deepStrictEqual(rectOf(res, 'w3'), { x: 1400, y: 0, width: 520, height: 1040 });
});

test('reposition: overflow on both sides — slivers at both ends', () => {
    const res = reposition({
        winKeys: ['w0', 'w1', 'w2', 'w3'],
        pinnedKey: 'w1',
        pinnedRect: { x: 500, y: 100, width: 600, height: 800 },
        realizedByKey: { w0: { x: 0, width: 700 }, w2: { x: 0, width: 600 }, w3: { x: 0, width: 500 } },
    });
    assert.deepStrictEqual(res.offscreenKeys, []);
    // Left: w0 (700) overhangs the left edge. Right: w2+w3 (1100) overhang the
    // right edge. Both keep their widths; the overhangs are crossing slivers.
    assert.deepStrictEqual(res.crossingKeys, ['w0', 'w3']);
    assert.deepStrictEqual(rectOf(res, 'w0'), { x: -200, y: 0, width: 700, height: 1040 });
    assert.deepStrictEqual(rectOf(res, 'w2'), { x: 1100, y: 0, width: 600, height: 1040 });
    assert.deepStrictEqual(rectOf(res, 'w3'), { x: 1700, y: 0, width: 500, height: 1040 });
});

test('reposition: a window landing fully off-view parks, copies its neighbour', () => {
    // Zero side space: the pin hugs the right edge, the kept width lands
    // entirely outside the view -> parks, copying the pin rect (no placed
    // neighbour on the side).
    const res = reposition({
        winKeys: ['w0', 'w1'],
        pinnedKey: 'w0',
        pinnedRect: { x: 1620, y: 0, width: 300, height: 1040 },
        realizedByKey: { w1: { x: 0, width: 300 } },
    });
    assert.deepStrictEqual(res.offscreenKeys, ['w1']);
    assert.deepStrictEqual(res.crossingKeys, []);
    assert.deepStrictEqual(rectOf(res, 'w1'), { x: 1620, y: 0, width: 300, height: 1040 });

    // Cascade: a crossing window's overhang can push the NEXT window fully
    // out of the view. Left side of a pin at x=900: w1 (1000) crosses the
    // left edge, then w0's rect (100px, ending at x=-100) is fully off-view
    // -> parks below the nearest placed neighbour.
    const res2 = reposition({
        winKeys: ['w0', 'w1', 'w2', 'w3'],
        pinnedKey: 'w2',
        pinnedRect: { x: 900, y: 100, width: 400, height: 800 },
        realizedByKey: { w1: { x: 0, width: 1000 }, w0: { x: 0, width: 100 }, w3: { x: 0, width: 300 } },
    });
    assert.deepStrictEqual(res2.crossingKeys, ['w1']);
    assert.deepStrictEqual(res2.offscreenKeys, ['w0']);
    assert.deepStrictEqual(rectOf(res2, 'w1'), { x: -100, y: 0, width: 1000, height: 1040 });
    // Parked window copies the nearest placed neighbour's rect (fake position).
    assert.deepStrictEqual(rectOf(res2, 'w0'), rectOf(res2, 'w1'));
    assert.deepStrictEqual(rectOf(res2, 'w3'), { x: 1300, y: 0, width: 300, height: 1040 });
});

test('reposition v0.756: parked windows emit parkSideByKey (no full-ghost overlap)', () => {
    // The scroll planner emits parkSideByKey; reposition must too. Without it
    // the engine, when minimizing a parked window whose copied rect sits fully
    // in-view, resolves neither a lane nor a sliver side and falls through to a
    // FULL-SIZE ghost painted on top of a surviving window (the live Nemo-
    // activation overlap with a 4-window mon1 strip). w0 (index 0) sits before
    // the first survivor (w1, index 1) and has no pin, so it must park LEFT.
    const res = reposition({
        winKeys: ['w0', 'w1', 'w2', 'w3'],
        pinnedKey: 'w2',
        pinnedRect: { x: 900, y: 100, width: 400, height: 800 },
        realizedByKey: { w1: { x: 0, width: 1000 }, w0: { x: 0, width: 100 }, w3: { x: 0, width: 300 } },
    });
    assert.deepStrictEqual(res.offscreenKeys, ['w0']);
    assert.ok(res.parkSideByKey && typeof res.parkSideByKey === 'object',
        'reposition must emit parkSideByKey');
    assert.strictEqual(res.parkSideByKey['w0'], 'left',
        'w0 (before the first survivor, no pin) must park left');
});

test('reposition: pin at an edge puts every window on the other side', () => {
    const leftPinned = reposition({
        winKeys: ['w0', 'w1', 'w2'],
        pinnedKey: 'w0',
        pinnedRect: { x: 0, y: 0, width: 640, height: 1040 },
    });
    assert.deepStrictEqual(rectOf(leftPinned, 'w1'), { x: 640, y: 0, width: 640, height: 1040 });
    assert.deepStrictEqual(rectOf(leftPinned, 'w2'), { x: 1280, y: 0, width: 640, height: 1040 });

    // Pin at the right edge: the left side fills right-to-left, strip order kept.
    const rightPinned = reposition({
        winKeys: ['w0', 'w1', 'w2'],
        pinnedKey: 'w2',
        pinnedRect: { x: 1280, y: 0, width: 640, height: 1040 },
    });
    assert.deepStrictEqual(rectOf(rightPinned, 'w0'), { x: 0, y: 0, width: 640, height: 1040 });
    assert.deepStrictEqual(rectOf(rightPinned, 'w1'), { x: 640, y: 0, width: 640, height: 1040 });
    assert.deepStrictEqual(rectOf(rightPinned, 'w2'), { x: 1280, y: 0, width: 640, height: 1040 });
});

test('reposition: v0.749 pins carry their own seam — full innerGap everywhere', () => {
    const res = reposition({
        winKeys: ['w0', 'w1', 'w2'],
        pinnedKey: 'w1',
        pinnedRect: { x: 500, y: 0, width: 600, height: 1040 },
        innerGap: 18,
    });
    // Pin renders at its remembered rect EXACTLY — as a seam-carrying cell.
    assert.deepStrictEqual(rectOf(res, 'w1'), { x: 500, y: 0, width: 600, height: 1040 });
    // w0 touches the left work-area edge: no left pad, and a FULL 18px seam
    // to the pin (500 - 482 = 18). Pre-v0.749 this was 491 (half seam).
    assert.deepStrictEqual(rectOf(res, 'w0'), { x: 0, y: 0, width: 482, height: 1040 });
    // w2 touches the right edge: 1118 - (500+600) = 18 seam, flush at 1920.
    assert.deepStrictEqual(rectOf(res, 'w2'), { x: 1118, y: 0, width: 802, height: 1040 });
});

test('reposition v0.749: ALL-PINNED strip — every pair keeps a full innerGap', () => {
    // The live regression (2026-12-18 "the gap between windows are gone"):
    // every dragged window has a memory, so EVERY seam went through the old
    // raw-pin emission and the strip packed FLUSH. Every adjacent pair must
    // be separated by exactly innerGap, and every frame must render at its
    // remembered width EXACTLY (cells carry the seam share instead).
    const wa = { x: 0, y: 0, width: 1920, height: 1040 };
    const pins = {
        A: { x: 100, y: 0, width: 400, height: 1040 },
        B: { x: 600, y: 0, width: 500, height: 1040 },
        C: { x: 1200, y: 0, width: 600, height: 1040 },
    };
    const res = computeRepositionLayout({
        winKeys: ['A', 'B', 'C'], workArea: wa, innerGap: 18, minWidth: 120,
        pinsByKey: pins,
    });
    assert.ok(res);
    const ra = rectOf(res, 'A'), rb = rectOf(res, 'B'), rc = rectOf(res, 'C');
    // Anchor (A, first pin / drop-winner rule) keeps its fav x EXACTLY...
    assert.strictEqual(ra.x, 100);
    // ...remembered widths render EXACTLY for every pin...
    assert.deepStrictEqual([ra.width, rb.width, rc.width], [400, 500, 600]);
    // ...and both seams are a FULL innerGap, never 0 and never 9.
    assert.strictEqual(rb.x - (ra.x + ra.width), 18);
    assert.strictEqual(rc.x - (rb.x + rb.width), 18);
    // No overlaps anywhere.
    assert.ok(rb.x >= ra.x + ra.width && rc.x >= rb.x + rb.width);
});

test('reposition v0.749: pin-to-pin seam is full even when the anchor is not first', () => {
    // Drop winner B anchors the pan at its fav x; A and C pack around it,
    // each keeping its remembered width and a full seam to both sides.
    const wa = { x: 0, y: 0, width: 1920, height: 1040 };
    const res = computeRepositionLayout({
        winKeys: ['A', 'B', 'C'], workArea: wa, innerGap: 18, minWidth: 120,
        pinsByKey: {
            A: { x: 100, y: 0, width: 400, height: 1040 },
            B: { x: 600, y: 0, width: 500, height: 1040 },
            C: { x: 1200, y: 0, width: 600, height: 1040 },
        },
        dropWinnerKey: 'B',
    });
    assert.ok(res);
    assert.strictEqual(rectOf(res, 'B').x, 600); // anchor frame EXACT
    assert.strictEqual(rectOf(res, 'A').width, 400);
    assert.strictEqual(rectOf(res, 'C').width, 600);
    assert.strictEqual(rectOf(res, 'B').x - (rectOf(res, 'A').x + 400), 18);
    assert.strictEqual(rectOf(res, 'C').x - (600 + 500), 18);
});

test('reposition v0.749: a pin flush at the work-area edge stays flush, no phantom pad', () => {
    // The remembered frame touching wa.x contributes NO left padding — the
    // cell starts AT the edge and the frame lands flush, seam only inward.
    const wa = { x: 1938, y: 60, width: 1884, height: 1002 };
    const res = computeRepositionLayout({
        winKeys: ['P', 'Q'], workArea: wa, innerGap: 18, minWidth: 120,
        pinsByKey: {
            P: { x: 1938, y: 60, width: 469, height: 1002 }, // live Home rect
            Q: { x: 2407, y: 60, width: 974, height: 1002 }, // live OC rect (flush — the bug)
        },
    });
    assert.ok(res);
    const rp = rectOf(res, 'P'), rq = rectOf(res, 'Q');
    assert.deepStrictEqual(rp, { x: 1938, y: 60, width: 469, height: 1002 }); // anchor, exact
    assert.strictEqual(rq.width, 974);
    assert.strictEqual(rq.x - (1938 + 469), 18); // was 0 (flush) pre-v0.749
});

test('reposition: realized widths are un-padded — kept width survives repeated runs (v0.725)', () => {
    // The realistic feedback: a neighbour's cell lands at 881 with innerGap
    // 18, realizing frame (890, 292) — 9px padding on both inner edges. The
    // reposition must reconstruct cell 310 from that frame (keptCellWidth),
    // so the applied frame stays 292. Feeding the RAW frame width as the cell
    // width would plan 292 and apply 274 — shaving 18px off EVERY reposition
    // run (the shrink feedback loop computeScrollLayout fixed in v0.698).
    const opts = {
        winKeys: ['w0', 'w1'],
        pinnedKey: 'w1',
        pinnedRect: { x: 1200, y: 0, width: 600, height: 1040 },
        innerGap: 18,
    };
    let res = reposition(Object.assign({}, opts, {
        realizedByKey: { w0: { x: 909, y: 0, width: 292, height: 1040 } },
    }));
    // v0.749: the pin's cell carries its seam, so w0's frame sits 18px full
    // seam left of the pin frame: (890, 292), pin frame still exact at 1200.
    assert.deepStrictEqual(rectOf(res, 'w0'), { x: 890, y: 0, width: 292, height: 1040 });
    // Feed the applied rect back: the second run must be a fixed point.
    res = reposition(Object.assign({}, opts, {
        realizedByKey: { w0: rectOf(res, 'w0') },
    }));
    assert.deepStrictEqual(rectOf(res, 'w0'), { x: 890, y: 0, width: 292, height: 1040 });
});

test('reposition: un-padded kept width overhangs as a sliver, not a squeeze (v0.725)', () => {
    // Neighbour cell 700 realized as frame 682 (gap 18). Against only 400px
    // of left space the kept cell must OVERHANG: rect (-309, 700) still
    // intersects the view, so it stays placed, applies at (-300, 682) — a
    // FULL 18px seam to the pin frame at 400 — and is reported crossing; the
    // engine minimizes it and ghosts the visible sliver. It is never squeezed
    // into the side, never parked.
    const res = reposition({
        winKeys: ['w0', 'w1'],
        pinnedKey: 'w1',
        pinnedRect: { x: 400, y: 0, width: 600, height: 1040 },
        innerGap: 18,
        realizedByKey: { w0: { x: 100, y: 0, width: 682, height: 1040 } },
    });
    assert.deepStrictEqual(res.offscreenKeys, []);
    assert.deepStrictEqual(res.crossingKeys, ['w0']);
    assert.deepStrictEqual(rectOf(res, 'w0'), { x: -300, y: 0, width: 682, height: 1040 });
});

test('reposition: unusable input declines with null', () => {
    const base = {
        winKeys: ['w0', 'w1'],
        pinnedKey: 'w0',
        pinnedRect: { x: 100, y: 0, width: 400, height: 1040 },
    };
    assert.strictEqual(reposition(Object.assign({}, base, { pinnedKey: null })), null);
    assert.strictEqual(reposition(Object.assign({}, base, { pinnedKey: 'nope' })), null);
    assert.strictEqual(reposition(Object.assign({}, base, { winKeys: [] })), null);
    assert.strictEqual(reposition(Object.assign({}, base, { workArea: null })), null);
    assert.strictEqual(reposition(Object.assign({}, base, { pinnedRect: { x: 0, y: 0, width: 0, height: 100 } })), null);
    assert.strictEqual(reposition(Object.assign({}, base, { pinnedRect: null })), null);
});

// v0.734: MULTI-PIN — every validated remembered position is honoured at
// once; a memory that does not hold the window fully inside the work area
// is CORRUPT and ignored (caller evicts it).
test('reposition v0.745: MULTIPLE pins pack contiguous — slides, no interior gaps', () => {
    const res = reposition({
        winKeys: ['w0', 'w1', 'w2', 'w3'],
        pinsByKey: {
            w1: { x: 400, y: 0, width: 600, height: 1040 },
            w2: { x: 1100, y: 0, width: 600, height: 1040 },
        },
    });
    assert.ok(res);
    // The anchor (first valid pin) holds its fav x; the pack slides w2 LEFT
    // to abut — its remembered 100px gap was an interior GAP and the gap
    // rule kills it (v0.745: a gap is never allowed in the scrolling tile).
    assert.deepStrictEqual(rectOf(res, 'w1'), { x: 400, y: 0, width: 600, height: 1040 });
    assert.deepStrictEqual(rectOf(res, 'w2'), { x: 1000, y: 0, width: 600, height: 1040 });
    assert.ok(res.pinSlides.some((s) => s.startsWith('w2:')), `slide reported: ${res.pinSlides}`);
    // Runs fill their remembered space flush; the strip is CONTIGUOUS —
    // no wallpaper between cells (leftover, if any, is past the strip END).
    assert.deepStrictEqual(rectOf(res, 'w0'), { x: 0, y: 0, width: 400, height: 1040 });
    assert.deepStrictEqual(rectOf(res, 'w3'), { x: 1600, y: 0, width: 220, height: 1040 });
    assert.strictEqual(rectOf(res, 'w0').x + rectOf(res, 'w0').width, 400);
    assert.strictEqual(rectOf(res, 'w1').x + rectOf(res, 'w1').width, 1000);
    assert.strictEqual(rectOf(res, 'w2').x + rectOf(res, 'w2').width, 1600);
    assert.deepStrictEqual(res.pinParks, []);
    assert.deepStrictEqual(res.crossingKeys, []);
    assert.deepStrictEqual(res.offscreenKeys, []);
});

test('reposition v0.734: a pin that hangs the work area is CORRUPT — ignored', () => {
    // Only pin corrupt -> no valid pins -> decline with null (scroll path).
    assert.strictEqual(reposition({
        winKeys: ['w0', 'w1'],
        pinsByKey: { w1: { x: 1600, y: 0, width: 600, height: 1040 } }, // 2200 > 1920
    }), null);
    // Mixed: the corrupt entry degrades to a normal (unpinned) run member.
    const res = reposition({
        winKeys: ['w0', 'w1'],
        pinsByKey: {
            w0: { x: 0, y: 0, width: 600, height: 1040 },
            w1: { x: 1600, y: 0, width: 600, height: 1040 }, // corrupt
        },
    });
    assert.ok(res);
    assert.deepStrictEqual(rectOf(res, 'w0'), { x: 0, y: 0, width: 600, height: 1040 });
    assert.deepStrictEqual(rectOf(res, 'w1'), { x: 600, y: 0, width: 1320, height: 1040 });
    assert.deepStrictEqual(res.crossingKeys, []);
    assert.deepStrictEqual(res.offscreenKeys, []);
});

test('reposition v0.745: screen-order inversion — pack wins, the outcast parks with a flush lane', () => {
    // Strip order w0 < w1 < w2 but w0 sits RIGHT of w2 on screen. v0.734
    // honoured both favs absolute and filled the visible gap (a wallpaper
    // seam at the band edges); v0.745 packs STRIP order contiguous anchored
    // at the first pin: w1 fills right (crossing sliver), and w2 — no room
    // in the pack — PARKS: collapsed cell, fav frame kept, ghost lane flush
    // at the strip's left end.
    const res = reposition({
        winKeys: ['w0', 'w1', 'w2'],
        pinsByKey: {
            w0: { x: 1200, y: 0, width: 400, height: 1040 },
            w2: { x: 200, y: 0, width: 400, height: 1040 },
        },
    });
    assert.ok(res);
    assert.deepStrictEqual(rectOf(res, 'w0'), { x: 1200, y: 0, width: 400, height: 1040 });
    assert.deepStrictEqual(rectOf(res, 'w1'), { x: 1600, y: 0, width: 600, height: 1040 });
    assert.deepStrictEqual(res.crossingKeys, ['w1']);
    // The outcast parks: frame stays its fav rect, cell collapses.
    assert.deepStrictEqual(rectOf(res, 'w2'), { x: 200, y: 0, width: 400, height: 1040 });
    assert.deepStrictEqual(res.offscreenKeys, ['w2']);
    assert.deepStrictEqual(res.collapsedKeys, ['w2']);
    // The lane sits flush BEFORE the strip start (one lane per side; the
    // survivors keep their contiguous pack).
    const lane = res.ghostLaneByKey['w2'];
    assert.ok(lane, `lane emitted: ${JSON.stringify(res.ghostLaneByKey)}`);
    assert.strictEqual(lane.x + lane.width, 1200); // flush against w0's left edge
});

test('reposition v0.745: a run past the band parks collapsed (copy, not own slot)', () => {
    const res = reposition({
        winKeys: ['w0', 'w1', 'w2', 'w3', 'w4'],
        pinsByKey: { w0: { x: 1000, y: 0, width: 800, height: 1040 } },
    });
    assert.ok(res);
    assert.deepStrictEqual(rectOf(res, 'w0'), { x: 1000, y: 0, width: 800, height: 1040 });
    // 120px of leftover split to minW=40 cells: w4's cell lands fully past
    // the right edge -> PARKS and collapses (v0.745): its frame copies the
    // nearest surviving neighbour (the old "own slot past the edge" parked
    // an invisible window nobody could click).
    assert.ok(res.offscreenKeys.includes('w4'));
    assert.deepStrictEqual(res.crossingKeys, []);
    assert.deepStrictEqual(res.collapsedKeys, ['w4']);
    assert.deepStrictEqual(rectOf(res, 'w4'), rectOf(res, 'w3'));
    // The lane would dangle past the band's monitor -> skipped; the engine
    // falls back to its edge sliver for the ghost.
    assert.strictEqual(Object.keys(res.ghostLaneByKey).length, 0);
});

// v0.735 -> v0.745: PIN CONFLICT RESOLUTION — overlapping/inverted favs
// never stack and never leave gaps: the pack (strip order, anchor = drop
// winner else first pin) holds the anchor exact and SLIDES the others to
// abut; cells with no room at all PARK (collapse + lane, v0.745).
test('reposition v0.735: overlapping pins slide to abut (right)', () => {
    const res = reposition({
        winKeys: ['w0', 'w1'],
        pinsByKey: {
            w0: { x: 0, y: 0, width: 600, height: 1040 },
            w1: { x: 500, y: 0, width: 600, height: 1040 }, // 1100 total fits
        },
    });
    assert.ok(res);
    assert.deepStrictEqual(res.pinParks, []);
    assert.deepStrictEqual(rectOf(res, 'w0'), { x: 0, y: 0, width: 600, height: 1040 });
    assert.deepStrictEqual(rectOf(res, 'w1'), { x: 600, y: 0, width: 600, height: 1040 });
});

test('reposition v0.745: a fav left of its blocker — the pack packs in strip order (slides right)', () => {
    const res = reposition({
        winKeys: ['w0', 'w1'],
        pinsByKey: {
            w0: { x: 800, y: 0, width: 400, height: 1040 },
            w1: { x: 700, y: 0, width: 300, height: 1040 },
        },
    });
    assert.ok(res);
    assert.deepStrictEqual(res.pinParks, []);
    // Strip order is w0 < w1, so the pack puts w1 right of w0 — the fav is
    // a PAN hint, never an absolute placement (v0.745).
    assert.deepStrictEqual(rectOf(res, 'w0'), { x: 800, y: 0, width: 400, height: 1040 });
    assert.deepStrictEqual(rectOf(res, 'w1'), { x: 1200, y: 0, width: 300, height: 1040 });
    assert.ok(res.pinSlides.some((s) => s.startsWith('w1:')), `slide reported: ${res.pinSlides}`);
});

test('reposition v0.745: over-constrained favs abut, the overflow crosses — no stacks', () => {
    // Over-constrained like the live 5/7/4 case: the three favs cannot all
    // keep their absolute spots. v0.745: the pack keeps them in strip order
    // contiguous (each remembered width EXACT, fav x only a hint), and the
    // one that runs past the band becomes a crossing sliver — with the live
    // engine's monitor mirror it would hang (633px stay on the monitor) or
    // park+collapse if it were not hangable. Without the mirror (here) it
    // stays a placed crossing.
    const res = reposition({
        winKeys: ['w5', 'w7', 'w4'],
        pinsByKey: {
            w5: { x: 0, y: 0, width: 489, height: 1040 },
            w7: { x: 499, y: 0, width: 798, height: 1040 },
            w4: { x: 919, y: 0, width: 965, height: 1040 }, // over-constrained
        },
    });
    assert.ok(res);
    assert.deepStrictEqual(res.pinParks, []);
    assert.deepStrictEqual(res.collapsedKeys, []);
    // Contiguous: w5 keeps its fav x, w7 abuts it (its 10px fav gap was an
    // interior gap and is gone), w4 follows at full remembered width.
    assert.deepStrictEqual(rectOf(res, 'w5'), { x: 0, y: 0, width: 489, height: 1040 });
    assert.deepStrictEqual(rectOf(res, 'w7'), { x: 489, y: 0, width: 798, height: 1040 });
    assert.deepStrictEqual(rectOf(res, 'w4'), { x: 1287, y: 0, width: 965, height: 1040 });
    assert.ok(res.pinSlides.some((s) => s.startsWith('w7:')));
    assert.deepStrictEqual(res.crossingKeys, ['w4']);
    assert.deepStrictEqual(res.offscreenKeys, []);
});

// v0.736 -> v0.745: THE DROP WINS — the most recent drop (dropWinnerKey)
// is the pack ANCHOR: its fav x and width hold exactly; every other fav is
// a hint that slides with the pan (or parks collapsed if it has no room).
test('reposition v0.736: drop-winner holds exact, the strip-earlier pin takes its pack slot', () => {
    const res = reposition({
        winKeys: ['wA', 'wB'],
        pinsByKey: {
            wA: { x: 0, y: 0, width: 600, height: 1040 },
            wB: { x: 300, y: 0, width: 600, height: 1040 }, // the drop
        },
        dropWinnerKey: 'wB',
    });
    assert.ok(res);
    assert.deepStrictEqual(res.pinParks, []);
    assert.deepStrictEqual(rectOf(res, 'wB'), { x: 300, y: 0, width: 600, height: 1040 });
    // Strip order: wA BEFORE wB -> its packed cell reaches 300px past the
    // left edge: kept placed as a crossing sliver (no monitor mirror here).
    // The live engine decides: hangable stays a live hang, else it parks
    // collapsed with a ghost lane flush at the strip's left end (600px
    // fully out: not hangable -> parks there).
    assert.deepStrictEqual(rectOf(res, 'wA'), { x: -300, y: 0, width: 600, height: 1040 });
    assert.deepStrictEqual(res.crossingKeys, ['wA']);
    assert.ok(res.pinSlides.some((s) => s.startsWith('wA:')), `slide reported: ${res.pinSlides}`);
});

test('reposition v0.745: winner flips the pack — the outcast parks collapsed with a flush lane', () => {
    const pins = {
        wA: { x: 400, y: 0, width: 1200, height: 1040 },
        wB: { x: 0, y: 0, width: 1000, height: 1040 }, // 2200 total: one must park
    };
    const r1 = reposition({ winKeys: ['wA', 'wB'], pinsByKey: pins, dropWinnerKey: 'wB' });
    assert.ok(r1);
    assert.deepStrictEqual(rectOf(r1, 'wB'), { x: 0, y: 0, width: 1000, height: 1040 });
    assert.deepStrictEqual(r1.pinParks, ['wA']);
    assert.deepStrictEqual(r1.collapsedKeys, ['wA']);
    assert.deepStrictEqual(r1.crossingKeys, []);
    assert.deepStrictEqual(r1.offscreenKeys, ['wA']);
    // Parked pin: frame stays its FAV rect (honest geometry for the restore),
    // its cell collapses, and the ghost lane lands FLUSH after the strip end.
    assert.deepStrictEqual(rectOf(r1, 'wA'), { x: 400, y: 0, width: 1200, height: 1040 });
    const laneA = r1.ghostLaneByKey['wA'];
    assert.ok(laneA, `lane emitted: ${JSON.stringify(r1.ghostLaneByKey)}`);
    assert.strictEqual(laneA.x, 1000);
    // Winner wA: the pack keeps wA exact, wB's cell falls fully past the
    // right edge -> crossing here (no monitor mirror; the live engine's
    // mirror makes it park+collapse since only 320px stay on the monitor).
    const r2 = reposition({ winKeys: ['wA', 'wB'], pinsByKey: pins, dropWinnerKey: 'wA' });
    assert.ok(r2);
    assert.deepStrictEqual(rectOf(r2, 'wA'), { x: 400, y: 0, width: 1200, height: 1040 });
    assert.deepStrictEqual(r2.pinParks, []);
    assert.deepStrictEqual(rectOf(r2, 'wB'), { x: 1600, y: 0, width: 1000, height: 1040 });
    assert.deepStrictEqual(r2.crossingKeys, ['wB']);
});

// v0.745 LIVE SHAPE: activate a parked/crossing window while another one
// must park — the survivors keep their exact rects (zero motion), the
// outcast collapses, and its ghost lane sits FLUSH at the strip end so the
// wallpaper is only visible PAST the strip end, never inside the strip
// (the 2026-12-18 "gap right of OC-Read" hole, nailed).
test('reposition v0.745: the live activate-repack — survivors unmoved, lane flush at the strip end', () => {
    const wa = { x: 1938, y: 60, width: 1884, height: 1002 }; // mon1 minus panel
    const res = computeRepositionLayout({
        winKeys: ['6', '5', '1'],
        workArea: wa, innerGap: 18, minWidth: 120,
        widthOverrides: { 1: 1149, 6: 629, 5: 725 },
        pinsByKey: { '6': { x: 1938, y: 60, width: 629, height: 1002 } },
        dropWinnerKey: '6',
        monitor: { x: 1920, y: 0, width: 1920, height: 1080, right: 3840, bottom: 1080 },
        monitors: [{ x: 0, y: 0, width: 1920, height: 1080 }, { x: 1920, y: 0, width: 1920, height: 1080 }],
        ghostSliverPx: 72,
    });
    assert.ok(res);
    // Nemo (drop winner) holds its exact planned frame; OC shifts 9px right
    // so the pin↔neighbour seam is a FULL innerGap (v0.749).
    assert.deepStrictEqual(res.rectByKey['6'], { x: 1938, y: 60, width: 629, height: 1002 });
    assert.deepStrictEqual(res.rectByKey['5'], { x: 2585, y: 60, width: 707, height: 1002 });
    // Brave (1149 wide at 3292): only 548px would stay on mon1 — not
    // hangable -> parks; its frame copies the surviving neighbour.
    assert.deepStrictEqual(res.rectByKey['1'], res.rectByKey['5']);
    assert.deepStrictEqual(res.offscreenKeys, ['1']);
    assert.deepStrictEqual(res.crossingKeys, []);
    assert.deepStrictEqual(res.collapsedKeys, ['1']);
    // The ghost lane sits a half-gap PAST OC's cell edge (v0.757: the lane
    // carries its own seam offset), so the gap from OC's frame (ends 3292)
    // to the lane (starts 3310) is a FULL innerGap. Fully on mon1, no
    // survivor overlap.
    const lane = res.ghostLaneByKey['1'];
    assert.ok(lane, 'lane emitted for the collapsed slot');
    assert.strictEqual(lane.y, 60);
    assert.strictEqual(lane.height, 1002);
    assert.ok(lane.x >= res.rectByKey['5'].x + res.rectByKey['5'].width);
    assert.ok(lane.x + lane.width <= 3840);
    assert.strictEqual(lane.x, 3310);
    assert.strictEqual(lane.width, 72); // gap-free, exactly ghostSliverPx (v0.750)
});

test('reposition v0.745: a hangable crossing survives the pack (no collapse, no lane)', () => {
    // Same live strip, Brave only 900 wide: cell 3301..4201 realizes the
    // frame 3310..4192 — 530px stays on mon1 (> half) and it touches no
    // neighbour -> live hang, cell stays in the width budget.
    const wa = { x: 1938, y: 60, width: 1884, height: 1002 };
    const res = computeRepositionLayout({
        winKeys: ['6', '5', '1'],
        workArea: wa, innerGap: 18, minWidth: 120,
        widthOverrides: { 1: 900, 6: 629, 5: 725 },
        pinsByKey: { '6': { x: 1938, y: 60, width: 629, height: 1002 } },
        dropWinnerKey: '6',
        monitor: { x: 1920, y: 0, width: 1920, height: 1080, right: 3840, bottom: 1080 },
        monitors: [{ x: 0, y: 0, width: 1920, height: 1080 }, { x: 1920, y: 0, width: 1920, height: 1080 }],
        ghostSliverPx: 72,
    });
    assert.ok(res);
    assert.deepStrictEqual(res.crossingKeys, ['1']);
    assert.deepStrictEqual(res.offscreenKeys, []);
    assert.deepStrictEqual(res.collapsedKeys, []);
    assert.strictEqual(Object.keys(res.ghostLaneByKey).length, 0);
    assert.deepStrictEqual(res.rectByKey['1'], { x: 3310, y: 60, width: 882, height: 1002 });
});

// v0.738 -> v0.745: PHYSICAL MONITOR BOUNDS. A cell whose on-monitor slice
// is under half its width CANNOT live-hang — with the engine's monitor
// mirror it PARKS and collapses (frame copies the surviving neighbour,
// ghost lane flush at the strip end; content past the physical edge is
// unreachable, so no own-slot parking). Without the mirror the planner
// stays conservative: the overhang remains a placed crossing and the
// engine decides hang-vs-minimize itself.
test('reposition v0.745: monitor mirror — a run window that cannot half-fit past the edge parks collapsed', () => {
    const wa = { x: 0, y: 0, width: 1000, height: 1040 };
    const mon = { x: 0, y: 0, width: 1060, height: 1040, right: 1060, bottom: 1040 };
    const mons = [{ x: 0, y: 0, width: 1060, height: 1040 }];
    const r1 = computeRepositionLayout({
        winKeys: ['wA', 'wB'], workArea: wa, innerGap: 0, minWidth: 40,
        pinsByKey: { wA: { x: 800, y: 0, width: 150, height: 1040 } },
        realizedByKey: { wB: { x: 100, y: 0, width: 400, height: 1040 } },
        monitor: mon, monitors: mons,
    });
    assert.ok(r1);
    // wB's 50..110px monitor slice cannot hang -> parks and collapses.
    assert.ok(r1.offscreenKeys.indexOf('wB') >= 0, 'wB parks — its thin monitor slice cannot hang');
    assert.deepStrictEqual(r1.crossingKeys, []);
    assert.deepStrictEqual(r1.collapsedKeys, ['wB']);
    assert.deepStrictEqual(rectOf(r1, 'wB'), rectOf(r1, 'wA')); // neighbour copy
    const lane = r1.ghostLaneByKey['wB'];
    assert.ok(lane, 'lane flush at the strip end');
    assert.strictEqual(lane.x, 950);
    assert.ok(lane.x + lane.width <= 1060); // fully on the monitor
    // Legacy (no monitor mirror): wB stays placed as a crossing sliver.
    const r2 = computeRepositionLayout({
        winKeys: ['wA', 'wB'], workArea: wa, innerGap: 0, minWidth: 40,
        pinsByKey: { wA: { x: 800, y: 0, width: 150, height: 1040 } },
        realizedByKey: { wB: { x: 100, y: 0, width: 400, height: 1040 } },
    });
    assert.ok(r2);
    assert.strictEqual(r2.offscreenKeys.indexOf('wB'), -1);
    assert.ok(r2.crossingKeys.indexOf('wB') >= 0);
    // A window that DOES half-fit past the view edge stays placed (live-hang).
    const r3 = computeRepositionLayout({
        winKeys: ['wA', 'wB'], workArea: wa, innerGap: 0, minWidth: 40,
        pinsByKey: { wA: { x: 400, y: 0, width: 150, height: 1040 } },
        realizedByKey: { wB: { x: 100, y: 0, width: 600, height: 1040 } },
        monitor: mon, monitors: mons,
    });
    assert.ok(r3);
    assert.strictEqual(r3.offscreenKeys.indexOf('wB'), -1);
    assert.strictEqual(rectOf(r3, 'wB').x, 550);
    assert.ok(r3.crossingKeys.indexOf('wB') >= 0, 'the 950..1150 spill past the view edge stays a hangable crossing');
    assert.strictEqual(Object.keys(r3.ghostLaneByKey).length, 0);
});

// ---------------------------------------------------------------------------
// v0.746: the live "dropped window frozen" regression (2026-12-18)
// ---------------------------------------------------------------------------
// The pack loop solves the pan offset over the PACK-LOOP parkSet, but the
// placement loop parks MORE windows afterwards (extraPark: cells straddling
// a view edge that cannot live-hang). The collapse pass must re-solve the
// offset over the FINAL park-zeroed cum — with the stale offset every
// survivor slides left and the feasible-slide clamp pins the anchor at the
// view's left edge: the user drops OC-Read at 2327 and it "freezes" at
// 1938 while the parked neighbour's frame/ghost lands ON the drop x.
// Replay of the exact live inputs (strip [Nemo=4, OC=5, Brave=1], OC dropped
// as the winner at 2327/1979/2312, Nemo's cell straddling the view-left edge
// -> extraPark): the anchor keeps its fav x exactly, every time.

function liveDrop746(pinX) {
    return computeRepositionLayout({
        winKeys: ['4', '5', '1'],
        workArea: { x: 1938, y: 60, width: 1884, height: 1002 }, // mon1 minus panel
        innerGap: 18, minWidth: 120,
        widthOverrides: { 1: 1386, 4: 656, 5: 728 },
        pinsByKey: { '5': { x: pinX, y: 58, width: 710, height: 994 } },
        dropWinnerKey: '5',
        monitor: { x: 1920, y: 0, width: 1920, height: 1080, right: 3840, bottom: 1080 },
        monitors: [{ x: 0, y: 0, width: 1920, height: 1080 }, { x: 1920, y: 0, width: 1920, height: 1080 }],
        ghostSliverPx: 72,
    });
}

test('reposition v0.746: ANCHOR RE-SOLVE — the dropped window keeps its fav x, never freezes at the view-left edge', () => {
    // The three drops from the live bug report (17:11:40/53/58). Pre-v0.746
    // ALL THREE put OC at 1938 (the clamp floor) no matter where it landed.
    const cases = [
        { pinX: 2327, braveX: 3055, laneX: 2237, laneW: 72 },
        { pinX: 1979, braveX: 2707, laneX: 1920, laneW: 41 }, // clamped lane — see the next test
        { pinX: 2312, braveX: 3040, laneX: 2222, laneW: 72 },
    ];
    for (const c of cases) {
        const res = liveDrop746(c.pinX);
        assert.ok(res, `plan exists for drop@${c.pinX}`);
        // The anchor keeps its fav rect EXACTLY (v0.749: the pin's CELL is
        // wider by its seam share, but the FRAME lands on fav x).
        assert.deepStrictEqual(rectOf(res, '5'),
            { x: c.pinX, y: 58, width: 710, height: 994 },
            `drop@${c.pinX}: the anchor must NOT drift (pre-v0.746 it froze at 1938)`);
        assert.deepStrictEqual(res.pinSlides, [], `drop@${c.pinX}: no slide — the anchor is honoured`);
        // Nemo parks collapsed; its hidden frame stays the neighbour copy.
        assert.deepStrictEqual(res.collapsedKeys, ['4']);
        assert.deepStrictEqual(res.offscreenKeys, ['4']);
        assert.deepStrictEqual(rectOf(res, '4'), rectOf(res, '5'));
        // Brave (1386 wide) keeps the majority-on-its-monitor hang past the edge.
        assert.deepStrictEqual(res.crossingKeys, ['1']);
        assert.strictEqual(rectOf(res, '1').x, c.braveX);
        assert.strictEqual(rectOf(res, '1').width, 1368);
        // The ghost lane marks the collapsed cell, fully on the monitor.
        const lane = res.ghostLaneByKey['4'];
        assert.ok(lane, `drop@${c.pinX}: lane emitted for the collapsed slot`);
        assert.strictEqual(lane.x, c.laneX);
        assert.strictEqual(lane.width, c.laneW);
        assert.strictEqual(lane.y, 60);
        assert.strictEqual(lane.height, 1002);
        assert.ok(lane.x >= 1920 && lane.x + lane.width <= 3840, 'the lane never dangles off the monitor');
    }
});

test('reposition v0.746: LANE CLAMP — an edge-pinned anchor still gets an on-monitor ghost lane', () => {
    // Drop@1979: OC sits 41px from the view-left edge, so Nemo's natural
    // 72px left lane (1889..1961 — v0.757: a half-gap past the anchor's cell,
    // a FULL innerGap from OC's frame) dangles 31px past the monitor edge.
    // Pre-v0.746 laneOK rejected it entirely and the engine fell back to a
    // frame-based ghost AT THE ANCHOR'S POSITION (the "ghost overlaps OC"
    // complaint). v0.746 clamps the lane into the monitor band: the marker
    // stays visible and clickable on the on-band part of its true spot.
    const res = liveDrop746(1979);
    const lane = res.ghostLaneByKey['4'];
    assert.ok(lane, 'the dangling lane clamps instead of vanishing');
    assert.deepStrictEqual(lane, { x: 1920, y: 60, width: 41, height: 1002 });
    // The clamp only ever shrinks the lane INTO the band — it never grows
    // past the anchor and never covers a survivor. (A lane that is FULLY
    // off the band clamps to zero width and laneOK still rejects it — the
    // v0.745 "no room at the strip end" behavior stands, see the v0.745
    // scroll tests and the parkMode-ignored reposition test.)
    assert.ok(lane.x + lane.width <= rectOf(res, '5').x);
});

test('clampPinRect: shrinks overhang, keeps position inside the area', () => {
    assert.deepStrictEqual(clampPinRect({ x: -50, y: 10, width: 200, height: 100 }, WA),
        { x: 0, y: 10, width: 200, height: 100 });
    assert.deepStrictEqual(clampPinRect({ x: 1900, y: 10, width: 200, height: 100 }, WA),
        { x: 1720, y: 10, width: 200, height: 100 });
    // Over-sized in both axes: fills the work area, so (10,10) is not feasible.
    assert.deepStrictEqual(clampPinRect({ x: 10, y: 10, width: 5000, height: 5000 }, WA),
        { x: 0, y: 0, width: 1920, height: 1040 });
    assert.strictEqual(clampPinRect(null, WA), null);
    assert.strictEqual(clampPinRect({ x: 0, y: 0, width: 0, height: 0 }, WA), null);
});

// ---------------------------------------------------------------------------
// v0.727: clampRectExact + reposition parkMode/anchorRect
// ---------------------------------------------------------------------------

test('clampRectExact: inside the area is exact, overhang is clamped', () => {
    const a = clampRectExact({ x: 500, y: 100, width: 600, height: 800 }, WA);
    assert.ok(a);
    assert.strictEqual(a.exact, true);
    assert.deepStrictEqual(a.clamped, { x: 500, y: 100, width: 600, height: 800 });
    const b = clampRectExact({ x: 1500, y: 100, width: 600, height: 800 }, WA);
    assert.ok(b);
    assert.strictEqual(b.exact, false);
    assert.deepStrictEqual(b.clamped, { x: 1320, y: 100, width: 600, height: 800 });
    assert.strictEqual(clampRectExact(null, WA), null);
    assert.strictEqual(clampRectExact({ x: 0, y: 0, width: 0, height: 5 }, WA), null);
});

// v0.727 -> v0.745: parkMode and anchorRect are RETIRED inputs — the planner
// no longer reads them. Parking is always pack-collapse (collapsed cell +
// frame copy of the surviving neighbour + a ghost lane flush at the strip
// end when one fits on-screen), and overhanging memories are plain pins.
// The legacy pinnedKey/pinnedRect entry still works (clamped on entry).
test('reposition v0.745: parkMode ignored — parked windows collapse with a neighbour copy', () => {
    const base = {
        winKeys: ['w0', 'w1'],
        pinnedKey: 'w0',
        pinnedRect: { x: 1620, y: 0, width: 300, height: 1040 },
    };
    const res = reposition(Object.assign({}, base, { parkMode: 'keep' }));
    assert.ok(res);
    assert.deepStrictEqual(rectOf(res, 'w0'), { x: 1620, y: 0, width: 300, height: 1040 });
    // w1 has no room (w0 flush at the right edge): it parks COLLAPSED, frame
    // copies the surviving neighbour — the old "own slot past the band"
    // parked an invisible window nobody could click.
    assert.deepStrictEqual(res.offscreenKeys, ['w1']);
    assert.deepStrictEqual(res.collapsedKeys, ['w1']);
    assert.deepStrictEqual(rectOf(res, 'w1'), rectOf(res, 'w0')); // copy, not own slot
    // The lane would dangle past the band edge (no monitor mirror given) —
    // skipped; the engine falls back to its edge sliver for the ghost.
    assert.strictEqual(Object.keys(res.ghostLaneByKey).length, 0);
    // parkMode is IGNORED: the result is identical without it.
    const same = reposition(base);
    assert.deepStrictEqual(same.rectByKey, res.rectByKey);
    assert.deepStrictEqual(same.offscreenKeys, res.offscreenKeys);
    assert.deepStrictEqual(same.collapsedKeys, res.collapsedKeys);
});

test('reposition v0.745: anchorRect ignored — the clamped pin drives the plan', () => {
    // Fully off-view remembered coords clamp INTO the band edge on entry
    // (clampPinRect), and the pack flanks that pin. anchorRect changes
    // nothing: the same plan comes out with or without it.
    const base = {
        winKeys: ['w0', 'w1', 'w2'],
        pinnedKey: 'w0',
        pinnedRect: { x: 2000, y: 0, width: 300, height: 1040 }, // clamped -> 1620
    };
    const res = reposition(Object.assign({}, base, {
        anchorRect: { x: 2000, y: 0, width: 300, height: 1040 },
        parkMode: 'keep',
    }));
    assert.ok(res);
    assert.deepStrictEqual(rectOf(res, 'w0'), { x: 1620, y: 0, width: 300, height: 1040 });
    assert.deepStrictEqual(res.offscreenKeys, ['w1', 'w2']);
    assert.deepStrictEqual(res.collapsedKeys, ['w1', 'w2']);
    assert.deepStrictEqual(rectOf(res, 'w1'), rectOf(res, 'w0'));
    assert.deepStrictEqual(rectOf(res, 'w2'), rectOf(res, 'w0'));
    assert.strictEqual(Object.keys(res.ghostLaneByKey).length, 0); // no room past the band
    const noAnchor = reposition(base);
    assert.deepStrictEqual(noAnchor.rectByKey, res.rectByKey);
    assert.deepStrictEqual(noAnchor.offscreenKeys, res.offscreenKeys);
});

// ---------------- v0.730: click-activation hit-test helpers ----------------

test('click hit-test: a live-hang sliver point resolves to the hanging window', () => {
    // rects are the frame rects CLIPPED to the clickable area (engine does
    // this via getUsableScreenArea): mon1 usable x=1920..3840 y=80..1080.
    // key 7 hangs past work-area viewR=3822 but stays live to x=3840.
    const rects = {
        '7': { x: 3003, y: 80, width: 837, height: 1000 }, // clipped sliver is clickable
        '5': { x: 1938, y: 80, width: 1047, height: 1000 }, // whole
    };
    assert.strictEqual(keyAtPoint(rects, 3810, 500), '7'); // the visible slice
    assert.strictEqual(keyAtPoint(rects, 2500, 500), '5');
    assert.strictEqual(keyAtPoint(rects, 3842, 500), null); // off the clipped rect
    assert.strictEqual(keyAtPoint(rects, 1800, 500), null); // before the frame
    assert.strictEqual(keyAtPoint(rects, 2500, 40), null);  // above, in the panel
});

test('click hit-test: overlapping rects resolve to the smallest area, then key order', () => {
    const rects = {
        '3': { x: 2767, y: 58, width: 1055, height: 1004 },
        '9': { x: 3600, y: 300, width: 200, height: 200 },
    };
    assert.strictEqual(keyAtPoint(rects, 3700, 400), '9');
    const ties = { 'a': { x: 0, y: 0, width: 100, height: 100 }, 'b': { x: 0, y: 0, width: 100, height: 100 } };
    assert.strictEqual(keyAtPoint(ties, 50, 50), 'a');
});

test('click hit-test: malformed/empty rect maps never match', () => {
    const rects = { '1': null, '2': { x: 0, y: 0, width: 0, height: 10 }, '3': { x: NaN, y: 0, width: 5, height: 5 } };
    assert.strictEqual(keyAtPoint(rects, 0, 0), null);
    assert.strictEqual(keyAtPoint(null, 0, 0), null);
    assert.strictEqual(keyAtPoint({ '4': { x: 0, y: 0, width: 10, height: 10 } }, NaN, 5), null);
});

test('fully-visible predicate: inside with tolerance; hanging or short is not fully inside', () => {
    const wa = { x: 1938, y: 58, width: 1884, height: 1004 }; // viewL..viewR=3822
    assert.strictEqual(rectFullyInWorkArea({ x: 2032, y: 58, width: 1029, height: 1004 }, wa), true);
    assert.strictEqual(rectFullyInWorkArea({ x: 1936, y: 58, width: 100, height: 1004 }, wa), true);  // 2px clamp jitter
    assert.strictEqual(rectFullyInWorkArea({ x: 3003, y: 58, width: 1038, height: 1004 }, wa), false); // hangs right
    assert.strictEqual(rectFullyInWorkArea({ x: 1745, y: 58, width: 1030, height: 1004 }, wa), false); // hangs left
    assert.strictEqual(rectFullyInWorkArea({ x: 2000, y: 56, width: 100, height: 100 }, wa), true);    // y jitter 2px
    assert.strictEqual(rectFullyInWorkArea({ x: 2000, y: 55, width: 100, height: 100 }, wa), false);   // y jitter 3px
    assert.strictEqual(rectFullyInWorkArea(null, wa), false);
    assert.strictEqual(rectFullyInWorkArea({ x: 0, y: 0, width: 10, height: 10 }, null), false);
});

test('monitorAtPoint: first containing geometry wins, dead space is null', () => {
    const geos = [
        { x: 0, y: 0, width: 1920, height: 1080 },      // primary
        { x: 1920, y: 0, width: 1920, height: 1080 },   // right
    ];
    assert.strictEqual(monitorAtPoint(geos, 100, 500), 0);
    assert.strictEqual(monitorAtPoint(geos, 3500, 500), 1);
    assert.strictEqual(monitorAtPoint(geos, 1920, 500), 1);          // boundary goes to the later monitor
    assert.strictEqual(monitorAtPoint(geos, 1919, 500), 0);
    // differently-sized stacked monitors: point under the shorter one's bottom
    const stack = [
        { x: 0, y: 0, width: 1920, height: 1080 },
        { x: 1920, y: 200, width: 1920, height: 800 },
    ];
    assert.strictEqual(monitorAtPoint(stack, 2000, 100), null);      // above the second, right of the first
    assert.strictEqual(monitorAtPoint(stack, 2000, 300), 1);
    assert.strictEqual(monitorAtPoint([null, { x: 0, y: 0, width: 10, height: 10 }], 5, 5), 1);
    assert.strictEqual(monitorAtPoint(null, 0, 0), null);
    assert.strictEqual(monitorAtPoint(geos, NaN, 0), null);
});

// ---------------------------------------------------------------------------
// v0.743: seam safety, park sides and ghost slivers.
//
// The regression being pinned: activating a window produced a super-narrow
// window plus a near-fullscreen ghost centered on the monitor edge. Three
// structural defects fed it: (1) engine-minimized windows' park-lie frames
// (copied edge rects) poisoned the planner's realized table — the ENGINE now
// filters them out, and the planner contract this suite pins is "a frame-less
// window gets an even share, never a degenerate full-width pile-up";
// (2) slots reaching into a neighbouring monitor were snapped/ghosted across
// the seam — rectTouchesOtherMonitor() is the any-touch guard predicate;
// (3) parked/seam-touching minimized slots ghosted their FULL rect —
// computeGhostSliver() is the thin-sliver geometry, and parkSideByKey reports
// which edge a parked slot was cut at.
// ---------------------------------------------------------------------------

test('v0.743 parkSideByKey: park mode reports each parked key\'s side', () => {
    const r = layout({ winKeys: ['w0', 'w1', 'w2'], focusIndex: 0 });
    // offset 0 => visible {w0, w1}; w2 parks on the RIGHT edge
    assert.ok(r.offscreenKeys.includes('w2'));
    assert.strictEqual(r.parkSideByKey.w2, 'right');
    const r2 = layout({ winKeys: ['w0', 'w1', 'w2'], focusIndex: 2 });
    // offset clamps to 1 => visible {w1, w2}; w0 parks on the LEFT edge
    assert.ok(r2.offscreenKeys.includes('w0'));
    assert.strictEqual(r2.parkSideByKey.w0, 'left');
});

test('v0.743 parkSideByKey: overflow edge-parks report their side', () => {
    // Fixed widths overflow the band (1200+800 = 2000 > 1920), so w2 still
    // parks off-view and reports its side. (The v0.757 ghost budget only
    // shrinks the COMPUTED default split — fixed widths are never shrunk,
    // and when they leave no room the lane clamps or drops.)
    const res = computeScrollLayout({
        workArea: WA, mode: 'overflow', columns: 2, minWidth: 40, innerGap: 0,
        winKeys: ['w0', 'w1', 'w2'], focusIndex: 0, prevOffset: 0,
        widthOverrides: { w0: 1200, w1: 800 },
    });
    // view at offset 0 shows w0+w1 (2000px, cut at the edge), w2 parks right
    assert.deepStrictEqual(res.offscreenKeys.slice().sort(), ['w2']);
    assert.strictEqual(res.parkSideByKey.w2, 'right');
    assert.deepStrictEqual(rectOf(res, 'w2'), rectOf(res, 'w1')); // edge copy stands
});

test('v0.743 planner contract: frame-less (engine-minimized) keys get even shares', () => {
    // The engine removes engine-minimized keys from the planner's realized
    // table (their frames are park lies). From the filtered table the planner
    // must stay non-degenerate: the live window keeps its honest width, the
    // frame-less windows get even shares — never the all-on-one-rect pile-up
    // the lie frames used to produce (rects {4@1938 5@1938 6@1938}).
    const res = computeScrollLayout({
        workArea: WA, mode: 'overflow', columns: 2, minWidth: 40, innerGap: 0,
        winKeys: ['w0', 'w1', 'w2'], focusIndex: 1, prevOffset: 0,
        realizedByKey: { w1: { x: 960, y: 0, width: 960, height: 1040 } }, // only w1 live
    });
    assert.strictEqual(rectOf(res, 'w1').width, 960);   // honest width honored
    // v0.757 ghost budget: the predicted LEFT ghost side (off0=1) reserves
    // 18px, so the frame-less share is floor((1920-960-18)/1) = 942 and the
    // pack starts at 0 — w1 lands at 942, not its realized x.
    assert.strictEqual(rectOf(res, 'w0').width, 942);   // frame-less: even share
    assert.strictEqual(rectOf(res, 'w0').x, 0);
    assert.strictEqual(rectOf(res, 'w1').x, 942);
    // visible windows never collapse onto one rect
    assert.notStrictEqual(rectOf(res, 'w0').x, rectOf(res, 'w1').x);
    // w2's virtual cell now shows an 18px slice at the right edge (the lane
    // room the budget freed) instead of parking fully off-view: it is a
    // crossing slot, minimized + ghosted by the engine.
    assert.deepStrictEqual(res.offscreenKeys, []);
    assert.ok(res.crossingKeys.includes('w2'));
});

test('v0.743 rectTouchesOtherMonitor: any reach into a neighbour is flagged', () => {
    const MONS = [
        { x: 0, y: 0, width: 1920, height: 1080 },      // mon0
        { x: 1920, y: 0, width: 1920, height: 1080 },  // mon1
    ];
    const WA1 = { x: 1938, y: 40, width: 1884, height: 1040 }; // mon1 work area
    // fully inside the work area: no touch
    assert.strictEqual(rectTouchesOtherMonitor({ x: 2000, y: 100, width: 900, height: 900 }, WA1, MONS), false);
    // inside mon1 but past the work area (outer-gap band): still no touch
    assert.strictEqual(rectTouchesOtherMonitor({ x: 1920, y: 0, width: 18, height: 1080 }, WA1, MONS), false);
    // flush at the seam: no overlap
    assert.strictEqual(rectTouchesOtherMonitor({ x: 1920, y: 100, width: 900, height: 900 }, WA1, MONS), false);
    // 2px seam tolerance: 1-2px reach is NOT flagged, 3px is
    assert.strictEqual(rectTouchesOtherMonitor({ x: 1919, y: 100, width: 900, height: 900 }, WA1, MONS), false);
    assert.strictEqual(rectTouchesOtherMonitor({ x: 1918, y: 100, width: 900, height: 900 }, WA1, MONS), false);
    assert.strictEqual(rectTouchesOtherMonitor({ x: 1917, y: 100, width: 900, height: 900 }, WA1, MONS), true);
    // the observed regression: a slot 420px onto mon0 (914px plan excess)
    assert.strictEqual(rectTouchesOtherMonitor({ x: 1500, y: 100, width: 900, height: 900 }, WA1, MONS), true);
    // excess off-SCREEN (no monitor there): safe clamp, not flagged
    assert.strictEqual(rectTouchesOtherMonitor({ x: 3800, y: 100, width: 100, height: 900 }, WA1, MONS), false);
    assert.strictEqual(rectTouchesOtherMonitor({ x: -50, y: 100, width: 100, height: 900 }, WA1, MONS), true); // that one IS mon0
    // y-separated: no overlap even when x reaches mon0
    assert.strictEqual(rectTouchesOtherMonitor({ x: 1500, y: 2000, width: 900, height: 100 }, WA1, MONS), false);
    // degenerate work area (in no monitor): guard stays inert
    assert.strictEqual(rectTouchesOtherMonitor({ x: 1500, y: 100, width: 900, height: 900 },
        { x: 10000, y: 0, width: 500, height: 500 }, MONS), false);
    // single monitor / bad inputs: inert
    assert.strictEqual(rectTouchesOtherMonitor({ x: 1500, y: 100, width: 900, height: 900 }, WA1, MONS.slice(0, 1)), false);
    assert.strictEqual(rectTouchesOtherMonitor(null, WA1, MONS), false);
    assert.strictEqual(rectTouchesOtherMonitor({ x: 0, y: 0, width: 10, height: 10 }, null, MONS), false);
});

test('v0.743 computeGhostSliver: thin edge sliver, never the full clone', () => {
    const clip = { x: 1920, y: 0, width: 1920, height: 1080 }; // mon1
    const rect = { x: 1038, y: 40, width: 900, height: 1040 }; // parked-left slot
    // LEFT sliver: flush at the monitor's left edge, shows the window's RIGHT
    // edge — content aligned so its right edge lands on the slice's right edge.
    const L = computeGhostSliver(clip, rect, 'left', 72);
    assert.deepStrictEqual(L.slice, { x: 1920, y: 40, width: 72, height: 1040 });
    assert.strictEqual(L.target.x + L.target.width, L.slice.x + L.slice.width);
    assert.strictEqual(L.target.width, 900);
    // RIGHT sliver: flush at the right edge, shows the window's LEFT edge.
    const R = computeGhostSliver(clip, rect, 'right', 72);
    assert.deepStrictEqual(R.slice, { x: 1920 + 1920 - 72, y: 40, width: 72, height: 1040 });
    assert.strictEqual(R.target.x, R.slice.x);
    assert.strictEqual(R.target.width, 900);
    // sliver width: default 18 (v0.757), floor 8, capped at the clip width
    assert.strictEqual(computeGhostSliver(clip, rect, 'left', 0).slice.width, 18);
    assert.strictEqual(computeGhostSliver(clip, rect, 'left', 4).slice.width, 8);
    assert.strictEqual(computeGhostSliver(clip, rect, 'left', 99999).slice.width, 1920);
    // bad inputs: null (caller falls back)
    assert.strictEqual(computeGhostSliver(clip, rect, 'up', 72), null);
    assert.strictEqual(computeGhostSliver(null, rect, 'left', 72), null);
    assert.strictEqual(computeGhostSliver(clip, null, 'left', 72), null);
});

// ---------------------------------------------------------------------------
// v0.745: scroll-path PARK COLLAPSE (packCollapseParked pass 5) — the live
// "wallpaper hole right of the last survivor" fix on the SCROLL side.
// ---------------------------------------------------------------------------

function scrollBase745() {
    return {
        workArea: { x: 1938, y: 60, width: 1884, height: 1002 }, // mon1 minus panel
        innerGap: 18, minWidth: 120,
        mode: 'overflow', columns: 2, focusKey: '6',
        winKeys: ['6', '5', '1'],
        widthOverrides: { 1: 1149, 6: 629, 5: 725 },
        monitor: { x: 1920, y: 0, width: 1920, height: 1080, right: 3840, bottom: 1080 },
        monitors: [{ x: 0, y: 0, width: 1920, height: 1080 }, { x: 1920, y: 0, width: 1920, height: 1080 }],
        ghostSliverPx: 72, minimizeOffscreen: true,
    };
}

test('scroll v0.745: a non-hangable crossing collapses — survivors unmoved, lane flush at the strip end', () => {
    const res = computeScrollLayout(Object.assign(scrollBase745(), {
        realizedByKey: { '1': { x: 3319, y: 60, width: 1122, height: 1002 } },
    }));
    assert.ok(res);
    // 1's cell (3292..4441) keeps only 548px on mon1 -> NOT hangable: it
    // leaves crossingKeys for offscreenKeys and its cell collapses.
    assert.deepStrictEqual(res.collapsedKeys, ['1']);
    assert.deepStrictEqual(res.offscreenKeys, ['1']);
    assert.deepStrictEqual(res.crossingKeys, []);
    // Survivors hold their exact frames (zero motion).
    assert.deepStrictEqual(res.rectByKey['6'], { x: 1938, y: 60, width: 620, height: 1002 });
    assert.deepStrictEqual(res.rectByKey['5'], { x: 2576, y: 60, width: 707, height: 1002 });
    // The ghost lane sits a half-gap PAST the last survivor's cell edge
    // (v0.757: the lane carries its own seam offset), so the gap from 5's
    // frame (ends 3283) to the lane (starts 3301) is a FULL innerGap — the
    // wallpaper shows only PAST it, never before. Gap-free, exactly
    // ghostSliverPx.
    const lane = res.ghostLaneByKey['1'];
    assert.ok(lane, `lane emitted: ${JSON.stringify(res.ghostLaneByKey)}`);
    assert.strictEqual(lane.x, 3301); // 5's cell right edge (3292) + half-gap 9
    assert.strictEqual(lane.width, 72);
    assert.strictEqual(lane.y, 60);
    assert.strictEqual(lane.height, 1002);
    assert.ok(lane.x + lane.width <= 3840);
});

test('scroll v0.745: no room for the lane at the strip end — no lane, hangable crossing survives', () => {
    const res = computeScrollLayout(Object.assign(scrollBase745(), {
        widthOverrides: { 1: 1149, 6: 629, 5: 1273 },
        realizedByKey: { '1': { x: 3319, y: 60, width: 1122, height: 1002 } },
    }));
    assert.ok(res);
    // 1 collapses; 5 (majority on mon1, reaches no neighbour) stays a live
    // hang. The strip runs to the monitor edge, so NO lane fits: the engine
    // ghosts 1 with its edge sliver instead.
    assert.deepStrictEqual(res.collapsedKeys, ['1']);
    assert.ok(res.offscreenKeys.includes('1'));
    assert.ok(res.crossingKeys.includes('5'));
    assert.strictEqual(Object.keys(res.ghostLaneByKey).length, 0);
    // Parked frame copies the surviving neighbour (no own-slot past the edge).
    assert.deepStrictEqual(res.rectByKey['1'], res.rectByKey['5']);
});

// v0.747 FOCUS REVEAL regression — replayed from the live 2026-12-18 18:07
// ghost-restore overlap: strip [3,4] on mon1 (HDMI-1), work area inset
// {1938,60,1884x1002}. key4 (Nemo) is the dropped pin at 2051; key3 is a
// wide memory-less window. The pack parks key3 (its cell straddles the
// mon0/mon1 boundary — not hangable), the collapse hands key3 a lie frame
// COPIED from key4 (@2051), and the engine's minimize pass never hides the
// FOCUSED window — ghost-clicking key3 focused it on top of key4 and
// nothing moved it until the user touched another window.
function liveGhostOverlap747(over) {
    return computeRepositionLayout(Object.assign({
        winKeys: ['3', '4'],
        workArea: { x: 1938, y: 60, width: 1884, height: 1002 },
        innerGap: 18, minWidth: 120,
        widthOverrides: { 3: 1083 },
        pinsByKey: { 4: { x: 2051, y: 58, width: 1083, height: 1004 } },
        dropWinnerKey: '4',
        monitor: { x: 1920, y: 0, width: 1920, height: 1080, right: 3840, bottom: 1080 },
        monitors: [
            { x: 0, y: 0, width: 1920, height: 1080 },
            { x: 1920, y: 0, width: 1920, height: 1080 },
        ],
        ghostSliverPx: 72,
    }, over || {}));
}

test('reposition v0.747: FOCUS REVEAL — the legacy plan parks the focus on the anchor (the overlap)', () => {
    // Without a focus the planner legitimately parks the wide neighbour and
    // the collapse copies key4's frame onto key3 — fine for a MINIMIZED
    // window, fatal for a focused one (this is the v0.746 behavior, kept as
    // the documented baseline the retry replaces).
    const res = liveGhostOverlap747();
    assert.ok(res);
    assert.ok(res.pinParks.includes('3'), `legacy plan parks the wide neighbour: ${JSON.stringify(res.pinParks)}`);
    assert.deepStrictEqual(res.rectByKey['3'], res.rectByKey['4'],
        'the parked frame is the anchor COPY frame (the lie that produced the overlap)');
});

test('reposition v0.747: FOCUS REVEAL — a plan never parks the focused window; it reveals it whole', () => {
    // Ghost-click key3: the retile re-solves with the focus as anchor —
    // no fav memory, so its violated cell edge (left of the view) anchors
    // the pack flush at the view-left. key3 lands fully in the band, key4
    // packs contiguous past it as a hangable crossing. NO overlap, NO gap.
    const res = liveGhostOverlap747({ focusKey: '3' });
    assert.ok(res);
    assert.ok(!res.pinParks.includes('3'), `the focus is never parked: ${JSON.stringify(res.pinParks)}`);
    const r3 = res.rectByKey['3'], r4 = res.rectByKey['4'];
    assert.ok(r3, 'the focus has a rect');
    // Revealed WHOLE: fully inside the work area (the activation contract).
    assert.ok(r3.x >= 1938 && r3.x + r3.width <= 1938 + 1884,
        `the focus is fully in the band: ${JSON.stringify(r3)}`);
    // Not on the anchor: the frames are disjoint (the v0.746 overlap is gone).
    assert.ok(r3.x + r3.width <= r4.x || r4.x + r4.width <= r3.x,
        `no overlap: 3=${JSON.stringify(r3)} 4=${JSON.stringify(r4)}`);
    // No stretching: the learned width survives (gap padding may shrink it).
    assert.ok(r3.width <= 1083, `the focus width is kept: ${r3.width}`);
    // The anchor packs past it as a hangable crossing, never parked.
    assert.ok(r4, 'the anchor keeps a rect');
    assert.ok(!res.pinParks.includes('4'));
    assert.ok(res.crossingKeys.includes('4'),
        `the anchor is a live-hang crossing: ${JSON.stringify(res.crossingKeys)}`);
});

test('reposition v0.747: FOCUS REVEAL — a focus the plan does not park changes nothing', () => {
    // The retry fires ONLY when the solved plan parks the focus: with the
    // anchor focused (the steady state after a drop) the result is exactly
    // the v0.746 plan — no drift, no churn.
    const base = liveGhostOverlap747();
    const focused = liveGhostOverlap747({ focusKey: '4' });
    assert.deepStrictEqual(focused, base);
});

test('reposition v0.747: FOCUS REVEAL — a focus wider than the work area keeps the original plan', () => {
    // Pathological width: no anchor placement can hold it whole, so the
    // retry declines and the original plan stands (the engine's minimize
    // pass handles it as before — no crash, no half-plan).
    const base = liveGhostOverlap747({ widthOverrides: { 3: 2000 } });
    const focused = liveGhostOverlap747({ widthOverrides: { 3: 2000 }, focusKey: '3' });
    assert.ok(base);
    assert.deepStrictEqual(focused, base);
});

test('reposition v0.747: FOCUS REVEAL — the live 3-window strip: focus whole, no visible overlap, memories kept', () => {
    // The full live topology (18:07): strip [3,5,4], wide neighbours 3/5
    // (no fav memory), key4 the dropped pin at 2051. Ghost-click key3: the
    // pack re-solves with the focus as anchor — key3 revealed whole at the
    // view-left, key5 packs past it as a hangable crossing, the drop-winner
    // key4 PARKS (its cell falls fully out) but keeps its fav rect and
    // width memory. The minimized lie frames are not visible overlap.
    const res = computeRepositionLayout({
        winKeys: ['3', '5', '4'],
        workArea: { x: 1938, y: 60, width: 1884, height: 1002 },
        innerGap: 18, minWidth: 120,
        widthOverrides: { 3: 1078, 5: 1078 },
        pinsByKey: { 4: { x: 2051, y: 58, width: 1083, height: 1004 } },
        dropWinnerKey: '4',
        monitor: { x: 1920, y: 0, width: 1920, height: 1080, right: 3840, bottom: 1080 },
        monitors: [
            { x: 0, y: 0, width: 1920, height: 1080 },
            { x: 1920, y: 0, width: 1920, height: 1080 },
        ],
        ghostSliverPx: 72,
        focusKey: '3',
    });
    assert.ok(res);
    // The focus is never parked and lands fully in the band.
    assert.ok(!res.pinParks.includes('3'), `the focus is never parked: ${JSON.stringify(res.pinParks)}`);
    const r3 = res.rectByKey['3'];
    assert.ok(r3 && r3.x >= 1938 && r3.x + r3.width <= 1938 + 1884,
        `the focus is revealed whole: ${JSON.stringify(r3)}`);
    assert.ok(r3.width <= 1078, `the focus width is kept: ${r3.width}`);
    // The VISIBLE windows (not parked — parked ones minimize) never overlap.
    const visible = Object.keys(res.rectByKey).filter(k => !res.pinParks.includes(k));
    for (let i = 0; i < visible.length; i++) {
        for (let j = i + 1; j < visible.length; j++) {
            const a = res.rectByKey[visible[i]], b = res.rectByKey[visible[j]];
            assert.ok(a.x + a.width <= b.x || b.x + b.width <= a.x,
                `no visible overlap: ${visible[i]}=${JSON.stringify(a)} ${visible[j]}=${JSON.stringify(b)}`);
        }
    }
    // The hangable crossing neighbour is placed, not stranded.
    assert.ok(res.crossingKeys.includes('5'), `key5 live-hangs: ${JSON.stringify(res.crossingKeys)}`);
    // The dropped pin parks, but its fav memory survives EXACT (it returns
    // whole at 2051 on its own next activation).
    assert.ok(res.pinParks.includes('4'));
    assert.deepStrictEqual(res.rectByKey['4'], { x: 2051, y: 58, width: 1083, height: 1004 });
});

// ---------------------------------------------------------------------------
// v0.757: GHOST BUDGET — the computed default column widths reserve room for
// the ghost lanes (laneW + one seam share per ghost side), the lanes carry
// their own seam offset (a FULL innerGap between the ghost and the window),
// and the default ghostSliverPx drops 72 -> 18. Pinned / override / realized
// widths are NEVER shrunk: when a remembered width leaves no room the lane
// clamps toward the edge or laneOK drops it (the user's choice).
// ---------------------------------------------------------------------------

const ghostBudgetWA = { x: 1938, y: 60, width: 1884, height: 1002 }; // mon1 minus panel
const ghostBudgetMon = { x: 1920, y: 0, width: 1920, height: 1080, right: 3840, bottom: 1080 };
const ghostBudgetMons = [
    { x: 0, y: 0, width: 1920, height: 1080 },
    ghostBudgetMon,
];

test('scroll v0.757: default 4-window strip — the budget reserves lane room and the lanes fit', () => {
    // 4 windows, no widths at all (the fresh-strip default), focus index 1:
    // the strip predicts 2 ghost sides, slotW = floor((1884 - 2*27) / 2) = 915.
    const res = computeScrollLayout({
        winKeys: ['a', 'b', 'c', 'd'], focusIndex: 1, columns: 2, mode: 'overflow',
        workArea: ghostBudgetWA, innerGap: 18, minWidth: 120,
        monitor: ghostBudgetMon, monitors: ghostBudgetMons, minimizeOffscreen: true,
        // ghostSliverPx default 18
    });
    assert.ok(res);
    // The mid-strip survivor frame is 915 - 9 - 9 = 897; the flush-left
    // survivor saves its left pad: 915 - 9 = 906.
    assert.strictEqual(rectOf(res, 'b').width, 897);
    assert.strictEqual(rectOf(res, 'a').width, 906);
    // Both parked windows collapsed; each keeps an 18px lane.
    assert.deepStrictEqual(res.collapsedKeys.slice().sort(), ['c', 'd']);
    const laneC = res.ghostLaneByKey['c'];
    const laneD = res.ghostLaneByKey['d'];
    assert.ok(laneC, `lane for c: ${JSON.stringify(res.ghostLaneByKey)}`);
    assert.ok(laneD, `lane for d: ${JSON.stringify(res.ghostLaneByKey)}`);
    assert.strictEqual(laneC.width, 18);
    assert.strictEqual(laneD.width, 18);
    // FULL innerGap seam from the last survivor's frame to the first lane.
    assert.strictEqual(laneC.x - (rectOf(res, 'b').x + rectOf(res, 'b').width), 18);
    // Later lanes stack outward lane-flush (the budget reserves one lane per
    // side; further ones clamp or drop).
    assert.strictEqual(laneD.x, laneC.x + laneC.width);
    // Monitor-contained, never over a survivor.
    assert.ok(laneC.x >= 1920 && laneC.x + laneC.width <= 3840);
    assert.ok(laneD.x >= 1920 && laneD.x + laneD.width <= 3840);
    assert.ok(laneC.x >= rectOf(res, 'b').x + rectOf(res, 'b').width);
});

test('scroll v0.757: G=0 two-window default is untouched — 933/933, no lanes', () => {
    // No ghost sides predicted => the reservation is zero and the two visible
    // columns fill the work area exactly as before.
    const res = computeScrollLayout({
        winKeys: ['a', 'b'], focusIndex: 0, columns: 2, mode: 'overflow',
        workArea: ghostBudgetWA, innerGap: 18, minWidth: 120,
        monitor: ghostBudgetMon, monitors: ghostBudgetMons, minimizeOffscreen: true,
    });
    assert.deepStrictEqual(res.offscreenKeys, []);
    assert.strictEqual(Object.keys(res.ghostLaneByKey).length, 0);
    assert.strictEqual(rectOf(res, 'a').width, 933);
    assert.strictEqual(rectOf(res, 'b').width, 933);
    assert.strictEqual(rectOf(res, 'a').x, 1938);
    // Full innerGap seam between the two.
    assert.strictEqual(rectOf(res, 'b').x - (rectOf(res, 'a').x + rectOf(res, 'a').width), 18);
});

test('scroll v0.757: G=1 three-window strip — the lane fits with a full innerGap seam', () => {
    // 3 windows, focus 1: one side predicts a ghost; the budget reserves 27px.
    // The edge-touch asymmetry (flush-left survivor saves its pad) makes the
    // frames 919/910 — the SEAMS are what must stay exact.
    const res = computeScrollLayout({
        winKeys: ['a', 'b', 'c'], focusIndex: 1, columns: 2, mode: 'overflow',
        workArea: ghostBudgetWA, innerGap: 18, minWidth: 120,
        monitor: ghostBudgetMon, monitors: ghostBudgetMons, minimizeOffscreen: true,
    });
    assert.deepStrictEqual(res.collapsedKeys, ['c']);
    const lane = res.ghostLaneByKey['c'];
    assert.ok(lane, `lane emitted: ${JSON.stringify(res.ghostLaneByKey)}`);
    assert.strictEqual(lane.width, 18);
    // FULL innerGap from b's frame to the lane.
    assert.strictEqual(lane.x - (rectOf(res, 'b').x + rectOf(res, 'b').width), 18);
    assert.ok(lane.x >= 1920 && lane.x + lane.width <= 3840);
});

test('reposition v0.757: the budget shrinks the unfilled cells, the pin stays EXACT', () => {
    // OC pinned at 2879/942 (remembered width wins), two unfilled windows
    // absorb the reservation, the overhung parked window's lane clamps
    // toward the monitor edge instead of overlapping the pin.
    const res = computeRepositionLayout({
        winKeys: ['5', '4', '7', '6'],
        workArea: ghostBudgetWA, innerGap: 18, minWidth: 120,
        pinsByKey: { '7': { x: 2879, y: 58, width: 942, height: 988 } },
        dropWinnerKey: '7', focusKey: '7',
        monitor: ghostBudgetMon, monitors: ghostBudgetMons,
    });
    assert.ok(res);
    assert.strictEqual(res.ghostBudgetApplied, true, 'the budget retry fired');
    // The pin renders at its remembered frame EXACTLY.
    assert.deepStrictEqual(res.rectByKey['7'], { x: 2879, y: 58, width: 942, height: 988 });
    // The unfilled windows absorbed the shrink (both got the same share).
    assert.strictEqual(res.rectByKey['5'].width, res.rectByKey['4'].width);
    // The parked window's lane: clamped into the monitor band, never over
    // the pin (the pin's frame ends at 3821; the lane starts past it).
    const lane = res.ghostLaneByKey['6'];
    assert.ok(lane, `lane emitted: ${JSON.stringify(res.ghostLaneByKey)}`);
    assert.ok(lane.width >= 8, `the clamped lane stays clickable: ${lane.width}`);
    assert.ok(lane.x >= 1920 && lane.x + lane.width <= 3840);
    assert.ok(lane.x >= res.rectByKey['7'].x + res.rectByKey['7'].width,
        'the lane never overlaps the pin');
});

test('reposition v0.757: hard widths alone leave no room — the lane still never overlaps', () => {
    // Same topology but the pin is even wider: the unfilled cells hit the
    // minW floor and the reservation cannot fully clear the lane. The lane
    // clamps toward the edge; the pin keeps its memory.
    const res = computeRepositionLayout({
        winKeys: ['5', '4', '7', '6'],
        workArea: ghostBudgetWA, innerGap: 18, minWidth: 400,
        pinsByKey: { '7': { x: 2879, y: 58, width: 942, height: 988 } },
        dropWinnerKey: '7', focusKey: '7',
        monitor: ghostBudgetMon, monitors: ghostBudgetMons,
    });
    assert.ok(res);
    assert.deepStrictEqual(res.rectByKey['7'], { x: 2879, y: 58, width: 942, height: 988 });
    const lane = res.ghostLaneByKey['6'];
    if (lane) {
        assert.ok(lane.x >= 1920 && lane.x + lane.width <= 3840);
        assert.ok(lane.x >= res.rectByKey['7'].x + res.rectByKey['7'].width,
            'the lane never overlaps the pin');
    }
});

// ---------------------------------------------------------------------------
// v0.758: GHOST RULE — "Fully off-screen: minimized with no ghost" (README).
// A minimized slot keeps its ghost marker ONLY when it still PAINTS on the
// physical monitor. The planner can emit a ghost LANE for a slot that is fully
// off the monitor (the lane marks where it sat in the strip and clamps toward
// the edge) — the engine must NOT let that lane override the rule. Observed
// 2026-12-19: a parked slot at x=-1679 (fully off the left edge) still ghosted
// an 18px lane at the monitor edge while its protruding neighbour kept its own.
// ---------------------------------------------------------------------------

const ghostRuleMon = { x: 0, y: 0, width: 1920, height: 1080 }; // DP-1-4 physical

test('slotKeepsGhost v0.758: an on-view slot (not offscreen) always keeps its ghost', () => {
    // Even a rect that would be off-monitor is kept when the planner does not
    // flag it offscreen (the live-hang / crossing cases own their rect).
    assert.strictEqual(slotKeepsGhost(false, { x: -5000, y: 0, width: 800, height: 1000 }, ghostRuleMon), true);
    assert.strictEqual(slotKeepsGhost(false, { x: 100, y: 58, width: 900, height: 1004 }, ghostRuleMon), true);
});

test('slotKeepsGhost v0.758: a protruding offscreen slot keeps its ghost (still paints on the monitor)', () => {
    // LEFT protrusion (the live key=2 slot): rect -812..37 reaches 37px onto
    // the monitor -> keeps the 18px marker lane.
    assert.strictEqual(slotKeepsGhost(true, { x: -812, y: 58, width: 849, height: 1004 }, ghostRuleMon), true);
    // RIGHT protrusion (the live key=6 slot): rect 1758..2668 paints 1758..1920.
    assert.strictEqual(slotKeepsGhost(true, { x: 1758, y: 58, width: 910, height: 1004 }, ghostRuleMon), true);
    // A 1px sliver on the monitor still counts (strict overlap, not majority).
    assert.strictEqual(slotKeepsGhost(true, { x: 1919, y: 58, width: 900, height: 1004 }, ghostRuleMon), true);
    assert.strictEqual(slotKeepsGhost(true, { x: -900, y: 58, width: 901, height: 1004 }, ghostRuleMon), true);
});

test('slotKeepsGhost v0.758: a FULLY off-monitor slot gets NO ghost (the bug)', () => {
    // LEFT fully-off (the live key=7 slot): rect -1679..-830, nowhere on 0..1920.
    assert.strictEqual(slotKeepsGhost(true, { x: -1679, y: 58, width: 849, height: 1004 }, ghostRuleMon), false);
    // RIGHT fully-off (the live key=5 slot): rect 2686..3610, past 1920.
    assert.strictEqual(slotKeepsGhost(true, { x: 2686, y: 58, width: 924, height: 1004 }, ghostRuleMon), false);
    // Flush-but-not-overlapping: rect ends exactly AT the monitor edge (x1==0 /
    // x0==1920) paints nothing -> no ghost (strict < / > overlap test).
    assert.strictEqual(slotKeepsGhost(true, { x: -849, y: 58, width: 849, height: 1004 }, ghostRuleMon), false);
    assert.strictEqual(slotKeepsGhost(true, { x: 1920, y: 58, width: 849, height: 1004 }, ghostRuleMon), false);
});

test('slotKeepsGhost v0.758: vertical-only overlap does not keep a ghost', () => {
    // Horizontally on the monitor but vertically clear of it -> paints nothing.
    assert.strictEqual(slotKeepsGhost(true, { x: 100, y: 2000, width: 900, height: 1000 }, ghostRuleMon), false);
    assert.strictEqual(slotKeepsGhost(true, { x: 100, y: -1100, width: 900, height: 1000 }, ghostRuleMon), false);
});

test('slotKeepsGhost v0.758: defensive — a missing clip or rect declines for an offscreen slot', () => {
    // The engine falls back to the work area, so clip is effectively never null;
    // these guard the pure predicate's contract (offscreen + no geometry = no ghost).
    assert.strictEqual(slotKeepsGhost(true, { x: 100, y: 58, width: 900, height: 1004 }, null), false);
    assert.strictEqual(slotKeepsGhost(true, null, ghostRuleMon), false);
    // A non-offscreen slot keeps its ghost regardless of missing geometry.
    assert.strictEqual(slotKeepsGhost(false, null, null), true);
});

// ---------------------------------------------------------------------------
// v0.759: SOFT WIDTH PROVENANCE — an engine-stamped width (park stamp, reveal
// yield; the engine's `autoWidths` table) is SOFT budget input: in plain
// overflow / snap the planner treats it as unfixed and re-shares it, so the
// budget leftover is absorbed by soft windows instead of landing as edge gaps
// between the strip and the work-area edge (observed: every visible window
// carrying a stamp left a 45px left + 10px right edge gap on mon0). User pins
// (override without soft membership) and realized-no-override frames stay
// FIXED. Push mode and hold-anchor re-tiles stand down entirely.
// ---------------------------------------------------------------------------

const softWA = ghostBudgetWA;
const softMon = ghostBudgetMon;
const softMons = ghostBudgetMons;
const softBase = {
    workArea: softWA, innerGap: 18, minWidth: 120,
    monitor: softMon, monitors: softMons, minimizeOffscreen: true,
};

test('scroll v0.759: soft stamps cannot freeze the arrangement — they equal the no-width default', () => {
    // Same 4-window strip as the v0.757 default fixture. With NO widths the
    // budget computes slotW = floor((1884 - 2*27) / 2) = 915 cells. With the
    // SAME cells remembered as stamps but listed in softWidthKeys, the result
    // must be IDENTICAL — the stamp cannot freeze the strip.
    const plain = computeScrollLayout(Object.assign({
        winKeys: ['a', 'b', 'c', 'd'], focusIndex: 1, columns: 2, mode: 'overflow',
    }, softBase));
    const soft = computeScrollLayout(Object.assign({
        winKeys: ['a', 'b', 'c', 'd'], focusIndex: 1, columns: 2, mode: 'overflow',
        widthOverrides: { b: 919, c: 919 }, softWidthKeys: ['b', 'c'],
    }, softBase));
    assert.strictEqual(soft.offset, plain.offset);
    for (const k of plain.keysInOrder) {
        assert.deepStrictEqual(soft.rectByKey[k], plain.rectByKey[k],
            `rect ${k}: soft stamp diverged from the default plan`);
    }
    assert.deepStrictEqual(Object.keys(soft.ghostLaneByKey).sort(), Object.keys(plain.ghostLaneByKey).sort());
});

test('scroll v0.759: the SAME stamps without soft membership freeze — the edge-gap bug', () => {
    // Contrast case: the identical stamps WITHOUT softWidthKeys count as
    // fixed, unf0 collapses to 0, the fallback share applies to nobody, and
    // the leftover lands as edge gaps — the outer lane even clamps short of
    // its full width at the monitor edge. This is what v0.759 fixes.
    const res = computeScrollLayout(Object.assign({
        winKeys: ['a', 'b', 'c', 'd'], focusIndex: 1, columns: 2, mode: 'overflow',
        widthOverrides: { b: 919, c: 919 },
    }, softBase));
    const plain = computeScrollLayout(Object.assign({
        winKeys: ['a', 'b', 'c', 'd'], focusIndex: 1, columns: 2, mode: 'overflow',
    }, softBase));
    // The frozen plan differs from the default plan (the bug it documents).
    assert.notStrictEqual(res.rectByKey['a'].width, plain.rectByKey['a'].width);
    // The leftover shows up as slack at the strip end, and the clamped lane
    // stays monitor-contained (laneOK/clamp behavior is untouched).
    const laneD = res.ghostLaneByKey['d'];
    assert.ok(laneD, `lane emitted: ${JSON.stringify(res.ghostLaneByKey)}`);
    assert.ok(laneD.x + laneD.width <= softMon.right, 'the clamped lane stays on the monitor');
    assert.ok(laneD.width < 18 || laneD.x + laneD.width < softWA.x + softWA.width,
        'the frozen plan leaves the end slack the soft plan absorbs');
});

test('scroll v0.759: a user pin stays EXACT while the soft neighbour absorbs the leftover — exact fit', () => {
    // G=0 topology (2 windows, no ghosts). The pin a=876 is a USER width
    // (override, not soft): it is honored exactly. b's stamp 919 is soft: it
    // takes the computed share 1884 - 876 = 1008 cells. The assembly tiles
    // the work area EXACTLY: 867 + 18 + 999 = 1884 (the flush-right neighbour
    // saves its outer pad).
    const res = computeScrollLayout(Object.assign({
        winKeys: ['a', 'b'], focusIndex: 0, columns: 2, mode: 'overflow',
        widthOverrides: { a: 876, b: 919 }, softWidthKeys: ['b'],
    }, softBase));
    assert.deepStrictEqual(res.offscreenKeys, []);
    // a: flush-left saves the left pad -> 876 - 9 = 867, at the wa edge.
    assert.strictEqual(rectOf(res, 'a').x, softWA.x);
    assert.strictEqual(rectOf(res, 'a').width, 867);
    // b: flush-right saves the right pad -> 1008 - 9 = 999, ends AT the wa edge.
    assert.strictEqual(rectOf(res, 'b').width, 999);
    assert.strictEqual(rectOf(res, 'b').x + rectOf(res, 'b').width, softWA.x + softWA.width);
    // Full innerGap seam, zero edge gaps.
    assert.strictEqual(rectOf(res, 'b').x - (rectOf(res, 'a').x + rectOf(res, 'a').width), 18);

    // Contrast: without soft membership b's stamp freezes at 919 and the
    // leftover (98px) becomes a right edge gap.
    const frozen = computeScrollLayout(Object.assign({
        winKeys: ['a', 'b'], focusIndex: 0, columns: 2, mode: 'overflow',
        widthOverrides: { a: 876, b: 919 },
    }, softBase));
    assert.strictEqual(rectOf(frozen, 'b').width, 901);
    assert.ok(softWA.x + softWA.width - (rectOf(frozen, 'b').x + rectOf(frozen, 'b').width) >= 90,
        'the frozen plan leaves the edge gap');
});

test('scroll v0.759: realized-no-override widths stay FIXED; soft membership overrides them', () => {
    // The zero-motion promise: a realized frame with no override is a manual
    // arrangement and stays FIXED (b keeps its 950 frame, slack and all).
    const real = {
        a: { x: 1938, y: 60, width: 867, height: 1002 },
        b: { x: 2823, y: 60, width: 950, height: 1002 }, // not flush right
    };
    const fixed = computeScrollLayout(Object.assign({
        winKeys: ['a', 'b'], focusIndex: 0, columns: 2, mode: 'overflow', realizedByKey: real,
    }, softBase));
    assert.strictEqual(rectOf(fixed, 'b').width, 950);
    assert.strictEqual(rectOf(fixed, 'b').x, 2823);

    // Once b is soft (engine-stamped), the realized width is bypassed too and
    // b takes the share 1884 - 876 = 1008 cells -> 999 frame, exact fit.
    const soft = computeScrollLayout(Object.assign({
        winKeys: ['a', 'b'], focusIndex: 0, columns: 2, mode: 'overflow',
        realizedByKey: real, softWidthKeys: ['b'],
    }, softBase));
    assert.strictEqual(rectOf(soft, 'a').width, 867, 'the realized a stays fixed');
    assert.strictEqual(rectOf(soft, 'b').width, 999);
    assert.strictEqual(rectOf(soft, 'b').x + rectOf(soft, 'b').width, softWA.x + softWA.width);
});

test('scroll v0.759: push mode stands down — soft membership changes nothing', () => {
    // The drag zero-motion promise outranks the exact fit: every width is its
    // own (realized or learned) and the soft bypass must not fire.
    const withSoft = computeScrollLayout(Object.assign({
        winKeys: ['a', 'b', 'c'], focusIndex: 1, columns: 2, mode: 'overflow', pushKey: 'b',
        widthOverrides: { a: 900, b: 800, c: 700 }, softWidthKeys: ['a', 'c'],
    }, softBase));
    const plain = computeScrollLayout(Object.assign({
        winKeys: ['a', 'b', 'c'], focusIndex: 1, columns: 2, mode: 'overflow', pushKey: 'b',
        widthOverrides: { a: 900, b: 800, c: 700 },
    }, softBase));
    assert.strictEqual(withSoft.offset, plain.offset);
    for (const k of plain.keysInOrder) {
        assert.deepStrictEqual(withSoft.rectByKey[k], plain.rectByKey[k], `rect ${k} moved under push`);
    }
});

test('scroll v0.759: hold-anchor re-tiles stand down — the reveal promise outranks the exact fit', () => {
    // "Fill as it is, shrink only": the reveal retile must not re-rescale
    // anything, soft stamps included.
    const withSoft = computeScrollLayout(Object.assign({
        winKeys: ['a', 'b'], focusIndex: 0, columns: 2, mode: 'overflow', holdAnchor: true,
        widthOverrides: { a: 876, b: 919 }, softWidthKeys: ['b'],
    }, softBase));
    const plain = computeScrollLayout(Object.assign({
        winKeys: ['a', 'b'], focusIndex: 0, columns: 2, mode: 'overflow', holdAnchor: true,
        widthOverrides: { a: 876, b: 919 },
    }, softBase));
    assert.strictEqual(withSoft.offset, plain.offset);
    for (const k of plain.keysInOrder) {
        assert.deepStrictEqual(withSoft.rectByKey[k], plain.rectByKey[k], `rect ${k} moved under holdAnchor`);
    }
    // And the stamps really were honored (b frozen at 919 -> 901 frame).
    assert.strictEqual(rectOf(withSoft, 'b').width, 901);
});

test('scroll v0.759: park mode is untouched — soft membership is inert there', () => {
    // Park mode scales the visible overrides to fill the area by design; the
    // soft bypass belongs to the overflow/snap budget only.
    const withSoft = computeScrollLayout({
        winKeys: ['a', 'b', 'c'], focusIndex: 1, columns: 2, mode: 'park',
        workArea: softWA, innerGap: 18, minWidth: 40,
        widthOverrides: { a: 900, b: 700, c: 600 }, softWidthKeys: ['a', 'b'],
    });
    const plain = computeScrollLayout({
        winKeys: ['a', 'b', 'c'], focusIndex: 1, columns: 2, mode: 'park',
        workArea: softWA, innerGap: 18, minWidth: 40,
        widthOverrides: { a: 900, b: 700, c: 600 },
    });
    assert.strictEqual(withSoft.offset, plain.offset);
    for (const k of plain.keysInOrder) {
        assert.deepStrictEqual(withSoft.rectByKey[k], plain.rectByKey[k], `rect ${k} moved in park mode`);
    }
});

test('scroll v0.759: steady state is idempotent — realized + soft stamps re-share without drift', () => {
    // Run 1: the default plan. Run 2: the plan's own frames come back as
    // realized rects AND as stamps with soft membership (what the engine's
    // truth pass produces after a park/reveal cycle). Soft keys bypass both,
    // re-derive the same share, and the plan is IDENTICAL — no shrink loop.
    const run1 = computeScrollLayout(Object.assign({
        winKeys: ['a', 'b', 'c', 'd'], focusIndex: 1, columns: 2, mode: 'overflow',
    }, softBase));
    const real = {};
    for (const k of ['a', 'b']) real[k] = run1.rectByKey[k]; // visible frames only (parked lies excluded)
    const run2 = computeScrollLayout(Object.assign({
        winKeys: ['a', 'b', 'c', 'd'], focusIndex: 1, columns: 2, mode: 'overflow',
        widthOverrides: { a: 915, b: 915 }, softWidthKeys: ['a', 'b'], realizedByKey: real,
    }, softBase));
    assert.strictEqual(run2.offset, run1.offset);
    for (const k of run1.keysInOrder) {
        assert.deepStrictEqual(run2.rectByKey[k], run1.rectByKey[k], `rect ${k} drifted on re-tile`);
    }
    assert.deepStrictEqual(Object.keys(run2.ghostLaneByKey).sort(), Object.keys(run1.ghostLaneByKey).sort());
});

// ---------------------------------------------------------------------------
// Canonical band contract (opt-in; legacy cases above remain unchanged)
// ---------------------------------------------------------------------------

function bandLayout(opts) {
    return computeScrollLayout(Object.assign({
        workArea: WA,
        columns: 2,
        minWidth: 120,
        innerGap: 18,
        ghostSliverPx: 18,
        minSlicePx: 192,
        mode: 'overflow',
        bandContract: true,
    }, opts));
}

function assertBandSeam(a, b, gap) {
    assert.strictEqual(b.x - (a.x + a.width), gap, `band seam ${JSON.stringify(a)} -> ${JSON.stringify(b)}`);
}

test('band: one window and two odd-width windows fill the uninset band', () => {
    const oddWA = { x: 0, y: 0, width: 1885, height: 1040 };
    const one = bandLayout({ winKeys: ['a'], workArea: oddWA, focusIndex: 0 });
    assert.deepStrictEqual(rectOf(one, 'a'), { x: 0, y: 0, width: 1885, height: 1040 });
    const two = bandLayout({ winKeys: ['a', 'b'], workArea: oddWA, focusIndex: 0 });
    const a = rectOf(two, 'a'), b = rectOf(two, 'b');
    assert.strictEqual(a.x, oddWA.x);
    assert.strictEqual(b.x + b.width, oddWA.x + oddWA.width);
    assertBandSeam(a, b, 18);
    assert.strictEqual(a.width + b.width + 18, oddWA.width);
});

test('band: left strip end has only the opposite right sliver', () => {
    const r = bandLayout({ winKeys: ['a', 'b', 'c'], focusIndex: 0, prevOffset: 0 });
    assert.strictEqual(r.offset, 0);
    assert.deepStrictEqual(r.bandGhostSides, ['right']);
    assert.deepStrictEqual(Object.keys(r.ghostLaneByKey), ['c']);
    const lane = r.ghostLaneByKey.c;
    // v0.771 SEAM-EXACT END LANE: the strip-end lane ends exactly one
    // innerGap before the first full frame on that side (b ends at 1857,
    // the lane starts at 1875). The marker's end straddle (54px) minus one
    // gap half gives the 45px lane. The old v0.768 2xghostW cap clipped it
    // to 36px and left a 27px wallpaper void at the strip end.
    assert.deepStrictEqual(lane, { x: WA.x + WA.width - 45, y: WA.y, width: 45, height: WA.height });
    assert.ok(r.crossingKeys.includes('c'));
    assert.ok(!r.offscreenKeys.includes('c'));
    assertBandSeam(rectOf(r, 'a'), rectOf(r, 'b'), 18);
    assert.strictEqual(rectOf(r, 'b').x + rectOf(r, 'b').width + 18, lane.x);
});

test('band: fresh left-end pan keeps the opposite right sliver', () => {
    const r = bandLayout({ winKeys: ['a', 'b', 'c', 'd'], focusIndex: 1, prevOffset: 0 });
    assert.strictEqual(r.offset, 0);
    assert.deepStrictEqual(r.bandGhostSides, ['right']);
    assert.deepStrictEqual(Object.keys(r.ghostLaneByKey), ['c']);
    assert.ok(r.crossingKeys.includes('c'));
    assert.ok(r.offscreenKeys.includes('d'));
    assert.ok(!r.ghostLaneByKey.d);
});

test('band: middle pan has two straddle-covering slivers and fully offscreen slots have none', () => {
    const r = bandLayout({ winKeys: ['a', 'b', 'c', 'd'], focusIndex: 1, prevOffset: 500 });
    assert.strictEqual(r.offset, 500);
    assert.deepStrictEqual(r.bandGhostSides, ['left', 'right']);
    assert.deepStrictEqual(Object.keys(r.ghostLaneByKey).sort(), ['a', 'c']);
    // v0.772 MIDDLE-PAN STRADDLE COVERAGE: the bare 18px sliver left wallpaper
    // between the last visible frame and a deep straddle (the void the user
    // reported as "gap to the right sliver", engine.log 12-22 21:09 mon1
    // fi=1 off=774). Lanes now cover the straddle seam-exactly on EVERY side:
    // flush at the monitor edge and ending exactly one innerGap before the
    // neighbour frame — pixel-identical to a clipped real window, and no
    // request to snap the pan (the pan offset is untouched by the lane width).
    assert.deepStrictEqual(r.ghostLaneByKey.a, { x: WA.x, y: WA.y, width: 424, height: WA.height });
    assertBandSeam(r.ghostLaneByKey.a, rectOf(r, 'b'), 18);
    assert.deepStrictEqual(r.ghostLaneByKey.c, { x: WA.x + WA.width - 545, y: WA.y, width: 545, height: WA.height });
    assertBandSeam(rectOf(r, 'b'), r.ghostLaneByKey.c, 18);
    assert.ok(r.offscreenKeys.includes('d'));
    assert.ok(!r.ghostLaneByKey.d);
    assert.ok(!r.ghostSideByKey.d);
    assertBandSeam(rectOf(r, 'a'), rectOf(r, 'b'), 18);
    assertBandSeam(rectOf(r, 'b'), rectOf(r, 'c'), 18);
});

test('band: aligned middle pan has exact edge seams without snapping the pan', () => {
    const r = bandLayout({ winKeys: ['a', 'b', 'c', 'd'], focusIndex: 1, prevOffset: 906 });
    assert.strictEqual(r.offset, 906);
    assert.deepStrictEqual(r.bandGhostSides, ['left', 'right']);
    assert.deepStrictEqual(Object.keys(r.ghostLaneByKey).sort(), ['a', 'd']);
    assert.deepStrictEqual(r.offscreenKeys, []);
    assert.strictEqual(rectOf(r, 'b').x - (r.ghostLaneByKey.a.x + 18), 18);
    assert.strictEqual(r.ghostLaneByKey.d.x - (rectOf(r, 'c').x + rectOf(r, 'c').width), 18);
    assertBandSeam(rectOf(r, 'b'), rectOf(r, 'c'), 18);
});

test('band: right strip end has only the opposite left sliver', () => {
    const r = bandLayout({ winKeys: ['a', 'b', 'c'], focusIndex: 2, prevOffset: 0 });
    // offset is a virtual strip pan; bandCellRectByKey is already in absolute
    // screen coordinates after that pan has been applied.
    assert.strictEqual(r.offset, Math.max(0,
        r.bandWidths.reduce((sum, width) => sum + width, 0) - WA.width));
    assert.strictEqual(r.bandCellRectByKey.c.x + r.bandCellRectByKey.c.width,
        WA.x + WA.width);
    assert.deepStrictEqual(r.bandGhostSides, ['left']);
    assert.deepStrictEqual(Object.keys(r.ghostLaneByKey), ['a']);
    assert.strictEqual(r.ghostLaneByKey.a.x, WA.x);
    // v0.771 SEAM-EXACT END LANE: the marker's left straddle (54px) minus
    // one gap half gives the 45px lane, so the lane ends exactly one
    // innerGap (18px) before the first full frame — no wallpaper void.
    // The old v0.768 2xghostW cap clipped the lane to 36px and left a
    // 27px gap at the strip end.
    assert.strictEqual(r.ghostLaneByKey.a.width, 45);
    assert.strictEqual(rectOf(r, 'b').x - (WA.x + r.ghostLaneByKey.a.width), 18);
    assert.strictEqual(rectOf(r, 'c').x + rectOf(r, 'c').width, WA.x + WA.width);
});

test('band: odd innerGap strip ends are seam-exact on BOTH sides (v0.771)', () => {
    // Live innerGap is ODD (9): applyInnerGapsToRect insets a frame's LEFT
    // edge by floor(9/2)=4 and its RIGHT edge by ceil(9/2)=5, so the two band
    // sides need different gap halves. The old straddle-gapHalfA formula was
    // correct on the right side (gapHalfB-innerGap === -gapHalfA for every
    // parity) but 1px wide on the left: lane→frame seam 8 instead of 9, with
    // the lane eating one pixel of the gap. straddle + frameInset - innerGap
    // is exact for both parities. The seam-exact lane also covers the marker
    // frame's visible straddle EXACTLY (same width) — the ghost neither
    // leaves wallpaper beside the strip end nor masks a neighbour.
    const odd = (opts) => bandLayout(Object.assign({ innerGap: 9 }, opts));
    // Left strip end: only the opposite right sliver.
    const L = odd({ winKeys: ['a', 'b', 'c'], focusIndex: 0, prevOffset: 0 });
    assert.strictEqual(L.offset, 0);
    assert.deepStrictEqual(L.bandGhostSides, ['right']);
    assert.deepStrictEqual(Object.keys(L.ghostLaneByKey), ['c']);
    const laneL = L.ghostLaneByKey.c;
    // The lane covers the marker frame's visible straddle exactly...
    assert.strictEqual(laneL.width, WA.x + WA.width - rectOf(L, 'c').x);
    // ...and ends exactly one innerGap before the first full frame.
    assert.strictEqual(rectOf(L, 'b').x + rectOf(L, 'b').width + 9, laneL.x);
    assertBandSeam(rectOf(L, 'a'), rectOf(L, 'b'), 9);
    // Right strip end: only the opposite left sliver.
    const R = odd({ winKeys: ['a', 'b', 'c'], focusIndex: 2, prevOffset: 0 });
    assert.strictEqual(R.offset, R.bandWidths.reduce((s, w) => s + w, 0) - WA.width);
    assert.deepStrictEqual(R.bandGhostSides, ['left']);
    assert.deepStrictEqual(Object.keys(R.ghostLaneByKey), ['a']);
    const laneR = R.ghostLaneByKey.a;
    assert.strictEqual(rectOf(R, 'a').x + rectOf(R, 'a').width, laneR.width);
    assert.strictEqual(rectOf(R, 'b').x - (laneR.x + laneR.width), 9);
    assertBandSeam(rectOf(R, 'b'), rectOf(R, 'c'), 9);
});

test('band: v0.772 middle pan with a deep one-side straddle is seam-exact (live fi=1 case)', () => {
    // Live mon1 at 12-22 21:09 (engine.log): learned widths (Disks 796, Nemo
    // 700 cell widths) made the middle pan off=774 reachable with a 114px OC
    // straddle at the right edge and a 22px Disks straddle at the left. v0.771
    // widened lanes only when exactly ONE side carried a marker, so this
    // both-marker pan kept the bare 18px slivers and left ~96px of wallpaper
    // between Nemo's frame and the right sliver — the reported "gap to the
    // right sliver". Both lanes must now cover their straddle: deep side
    // seam-exact and flush, shallow side floored at ghostW.
    const r = bandLayout({
        winKeys: ['1', '2', '9', '10'],
        workArea: { x: 1920, y: 49, width: 1920, height: 1022 },
        innerGap: 9,
        minSlicePx: 153,
        widthOverrides: { '1': 796, '2': 1080, '9': 700, '10': 1080 },
        focusIndex: 1,
        prevOffset: 774,
    });
    assert.strictEqual(r.offset, 774);
    assert.deepStrictEqual(r.bandGhostSides, ['left', 'right']);
    assert.deepStrictEqual(Object.keys(r.ghostLaneByKey).sort(), ['1', '10']);
    // Left: shallow straddle floors at ghostW (clickability over seam-exact).
    assert.strictEqual(r.ghostLaneByKey['1'].width, 18);
    assert.strictEqual(r.ghostLaneByKey['1'].x, 1920);
    // Right: straddle-covering 114px lane, flush at the right monitor edge...
    assert.deepStrictEqual(r.ghostLaneByKey['10'], { x: 1920 + 1920 - 114, y: 49, width: 114, height: 1022 });
    // ...and ending exactly one innerGap before Nemo's frame edge.
    assert.strictEqual(r.ghostLaneByKey['10'].x - (rectOf(r, '9').x + rectOf(r, '9').width), 9);
    assertBandSeam(rectOf(r, '2'), rectOf(r, '9'), 9);
});

test('band: stable budget — focus reveal from a strip end lands on the two-sliver middle (v0.768)', () => {
    // engine.log 12-22 14:49 mon1: focus jumped to the second window while
    // the strip sat at the right end. The old one-side budget re-solved the
    // widths for the end pan and its actualSides filter discarded the anchor
    // plan, so the reveal collapsed to the far left end. The stable two-side
    // budget makes the widths pan-independent: the same 933px share at every
    // pan, the anchor+inset lands on the aligned middle pan, and both edge
    // slivers appear with exact seams.
    const base = { winKeys: ['a', 'b', 'c', 'd'] };
    const widths = [933, 933, 933, 933];
    const atEnd = bandLayout(Object.assign({}, base, { focusIndex: 2, prevOffset: 1812 }));
    assert.strictEqual(atEnd.offset, 1812);
    assert.deepStrictEqual(atEnd.bandWidths, widths);
    const reveal = bandLayout(Object.assign({}, base, { focusIndex: 1, prevOffset: 1812 }));
    assert.strictEqual(reveal.offset, 906);
    assert.deepStrictEqual(reveal.bandWidths, widths);
    assert.deepStrictEqual(reveal.bandGhostSides, ['left', 'right']);
    assert.deepStrictEqual(reveal.offscreenKeys, []);
    assert.deepStrictEqual(reveal.crossingKeys, ['a', 'd']);
    assert.strictEqual(reveal.ghostLaneByKey.a.width, 18);
    assert.strictEqual(reveal.ghostLaneByKey.d.width, 18);
    const b = rectOf(reveal, 'b');
    const c = rectOf(reveal, 'c');
    assert.ok(b.x >= WA.x && b.x + b.width <= WA.x + WA.width, 'focus fully visible');
    assert.strictEqual(b.x - (reveal.ghostLaneByKey.a.x + 18), 18, 'left sliver seam');
    assert.strictEqual(reveal.ghostLaneByKey.d.x - (c.x + c.width), 18, 'right sliver seam');
    // The left-end pan uses the very same widths — no budget drift per pan.
    const atStart = bandLayout(Object.assign({}, base, { focusIndex: 0, prevOffset: 0 }));
    assert.strictEqual(atStart.offset, 0);
    assert.deepStrictEqual(atStart.bandWidths, widths);
});

test('band: default, reset, and soft widths use the same budget', () => {
    const base = { winKeys: ['a', 'b', 'c', 'd'], focusIndex: 1, prevOffset: 500 };
    const fresh = bandLayout(base);
    const soft = bandLayout(Object.assign({}, base, {
        widthOverrides: { a: 1, b: 2, c: 3, d: 4 },
        softWidthKeys: ['a', 'b', 'c', 'd'],
        realizedByKey: { a: { x: 0, width: 1700 }, b: { x: 1800, width: 1700 } },
        minSlicePx: 1,
    }));
    assert.strictEqual(soft.offset, fresh.offset);
    assert.deepStrictEqual(soft.bandWidths, fresh.bandWidths);
    for (const k of fresh.keysInOrder) assert.deepStrictEqual(soft.rectByKey[k], fresh.rectByKey[k]);
    assert.deepStrictEqual(soft.ghostLaneByKey, fresh.ghostLaneByKey);
});

test('band: minSlice and ghost settings do not shrink a full-window share twice', () => {
    const base = { winKeys: ['a', 'b', 'c', 'd'], focusIndex: 1, prevOffset: 500 };
    const normal = bandLayout(base);
    const sliced = bandLayout(Object.assign({}, base, { minSlicePx: 1, ghostSliverPx: 18 }));
    assert.deepStrictEqual(sliced.bandWidths, normal.bandWidths);
    assert.deepStrictEqual(sliced.rectByKey, normal.rectByKey);
    assert.deepStrictEqual(sliced.ghostLaneByKey, normal.ghostLaneByKey);
});

test('band: explicit pinned widths remain exact and may overflow', () => {
    const r = bandLayout({
        winKeys: ['a', 'b', 'c'], focusIndex: 0, prevOffset: 0,
        widthOverrides: { a: 2200 }, minSlicePx: 192,
    });
    assert.strictEqual(r.bandWidths[0], 2200);
    assert.strictEqual(r.bandCellRectByKey.a.width, 2200);
    assert.ok(r.bandCellRectByKey.a.width > WA.width);
    assert.ok(r.bandWidths.reduce((a, b) => a + b, 0) > WA.width);
});

test('band: explicit pins below the automatic floor clamp to 120, while large pins still overflow', () => {
    const r = bandLayout({
        winKeys: ['a', 'b', 'c'], focusIndex: 0, prevOffset: 0,
        widthOverrides: { a: 1, b: 119, c: 2200 }, minSlicePx: 192,
    });
    assert.deepStrictEqual(r.bandWidths, [120, 120, 2200]);
    assert.strictEqual(r.bandCellRectByKey.a.width, 120);
    assert.strictEqual(r.bandCellRectByKey.b.width, 120);
    assert.strictEqual(r.bandCellRectByKey.c.width, 2200);
    assert.ok(r.bandWidths.reduce((sum, width) => sum + width, 0) > WA.width);
});

test('band: repeated fresh resets and soft re-tiles are deterministic', () => {
    const base = { winKeys: ['a', 'b', 'c', 'd'], focusIndex: 1, prevOffset: 0 };
    const first = bandLayout(base);
    const second = bandLayout(base);
    assert.deepStrictEqual(second, first);
    const retiled = bandLayout(Object.assign({}, base, {
        widthOverrides: Object.fromEntries(first.bandWidths.map((w, i) => [String(first.keysInOrder[i]), w])),
        softWidthKeys: first.keysInOrder,
    }));
    assert.deepStrictEqual(retiled, first);
});

test('band: slivers stay inside a nonzero-origin monitor work area', () => {
    const shifted = { x: 1920, y: 30, width: 1884, height: 1000 };
    const r = bandLayout({ winKeys: ['a', 'b', 'c', 'd'], workArea: shifted, focusIndex: 1, prevOffset: 500 });
    for (const k of Object.keys(r.ghostLaneByKey)) {
        const lane = r.ghostLaneByKey[k];
        assert.ok(lane.x >= shifted.x && lane.x + lane.width <= shifted.x + shifted.width);
        // v0.772: straddle-covering lanes, still band-contained.
        assert.ok(lane.width >= 18 && lane.width <= shifted.width);
    }
    assert.strictEqual(r.ghostLaneByKey.a.width, 406);
    assert.strictEqual(r.ghostLaneByKey.c.x + r.ghostLaneByKey.c.width, shifted.x + shifted.width);
    assert.deepStrictEqual(r.bandGhostSides, ['left', 'right']);
});

test('band: focus reveals from one fixed requested-pan width budget', () => {
    const base = {
        winKeys: ['a', 'b', 'c', 'd', 'e', 'f'],
        workArea: { x: 0, y: 0, width: 290, height: 300 },
        columns: 3,
        minWidth: 40,
        innerGap: 0,
        ghostSliverPx: 18,
        prevOffset: 170,
    };
    const first = bandLayout(Object.assign({}, base, { focusIndex: 2 }));
    const second = bandLayout(Object.assign({}, base, { focusIndex: 3 }));
    assert.deepStrictEqual(second.bandWidths, first.bandWidths,
        'changing focus must not choose a different rounding or edge-lane budget');
    // The requested pan and the two focus-reveal pans are different. Their
    // widths are shared, but the final intersections determine the slivers.
    // v0.767: the focus-2 reveal no longer clamps flush — the inset keeps
    // the left neighbour crossing, so both edge slivers appear.
    assert.deepStrictEqual(first.bandGhostSides, ['left', 'right']);
    assert.deepStrictEqual(second.bandGhostSides, ['left', 'right']);

    assert.strictEqual(first.bandCellRectByKey.c.x >= 0
        && first.bandCellRectByKey.c.x + first.bandCellRectByKey.c.width <= 290, true,
    'focus 2 is revealed without changing widths');
    assert.strictEqual(second.bandCellRectByKey.d.x >= 0
        && second.bandCellRectByKey.d.x + second.bandCellRectByKey.d.width <= 290, true,
    'focus 3 is revealed without changing widths');
});

test('band: activation-pan input (hard pin + soft stamps + clamped frames) fills the band', () => {
    // Symptom B (live geometry, 2026-12-22): an activation pan landed on a
    // strip whose visible windows all carried widths — a hard user pin plus
    // engine-soft stamps — while their realized frames were clamped narrow
    // (Muffin did not honour the previous plan). The legacy snap planner
    // retained those widths (unf0 = 0 -> the budget share applied to nobody)
    // and left the leftover as an edge void. The canonical band must fill
    // instead: soft stamps and clamped frames are planner-inert, the hard
    // pin stays exact, and the visible run tiles the band edge to edge.
    const base = { winKeys: ['a', 'b', 'c', 'd'], focusIndex: 2, prevOffset: 0 };
    // Reference: the same strip with ONLY the hard pin — no stale soft
    // stamps, no clamped frames.
    const ref = bandLayout(Object.assign({}, base, { widthOverrides: { a: 638 } }));
    // The symptom-B input on top of it.
    const symptomB = bandLayout(Object.assign({}, base, {
        widthOverrides: { a: 638, b: 969, c: 951, d: 969 },
        softWidthKeys: ['b', 'c', 'd'],
        realizedByKey: {
            a: { x: 0, width: 620 }, b: { x: 638, width: 933 },
            c: { x: 1589, width: 933 }, d: { x: 2540, width: 933 },
        },
        focusRealized: { x: 1589, width: 200 },
    }));
    assert.deepStrictEqual(symptomB.bandWidths, ref.bandWidths,
        'soft stamps and clamped frames must be planner-inert');
    for (const k of ref.keysInOrder) {
        assert.deepStrictEqual(symptomB.rectByKey[k], ref.rectByKey[k],
            `rect ${k} drifted under the symptom-B input`);
    }
    // The band is actually FILLED: the focus window is fully visible (v0.767
    // insets it off the flush-right landing), the strip's left-most window
    // crosses the band edge with a sliver and the right neighbour keeps the
    // opposite sliver — no edge void on either side. v0.770: every page
    // shares the canonical min-base budget, so the anchor landing (offset
    // 611) puts window a — not b — across the left edge; b is fully visible.
    const a = symptomB.rectByKey.a;
    const b = symptomB.rectByKey.b;
    const c = symptomB.rectByKey.c;
    const d = symptomB.rectByKey.d;
    assert.ok(a.x < WA.x, 'the left-most window reaches past the band edge (no left void)');
    assert.ok(b.x >= WA.x, 'the inner left neighbour is fully visible');
    assertBandSeam(a, b, 18);
    assertBandSeam(b, c, 18);
    assert.ok(c.x >= WA.x && c.x + c.width <= WA.x + WA.width,
        'the focus window is fully visible');
    assertBandSeam(c, d, 18);
    assert.ok(d.x >= WA.x + WA.width - 18,
        'the right neighbour keeps an 18px sliver (no right void)');

    // Contrast: the legacy snap planner on the SAME input retains the
    // clamped frames and leaves an edge void — this is the bug the band
    // dispatch (v0.763) removes.
    const legacy = computeScrollLayout(Object.assign({
        workArea: WA, columns: 2, minWidth: 120, innerGap: 18,
        ghostSliverPx: 18, minSlicePx: 192, mode: 'snap', snapSide: 'right',
    }, base, {
        widthOverrides: { a: 638, b: 969, c: 951, d: 969 },
        softWidthKeys: ['b', 'c', 'd'],
        realizedByKey: {
            a: { x: 0, width: 620 }, b: { x: 638, width: 933 },
            c: { x: 1589, width: 933 }, d: { x: 2540, width: 933 },
        },
        focusRealized: { x: 1589, width: 200 },
    }));
    const leftMost = Math.min(...Object.values(legacy.rectByKey).map(r => r.x));
    assert.ok(leftMost > WA.x,
        `legacy snap retains the clamped widths and leaves an edge void (leftMost=${leftMost})`);
});

test('band: pinned overflow also uses one focus-independent width budget', () => {
    const base = {
        winKeys: ['a', 'b', 'c', 'd'],
        workArea: { x: 0, y: 0, width: 941, height: 400 },
        columns: 2,
        minWidth: 80,
        innerGap: 0,
        ghostSliverPx: 18,
        prevOffset: 483,
        widthOverrides: { a: 521 },
    };
    const first = bandLayout(Object.assign({}, base, { focusIndex: 1 }));
    const second = bandLayout(Object.assign({}, base, { focusIndex: 2 }));
    assert.strictEqual(first.bandWidths[0], 521);
    assert.deepStrictEqual(second.bandWidths, first.bandWidths);
    // Focus may reveal a different final pan; sliver topology follows that
    // pan rather than being required to be identical across the two runs.
    // v0.767: the focus-2 reveal insets off the flush lo clamp, so the right
    // neighbour keeps its sliver too.
    assert.deepStrictEqual(first.bandGhostSides, ['left', 'right']);
    assert.deepStrictEqual(second.bandGhostSides, ['left', 'right']);
});

test('band: mixed-pin strip keeps ONE budget across the whole focus cycle (v0.770)', () => {
    // Incident shape (engine.log 12-22 16:30 mon1): strip [Disks, Skischule,
    // Downloads, OC] with hard pins on the two OUTER windows (976 / 820).
    // The old per-page share depended on which page the current pan showed:
    // the page carrying Disks (976) produced an 882 auto share, the page
    // carrying Downloads (820) produced 1038, and cycling focus resized the
    // autos back and forth (882 <-> 1038) — the pan x-coordinate resized
    // windows. The canonical budget is the min across candidate pages, so
    // every pan and every focus shares ONE width set.
    const strip = { winKeys: ['d', 's', 'l', 'o'], widthOverrides: { d: 976, l: 820 } };
    let ref = null;
    for (let fi = 0; fi < 4; fi++) {
        for (const prevOffset of [0, 798, 1658, 1970]) {
            const r = bandLayout(Object.assign({}, strip, { focusIndex: fi, prevOffset }));
            if (ref === null) ref = r.bandWidths;
            assert.deepStrictEqual(r.bandWidths, ref,
                `focus ${fi} / prevOff ${prevOffset} chose a different budget`);
        }
    }
    // The min-base page is the one carrying the 976 pin: 1920 - 976 - 54
    // (two ghost sides) = 890 for the single auto slot. Never the 1046 the
    // Downloads page would have offered.
    assert.deepStrictEqual(ref, [976, 890, 820, 890]);
    // The promise the incident broke: the Disks page never overflows —
    // 976 + 890 = 1866 fits the band with room for the right sliver.
    assert.ok(976 + 890 <= WA.width);
});

// ---------------------------------------------------------------------------
// v0.767: the anchor pan's clamp insets off a flush landing. A far jump can
// clamp the requested offset onto the flush bound (the focus lands exactly
// at the work-area edge); the neighbour on that side then only TOUCHES the
// edge — touching is not crossing — so no ghost lane appears and the middle
// pan loses its edge sliver. The clamp now insets by one ghost-side
// reservation (ghostW + innerGap/2) when the landing is a true middle pan
// (flush bound strictly inside 0/maxOffset) with a slot on that side, so the
// neighbour crosses and its lane appears with an exact innerGap seam. The
// guard blocks the inset when it would push an oversized focus off the work
// area. Strip ends and interior pans are untouched.
// ---------------------------------------------------------------------------

test('band: clamped far-right jump insets — both edge slivers with exact seams', () => {
    const r = bandLayout({ winKeys: ['a', 'b', 'c', 'd'], focusIndex: 1, prevOffset: 950 });
    // The requested pan clamps onto the hi bound (933: focus flush left);
    // v0.767 insets by 18 + 9 -> 906.
    assert.strictEqual(r.offset, 906);
    assert.deepStrictEqual(r.bandGhostSides, ['left', 'right']);
    assert.deepStrictEqual(r.offscreenKeys, []);
    assert.deepStrictEqual(r.crossingKeys, ['a', 'd']);
    const a = rectOf(r, 'a');
    const b = rectOf(r, 'b');
    const c = rectOf(r, 'c');
    const d = rectOf(r, 'd');
    // Focus fully visible, inset from both edges.
    assert.ok(b.x >= WA.x + 18 && b.x + b.width <= WA.x + WA.width - 18,
        'focus fully visible');
    // Left sliver: a's frame ends exactly at the lane; exact 18px seams all
    // the way across the band.
    assert.strictEqual(a.x + a.width, WA.x + 18, 'left neighbour ends at the sliver lane');
    assertBandSeam(a, b, 18);
    assertBandSeam(b, c, 18);
    assertBandSeam(c, d, 18);
    // Right sliver: d's frame starts exactly at the lane.
    assert.strictEqual(d.x, WA.x + WA.width - 18, 'right neighbour starts at the sliver lane');
});

test('band: clamped far-left jump insets — both slivers appear, focus fully visible', () => {
    const r = bandLayout({ winKeys: ['a', 'b', 'c', 'd'], focusIndex: 2, prevOffset: 0 });
    // v0.768 stable budget: the far jump clamps onto the lo bound (879) and
    // insets to the aligned middle pan (906). Both neighbours straddle an
    // edge with exact 18px seams; nothing sits fully offscreen any more.
    assert.strictEqual(r.offset, 906);
    assert.deepStrictEqual(r.bandGhostSides, ['left', 'right']);
    assert.deepStrictEqual(r.offscreenKeys, []);
    assert.deepStrictEqual(r.crossingKeys, ['a', 'd']);
    const b = rectOf(r, 'b');
    const c = rectOf(r, 'c');
    const d = rectOf(r, 'd');
    assert.ok(c.x >= WA.x && c.x + c.width <= WA.x + WA.width - 18,
        'focus fully visible with margin');
    assertBandSeam(b, c, 18);
    assertBandSeam(c, d, 18);
    assert.strictEqual(b.x - (r.ghostLaneByKey.a.x + 18), 18, 'left sliver seam');
    assert.strictEqual(d.x, WA.x + WA.width - 18, 'right sliver at the lane');
});

test('band: far jump onto a pinned strip no longer lands flush (incident shape)', () => {
    // engine.log 12-22: a far jump clamped the focus flush at the work-area
    // edge with the neighbours merely touching — no ghost lane, sliver-less
    // edges. The planner must now keep the focus fully visible; the stable
    // budget insets the landing into an interior pan (93 < maxOffset 221),
    // so the band contract shows BOTH edge slivers with exact seams. The
    // flush hi landing is gone either way.
    const base = {
        winKeys: ['a', 'b', 'c', 'd'], focusIndex: 1,
        widthOverrides: { a: 120, b: 955, c: 946, d: 120 },
    };
    for (const prevOffset of [221, 946]) {
        const r = bandLayout(Object.assign({}, base, { prevOffset }));
        assert.notStrictEqual(r.offset, 120, 'no flush landing at the hi bound');
        const b = rectOf(r, 'b');
        assert.ok(b.x >= 0 && b.x + b.width <= WA.width, 'focus fully visible');
        assert.ok(b.x > 0, 'focus is not flush against the left edge');
        assert.deepStrictEqual(r.offscreenKeys, ['d']);
        assert.deepStrictEqual(r.bandGhostSides, ['left', 'right']);
        const a = rectOf(r, 'a');
        const c = rectOf(r, 'c');
        assertBandSeam(a, b, 18);
        assertBandSeam(b, c, 18);
        assert.ok(a.x < WA.x && a.x + a.width > WA.x,
            'the left crossing neighbour reaches the left lane');
        assert.ok(c.x < WA.x + WA.width && c.x + c.width > WA.x + WA.width - 18,
            'the crossing neighbour reaches the right lane');
    }
});

test('band: oversized focus clamps flush — the inset guard keeps it fully visible', () => {
    // widths[focus] = 1900 > wa.width - 27: insetting would push the focus
    // off the work area, so the guard blocks and the flush hi landing stays.
    const r = bandLayout({
        winKeys: ['a', 'b', 'c', 'd'], focusIndex: 1, prevOffset: 99999,
        widthOverrides: { a: 120, b: 1900, c: 120, d: 120 },
    });
    const bCell = r.bandCellRectByKey.b;
    assert.strictEqual(bCell.x, 0, 'flush hi landing preserved');
    assert.ok(bCell.x >= 0 && bCell.x + bCell.width <= WA.width, 'focus fully on screen');
});

test('band: strip-end pans keep the flush contract — no inset', () => {
    // Focus a at the strip start: the bound is 0, not interior -> no inset.
    const left = bandLayout({ winKeys: ['a', 'b', 'c', 'd'], focusIndex: 0, prevOffset: 0 });
    assert.strictEqual(left.offset, 0);
    assert.strictEqual(rectOf(left, 'a').x, WA.x, 'focus flush at the strip start');
    // Focus d at the strip end: the bound equals maxOffset -> no inset.
    const right = bandLayout({ winKeys: ['a', 'b', 'c', 'd'], focusIndex: 3, prevOffset: 99999 });
    const dCell = right.bandCellRectByKey.d;
    assert.strictEqual(dCell.x + dCell.width, WA.x + WA.width, 'focus flush at the strip end');
});
