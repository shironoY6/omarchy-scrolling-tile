#!/usr/bin/env bash
#
# spices-sync.sh — mirror the curated runtime subset of this repo into local
# cinnamon-spices fork clones, ready for submission/update PRs.
#
# Usage: ./spices-sync.sh <dir>
#
#   <dir> must contain the two fork clones:
#     <dir>/cinnamon-spices-extensions/
#     <dir>/cinnamon-spices-applets/
#
# Layout required by both spices repos (their README.md + validate-spice):
#
#   <uuid>/
#     info.json          generated here (author + license; 'author' is the
#                        only field the validator mandates, and it must be a
#                        github username without whitespace)
#     screenshot.png     copied from OST_demo.png (ext) / OST_applet.png (app)
#     README.md          ext: repo README; applet: panel/README.md (the
#                        spices website renders it; each spice gets its own)
#     files/<uuid>/      the runtime payload — exactly what Cinnamon installs
#
# validate-spice (run by the repos' GitHub Actions on every PR) additionally
# requires files/<uuid>/icon.png (square) and forbids the metadata.json
# fields icon/dangerous/last-edited plus any non-ASCII in metadata values;
# this script strips the forbidden fields and warns about a missing icon.
# After mirroring it runs the clone's own ./validate-spice when present.
#
# Deliberately NOT mirrored (Cinnamon never loads them; spices has no build
# step): install.sh, tile-hookctl.sh, hyprmon-edge.c, *.test.js, README.ja.md,
# PLAN.md, panel/ (the applet is its own spice, submitted separately).
#
# Notes:
#   - Versions are NOT touched here. Spices update notices key off the
#     "version" field in metadata.json: bump it in this repo first, then
#     sync, then open the update PR.
#   - One PR per spice, commit/PR titles in the format
#     "spice name: simple description, what the commit/pull request does"
#     (see .github/CONTRIBUTING.md in both spices repos).
#   - The applet spice depends on the extension (reads the engine's
#     tile-order.json, activates through it): state that in the applet PR.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXT_UUID="omarchy-scrolling-tile@shirono"
APP_UUID="strip-window-list@shirono"
INFO_AUTHOR="shironoY6"
INFO_LICENSE="GPL-3.0"

EXT_FILES=(
    extension.js
    engine.js
    external-hooks.js
    file-log.js
    ghost-preview.js
    hotkeys.js
    metadata.json
    settings-schema.json
)
EXT_DIRS=(hyprmon po)
APP_FILES=(applet.js metadata.json)   # read from panel/

if [[ $# -ne 1 ]]; then
    echo "usage: $0 <dir-with-spices-fork-clones>" >&2
    exit 2
fi
BASE="$1"
EXT_CLONE="$BASE/cinnamon-spices-extensions"
APP_CLONE="$BASE/cinnamon-spices-applets"

[[ -d "$EXT_CLONE/.git" ]] || { echo "error: missing clone $EXT_CLONE" >&2; exit 1; }
[[ -d "$APP_CLONE/.git" ]] || { echo "error: missing clone $APP_CLONE" >&2; exit 1; }

# Strip metadata.json fields the spices validator forbids (icon, dangerous,
# last-edited). Cinnamon may rewrite last-edited into the source file, so
# this lives here rather than in the repo.
sanitize_metadata() {
    python3 - "$1" <<'EOF'
import json, sys
path = sys.argv[1]
with open(path) as f:
    meta = json.load(f)
for key in ("icon", "dangerous", "last-edited"):
    meta.pop(key, None)
with open(path, "w") as f:
    json.dump(meta, f, indent=4, ensure_ascii=True)
    f.write("\n")
EOF
}

write_info() {
    printf '{\n    "author": "%s",\n    "license": "%s"\n}\n' \
        "$INFO_AUTHOR" "$INFO_LICENSE" > "$1"
}

# Copy $2 (repo-root filename) as files/<uuid>/icon.png; warn if absent —
# the validator requires a square icon.png.
place_icon() {
    local dest="$1" src="$2"
    if [[ -f "$SCRIPT_DIR/$src" ]]; then
        cp -a "$SCRIPT_DIR/$src" "$dest/icon.png"
    else
        echo "warning: no $src in repo root -> $(basename "$dest")/icon.png missing (validator requires a square icon.png)" >&2
    fi
}

validate() {
    local clone="$1" uuid="$2"
    if [[ -f "$clone/validate-spice" ]]; then
        (cd "$clone" && python3 ./validate-spice "$uuid")
    else
        echo "note: no validate-spice in $clone, skipping validation" >&2
    fi
}

sync_ext() {
    local dest="$EXT_CLONE/$EXT_UUID"
    rm -rf "$dest"
    mkdir -p "$dest/files/$EXT_UUID"
    cp -a "${EXT_FILES[@]/#/$SCRIPT_DIR/}" "$dest/files/$EXT_UUID"/
    cp -a "${EXT_DIRS[@]/#/$SCRIPT_DIR/}" "$dest/files/$EXT_UUID"/
    cp -a "$SCRIPT_DIR/OST_demo.png" "$dest/screenshot.png"
    cp -a "$SCRIPT_DIR/README.md" "$dest/README.md"
    # the spices site renders README.md only and README.ja.md is not shipped,
    # so drop the language-switcher line (the source repo keeps it; ja lives
    # on GitHub via the metadata url)
    sed -i -e '/^\*\*English\*\* |/d' "$dest/README.md"
    # the OST_*.png screenshots are not shipped in the spice tree either;
    # point the README's image links at the source repo's raw files instead
    # (absolute URLs render on both the GitHub branch view and the spices site)
    sed -i -E 's#\]\(OST_([A-Za-z_]+)\.png\)#](https://raw.githubusercontent.com/shironoY6/omarchy-scrolling-tile/main/OST_\1.png)#g' "$dest/README.md"
    write_info "$dest/info.json"
    sanitize_metadata "$dest/files/$EXT_UUID/metadata.json"
    place_icon "$dest/files/$EXT_UUID" "icon.png"
    echo "ext    -> $dest"
    validate "$EXT_CLONE" "$EXT_UUID"
}

sync_app() {
    local dest="$APP_CLONE/$APP_UUID"
    rm -rf "$dest"
    mkdir -p "$dest/files/$APP_UUID"
    cp -a "${APP_FILES[@]/#/$SCRIPT_DIR/panel/}" "$dest/files/$APP_UUID"/
    cp -a "$SCRIPT_DIR/OST_applet.png" "$dest/screenshot.png"
    cp -a "$SCRIPT_DIR/panel/README.md" "$dest/README.md"
    write_info "$dest/info.json"
    sanitize_metadata "$dest/files/$APP_UUID/metadata.json"
    place_icon "$dest/files/$APP_UUID" "applet-icon.png"
    echo "applet -> $dest"
    validate "$APP_CLONE" "$APP_UUID"
}

sync_ext
sync_app
echo "done. commit + PR per spice from the clones (title: 'spice name: ...')."