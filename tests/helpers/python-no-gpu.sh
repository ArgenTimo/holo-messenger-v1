#!/usr/bin/env bash
# Подмена Python моделей для тестов: ведёт себя как holo_models.py на машине, где CUDA пропала
# (например, после автообновления драйвера NVIDIA без перезагрузки).
# С HOLO_ALLOW_CPU=1 — запускает настоящий скрипт (на процессоре), если NO_GPU_HARD не задан.
# проверка GPU сервером: с FAKE_GPU=yes притворяемся, что видеокарта есть (для тестов интерфейса)
if [ "$2" = "gpu" ]; then echo "${FAKE_GPU:-no}"; exit 0; fi
if [ -n "$HOLO_ALLOW_CPU" ] && [ -z "$NO_GPU_HARD" ]; then
  exec "$(dirname "$0")/../../models/.venv/bin/python" "$@"
fi
echo "[models] нет GPU: CUDA недоступна" >&2
exit 3
