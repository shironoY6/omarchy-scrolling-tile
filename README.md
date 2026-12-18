# omarchy-scrolling-tile

![Scrolling strip in action: the focused window fills its area, the
out-of-view window hangs off the left edge as an activation sliver, and
the other monitor is left alone](OST_demo.png)

The Niri/hypr like scrolling-strip tiling engine on X11/cinnamon (based off hyprmon by og-yona).

You love Omarchy's scrolling mode (Super+L) but you still manage some Linux
Mint systems? This Mint extension will bring just that (no dwindle support in
this fork). Use Super + Alt + Left/Right to switch the active window
(Super + Left/Right additionally warps the pointer into it), and
Shift + Super + Left/Right to swap the window positions. Click into the
ghost sliver to switch into the window partially outside.

## Window rules

- Focus rule (spec): if the whole window area is visible, no movement. If the
  activated window lacks its whole area, it snaps to the work-area edge it came
  from and the other windows are placed in strip order around it.
- Hover is not activation: with focus-follows-mouse, moving the pointer over a
  window gives it the native focus (so you can type into it), but the strip
  does not move — no reveal, no coord restore, no pan. A real activation (a
  button press, a hotkey, Alt+Tab) is what runs the focus rule.
- Clicking a window that hangs past the work-area edge activates it — the
  press itself, not a focus change: under focus-follows-mouse the hover
  already focused the window, so the click produces no event for the engine
  to see. It returns whole at its remembered coords (edge-pinned when it
  has none), and the pointer follows the window if the pan slid it out from
  under the cursor. Clicking a FULLY VISIBLE window never moves the layout
  — a side-by-side copy/paste arrangement survives clicking either window.
  The click source is the hyprmon-edge helper's XI2 raw-button relay
  (v0.744, see below): Cinnamon's stage never sees presses landing on
  client windows, and only device-level XI2 raw events see every click.
- An engine-minimized window that the user brings back (taskbar click,
  Alt+Tab) stays back: the engine notices the escape and reflows the strip
  around it instead of re-hiding it.
- Reveal rule (spec): fill as it is, then shrink only (within the limit), never
  grow — one press per call.
- Push-on-resize: the window under a live resize grab keeps the position the
  grab left it at; the neighbours are placed end-to-end around it, so its new
  width pushes them away (earlier windows left, later windows right). A live
  MOVE grab skips the retile; the drop settles the layout.
- Manual reposition (v0.745 pack model): a plain title-bar drag records the
  window's coords — the dropped rect, clamped to the work area (dropped y/height
  kept) — in a per-monitor, per-window table. Positions are PAN HINTS, never
  absolute placements: a gap is never allowed in the scrolling tile, so every
  retile is ONE CONTIGUOUS PACK in strip order. The anchor — the most recent
  drop or activation (activation is drop-equivalent), else the first valid
  memory — holds its remembered x exactly; every other window abuts its
  strip neighbour, sliding with the pan if its own memory disagrees
  (pinSlides). EVERY neighbour pair in the pack — including pairs where both
  windows hold memories — is separated by exactly one innerGap seam (v0.749:
  a remembered width becomes a cell that carries its own seam share, so the
  frame renders at the remembered width while the seam stays full).
  Widths are remembered EXACT (fav width, else a learned width
  override, else the realized frame width un-padded; only windows with none
  of these split their run's remembered space evenly) — nothing ever
  stretches, and corrupt memories are evicted, not honored. Memories that
  stack or contradict each other never produce stacks or wallpaper seams:
  the pack resolves them into slides. CELLS WITH NO ROOM PARK (pack
  collapse): a packed cell that leaves the band, and a crossing slot the
  live-hang rule would minimize anyway (its on-monitor slice under half its
  width, or reaching another monitor), takes ZERO width — survivors repack
  contiguous around the anchor (the collapse pan is re-solved over the FINAL
  park set, so windows that park late never drag the anchor off its
  remembered x — v0.746), the parked window minimizes with an honest
  frame (its own memory, else its surviving neighbour), and its ghost gets
  a marker LANE flush at the strip end, outlined with
  a thin accent border so a featureless slice (a dark nav rail, an empty
  margin) never reads as a dead pixel column. A lane that would dangle
  past the monitor edge is CLAMPED into the band (v0.746), fully on the
  monitor; only a lane with no on-band remnant is dropped — the engine's
  edge sliver covers that case. Leftover
  wallpaper exists only PAST the strip end, never between windows. With no
  monitor list available the planner never strands a crossing: it stays
  placed and the engine decides hang vs minimize. Coords survive minimize,
  restore and focus changes; they are forgotten only by
  deliberate acts: reset, window close, reorder (both swap partners), or
  a work-area change that leaves a remembered rect not fully showable. A click without
  travel records nothing. A window crossing the work-area edge stays a real
  window hanging off-view (its visible slice is clickable, see the
  click-activation rule above) as long as its majority stays on its own
  monitor; crossing slots that reach into another monitor or sit fully
  off-view minimize with a ghost lane instead.
- Reorder: Super+title-bar drag drops the window into the neighbour under the
  drop center — visible windows by their frame, minimized windows by their
  ghost sliver (aim at what you see) — and the strip re-snaps to its slots
  (activation sliver included).
- Activation decision tree (v0.738) — any deliberate activation (click,
  ghost click, Alt+Tab, taskbar, Super+arrows) asks three questions in
  order: is the window already showing its WHOLE area? then nothing moves.
  Does it have a remembered fav position? then it is revealed AT THAT
  position (activation is drop-equivalent for keyboard and taskbar too,
  not just ghost/click — the most recent claim wins and neighbours
  slide/park around it). Neither? then it is revealed whole, snapped flush
  to the nearer work-area edge (memory never steers a window it was not
  taken from). A reposition plan never parks the window being revealed
  (v0.747): when the solved pack would park the focused window, the pack
  re-solves with the focus as its anchor (its remembered x, else the view
  edge its cell violated), so the activation reveals the window whole
  instead of leaving it on the anchor's frame — the engine's minimize pass
  skips the focused window, so a parked focus would sit on top of it.
  Runs placed around pins never grow PAST the physical
  monitor edge: a window whose on-monitor slice would be under half its
  width parks (minimized, memory kept, back via taskbar/Alt+Tab/edge)
  instead of hiding content in the dead zone beyond the screen. A park
  stamps the window's current width as an override first, so the width
  survives the park — Muffin clamps frames at unminimize, and the planner
  keeps the stamped width instead of the clamped lie. A parked slot's ghost
  sits on its marker LANE flush at the strip end — clamped into the monitor
  band when it would dangle past the edge (v0.746) — else on the edge
  sliver (v0.740/v0.745): off-view never means invisible. A forced
  recompute that reproduces the remembered plan exactly (same order,
  offset, off-view and crossing sets) is skipped — the layout stands and
  the ghost slots stop churning.
- Honest frames only (v0.743): an engine-minimized window's frame is a
  park LIE (#minimizeEngineWindow snaps a parked window onto a copied
  edge rect before hiding it), so planners NEVER read those frames back —
  engine-minimized keys (and frames restored from a park lie by
  reset-layout or a session restore) get no width from the engine and
  fall back to an even share; learned overrides still win. This kills the
  degenerate full-width pile-up where fake frames fed themselves back.
  Seam safety is ANY-TOUCH: the engine never programmatically places a
  window on a rect that REACHES into another monitor (Muffin clamps at
  the SCREEN edge, not the monitor edge, so a mid-screen straddle lands
  on the neighbour) — a live snap onto such a slot is skipped, a
  minimized slot minimizes IN PLACE, and off-SCREEN excess (no monitor
  there) still parks normally. A parked or seam-touching minimized slot
  ghosts as a thin edge sliver (`ghostSliverPx`, default 72) flush on the
  cut edge, showing the window's edge nearest the viewport — never the
  full copied/straddling rect, which used to paint a near-fullscreen
  clone above every window. reset-layout brings engine-minimized windows
  back and discards their park-lie frames before re-planning.

Hotkeys are optional (`enableHotkeys`, default on, macOS-style Super keys):
hotkeys.js dispatches presses straight into the same
command dispatcher the file IPC uses — no command.json round-trip for
keypresses. Off = keyless engine. The file IPC stays for external tools:
`~/.config/omarchy-scrolling-tile@shirono/hooks/` (command.json consumed once
per 100 ms poll, stale-guarded at 10 s, status.json rewritten on dirty,
edge-state gate — `enabled`/`gap` — rewritten with it for screen-edge click
strips). No BSP, no sideviews, no opacity, no borders.

Cinnamon 6 already binds plain Super+Left/Right to its own window tiling
(`push-tile-left/right` in `org.cinnamon.desktop.keybindings.wm`). Only one
owner per hotkey combo survives — later registrations are dropped silently —
and Cinnamon's keys are in place before extensions load, so on a fresh
Cinnamon the engine's Super+Left/Right transition hotkeys quietly lose to
the snap keys. Options: clear `push-tile-left/right` (or rebind the
engine's transition hotkeys in the extension settings), or install the
companion [mac-keys](https://github.com/shironoY6/mac-keys), which
registers the strip actions (focus, swap, grow/shrink, toggles) on
modifier variants instead and leaves plain Super+arrows to Cinnamon. The
mac-keys installer offers to switch this engine keyless, making mac-keys
the hotkey owner.

Actions accepted in command.json: focus-neighbor, focus-edge (dir W/E +
monitorX + xt, the strip press's X server time, for screen-edge click
strips), swap-neighbor, resize-step,
toggle-scrolling, reveal-edge, open-terminal, toggle-tiling, toggle-gaps,
retile (arg=force), reset-layout, toggle-float, defloat-all, show-status,
notify, dump-geometry, dump-stats, perf-reset, perf-ab.

Screen-edge click focus is an optional C helper in this repo
(`hyprmon-edge.c`): invisible 2px strips ON the exact left/right edges of
every monitor, full screen height (panel row and window area included) —
the pointer's hard stop at the screen boundary is the aiming aid, so the
strips stay thin and steal almost nothing from the windows. Adjacent
monitors get mirrored 2px columns inside the gap between them. A click
steps the strip toward the edge (same monitor) or activates the managed
window closest to the clicked edge (another monitor). Strips map only
while the edge-state gate is fresh and tiling is on — otherwise clicks
pass through to the windows underneath. Over the panel rows the panel
window keeps input (an X11 stacking limit the strips can't beat), so
there the engine itself catches the edge press from the XI2 click relay
instead — the click also reaches the panel background, but a plain
panel click no longer disturbs the layout (no focused window, no
reflow). `./install.sh` builds it into
`~/.local/bin` and registers its autostart entry pointing at this
engine's hooks dir; `--no-edge` skips it, and missing gcc/X11 headers
only downgrade the install — the engine itself never needs the helper.
(Width/top stay tunable via `--width`/`--top`; the earlier pointer
friction at monitor boundaries was removed — with the strips on the
boundary themselves it only got in the way.)

XI2 click relay (v0.744): the same helper also selects XI2 RAW button
events on the root window (device-level snooping — no grabs, nothing
consumed; `XIAllDevices`, the only selection that delivers every
press AND release on this Xorg) and appends one NDJSON line per
left/middle/right event to `hooks/x-clicks`: root coords resolved with
XQueryPointer at event time, plus the X server time and wall-clock
`ts`. This is why click-activation works over CLIENT windows at all:
neither Cinnamon's Clutter stage nor a root core-selection ever sees
those presses — they go straight to the client. The engine consumes
the file incrementally on its 100 ms poll (stale-guarded via `ts`,
rotated at 64 KiB, self-healing if the file is deleted); duplicate
slave/master copies collapse on the server time, presses swallowed by
the strips are suppressed (and the focus-edge command carries the
press's server time as `xt` so a raw-first race dedups exactly — one
physical edge click, one action). Needs `libxi-dev` (+ `-lXi`);
without it the helper degrades to strips-only, as before.

Model modules come from hyprmon: tiling-state-io.js and forced-float-rules.js
are reused verbatim; scrolling-layout.js, window-utils.js and window-grabs.js
are extended here (reposition planner, minimized-window gates, Super detection
at grab end). `scroll-overflow.test.js` runs them (the one side-state test is
dropped: the engine keeps that state inline in engine.js).

Install: `./install.sh` (copy by default, `--symlink` for dev mode,
`--no-hotkeys` seeds enableHotkeys off, `--no-edge` skips the edge-click
helper, `--remove` uninstalls), or symlink this folder as
`~/.local/share/cinnamon/extensions/omarchy-scrolling-tile@shirono` and
enable it in Expansion Settings. The installer also builds the optional
hyprmon-edge helper when gcc + X11 headers are present. CLI companion:
`./tile-hookctl.sh status` / `send <action> key=value`.

## Settings

The Configure dialog (Cinnamon → Preferences → Extensions → Configure):

![omarchy-scrolling-tile settings](OST_extension_settings.png)

Shown with the shipped defaults: scrolling on for new monitors, 2 visible
columns, 90 px reveal-edge shrink limit, 72 px activation sliver, 18 px
outer/inner gaps, 8 px keyboard resize step, 120 px minimum tile. Per-monitor
scrolling and per-workspace tiling toggles persist independently in
`tiling-state.json`.

## Translations

The settings GUI is translated through Cinnamon's per-extension gettext
domain (the uuid). `po/` holds the template
(`po/omarchy-scrolling-tile@shirono.pot`, regenerate with
`cinnamon-xlet-makepot .`) and translations — Japanese ships as
`po/ja.po`. `./install.sh` compiles every `po/*.po` into
`~/.local/share/locale/<lang>/LC_MESSAGES/<uuid>.mo` (the same mechanism as
`cinnamon-xlet-makepot --install`; the official spice install does this
too). Which language the Configure dialog shows follows your session
locale — e.g. `LANGUAGE=ja_JP.UTF-8` for Japanese. Other languages
welcome: add a `po/<lang>.po` based on the template.

## License & attribution

GPL-3.0 — see [LICENSE](LICENSE). Based on
[hyprmon](https://github.com/og-yona/hyprmon) by og-yona. The scrolling-strip
engine, the hotkey front-end and everything else here are derivative works,
modified and extended by shirono, 2026: focus rule, push-on-resize,
reveal-edge shrink, minimize + static ghost previews, hover-focus
integration, the optional hotkey front-end, and the screen-edge click
helper (hyprmon-edge, adapted from hyprmon's).
