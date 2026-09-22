/* devicePixelRatio > 1 (레티나 / 윈도우 배율 확대) 경로 검증.
 * 기존 테스트는 전부 DPR 1 이었다. 스크린샷 픽셀과 CSS 픽셀의 배율이
 * 어긋나면 병합 결과가 확대/축소되거나 어긋난다.
 */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const CONTENT = fs.readFileSync(path.join(__dirname, '..', 'smart-scroll-capture', 'content.js'), 'utf8');
const CHROME_BIN = '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';
const VW = 1280, VH = 800, BAND = 100;

const bands = (n) => Array.from({ length: n }, (_, i) =>
  `<div class="band" style="background:rgb(${i * 6},100,200)">${i}</div>`).join('');
const BAND_CSS = `.band{height:${BAND}px;font:20px monospace;color:#fff}`;

const STATIC = `<!doctype html><meta charset=utf-8><style>body{margin:0}${BAND_CSS}</style>${bands(40)}`;
const SPA = `<!doctype html><meta charset=utf-8><style>
  html,body{margin:0;height:100%;overflow:hidden}
  .app{display:flex;flex-direction:column;height:100vh}
  header{height:60px;background:#c00;flex:none}
  .list{flex:1;overflow-y:auto}${BAND_CSS}</style>
  <div class=app><header>APP</header><div class="list" role=main>${bands(40)}</div></div>`;

const MOCK = `
window.__scListeners = []; window.__scResult = null; window.__shots = 0;
window.chrome = { runtime: { lastError: undefined,
  onMessage: { addListener: (fn) => window.__scListeners.push(fn) },
  sendMessage: (msg, cb) => {
    if (msg.action === 'captureVisible') { window.__shots++; window.__shot().then((d) => cb({ dataUrl: d })); }
    else if (msg.action === 'downloadFile') { window.__scResult = { url: msg.url }; cb({ success: true }); }
  } } };
window.__scStart = () =>
  window.__scListeners.forEach((fn) => fn({ action: 'startCapture', mode: 'full', hideSticky: true }, {}, () => {}));
`;

async function run(ctx, name, html, dpr) {
  const page = await ctx.newPage();
  await page.setContent(html);
  await page.waitForTimeout(150);
  await page.evaluate(MOCK);
  await page.evaluate(CONTENT);
  await page.evaluate('window.__scStart()');
  await page.waitForFunction('window.__scResult !== null', null, { timeout: 90000 });

  const { url } = await page.evaluate(() => window.__scResult);
  const r = await page.evaluate(async ({ url, BAND }) => {
    const img = await new Promise((res) => { const i = new Image(); i.onload = () => res(i); i.src = url; });
    const c = document.createElement('canvas');
    c.width = img.width; c.height = img.height;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const ratio = img.height / 4000;                 // 콘텐츠 높이 4000 CSS px
    let good = 0; const bad = [];
    for (let i = 0; i < 40; i++) {
      const y = Math.floor((i * BAND + BAND / 2) * ratio);
      const d = ctx.getImageData(Math.floor(img.width / 2), y, 1, 1).data;
      if (`${d[0]},${d[1]},${d[2]}` === `${i * 6},100,200`) good++;
      else bad.push(`${i}:(${d[0]},${d[1]},${d[2]})`);
    }
    return { w: img.width, h: img.height, good, bad, dpr: window.devicePixelRatio };
  }, { url, BAND });

  // DPR 배율만큼 커진 해상도로 저장돼야 한다
  const expW = VW * dpr, expH = 4000 * dpr;
  const sizeOk = r.w === expW && r.h === expH;
  const ok = r.good === 40 && sizeOk;
  console.log(`${ok ? '✅' : '❌'} ${name.padEnd(26)} DPR ${r.dpr} · ${r.w}x${r.h} (기대 ${expW}x${expH}) · 띠 ${r.good}/40` +
    (r.bad.length ? `\n     ${r.bad.slice(0, 4).join(' ')}` : ''));
  await page.close();
  return ok;
}

(async () => {
  const browser = await chromium.launch({ executablePath: CHROME_BIN });
  console.log('\n── 고해상도(DPR) ────────────────────────────────────────\n');
  let pass = 0, total = 0;

  for (const dpr of [1, 2]) {
    const ctx = await browser.newContext({
      viewport: { width: VW, height: VH }, deviceScaleFactor: dpr,
    });
    await ctx.exposeBinding('__shot', async ({ page: p }) => {
      const buf = await p.screenshot({ type: 'png' });
      return 'data:image/png;base64,' + buf.toString('base64');
    });
    total += 2;
    if (await run(ctx, `정적 · DPR ${dpr}`, STATIC, dpr)) pass++;
    if (await run(ctx, `SPA · DPR ${dpr}`, SPA, dpr)) pass++;
    await ctx.close();
  }

  console.log(`\n결과: ${pass}/${total} 통과\n`);
  await browser.close();
  process.exit(pass === total ? 0 : 1);
})();
