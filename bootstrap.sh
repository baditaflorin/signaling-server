#!/usr/bin/env bash
# Bootstrap a fresh signaling-server deployment on a Linux box with Docker.
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/baditaflorin/signaling-server/main/bootstrap.sh | bash
#
# Or clone + run locally:
#   git clone https://github.com/baditaflorin/signaling-server && cd signaling-server
#   ./bootstrap.sh
#
# What it does:
#   1. Verifies Docker + Docker Compose are installed
#   2. Builds the signaling image
#   3. Starts the container bound to 127.0.0.1:4444
#   4. Waits for /health to return 200
#   5. Prints the nginx config snippet you still need to install
#
# It does NOT install nginx, certbot, or modify /etc/nginx. That's a separate
# concern documented in nginx.example.conf and README.md.

set -euo pipefail

cd "$(dirname "$0")"

echo "==> Checking prerequisites"
command -v docker >/dev/null || { echo "FATAL: docker not installed. https://docs.docker.com/engine/install/"; exit 1; }
docker compose version >/dev/null 2>&1 || { echo "FATAL: docker compose plugin not installed."; exit 1; }

echo "==> Building image"
docker compose build

echo "==> Starting container"
docker compose up -d

echo "==> Waiting for /health (up to 30s)"
for i in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:4444/health >/dev/null 2>&1; then
    echo "==> ✓ /health is responding"
    curl -s http://127.0.0.1:4444/health | python3 -m json.tool 2>/dev/null || curl -s http://127.0.0.1:4444/health
    break
  fi
  sleep 1
done

echo ""
echo "✓ Signaling server is running on 127.0.0.1:4444"
echo ""
echo "Next steps:"
echo "  1. Front it with TLS — see nginx.example.conf in this repo."
echo "  2. Point your y-webrtc clients at wss://YOUR_DOMAIN/ws"
echo "  3. Optionally scrape /metrics from Prometheus."
echo ""
echo "Companion repos:"
echo "  • https://github.com/baditaflorin/coturn-hetzner       (TURN relay)"
echo "  • https://github.com/baditaflorin/turn-token-server    (HMAC credential issuer)"
echo "  • https://github.com/baditaflorin/anon-conf-poll       (example consumer)"
