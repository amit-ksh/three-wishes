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

  a host that publishes ports   publish port 3000
  a server with its own address caddy reverse-proxy --from 203-0-113-10.sslip.io --to 127.0.0.1:3000
                                (its address with hyphens: sslip.io answers with it, so no domain is needed)

The API key is SANDBAR_API_KEY in ~/sandbar-cluster/gateway.env. Put both into a Custom API connector on Fly.
TEXT
