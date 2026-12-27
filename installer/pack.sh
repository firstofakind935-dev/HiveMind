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
# The page is already built, so "ws" is the only package the app needs.
cp -r node_modules/ws "$to/node_modules/"
node -e '
  const { version } = require("./package.json"), { base } = require("./installer/shell/package.json");
  require("fs").writeFileSync(process.argv[1] + "/package.json", JSON.stringify({ name: "hivemind", private: true, type: "module", version, base }, null, 2) + "\n");' "$to"
