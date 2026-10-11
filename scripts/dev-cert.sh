#!/usr/bin/env bash
# Self-signed certificate for HTTPS on the local network.
# Does not overwrite an existing one: if certs/cert.pem exists, it does nothing.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
DIR=certs
mkdir -p "$DIR"
if [[ -f "$DIR/cert.pem" && -f "$DIR/key.pem" ]]; then
  echo "certs/cert.pem already exists — leaving it alone"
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
echo "certificate created: $DIR/cert.pem  ($SAN)"
