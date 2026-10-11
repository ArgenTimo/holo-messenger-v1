#!/usr/bin/env bash
# Fake models Python: "GPU busy" (out of memory, exit code 4), like holo_models.py on OOM.
echo "[models] GPU busy: out of memory" >&2
exit 4
