#!/usr/bin/env bash
# tile-hookctl — CLI companion for the omarchy-scrolling-tile engine.
# Writes command.json to the engine's hooks dir (consumed by its 100 ms poll,
# consume-once, stale-guarded at 10 s) and reads status.json for status output.
#
# Usage:
#   tile-hookctl status
#   tile-hookctl send <action> [key=value ...]
# examples:
#   tile-hookctl send focus-neighbor dir=right
#   tile-hookctl send swap-neighbor dir=left
#   tile-hookctl send resize-step sign=1
#   tile-hookctl send reveal-edge
#   tile-hookctl send retile arg=force
#   tile-hookctl send open-terminal

UUID="${TILE_UUID:-omarchy-scrolling-tile@shirono}"
BASE_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/${UUID}/hooks"
STATUS_PATH="${BASE_DIR}/status.json"
COMMAND_PATH="${BASE_DIR}/command.json"

json_get() { # jq expression against status.json
  jq -r "$1" "$STATUS_PATH" 2>/dev/null
}

active_summary() {
  if [[ ! -f "$STATUS_PATH" ]]; then
    echo "tile engine not running (no status.json)"
    return 0
  fi

  if command -v jq >/dev/null 2>&1; then
    local ws scrolling
    ws="$(json_get '.active.workspace // 1')"
    scrolling="$(json_get '(.active.scrollingMonitors // []) | if length > 0 then join(",") else "-" end')"
    echo "WS${ws} scrolling:${scrolling}"
  else
    echo "tile engine"
  fi
}

tooltip() {
  if [[ ! -f "$STATUS_PATH" ]]; then
    echo "Status unavailable"
    return 0
  fi

  if command -v jq >/dev/null 2>&1; then
    jq -r '
      .active as $a |
      "Workspace: \($a.workspace)",
      "Tiling: \(if $a.tilingEnabled then "ON" else "OFF" end)",
      "Gaps: \(if $a.gapsEnabled then "ON" else "OFF" end)",
      "Scrolling monitors: \($a.scrollingMonitors // [] | if length > 0 then join(", ") else "none" end)"
    ' "$STATUS_PATH" 2>/dev/null || echo "Status parse error"
  else
    echo "Install jq for rich tooltip output"
  fi
}

send_action() {
  # first arg = action, rest are key=value pairs
  local action="$1"; shift
  local obj="{\"action\":\"${action}\",\"ts\":$(( $(date +%s) * 1000 ))"
  for kv in "$@"; do
    local k="${kv%%=*}" v="${kv#*=}"
    if [[ "$v" =~ ^-?[0-9]+(\.[0-9]+)?$ ]]; then
      obj+=",\"${k}\":${v}"
    else
      obj+=",\"${k}\":\"${v}\""
    fi
  done
  obj+="}"

  mkdir -p "$BASE_DIR"
  printf '%s\n' "$obj" > "$COMMAND_PATH"
}

case "${1:-status}" in
  status|tooltip)
    active_summary
    ;;
  send)
    [[ $# -ge 2 ]] || { echo "usage: tile-hookctl send <action> [key=value ...]" >&2; exit 1; }
    send_action "${@:2}"
    ;;
  *)
    echo "usage: tile-hookctl status | send <action> [key=value ...]" >&2
    exit 1
    ;;
esac
# tile-hookctl END