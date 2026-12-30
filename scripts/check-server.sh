#!/usr/bin/env bash
# Can this server run virtax? It changes nothing.
#   bash scripts/check-server.sh
# shellcheck disable=SC2015  # look never fails, so the second one runs only when the test does
set -u
bad=0
look() { # NAME FINE TOLD
  if [ "$2" = yes ]; then echo "ok    $1: $3"; else echo "NO    $1: $3"; bad=1; fi
}
[ -c /dev/kvm ] && look "/dev/kvm" yes "there" || look "/dev/kvm" no "missing, so no virtual machine can start here (nested virtualization is off)"
kernel=$(uname -r)
IFS=.- read -r major minor _ <<<"$kernel"
if [ "$major" -gt 6 ] || { [ "$major" -eq 6 ] && [ "$minor" -ge 17 ]; }; then look kernel yes "$kernel"; else look kernel no "$kernel, and virtax needs 6.17 or later"; fi
[ "$(cat /proc/sys/kernel/modules_disabled 2>/dev/null)" = 0 ] && look "kernel modules" yes "can be loaded" || look "kernel modules" no "cannot be loaded"
[ -d "/lib/modules/$kernel/build" ] || echo "note  kernel headers for $kernel are not installed; virtax's installer may need them"
[ -d /run/systemd/system ] && look systemd yes "running" || look systemd no "not running"
sudo -n true 2>/dev/null && look sudo yes "without a password" || look sudo no "asks for a password"
memory=$(awk '/MemTotal/ {printf "%d", $2 / 1048576}' /proc/meminfo)
[ "$memory" -ge 7 ] && look memory yes "$memory GiB" || look memory no "$memory GiB; use 8 GiB or more"
disk=$(df --output=avail -BG / | tail -1 | tr -dc 0-9)
[ "$disk" -ge "${LEAST_DISK:-40}" ] && look disk yes "$disk GiB free" || look disk no "$disk GiB free; ${LEAST_DISK:-40} or more is needed"
exit $bad
