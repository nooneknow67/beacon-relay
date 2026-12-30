#!/bin/sh
set -eu

rm -rf dist
mkdir -p dist

cp server.mjs run.sh package.json package-lock.json dist/
cp -R src public dist/

for f in dist/server.mjs dist/src/protocol.mjs dist/src/crypto.mjs dist/public/index.html; do
  if [ ! -f "$f" ]; then
    echo "build failed: missing $f" >&2
    exit 1
  fi
done

echo "build ok"
