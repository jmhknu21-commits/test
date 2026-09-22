/* 실제 Chromium 에 content.js 를 주입해 캡처 결과 PNG 의 픽셀을 검사한다.
 * 각 100px 띠에 고유 색(rgb(i*6,100,200))을 칠해두고,
 * 병합 결과에서 띠 순서/누락을 검사한다.
 */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const EXT = path.join(__dirname, '..', 'smart-scroll-capture');
const CONTENT = fs.readFileSync(path.join(EXT, 'content.js'), 'utf8');
const CHROME_BIN = '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';
const VW = 1280, VH = 800, BAND = 100;

const band = (i) => `<div class="band" style="background:rgb(${i * 6},100,200)">${i}</div>`;
const bands = (n) => Array.from({ length: n }, (_, i) => band(i)).join('');
const BAND_CSS = `.band{height:${BAND}px;font:20px monospace;color:#fff}`;

const PAGES = {
  // 1. 평범한 정적 페이지 (body 스크롤)
  static: `<!doctype html><meta charset=utf-8><style>body{margin:0}${BAND_CSS}</style>${bands(40)}`,

  // 2. Gmail 형 SPA: body 는 스크롤 안 되고 내부 div 만 스크롤
  spa: `<!doctype html><meta charset=utf-8><style>
    html,body{margin:0;height:100%;overflow:hidden}
    .app{display:flex;flex-direction:column;height:100vh}
    header{height:60px;background:#c00;flex:none}
    .list{flex:1;overflow-y:auto}${BAND_CSS}</style>
    <div class=app><header>APP</header><div class="list" role=main>${bands(40)}</div></div>`,

  // 3. 무한 스크롤: 20개로 시작해 바닥 근처에서 20개 추가
  infinite: `<!doctype html><meta charset=utf-8><style>body{margin:0}${BAND_CSS}</style>
    <div id=c>${bands(20)}</div><script>
    let n=20; addEventListener('scroll',()=>{
      if(n<40 && scrollY+innerHeight > document.body.scrollHeight-200){
        const f=document.createDocumentFragment();
        for(let i=n;i<n+10;i++){const d=document.createElement('div');
          d.className='band';d.style.background='rgb('+(i*6)+',100,200)';d.textContent=i;f.appendChild(d);}
        n+=10; document.getElementById('c').appendChild(f);
      }});<\/script>`,

  // 4. 뷰포트보다 짧은 페이지
  short: `<!doctype html><meta charset=utf-8><style>body{margin:0}${BAND_CSS}</style>${bands(3)}`,

  // 5. position:fixed 헤더가 본문을 가리는 페이지
  fixedbar: `<!doctype html><meta charset=utf-8><style>body{margin:0}
    #bar{position:fixed;top:0;left:0;right:0;height:60px;background:rgb(255,0,255);z-index:9}
    ${BAND_CSS}</style><div id=bar></div>${bands(40)}`,

  // 6. scroll-behavior:smooth (scrollTop 설정이 지연되는 페이지)
  smooth: `<!doctype html><meta charset=utf-8><style>
    html{scroll-behavior:smooth}body{margin:0}${BAND_CSS}</style>${bands(40)}`,
};

// content.js 가 기대하는 chrome API 를 흉내낸다.
// captureVisible 은 Playwright 의 실제 뷰포트 스크린샷으로 응답한다.
const MOCK = `
window.__scListeners = [];
window.__scResult = null;
window.chrome = {
  runtime: {
    lastError: undefined,
    onMessage: { addListener: (fn) => window.__scListeners.push(fn) },
    sendMessage: (msg, cb) => {
      if (msg.action === 'captureVisible') {
        window.__shot().then((dataUrl) => cb({ dataUrl }));
      } else if (msg.action === 'downloadFile') {
        window.__scResult = { url: msg.url, filename: msg.filename };
        cb({ success: true });
      }
    },
  },
};
window.__scStart = (mode, hideSticky) =>
  window.__scListeners.forEach((fn) => fn({ action: 'startCapture', mode, hideSticky }, {}, () => {}));
`;

async function analyze(page, dataUrl, expectedCssH, expectedBands) {
  return page.evaluate(async ({ dataUrl, expectedCssH, expectedBands, BAND }) => {
    const img = await new Promise((res, rej) => {
      const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = dataUrl;
    });
    const c = document.createElement('canvas');
    c.width = img.width; c.height = img.height;
    c.getContext('2d').drawImage(img, 0, 0);
    const ctx = c.getContext('2d');
    const ratio = img.height / expectedCssH;

    const got = [];
    for (let i = 0; i < expectedBands; i++) {
      const y = Math.floor((i * BAND + BAND / 2) * ratio);
      if (y >= img.height) { got.push('MISSING'); continue; }
      const d = ctx.getImageData(Math.floor(img.width / 2), y, 1, 1).data;
      got.push(`${d[0]},${d[1]},${d[2]}`);
    }
    // 마젠타(고정바) 픽셀이 남아 있는지 전체 스캔
    let magenta = 0;
    const full = ctx.getImageData(0, 0, img.width, img.height).data;
    for (let p = 0; p < full.length; p += 4 * 97) {
      if (full[p] > 240 && full[p + 1] < 40 && full[p + 2] > 240) magenta++;
    }
    return { w: img.width, h: img.height, got, magenta };
  }, { dataUrl, expectedCssH, expectedBands, BAND });
}

async function runFull(ctx, name, html, opts = {}) {
  const { expectBands, hideSticky = true, preScroll = 0 } = opts;
  const page = await ctx.newPage();          // 테스트마다 새 문서 (주입 가드 격리)
  await page.setContent(html);
  await page.waitForTimeout(200);
  if (preScroll) { await page.evaluate((y) => window.scrollTo(0, y), preScroll); await page.waitForTimeout(200); }

  await page.evaluate(MOCK);
  await page.evaluate(CONTENT);
  await page.evaluate(`window.__scStart('full', ${hideSticky})`);

  await page.waitForFunction('window.__scResult !== null', null, { timeout: 120000 });
  const { url } = await page.evaluate(() => window.__scResult);

  // 기대 콘텐츠 높이 = 스크롤 요소의 scrollHeight
  const expectedCssH = await page.evaluate(() => {
    const r = document.scrollingElement;
    if (r.scrollHeight - r.clientHeight > 4) return r.scrollHeight;
    for (const el of document.querySelectorAll('*')) {
      if (el.scrollHeight - el.clientHeight > 4) {
        const o = getComputedStyle(el).overflowY;
        if (o === 'auto' || o === 'scroll') return el.scrollHeight;
      }
    }
    return r.scrollHeight;
  });

  const res = await analyze(page, url, expectedCssH, expectBands);
  const expected = Array.from({ length: expectBands }, (_, i) => `${i * 6},100,200`);
  const wrong = [];
  res.got.forEach((g, i) => { if (g !== expected[i]) wrong.push(`${i}:${g}`); });

  const ok = wrong.length === 0;
  console.log(
    `${ok ? '✅' : '❌'} ${name.padEnd(26)} 출력 ${res.w}x${res.h}  띠 ${expectBands - wrong.length}/${expectBands} 정확` +
    (res.magenta ? `  고정바잔존:${res.magenta}` : '') +
    (ok ? '' : `\n     불일치: ${wrong.slice(0, 6).join(' ')}${wrong.length > 6 ? ' …' : ''}`)
  );
  await page.close();
  return { ok, res };
}

(async () => {
  const browser = await chromium.launch({ executablePath: CHROME_BIN });
  const ctx = await browser.newContext({ viewport: { width: VW, height: VH } });
  await ctx.exposeBinding('__shot', async ({ page: p }) => {
    const buf = await p.screenshot({ type: 'png' });
    return 'data:image/png;base64,' + buf.toString('base64');
  });

  let pass = 0, total = 0;
  const t = async (...a) => { total++; const r = await runFull(ctx, ...a); if (r.ok) pass++; return r; };

  console.log('\n── 전체 스크롤 캡처 ─────────────────────────────────────────\n');
  await t('1. 정적 페이지', PAGES.static, { expectBands: 40 });
  await t('2. SPA (중첩 스크롤러)', PAGES.spa, { expectBands: 40 });
  await t('3. 무한 스크롤', PAGES.infinite, { expectBands: 40 });
  await t('4. 뷰포트보다 짧은 페이지', PAGES.short, { expectBands: 3 });
  await t('5. fixed 헤더 숨김', PAGES.fixedbar, { expectBands: 40 });
  await t('6. scroll-behavior:smooth', PAGES.smooth, { expectBands: 40 });
  await t('7. 이미 스크롤된 상태', PAGES.static, { expectBands: 40, preScroll: 1500 });

  console.log(`\n결과: ${pass}/${total} 통과\n`);
  await browser.close();
  process.exit(pass === total ? 0 : 1);
})();
