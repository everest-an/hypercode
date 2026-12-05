#!/bin/sh
set -eu
if [ "${WORKER_HEADLESS:-true}" = "false" ]; then
  export DISPLAY="${DISPLAY:-:99}"
  display_socket="/tmp/.X11-unix/X${DISPLAY#:}"
  if [ ! -S "$display_socket" ]; then
    Xvfb "$DISPLAY" -screen 0 1440x900x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
      [ -S "$display_socket" ] && break
      sleep 0.2
    done
  fi
fi
exec node --experimental-strip-types src/index.ts
