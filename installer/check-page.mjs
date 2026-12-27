// The part of check.ps1 that clicks inside the app's window.
import { chromium } from 'playwright-core';
import { useTools } from './check-tools.mjs';

const [url, shots] = process.argv.slice(2);
let browser, page;
const errors = [];
async function connect() {
  for (let i = 0; ; i++) {
    try {
      browser = await chromium.connectOverCDP(url);
      page = browser.contexts()[0].pages()[0] ?? await browser.contexts()[0].waitForEvent('page', { timeout: 5000 });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.waitForSelector('.setup footer', { timeout: 10_000 });
      return;
    } catch (e) { if (i > 40) throw e; await new Promise((r) => setTimeout(r, 500)); }
  }
}
await connect();
try {
  await page.waitForSelector('text=Update now', { timeout: 20_000 });
  await page.screenshot({ path: `${shots}/update.png` });
  const gone = new Promise((r) => browser.once('disconnected', r));
  await page.click('text=Update now');
  await gone;
  await connect();
  if (!(await page.innerText('.setup footer')).includes('Version 99.0.0')) throw new Error('Still the old version after the update');
  console.log('Updated itself and restarted');

  await page.fill('text=Your name', 'Ana');
  await page.click('text=Choose folder');
  await page.waitForSelector('#ask', { timeout: 50_000 });
  await page.waitForSelector('text=In sync', { timeout: 30_000 });
  const title = await page.textContent('h1');
  await page.screenshot({ path: `${shots}/project.png` });
  if (title !== 'Bäckerei') throw new Error(`Wrong project: ${title}`);
  await useTools(page, shots, 'regular');
  await page.click('button:text("Projects")');
  await page.waitForSelector('button.hex:has-text("Bäckerei"):not([disabled])');
  await page.screenshot({ path: `${shots}/start-page.png` });
  await page.click('text=Quit HiveMind');
  for (let i = 0; browser.isConnected() && i < 60; i++) await new Promise((r) => setTimeout(r, 250));
  if (browser.isConnected()) throw new Error('The window stayed open');
  if (errors.length) throw new Error(errors.join('; '));
  console.log('Picked a folder, opened the project, went back and quit');
} catch (e) {
  console.error(e.message);
  await page.screenshot({ path: `${shots}/page-failed.png` }).catch(() => undefined);
  process.exitCode = 1;
}
process.exit();
