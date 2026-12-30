#!/usr/bin/env bash
# Sets up a server for the small apps: virtax, sandbar and the template. IT TAKES THE SERVER OVER: its virtualization,
# network rules and an ssh key. Use one that can be thrown away.
#   bash scripts/server.sh SANDBAR
# SANDBAR is a checkout of sandbar whose bin/ has sandbard, sandbar-guest, sandbar-metadata and envd (its README says how).
#
# Let nothing in from outside but ssh and HTTPS: the registry (5000) and virtax's API (7400) have no TLS here.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
sandbar=$(cd "$1" && pwd)
bash "$here/check-server.sh"
bash "$sandbar/ci/cluster.sh" "$sandbar/bin"
bash "$sandbar/ci/gateway.sh" "$sandbar/bin"
bash "$here/template.sh" "$sandbar/bin"
cat <<'TEXT'

sandbar answers on 127.0.0.1:3000 of this server, over plain HTTP. Give it an HTTPS address:

  bash scripts/front.sh PUBLIC_ADDRESS     no domain is needed: sslip.io answers with an address made of it

virtax takes ports 80 and 443 for its "hosts". They are not used here: take the range named "hosts" out of
~/sandbar-cluster/cluster.toml and run `./virtax-install-linux-x86_64 up cluster.toml` there once more, before that.

The API key is SANDBAR_API_KEY in ~/sandbar-cluster/gateway.env. Put both into a Custom API connector on Fly.
TEXT
