/* 스마트 스크롤 캡처 - content script
 *
 * 핵심 설계
 *  1. window 가 아니라 "실제로 스크롤되는 요소"를 찾아서 그것을 스크롤한다.
 *     (Gmail/Notion 등은 body 가 아니라 내부 div 가 스크롤된다)
 *  2. 종료 조건은 "높이 변화"가 아니라 "scrollTop 이 더 이상 전진하지 않음"이다.
 *     정적 페이지와 무한 스크롤 모두에서 안전하다.
 *  3. 캡처 좌표는 전부 "스크롤 요소의 콘텐츠 좌표계"로 통일한다.
 */
if (!window.__smartScrollCaptureLoaded) {
  window.__smartScrollCaptureLoaded = true;

  const WIDGET_ID = 'sc-progress-widget-9f2a';
  const OVERLAY_ID = 'sc-overlay-9f2a';
  const STYLE_ID = 'sc-style-9f2a';

  const CAPTURE_INTERVAL = 600;   // captureVisibleTab 은 초당 2회 제한 → 500ms 초과 필요
  const SETTLE_EXTRA = 500;       // 하단 도달 후 지연 로딩 대기
  const MAX_ITERATIONS = 400;     // 무한 스크롤 안전장치
  const MAX_CONTENT_H = 40000;    // 끝없이 자라는 페이지에서 멈출 지점(CSS px)
  const MAX_CANVAS_DIM = 32767;   // Chrome 캔버스 한 변 한계(보수적)
  const MAX_CANVAS_AREA = 2.6e8;  // Chrome 캔버스 총 픽셀 한계(보수적)

  let running = false;
  let selecting = false;

  chrome.runtime.onMessage.addListener((message) => {
    if (!message || message.action !== 'startCapture') return;
    if (running || selecting) return;          // 중복 실행 차단
    if (message.mode === 'area') {
      startAreaSelection(!!message.hideSticky);
    } else {
      runCapture(!!message.hideSticky, null);
    }
  });

  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const isOwnNode = (el) =>
    el.id === WIDGET_ID || el.id === OVERLAY_ID || el.id === STYLE_ID ||
    el.closest('#' + OVERLAY_ID) !== null;

  // scroll-behavior:smooth 가 켜져 있으면 scrollTop 설정이 즉시 반영되지 않는다.
  // 스크롤러 탐지(isScrollable)까지 오판하므로 무엇보다 먼저 무력화해야 한다.
  function ensureAutoScroll() {
    if (document.getElementById(STYLE_ID)) return;
    const s = document.createElement('style');
    s.id = STYLE_ID;
    s.textContent = '*{scroll-behavior:auto !important;}';
    (document.head || document.documentElement).appendChild(s);
  }

  function releaseAutoScroll() {
    const s = document.getElementById(STYLE_ID);
    if (s) s.remove();
  }

  // 스타일 적용이 화면에 반영된 뒤에 촬영하도록 한 프레임 넘긴다.
  const nextFrame = () =>
    new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

  /* ---------------------------------------------------------------
   * 스크롤 요소 탐지
   * ------------------------------------------------------------- */

  // scrollTop 을 실제로 움직여 보고 되돌린다. 계산만으로는 판별할 수 없다.
  function isScrollable(el) {
    if (!el) return false;
    if (el.scrollHeight - el.clientHeight <= 4) return false;
    const start = el.scrollTop;
    const probe = start > 0 ? start - 1 : start + 1;
    el.scrollTop = probe;
    const moved = el.scrollTop !== start;
    el.scrollTop = start;
    return moved;
  }

  function findScroller() {
    const root = document.scrollingElement || document.documentElement;

    // 일반 페이지는 여기서 끝난다.
    if (isScrollable(root)) return root;

    // SPA: 뷰포트를 가장 많이 차지하는 스크롤 가능 요소를 고른다.
    // (사이드바 같은 작은 스크롤 영역이 아니라 본문 영역을 잡기 위함)
    let best = null;
    let bestScore = 0;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    for (const el of document.querySelectorAll('*')) {
      if (el.scrollHeight - el.clientHeight <= 4) continue;   // 싼 검사 먼저
      const oy = getComputedStyle(el).overflowY;
      if (oy !== 'auto' && oy !== 'scroll' && oy !== 'overlay') continue;
      if (!isScrollable(el)) continue;

      const r = el.getBoundingClientRect();
      const visW = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
      const visH = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
      const score = visW * visH;
      if (score > bestScore) {
        bestScore = score;
        best = el;
      }
    }
    return best || root;
  }

  // 스크롤 요소의 좌표/크기를 매번 다시 잰다 (동적 로딩 대응)
  function metrics(scroller) {
    const isRoot =
      scroller === document.scrollingElement ||
      scroller === document.documentElement ||
      scroller === document.body;

    const rect = isRoot ? null : scroller.getBoundingClientRect();
    const viewW = scroller.clientWidth;
    const viewH = scroller.clientHeight;

    return {
      isRoot,
      viewTop: isRoot ? 0 : rect.top,
      viewLeft: isRoot ? 0 : rect.left,
      viewW,
      viewH,
      contentH: scroller.scrollHeight,
      maxScroll: Math.max(0, scroller.scrollHeight - viewH),
    };
  }

  /* ---------------------------------------------------------------
   * 영역 선택 (드래그)
   *   오버레이를 position:fixed 로 만들어 중첩 스크롤러에서도 동작하게 한다.
   *   선택 좌표는 "스크롤 요소의 콘텐츠 좌표"로 기록한다.
   * ------------------------------------------------------------- */
  function startAreaSelection(hideSticky) {
    selecting = true;
    ensureAutoScroll();                    // 탐지보다 먼저
    const scroller = findScroller();

    const overlay = document.createElement('div');
    overlay.id = OVERLAY_ID;
    overlay.style.cssText =
      'position:fixed;inset:0;background:rgba(0,0,0,0.2);z-index:2147483646;' +
      'cursor:crosshair;user-select:none;';

    const banner = document.createElement('div');
    banner.style.cssText =
      'position:fixed;top:20px;left:50%;transform:translateX(-50%);' +
      'background:rgba(15,23,42,0.95);color:#fff;padding:12px 24px;border-radius:30px;' +
      'font:600 13px sans-serif;pointer-events:none;z-index:2147483647;';
    banner.textContent = '📸 드래그하여 캡처할 영역을 지정하세요 (ESC: 취소)';

    const box = document.createElement('div');
    box.style.cssText =
      'position:fixed;border:2px dashed #4f46e5;background:rgba(79,70,229,0.1);' +
      'pointer-events:none;z-index:2147483647;display:none;' +
      'box-shadow:0 0 0 9999px rgba(0,0,0,0.4);';

    overlay.appendChild(banner);
    overlay.appendChild(box);
    document.body.appendChild(overlay);

    let dragging = false;
    let anchor = null;      // 드래그 시작점 (콘텐츠 좌표)
    let cx = 0, cy = 0;     // 현재 마우스 (뷰포트 좌표)
    let timer = null;
    let result = null;

    const toContent = (clientX, clientY) => {
      const m = metrics(scroller);
      return {
        x: clientX - m.viewLeft + scroller.scrollLeft,
        y: clientY - m.viewTop + scroller.scrollTop,
      };
    };

    function redraw() {
      if (!dragging) return;
      const m = metrics(scroller);
      const cur = toContent(cx, cy);

      const x = Math.min(anchor.x, cur.x);
      const y = Math.min(anchor.y, cur.y);
      const w = Math.abs(anchor.x - cur.x);
      const h = Math.abs(anchor.y - cur.y);
      result = { x, y, width: w, height: h };

      // 콘텐츠 좌표 → 화면 좌표로 되돌려서 박스를 그린다
      box.style.display = 'block';
      box.style.left = (x - scroller.scrollLeft + m.viewLeft) + 'px';
      box.style.top = (y - scroller.scrollTop + m.viewTop) + 'px';
      box.style.width = w + 'px';
      box.style.height = h + 'px';
    }

    function autoScroll() {
      if (!dragging) return;
      const m = metrics(scroller);
      const top = m.viewTop;
      const bottom = m.viewTop + m.viewH;
      let dy = 0;
      if (cy > bottom - 60) dy = Math.min(25, (60 - (bottom - cy)) / 1.8);
      else if (cy < top + 60) dy = -Math.min(25, (60 - (cy - top)) / 1.8);
      if (dy !== 0) {
        scroller.scrollTop += dy;
        redraw();
      }
    }

    const onDown = (e) => {
      if (e.button !== 0) return;
      dragging = true;
      cx = e.clientX; cy = e.clientY;
      anchor = toContent(cx, cy);
      timer = setInterval(autoScroll, 16);
    };
    const onMove = (e) => { cx = e.clientX; cy = e.clientY; redraw(); };
    const onUp = () => {
      if (!dragging) return;
      dragging = false;
      clearInterval(timer);
      const rect = result;
      teardown();
      if (rect && rect.width > 10 && rect.height > 10) {
        runCapture(hideSticky, rect);
      }
    };
    const onKey = (e) => { if (e.key === 'Escape') { clearInterval(timer); teardown(); } };

    function teardown() {
      overlay.removeEventListener('mousedown', onDown);
      window.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('mouseup', onUp, true);
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      releaseAutoScroll();                 // 캡처로 이어지면 runCapture 가 다시 건다
      selecting = false;
    }

    overlay.addEventListener('mousedown', onDown);
    window.addEventListener('mousemove', onMove, true);
    window.addEventListener('mouseup', onUp, true);
    document.addEventListener('keydown', onKey, true);
  }

  /* ---------------------------------------------------------------
   * 캡처 본체
   * ------------------------------------------------------------- */
  async function runCapture(hideSticky, area) {
    running = true;

    // 반드시 findScroller() 보다 먼저. smooth 가 켜져 있으면 스크롤 가능 여부
    // 자체를 오판해서 엉뚱한 요소(보통 <html>)를 잡는다.
    ensureAutoScroll();

    const scroller = findScroller();
    const dpr = window.devicePixelRatio || 1;
    const originalScrollTop = scroller.scrollTop;
    const originalScrollLeft = scroller.scrollLeft;

    const widget = createWidget();
    const hidden = [];

    try {
      let m = metrics(scroller);
      if (m.viewH <= 0) throw new Error('스크롤 영역을 찾지 못했습니다.');

      const from = area ? Math.max(0, area.y) : 0;
      const to = area ? area.y + area.height : Infinity;

      const shots = [];
      let target = Math.min(from, m.maxScroll);
      let lastY = -1;
      let stagnant = 0;
      let failed = 0;
      let truncated = 0;

      setWidget(widget, 3, '스크롤 영역 분석 완료. 캡처 시작...');

      for (let i = 0; i < MAX_ITERATIONS; i++) {
        scroller.scrollTop = target;
        await wait(CAPTURE_INTERVAL);

        if (hideSticky) hideFixed(hidden);

        const y = scroller.scrollTop;
        m = metrics(scroller);

        const dataUrl = await captureViewport(widget);
        // 스크롤 중 레이아웃이 변하는 페이지(예: 줄어드는 헤더)가 있으므로
        // 조각마다 그 시점의 기하 정보를 함께 보관한다. 마지막 값을 전부에
        // 적용하면 초반 조각이 어긋난다.
        if (dataUrl) shots.push({ y, dataUrl, viewTop: m.viewTop, viewLeft: m.viewLeft,
                                  viewW: m.viewW, viewH: m.viewH });
        else failed++;

        const covered = y + m.viewH;
        const denom = area ? area.height : Math.max(1, m.contentH);
        const done = area ? covered - from : covered;
        setWidget(widget, Math.min(90, Math.round((done / denom) * 90)),
          `캡처 중… ${shots.length}장`);

        if (covered >= to - 1) break;                 // 영역 모드 완료
        if (!area && covered >= MAX_CONTENT_H) {      // 끝없이 자라는 페이지
          truncated = Math.round(covered);
          break;
        }
        if (y >= m.maxScroll - 1) {                   // 바닥 도달
          await wait(SETTLE_EXTRA);                   // 지연 로딩 기회
          const m2 = metrics(scroller);
          if (m2.maxScroll <= m.maxScroll + 4) break; // 더 안 늘어나면 종료
          m = m2;
        }
        if (y <= lastY) {                             // 전진 실패
          if (++stagnant >= 2) break;
        } else {
          stagnant = 0;
        }
        lastY = y;
        target = Math.min(y + m.viewH, m.maxScroll);
      }

      if (!shots.length) throw new Error('캡처된 이미지가 없습니다.');

      setWidget(widget, 93, '이미지 병합 중...');
      const final = metrics(scroller);
      // 도중에 끊었으면 캔버스도 실제 캡처한 범위까지만 만든다
      if (truncated) final.contentH = Math.min(final.contentH, truncated);
      const dataUrl = await stitch(shots, area, final, dpr, widget);

      setWidget(widget, 98, '저장 중...');
      await download(dataUrl, area);
      const notes = [];
      if (failed) notes.push(`${failed}장 실패 — 일부 구간이 비어 있을 수 있습니다`);
      if (truncated) notes.push(`너무 길어 ${truncated.toLocaleString()}px 까지만 캡처했습니다`);
      setWidget(widget, 100,
        notes.length ? `완료 (${shots.length}장) · ${notes.join(' / ')}`
                     : `완료! ${shots.length}장을 병합했습니다. 🎉`,
        notes.length > 0);
    } catch (err) {
      console.error('[스마트 스크롤 캡처]', err);
      setWidget(widget, 100, '오류: ' + err.message, true);
    } finally {
      restoreFixed(hidden);
      releaseAutoScroll();
      scroller.scrollTop = originalScrollTop;
      scroller.scrollLeft = originalScrollLeft;
      running = false;
      setTimeout(() => widget.remove(), 2500);
    }
  }

  /* ---------------------------------------------------------------
   * 조각 병합
   * ------------------------------------------------------------- */
  async function stitch(shots, area, m, dpr, widget) {
    const cssW = area ? area.width : Math.max(...shots.map((s) => s.viewW));
    const cssH = area ? area.height : m.contentH;

    // 캔버스 한계를 넘으면 조용히 빈 이미지가 되므로 미리 축소한다.
    let scale = dpr;
    const fit = () => {
      const w = cssW * scale, h = cssH * scale;
      return w <= MAX_CANVAS_DIM && h <= MAX_CANVAS_DIM && w * h <= MAX_CANVAS_AREA;
    };
    while (scale > 0.1 && !fit()) scale *= 0.8;
    if (!fit()) throw new Error('페이지가 너무 길어 하나의 이미지로 만들 수 없습니다.');

    const canvas = document.createElement('canvas');
    canvas.width = Math.round(cssW * scale);
    canvas.height = Math.round(cssH * scale);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    for (let i = 0; i < shots.length; i++) {
      const shot = shots[i];
      const img = await loadImage(shot.dataUrl);
      if (!img) continue;

      // 스크린샷은 뷰포트 전체다. 실제 픽셀/CSS 픽셀 비율을 직접 구한다.
      const k = img.width / window.innerWidth;

      // 기하 정보는 이 조각을 찍던 시점의 것을 쓴다 (m 은 캔버스 크기 산정용)
      const top = area ? Math.max(shot.y, area.y) : shot.y;
      const bottom = area ? Math.min(shot.y + shot.viewH, area.y + area.height)
                          : shot.y + shot.viewH;
      if (top >= bottom) continue;

      const sx = (shot.viewLeft + (area ? area.x : 0)) * k;
      const sy = (shot.viewTop + (top - shot.y)) * k;
      const sw = (area ? area.width : shot.viewW) * k;
      const sh = (bottom - top) * k;

      const dx = 0;
      const dy = (top - (area ? area.y : 0)) * scale;
      const dw = (area ? area.width : shot.viewW) * scale;
      const dh = (bottom - top) * scale;

      ctx.drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh);
      setWidget(widget, 93 + Math.round((i / shots.length) * 5), '이미지 병합 중...');
    }

    return canvas.toDataURL('image/png');
  }

  function loadImage(src) {
    return new Promise((resolve) => {
      const img = new Image();
      const done = (v) => resolve(v);
      img.onload = () => done(img);
      img.onerror = () => done(null);          // 무한 대기 방지
      setTimeout(() => done(null), 10000);     // 타임아웃 방어
      img.src = src;
    });
  }

  /* ---------------------------------------------------------------
   * 배경 스크립트 통신
   * ------------------------------------------------------------- */
  async function captureViewport(widget) {
    // 진행률 위젯이 스크린샷에 찍히지 않도록 잠깐 감춘다.
    // 감춘 것이 실제로 화면에 반영된 뒤에 촬영해야 한다.
    widget.style.visibility = 'hidden';
    await nextFrame();
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ action: 'captureVisible' }, (res) => {
        widget.style.visibility = 'visible';
        if (chrome.runtime.lastError || !res || !res.dataUrl) {
          console.warn('[캡처 실패]', chrome.runtime.lastError || res);
          resolve(null);
        } else {
          resolve(res.dataUrl);
        }
      });
    });
  }

  async function download(dataUrl, area) {
    const title = (document.title || 'capture').replace(/[^a-zA-Z0-9가-힣]+/g, '_').slice(0, 60);
    const filename = `${title || 'capture'}${area ? '_area' : '_full'}_${Date.now()}.png`;

    const ok = await new Promise((resolve) => {
      chrome.runtime.sendMessage({ action: 'downloadFile', url: dataUrl, filename }, (res) => {
        resolve(!chrome.runtime.lastError && res && res.success);
      });
    });

    if (!ok) {
      // downloads API 실패 시 앵커 클릭으로 대체
      const a = document.createElement('a');
      a.href = dataUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
  }

  /* ---------------------------------------------------------------
   * fixed / sticky 요소 숨김
   * ------------------------------------------------------------- */
  function hideFixed(store) {
    const all = document.querySelectorAll('*');
    if (all.length > 6000 && store.length) return;   // 초대형 DOM 은 1회만
    for (const el of all) {
      if (el.__scHidden || isOwnNode(el)) continue;
      const pos = getComputedStyle(el).position;
      if (pos !== 'fixed' && pos !== 'sticky') continue;
      el.__scHidden = true;
      store.push({ el, opacity: el.style.opacity, pointerEvents: el.style.pointerEvents });
      el.style.setProperty('opacity', '0', 'important');
      el.style.pointerEvents = 'none';
    }
  }

  function restoreFixed(store) {
    for (const s of store) {
      s.el.style.opacity = s.opacity;                // 원래 값 그대로 복원
      s.el.style.pointerEvents = s.pointerEvents;
      delete s.el.__scHidden;
    }
    store.length = 0;
  }

  /* ---------------------------------------------------------------
   * 진행률 위젯
   * ------------------------------------------------------------- */
  function createWidget() {
    const w = document.createElement('div');
    w.id = WIDGET_ID;
    w.style.cssText =
      'position:fixed;bottom:20px;right:20px;width:300px;background:#fff;' +
      'border:1px solid #e5e7eb;border-radius:16px;box-shadow:0 10px 30px rgba(0,0,0,.15);' +
      'padding:18px;z-index:2147483647;font:13px -apple-system,BlinkMacSystemFont,sans-serif;' +
      'color:#1f2937;';
    w.innerHTML =
      '<div style="display:flex;justify-content:space-between;margin-bottom:10px;font-weight:700">' +
      '<span>📸 스크롤 캡처</span><span data-sc="pct" style="color:#4f46e5">0%</span></div>' +
      '<div data-sc="msg" style="font-size:11px;color:#6b7280;margin-bottom:8px">준비 중...</div>' +
      '<div style="height:6px;background:#e5e7eb;border-radius:4px;overflow:hidden">' +
      '<div data-sc="bar" style="width:0;height:100%;background:#4f46e5;transition:width .15s"></div></div>';
    document.body.appendChild(w);
    return w;
  }

  function setWidget(w, pct, msg, isError) {
    const q = (n) => w.querySelector(`[data-sc="${n}"]`);
    q('pct').textContent = pct + '%';
    q('msg').textContent = msg;
    q('bar').style.width = pct + '%';
    if (isError) q('bar').style.background = '#ef4444';
  }
}
