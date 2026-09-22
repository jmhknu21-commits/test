/* 기존 하네스가 커버하지 못한 경계 조건들 */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const CONTENT = fs.readFileSync(path.join(__dirname, '..', 'smart-scroll-capture', 'content.js'), 'utf8');
const CHROME_BIN = '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';
const VW = 1280, VH = 800, BAND = 100;

const bands = (n) => Array.from({ length: n }, (_, i) =>
  `<div class="band" style="background:rgb(${i * 6},100,200)">${i}</div>`).join('');
const BAND_CSS = `.band{height:${BAND}px;font:20px monospace;color:#fff}`;

const PAGES = {
  // A. 중첩 스크롤러 + scroll-behavior:smooth
  //    findScroller() 가 smooth 무력화보다 먼저 실행되면 스크롤러 탐지에 실패한다.
  spaSmooth: `<!doctype html><meta charset=utf-8><style>
    html,body{margin:0;height:100%;overflow:hidden}
    .app{display:flex;flex-direction:column;height:100vh}
    header{height:60px;background:#c00;flex:none}
    .list{flex:1;overflow-y:auto;scroll-behavior:smooth}${BAND_CSS}</style>
    <div class=app><header>APP</header><div class="list" role=main>${bands(40)}</div></div>`,

  // B. 스크롤하면 헤더가 줄어드는 SPA (스크롤러의 viewTop 이 120→60 으로 변함)
  //    병합에 '마지막' metrics 를 쓰면 초반 조각이 60px 어긋나 헤더(마젠타)가 섞인다.
  spaShrink: `<!doctype html><meta charset=utf-8><style>
    html,body{margin:0;height:100%;overflow:hidden}
    .app{display:flex;flex-direction:column;height:100vh}
    header{height:120px;background:rgb(255,0,255);flex:none}
    header.small{height:60px}
    .list{flex:1;overflow-y:auto}${BAND_CSS}</style>
    <div class=app><header id=h>APP</header><div class="list" role=main>${bands(40)}</div></div>
    <script>const l=document.querySelector('.list');
      l.addEventListener('scroll',()=>document.getElementById('h')
        .classList.toggle('small', l.scrollTop>200));<\/script>`,

  // C. 가로로도 넘치는 페이지 (세로 병합이 깨지지 않아야 함)
  wide: `<!doctype html><meta charset=utf-8><style>body{margin:0;width:2400px}${BAND_CSS}
    .band{width:2400px}</style>${bands(40)}`,
};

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

async function run(ctx, name, html, expectBands, expectW) {
  const page = await ctx.newPage();
  await page.setContent(html);
  await page.waitForTimeout(150);
  await page.evaluate(MOCK);
  await page.evaluate(CONTENT);
  await page.evaluate('window.__scStart()');

  let timedOut = false;
  try { await page.waitForFunction('window.__scResult !== null', null, { timeout: 90000 }); }
  catch { timedOut = true; }
  if (timedOut) { console.log(`❌ ${name.padEnd(30)} 응답 없음`); await page.close(); return false; }

  const { url } = await page.evaluate(() => window.__scResult);
  const shots = await page.evaluate(() => window.__shots);

  const r = await page.evaluate(async ({ url, expectBands, BAND }) => {
    const img = await new Promise((res) => { const i = new Image(); i.onload = () => res(i); i.src = url; });
    const c = document.createElement('canvas');
    c.width = img.width; c.height = img.height;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const ratio = img.height / (expectBands * BAND);
    let good = 0; const bad = [];
    for (let i = 0; i < expectBands; i++) {
      const y = Math.floor((i * BAND + BAND / 2) * ratio);
      if (y >= img.height) { bad.push(`${i}:없음`); continue; }
      const d = ctx.getImageData(Math.floor(img.width / 2), y, 1, 1).data;
      if (`${d[0]},${d[1]},${d[2]}` === `${i * 6},100,200`) good++;
      else bad.push(`${i}:(${d[0]},${d[1]},${d[2]})`);
    }
    let magenta = 0;
    const full = ctx.getImageData(0, 0, img.width, img.height).data;
    for (let p = 0; p < full.length; p += 4 * 89) {
      if (full[p] > 240 && full[p + 1] < 40 && full[p + 2] > 240) magenta++;
    }
    return { w: img.width, h: img.height, good, bad, magenta };
  }, { url, expectBands, BAND });

  const ok = r.good === expectBands && r.magenta === 0 && (!expectW || r.w === expectW);
  console.log(`${ok ? '✅' : '❌'} ${name.padEnd(30)} ${r.w}x${r.h} · ${shots}장 · 띠 ${r.good}/${expectBands}` +
    (r.magenta ? ` · 헤더오염 ${r.magenta}` : '') +
    (r.bad.length ? `\n     ${r.bad.slice(0, 5).join(' ')}` : ''));
  await page.close();
  return ok;
}

(async () => {
  const browser = await chromium.launch({ executablePath: CHROME_BIN });
  const ctx = await browser.newContext({ viewport: { width: VW, height: VH } });
  await ctx.exposeBinding('__shot', async ({ page: p }) => {
    const buf = await p.screenshot({ type: 'png' });
    return 'data:image/png;base64,' + buf.toString('base64');
  });

  console.log('\n── 경계 조건 ────────────────────────────────────────────\n');
  let pass = 0, total = 0;
  const t = async (...a) => { total++; if (await run(ctx, ...a)) pass++; };

  await t('A. SPA + smooth 스크롤', PAGES.spaSmooth, 40);
  await t('B. SPA + 헤더 축소(레이아웃 변화)', PAGES.spaShrink, 40);
  await t('C. 가로로 넘치는 페이지', PAGES.wide, 40);

  console.log(`\n결과: ${pass}/${total} 통과\n`);
  await browser.close();
  process.exit(pass === total ? 0 : 1);
})();
