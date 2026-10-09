#!/usr/bin/env bash
# Синтетические исходные ролики для воркера и тестов. Ничего не скачивает — только ffmpeg lavfi.
#   short.webm   6 с, как отдаёт браузер (VP8 + Opus, 720×1280)
#   long.webm   15 с — для замеров из раздела E docs/11-acceptance.md
#   motion.webm  8 с, резкое движение
#   geotag.mp4   6 с, H.264 + AAC, с геометкой и прочими метаданными (B6)
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../fixtures"
FF="ffmpeg -hide_banner -loglevel error -y"
# «лицо»: светлый круг на фоне сетки, движется по синусу
face() { # $1 — длительность, $2 — скорость движения
  echo "testsrc2=s=720x1280:r=30:d=$1,format=yuv420p,geq=lum='if(lte(pow(X-360-120*sin(T*$2),2)+pow(Y-560,2),200*200),235,lum(X,Y)*0.5)':cb='cb(X,Y)':cr='cr(X,Y)'"
}
voice() { echo "sine=f=220:d=$1,volume=0.4,aformat=channel_layouts=mono"; }

$FF -f lavfi -i "$(face 6 1.5)" -f lavfi -i "$(voice 6)" -c:v libvpx -b:v 1.5M -c:a libopus -shortest short.webm
$FF -f lavfi -i "$(face 15 1.5)" -f lavfi -i "$(voice 15)" -c:v libvpx -b:v 1.5M -c:a libopus -shortest long.webm
$FF -f lavfi -i "$(face 8 9)" -f lavfi -i "$(voice 8)" -c:v libvpx -b:v 2M -c:a libopus -shortest motion.webm
$FF -f lavfi -i "$(face 6 1.5)" -f lavfi -i "$(voice 6)" -c:v libx264 -pix_fmt yuv420p -c:a aac -shortest \
  -metadata location="+55.7558+037.6173/" -metadata location-eng="+55.7558+037.6173/" \
  -metadata make="TestPhone" -metadata model="Model X" -metadata creation_time="2026-10-08T12:00:00Z" \
  -movflags +use_metadata_tags geotag.mp4
ls -l short.webm long.webm motion.webm geotag.mp4
