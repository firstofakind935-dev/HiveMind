#!/usr/bin/env bash
# Makes installer/out/HiveMind-Setup.exe. Runs on Linux and needs: node, curl, unzip, makensis (apt install nsis).
# Run "npm ci" and "npm ci --prefix installer --ignore-scripts" first.
set -euo pipefail
cd "$(dirname "$0")/.."
NODE=22.24.0
NODE_SHA=4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366   # from nodejs.org SHASUMS256.txt
out=installer/out; stage="$PWD/$out/stage"; zip="${NODE_ZIP:-$out/node-v$NODE-win-x64.zip}"
version=$(node -p 'require("./package.json").version')

rm -rf "$stage" dist; mkdir -p "$stage/server"
npm run build
cp -r dist package.json "$stage/server/"
# The page is already built, so "ws" is the only package the app needs.
mkdir -p "$stage/server/node_modules"
cp -r node_modules/ws "$stage/server/node_modules/"

[ -f "$zip" ] || curl -fsSL -o "$zip" "https://nodejs.org/dist/v$NODE/node-v$NODE-win-x64.zip"
echo "$NODE_SHA  $zip" | sha256sum -c -
unzip -qjo "$zip" "node-v$NODE-win-x64/node.exe" "node-v$NODE-win-x64/LICENSE" -d "$stage"
mv "$stage/LICENSE" "$stage/NODE-LICENSE.txt"

# The window: Electron with our icon and name. It carries the server and its Node.js.
installer/node_modules/.bin/electron-packager installer/shell HiveMind --platform=win32 --arch=x64 --electron-version=45.8.2 \
  --app-version="$version" --icon=installer/hivemind.ico --asar --overwrite --out="$stage" \
  --win32metadata.CompanyName=HiveMind --win32metadata.FileDescription=HiveMind --win32metadata.ProductName=HiveMind \
  --extra-resource="$stage/server" --extra-resource="$stage/node.exe" --extra-resource="$stage/NODE-LICENSE.txt"
# The page is in English; the other languages only cover built-in browser texts.
find "$stage/HiveMind-win32-x64/locales" -name '*.pak' ! -name en-US.pak -delete

makensis -V2 -WX "-DVERSION=$version" "-DSTAGE=$stage/HiveMind-win32-x64" "-DOUT=$PWD/$out/HiveMind-Setup.exe" installer/setup.nsi
ls -lh "$out/HiveMind-Setup.exe"
