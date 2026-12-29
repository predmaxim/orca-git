#!/bin/bash
# Takes the pictures of the README and the plugin page anew: the real worker, panel and Diff tab on a demo repository with
# made-up people, in headless Chromium at 16/9 scale. Needs `orca`, `chromium`, Node, and the Geist font of Orca's sources
# (GEIST: its woff2; without it the text falls back to another font). Look at the pictures before committing them.
set -e
src=$(cd "$(dirname "$0")/../.." && pwd)
export PICTURES=$(mktemp -d /tmp/orca-git-pictures-XXXX)
export GEIST=${GEIST:-$HOME/Projects/orca/src/renderer/src/assets/fonts/Geist-Variable.woff2}
trap 'curl -s localhost:8931/quit > /dev/null || true; sleep 0.5; rm -rf "$PICTURES"' EXIT
mkdir "$PICTURES/tree"
cd "$src" && git ls-files -co --exclude-standard | grep -vE '\.test\.|^docs/' | tar cf - -T - | tar xf - -C "$PICTURES/tree"
cp -r .orca "$PICTURES/tree/"
cp scripts/pictures/serve.ts "$PICTURES/tree/src/worker/serve.test.ts"
bash scripts/pictures/repo.sh "$PICTURES/uploads"
orca plugin test "$PICTURES/tree" > "$PICTURES/serve.log" 2>&1 &
for _ in $(seq 60); do curl -s -o /dev/null localhost:8931/ && break; sleep 0.25; done
node scripts/pictures/shoot.mjs "$src/images"
