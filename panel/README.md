# strip-window-list

A panel applet that mirrors the scrolling strip of
[omarchy-scrolling-tile](https://github.com/shironoY6/omarchy-scrolling-tile):
window icons for the current monitor, in strip order, right on your panel.

![strip-window-list on the panel](screenshot.png)

## Dependency

This applet **requires** the omarchy-scrolling-tile extension. It reads the
engine's strip-order mirror (`tile-order.json`) and sends activate commands
back through the engine's hook directory — it is a view onto the engine's
state, not an independent window list. Install and configure the extension
first; the applet stays empty until the engine is running.

## What it shows

- Window icons **in strip order** for this monitor, scoped to ±3 windows
  around the focused one (max 7 icons), so the widget stays compact no matter
  how long the strip gets.
- The **focused window is highlighted** with an accent underline. When focus
  is not on this monitor's strip (other monitor, other workspace, or an
  unmanaged window), the head of the strip is shown instead.
- **Engine-parked slots are dimmed in place**, so you can see what is just
  out of view. User-minimized windows are absent until restored.

## Controls

- **Left-click** an icon: activate that window (restore + pan-in via the
  engine).
- **Middle-click** an icon: minimize it (engine-park); middle-clicking a
  dimmed parked slot restores it.

## Install

Add "strip-window-list" from the Cinnamon applet viewer, or copy
`files/strip-window-list@shirono/` into `~/.local/share/cinnamon/applets/`
and enable it from the applet viewer. No settings — it follows the engine.