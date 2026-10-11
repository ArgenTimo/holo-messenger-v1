#!/usr/bin/env bash
# A real person for model checks: fixtures/person.mp4 (6 s, with audio). Not committed — we don't own the clip's rights.
#   bash scripts/make-person-fixture.sh <video with a person> [start, s]
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
SRC="${1:?path to a video with a person}"
SS="${2:-0}"
ffmpeg -hide_banner -loglevel error -y -ss "$SS" -t 6 -i "$SRC" -f lavfi -t 6 -i "sine=f=220,volume=0.4,aformat=channel_layouts=mono" \
  -map 0:v -map 1:a -c:v libx264 -pix_fmt yuv420p -c:a aac -shortest fixtures/person.mp4
ls -l fixtures/person.mp4
