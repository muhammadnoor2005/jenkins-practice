#!/usr/bin/env bash
# Deploys one image with no downtime.
# Usage: deploy-blue-green.sh ghcr.io/<user>/bluegreen-api:<git-sha>
set -euo pipefail

IMAGE_REF="${1:-}"
ALLOWED='^ghcr\.io/muhammadnoor2005/bluegreen-api:[0-9a-f]{7,40}$'
LINK=/etc/nginx/snippets/active-upstream.conf

compose() {
  IMAGE_REF="$IMAGE_REF" docker compose -f /opt/app/compose.yml "$@"
}

switch_to() {
  sudo /usr/local/sbin/switch-upstream.sh "$1"
}

# Show why the new slot failed, then remove it.
discard_new() {
  compose logs --tail 50 "app-$NEW" || true
  compose rm -sf "app-$NEW" || true
}

# Only our own images may be deployed.
if [[ ! "$IMAGE_REF" =~ $ALLOWED ]]; then
  echo "ERROR: refusing to deploy '$IMAGE_REF'" >&2
  exit 2
fi

# ---- Step 1: which colour is live? ----
if [[ "$(readlink "$LINK" || true)" == *upstream-blue.conf ]]; then
  OLD=blue
  NEW=green
  PORT=3002
else
  OLD=green
  NEW=blue
  PORT=3001
fi
echo "Live: $OLD. Deploying $IMAGE_REF to $NEW (port $PORT)"

# ---- Step 2: start the new version in the idle slot ----
compose up -d --no-recreate --wait db
compose pull "app-$NEW"
compose up -d --no-deps --force-recreate "app-$NEW"

# ---- Step 3: wait until it is healthy (30 tries) ----
healthy=no
for attempt in $(seq 1 30); do
  if curl -fsS --max-time 3 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
    healthy=yes
    break
  fi
  sleep 2
done

if [[ "$healthy" != yes ]]; then
  echo "ERROR: $NEW never became healthy. $OLD was not touched." >&2
  discard_new
  exit 1
fi

# ---- Step 4: send users to the new slot ----
if ! switch_to "$NEW"; then
  echo "ERROR: could not switch nginx. $OLD is still live." >&2
  discard_new
  exit 1
fi

# ---- Step 5: ask nginx which slot it really serves ----
live=no
for attempt in $(seq 1 5); do
  if curl -fsS --max-time 3 http://127.0.0.1/version | grep -q "\"slot\":\"$NEW\""; then
    live=yes
    break
  fi
  sleep 1
done

if [[ "$live" != yes ]]; then
  echo "ERROR: nginx does not serve $NEW. Rolling back to $OLD." >&2
  switch_to "$OLD" || true
  discard_new
  exit 1
fi

# ---- Step 6: stop the old slot ----
# "stop" lets the app finish its requests. The container is kept for rollback.
compose stop "app-$OLD" || true
echo "Done: $NEW is live. $OLD is stopped and kept for rollback."
