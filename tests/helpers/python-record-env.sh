#!/usr/bin/env bash
# Fake models Python: records which weights and budget depth was called with, then refuses with "no GPU"
# so the pipeline finishes on the fallback path. Output goes to $RECORD_ENV_TO.
echo "$2 HOLO_DEPTH_WEIGHTS=${HOLO_DEPTH_WEIGHTS:-} HOLO_DEPTH_BUDGET_PER_S=${HOLO_DEPTH_BUDGET_PER_S:-} HOLO_DEPTH_FRAME_S=${HOLO_DEPTH_FRAME_S:-} HOLO_DEPTH_ULTRA=${HOLO_DEPTH_ULTRA:-} HOLO_ALLOW_CPU=${HOLO_ALLOW_CPU:-}" >> "$RECORD_ENV_TO"
if [ -n "$HOLO_ALLOW_CPU" ]; then exec "$(dirname "$0")/../../models/.venv/bin/python" "$@"; fi
echo "[models] no GPU: CUDA unavailable" >&2
exit 3
