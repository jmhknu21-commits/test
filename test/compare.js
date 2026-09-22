/* 원본 content.js 와 새 content.js 를 동일한 조건에서 비교한다. */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const NEW = fs.readFileSync(path.join(__dirname, '..', 'smart-scroll-capture', 'content.js'), 'utf8');
const OLD = fs.readFileSync(path.join(__dirname, '..', 'old', 'content_original.js'), 'utf8');
const CHROME_BIN = '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';
const VW = 1280, VH = 800, BAND = 100;

const bands = (n) => Array.from({ length: n }, (_, i) =>
  `<div class="band" style="background:rgb(${i * 6},100,200)">${i}</div>`).join('');
const BAND_CSS = `.band{height:${BAND}px;font:20px monospace;color:#fff}`;

const PAGES = {
  '정적 페이지': `<!doctype html><meta charset=utf-8><style>body{margin:0}${BAND_CSS}</style>${bands(40)}`,
  'SPA(중첩 스크롤러)': `<!doctype html><meta charset=utf-8><style>
      html,body{margin:0;height:100%;overflow:hidden}
      .app{display:flex;flex-direction:column;height:100vh}
      header{height:60px;background:#c00;flex:none}
      .list{flex:1;overflow-y:auto}${BAND_CSS}</style>
      <div class=app><header>APP</header><div class="list" role=main>${bands(40)}</div></div>`,
  '무한 스크롤': `<!doctype html><meta charset=utf-8><style>body{margin:0}${BAND_CSS}</style>
      <div id=c>${bands(20)}</div><script>
      let n=20; addEventListener('scroll',()=>{
        if(n<40 && scrollY+innerHeight > document.body.scrollHeight-200){
          const f=document.createDocumentFragment();
          for(let i=n;i<n+10;i++){const d=document.createElement('div');
            d.className='band';d.style.background='rgb('+(i*6)+',100,200)';d.textContent=i;f.appendChild(d);}
          n+=10; document.getElementById('c').appendChild(f);
        }});<\/script>`,
  'smooth 스크롤': `<!doctype html><meta charset=utf-8><style>
      html{scroll-behavior:smooth}body{margin:0}${BAND_CSS}</style>${bands(40)}`,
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

async function run(ctx, code, html, expectBands) {
  const page = await ctx.newPage();
  await page.setContent(html);
  await page.waitForTimeout(150);
  await page.evaluate(MOCK);
  await page.evaluate(code);
  await page.evaluate('window.__scStart()');

  let timedOut = false;
  try {
    await page.waitForFunction('window.__scResult !== null', null, { timeout: 60000 });
  } catch { timedOut = true; }

  if (timedOut) { await page.close(); return { timedOut: true }; }

  const { url } = await page.evaluate(() => window.__scResult);
  const shots = await page.evaluate(() => window.__shots);

  const r = await page.evaluate(async ({ url, expectBands, BAND }) => {
    const img = await new Promise((res) => { const i = new Image(); i.onload = () => res(i); i.src = url; });
    if (!img.width) return { broken: true };
    const c = document.createElement('canvas');
    c.width = img.width; c.height = img.height;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);

    let good = 0, missing = 0, wrong = 0;
    for (let i = 0; i < expectBands; i++) {
      const y = i * BAND + BAND / 2;
      if (y >= img.height) { missing++; continue; }
      const d = ctx.getImageData(Math.floor(img.width / 2), y, 1, 1).data;
      if (`${d[0]},${d[1]},${d[2]}` === `${i * 6},100,200`) good++; else wrong++;
    }
    // 진행률 위젯(흰 카드)이 결과물에 찍혔는지: 오른쪽 아래 영역의 흰 픽셀 행 수
    let widgetRows = 0;
    for (let y = 0; y < img.height; y += 5) {
      const d = ctx.getImageData(Math.min(img.width - 5, 1100), y, 1, 1).data;
      if (d[0] > 245 && d[1] > 245 && d[2] > 245) widgetRows++;
    }
    return { w: img.width, h: img.height, good, missing, wrong, widgetRows };
  }, { url, expectBands, BAND });

  await page.close();
  return { ...r, shots };
}

(async () => {
  const browser = await chromium.launch({ executablePath: CHROME_BIN });
  const ctx = await browser.newContext({ viewport: { width: VW, height: VH } });
  await ctx.exposeBinding('__shot', async ({ page: p }) => {
    const buf = await p.screenshot({ type: 'png' });
    return 'data:image/png;base64,' + buf.toString('base64');
  });

  const fmt = (r, n) => {
    if (r.timedOut) return '⏱  응답 없음(무한 대기)';
    if (r.broken) return '💥 깨진 이미지';
    const tag = r.good === n ? '✅' : '❌';
    return `${tag} ${String(r.w).padStart(4)}x${String(r.h).padStart(4)} · 캡처 ${String(r.shots).padStart(2)}장 · ` +
           `띠 ${r.good}/${n} 정확` + (r.missing ? `, ${r.missing} 누락(빈영역)` : '') +
           (r.wrong ? `, ${r.wrong} 어긋남` : '') + (r.widgetRows > 3 ? ` · 위젯오염 ${r.widgetRows}행` : '');
  };

  console.log('\n════ 원본 vs 새 버전 ════\n');
  for (const [name, html] of Object.entries(PAGES)) {
    console.log(`■ ${name}`);
    console.log('   원본 :', fmt(await run(ctx, OLD, html, 40), 40));
    console.log('   신규 :', fmt(await run(ctx, NEW, html, 40), 40));
    console.log('');
  }
  await browser.close();
})();
