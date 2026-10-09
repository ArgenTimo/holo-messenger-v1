#!/usr/bin/env bash
# Самоподписанный сертификат для HTTPS в локальной сети.
# Не перезаписывает существующий: если certs/cert.pem есть — ничего не делает.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
DIR=certs
mkdir -p "$DIR"
if [[ -f "$DIR/cert.pem" && -f "$DIR/key.pem" ]]; then
  echo "certs/cert.pem уже есть — не трогаю"
  exit 0
fi
SAN="DNS:localhost,IP:127.0.0.1"
for ip in $(hostname -I); do
  case "$ip" in
    192.168.*|10.*) SAN="$SAN,IP:$ip" ;;
  esac
done
openssl req -x509 -newkey rsa:2048 -nodes -days 825 \
  -keyout "$DIR/key.pem" -out "$DIR/cert.pem" \
  -subj "/CN=holo-messenger dev" -addext "subjectAltName=$SAN" 2>/dev/null
echo "сертификат создан: $DIR/cert.pem  ($SAN)"
