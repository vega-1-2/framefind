#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

echo ""
echo "  FrameFind — Termux / Local Launcher"
echo "  -----------------------------------"

# Install Node.js automatically on Termux if missing
if ! command -v node >/dev/null 2>&1; then
  if command -v pkg >/dev/null 2>&1; then
    echo "  Installing Node.js in Termux..."
    pkg update -y && pkg install -y nodejs
  else
    echo "  Error: Node.js 18+ is required. Please install Node.js and re-run."
    exit 1
  fi
fi

# Create local .env from template on first run
if [ ! -f .env ] && [ -f .env.example ]; then
  cp .env.example .env
  echo "  Created .env (edit anytime or paste your free Gemini key in the website Settings)."
fi

PORT_VAL="${PORT:-3000}"
if [ -f .env ]; then
  ENV_PORT="$(grep -E '^PORT=' .env | tail -n1 | cut -d'=' -f2- | tr -d '[:space:]')"
  if [ -n "$ENV_PORT" ]; then
    PORT_VAL="$ENV_PORT"
  fi
fi

URL="http://127.0.0.1:${PORT_VAL}"
echo "  Starting server at ${URL}"
echo "  Open that link in Chrome on your phone (press Ctrl+C to stop)."
echo ""

# Optional: auto-open browser in Termux if Termux:API is installed
if command -v termux-open-url >/dev/null 2>&1; then
  (sleep 1.2 && termux-open-url "$URL" >/dev/null 2>&1 || true) &
fi

exec node server.mjs
