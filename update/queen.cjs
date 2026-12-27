// Opens HiveMind Queen Bee in place of regular HiveMind, when the user chose it. src/queen.ts installs it and writes the choice.
const { spawn } = require('node:child_process');
const { existsSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const FILE = process.platform === 'win32' ? 'HiveMind Queen Bee.exe' : 'hivemind-queen-bee';

/** True once Queen Bee is up. When it can't start, the version before it gets a try, and then regular HiveMind opens. */
module.exports = async (home, waitMs = 30_000) => {
  const file = join(home, 'queen', 'edition.json');
  let e;
  try { e = JSON.parse(readFileSync(file, 'utf8')); } catch { return false; }
  if (e.on !== true) return false;
  for (const version of [e.version, e.previous]) {
    if (!/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(version ?? '')) continue;
    if (await start(join(home, 'queen', 'versions', version, FILE), waitMs)) {
      if (version !== e.version) save({ ...e, version, previous: null });
      return true;
    }
  }
  save({ ...e, on: false, failed: true });
  return false;

  function save(o) { try { writeFileSync(`${file}.new`, JSON.stringify(o)); renameSync(`${file}.new`, file); } catch { /* full disk: it tries again next time */ } }
};

function start(exe, waitMs) {
  return new Promise((done) => {
    if (!existsSync(exe)) { done(false); return; }
    // On its own, so it stays when this program ends.
    let child;
    // Windows and Mac refuse a damaged program right here, not with an event.
    try { child = spawn(exe, ['start', '--handover'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { done(false); return; }
    let said = '';
    const end = (up) => { clearTimeout(late); child.stdout?.destroy(); child.unref(); if (!up) child.kill(); done(up); };
    const late = setTimeout(() => end(false), waitMs);
    child.on('error', () => end(false));
    child.on('exit', () => end(/^up\r?$/m.test(said)));
    child.stdout.on('data', (d) => { said += d; if (/^up\r?$/m.test(said)) end(true); });
  });
}
