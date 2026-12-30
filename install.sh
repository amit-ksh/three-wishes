#!/usr/bin/env bash
# Three Wishes on a server of your own, all of it: virtax, sandbar, the workspace, and HTTPS.
#
#   curl -fsSL https://raw.githubusercontent.com/amit-ksh/three-wishes/main/install.sh | bash
#
# IT TAKES THE SERVER OVER. Use a fresh one that you can throw away. What it needs, and how to get it on AWS and Azure,
# is in SELF-HOSTING.md. Running it again updates what is there and keeps the tasks.
#
# Settings, before `bash`:
#   DOMAIN=work.example.com      a name that leads to this server. Left out: a free one made of its address (sslip.io)
#   ACCESS_CODE=...              what people type to get in. Left out: one is made
#   HOST_AI_PROVIDER, HOST_AI_KEY, HOST_AI_MODEL
#                                an AI that you pay for, for everybody with the code. Left out: people bring their own
set -euo pipefail

# All of it is read before any of it runs: what comes later must not be eaten by a program that reads its input.
main() {
  local source=${SOURCE:-https://github.com/amit-ksh/three-wishes} ref=${REF:-main} home=$HOME/three-wishes
  [ "$(id -u)" != 0 ] || { echo "Run this as a user who may use sudo, and not as root" >&2; exit 1; }
  sudo -n true 2>/dev/null || { echo "This user needs sudo without a password" >&2; exit 1; }
  command -v apt-get >/dev/null || { echo "This works on Ubuntu 26.04 and others of Debian's family" >&2; exit 1; }
  [ "$(uname -m)" = x86_64 ] || { echo "This works on x86-64 servers only" >&2; exit 1; }

  echo "== programs this needs"
  sudo NEEDRESTART_SUSPEND=1 DEBIAN_FRONTEND=noninteractive apt-get update -q >/dev/null
  local caddy=; command -v caddy >/dev/null || caddy=new
  sudo NEEDRESTART_SUSPEND=1 DEBIAN_FRONTEND=noninteractive apt-get install -qy caddy curl git jq openssl python3 >/dev/null
  command -v docker >/dev/null || sudo NEEDRESTART_SUSPEND=1 DEBIAN_FRONTEND=noninteractive apt-get install -qy docker.io >/dev/null
  # It starts by itself with a page of its own, on ports that are wanted later.
  [ -z "$caddy" ] || sudo systemctl disable --now caddy 2>/dev/null || true
  sudo usermod -aG docker "$(id -un)"

  if [ -d "$home/.git" ]; then git -C "$home" fetch -q "$source" "$ref" && git -C "$home" checkout -q --detach FETCH_HEAD
  else git clone -q "$source" "$home" && git -C "$home" checkout -q "$ref"; fi
  # This shell is not in the group yet.
  exec sg docker -c "bash $(printf %q "$home/scripts/all-in-one.sh")"
}
main "$@" </dev/null
