#!/usr/bin/env bash
# What install.sh runs once it has fetched this repository. Each part is left alone when it is there already.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(dirname "$here")
sandbar=$HOME/sandbar
cluster=${SANDBAR_WORK:-$HOME/sandbar-cluster}
# The sandbar this was tried with
SANDBAR_COMMIT=6052a15
export USER=${USER:-$(id -un)}
say() { printf '\n== %s\n' "$*"; }

say "can this server run virtax?"
[ -f "$cluster/.done" ] || bash "$here/check-server.sh"

say "sandbar, from its source (some minutes)"
[ -d "$sandbar/.git" ] || git clone -q https://github.com/amit-ksh/sandbar "$sandbar"
git -C "$sandbar" cat-file -e "$SANDBAR_COMMIT^{commit}" 2>/dev/null || git -C "$sandbar" fetch -q origin
if [ "$(cat "$sandbar/bin/.built" 2>/dev/null)" != "$SANDBAR_COMMIT" ]; then
  git -C "$sandbar" checkout -q "$SANDBAR_COMMIT"
  mkdir -p "$sandbar/bin"
  docker run --rm -v "$sandbar:/src" -w /src golang:1.27-trixie bash ci/envd.sh bin >"$HOME/build-envd.log" 2>&1 &
  envd=$!
  docker run --rm -v "$sandbar:/src" -w /src -e CARGO_TARGET_DIR=/build rust:1.100-trixie bash -c '
    set -e
    apt-get update -q && apt-get install -qy musl-tools
    cargo build --release --locked --target x86_64-unknown-linux-musl
    cp /build/x86_64-unknown-linux-musl/release/{sandbard,sandbar-guest,sandbar-metadata} bin/' >"$HOME/build-sandbar.log" 2>&1 ||
    { tail -20 "$HOME/build-sandbar.log" >&2; exit 1; }
  wait $envd || { tail -20 "$HOME/build-envd.log" >&2; exit 1; }
  sudo chown -R "$(id -u):$(id -g)" "$sandbar"
  chmod +x "$sandbar"/bin/{envd,sandbard,sandbar-guest,sandbar-metadata}
  echo "$SANDBAR_COMMIT" >"$sandbar/bin/.built"
  # A worker of virtax wants the room.
  docker image rm golang:1.27-trixie rust:1.100-trixie >/dev/null 2>&1 || true
fi

if [ ! -f "$cluster/.done" ]; then
  say "virtax"
  if [ -z "${SANDBAR_POOL:-}" ]; then
    room=$(df --output=avail -BG / | tail -1 | tr -dc 0-9)
    # What is left after the 20 GiB that a worker keeps free, and some for the images: at most 100.
    pool=$((room - 32 > 100 ? 100 : room - 32))
    [ "$pool" -ge 16 ] || { echo "The disk is too small: $room GiB are free, and 48 are needed" >&2; exit 1; }
    SANDBAR_POOL=${pool}GiB
  fi
  docker rm -f sandbar-registry >/dev/null 2>&1 || true
  SANDBAR_POOL=$SANDBAR_POOL bash "$sandbar/ci/cluster.sh" "$sandbar/bin"
  # virtax takes ports 80 and 443 for its "hosts", which are not used here. The page wants them.
  (
    cd "$cluster"
    python3 - <<'PY'
import re
text = open("cluster.toml").read()
text, count = re.subn(r'\n\[\[cluster\.ranges\]\]\s*\nname = "hosts"\s*\nuse = "hosts"\s*\nblocks = \[[^\]]*\]\n', "\n", text)
if count:
    open("cluster.toml", "w").write(text)
PY
    ./virtax-install-linux-x86_64 up cluster.toml >up.log 2>&1 </dev/null || { tail -20 up.log >&2; exit 1; }
  )
  docker update --restart unless-stopped sandbar-registry >/dev/null

  say "sandbar's gateway"
  bash "$sandbar/ci/gateway.sh" "$sandbar/bin"
  sudo tee /etc/systemd/system/sandbar.service >/dev/null <<UNIT
[Unit]
Description=sandbar's gateway
After=network-online.target docker.service
[Service]
Type=oneshot
RemainAfterExit=yes
User=$USER
KillMode=none
ExecStart=$sandbar/ci/serve.sh
Restart=on-failure
RestartSec=10
[Install]
WantedBy=multi-user.target
UNIT
  sudo systemctl daemon-reload
  sudo systemctl enable sandbar.service 2>/dev/null
  touch "$cluster/.done"
fi

say "the template of a machine"
stamp=$(cat "$root"/machine/{*.mjs,package-lock.json,Dockerfile} "$here/template.sh" | sha256sum | cut -c1-16)
if [ "$(cat "$cluster/.template" 2>/dev/null)" != "$stamp" ]; then
  bash "$here/template.sh" "$sandbar/bin"
  echo "$stamp" >"$cluster/.template"
fi

say "the workspace"
own=$(ip -4 route get 1.1.1.1 | sed -nE 's/.* src ([^ ]+).*/\1/p')
settings=/etc/three-wishes.env
was() { sudo sed -n "s/^$1=//p" "$settings" 2>/dev/null || true; }
if [ -z "${DOMAIN:-}" ]; then
  DOMAIN=$(was PUBLIC_URL | sed 's|^https://||')
  if [ -z "$DOMAIN" ]; then
    public=$(curl -fsS -m 15 https://checkip.amazonaws.com)
    [[ $public =~ ^[0-9.]+$ ]] || { echo "The server's public address is not known. Set DOMAIN" >&2; exit 1; }
    DOMAIN=${public//./-}.sslip.io
  fi
fi
[[ $DOMAIN =~ ^[A-Za-z0-9.-]+$ ]] || { echo "DOMAIN is a name, such as work.example.com" >&2; exit 1; }
key=$(sed -n 's/^export SANDBAR_API_KEY=//p' "$cluster/gateway.env")
keep() { # NAME, or what it was, or what is given here
  local value=${!1:-}
  [ -n "$value" ] || value=$(was "$1")
  printf '%s=%s\n' "$1" "${value:-${2:-}}"
}
fresh=$(
  printf 'HOST=127.0.0.1\nPORT=8080\nPUBLIC_URL=https://%s\nSANDBAR_URL=http://127.0.0.1:3000\nSANDBAR_API_KEY=%s\n' "$DOMAIN" "$key"
  keep APP_SECRET "$(openssl rand -hex 32)"
  keep ACCESS_CODE "$(openssl rand -hex 5)"
  for name in HOST_AI_PROVIDER HOST_AI_KEY HOST_AI_URL HOST_AI_MODEL TURNS_PER_VISITOR TURNS_PER_DAY TASKS_AT_ONCE WORKOS_CLIENT_ID WORKOS_API_KEY BOX_CLIENT_ID BOX_CLIENT_SECRET DEEPGRAM_API_KEY PINECONE_API_KEY VOICE_MB_PER_DAY; do keep "$name"; done
)
sudo touch "$settings" && sudo chmod 600 "$settings"
sudo tee "$settings" >/dev/null <<<"$fresh"
docker build -q -t three-wishes "$root" >/dev/null
docker rm -f three-wishes >/dev/null 2>&1 || true
sudo docker run -d --name three-wishes --restart unless-stopped --network host --env-file "$settings" -v three-wishes-data:/data three-wishes >/dev/null

say "HTTPS"
# The visitor's address is what limits are counted by, so it is never taken from the visitor.
sudo tee /etc/caddy/Caddyfile >/dev/null <<CADDY
{
	auto_https disable_redirects
}
$DOMAIN {
	bind $own
	${CADDY_TLS:+tls $CADDY_TLS}
	reverse_proxy 127.0.0.1:8080 {
		header_up Fly-Client-Ip {remote_host}
	}
}
CADDY
sudo systemctl enable caddy 2>/dev/null
sudo systemctl restart caddy
insecure=()
[ -z "${CADDY_TLS:-}" ] || insecure=(-k)
for try in $(seq 45); do
  if curl -fsS "${insecure[@]}" -m 5 -o /dev/null --resolve "$DOMAIN:443:$own" "https://$DOMAIN/api/me" 2>/dev/null; then break; fi
  [ "$try" -lt 45 ] || {
    echo "It is installed, and https://$DOMAIN does not answer. Is port 443 open to everybody? Then: sudo journalctl -u caddy -n 30" >&2
    docker logs --tail 20 three-wishes >&2
    exit 1
  }
  sleep 2
done

printf '\nThree Wishes is ready:\n\n  Address      https://%s\n  Access code  %s\n\n' "$DOMAIN" "$(was ACCESS_CODE)"
[ -n "$(was HOST_AI_PROVIDER)" ] || echo "Everybody connects an AI of their own. To pay for one yourself, run the installer again with HOST_AI_PROVIDER and HOST_AI_KEY."
