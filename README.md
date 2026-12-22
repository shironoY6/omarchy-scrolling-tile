# omarchy-scrolling-tile

**English** | [日本語](README.ja.md)

![Scrolling strip in action: the focused window fills its area, the
out-of-view window peeks in from the left edge as an activation sliver, and
the other monitor is left untouched](OST_demo.png)

An extension that adds a Niri/hyprland-style horizontal scrolling layout on
X11/Cinnamon.

Used to Omarchy's scrolling mode (Super+L)? This takes the stress out of
tending Linux Mint machines too — scroll tiles per monitor (no dwindle in this
fork).

## At a glance

- Super + L toggles scrolling tile mode on (press again to turn off).
- Just like Niri/hyprland, keep spawning windows (Super + Enter also spawns
  a terminal, Omarchy-style). The first window fills the whole screen, the
  next splits 50%:50%, and beyond that they scroll to the right. The number
  of windows shown on one screen is configurable in settings.
- Switching to a fully visible window does not pan. A window that hangs off
  the screen snaps to the nearer edge.
- A window protruding into the neighbouring monitor becomes a ghost
  (screenshot) at the screen edge. A window touching the workspace edge (not
  the border between monitors) protrudes as a real window, not a ghost.
- There's a memory mode that remembers the position when you drag the title
  bar. Default OFF. In memory mode, when focus returns to that window, the
  window is placed the same way again.
- Clicking the screen edge transitions to the window at that edge
  (optional, ON/OFF in settings).

## Install

`./install.sh` installs into `~/.local/share/cinnamon/extensions/`:

- `--symlink` — dev mode: symlink the repo instead of copying
- `--no-hotkeys` — seed `enableHotkeys` off (keyless engine)
- `--no-edge` — skip the optional screen-edge click helper
- `--remove` — uninstall

The installer builds the optional `hyprmon-edge` helper (screen-edge click
transitions) when gcc + X11 headers are present, and compiles `po/*.po` when
`msgfmt` is available — `sudo apt install gcc libx11-dev libxrandr-dev
libxi-dev gettext`. Without them: English settings menu, no edge-click
transitions.

Manual install: symlink this folder as
`~/.local/share/cinnamon/extensions/omarchy-scrolling-tile@shirono` and
enable it in Extension Settings.

CLI tools:

`./tile-hookctl.sh status`
`./tile-hookctl.sh send <action> key=value`

## Hotkeys & controls

Hotkeys are on by default, but can be disabled from settings (`enableHotkeys`).
Key bindings can also be changed in the extension's settings dialog.

| Action | Default |
| --- | --- |
| Focus the strip window left / right | `Super+Alt+Left/Right` |
| Transition: focus + warp pointer | `Super+Left/Right` |
| Swap strip order | `Shift+Super+Left/Right` |
| Grow / shrink focused width | `Super+Ctrl+Left/Right` / `Shift+Super+Ctrl+Left/Right` |
| Toggle scrolling strip (this monitor) | `Super+L` |
| Reveal-edge (shrink just enough to expose the off-view window) | `Super+Ctrl+R` |
| Open a terminal, tiled into the strip | `Super+Return` |
| Toggle tiling / gaps (this workspace) | `Super+T` / `Super+G` |
| Force re-tile | `Shift+Super+T` |
| Reset the focused monitor's strip (order preserved) | `Shift+Super+R` |
| Toggle float / defloat all | `Super+V` / `Shift+Super+V` |
| Show engine status (notification) | `Shift+Super+S` |

**Cinnamon 6 already binds Super+Left/Right** to its own window tiling
(`push-tile-left/right`). You need to either clear Cinnamon's
`push-tile-left/right` or rebind the engine's keys to resolve the conflict.

Or install the companion project [mac-keys](https://github.com/shironoY6/mac-keys)
and it resolves itself automatically. mac-keys is an extension that lets you
copy/paste/select-all with the cmd key even on Linux, and it also adds this
extension's shortcuts.

## How window transitions behave — differences from Omarchy

- It was impossible to fully recreate Omarchy, so it has become a mod tuned
  to my personal taste.
- **Focus rule:** nothing moves for a fully visible focused window. In
  Omarchy the transition already starts by hovering. A window hanging off 
  the screen snaps to the monitor edge on click, and the other windows pack 
  around it. To make clicking easy, if there is a next window, a small slice 
  of its cut-off edge stays visible.
- **Reveal-edge (`Super+Ctrl+R`):** shrinks the visible windows by the
  smallest amount that exposes the edge band of the off-view window. Never
  grows. Use it to repair the layout when it goes wrong.
- **Resize pushes neighbours in the direction of the change:** resize a
  window with a right-click drag while holding Super, and the other windows
  are pushed out.
- **Reorder:** swap windows with a left-click drag while holding Super.

**Drag memories.** With memory mode ON, dragging the title bar remembers the
position (corrected so it doesn't hang off). Memories are hints for view
transitions; if the layout can't honour them they are ignored.

**Off-view windows.** How much a window overflows changes how it is handled.

- **Protruding past the workspace edge** (i.e. no other monitor beyond): as
  long as the majority of the window stays on the monitor, it stays a real
  clickable window, not a ghost.
- **Protruding into a neighbouring monitor:** Muffin interferes with the 
  window, so it is replaced by a fake window made from a screenshot (ghost) 
  and the body is minimized.
- **Fully off-screen:** minimized with no ghost. Its order in the strip is
  preserved, so it is reconstructed on re-focus.

## External tools & IPC

`~/.config/omarchy-scrolling-tile@shirono/hooks/` — `command.json` (consumed
every 100 ms), `status.json`, and the edge-state gate the edge strips consult.
Actions: `focus-neighbor`, `focus-neighbor-pointer`, `focus-edge`,
`swap-neighbor`, `resize-step`, `toggle-scrolling`, `reveal-edge`,
`open-terminal`, `toggle-tiling`, `toggle-gaps`, `retile`, `reset-layout`,
`toggle-float`, `defloat-all`, `pin-focused`, `show-status`, `notify`,
`dump-geometry`, `dump-stats`, `dump-ghosts`, `perf-reset`, `perf-ab`.

The optional `hyprmon-edge` C helper (built and autostarted by `install.sh`)
puts invisible 2px click areas on the exact left/right edge of every monitor:
a click steps the strip toward that edge, and an edge click on another monitor
activates the window nearest it.

## Settings

Configure dialog (Cinnamon → Preferences → Extensions → Configure):

![omarchy-scrolling-tile settings](OST_extension_settings.png)

Shipped defaults: tiling & scrolling on for new workspaces/monitors, 2
visible columns, 90 px reveal-edge shrink limit, 72 px activation sliver,
18 px ghost marker, no outer gap, 18 px inner gaps, 8 px resize step, 120 px minimum
tile, `gnome-terminal`, force-floating rules empty, off-screen minimize +
ghosts on, debug re-tile log off. The computed default window widths reserve
room for the ghost lanes, so a ghost fits with a full 18 px seam to its
neighbour. Engine-stamped widths re-share the leftover instead of freezing
it; a user-set width is never shrunk, and when it leaves no room the ghost
drops. Per-monitor scrolling and per-workspace tiling/gaps toggles persist
in `tiling-state.json`.

## Development

Base components are derived from the extension `hyprmon` by og-yona. 
The hyprmon modules are collected in the `hyprmon/` folder —
`tiling-state-io.js` and `forced-float-rules.js` used as-is from
[hyprmon](https://github.com/og-yona/hyprmon), and `scrolling-layout.js`,
`window-utils.js` and `window-grabs.js` modded here (reposition planner,
minimized-window gates, Super-drag detection). `node scroll-overflow.test.js`
runs the model unit tests.

## Translations

The Configure dialog is translated with gettext under the uuid domain: `po/`
holds the template (regenerate with `cinnamon-xlet-makepot .`) and the
translations, and Japanese ships as `po/ja.po`. `install.sh` compiles them to
`~/.local/share/locale/`. The dialog follows the session locale.

## License & attribution

GPL-3.0 — see [LICENSE](LICENSE). Based on [hyprmon](https://github.com/og-yona/hyprmon)
by og-yona; the scrolling engine, hotkey front-end and the `hyprmon-edge`
helper (our own, named for the hyprmon-style hooks protocol it reads) are by
shirono, 2026.