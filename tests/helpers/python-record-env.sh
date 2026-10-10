#!/usr/bin/env bash
# Подмена Python моделей: записывает, с какими весами и бюджетом вызвали глубину, и отказывается «нет GPU»,
# чтобы конвейер дошёл до конца на запасном пути. Куда писать — $RECORD_ENV_TO.
echo "$2 HOLO_DEPTH_WEIGHTS=${HOLO_DEPTH_WEIGHTS:-} HOLO_DEPTH_BUDGET_PER_S=${HOLO_DEPTH_BUDGET_PER_S:-} HOLO_DEPTH_FRAME_S=${HOLO_DEPTH_FRAME_S:-} HOLO_DEPTH_ULTRA=${HOLO_DEPTH_ULTRA:-} HOLO_ALLOW_CPU=${HOLO_ALLOW_CPU:-}" >> "$RECORD_ENV_TO"
if [ -n "$HOLO_ALLOW_CPU" ]; then exec "$(dirname "$0")/../../models/.venv/bin/python" "$@"; fi
echo "[models] нет GPU: CUDA недоступна" >&2
exit 3
