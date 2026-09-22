/* 드래그 영역 캡처를 실제 마우스 이벤트로 검증한다.
 * 선택 좌표는 "스크롤 요소의 콘텐츠 좌표"여야 하며,
 * 중첩 스크롤러 + 이미 스크롤된 상태에서 특히 틀리기 쉽다.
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
window.__scListeners = []; window.__scResult = null;
window.chrome = { runtime: { lastError: undefined,
  onMessage: { addListener: (fn) => window.__scListeners.push(fn) },
  sendMessage: (msg, cb) => {
    if (msg.action === 'captureVisible') window.__shot().then((d) => cb({ dataUrl: d }));
    else if (msg.action === 'downloadFile') { window.__scResult = { url: msg.url }; cb({ success: true }); }
  } } };
window.__scStart = (mode, hs) =>
  window.__scListeners.forEach((fn) => fn({ action: 'startCapture', mode, hideSticky: hs }, {}, () => {}));
`;

async function runArea(ctx, name, html, opts) {
  const { x1, y1, x2, y2, viewTop = 0, preScroll = 0, scrollerSel = null, holdMs = 0 } = opts;
  const page = await ctx.newPage();
  await page.setContent(html);
  await page.waitForTimeout(150);

  if (preScroll) {
    await page.evaluate(([sel, y]) => {
      const el = sel ? document.querySelector(sel) : document.scrollingElement;
      el.scrollTop = y;
    }, [scrollerSel, preScroll]);
    await page.waitForTimeout(150);
  }

  await page.evaluate(MOCK);
  await page.evaluate(CONTENT);
  await page.evaluate(`window.__scStart('area', true)`);
  await page.waitForTimeout(100);

  // 드래그
  await page.mouse.move(x1, y1);
  await page.mouse.down();
  await page.mouse.move(x2, y2, { steps: 8 });
  if (holdMs) await page.waitForTimeout(holdMs);   // 가장자리에서 오토스크롤 유도
  await page.mouse.up();

  await page.waitForFunction('window.__scResult !== null', null, { timeout: 120000 });
  const { url } = await page.evaluate(() => window.__scResult);

  // 선택이 시작된 콘텐츠 좌표 (마우스다운 시점 기준)
  const selY = y1 - viewTop + preScroll;
  const selX = x1;

  const r = await page.evaluate(async ({ url, selY, BAND }) => {
    const img = await new Promise((res) => { const i = new Image(); i.onload = () => res(i); i.src = url; });
    const c = document.createElement('canvas');
    c.width = img.width; c.height = img.height;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const bad = [];
    let checked = 0;
    for (let y = 4; y < img.height - 4; y += 17) {
      const contentY = selY + y;
      const off = contentY % BAND;
      if (off < 15 || off > 85) continue;            // 경계 보간 구간은 건너뜀
      const idx = Math.floor(contentY / BAND);
      const d = ctx.getImageData(Math.floor(img.width / 2), y, 1, 1).data;
      checked++;
      const want = `${idx * 6},100,200`;
      const got = `${d[0]},${d[1]},${d[2]}`;
      if (want !== got) bad.push(`y${y}→띠${idx} want(${want}) got(${got})`);
    }
    return { w: img.width, h: img.height, checked, bad };
  }, { url, selY, BAND });

  const ok = r.bad.length === 0 && r.checked > 0;
  console.log(
    `${ok ? '✅' : '❌'} ${name.padEnd(34)} 출력 ${r.w}x${r.h}  선택시작 content y=${selY}  검사 ${r.checked}점` +
    (ok ? '' : `\n     ${r.bad.slice(0, 4).join('\n     ')}`)
  );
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

  console.log('\n── 드래그 영역 스크롤 캡처 ──────────────────────────────────\n');
  let pass = 0, total = 0;
  const t = async (...a) => { total++; if (await runArea(ctx, ...a)) pass++; };

  // 1) 한 화면 안에서 선택
  await t('1. 정적 · 한 화면 내 선택', STATIC,
    { x1: 300, y1: 150, x2: 900, y2: 550 });

  // 2) 이미 스크롤된 상태에서 선택 (스크롤 오프셋 반영 확인)
  await t('2. 정적 · 스크롤 1500 후 선택', STATIC,
    { x1: 200, y1: 120, x2: 1000, y2: 620, preScroll: 1500 });

  // 3) 중첩 스크롤러(SPA)에서 선택 (헤더 60px 오프셋 반영 확인)
  await t('3. SPA · 중첩 스크롤러 선택', SPA,
    { x1: 200, y1: 200, x2: 1000, y2: 700, viewTop: 60, preScroll: 900, scrollerSel: '.list' });

  // 4) 화면 아래 가장자리로 끌어 오토스크롤 (여러 화면에 걸친 영역)
  await t('4. 정적 · 오토스크롤 다중 화면', STATIC,
    { x1: 200, y1: 150, x2: 1000, y2: VH - 15, holdMs: 1200 });

  // 5) SPA 에서 오토스크롤
  await t('5. SPA · 오토스크롤 다중 화면', SPA,
    { x1: 200, y1: 150, x2: 1000, y2: VH - 15, viewTop: 60, holdMs: 1200, scrollerSel: '.list' });

  console.log(`\n결과: ${pass}/${total} 통과\n`);
  await browser.close();
  process.exit(pass === total ? 0 : 1);
})();
