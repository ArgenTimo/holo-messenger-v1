#!/usr/bin/env bash
# Fake models Python for tests: behaves like holo_models.py on a machine where CUDA disappeared
# (e.g. after an NVIDIA driver auto-update without a reboot).
# With HOLO_ALLOW_CPU=1 it runs the real script (on the CPU) unless NO_GPU_HARD is set.
# Server GPU check: with FAKE_GPU=yes pretend a GPU exists (for UI tests)
if [ "$2" = "gpu" ]; then echo "${FAKE_GPU:-no}"; exit 0; fi
if [ -n "$HOLO_ALLOW_CPU" ] && [ -z "$NO_GPU_HARD" ]; then
  exec "$(dirname "$0")/../../models/.venv/bin/python" "$@"
fi
echo "[models] no GPU: CUDA unavailable" >&2
exit 3
