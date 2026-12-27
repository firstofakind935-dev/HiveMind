// The part of check.ps1 that upgrades to Queen Bee inside the app's window, uses it, and goes back.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { chromium } from 'playwright-core';
import { useTools } from './check-tools.mjs';

const [exe, shots] = process.argv.slice(2);
const data = readFileSync(exe);
const server = createServer((q, r) => r.end(q.url === '/queen.json' ? JSON.stringify({ version: '1.0.0', files: { 'win32-x64': { url: 'http://127.0.0.1:8899/exe', sha256: createHash('sha256').update(data).digest('hex') } } }) : data)).listen(8899, '127.0.0.1');
let browser, page;
const errors = [];
async function connect(port) {
  for (let i = 0; ; i++) {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
      page = browser.contexts()[0].pages()[0] ?? await browser.contexts()[0].waitForEvent('page', { timeout: 5000 });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.waitForSelector('.setup footer .edition', { timeout: 10_000 });
      return;
    } catch (e) { if (i > 60) throw e; await new Promise((r) => setTimeout(r, 500)); }
  }
}
const away = async (what) => { const gone = new Promise((r) => browser.once('disconnected', r)); await page.click(what); await gone; };
try {
  await connect(9333);
  await page.screenshot({ path: `${shots}/upgrade.png` });
  await away('text=Upgrade to Queen Bee');
  await connect(9334);
  if (!(await page.innerText('.setup header')).includes('HiveMind Queen Bee')) throw new Error('This is not Queen Bee');
  console.log('Upgraded');
  await page.click('button.hex:has-text("Bäckerei"):not([disabled])');
  await page.waitForSelector('text=In sync', { timeout: 30_000 });
  await page.screenshot({ path: `${shots}/queen-project.png` });
  await useTools(page, shots, 'queen');
  await page.click('button:text("Projects")');
  await page.waitForSelector('button.hex:has-text("Bäckerei"):not([disabled])');
  await page.click('text=Choose folder');
  // check.ps1 presses Cancel in the folder window.
  await page.waitForSelector('button.hex.pick.busy');
  await page.waitForSelector('button.hex.pick:not(.busy)', { timeout: 60_000 });
  console.log('Opened the project and the folder window');
  await away('text=Back to regular HiveMind');
  // Queen Bee starts HiveMind like the user does, without a way in for this check. check.ps1 looks at that window.
  if (errors.length) throw new Error(errors.join('; '));
} catch (e) {
  console.error(e.message);
  await page?.screenshot({ path: `${shots}/queen-failed.png` }).catch(() => undefined);
  process.exitCode = 1;
}
server.close();
process.exit();
