// The part of check.ps1 that clicks inside the app's window.
import { chromium } from 'playwright-core';

const [url, shots] = process.argv.slice(2);
let browser;
for (let i = 0; !browser; i++) {
  try { browser = await chromium.connectOverCDP(url); } catch (e) { if (i > 40) throw e; await new Promise((r) => setTimeout(r, 500)); }
}
const context = browser.contexts()[0];
const page = context.pages()[0] ?? await context.waitForEvent('page');
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
try {
  await page.fill('text=Your name', 'Ana');
  await page.click('text=Choose folder');
  await page.waitForSelector('#ask', { timeout: 50_000 });
  await page.waitForSelector('text=In sync', { timeout: 30_000 });
  const title = await page.textContent('h1');
  await page.screenshot({ path: `${shots}/project.png` });
  if (title !== 'Bäckerei') throw new Error(`Wrong project: ${title}`);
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
