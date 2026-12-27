// Uses the terminal and the browser in the real app window, on Windows. Shared by check-page.mjs and check-queen.mjs.
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';

/** Takes a picture of the screen and says which part of it, in percent, has the color of our test site. */
const green = (file) => Number(execFileSync('powershell', ['-NoProfile', '-Command', `
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
[System.Drawing.Graphics]::FromImage($bmp).CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
$bmp.Save('${file}')
$hit = 0; for ($x = 0; $x -lt 40; $x++) { for ($y = 0; $y -lt 40; $y++) { $c = $bmp.GetPixel($x * $b.Width / 40, $y * $b.Height / 40); if ([Math]::Abs($c.R - 0) + [Math]::Abs($c.G - 200) + [Math]::Abs($c.B - 120) -lt 12) { $hit++ } } }
$hit / 16`], { encoding: 'utf8' }).trim().replace(',', '.'));
const rest = (ms) => new Promise((r) => setTimeout(r, ms));

export async function useTools(page, shots, name) {
  await page.click('.screens >> text=Terminal');
  await page.waitForSelector('.xterm-helper-textarea', { state: 'attached' });
  await page.waitForFunction(() => /PS .*>/.test(document.querySelector('.xterm-rows').innerText), null, { timeout: 60_000 });
  await page.keyboard.type('"sum=$(40+2)"');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => /^sum=42/m.test(document.querySelector('.xterm-rows').innerText), null, { timeout: 30_000 });
  await page.screenshot({ path: `${shots}/${name}-terminal.png` });

  const site = createServer((q, r) => {
    if (q.url !== '/there') { r.writeHead(302, { Location: '/there' }).end(); return; }
    r.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Test site</title><body style="background:#00c878">');
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  await page.click('.screens >> text=Browser');
  await page.fill('.bar input', `localhost:${site.address().port}`);
  await page.keyboard.press('Enter');
  // The new address proves that the site was really opened.
  await page.waitForFunction(() => document.querySelector('.bar input').value.endsWith('/there') && document.querySelector('.bar').innerText.includes('Reload'), null, { timeout: 30_000 });
  await rest(1500);
  const shown = green(`${shots}/${name}-browser.png`);
  await page.click('.screens >> text=Console');
  await rest(1000);
  const hidden = green(`${shots}/${name}-after-browser.png`);
  if (!(shown > 25) || hidden > 1) throw new Error(`The browser covers ${shown}% of the screen when shown and ${hidden}% when hidden`);
  site.close();
  console.log(`Used the terminal and the browser (${shown}% of the screen)`);
}
