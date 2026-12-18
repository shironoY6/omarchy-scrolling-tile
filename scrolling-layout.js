/* scrolling-layout.js — horizontal strip layout for hyprmon's per-monitor
 * "scrolling" mode (toggle with scrollingToggleHotkey, e.g. Super+L).
 *
 * Tiled windows sit in a single horizontal row in stable order, each taking
 * the full work-area height. The VISIBLE columns (visible = min(columns, N))
 * always fill the work area exactly — no wasted empty column — so one window
 * fills the screen and more give a pannable strip. The strip pans so the
 * focused window stays in view (clamped like a list scroller).
 *
 * Width overrides (v0.689): a window the user manually resized keeps that
 * width (passed in via `widthOverrides`, keyed by window key, in px). The
 * unfixed visible windows share whatever is left of the work area; if the
 * overrides alone overflow (or undershoot) the visible area they are scaled
 * proportionally so the visible columns still fill it exactly.
 *
 * Containment (park mode, default): windows outside the viewport are NEVER
 * placed off the monitor (on multi-monitor setups that would make Muffin
 * reassign them to the neighboring monitor). Instead they are pinned exactly
 * on top of the leftmost/rightmost visible window and reported in
 * `offscreenKeys` so the caller can lower them out of sight.
 *
 * Overflow mode (v0.692, `mode: 'overflow'`) — Omarchy-style, anchor-first:
 *   - ANCHOR FIRST: the focused window's rect is computed exactly — fully
 *     visible when possible, panned by the smallest motion from the previous
 *     offset (its cut edge snaps to the screen edge only when needed);
 *     windows wider than the viewport are left-aligned.
 *   - VIRTUAL POSITIONS FROM SIZES: every other window's position is derived
 *     purely from the widths (cumulative strip positions, panned by the
 *     anchor offset). Oversized windows keep their width — no proportional
 *     rescaling.
 *   - CLAMP-AWARE REALIZATION: Muffin clamps every programmatic geometry
 *     change to the X screen bounds (frame_x <= screen_right - frame_w), so
 *     a virtual position that would protrude lands clamped at the screen
 *     edge — on top of the focused window when raised (the overlap bug).
 *     Therefore the caller is told exactly what to lower:
 *       - `offscreenKeys`: off-view windows. Parking sides (inner edges /
 *         unknown): pinned on the edge visible window. Overflow sides: kept
 *         at their TRUE strip position (the WM clamps it to the screen edge).
 *       - `crossingKeys`: IN-VIEW windows whose rect reaches past the work
 *         area — protruding past the screen edge or onto the neighboring
 *         monitor. The focused window is never in this list. The caller
 *         lowers them to the VERY BOTTOM so they can never mask windows on
 *         the other monitor (e.g. a YouTube window).
 *   - CLICKABLE PEEK via anchor slack (`peekPx` > 0): when the focused
 *     window is snapped to an overflow-side edge and a neighbour sits
 *     off-view there, the anchor keeps `peekPx` of slack between its cut
 *     edge and the screen edge, so the (clamped, lowered) neighbour shows a
 *     clickable sliver in that slack. Parking sides never slack (the sliver
 *     would sit over the neighbor monitor).
 *   - OVERLAP-FREE FOCUS (v0.693): Muffin clamps a neighbour whose rect was
 *     cut on a PARKING side back onto the work-area edge while keeping its
 *     width, so its realized rect slides into the focused window and the
 *     focus masks it. Only the focused window is therefore pushed clear of
 *     those realized rects; a push that leaves the monitor makes it yield
 *     width (>= minW), and a push with no feasible spot is reverted. Parked
 *     stack-under pairs, crossing windows and the peek-slack neighbour are
 *     intentional overlaps and stay untouched.
 *   - FOCUS HOLD / ZERO-MOTION ACTIVATE (v0.694): the anchor pan above only
 *     looks at VIRTUAL slots, so activating a window whose virtual slot is
 *     cut on the overflow side re-pans the strip even though Muffin already
 *     clamps that window flush at the overflow edge, fully on-screen (it just
 *     sits lowered behind its neighbour). Activating it should then cost ZERO
 *     motion — only the raise — which is the minimum transition. Therefore:
 *     if the focused window's virtual slot at the PREVIOUS offset still
 *     intersects the viewport, is not cut on a parking side, and fits the
 *     monitor width, hold that offset (peek slack and the focus push are
 *     skipped). The (minor) overlap with the lowered neighbour stays by
 *     design; windows never move just because focus moved onto them.
 *   - REALIZED-RECT GATE (v0.695): the hold is only for windows already
 *     realized (nearly) fully on this monitor. The caller passes the focused
 *     window's live frame rect as `focusRealized` ({x, width}); if it protrudes
 *     far past a monitor edge the window is parked off-view with just a peek
 *     sliver, and activating it must PAN it into view — holding there would
 *     freeze it off-screen. Missing rect => no hold (pan is the safe minimum).
 *   - NEIGHBOUR-MASK GATE (v0.696): the hold also declines when raising the
 *     focus would COMPLETELY cover an in-view neighbour (the focus's clamped
 *     rect fully spans the neighbour's virtual slot): the frozen "behind"
 *     state would leave that neighbour masked. The anchor pan + pass-4 push
 *     then rearrange: neighbour flush-left on top of the parked window,
 *     focus pushed clear and fully visible. Partial overlap still holds.
 *   - PUSH-ON-RESIZE (v0.704, `pushKey`): the window the user is resizing keeps
 *     the position the grab left it at, and every other window is placed
 *     end-to-end in strip order around it, so the width it gains pushes the
 *     neighbours away from it (earlier windows left, later windows right) until
 *     they leave the screen. Resizing must not re-anchor the strip on a screen
 *     edge — that is the activation snap's job — and in push mode the park-on-edge
 *     copy stands down, because a window pushed off-screen must stay pushed. This
 *     is what the user described: brave (last) expanding pushes terminal and nemo
 *     to the left; terminal (middle) expanding toward the right pushes brave right
 *     by exactly what terminal gained. Applying the snap instead while the grab was
 *     live was the position-swap bug: the grabbed window cannot move, so the
 *     neighbours landed around a position it could never reach.
 *   - GUARANTEED OVERFLOW SLICE (v0.697): the rightmost cut slot keeps at
 *     least `minSlicePx` of its width visible; thinner slack makes the
 *     preceding columns yield width proportionally (never below minW), so an
 *     overflow window never vanishes completely behind its neighbours.
 *   - SLICE GATE (v0.697): a second way to earn the focus hold — an overflow
 *     window whose virtual slot still shows >= 25% of its width (the
 *     deliberate "cut at the screen edge" state, e.g. the half-visible last
 *     column) holds the previous offset on activation: every column stays
 *     side by side and only the raise happens. A thinner peek sliver still
 *     pans into view (v0.695); a fully off-view slot always pans.
 *   - FOCUS SNAP (v0.698, `mode: 'snap'`) — the user's activation rule, used
 *     when the focused window is already part of the strip:
 *       - focus fully realized on the monitor => the CALLER holds (zero
 *         motion) and never reaches this mode;
 *       - otherwise the focus is snapped flush to the work-area edge on the
 *         side it came from (`snapSide`: 'left' | 'right', decided by the
 *         realized rect's center vs the monitor center) keeping its REALIZED
 *         width, and every other window is placed adjacently in strip order,
 *         extending away from the snapped edge. Widths come from realized
 *         rects FIRST (what is on screen keeps the size it was arranged
 *         with), then width overrides, then an even share.
 *         Hold, peek slack, the slice yield and the pass-4 push all stand
 *         down: the snapped edge is the promise. Windows that no longer fit
 *         are cut / parked / lowered exactly as in overflow mode, so a
 *         protruding window still goes behind the other monitor's windows.
 *   - CROPPED-ACTIVATION SLIVER (v0.708, `snapPeekPx`): the activation snap
 *     must not hide the neighbour on the cropped side. When that neighbour
 *     exists and the focus has room to inland, the anchor moves `snapPeekPx`
 *     away from the snapped edge, so the neighbour becomes a crossing window
 *     (caller: minimize + ghost) and keeps a thin clickable ghost sliver at
 *     the work-area edge; the focus stays fully visible. With no neighbour on
 *     the cropped side, no room, or `snapPeekPx` 0, the v0.698 flush snap is
 *     the fallback (an inland shift with no neighbour would open a wallpaper
 *     band instead of a sliver).
 *   - REVEAL EDGE SHRINK (v0.703, `computeRevealEdgeShrink`, hotkey): the fill
 *     stays as it is; when the in-view windows reach the overflow edge, Muffin's
 *     mandatory on-screen band for the off-view window (clamp(width/4, 10, 75))
 *     lands on top of them, so its sliver is covered. On request, the function
 *     reports the smallest SHRINK of the in-view windows that leaves
 *     `band + inner gap` free at the edge — never a grow, never below the tile
 *     minimum, and only within `maxShrinkPx`; a bigger change is reported without
 *     being applied. Shrinking can only open space at the far edge, so a window
 *     lying before the first in-view window (a left-side reveal) is not shrinkable.
 *   - HOLD ANCHOR (v0.703, `holdAnchor`): the retile that applies a reveal keeps the
 *     pan it has — the offset is the previous one and the peek slack, the slice yield
 *     and the focus push stand down, so the band region the shrink opened stays at the
 *     overflow edge instead of being re-covered by the re-panned columns.
 */

const { applyInnerGapsToRect } = require('./window-utils');

function _clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
}

// v0.697: minimum fraction of the focused window's width that must stay
// visible in its virtual slot for the SLICE GATE to earn a focus hold.
const HOLD_SLICE_MIN_FRAC = 0.25;

// v0.703: Muffin's minimum on-screen band (src/core/constraints.c,
// constrain_partially_onscreen, the highest-priority constraint): every move
// must keep clamp(width/4, 10, 75) px of the window inside the on-screen
// region, so a normal window can NEVER be placed fully off the screen. An
// off-view strip window is therefore pulled back to the work-area edge by at
// least this much, and its sliver is only visible when the in-view windows
// leave that region free.
function minOnscreenBandPx(width) {
    const w = Math.floor(Number(width) || 0);
    if (w <= 0) return 0;
    return _clamp(Math.floor(w / 4), 10, 75);
}

function computeScrollLayout(opts) {
    const o = (opts && typeof opts === 'object') ? opts : Object.create(null);
    const keys = Array.isArray(o.winKeys) ? o.winKeys : [];
    const n = keys.length;
    const wa = o.workArea;

    const out = { rectByKey: Object.create(null), keysInOrder: [], offset: 0, offscreenKeys: [], crossingKeys: [], parkSideByKey: Object.create(null) };
    if (!n || !wa) return out;

    const colsRaw = Math.floor(Number(o.columns) || 2);
    const cols = Math.max(1, Math.min(8, colsRaw));
    const visible = Math.min(cols, n);
    const minW = Math.max(40, Math.floor(Number(o.minWidth) || 40));
    const mode = (o.mode === 'overflow' || o.mode === 'snap') ? 'overflow' : 'park';
    // v0.698: 'snap' runs the overflow machinery with the focus rule forced:
    // the anchor lands flush on a work-area edge, learned overrides win over
    // realized widths (realized is the fallback), and the hold / peek /
    // slice-yield / push passes stand down.
    const snapMode = (o.mode === 'snap');

    // v0.704: PUSH-ON-RESIZE anchor. The window the user resized keeps the position
    // the grab left it at, and every other window is placed end-to-end in strip order
    // around it — so the width it gains pushes the neighbours away from it: windows
    // earlier in the order go left, windows later in the order go right. Resizing
    // does not re-anchor the strip on a screen edge; that is the activation snap's
    // job. Both behaviours the user described follow from this one rule:
    //   brave (last) expanding pushes terminal and nemo to the left;
    //   terminal (middle) expanding toward the right pushes brave right by exactly
    //   what terminal gained.
    const pushKeyRaw = (o.pushKey === null || o.pushKey === undefined) ? null : String(o.pushKey);
    const pushIdx = pushKeyRaw ? keys.indexOf(pushKeyRaw) : -1;
    const pushMode = pushIdx >= 0;

    // v0.703: HOLD ANCHOR (the reveal retile). The reveal promise is "fill as it
    // is, shrink only": the strip must not re-pan, otherwise the freed band region
    // moves to the opposite side and the sliver is covered again. The offset stays
    // the previous one and the passes that could move or re-rescale widths (peek
    // slack, the slice yield, the focus push) stand down — the plan already
    // guarantees the band region is free.
    const holdAnchor = !!o.holdAnchor;

    const overrides = (o.widthOverrides && typeof o.widthOverrides === 'object') ? o.widthOverrides : null;
    const overrideWidth = (j) => {
        const ow = Math.floor(Number(overrides ? overrides[String(keys[j])] : 0));
        if (!Number.isFinite(ow) || ow <= 0) return 0;
        // Park mode clamps an override to the work area (it must fit the
        // visible columns); overflow mode only enforces the minimum so an
        // oversized window really keeps its size and protrudes.
        return (mode === 'overflow')
            ? Math.max(minW, ow)
            : Math.max(minW, Math.min(wa.width, ow));
    };

    const rawFi = o.focusIndex;
    const fi = (rawFi === null || rawFi === undefined || rawFi === '')
        ? NaN
        : Math.floor(Number(rawFi));
    const prevOff = Math.floor(Number(o.prevOffset) || 0);
    const innerGap = Math.max(0, Math.floor(Number(o.innerGap) || 0));

    if (mode === 'park') {
        // ---- classic behavior (v0.689): index-based panning, visible
        // columns fill the work area exactly, off-view windows parked. ----
        const maxOffset = Math.max(0, n - visible);
        let offset;
        if (Number.isFinite(fi) && fi >= 0 && fi < n) {
            offset = _clamp(fi, 0, maxOffset);
        } else {
            offset = _clamp(prevOff, 0, maxOffset);
        }
        out.offset = offset;

        const widths = new Array(n).fill(0);
        const visStart = offset;
        const visEnd = Math.min(n, offset + visible);
        let fixedVis = 0;
        let unfVis = 0;
        for (let j = visStart; j < visEnd; j++) {
            const w = overrideWidth(j);
            if (w) { widths[j] = w; fixedVis += w; } else unfVis++;
        }
        if (unfVis > 0) {
            let avail = wa.width - fixedVis;
            if (fixedVis > 0 && avail < unfVis * minW) {
                // Overrides overflow the visible area: scale them down so the
                // unfixed windows keep at least minW (no squeezed slot that an
                // app with a large WM minimum would clamp and overflow into its
                // neighbour).
                const scale = Math.max(0, wa.width - unfVis * minW) / fixedVis;
                fixedVis = 0;
                for (let j = visStart; j < visEnd; j++) {
                    if (widths[j]) { widths[j] = Math.max(minW, Math.floor(widths[j] * scale)); fixedVis += widths[j]; }
                }
                avail = wa.width - fixedVis;
            }
            const unfW = Math.max(minW, Math.floor(avail / unfVis));
            for (let j = 0; j < n; j++) if (!widths[j]) widths[j] = unfW;
        } else {
            // Every visible window has an override: scale them to fill the area.
            if (fixedVis !== wa.width) {
                const scale = wa.width / fixedVis;
                for (let j = visStart; j < visEnd; j++) widths[j] = Math.max(minW, Math.floor(widths[j] * scale));
            }
            for (let j = 0; j < n; j++) {
                if (!widths[j]) widths[j] = overrideWidth(j) || Math.max(minW, Math.floor(wa.width / visible));
            }
        }

        const cum = new Array(n + 1);
        cum[0] = 0;
        for (let j = 0; j < n; j++) cum[j + 1] = cum[j] + widths[j];

        for (let j = 0; j < n; j++) {
            const k = String(keys[j]);
            const rect = {
                x: wa.x + (cum[j] - cum[offset]),
                y: wa.y,
                width: widths[j],
                height: wa.height,
            };
            out.rectByKey[k] = applyInnerGapsToRect(rect, wa, innerGap);
            out.keysInOrder.push(k);
        }

        // Containment: park off-view windows exactly on the edge visible window
        // (they get lowered by the caller) so nothing ever leaves this monitor.
        // Copy the edge rect wholesale (x, y, width, height) — keeping the
        // parked window's own dimensions would let it peek out around the edge
        // window and look like an overlap.
        if (visible < n) {
            const visEnd2 = offset + visible; // exclusive
            const leftRect = out.rectByKey[String(keys[offset])];
            const rightRect = out.rectByKey[String(keys[visEnd2 - 1])];
            for (let j = 0; j < n; j++) {
                if (j >= offset && j < visEnd2) continue;
                const k = String(keys[j]);
                const onLeft = (j < offset);
                const edge = onLeft ? leftRect : rightRect;
                out.rectByKey[k] = { x: edge.x, y: edge.y, width: edge.width, height: edge.height };
                // v0.743: the parked side — the caller's ghost marks a parked
                // slot with a thin sliver at THIS edge, never the full copy.
                out.parkSideByKey[k] = onLeft ? 'left' : 'right';
                out.offscreenKeys.push(k);
            }
        }

        return out;
    }

    // ---- overflow mode (v0.692): anchor-first, clamp-aware ----

    // Pass 1: SIZES. An index-based offset (focused window, else previous
    // pan) picks the set of windows whose widths we distribute; this keeps
    // the choice stable and independent of the final (width-based) pan.
    const maxOffIdx = Math.max(0, n - visible);
    const off0 = Number.isFinite(fi) && fi >= 0 && fi < n
        ? _clamp(fi, 0, maxOffIdx)
        : _clamp(prevOff, 0, maxOffIdx);

    // v0.698/v0.705: realized widths. A window already on screen keeps the size
    // it was realized with — the zero-motion promise: a manual arrangement is
    // never rescaled behind the user's back. Learned overrides (drag-resized
    // widths) win over the realized frame; the realized frame is the fallback
    // and is UN-PADDED by the inner-gap padding that applyInnerGapsToRect()
    // re-applies below, so repeated retiles never shave a few px off every
    // window (shrink feedback loop). v0.705: honored in PLAIN overflow mode
    // too — otherwise every non-push re-tile re-scaled the unfixed visible
    // windows into the leftover of the learned overrides (the "squeezed
    // neighbour" the user saw on hover), which is the opposite of the
    // push-on-resize model: neighbours keep their width and protrude.
    const realized = (o.realizedByKey && typeof o.realizedByKey === 'object') ? o.realizedByKey : null;
    const gapHalfA = Math.floor(innerGap / 2);
    const gapHalfB = Math.ceil(innerGap / 2);
    const realizedWidth = (j) => {
        if (!realized) return 0;
        const r = realized[String(keys[j])];
        if (!r) return 0;
        const rw = Math.floor(Number(r.width));
        if (!Number.isFinite(rw) || rw <= 0) return 0;
        const EPS = 1; // tolerate rounding, mirrors applyInnerGapsToRect()
        const padL = (Math.abs(r.x - wa.x) <= EPS) ? 0 : gapHalfA;
        const padR = (Math.abs((r.x + r.width) - (wa.x + wa.width)) <= EPS) ? 0 : gapHalfB;
        const content = rw + padL + padR;
        return Math.max(minW, Math.min(wa.width, content));
    };

    let fixed0 = 0;
    let unf0 = 0;
    if (snapMode || pushMode) {
        // Snap distributes over the WHOLE strip: its offset is width-based,
        // so the index-based visible window set would be the wrong basis.
        // Push does too: the anchor's position comes from the resized window,
        // and every other window's width is its own (realized or learned), so
        // nothing here may be re-rescaled.
        for (let j = 0; j < n; j++) {
            const w = overrideWidth(j) || realizedWidth(j);
            if (w) fixed0 += w; else unf0++;
        }
    } else {
        const end0 = Math.min(n, off0 + visible);
        for (let j = off0; j < end0; j++) {
            const w = overrideWidth(j) || realizedWidth(j);
            if (w) fixed0 += w; else unf0++;
        }
    }
    // Unfixed windows share what is left of the work area. NO proportional
    // rescaling of overrides here: an oversized window keeps its width and
    // protrudes (that is the whole point of overflow mode).
    const slotW = (unf0 > 0)
        ? Math.max(minW, Math.floor((wa.width - fixed0) / unf0))
        : Math.max(minW, Math.floor(wa.width / visible));

    const widths = new Array(n);
    for (let j = 0; j < n; j++) widths[j] = overrideWidth(j) || realizedWidth(j) || slotW;

    let cum = new Array(n + 1);
    cum[0] = 0;
    for (let j = 0; j < n; j++) cum[j + 1] = cum[j] + widths[j];

    // v0.697: GUARANTEED OVERFLOW SLICE. The rightmost window whose virtual
    // slot is cut on the overflow side keeps at least `minSlicePx` of its
    // width visible: when the slack left of the screen edge is thinner, the
    // preceding columns yield width proportionally (never below minW) so the
    // overflow window always shows a clickable slice instead of vanishing
    // behind them. A slot that starts fully off-view is left alone — it stays
    // reachable by panning it into view on activation. The focused window is
    // never shrunk; only the columns before it yield.
    const minSlice = Math.max(0, Math.floor(Number(o.minSlicePx) || 0));
    if (minSlice > 0 && !snapMode && !holdAnchor && !pushMode) {
        let cutJ = -1;
        for (let j = 0; j < n; j++) {
            if (cum[j] >= wa.width) break;          // slot starts off-view: worse, skip
            if (cum[j + 1] > wa.width) { cutJ = j; break; } // first cut slot
        }
        if (cutJ >= 0) {
            const slice = wa.width - cum[cutJ];
            let yieldTotal = 0;
            for (let j = 0; j < cutJ; j++) yieldTotal += widths[j];
            if (slice < minSlice && yieldTotal > 0) {
                const deficit = minSlice - slice;
                const scaled = new Array(cutJ);
                let yielded = 0;
                for (let j = 0; j < cutJ; j++) {
                    const w = Math.max(minW, Math.floor(widths[j] - deficit * (widths[j] / yieldTotal)));
                    scaled[j] = w;
                    yielded += widths[j] - w;
                }
                // Rounding leftovers: take from the largest yielding column.
                let rest = deficit - yielded;
                if (rest > 0) {
                    let big = 0;
                    for (let j = 1; j < cutJ; j++) if (scaled[j] > scaled[big]) big = j;
                    if (scaled[big] > minW) {
                        const take = Math.min(rest, scaled[big] - minW);
                        scaled[big] -= take;
                        rest -= take;
                    }
                }
                if (rest <= 0) {
                    for (let j = 0; j < cutJ; j++) widths[j] = scaled[j];
                }
            }
        }
    }

    cum = new Array(n + 1);
    cum[0] = 0;
    for (let j = 0; j < n; j++) cum[j + 1] = cum[j] + widths[j];
    const total = cum[n];
    const maxOffset = Math.max(0, total - wa.width);

    // Pass 2: ANCHOR — the focused window's exact rect comes FIRST. It is
    // fully visible when possible; the strip pans by the smallest motion
    // from the previous offset (its cut edge snaps to the screen edge only
    // when the feasible range forces it). All other windows' positions are
    // then derived purely from the sizes (pass 3).
    const focusFits = Number.isFinite(fi) && fi >= 0 && fi < n;
    const focusFitsViewport = focusFits && widths[fi] <= wa.width;
    let loBound = 0;
    let hiBound = 0;
    let offset;
    if (pushMode) {
        // The anchor reproduces the resized window's realized x exactly, so the
        // push propagates through the order: the neighbours land end-to-end around
        // the position the grab left it at. Mirrors applyInnerGapsToRect(): a rect
        // flush on the work-area edge carries no left pad. Deliberately NOT clamped
        // to the feasible range — clamping here is what re-anchors the strip on a
        // screen edge and moves the window the user just placed.
        const pr = realized ? realized[pushKeyRaw] : null;
        if (pr && Number.isFinite(pr.x)) {
            const pad = (Math.abs(pr.x - wa.x) <= 1) ? 0 : gapHalfA;
            offset = cum[pushIdx] + pad - (pr.x - wa.x);
        } else {
            offset = _clamp(prevOff, 0, maxOffset);
        }
    } else if (holdAnchor) {
        // v0.703: the reveal keeps the pan it has; only the widths change.
        offset = _clamp(prevOff, 0, maxOffset);
    } else if (snapMode && focusFits) {
        // v0.708: CROPPED-ACTIVATION SLIVER — a cropped activation no longer
        // snaps flush to the work-area edge when that would hide the neighbour
        // on the cropped side entirely. The anchor moves inland by
        // `snapPeekPx` instead, so that neighbour becomes a crossing window
        // (the caller minimizes + ghosts it) and keeps a thin clickable ghost
        // sliver at the edge while the focus stays FULLY visible. Falls back
        // to the v0.698 flush snap when: no sliver requested, no neighbour
        // exists on the cropped side (nothing to keep clickable — an inland
        // shift would only open a wallpaper band), or the focus is so wide
        // there is no room to inland without cutting the focus itself.
        const sliver = Math.max(0, Math.floor(Number(o.snapPeekPx) || 0));
        const hasNb = (o.snapSide === 'right') ? (fi + 1 < n) : (fi - 1 >= 0);
        const room = wa.width - widths[fi];
        const flush = (o.snapSide === 'right')
            ? (cum[fi + 1] - wa.width)   // focus right edge on the viewport right
            : cum[fi];                    // focus left edge on the viewport left
        offset = (sliver > 0 && hasNb && sliver <= room)
            ? ((o.snapSide === 'right') ? (flush + sliver) : (flush - sliver))
            : flush;
    } else if (focusFitsViewport) {
        // Feasible offsets: left edge at/past viewport left and right edge
        // at/before viewport right => offset in [loBound, hiBound]. Take the
        // point closest to the previous pan (smallest motion).
        loBound = cum[fi + 1] - wa.width;
        hiBound = cum[fi];
        offset = _clamp(_clamp(prevOff, loBound, hiBound), 0, maxOffset);
    } else if (focusFits) {
        // Wider than the viewport: full visibility is impossible; show the
        // window's left part (left edge at the viewport left), as far as the
        // strip end allows.
        offset = _clamp(cum[fi], 0, maxOffset);
    } else {
        offset = _clamp(prevOff, 0, maxOffset);
    }

    // Pass 2c: FOCUS HOLD (v0.694) — zero-motion activate. If the focused
    // window is already realized on-screen at the PREVIOUS offset, activating
    // it should cost ZERO motion — only the raise — which is the minimum
    // transition. Its virtual slot may be cut on the overflow side only:
    // Muffin clamps programmatic geometry to the CURRENT monitor, so such a
    // slot lands clamped flush at the monitor edge keeping its width — fully
    // on-screen, just lowered behind its neighbour (the tolerated "behind"
    // state). Re-panning away from that offset (plus the pass-4 push that
    // follows) would move the focused window relative to its neighbour — not
    // the minimum transition. Hold the previous offset instead. The slot must
    // still intersect the viewport (a fully off-view window has to be panned
    // into view) and must not be cut on a PARKING side (there the realized
    // rect slides over the viewport masking neighbours — pass 4's job). When
    // held, the peek slack (2b) and the focus push (4) are skipped so nothing
    // moves: the minor overlap with the lowered neighbour stays by design.
    const parkLeft = (o.parkLeft !== false);
    const parkRight = (o.parkRight !== false);
    const monHold = (o.monitor && typeof o.monitor === 'object') ? o.monitor : null;
    const holdX = (monHold && Number.isFinite(monHold.x)) ? monHold.x : wa.x;
    const holdR = (monHold && Number.isFinite(monHold.right)) ? monHold.right : (wa.x + wa.width);
    let held = false;
    if (focusFits && !snapMode && !holdAnchor && !pushMode) {
        const altOff = _clamp(prevOff, 0, maxOffset);
        const pw = widths[fi];
        const waR0 = wa.x + wa.width;
        // v0.695: the hold applies to a window already realized (nearly)
        // fully on THIS monitor — the clamped-behind state. A window parked
        // off-view with just a peek sliver (its realized rect protruding far
        // past the monitor edge) must be panned into view on activation;
        // holding there freezes it off-screen ("no windows move"). Without a
        // realized rect (window gone / caller unknown) the hold declines too:
        // panning into view is the safe minimum.
        const frReal = (o.focusRealized && typeof o.focusRealized === 'object') ? o.focusRealized : null;
        const HOLD_TOL = 64; // CSD/frame extents may overshoot the monitor edge
        const realizedOnScreen = !!(frReal
            && Number.isFinite(frReal.x)
            && Number.isFinite(frReal.width)
            && frReal.x >= holdX - HOLD_TOL
            && frReal.x + frReal.width <= holdR + HOLD_TOL);
        if (pw <= (holdR - holdX)) {
            const px = wa.x + (cum[fi] - altOff);
            const intersectsVp = (px + pw > wa.x) && (px < waR0);
            const cutL = px < wa.x - 1;
            const cutR = px + pw > waR0 + 1;
            // v0.697: SLICE GATE — a second way to earn the hold. An overflow
            // window whose virtual slot still shows a substantial slice
            // (>= HOLD_SLICE_MIN_FRAC of its width) is a deliberate "cut at
            // the screen edge" state (e.g. the half-visible last strip column):
            // activating it must NOT pan the whole strip away from that view —
            // the hold keeps every column side by side and only raises. The
            // gate covers the case v0.695 declines (realized rect protruding),
            // while a thin peek sliver (below the fraction) still pans into
            // view, preserving v0.695.
            const sliceVis = Math.max(0, Math.min(px + pw, waR0) - Math.max(px, wa.x));
            const sliceGated = sliceVis >= HOLD_SLICE_MIN_FRAC * pw;
            // v0.696: the hold declines when raising the focus would COMPLETELY
            // hide an in-view neighbour (the focus's clamped rect fully covers
            // the neighbour's virtual slot). There the frozen arrangement would
            // leave the neighbour behind the focus (masked), so the anchor pan
            // + push rearrange instead: the neighbour ends up flush-left, the
            // focus fully visible beside it, off-view windows park under it.
            let hidesNb = false;
            const fcx = _clamp(px, holdX, holdR - pw);
            for (let j = 0; j < n; j++) {
                if (j === fi) continue;
                const nx0 = wa.x + (cum[j] - altOff);
                if (nx0 + widths[j] <= wa.x || nx0 >= waR0) continue; // off-view
                if (nx0 >= fcx - 1 && nx0 + widths[j] <= fcx + pw + 1) { hidesNb = true; break; }
            }
            // Only a CUT slot needs holding: an uncut slot at altOff is inside
            // the anchor's feasible range, so the anchor already sits there and
            // pass 4 (parking-side push) must still run.
            if (!hidesNb && (cutL || cutR) && intersectsVp && (!cutL || !parkLeft) && (!cutR || !parkRight)
                && (realizedOnScreen || sliceGated)) {
                offset = altOff;
                held = true;
            }
        }
    }

    // Pass 2b: PEEK SLACK (overflow sides only). Muffin clamps programmatic
    // geometry to the X screen, so an off-view neighbour can never truly
    // protrude. Instead the ANCHOR keeps `peekPx` of slack between its cut
    // edge and the screen edge whenever it is snapped to an overflow-side
    // edge with a neighbour off-view there: the neighbour's virtual position
    // then overlaps the viewport, the WM clamps it to the screen edge, and
    // the lowered leftover is a clickable sliver inside the slack.
    const peekPx = Math.max(0, Math.floor(Number(o.peekPx) || 0));
    const scr = (o.screen && typeof o.screen === 'object') ? o.screen : null;
    const scrLeft = (scr && Number.isFinite(scr.left)) ? scr.left : wa.x;
    const scrRight = (scr && Number.isFinite(scr.right)) ? scr.right : (wa.x + wa.width);
    if (!held && !snapMode && !holdAnchor && !pushMode && focusFitsViewport && peekPx > 0) {
        const vpS = offset;
        const vpE = offset + wa.width;
        const gapL = Math.max(0, wa.x - scrLeft);
        const gapR = Math.max(0, scrRight - (wa.x + wa.width));
        // Nearest neighbour off-view on an overflow side <=> the anchor is
        // snapped to that edge (offset == loBound right / hiBound left).
        const hasRightNb = !parkRight && (fi + 1) < n && cum[fi + 1] >= vpE;
        const hasLeftNb = !parkLeft && (fi - 1) >= 0 && cum[fi] <= vpS;
        const loOk = Math.max(0, loBound);
        const hiOk = Math.min(hiBound, maxOffset);
        if (hasRightNb) {
            const slack = Math.max(0, peekPx - gapR);
            if (slack > 0) offset = _clamp(offset + slack, loOk, hiOk);
        } else if (hasLeftNb) {
            const slack = Math.max(0, peekPx - gapL);
            if (slack > 0) offset = _clamp(offset - slack, loOk, hiOk);
        }
    }
    out.offset = offset;

    // Pass 3: VIRTUAL POSITIONS FROM SIZES. Every window gets its cumulative
    // strip position panned by the anchor offset; in-view windows that reach
    // past the work area are reported in `crossingKeys` for lowering.
    const vpStart = offset;
    const vpEnd = offset + wa.width;
    const visIdx = [];
    for (let j = 0; j < n; j++) {
        if (cum[j] < vpEnd && cum[j + 1] > vpStart) visIdx.push(j);
    }

    const focusKey = focusFits ? String(keys[fi]) : null;
    for (let j = 0; j < n; j++) {
        const k = String(keys[j]);
        const rect = {
            x: wa.x + (cum[j] - offset),
            y: wa.y,
            width: widths[j],
            height: wa.height,
        };
        out.rectByKey[k] = applyInnerGapsToRect(rect, wa, innerGap);
        out.keysInOrder.push(k);
    }

    if (visIdx.length) {
        // Off-view windows:
        //  - parking side (inner edge / unknown): pinned exactly on the edge
        //    visible window (caller lowers them) so nothing leaves this
        //    monitor.
        //  - overflow side: kept at their TRUE strip position above; the WM
        //    clamps it to the screen edge and the caller lowers them. With
        //    the anchor's peek slack the clamped leftover stays clickable.
        const inView = new Set(visIdx);
        const leftRect = out.rectByKey[String(keys[visIdx[0]])];
        const rightRect = out.rectByKey[String(keys[visIdx[visIdx.length - 1]])];
        const parkedCopier = Object.create(null); // parked key -> edge key it copies
        for (let j = 0; j < n; j++) {
            if (inView.has(j)) continue;
            const k = String(keys[j]);
            const onLeft = (cum[j + 1] <= vpStart);
            // In push mode parking stands down: a window the resize pushed off the
            // screen must stay pushed. Parking would copy the edge window's rect and
            // pull it back on-screen, which is the opposite of the push promise.
            if (!pushMode && (onLeft ? parkLeft : parkRight)) {
                const edgeKey = String(keys[onLeft ? visIdx[0] : visIdx[visIdx.length - 1]]);
                const edge = onLeft ? leftRect : rightRect;
                out.rectByKey[k] = { x: edge.x, y: edge.y, width: edge.width, height: edge.height };
                parkedCopier[k] = edgeKey;
                // v0.743: the parked side — the caller's ghost marks a parked
                // slot with a thin sliver at THIS edge, never the full copy.
                out.parkSideByKey[k] = onLeft ? 'left' : 'right';
            }
            out.offscreenKeys.push(k);
        }

        // Crossing: in-view windows whose rect reaches past the work area —
        // protruding past the screen edge or onto the neighboring monitor.
        // Their virtual rect is kept (the WM clamps what it can) and the
        // caller lowers them to the VERY BOTTOM, so a window that spills
        // onto the other monitor can never mask windows living there.
        // The focused window is never lowered.
        // Pass 4: OVERLAP-FREE FOCUS (v0.693). Muffin clamps a window whose
        // rect was cut on the PARKING side back onto the work-area edge while
        // KEEPING its width, so that neighbour's realized rect slides into the
        // focused window — the focus then masks a window the user expects to
        // see beside it (the "Brave overwrites nemo+terminal" bug). Only the
        // focused window is pushed: it is moved clear of the realized rects of
        // its in-view neighbours that were cut on a parking side, and yields
        // width when the push would leave the monitor (never below minW). If
        // no clear spot exists at >= minW the push is reverted and the overlap
        // is accepted (the neighbour is lowered by the crossing rule anyway).
        // Not obstacles: parked windows (invisible under their copier) and
        // overflow-side cut windows (intended protrusion, lowered by design —
        // including the peek-slack neighbour).
        const mon = (o.monitor && typeof o.monitor === 'object') ? o.monitor : null;
        const monX = (mon && Number.isFinite(mon.x)) ? mon.x : wa.x;
        const monR = (mon && Number.isFinite(mon.right)) ? mon.right : (wa.x + wa.width);
        const monW = monR - monX;
        const waR = wa.x + wa.width;
        // v0.694: a HELD focus (zero-motion activate) is never pushed — the
        // promise is that nothing moves when focus lands on an already
        // realized window; its overlap with lowered neighbours stays.
        // v0.706: with minimize-offscreen on, pass 4 stands down entirely.
        // Every obstacle source is an in-view window CUT on a work-area edge
        // (a crossing candidate), and the caller minimizes exactly those with
        // a ghost: they have no on-screen rect to mask anything, so the
        // flush-clamped-neighbour scenario this pass exists for cannot occur.
        // Pushing the focus for a phantom neighbour is what shoved a hovered
        // window onto its in-view neighbour (observed: nemo pushed left onto
        // Brave because the cut-right terminal counted as a flush-right
        // obstacle). With the setting off the old lower/park behavior keeps
        // the v0.693 push.
        const minimizeOffscreen = !!o.minimizeOffscreen;
        if (focusKey && !held && !snapMode && !holdAnchor && !pushMode && !minimizeOffscreen) {
            const fr = out.rectByKey[focusKey];
            const focusUncut = fr.x >= wa.x - 1 && fr.x + fr.width <= waR + 1;
            const obstacles = [];
            if (focusUncut) {
                for (const j of visIdx) {
                    const k = String(keys[j]);
                    if (k === focusKey || parkedCopier[k]) continue;
                    const r = out.rectByKey[k];
                    if (r.width > monW) continue; // cannot be realized on-screen
                    if (parkLeft && r.x < wa.x - 1) {
                        // cut left => realized flush-left, same width
                        obstacles.push({ left: wa.x, right: wa.x + r.width });
                    } else if (parkRight && r.x + r.width > waR + 1) {
                        // cut right => realized flush-right, same width
                        obstacles.push({ left: waR - r.width, right: waR });
                    }
                }
            }
            if (obstacles.length) {
                const snapX = fr.x;
                const snapW = fr.width;
                for (let guard = 0; guard <= obstacles.length; guard++) {
                    let moved = false;
                    for (const ob of obstacles) {
                        if (!(fr.x < ob.right && ob.left < fr.x + fr.width)) continue;
                        if (ob.right <= fr.x + fr.width) fr.x = ob.right;
                        else fr.x = ob.left - fr.width;
                        moved = true;
                    }
                    if (!moved) break;
                }
                // Feasibility: keep >= minW of width on the monitor, else revert.
                let ok = true;
                if (fr.x + fr.width > monR) {
                    ok = (monR - fr.x) >= minW;
                    if (ok) fr.width = monR - fr.x;
                } else if (fr.x < monX) {
                    ok = (fr.x + fr.width - monX) >= minW;
                    if (ok) { fr.width = fr.x + fr.width - monX; fr.x = monX; }
                }
                if (!ok) { fr.x = snapX; fr.width = snapW; }
                // v0.706: push safety. The pushed focus must not land ON TOP of
                // any other window's rect: shoving the focus clear of one
                // neighbour into another trades a tolerable overlap (the
                // neighbour is lowered by the crossing rule) for a worse one —
                // an in-view window masked by the focus. If the pushed spot
                // overlaps anything, revert to the pre-push rect.
                if (ok) {
                    for (let j = 0; j < n; j++) {
                        const k = String(keys[j]);
                        if (k === focusKey) continue;
                        // Parked windows are invisible (they copy their edge
                        // window's rect and sit under it / minimized): a
                        // pushed focus over a parked rect is not a visible
                        // overlap, and the parked rect may even be stale
                        // (copied pre-push). Only real rects count.
                        if (parkedCopier[k]) continue;
                        const r = out.rectByKey[k];
                        if (!r) continue;
                        if (fr.x < r.x + r.width && r.x < fr.x + fr.width) {
                            fr.x = snapX; fr.width = snapW;
                            break;
                        }
                    }
                }
            }
        }

        const EPS = 1;
        for (const j of visIdx) {
            const k = String(keys[j]);
            if (k === focusKey) continue;
            const r = out.rectByKey[k];
            if (r.x < wa.x - EPS ||
                r.x + r.width > wa.x + wa.width + EPS ||
                r.y < wa.y - EPS ||
                r.y + r.height > wa.y + wa.height + EPS) {
                out.crossingKeys.push(k);
            }
        }
    } else {
        // Defensive: never happens with a sane work area (the window at
        // `offset` always overlaps the viewport), but park everything on the
        // leftmost window rather than emitting unpositioned rects.
        const leftRect = out.rectByKey[String(keys[0])];
        for (let j = 0; j < n; j++) {
            const k = String(keys[j]);
            out.rectByKey[k] = { x: leftRect.x, y: leftRect.y, width: leftRect.width, height: leftRect.height };
            out.parkSideByKey[k] = 'left';
            out.offscreenKeys.push(k);
        }
    }

    return out;
}

/**
 * v0.703: REVEAL EDGE SHRINK — the smallest shrink that gives an off-view strip
 * window the band Muffin forces it to keep on screen.
 *
 * The strip fills the work area as the windows are (learned overrides win, the
 * realized frame is the fallback, an even share otherwise), so the in-view
 * windows reach the overflow edge and Muffin's mandatory band for the off-view
 * window lands on top of them: the sliver exists but is covered. The band only
 * becomes visible when the in-view windows stop `band + innerGap` before the
 * work-area edge. This reports the minimum yield that achieves that — never a
 * grow, never below the tile minimum, and only when the change is within
 * `maxShrinkPx` (a change over the limit is reported, not distributed).
 *
 * Only the side where the strip order puts the reveal window PAST the in-view
 * windows can be freed this way: shrinking a window moves every later window
 * left, so it can only open space at the far edge. A window lying before the
 * first in-view window (a left-side reveal) can only be revealed by panning, so
 * that case reports no yields.
 *
 * @param {object} opts winKeys (strip order), workArea, columns, innerGap,
 *   minWidth, widthOverrides, realizedByKey, offset, maxShrinkPx, parkLeft,
 *   parkRight
 * @returns {object|null} null for an empty strip or a missing work area. Otherwise
 *   { side, revealKey, bandPx, needPx, freePx, deficitPx, maxShrinkPx, qualifies,
 *     reason, yields } where freePx is the region between the edge and the last
 *   yielding window, needPx = bandPx + innerGap, deficitPx = needPx - freePx,
 *   reason explains why `qualifies` is false, and yields =
 *   [{ key, from, to, px }] (empty unless the plan can be applied).
 */
function computeRevealEdgeShrink(opts) {
    const o = (opts && typeof opts === 'object') ? opts : Object.create(null);
    const keys = Array.isArray(o.winKeys) ? o.winKeys : [];
    const n = keys.length;
    const wa = o.workArea;
    if (!n || !wa || !(wa.width > 0)) return null;

    const cols = _clamp(Math.floor(Number(o.columns) || 2), 1, 8);
    const visible = Math.min(cols, n);
    const minW = Math.max(40, Math.floor(Number(o.minWidth) || 40));
    const innerGap = Math.max(0, Math.floor(Number(o.innerGap) || 0));
    const maxPx = Math.max(1, Math.floor(Number(o.maxShrinkPx) || 60));

    const overrides = (o.widthOverrides && typeof o.widthOverrides === 'object') ? o.widthOverrides : null;
    const realized = (o.realizedByKey && typeof o.realizedByKey === 'object') ? o.realizedByKey : null;

    // The fill as it is: the same width resolution the overflow layout uses
    // (override wins, realized frame is the fallback, an even share otherwise).
    const overrideWidth = (j) => {
        const ow = Math.floor(Number(overrides ? overrides[String(keys[j])] : 0));
        if (!Number.isFinite(ow) || ow <= 0) return 0;
        return Math.max(minW, ow);
    };
    const gapHalfA = Math.floor(innerGap / 2);
    const gapHalfB = Math.ceil(innerGap / 2);
    const realizedWidth = (j) => {
        if (!realized) return 0;
        const r = realized[String(keys[j])];
        if (!r) return 0;
        const rw = Math.floor(Number(r.width));
        if (!Number.isFinite(rw) || rw <= 0) return 0;
        const EPS = 1; // tolerate rounding, mirrors applyInnerGapsToRect()
        const padL = (Math.abs(r.x - wa.x) <= EPS) ? 0 : gapHalfA;
        const padR = (Math.abs((r.x + r.width) - (wa.x + wa.width)) <= EPS) ? 0 : gapHalfB;
        return Math.max(minW, Math.min(wa.width, rw + padL + padR));
    };

    const widths = new Array(n);
    for (let j = 0; j < n; j++) widths[j] = overrideWidth(j) || realizedWidth(j) || 0;
    let fixed = 0;
    let unf = 0;
    for (let j = 0; j < n; j++) {
        if (widths[j]) fixed += widths[j]; else unf++;
    }
    const slotW = (unf > 0)
        ? Math.max(minW, Math.floor((wa.width - fixed) / unf))
        : Math.max(minW, Math.floor(wa.width / visible));
    for (let j = 0; j < n; j++) if (!widths[j]) widths[j] = slotW;

    const cum = new Array(n + 1);
    cum[0] = 0;
    for (let j = 0; j < n; j++) cum[j + 1] = cum[j] + widths[j];
    const maxOffset = Math.max(0, cum[n] - wa.width);
    const offset = _clamp(Math.floor(Number(o.offset) || 0), 0, maxOffset);

    const vpStart = offset;
    const vpEnd = offset + wa.width;
    const visIdx = [];
    for (let j = 0; j < n; j++) {
        if (cum[j] < vpEnd && cum[j + 1] > vpStart) visIdx.push(j);
    }

    const plan = {
        side: null,
        revealKey: null,
        bandPx: 0,
        needPx: 0,
        freePx: 0,
        deficitPx: 0,
        maxShrinkPx: maxPx,
        qualifies: false,
        reason: '',
        yields: [],
    };
    if (!visIdx.length) {
        plan.reason = 'no window in view';
        return plan;
    }

    // The window whose forced band lands on an edge, and the windows that could
    // yield for it. Parking sides are not candidates: their off-view window is
    // parked on top of the edge window by design, and the region there belongs to
    // the neighbour monitor. A window that is itself in view needs nothing: an
    // in-view window is raised, so whatever slice it keeps is already visible.
    const coverageRight = (beforeIdx) => {
        let end = -1;
        for (const k of beforeIdx) {
            const r = realized && realized[String(keys[k])];
            const e = r ? Math.floor(r.x + r.width) : (wa.x + cum[k + 1] - offset);
            if (e > end) end = e;
        }
        if (end < 0) end = wa.x; // nothing before it: the edge region is free
        return Math.min(end, wa.x + wa.width);
    };
    const coverageLeft = (afterIdx) => {
        let start = -1;
        for (const k of afterIdx) {
            const r = realized && realized[String(keys[k])];
            const s = r ? Math.floor(r.x) : (wa.x + cum[k] - offset);
            if (start < 0 || s < start) start = s;
        }
        if (start < 0) start = wa.x; // nothing after it: the edge region is free
        return Math.max(start, wa.x);
    };

    const candidate = (side) => {
        const isRight = (side === 'right');
        if (isRight ? (o.parkRight !== false) : (o.parkLeft !== false)) return null;

        let j = -1;
        if (isRight) {
            // First slot starting at/past the right edge: fully off-view, so Muffin
            // pulls it back to the band position at the edge.
            for (let k = 0; k < n; k++) {
                if (cum[k] >= vpEnd) { j = k; break; }
            }
            if (j < 0) return null; // nothing off-view on this side
            const b = minOnscreenBandPx(widths[j]);
            const yieldIdx = visIdx.filter((k) => k < j);
            const f = (wa.x + wa.width) - coverageRight(yieldIdx);
            return { side, index: j, bandPx: b, needPx: b + innerGap, freePx: f,
                deficitPx: b + innerGap - f, yieldIdx };
        }

        // Left edge: the first slot ending at/past the left edge. Shrinking moves
        // every later window LEFT, so this side can never be opened by shrinking;
        // it is reported so the caller can say so.
        for (let k = 0; k < n; k++) {
            if (cum[k + 1] <= vpStart) { j = k; break; }
        }
        if (j < 0) return null;
        const b = minOnscreenBandPx(widths[j]);
        const f = coverageLeft(visIdx.filter((k) => k > j)) - wa.x;
        return { side, index: j, bandPx: b, needPx: b + innerGap, freePx: f,
            deficitPx: b + innerGap - f, yieldIdx: [] };
    };

    const candidates = [candidate('right'), candidate('left')].filter(Boolean);
    if (!candidates.length) {
        plan.reason = 'no window reaches an overflow edge (band region already free)';
        return plan;
    }

    // Prefer the side that can actually be freed by shrinking within the limit,
    // then any shrinkable candidate, then the first one for the report.
    const pick = candidates.find((c) => c.yieldIdx.length && c.deficitPx > 0 && c.deficitPx <= maxPx)
        || candidates.find((c) => c.yieldIdx.length && c.deficitPx > 0)
        || candidates[0];

    plan.side = pick.side;
    plan.revealKey = String(keys[pick.index]);
    plan.bandPx = pick.bandPx;
    plan.needPx = pick.needPx;
    plan.freePx = pick.freePx;
    plan.deficitPx = pick.deficitPx;

    if (plan.deficitPx <= 0) {
        plan.reason = 'band region already free';
        return plan;
    }
    if (!pick.yieldIdx.length) {
        plan.reason = 'cannot be freed by shrinking (the window is before the visible windows; pan instead)';
        return plan;
    }
    if (plan.deficitPx > maxPx) {
        plan.reason = `deficit ${plan.deficitPx}px is over the ${maxPx}px limit`;
        return plan;
    }

    // Only the in-view windows before the reveal window can yield (shrinking the
    // window to reveal would change its own band, and a window before the viewport
    // is not in view). Proportional, never below the tile minimum, never a grow.
    const yieldIdx = pick.yieldIdx;
    const yieldTotal = yieldIdx.reduce((s, j) => s + widths[j], 0);
    if (yieldTotal <= 0) {
        plan.reason = 'nothing can yield';
        return plan;
    }

    const scaled = yieldIdx.map((j) => ({
        key: String(keys[j]),
        from: widths[j],
        to: Math.max(minW, widths[j] - Math.floor(plan.deficitPx * (widths[j] / yieldTotal))),
    }));
    let given = scaled.reduce((s, y) => s + (y.from - y.to), 0);
    let rest = plan.deficitPx - given;
    if (rest > 0) {
        for (const y of scaled) {
            const can = y.to - minW;
            if (can <= 0) continue;
            const take = Math.min(rest, can);
            y.to -= take;
            rest -= take;
            if (rest <= 0) break;
        }
    }
    if (rest > 0) {
        plan.reason = 'the tile minimum blocks the yield';
        return plan;
    }

    for (const y of scaled) y.px = y.from - y.to;
    plan.yields = scaled;
    plan.qualifies = true;
    plan.reason = 'ok';
    return plan;
}

/**
 * v0.702: does the REALIZED arrangement contain visible overlap?
 *
 * A valid strip lays its slots end to end with the inner gap between them, so two
 * consecutive windows in strip order can never overlap. An interactive resize changes
 * only the width — the window stays where it was — so the arrangement can still be in
 * order while overlapping its neighbour. That is the state the user described: after a
 * resize the strip stays overlapped until another window is activated. The zero-motion
 * blessing must therefore decline, so the layout recomputes at resize end.
 *
 * Off-view windows are not checked: a parked window shares its copier's edge rect by
 * design (the tolerated hidden overlap), and a window cut at the screen edge keeps its
 * width past the viewport. Only pairs whose rects intersect the viewport are compared,
 * because that is what "visible overlap" means.
 *
 * Overlap is a real rect intersection, not just an x collision: the live strip can hold
 * windows in different rows (a stacked pair that never covers each other on screen), and
 * that must not be mistaken for the resize-left state.
 *
 * @param {string[]} keysInOrder strip order
 * @param {object} rects key -> realized frame rect
 * @param {object} opts viewLeft, viewRight, tol, parkedKeys
 * @returns {boolean} true when a visible pair overlaps
 */
function realizedStripOverlaps(keysInOrder, rects, opts = {}) {
    const tol = Number.isFinite(opts.tol) ? opts.tol : 8;
    const viewLeft = Number.isFinite(opts.viewLeft) ? opts.viewLeft : 0;
    const viewRight = Number.isFinite(opts.viewRight) ? opts.viewRight : 0;
    const parked = new Set((opts.parkedKeys || []).map(String));

    const inView = (r) => !!(r && Number.isFinite(r.x) && Number.isFinite(r.width)
        && r.x + r.width > viewLeft && r.x < viewRight);

    for (let i = 0; i + 1 < keysInOrder.length; i++) {
        const ka = String(keysInOrder[i]);
        const kb = String(keysInOrder[i + 1]);
        if (parked.has(ka) || parked.has(kb)) continue;
        const a = rects[ka];
        const b = rects[kb];
        if (!inView(a) || !inView(b)) continue;

        const xHits = b.x - (a.x + a.width) < -tol;
        // Rows are only known when both rects carry y/height. Without them the strip is
        // assumed to be a single row (the strip model), so x decides on its own.
        const sameRow = !(Number.isFinite(a.y) && Number.isFinite(a.height)
            && Number.isFinite(b.y) && Number.isFinite(b.height));
        const yHits = sameRow || b.y - (a.y + a.height) < -tol;
        if (xHits && yHits) return true;
    }
    return false;
}

/**
 * Strip-order comparator that recovers the user's window arrangement from
 * PHYSICAL positions. Used as the fallback when no explicit strip order is
 * persisted (the session reset nulls the saved order on every cinnamon restart,
 * and Muffin reassigns the stable-sequence keys each restart). Frame rects DO
 * survive a restart, so sorting windows by x keeps the user's layout across
 * restarts and ghost restores; sorting by key alone scrambled it.
 *
 * Compares by x, then y; falls back to the numeric key when either rect is
 * missing or non-finite (e.g. an unmapped window whose frame is unavailable).
 * Pure and side-effect free so it can be unit-tested directly.
 *
 * @param {{rect: ?{x:number,y:number}, key: *}} a first window descriptor
 * @param {{rect: ?{x:number,y:number}, key: *}} b second window descriptor
 * @returns {number} negative if a sorts before b, positive if after, 0 if equal
 */
function compareWindowsByPosition(a, b) {
    const ra = a && a.rect;
    const rb = b && b.rect;
    if (ra && rb && Number.isFinite(ra.x) && Number.isFinite(rb.x)) {
        if (ra.x !== rb.x) return ra.x - rb.x;
        if (Number.isFinite(ra.y) && Number.isFinite(rb.y) && ra.y !== rb.y) return ra.y - rb.y;
    }
    const ka = Number(a && a.key);
    const kb = Number(b && b.key);
    if (Number.isFinite(ka) && Number.isFinite(kb)) return ka - kb;
    return 0;
}

/**
 * v0.723: MANUAL REPOSITION — clamp a dropped frame rect into the work area.
 *
 * A plain title-bar drag (no modifier at release) pins the window where the
 * drop left it. The pin rect is the dropped FRAME rect in absolute screen
 * coordinates; the clamp keeps it inside the tiling work area (a drop can
 * overhang after a monitor/gap change) but never moves it elsewhere — the
 * dropped x/y/width/height ARE the arrangement. Returns null for rects that
 * carry no usable geometry.
 *
 * @param {{x:number,y:number,width:number,height:number}} rect dropped frame rect
 * @param {{x:number,y:number,width:number,height:number}} workArea tiling work area
 * @returns {?{x:number,y:number,width:number,height:number}} clamped absolute rect
 */
function clampPinRect(rect, workArea) {
    if (!rect || !workArea) return null;
    const wa = workArea;
    const w = Math.floor(Number(rect.width));
    const h = Math.floor(Number(rect.height));
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
    const cw = Math.min(w, wa.width);
    const ch = Math.min(h, wa.height);
    const x = _clamp(Math.floor(Number(rect.x)), wa.x, wa.x + wa.width - cw);
    const y = _clamp(Math.floor(Number(rect.y)), wa.y, wa.y + wa.height - ch);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return { x, y, width: cw, height: ch };
}

/**
 * v0.727: YIELD GATE support — clamp a rect into the view band on X exactly as
 * clampPinRect does, then report whether the clamp was a NO-OP. The reposition
 * branch uses this on the focused window's coords entry: an unclamped entry
 * (x >= wa.x, x + width <= wa.x + wa.width) can be restored exactly where the
 * user left it; a clamped one cannot, and the activation yields to the scroll
 * path for this retile instead of dragging the remembered layout around a
 * position the window was never at.
 *
 * @param {{x:number,y:number,width:number,height:number}} rect coords entry rect
 * @param {{x:number,y:number,width:number,height:number}} workArea tiling work area
 * @returns {?{clamped: {x:number,y:number,width:number,height:number}, exact: boolean}}
 *          null when the entry carries no usable geometry
 */
function clampRectExact(rect, workArea) {
    const c = clampPinRect(rect, workArea);
    if (!c) return null;
    if (!rect || !Number.isFinite(Number(rect.x)) || !Number.isFinite(Number(rect.width))) return null;
    const exact = Math.floor(Number(rect.x)) === c.x && Math.floor(Number(rect.width)) === c.width;
    return { clamped: c, exact };
}

/**
 * v0.730: is a rect FULLY inside the work area (within tol px)? This is the
 * click-activation predicate: a fully-visible strip window clicked anywhere
 * must NOT move the arrangement (side-by-side copy/paste layouts get
 * disrupted by surprise retiles); only windows hanging past the work-area
 * edge activate through a click.
 */
function rectFullyInWorkArea(rect, workArea, tol = 2) {
    const t = Math.max(0, Math.floor(Number(tol) || 0));
    const r = rect && Number.isFinite(Number(rect.x)) && Number.isFinite(Number(rect.y))
        && Number.isFinite(Number(rect.width)) && Number.isFinite(Number(rect.height))
        ? { x: Math.floor(rect.x), y: Math.floor(rect.y), width: Math.floor(rect.width), height: Math.floor(rect.height) }
        : null;
    const a = workArea && Number.isFinite(Number(workArea.x)) && Number.isFinite(Number(workArea.y))
        && Number.isFinite(Number(workArea.width)) && Number.isFinite(Number(workArea.height))
        ? { x: Math.floor(workArea.x), y: Math.floor(workArea.y), width: Math.floor(workArea.width), height: Math.floor(workArea.height) }
        : null;
    if (!r || !a || r.width <= 0 || r.height <= 0) return false;
    return r.x >= a.x - t && r.y >= a.y - t
        && r.x + r.width <= a.x + a.width + t
        && r.y + r.height <= a.y + a.height + t;
}

/**
 * v0.730: hit-test — which strip window owns this point. rects is key ->
 * REALIZED frame rect only (parked/fake rects must never be hit: their owner
 * is not clickable there). A live-hang window's visible sliver IS inside its
 * frame rect, so it hits naturally. Deterministic on overlap: smallest
 * containing area wins, then the key order for equal areas.
 * @returns {?string} the winning key, or null when no rect contains the point
 */
function keyAtPoint(rectsByKey, x, y) {
    const px = Number(x), py = Number(y);
    if (!Number.isFinite(px) || !Number.isFinite(py) || !rectsByKey) return null;
    let bestKey = null, bestArea = Infinity;
    for (const key in rectsByKey) {
        const r = rectsByKey[key];
        if (!r || !Number.isFinite(Number(r.x)) || !Number.isFinite(Number(r.y))
            || !Number.isFinite(Number(r.width)) || !Number.isFinite(Number(r.height))) continue;
        if (r.width <= 0 || r.height <= 0) continue;
        if (px < r.x || px >= r.x + r.width || py < r.y || py >= r.y + r.height) continue;
        const area = r.width * r.height;
        if (area < bestArea || (area === bestArea && bestKey !== null && String(key) < String(bestKey))) {
            bestKey = String(key); bestArea = area;
        }
    }
    return bestKey;
}

/**
 * v0.731: which monitor contains this point (Muffin has NO
 * get_monitor_at_point — v0.730 guessed it and the whole click-activation
 * path died silently). geoms is an index-ordered array of monitor
 * geometries; first containing monitor wins (overlaps only exist in the
 * screen union; the primary comes first in Muffin's order). null when the
 * point is in dead space (gap between differently-sized monitors).
 */
function monitorAtPoint(geoms, x, y) {
    const px = Number(x), py = Number(y);
    if (!Array.isArray(geoms) || !Number.isFinite(px) || !Number.isFinite(py)) return null;
    for (let i = 0; i < geoms.length; i++) {
        const g = geoms[i];
        if (!g || !Number.isFinite(Number(g.x)) || !Number.isFinite(Number(g.y))
            || !Number.isFinite(Number(g.width)) || !Number.isFinite(Number(g.height))) continue;
        if (px >= g.x && px < g.x + g.width && py >= g.y && py < g.y + g.height) return i;
    }
    return null;
}

/**
 * v0.723/v0.724: MANUAL REPOSITION layout. The pinned window keeps its dropped
 * rect EXACTLY (clamped to the work area, no inner-gap padding — "stays
 * exactly where dropped"); the other strip windows reflow around it keeping
 * their relative order: windows earlier in the strip order go to the LEFT
 * side, later ones to the RIGHT side. No reorder happens here — the strip
 * order in, the strip order out.
 *
 * v0.724: neighbour widths are KEPT, never refit. Width priority: a learned
 * override, else the window's realized frame width, else an even split of the
 * side's leftover (tile minimum as floor). v0.725: realized rects are UN-PADDED
 * by the inner-gap padding before they become cell widths — the same fix
 * computeScrollLayout() got in v0.698 — so a kept window applied at W is fed
 * back as W+gap and re-applied at W; without it every reposition run shaved
 * innerGap px off every kept neighbour (shrink feedback loop). Nothing
 * stretches to fill space:
 * a side whose kept widths undershoot leaves the gap at its OUTER edge; a
 * side that overflows reports the windows still intersecting the work area
 * as crossing (the caller minimizes them and shows their visible sliver as a
 * ghost), and windows landing fully outside the view park (offscreenKeys) —
 * placement is monotonic outward, so once one window is fully off-view every
 * window beyond it on that side parks too. Parked windows copy the nearest
 * placed neighbour's rect wholesale (or the pin's rect when there is none),
 * so nothing ever leaves the monitor.
 *
 * The focused window is NOT special here: the pin IS the arrangement and the
 * planner takes no focus input.
 *
 * v0.727: two additions —
 *  - opts.anchorRect: when the PINNED window's own coords entry overhangs the
 *    view band, the anchor is clamped to show it maximally (the caller proved
 *    the overhang is live-hangable: same-monitor majority). The clamped rect
 *    is what the neighbours flank.
 *  - opts.parkMode: 'copy' (default, legacy) copies the nearest neighbour's
 *    rect onto parked windows (fake positions for minimized ghosts); 'keep'
 *    parks them at their OWN slots beyond the band edge — live-hangable
 *    windows the caller keeps mapped, hanging off-view.
 *
 * @param {object} opts
 * @param {*[]} opts.winKeys strip keys, in strip order
 * @param {{x:number,y:number,width:number,height:number}} opts.workArea
 * @param {number} opts.innerGap inner gap px (padding for the neighbours only)
 * @param {number} opts.minWidth minimum tile width px (floor for even splits only)
 * @param {?Object} opts.widthOverrides learned width overrides (key -> px)
 * @param {?Object} opts.realizedByKey realized frame RECTS (key -> rect); the
 *        planner un-pads their inner-gap padding back into cell widths
 *        (mirrors computeScrollLayout's realizedWidth, v0.698). Windows with
 *        neither an override nor a realized rect split the leftover
 * @param {string} opts.pinnedKey the pinned window's key
 * @param {{x:number,y:number,width:number,height:number}} opts.pinnedRect dropped frame rect (absolute)
 * @param {?{x:number,y:number,width:number,height:number}} opts.anchorRect v0.727:
 *        live-hang anchor — overrides pinnedRect for the pinned window's slot,
 *        clamped to the view only on X (maximal edge visibility)
 * @param {'copy'|'keep'} [opts.parkMode='copy'] v0.727: see header
 * @param {?string} opts.dropWinnerKey v0.736: key of the MOST RECENT drop (or
 *        drop-equivalent activation) — its fav rect is absolute, every other
 *        colliding pin slides to abut or parks (see the conflict block)
 * @returns {?{rectByKey: Object, keysInOrder: string[], offset: number, offscreenKeys: string[], crossingKeys: string[], pinParks: string[], pinSlides: string[]}}
 *          null when the plan cannot be made (pin unknown / rect unusable)
 */
function computeRepositionLayout(opts) {
    const o = (opts && typeof opts === 'object') ? opts : Object.create(null);
    const keys = Array.isArray(o.winKeys) ? o.winKeys : [];
    const wa = o.workArea;
    if (!keys.length || !wa) return null;
    const pinnedKey = (o.pinnedKey === null || o.pinnedKey === undefined) ? null : String(o.pinnedKey);

    const n = keys.length;
    const keyStr = keys.map(String);
    const minW = Math.max(40, Math.floor(Number(o.minWidth) || 40));
    const innerGap = Math.max(0, Math.floor(Number(o.innerGap) || 0));
    const overrides = (o.widthOverrides && typeof o.widthOverrides === 'object') ? o.widthOverrides : null;
    const realized = (o.realizedByKey && typeof o.realizedByKey === 'object') ? o.realizedByKey : null;
    const parkKeep = o.parkMode === 'keep';

    const viewL = wa.x, viewR = wa.x + wa.width;
    const EPS = 1;
    // v0.738: PHYSICAL MONITOR bounds. A run must never GROW PAST the
    // monitor's own edge: Muffin does not clamp programmatic frames, so a
    // window placed beyond it hides its content in an unreachable dead zone
    // (observed: a 1461px window placed at 3139 on a 1920..3840 monitor —
    // 760px of content off-screen, no sliver back, window only reachable
    // through the edge/ghost paths). Partial overhang stays a crossing slot
    // — the engine decides live-hang (majority on the monitor) vs
    // minimize+ghost (clipped slice stays clickable). Without a monitor
    // passed, the old view-edge semantics stand unchanged.
    const monStrict = !!(o.monitor && Number.isFinite(Number(o.monitor.x)))
        && (Number(o.monitor.x) !== viewL || (Number.isFinite(Number(o.monitor.right)) ? Number(o.monitor.right) : Infinity) !== viewR);
    const monB = (o.monitor && Number.isFinite(Number(o.monitor.x)))
        ? { l: Math.floor(Number(o.monitor.x)),
            r: Math.floor(Number.isFinite(Number(o.monitor.right)) ? Number(o.monitor.right)
                : Number(o.monitor.x) + Number(o.monitor.width || 0)) }
        : { l: viewL, r: viewR };

    // v0.734: MULTI-PIN. Every remembered position the caller validates is a
    // pin: honouring only ONE anchor steamrollered the other windows' fav
    // positions — a click anywhere re-flowed the whole chain and shoved a
    // favourited window back over the edge (observed: Brave fav-pos 2503 ->
    // 2895-hang after OC's drop took the anchor). USER RULE: a memory that
    // does not hold the window FULLY inside the work area is CORRUPT — it is
    // ignored here and evicted by the caller. This retires the v0.727
    // live-hang anchor: a hanging remembered rect is now corrupt by
    // definition, so o.anchorRect is no longer read.
    const pins = Object.create(null);
    const addPin = (rawKey, e) => {
        if (!e) return;
        const k = String(rawKey);
        if (keyStr.indexOf(k) < 0 || pins[k]) return;
        const px = Math.floor(Number(e.x)), py = Math.floor(Number(e.y));
        const pw = Math.floor(Number(e.width)), ph = Math.floor(Number(e.height));
        if (!Number.isFinite(px) || !Number.isFinite(py)
            || !Number.isFinite(pw) || !Number.isFinite(ph) || pw <= 0 || ph <= 0) return;
        if (px < viewL || px + pw > viewR) return; // corrupt by rule
        pins[k] = { x: px, y: py, width: pw, height: ph };
    };
    if (o.pinsByKey && typeof o.pinsByKey === 'object') {
        for (const key of keys) addPin(key, o.pinsByKey[String(key)]);
    }
    // Legacy single-pin callers: pinnedKey + pinnedRect (clamped on entry).
    if (pinnedKey && !pins[pinnedKey] && o.pinnedRect)
        addPin(pinnedKey, clampPinRect(o.pinnedRect, wa));
    if (!Object.keys(pins).length) return null;

    const out = { rectByKey: Object.create(null), keysInOrder: keyStr.slice(), offset: 0, offscreenKeys: [], crossingKeys: [], pinParks: [], pinSlides: [] };

    // v0.735 -> v0.736: PIN CONFLICT RESOLUTION — THE DROP WINS. Overlapping
    // fav positions are mutually unsatisfiable and tiling never stacks them
    // (observed live under v0.735-shape honouring: Brave dropped at 2857 on
    // top of OC's fav at 2437 — both honoured exactly, nothing re-tiled).
    // The MOST RECENT DROP (opts.dropWinnerKey, the st.pin mirror; the
    // engine also re-stamps it on activation of a pinned window — an
    // activation is drop-equivalent) holds its exact rect absolutely. Every
    // other pin yields to it, strip order breaking ties between losers: a
    // yielding pin keeps its exact fav unless it collides with an already-
    // placed pin — then it SLIDES to abut the blocker on the side it sits
    // (right of a blocker it starts right of, else left; iterated, so a
    // chain of blockers is walked clear), and before parking it also
    // tries the opposite direction — the free space may be across. A slid
    // rect that lands fully
    // inside the view is adopted for this retile — memory untouched, the
    // same slide recomputes deterministically every retile. With no fully-
    // visible spot left the pin PARKS: reported in pinParks + offscreenKeys
    // at a fake rect past the nearer view edge (the engine minimizes it;
    // taskbar/Alt+Tab bring it back and that activation makes it the next
    // drop-winner, resolving the conflict in its favour). The drop-winner
    // can never slide or park: it is placed first, with nothing to collide
    // with, and its rect is validated fully inside the work area.
    const dropWinner = (o.dropWinnerKey !== null && o.dropWinnerKey !== undefined
        && pins[String(o.dropWinnerKey)]) ? String(o.dropWinnerKey) : null;
    const pinOrder = keyStr.filter((k) => pins[k]);
    if (dropWinner) {
        pinOrder.splice(pinOrder.indexOf(dropWinner), 1);
        pinOrder.unshift(dropWinner);
    }
    const parkedPins = new Set();
    const placedPins = [];
    const tryPlacePin = (orig, forcedDir) => {
        const p = { x: orig.x, y: orig.y, width: orig.width, height: orig.height };
        for (let guard = 0; guard <= placedPins.length; guard++) {
            const blocker = placedPins.find((q) => q.x < p.x + p.width && p.x < q.x + q.width);
            if (!blocker) break;
            if (forcedDir === 'right') p.x = blocker.x + blocker.width;
            else if (forcedDir === 'left') p.x = blocker.x - p.width;
            else if (p.x >= blocker.x) p.x = blocker.x + blocker.width;
            else p.x = blocker.x - p.width;
        }
        if (placedPins.some((q) => q.x < p.x + p.width && p.x < q.x + q.width)) return null;
        if (p.x < viewL || p.x + p.width > viewR) return null;
        return p;
    };
    let parkEdgeR = viewR, parkEdgeL = viewL;
    for (const k of pinOrder) {
        const orig = pins[k];
        // Natural side first (the fav sits right of a blocker it collides
        // with → abut right, else left), then the opposite sides before
        // any park — the free space may well be across.
        let p = tryPlacePin(orig, null) || tryPlacePin(orig, 'right') || tryPlacePin(orig, 'left');
        if (p) {
            pins[k] = p;
            if (p.x !== orig.x) out.pinSlides.push(`${k}:${orig.x}->${p.x}`);
            placedPins.push(p);
            continue;
        }
        if (k === dropWinner) { // defensive: unreachable (winner collides with nothing)
            pins[k] = orig;
            placedPins.push(orig);
            continue;
        }
        // Park: a fake rect fully past the nearer view edge at the window's
        // own fav width — offscreenKeys makes the engine minimize it. Not a
        // pin any more (runs never bound on it) but never placed in a run
        // either (parkedPins skips it).
        delete pins[k];
        parkedPins.add(k);
        out.pinParks.push(k);
        const pr = (orig.x + orig.width / 2 >= (viewL + viewR) / 2)
            ? (parkEdgeR += orig.width + 1, { x: parkEdgeR - orig.width - 1, y: wa.y, width: orig.width, height: wa.height })
            : (parkEdgeL -= orig.width + 1, { x: parkEdgeL + 1, y: wa.y, width: orig.width, height: wa.height });
        out.rectByKey[k] = pr;
        out.offscreenKeys.push(k);
    }

    // v0.725: realized frame widths are UN-PADDED into cell widths — the same
    // reconstruction computeScrollLayout() does (v0.698): applyInnerGapsToRect()
    // pads every non-touching edge by gapHalf, so the frame width is cell minus
    // the padding it received. Feeding the raw frame back as the cell width
    // shaved innerGap px off every kept window on EVERY reposition run (the
    // shrink feedback loop). Unlike the scroll planner there is NO wa.width
    // clamp here: a kept window wider than the run legitimately protrudes
    // (overflow becomes a crossing sliver, handled by the containment below).
    const gapHalfA = Math.floor(innerGap / 2);
    const gapHalfB = Math.ceil(innerGap / 2);
    const keptCellWidth = (r) => {
        if (!r) return 0;
        const rw = Math.floor(Number(r.width));
        if (!Number.isFinite(rw) || rw <= 0) return 0;
        const padL = (Math.abs(r.x - wa.x) <= EPS) ? 0 : gapHalfA;
        const padR = (Math.abs((r.x + r.width) - (wa.x + wa.width)) <= EPS) ? 0 : gapHalfB;
        return Math.max(minW, rw + padL + padR);
    };

    // Pinned windows sit at their remembered rect EXACTLY, no gap padding.
    for (const k of Object.keys(pins)) out.rectByKey[k] = pins[k];

    // v0.734/v0.736: the unpinned windows form RUNS between pins in strip
    // order (a run before the first pin or after the last one is bounded by
    // the view). Parked-conflict pins (parkedPins) are skipped entirely —
    // they take their fake off-view rect, never a run slot, and never bound
    // a run. Each run grows away from its preceding pin in strip direction —
    // a leading run grows leftwards from the next pin; when strip order and
    // screen order disagree (the next pin sits fully left of the previous)
    // the run fills that gap right-to-left from the prev pin's left edge.
    // Widths are KEPT (v0.724: override > realized > even split of the run's
    // space) and visibility containment is unchanged (v0.724/v0.727): fully
    // outside parks (live-hang keeps its own slot in parkMode 'keep'),
    // work-area overflow stays placed as a crossing sliver.
    let j = 0;
    while (j < n) {
        if (pins[keyStr[j]] || parkedPins.has(keyStr[j])) { j++; continue; }
        const i0 = j;
        while (j < n && !pins[keyStr[j]] && !parkedPins.has(keyStr[j])) j++;
        const i1 = j - 1;
        let prevPin = null, nextPin = null;
        for (let q = i0 - 1; q >= 0; q--) if (pins[keyStr[q]]) { prevPin = pins[keyStr[q]]; break; }
        for (let q = i1 + 1; q < n; q++) if (pins[keyStr[q]]) { nextPin = pins[keyStr[q]]; break; }

        let dir, startEdge, space;
        if (!prevPin) {
            dir = 'left'; startEdge = nextPin.x; space = startEdge - viewL;
        } else if (nextPin && nextPin.x + nextPin.width <= prevPin.x) {
            dir = 'left'; startEdge = prevPin.x; space = startEdge - (nextPin.x + nextPin.width);
        } else {
            dir = 'right'; startEdge = prevPin.x + prevPin.width;
            space = (nextPin && nextPin.x > startEdge) ? nextPin.x - startEdge : viewR - startEdge;
            space = Math.max(0, space);
        }

        // Pass 1: kept widths for the run (see v0.724 comment above).
        const m = i1 - i0 + 1;
        const widths = new Array(m).fill(0);
        let fixed = 0, unf = 0;
        for (let i = 0; i < m; i++) {
            const k = keyStr[i0 + i];
            let wpx = 0;
            const ow = Math.floor(Number(overrides ? overrides[k] : 0));
            if (Number.isFinite(ow) && ow > 0) wpx = ow;
            else wpx = keptCellWidth(realized ? realized[k] : null);
            if (wpx > 0) { widths[i] = wpx; fixed += wpx; }
            else unf++;
        }
        if (unf > 0) {
            const unfW = Math.max(minW, Math.floor((space - fixed) / unf));
            for (let i = 0; i < m; i++) if (!widths[i]) widths[i] = unfW;
        }

        // Pass 2: placement outward from the start edge with VISIBILITY
        // containment (identical rules to v0.724/v0.727's side passes —
        // monotonic: once fully outside, every window further out parks).
        const parkedIdx = [];
        let nearest = null;
        if (dir === 'left') {
            let edge = startEdge;
            for (let i = m - 1; i >= 0; i--) {
                const k = keyStr[i0 + i];
                const rect = { x: edge - widths[i], y: wa.y, width: widths[i], height: wa.height };
                if (rect.x + rect.width <= monB.l || (monStrict && rect.x < monB.l && rect.x + rect.width - monB.l <= rect.width / 2)) {
                    if (parkKeep) {
                        // v0.727 live-hang park: the window keeps its OWN slot
                        // (it may sit fully off-view) instead of copying a
                        // neighbour's rect — the caller decides ghost vs hang.
                        const pr0 = applyInnerGapsToRect(rect, wa, innerGap);
                        out.rectByKey[k] = pr0;
                        out.offscreenKeys.push(k);
                        if (pr0.x < viewL - EPS || pr0.x + pr0.width > viewR + EPS) out.crossingKeys.push(k);
                        edge = rect.x;
                        continue;
                    }
                    parkedIdx.push(i); continue;
                }
                if (!nearest) nearest = rect;
                out.rectByKey[k] = applyInnerGapsToRect(rect, wa, innerGap);
                const pr = out.rectByKey[k];
                if (pr.x < viewL - EPS || pr.x + pr.width > viewR + EPS) out.crossingKeys.push(k);
                edge = rect.x;
            }
        } else {
            let edge = startEdge;
            for (let i = 0; i < m; i++) {
                const k = keyStr[i0 + i];
                const rect = { x: edge, y: wa.y, width: widths[i], height: wa.height };
                if (rect.x >= monB.r || (monStrict && rect.x + rect.width > monB.r && monB.r - rect.x <= rect.width / 2)) {
                    if (parkKeep) {
                        const pr0 = applyInnerGapsToRect(rect, wa, innerGap);
                        out.rectByKey[k] = pr0;
                        out.offscreenKeys.push(k);
                        if (pr0.x < viewL - EPS || pr0.x + pr0.width > viewR + EPS) out.crossingKeys.push(k);
                        edge = rect.x + rect.width;
                        continue;
                    }
                    parkedIdx.push(i); continue;
                }
                if (!nearest) nearest = rect;
                out.rectByKey[k] = applyInnerGapsToRect(rect, wa, innerGap);
                const pr = out.rectByKey[k];
                if (pr.x < viewL - EPS || pr.x + pr.width > viewR + EPS) out.crossingKeys.push(k);
                edge = rect.x + rect.width;
            }
        }

        // Parked windows (copy mode) copy the nearest placed neighbour's rect
        // wholesale (fake position — the caller minimizes them); with no
        // placed neighbour in the run they copy its bounding pin's rect.
        const parkRect = nearest || prevPin || nextPin;
        for (const i of parkedIdx) {
            const k = keyStr[i0 + i];
            out.rectByKey[k] = { x: parkRect.x, y: parkRect.y, width: parkRect.width, height: parkRect.height };
            out.offscreenKeys.push(k);
        }
    }

    return out;
}

// ---------------------------------------------------------------------------
// v0.743: seam-safety and ghost-sliver geometry (pure, unit-tested).
// ---------------------------------------------------------------------------

// ANY-TOUCH seam guard predicate. True when `rect` reaches into ANY monitor
// other than the one containing the strip's work area `wa` (2px seam
// tolerance; the y ranges must overlap). The engine never programmatically
// places a window on a rect that REACHES into a neighbouring monitor:
// Muffin clamps at the SCREEN edge, not the monitor edge, so mid-screen a
// straddling programmatic rect lands on the neighbour (observed 2026-12-18:
// a snap plan put a slot 914px onto mon0 and the engine snapped it across
// the seam). A slot whose excess is off-SCREEN (no monitor there — the
// overflow side of the leftmost/rightmost monitor) returns false: that clamp
// IS safe. `monitors` is the array of monitor geometries; when `wa` is
// contained by no monitor the guard has no reference frame and stays inert.
function rectTouchesOtherMonitor(rect, wa, monitors) {
    if (!rect || !wa || !Array.isArray(monitors) || monitors.length <= 1) return false;
    const ownContains = (g) => !!(g && g.x <= wa.x && wa.x + wa.width <= g.x + g.width
        && g.y <= wa.y && wa.y + wa.height <= g.y + g.height);
    let ownFound = false;
    for (const g of monitors) {
        if (ownContains(g)) { ownFound = true; break; }
    }
    if (!ownFound) return false;
    for (const g of monitors) {
        if (ownContains(g)) continue; // the strip's own monitor never counts
        if (!g) continue;
        const yOverlap = Math.min(rect.y + rect.height, g.y + g.height) - Math.max(rect.y, g.y);
        if (yOverlap <= 0) continue;
        const ox = Math.min(rect.x + rect.width, g.x + g.width) - Math.max(rect.x, g.x);
        if (ox > 2) return true;
    }
    return false;
}

// GHOST SLIVER geometry for a parked or seam-touching minimized slot. The
// slot's full rect must NEVER be ghosted wholesale: a parked slot's rect is
// a copied edge rect (full monitor width) and a straddle rect's clipped clone
// was the near-fullscreen ghost (observed 2026-12-18). The sliver is
// `sliverPx` wide, flush on the `clip` edge the slot is cut at, and shows the
// window's edge nearest the viewport — a LEFT sliver shows the window's RIGHT
// edge (the window continues left, off-view), a RIGHT sliver its LEFT edge.
// Returns { slice, target }: `slice` is the on-screen box, `target` places the
// FULL rect so the clone content aligns to the window's real position. Null
// when the inputs cannot form a sliver.
function computeGhostSliver(clip, rect, side, sliverPx) {
    if (!clip || !rect || (side !== 'left' && side !== 'right')) return null;
    const want = Math.floor(Number(sliverPx));
    const def = Math.max(8, Math.min(Math.floor(clip.width), Number.isFinite(want) && want > 0 ? want : 72));
    const slice = (side === 'left')
        ? { x: clip.x, y: rect.y, width: def, height: rect.height }
        : { x: clip.x + clip.width - def, y: rect.y, width: def, height: rect.height };
    const target = (side === 'left')
        ? { x: slice.x + slice.width - rect.width, y: rect.y, width: rect.width, height: rect.height }
        : { x: slice.x, y: rect.y, width: rect.width, height: rect.height };
    return { slice, target };
}

module.exports = { computeScrollLayout, realizedStripOverlaps, computeRevealEdgeShrink, minOnscreenBandPx, compareWindowsByPosition, clampPinRect, clampRectExact, computeRepositionLayout, rectFullyInWorkArea, keyAtPoint, monitorAtPoint, rectTouchesOtherMonitor, computeGhostSliver };
/* scrolling-layout.js END */
