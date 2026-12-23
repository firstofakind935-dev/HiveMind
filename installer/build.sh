#!/usr/bin/env bash
# Makes installer/out/HiveMind-Setup.exe. Runs on Linux and needs: node, curl, unzip, makensis (apt install nsis).
# Run "npm ci" first.
set -euo pipefail
cd "$(dirname "$0")/.."
NODE=22.24.0
NODE_SHA=4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366   # from nodejs.org SHASUMS256.txt
out=installer/out; stage="$PWD/$out/stage"; zip="${NODE_ZIP:-$out/node-v$NODE-win-x64.zip}"
version=$(node -p 'require("./package.json").version')

rm -rf "$stage" dist; mkdir -p "$stage/app"
npm run build
cp -r dist package.json "$stage/app/"
# The page is already built, so "ws" is the only package the app needs.
mkdir -p "$stage/app/node_modules"
cp -r node_modules/ws "$stage/app/node_modules/"

[ -f "$zip" ] || curl -fsSL -o "$zip" "https://nodejs.org/dist/v$NODE/node-v$NODE-win-x64.zip"
echo "$NODE_SHA  $zip" | sha256sum -c -
unzip -qjo "$zip" "node-v$NODE-win-x64/node.exe" "node-v$NODE-win-x64/LICENSE" -d "$stage"
mv "$stage/LICENSE" "$stage/NODE-LICENSE.txt"

makensis -V2 -WX "-DVERSION=$version" "-DSTAGE=$stage" "-DOUT=$PWD/$out/HiveMind-Setup.exe" installer/setup.nsi
ls -lh "$out/HiveMind-Setup.exe"
