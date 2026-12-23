// The browser half of check.ps1.
import { chromium } from 'playwright-core';

const [url, shots] = process.argv.slice(2);
const browser = await chromium.launch({ channel: 'msedge' });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
try {
  await page.goto(url);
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
  await page.waitForSelector('text=HiveMind is closed');
  if (errors.length) throw new Error(errors.join('; '));
  console.log('Picked a folder, opened the project, went back and quit');
} catch (e) {
  await page.screenshot({ path: `${shots}/page-failed.png` });
  console.error(e.message, (await page.innerText('body')).slice(0, 500));
  process.exitCode = 1;
} finally { await browser.close(); }
