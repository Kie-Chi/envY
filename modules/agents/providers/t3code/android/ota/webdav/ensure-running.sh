#!/bin/sh
set -eu
umask 077

cd /vol1/1000/t3code-webdav
exec 9>start.lock
flock -n 9 || exit 0

if [ -r nginx.pid ]; then
  pid=$(head -n 1 nginx.pid)
  case "$pid" in
    ''|*[!0-9]*) exit 1 ;;
  esac
  if [ "$(readlink "/proc/$pid/exe" || true)" = "$PWD/bin/nginx" ]; then
    exit 0
  fi
fi

./bin/nginx -t -p "$PWD/" -c nginx.conf
# Keep the lock in the launcher only. The daemon inherits the other descriptors.
./bin/nginx -p "$PWD/" -c nginx.conf 9>&-
