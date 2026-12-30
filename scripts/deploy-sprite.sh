#!/usr/bin/env bash
# Puts the app on a Fly Sprite. From Git Bash, macOS or Linux, signed in with `fly auth login`:
#   SANDBAR_URL=http://sprite.internal/v1/gateway/custom_api/ID bash scripts/deploy-sprite.sh
# Its address stays private until you make it public (told at the end).
# An AI that you pay for is optional: HOST_AI_PROVIDER=anthropic HOST_AI_URL=http://sprite.internal/v1/gateway/anthropic/ID
set -euo pipefail
cd "$(dirname "$0")/.."
SPRITE=${SPRITE:-three-wishes}
ORG=${ORG:-personal}
FLY=$(command -v fly || echo "$HOME/.fly/bin/fly")
APP=/home/sprite/three-wishes
# Going over Fly's free usage bills the whole month, so the Sprite stops before that.
SPEND_LIMIT=${SPEND_LIMIT:-2}
on_sprite() { "$FLY" sprites exec -o "$ORG" -s "$SPRITE" -- bash -lc "$1"; }

there=$("$FLY" sprites list -o "$ORG")
if ! grep -qxE "\s*$SPRITE(\s.*)?" <<<"$there"; then
  "$FLY" sprites create -o "$ORG" --skip-console --max-cpus 2 --max-ram-gb 2 --idle-timeout 2m "$SPRITE"
fi
"$FLY" sprites spend-limit set -o "$ORG" "$SPRITE" "$SPEND_LIMIT"
url=$("$FLY" sprites info -o "$ORG" -s "$SPRITE" | grep -oE 'https://[A-Za-z0-9.-]+\.sprites\.app' | head -1)
[ -n "$url" ] || { echo "The Sprite's address could not be read" >&2; exit 1; }

tar czf - package.json pnpm-lock.yaml src public |
  "$FLY" sprites exec -o "$ORG" -s "$SPRITE" --stdin -- bash -c "mkdir -p $APP && tar xzf - -C $APP"
on_sprite "cd $APP && (command -v pnpm >/dev/null || npm install -g pnpm) && pnpm install --prod --frozen-lockfile"

# The secret and the access code are made there once, and kept.
on_sprite "cd $APP && [ -f .env ] || (umask 077 && printf 'HOST=0.0.0.0\nPORT=8080\nPUBLIC_URL=%s\nDATA_DIR=$APP/data\nKEEP_AWAKE=yes\nAPP_SECRET=%s\nACCESS_CODE=%s\n' '$url' \$(openssl rand -hex 32) \$(openssl rand -hex 5) > .env)"
for name in SANDBAR_URL HOST_AI_PROVIDER HOST_AI_URL HOST_AI_MODEL TURNS_PER_DAY TURNS_PER_VISITOR DEEPGRAM_URL VOICE_MB_PER_DAY PINECONE_URL PINECONE_INDEX WORKOS_CLIENT_ID WORKOS_URL; do
  value=${!name:-}
  [ -n "$value" ] || continue
  [[ $value =~ ^[A-Za-z0-9_.:/-]+$ ]] || { echo "$name has letters it should not have" >&2; exit 1; }
  on_sprite "cd $APP && sed -i '/^$name=/d' .env && echo '$name=$value' >> .env"
done
# Visitors connect a Box of their own, which no connector does, so the app's own id and secret go along: from the .env
# here, on stdin, so that no value stands in a command line.
if box=$(tr -d '\r' 2>/dev/null <.env | grep -E '^BOX_CLIENT_(ID|SECRET)=.'); then
  "$FLY" sprites exec -o "$ORG" -s "$SPRITE" --stdin -- bash -c "cd $APP && sed -i '/^BOX_CLIENT_/d' .env && cat >> .env" <<<"$box"
fi
on_sprite "grep -q '^SANDBAR_URL=.' $APP/.env" || { echo "Set SANDBAR_URL to the connector's gateway address (fly sprites connectors list -s $SPRITE)" >&2; exit 1; }

on_sprite "(sprite-env services list | grep -qw web && sprite-env services restart web) || sprite-env services create web --cmd node --args --env-file=$APP/.env,--experimental-strip-types,$APP/src/server.ts --http-port 8080"
echo
echo "At $url, for you alone. To let everybody in:"
echo "  $FLY sprites config update -o $ORG -s $SPRITE --url-auth public"
on_sprite "grep '^ACCESS_CODE=' $APP/.env"
