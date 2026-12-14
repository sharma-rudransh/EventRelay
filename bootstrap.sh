#!/bin/sh
set -eu
cd "$(dirname "$0")"
command -v node >/dev/null || { echo "Install Node.js 24.20+ (24.x) first." >&2; exit 1; }
exec node scripts/bootstrap.mjs
