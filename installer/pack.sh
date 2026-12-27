#!/usr/bin/env bash
# Puts everything that changes with a version into one folder: the engine, the page and the window.
# installer/pack.sh update   makes a release: commit the "update" folder to main and every HiveMind offers it.
set -euo pipefail
cd "$(dirname "$0")/.."
to="${1:?Where to?}"
rm -rf dist; npm run build
rm -rf "$to"; mkdir -p "$to/node_modules"
cp -r dist "$to/"
cp installer/window.cjs installer/queen.cjs "$to/"
# The page is already built, so the app needs only two packages.
cp -r node_modules/ws "$to/node_modules/"
# Without its sources, its tests and what only Windows versions from before 2018 need.
pty="$to/node_modules/node-pty"; mkdir "$pty" "$pty/prebuilds"
cp -r node_modules/node-pty/{package.json,LICENSE,lib} "$pty/"
cp -r node_modules/node-pty/prebuilds/{win32-x64,darwin-arm64,darwin-x64} "$pty/prebuilds/"
rm -rf "$pty"/prebuilds/win32-x64/{conpty,pty.node,winpty*,*.pdb}
find "$pty/lib" \( -name '*.map' -o -name '*.test.js' \) -delete
chmod +x "$pty"/prebuilds/darwin-*/spawn-helper
node -e '
  const { version } = require("./package.json"), { base } = require("./installer/shell/package.json");
  require("fs").writeFileSync(process.argv[1] + "/package.json", JSON.stringify({ name: "hivemind", private: true, type: "module", version, base }, null, 2) + "\n");' "$to"
