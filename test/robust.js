/* 실패 모드 검증: 무한히 자라는 페이지, 캡처 실패 */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const CONTENT = fs.readFileSync(path.join(__dirname, '..', 'smart-scroll-capture', 'content.js'), 'utf8');
const CHROME_BIN = '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';
const VW = 1280, VH = 800;

const bands = (n) => Array.from({ length: n }, (_, i) =>
  `<div class="band" style="background:rgb(${i * 6 % 256},100,200)">${i}</div>`).join('');
const BAND_CSS = `.band{height:100px;font:20px monospace;color:#fff}`;

// 바닥에 닿을 때마다 계속 늘어나는 페이지 (끝이 없다)
const ENDLESS = `<!doctype html><meta charset=utf-8><style>body{margin:0}${BAND_CSS}</style>
  <div id=c>${bands(20)}</div><script>
  let n=20; addEventListener('scroll',()=>{
    if(scrollY+innerHeight > document.body.scrollHeight-400){
      const f=document.createDocumentFragment();
      for(let i=n;i<n+20;i++){const d=document.createElement('div');
        d.className='band';d.style.background='rgb('+(i*6%256)+',100,200)';d.textContent=i;f.appendChild(d);}
      n+=20; document.getElementById('c').appendChild(f);
    }});<\/script>`;

const STATIC = `<!doctype html><meta charset=utf-8><style>body{margin:0}${BAND_CSS}</style>${bands(40)}`;

// failAt: 해당 순번의 캡처를 실패(null)시킨다
const mock = (failAt) => `
window.__scListeners = []; window.__scResult = null; window.__shots = 0;
window.chrome = { runtime: { lastError: undefined,
  onMessage: { addListener: (fn) => window.__scListeners.push(fn) },
  sendMessage: (msg, cb) => {
    if (msg.action === 'captureVisible') {
      window.__shots++;
      if (${failAt} && window.__shots === ${failAt}) { cb({ dataUrl: null }); return; }
      window.__shot().then((d) => cb({ dataUrl: d }));
    } else if (msg.action === 'downloadFile') { window.__scResult = { url: msg.url }; cb({ success: true }); }
  } } };
window.__scStart = () =>
  window.__scListeners.forEach((fn) => fn({ action: 'startCapture', mode: 'full', hideSticky: true }, {}, () => {}));
`;

async function run(ctx, name, html, { failAt = 0, timeout = 240000, check }) {
  const page = await ctx.newPage();
  await page.setContent(html);
  await page.waitForTimeout(150);
  await page.evaluate(mock(failAt));
  await page.evaluate(CONTENT);
  const t0 = Date.now();
  await page.evaluate('window.__scStart()');

  let timedOut = false;
  try { await page.waitForFunction('window.__scResult !== null', null, { timeout }); }
  catch { timedOut = true; }
  if (timedOut) { console.log(`❌ ${name.padEnd(28)} 응답 없음 (${Math.round((Date.now()-t0)/1000)}초)`); await page.close(); return false; }

  const { url } = await page.evaluate(() => window.__scResult);
  const shots = await page.evaluate(() => window.__shots);
  const status = await page.evaluate(() => {
    const w = document.getElementById('sc-progress-widget-9f2a');
    return w ? w.querySelector('[data-sc="msg"]').textContent : '(위젯 없음)';
  });
  const img = await page.evaluate(async (u) => {
    const i = await new Promise((res) => { const x = new Image(); x.onload = () => res(x); x.onerror = () => res({width:0,height:0}); x.src = u; });
    return { w: i.width, h: i.height };
  }, url);

  const secs = Math.round((Date.now() - t0) / 1000);
  const ok = check({ img, shots, status });
  console.log(`${ok ? '✅' : '❌'} ${name.padEnd(28)} ${img.w}x${img.h} · ${shots}장 · ${secs}초\n     상태: ${status}`);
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

  console.log('\n── 실패 모드 ────────────────────────────────────────────\n');
  let pass = 0, total = 0;

  total++;
  if (await run(ctx, 'D. 끝없이 자라는 페이지', ENDLESS, {
    // 40,000px 안전장치에서 멈추고, 그 사실을 사용자에게 알려야 한다
    check: ({ img, status }) => img.h > 0 && img.h <= 40800 && /까지만 캡처/.test(status),
  })) pass++;

  total++;
  if (await run(ctx, 'E. 캡처 3번째 실패', STATIC, {
    failAt: 3, timeout: 120000,
    // 멈추지 않고 끝내되, 실패했다는 사실을 숨기지 않아야 한다
    check: ({ img, status }) => img.h === 4000 && /실패/.test(status),
  })) pass++;

  console.log(`\n결과: ${pass}/${total} 통과\n`);
  await browser.close();
  process.exit(pass === total ? 0 : 1);
})();
