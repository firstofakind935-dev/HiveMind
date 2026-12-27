// Opens a site in the browser of Queen Bee's real window on a Mac and looks at the screen. Nothing can click in that
// window from outside, so this talks to the engine the way the page does. Usage: node check-mac.mjs <program> <picture.png>
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';

const [program, picture] = process.argv.slice(2);
const home = mkdtempSync(join(tmpdir(), 'hivemind-'));
const rest = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, look) => { for (let i = 0; i < 120; i++) { try { const v = look(); if (v) return v; } catch { /* not yet */ } await rest(250); } throw new Error(`Timed out waiting for ${what}`); };
/** Which part of the screen, in percent, has the color of our test site. Screens change colors a little. */
function green() {
  execFileSync('screencapture', ['-x', picture]);
  execFileSync('sips', ['-s', 'format', 'bmp', picture, '--out', `${picture}.bmp`], { stdio: 'ignore' });
  const b = readFileSync(`${picture}.bmp`), start = b.readUInt32LE(10), step = b.readUInt16LE(28) / 8;
  let hit = 0, all = 0;
  for (let i = start; i + step <= b.length; i += step * 97) { all++; if (b[i + 1] > 150 && b[i + 2] < 120 && b[i] > 70 && b[i] < 170) hit++; }
  return 100 * hit / all;
}

const site = createServer((q, r) => {
  if (q.url !== '/there') { r.writeHead(302, { Location: '/there' }).end(); return; }
  r.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Test site</title><body style="background:#00c878">');
});
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const app = spawn(program, ['start'], { env: { ...process.env, HIVEMIND_HOME: home }, stdio: 'inherit' });
try {
  const url = new URL(await until('the window', () => JSON.parse(readFileSync(join(home, 'running.json'), 'utf8')).url));
  await rest(4000);
  const s = new WebSocket(`ws://${url.host}/ui`, { headers: { Origin: url.origin } });
  let now = null;
  s.on('message', (d) => { const m = JSON.parse(d.toString()); if (m.type === 'setup') now = m.setup.browser; });
  await new Promise((r, no) => { s.on('open', r); s.on('error', no); });
  s.send(JSON.stringify({ type: 'token', token: url.hash.slice(1) }));
  const browse = (args) => s.send(JSON.stringify({ type: 'call', id: 1, name: 'browse', args }));
  await until('the first answer', () => now);
  browse({ url: `http://localhost:${site.address().port}/`, place: { x: 20, y: 110, width: 900, height: 500 } });
  await until('the site', () => now.url.endsWith('/there') && !now.loading && now.title === 'Test site');
  await rest(2000);
  const shown = green();
  browse({ place: null });
  await rest(1500);
  const hidden = green();
  browse({ place: { x: 20, y: 110, width: 900, height: 500 } });
  await rest(1500);
  green(); // for the picture
  if (!(shown > 10) || hidden > 1) throw new Error(`The browser covers ${shown}% of the screen when shown and ${hidden}% when hidden`);
  console.log(`The browser opened a site in the window (${shown.toFixed()}% of the screen)`);
} finally { app.kill(); }
process.exit();
