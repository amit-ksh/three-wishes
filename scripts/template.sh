#!/usr/bin/env bash
# Makes the template `three-wishes` on a sandbar cluster that ci/cluster.sh and ci/gateway.sh of sandbar set up.
# Run it on that server:
#   bash scripts/template.sh SANDBAR/bin
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
bin=$(cd "$1" && pwd)
# shellcheck disable=SC1091
. "${SANDBAR_WORK:-$HOME/sandbar-cluster}/cluster.env"
image=templates/three-wishes:$(cat "$here"/machine/{*.mjs,package-lock.json,Dockerfile} | sha256sum | cut -c1-12)
docker build -q -t "localhost:5000/$image" "$here/machine"
docker push -q "localhost:5000/$image"
"$bin/sandbard" template three-wishes "$SANDBAR_REGISTRY/$image" --cpus 2 --memory-mb 1536 --ready-port 8000 -- node /app/server.mjs
