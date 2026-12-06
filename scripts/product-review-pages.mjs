// GY-4790: the whole-page screenshots a product review of a web/ change is given — every dashboard
// page the diff touches, full page, at 1280x800 and at 390 px wide, before (the base tip's built
// dashboard) and after (the head's), each rendered on the large fixture of scripts/docs-media-demo.mjs
// (25 not moving, 5 held, 4,000 delivered items, one failing read). The review launcher runs it
// (src/review-page-shots.ts) with the two built dist/ directories and hands the reviewer the files:
//
//   node scripts/product-review-pages.mjs --before DIST --after DIST --pages home,work --out DIR [--root REPO] [--widths 1280,390] [--height 800]
//
// Prints one JSON object: {"shots": ["before-home-1280.png", …], "sideways": ["after-work at 390 px scrolls 12 px"]}.

import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(process.argv.find(arg => arg === '--root') ? process.argv[process.argv.indexOf('--root') + 1] : fileURLToPath(new URL('..', import.meta.url)));
const { startDemoServer, launchBrowser, demoPage } = await import(pathToFileURL(join(root, 'scripts/demo-server.mjs')).href);

const arg = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const sides = { before: arg('--before'), after: arg('--after') };
const pages = (arg('--pages') ?? '').split(',').map(page => page.trim()).filter(Boolean);
const out = resolve(arg('--out'));
const widths = (arg('--widths') ?? '1280,390').split(',').map(Number).filter(width => width > 0);
const height = Number(arg('--height') ?? 800);
if (!sides.before || !sides.after || !pages.length) { console.error('usage: --before DIST --after DIST --pages a,b --out DIR'); process.exit(2); }
await mkdir(out, { recursive: true });

const settle = async page => {
  // Loading lines end in an ellipsis; a page is read once they have gone, or after 15 s whatever it shows.
  await page.waitForFunction(() => !/(?:Reading|Loading)[^\n]*…/.test(document.querySelector('main')?.textContent ?? ''), null, { timeout: 15_000 }).catch(() => {});
  await page.waitForTimeout(400);
};

const shots = [], sideways = [];
const browser = await launchBrowser();
try {
  for (const [side, dist] of Object.entries(sides)) {
    const demo = startDemoServer(dist);
    demo.setPhase('large');
    const server = demo.server;
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    const origin = `http://127.0.0.1:${server.address().port}`;
    try {
      for (const width of widths) {
        for (const page of pages) {
          const tab = await demoPage(browser, root, { width, height }, { signedIn: true });
          const snapshot = tab.waitForResponse(response => new URL(response.url()).pathname === '/api/work-snapshot' && response.ok());
          await tab.goto(`${origin}/#${page}`);
          await (await snapshot).finished();
          await settle(tab);
          const over = await tab.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
          if (over > 0) sideways.push(`${side}-${page} at ${width} px scrolls ${over} px sideways`);
          const name = `${side}-${page}-${width}.png`;
          await tab.screenshot({ path: join(out, name), fullPage: true });
          // The page's visible text beside its image, so a finding can quote what the page said.
          await writeFile(join(out, `${side}-${page}-${width}.txt`), await tab.evaluate(() => document.body.innerText));
          shots.push(name);
          await tab.context().close();
        }
      }
    } finally {
      server.close();
    }
  }
} finally {
  await browser.close();
}
console.log(JSON.stringify({ shots, sideways }));
