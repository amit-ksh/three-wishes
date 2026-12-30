#!/usr/bin/env bash
# The way in to a server that scripts/server.sh set up: HTTPS under a name made of its address, for those with the key.
#   bash scripts/front.sh 203.0.113.10
#
# Every request has to show sandbar's API key, also one that is for a machine. A connector sends it as X-Api-Key, or as
# Authorization with a word of its own before it. And there the key ends: what runs in a
# machine could read it off a request, and with it have all the others.
set -euo pipefail
public=$1
name=${public//./-}.sslip.io
own=$(ip -4 route get 1.1.1.1 | sed -nE 's/.* src ([^ ]+).*/\1/p')
command -v caddy >/dev/null || { sudo apt-get update -q && sudo apt-get install -qy caddy; }
# shellcheck disable=SC1091
. "${SANDBAR_WORK:-$HOME/sandbar-cluster}/gateway.env"
sudo touch /etc/caddy/env && sudo chmod 600 /etc/caddy/env
printf 'SANDBAR_API_KEY=%s\n' "$SANDBAR_API_KEY" | sudo tee /etc/caddy/env >/dev/null
sudo mkdir -p /etc/systemd/system/caddy.service.d
printf '[Service]\nEnvironmentFile=/etc/caddy/env\n' | sudo tee /etc/systemd/system/caddy.service.d/env.conf >/dev/null
sudo tee /etc/caddy/Caddyfile >/dev/null <<CADDY
{
	auto_https disable_redirects
}
$name {
	bind $own
	@stranger {
		not header X-Api-Key {\$SANDBAR_API_KEY}
		not header Authorization "Bearer {\$SANDBAR_API_KEY}"
		not header Authorization "X-Api-Key {\$SANDBAR_API_KEY}"
	}
	# The first "handle" that fits is the only one. A "respond" by itself would come after them all.
	handle @stranger {
		respond "the key is missing or wrong" 401
	}
	@machine header E2b-Sandbox-Id *
	handle @machine {
		reverse_proxy 127.0.0.1:3000 {
			header_up -X-Api-Key
			header_up -Authorization
		}
	}
	handle {
		reverse_proxy 127.0.0.1:3000 {
			header_up X-Api-Key {\$SANDBAR_API_KEY}
			header_up -Authorization
		}
	}
}
CADDY
sudo systemctl daemon-reload
sudo systemctl enable caddy 2>/dev/null
sudo systemctl restart caddy
sleep 2
for machine in "" "E2b-Sandbox-Id: x"; do
  told=$(curl -s -o /dev/null -w '%{http_code}' -H "$machine" -H 'Authorization: Bearer wrong' "https://$name/health" --resolve "$name:443:$own")
  [ "$told" = 401 ] || { sudo systemctl stop caddy; echo "a stranger was let in ($told), so it is shut again" >&2; exit 1; }
done
echo "https://$name"
