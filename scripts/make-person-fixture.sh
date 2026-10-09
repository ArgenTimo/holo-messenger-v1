#!/usr/bin/env bash
# Живой человек для проверки моделей: fixtures/person.mp4 (6 с, со звуком). В git не идёт — права на ролик не наши.
#   bash scripts/make-person-fixture.sh <видео с человеком> [начало, с]
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
SRC="${1:?путь к видео с человеком}"
SS="${2:-0}"
ffmpeg -hide_banner -loglevel error -y -ss "$SS" -t 6 -i "$SRC" -f lavfi -t 6 -i "sine=f=220,volume=0.4,aformat=channel_layouts=mono" \
  -map 0:v -map 1:a -c:v libx264 -pix_fmt yuv420p -c:a aac -shortest fixtures/person.mp4
ls -l fixtures/person.mp4
