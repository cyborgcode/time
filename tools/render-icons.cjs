// Renders the PNG icon sizes from the SVGs in the given folder (needs Playwright).
// Usage: node tools/render-icons.cjs web/icons
const { chromium } = require('playwright');
const fs = require('fs');
const dir = process.argv[2];
(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  const jobs = [['icon-light.svg', 'icon-192.png', 192], ['icon-light.svg', 'icon-512.png', 512], ['apple-touch.svg', 'apple-touch-icon.png', 180], ['apple-touch-dark.svg', 'apple-touch-icon-dark.png', 180], ['maskable.svg', 'maskable-512.png', 512], ['badge.svg', 'badge-96.png', 96]];
  for (const [src, out, size] of jobs) {
    const svg = fs.readFileSync(`${dir}/${src}`, 'utf8');
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(`<html><body style="margin:0;background:transparent">${svg.replace('<svg ', `<svg width="${size}" height="${size}" `)}</body></html>`);
    await page.screenshot({ path: `${dir}/${out}`, omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
  }
  await browser.close();
})();
