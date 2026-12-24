// Starts the newest HiveMind on this PC: the one from the setup file, or a newer one that src/update.ts fetched.
// This file and Electron only change with a new setup file. Raise "base" in package.json when an update needs that.
const { app } = require('electron');
const { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { homedir } = require('node:os');
const { join, resolve } = require('node:path');

const { base } = require('./package.json');
const dev = !app.isPackaged && process.env.HIVEMIND_DEV_APP;
const node = dev ? process.env.HIVEMIND_DEV_NODE : join(process.resourcesPath, process.platform === 'win32' ? 'node.exe' : 'node');
const bundled = dev || join(process.resourcesPath, 'server');
const updates = join(resolve(process.env.HIVEMIND_HOME ?? join(homedir(), '.hivemind')), 'updates');
const triesFile = join(updates, 'tries.json');

const json = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; } };
const number = (v) => v.split('.').reduce((n, part) => n * 1e6 + Number(part), 0);
const setTries = (version, n) => { try { mkdirSync(updates, { recursive: true }); writeFileSync(triesFile, JSON.stringify({ ...json(triesFile), [version]: n })); } catch { /* full disk */ } };

function newest() {
  const own = { version: json(join(bundled, 'package.json')).version, dir: bundled };
  const tries = json(triesFile);
  let best = own;
  let names = [];
  try { names = readdirSync(join(updates, 'versions')); } catch { /* never updated */ }
  for (const version of names) {
    if (!/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(version)) continue;
    const dir = join(updates, 'versions', version);
    if (number(version) <= number(own.version)) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* next time */ } continue; }
    const about = json(join(dir, 'package.json'));
    if (about.version !== version || !(about.base <= base) || tries[version] >= 2 || !existsSync(join(dir, 'window.cjs'))) continue;
    if (number(version) > number(best.version)) best = { version, dir };
  }
  return best;
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  const use = newest();
  const updated = use.dir !== bundled;
  if (updated) setTries(use.version, (json(triesFile)[use.version] ?? 0) + 1);
  const giveUp = () => { if (updated) setTries(use.version, 2); return updated; };
  try {
    require(join(use.dir, 'window.cjs'))({ node, base, works: () => { if (updated) setTries(use.version, 0); }, giveUp });
  } catch (e) {
    if (!giveUp()) throw e;
    app.relaunch();
    app.exit(1);
  }
}
