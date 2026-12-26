#!/bin/bash
# Renders every missing shot, then every HUD overlay, one browser at a time. Safe to rerun after a kill.
cd "$(dirname "$0")" && mkdir -p dist || exit 1
# One queue at a time: two would write the same files and exhaust the memory.
exec 9>dist/queue.lock; flock -n 9 || { echo "a render queue is already running"; exit 1; }
for attempt in 1 2 3 4 5 6; do
  nice -n 5 node --expose-gc render.mjs video --quality "${QUALITY:-1}" && break
  if [[ $attempt == 6 ]]; then echo "video failed after six attempts" >&2; exit 1; fi
  echo "render stopped (attempt $attempt); resuming"; sleep 5
done
nice -n 5 node --expose-gc render.mjs hud
