#!/usr/bin/env bash
# Points Nginx at one slot.
# Usage: switch-upstream.sh blue|green   (runs as root, through sudo)
set -euo pipefail

COLOR="${1:-}"
DIR=/etc/nginx/snippets
LINK="$DIR/active-upstream.conf"

# Accept only the two colours.
if [[ "$COLOR" != "blue" && "$COLOR" != "green" ]]; then
  echo "Usage: $0 blue|green" >&2
  exit 2
fi

# Replace the link in one step, so it never points to nothing.
point_link_to() {
  ln -sfn "$1" "$LINK.tmp"
  mv -Tf "$LINK.tmp" "$LINK"
}

# Remember where the link points now, in case we have to go back.
PREVIOUS="$(readlink "$LINK" || true)"

point_link_to "$DIR/upstream-$COLOR.conf"

# Test the config, then reload. If either fails, undo the change.
if ! nginx -t || ! nginx -s reload; then
  echo "ERROR: nginx rejected the change, restoring the previous link" >&2
  if [[ -n "$PREVIOUS" ]]; then
    point_link_to "$PREVIOUS"
  fi
  exit 1
fi

echo "nginx now routes to $COLOR"
