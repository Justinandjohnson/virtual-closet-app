#!/usr/bin/env bash
# Virtual Closet - run locally (macOS / Linux)
# Binds to 127.0.0.1 only. Set VC_ACCESS_CODE in .env.local before exposing it.
set -e
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 22+ is required. Install from https://nodejs.org then retry." >&2
  exit 1
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
case "$NODE_MAJOR" in ''|*[!0-9]*) NODE_MAJOR=0 ;; esac
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "Node.js 22+ is required; found $NODE_MAJOR. Install from https://nodejs.org then retry." >&2
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "Installing dependencies..."
  npm install --no-audit --no-fund
fi

node scripts/setup.mjs

HAVE_KEY=0
if [ -f .env.local ] && grep -Eq '^[[:space:]]*OPENROUTER_API_KEY[[:space:]]*=[[:space:]]*[^[:space:]]' .env.local; then
  HAVE_KEY=1
fi
if [ "$HAVE_KEY" -eq 0 ]; then
  echo ""
  echo "---------------------------------------------------------------"
  echo " OPENROUTER_API_KEY is not set in .env.local."
  echo " The app will start, but every AI action will fail."
  echo " Add your key from https://openrouter.ai/keys to .env.local,"
  echo " then restart this script."
  echo "---------------------------------------------------------------"
  echo ""
fi

if [ ! -f .next/BUILD_ID ]; then
  echo "Building production bundle..."
  npm run build
fi

echo ""
echo "Starting Virtual Closet at http://127.0.0.1:3000"
echo "Bound to localhost only. For another device, set VC_ACCESS_CODE and see README."
npm start -- -H 127.0.0.1 -p 3000
