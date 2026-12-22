#!/usr/bin/env bash
set -euo pipefail
# omarchy-scrolling-tile installer (Cinnamon extension)
# File: install.sh
# Brief: Installs the scrolling-strip tiling engine (with optional
#        macOS-style hotkeys). Copies (or symlinks) this folder into Cinnamon's extensions
#        directory and registers it in the enabled-extensions gsettings key.
#
# Usage:
#   ./install.sh                  # default: copy via rsync + enable
#   ./install.sh --copy           # same as default
#   ./install.sh --symlink        # dev mode: symlink repo into extensions dir
#   ./install.sh --no-hotkeys     # seed enableHotkeys=false (keyless engine)
#   ./install.sh --no-edge        # skip the hyprmon-edge C helper (edge-click strips)
#   ./install.sh --no-panel       # skip the strip-window-list panel applet
#   ./install.sh --remove         # uninstall: remove folder + gsettings entry
#   ./install.sh --help
#
# Notes:
# - After installing, restart Cinnamon (X11): `cinnamon --replace`
# - enableHotkeys can be flipped later in System Settings -> Extensions.
# - If the mac-keys companion is installed AND enabled, the installer offers
#   to seed enableHotkeys=false: Cinnamon gives one owner per hotkey combo
#   and drops duplicates silently, so mac-keys needs the engine keyless.
# - The edge-click helper (hyprmon-edge.c) is built into ~/.local/bin and its
#   autostart entry installed, unless --no-edge or missing gcc/X11 headers.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

MODE="copy"
NO_HOTKEYS="0"
NO_EDGE="0"
NO_PANEL="0"
REMOVE="0"

for arg in "$@"; do
  case "$arg" in
    --copy) MODE="copy" ;;
    --symlink|--link|--dev) MODE="symlink" ;;
    --no-hotkeys|--keyless) NO_HOTKEYS="1" ;;
    --no-edge) NO_EDGE="1" ;;
    --no-panel) NO_PANEL="1" ;;
    --remove|--uninstall) REMOVE="1" ;;
    -h|--help)
      sed -n '1,26p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown argument: $arg"
      echo "Run: $0 --help"
      exit 2
      ;;
  esac
done

if [[ ! -f "$SCRIPT_DIR/metadata.json" ]]; then
  echo "ERROR: metadata.json not found in: $SCRIPT_DIR"
  echo "Run this from the omarchy-scrolling-tile folder."
  exit 1
fi

UUID="$(
  python3 - <<'PY' 2>/dev/null || true
import json
with open("metadata.json","r",encoding="utf-8") as f:
    print(json.load(f).get("uuid",""))
PY
)"
if [[ -z "$UUID" ]]; then
  echo "ERROR: could not read uuid from metadata.json"
  exit 1
fi

DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
DEST_BASE="$DATA_HOME/cinnamon/extensions"
DEST="$DEST_BASE/$UUID"
SPICE_DIR="$HOME/.config/cinnamon/spices/$UUID"
SPICE_FILE="$SPICE_DIR/$UUID.json"

# ---- panel applet (companion widget, panel/ subdir) ----
PANEL_UUID="strip-window-list@shirono"
PANEL_SRC="$SCRIPT_DIR/panel"
PANEL_DEST="$DATA_HOME/cinnamon/applets/$PANEL_UUID"

# ---- gsettings helpers (enabled-extensions list) ----
gsettings_add_uuid() {
  python3 - "$UUID" <<'PY'
import ast, subprocess, sys
uuid = sys.argv[1]
out = subprocess.run(['gsettings', 'get', 'org.cinnamon', 'enabled-extensions'],
                     capture_output=True, text=True).stdout.strip()
try:
    lst = ast.literal_eval(out)
    if not isinstance(lst, list): lst = []
except Exception:
    lst = []
if uuid not in lst:
    lst.append(uuid)
    subprocess.run(['gsettings', 'set', 'org.cinnamon', 'enabled-extensions', str(lst)],
                   check=True)
    print(f"enabled-extensions += {uuid}")
else:
    print(f"already enabled: {uuid}")
PY
}

gsettings_remove_uuid() {
  python3 - "$UUID" <<'PY'
import ast, subprocess, sys
uuid = sys.argv[1]
out = subprocess.run(['gsettings', 'get', 'org.cinnamon', 'enabled-extensions'],
                     capture_output=True, text=True).stdout.strip()
try:
    lst = ast.literal_eval(out)
    if not isinstance(lst, list): lst = []
except Exception:
    lst = []
if uuid in lst:
    lst.remove(uuid)
    subprocess.run(['gsettings', 'set', 'org.cinnamon', 'enabled-extensions', str(lst)],
                   check=True)
    print(f"enabled-extensions -= {uuid}")
else:
    print(f"not in enabled-extensions: {uuid}")
PY
}

# ---- translations (same mechanism as `cinnamon-xlet-makepot --install`:
# po/<lang>.po -> ~/.local/share/locale/<lang>/LC_MESSAGES/<uuid>.mo;
# Cinnamon's settings dialog translates via the gettext domain named by
# the uuid, see cinnamon-settings/bin/ExtensionCore.py) ----
LOCALE_DIR="$DATA_HOME/locale"

install_translations() {
  if [[ ! -d "$SCRIPT_DIR/po" ]]; then
    return 0
  fi
  if ! command -v msgfmt >/dev/null 2>&1; then
    echo "NOTE: msgfmt not found (package 'gettext'); skipping translations."
    return 0
  fi
  local n=0 po lang
  for po in "$SCRIPT_DIR"/po/*.po; do
    [[ -e "$po" ]] || continue
    lang="$(basename "$po" .po)"
    mkdir -p "$LOCALE_DIR/$lang/LC_MESSAGES"
    if msgfmt -c "$po" -o "$LOCALE_DIR/$lang/LC_MESSAGES/$UUID.mo"; then
      n=$((n+1))
    fi
  done
  if [[ "$n" -gt 0 ]]; then
    echo "Installed $n translation file(s) into $LOCALE_DIR (session language decides what the settings dialog shows)."
  fi
}

remove_translations() {
  [[ -d "$LOCALE_DIR" ]] || return 0
  local mo removed=0
  for mo in "$LOCALE_DIR"/*/LC_MESSAGES/"$UUID".mo; do
    [[ -e "$mo" ]] || continue
    rm -f "$mo"
    removed=$((removed+1))
  done
  if [[ "$removed" -gt 0 ]]; then
    echo "Removed $removed translation file(s)."
  fi
}

# ---- edge-click helper (optional C component) ----
# hyprmon-edge: 2px screen-edge click strips, full screen height (the strip
# sits on the monitor boundary itself, so the pointer's edge stop is the aim).
# Built into ~/.local/bin; its autostart entry points it at this engine's
# hooks dir. The engine's JS half (focus-edge action + edge-state gate) is
# always installed — without the helper the strips simply don't exist and
# clicks at the screen edges behave normally. Skipped on --no-edge or when
# gcc / the X11+Xrandr+XInput2 headers are missing.
install_edge_helper() {
  if [[ "$NO_EDGE" == "1" ]]; then
    echo "NOTE: --no-edge: skipping the hyprmon-edge helper."
    return 0
  fi
  if [[ ! -f "$SCRIPT_DIR/hyprmon-edge.c" ]]; then
    echo "NOTE: hyprmon-edge.c not found; skipping the helper."
    return 0
  fi
  if ! command -v gcc >/dev/null 2>&1; then
    echo "NOTE: gcc not found; skipping the hyprmon-edge helper (no edge-click strips)."
    return 0
  fi
  # Header probe before the real build (same graceful pattern as msgfmt).
  local probe
  probe="$(mktemp)"
  if ! printf '#include <X11/Xlib.h>\n#include <X11/extensions/Xrandr.h>\n#include <X11/extensions/XInput2.h>\nint main(void){return 0;}\n' \
       | gcc -x c - -lX11 -lXrandr -lXi -o "$probe" 2>/dev/null; then
    rm -f "$probe"
    echo "NOTE: X11/Xrandr/XInput2 headers not found; skipping the hyprmon-edge helper."
    echo "      Install 'libx11-dev' + 'libxrandr-dev' + 'libxi-dev' (Debian/Ubuntu)"
    echo "      or 'libX11-devel' + 'libXrandr-devel' + 'libXi-devel' (Fedora), then re-run."
    return 0
  fi
  rm -f "$probe"

  local BIN_DIR="$HOME/.local/bin"
  mkdir -p "$BIN_DIR"
  # Build to a temp name + atomic rename: a running hyprmon-edge holds the
  # old binary open, and renaming over a running executable fails (ETXTBSY).
  if ! gcc -O2 -Wall -o "$BIN_DIR/.hyprmon-edge.new" "$SCRIPT_DIR/hyprmon-edge.c" -lX11 -lXrandr -lXi; then
    rm -f "$BIN_DIR/.hyprmon-edge.new"
    echo "ERROR: hyprmon-edge.c failed to build; leaving any previous binary untouched."
    return 0
  fi
  mv "$BIN_DIR/.hyprmon-edge.new" "$BIN_DIR/hyprmon-edge"
  chmod 755 "$BIN_DIR/hyprmon-edge"
  echo "Built hyprmon-edge into $BIN_DIR."

  local CFG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
  mkdir -p "$HOME/.config/autostart"
  cat > "$HOME/.config/autostart/hyprmon-edge.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=omarchy-scrolling-tile edge focus
Comment=Screen-edge click focus zones
Exec=$BIN_DIR/hyprmon-edge --cmd $CFG_HOME/$UUID/hooks/command.json
Terminal=false
X-GNOME-Autostart-enabled=true
EOF
  chmod 644 "$HOME/.config/autostart/hyprmon-edge.desktop"
  echo "Autostart entry written: ~/.config/autostart/hyprmon-edge.desktop"
  if pgrep -x hyprmon-edge >/dev/null 2>&1; then
    echo "NOTE: hyprmon-edge is already running — re-login (or restart it) to use the new build."
  fi
}

# ---- panel applet (companion widget, panel/ subdir) ----
# strip-window-list@shirono: per-panel mirror of this monitor's strip (icons
# in strip order, left-click activates, middle-click minimizes). Installed as
# its own applet uuid: Cinnamon resolves applets against the applets/ folder +
# applet.js, so a widget cannot share the extension's uuid — but it ships in
# this repo and talks to the engine over file IPC only (tile-order.json /
# command.json). It hides itself until the engine writes the order mirror.
# Panel placement is manual (right-click panel -> Add applets to the panel);
# existing panel entries keep working across reinstalls (stable uuid).
install_panel_applet() {
  if [[ "$NO_PANEL" == "1" ]]; then
    echo "NOTE: --no-panel: skipping the strip-window-list applet."
    return 0
  fi
  if [[ ! -f "$PANEL_SRC/applet.js" ]]; then
    echo "NOTE: panel/applet.js not found; skipping the panel applet."
    return 0
  fi
  mkdir -p "$(dirname "$PANEL_DEST")"
  if [[ "$MODE" == "symlink" ]]; then
    rm -rf "$PANEL_DEST"
    ln -s "$PANEL_SRC" "$PANEL_DEST"
    echo "Panel applet symlinked: $PANEL_DEST -> $PANEL_SRC"
  else
    mkdir -p "$PANEL_DEST"
    rsync -a --delete "$PANEL_SRC/" "$PANEL_DEST/"
    echo "Panel applet copied to: $PANEL_DEST"
  fi
  echo "NOTE: add it to a panel: right-click panel -> 'Add applets to the"
  echo "      panel' -> search 'strip-window-list' (one instance per monitor)."
  echo "      It stays hidden until the engine writes tile-order.json."
}

# ---- uninstall ----
if [[ "$REMOVE" == "1" ]]; then
  if [[ -e "$DEST" || -L "$DEST" ]]; then
    echo "Removing: $DEST"
    rm -rf "$DEST"
    echo "Removed."
  else
    echo "Nothing to remove at: $DEST"
  fi
  remove_translations
  gsettings_remove_uuid
  if [[ -e "$PANEL_DEST" || -L "$PANEL_DEST" ]]; then
    echo "Removing panel applet: $PANEL_DEST"
    rm -rf "$PANEL_DEST"
    echo "  (panel entries for it disable themselves on the next restart;"
    echo "   remove them from the panel if you want them gone)"
  fi
  if [[ -x "$HOME/.local/bin/hyprmon-edge" ]]; then
    echo "NOTE: ~/.local/bin/hyprmon-edge is left in place; with the extension"
    echo "      gone its gate file goes stale and the edge strips unmap by themselves."
  fi
  echo "Repo and user settings/config are untouched."
  exit 0
fi

# ---- install ----
mkdir -p "$DEST_BASE"

echo "Repo:  $SCRIPT_DIR"
echo "UUID:  $UUID"
echo "Dest:  $DEST"
echo "Mode:  $MODE"

if [[ "$MODE" == "symlink" ]]; then
  rm -rf "$DEST"
  ln -s "$SCRIPT_DIR" "$DEST"
  echo "Symlink created."
else
  mkdir -p "$DEST"
  rsync -a --delete \
    --exclude '.git/' \
    --exclude '.github/' \
    --exclude '.vscode/' \
    --exclude '*.swp' \
    --exclude '*~' \
    --exclude '__pycache__/' \
    --exclude 'hyprmon-edge.c' \
    --exclude 'panel/' \
    "$SCRIPT_DIR/" "$DEST/"
  echo "Files copied."
fi

# ---- seed keyless mode (shared by --no-hotkeys and the companion guard) ----
seed_keyless() {
  mkdir -p "$SPICE_DIR"
  python3 - "$SPICE_FILE" <<'PY'
import json, os, sys
path = sys.argv[1]
data = {}
if os.path.exists(path):
    try:
        with open(path, 'r', encoding='utf-8') as f:
            data = json.load(f)
    except Exception:
        data = {}
entry = data.get('enableHotkeys')
if not isinstance(entry, dict):
    entry = {}
entry['type'] = 'checkbox'
entry.setdefault('default', True)
entry['value'] = False
data['enableHotkeys'] = entry
with open(path, 'w', encoding='utf-8') as f:
    json.dump(data, f, indent=4)
print(f"seeded enableHotkeys=false in {path}")
PY
}

if [[ "$NO_HOTKEYS" == "1" ]]; then
  seed_keyless
fi

# ---- companion guard: mac-keys owns the strip hotkeys ----
# mac-keys@shirono registers the same default combos as the engine's built-in
# hotkeys (focus/swap inverted, toggles identical). Cinnamon gives one owner
# per combo and drops the losers silently, so if mac-keys is installed AND
# enabled, the engine should stay keyless.
MAC_KEYS_UUID="mac-keys@shirono"
companion_active() {
  [[ -e "$DEST_BASE/$MAC_KEYS_UUID" || -L "$DEST_BASE/$MAC_KEYS_UUID" ]] || return 1
  python3 - "$MAC_KEYS_UUID" <<'PY'
import ast, subprocess, sys
uuid = sys.argv[1]
out = subprocess.run(['gsettings', 'get', 'org.cinnamon', 'enabled-extensions'],
                     capture_output=True, text=True).stdout.strip()
try:
    lst = ast.literal_eval(out)
    sys.exit(0 if uuid in (lst if isinstance(lst, list) else []) else 1)
except Exception:
    sys.exit(1)
PY
}

if [[ "$NO_HOTKEYS" != "1" ]] && companion_active; then
  if [[ -t 0 ]]; then
    echo "Companion guard: mac-keys ($MAC_KEYS_UUID) is installed and enabled."
    echo "  Its hotkeys collide with the engine's built-in ones (one owner per"
    echo "  combo in Cinnamon — the losers are dropped silently)."
    read -r -p "  Keep the engine's built-in hotkeys OFF? (recommended) [Y/n] " ans
    ans="${ans:-Y}"
    if [[ "$ans" =~ ^[Yy]$ ]]; then
      seed_keyless
    else
      echo "  Kept engine hotkeys ON — expect collisions with mac-keys."
    fi
  else
    echo "Companion guard: mac-keys ($MAC_KEYS_UUID) is installed and enabled;"
    echo "  its hotkeys collide with the engine's built-in ones. Non-interactive"
    echo "  run — left untouched. Re-run with --no-hotkeys, or uncheck"
    echo "  enableHotkeys in the engine's Configure dialog."
  fi
fi

gsettings_add_uuid
install_translations
install_edge_helper
install_panel_applet

cat <<EOF

Next steps:
1) Restart Cinnamon (X11): cinnamon --replace
   (or toggle the extension in System Settings -> Extensions)

2) Configure:
   System Settings -> Extensions -> "omarchy-scrolling-tile" -> Configure
   (hotkeys: enableHotkeys checkbox + per-action keybindings)

3) Optional panel widget: right-click a panel -> "Add applets to the panel"
   -> "strip-window-list" (one instance per monitor; it mirrors this
   engine's strip and hides itself until the engine runs)

Installed to:
  $DEST
  $PANEL_DEST (panel applet, if installed)

EOF

# ---- Optional Cinnamon restart prompt (X11 only, interactive only) ----
SESSION_TYPE="${XDG_SESSION_TYPE:-unknown}"
can_restart="0"
if [[ "$SESSION_TYPE" == "x11" ]] && command -v cinnamon >/dev/null 2>&1; then
  can_restart="1"
fi

if [[ -t 0 ]]; then
  if [[ "$can_restart" == "1" ]]; then
    echo "Cinnamon session type: $SESSION_TYPE"
    read -r -p "Restart Cinnamon now? [y/N] " ans
    ans="${ans:-N}"
    if [[ "$ans" =~ ^[Yy]$ ]]; then
      echo "Restarting Cinnamon (X11) ..."
      nohup cinnamon --replace >/tmp/omarchy-scrolling-tile-cinnamon-replace.log 2>&1 &
      disown || true
      echo "Requested Cinnamon restart. Log: /tmp/omarchy-scrolling-tile-cinnamon-replace.log"
    else
      echo "Skipped. If needed: cinnamon --replace"
    fi
  else
    echo "Cinnamon restart not offered (session type: $SESSION_TYPE)."
  fi
else
  echo "Non-interactive install: skipping Cinnamon restart prompt."
fi