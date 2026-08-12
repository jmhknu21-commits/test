if (typeof window.scrollCaptureInjected === 'undefined') {
  window.scrollCaptureInjected = true;
  window.hiddenElementsLog = [];

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.action === "startCapture") {
      if (message.mode === "area") {
        startAreaDragSelection(message.hideSticky);
      } else {
        runFullPageCapture(message.hideSticky);
      }
    }
  });

  function startAreaDragSelection(hideSticky) {
    const overlay = document.createElement('div');
    overlay.id = 'scroll-capture-overlay';
    overlay.style.cssText = 'position:absolute;top:0;left:0;width:' + Math.max(document.documentElement.scrollWidth, window.innerWidth) + 'px;height:' + Math.max(document.documentElement.scrollHeight, window.innerHeight) + 'px;background:rgba(0,0,0,0.2);z-index:999999998;cursor:crosshair;user-select:none;';

    const banner = document.createElement('div');
    banner.style.cssText = 'position:fixed;top:20px;left:50%;transform:translateX(-50%);background:rgba(15,23,42,0.95);color:#ffffff;padding:12px 24px;border-radius:30px;font-size:13px;font-weight:600;pointer-events:none;z-index:999999999;';
    banner.innerHTML = '<span>📸</span> <span>드래그하여 캡처할 영역을 지정하세요 (ESC: 취소)</span>';
    overlay.appendChild(banner);
    document.body.appendChild(overlay);

    let isDragging = false;
    let startX = 0, startY = 0;
    let clientX = 0, clientY = 0;
    let selectionBox = null;
    let scrollInterval = null;
    let selectionRect = null;

    function updateBox() {
      if (!isDragging || !selectionBox) return;
      const scrollY = window.pageYOffset || window.scrollY || document.documentElement.scrollTop;
      const scrollX = window.pageXOffset || window.scrollX || document.documentElement.scrollLeft;
      const currentPageX = clientX + scrollX;
      const currentPageY = clientY + scrollY;

      const left = Math.min(startX, currentPageX);
      const top = Math.min(startY, currentPageY);
      const width = Math.abs(startX - currentPageX);
      const height = Math.abs(startY - currentPageY);

      selectionBox.style.left = left + 'px';
      selectionBox.style.top = top + 'px';
      selectionBox.style.width = width + 'px';
      selectionBox.style.height = height + 'px';

      selectionRect = { x: left, y: top, width: width, height: height };
    }

    function autoScrollTick() {
      if (!isDragging) return;
      const vh = window.innerHeight;
      const vw = window.innerWidth;
      let scrolled = false;

      if (clientY > vh - 60) {
        const speed = Math.min(25, (60 - (vh - clientY)) / 1.8);
        window.scrollBy(0, speed);
        scrolled = true;
      } else if (clientY < 60) {
        const speed = Math.min(25, (60 - clientY) / 1.8);
        window.scrollBy(0, -speed);
        scrolled = true;
      }

      if (clientX > vw - 60) {
        const speed = Math.min(25, (60 - (vw - clientX)) / 1.8);
        window.scrollBy(speed, 0);
        scrolled = true;
      } else if (clientX < 60) {
        const speed = Math.min(25, (60 - clientX) / 1.8);
        window.scrollBy(-speed, 0);
        scrolled = true;
      }

      if (scrolled) {
        updateBox();
      }
    }

    const onMouseDown = (e) => {
      if (e.button !== 0) return;
      isDragging = true;

      startX = e.pageX;
      startY = e.pageY;
      clientX = e.clientX;
      clientY = e.clientY;

      selectionBox = document.createElement('div');
      selectionBox.style.cssText = 'position:absolute;border:2px dashed #4f46e5;background:rgba(79,70,229,0.1);pointer-events:none;z-index:999999999;box-shadow:0 0 0 9999px rgba(0,0,0,0.4);';
      selectionBox.style.left = startX + 'px';
      selectionBox.style.top = startY + 'px';
      selectionBox.style.width = '0px';
      selectionBox.style.height = '0px';
      document.body.appendChild(selectionBox);

      scrollInterval = setInterval(autoScrollTick, 16);
    };

    const onMouseMove = (e) => {
      clientX = e.clientX;
      clientY = e.clientY;
      updateBox();
    };

    const onMouseUp = (e) => {
      if (!isDragging) return;
      isDragging = false;
      clearInterval(scrollInterval);

      cleanup();

      if (selectionRect && selectionRect.width > 10 && selectionRect.height > 10) {
        runFullPageCapture(hideSticky, selectionRect);
      }
    };

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        cleanup();
      }
    };

    function cleanup() {
      overlay.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      document.removeEventListener('keydown', onKeyDown);

      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      if (selectionBox && selectionBox.parentNode) selectionBox.parentNode.removeChild(selectionBox);
    }

    overlay.addEventListener('mousedown', onMouseDown);
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    document.addEventListener('keydown', onKeyDown);
  }

  async function runFullPageCapture(hideSticky, selectionRect = null) {
    const isAreaMode = !!selectionRect;

    const originalScrollY = window.pageYOffset || window.scrollY || document.documentElement.scrollTop;
    const originalScrollX = window.pageXOffset || window.scrollX || document.documentElement.scrollLeft;

    document.documentElement.style.overflowY = 'hidden';
    document.body.style.overflowY = 'hidden';

    const totalHeight = Math.max(
      document.documentElement.scrollHeight,
      document.body.scrollHeight,
      document.documentElement.offsetHeight
    );
    const viewportHeight = window.innerHeight;
    const viewportWidth = window.innerWidth;
    const devicePixelRatio = window.devicePixelRatio || 1;
    const pageTitle = document.title;

    const progressWidget = document.createElement('div');
    progressWidget.style.cssText = 'position:fixed;bottom:20px;right:20px;width:300px;background:#ffffff;border:1px solid #e5e7eb;border-radius:16px;padding:18px;z-index:999999999;color:#1f2937;';
    progressWidget.innerHTML = '<div id="sc-percent">0%</div><div id="sc-status">계산 중...</div><div><div id="sc-bar" style="width:0%;height:6px;background:#4f46e5;"></div></div>';
    document.body.appendChild(progressWidget);

    const updateWidget = (percent, text) => {
      const pText = document.getElementById('sc-percent');
      const sText = document.getElementById('sc-status');
      const bar = document.getElementById('sc-bar');
      if (pText) pText.innerText = percent + "%";
      if (sText) sText.innerText = text;
      if (bar) bar.style.width = percent + "%";
    };

    if (hideSticky) {
      const allElements = document.getElementsByTagName('*');
      for (let i = 0; i < allElements.length; i++) {
        const el = allElements[i];
        const style = window.getComputedStyle(el);
        if (style.position === 'fixed' || style.position === 'sticky') {
          window.hiddenElementsLog.push({
            element: el,
            originalOpacity: el.style.opacity,
            originalVisibility: el.style.visibility
          });
          el.style.opacity = '0';
          el.style.pointerEvents = 'none';
        }
      }
    }

    let startY = isAreaMode ? selectionRect.y : 0;
    let endY = isAreaMode ? (selectionRect.y + selectionRect.height) : totalHeight;
    let currentScroll = Math.max(0, Math.floor(startY));

    const captures = [];
    updateWidget(5, "스크롤 스냅샷 캡처 중...");

    try {
      while (currentScroll < endY) {
        window.scrollTo(0, currentScroll);
        await new Promise(resolve => setTimeout(resolve, 350));
        const actualY = window.pageYOffset || window.scrollY || document.documentElement.scrollTop;

        const captureResponse = await new Promise((resolve) => {
          chrome.runtime.sendMessage({ action: "captureVisible" }, (res) => {
            resolve(res ? res.dataUrl : null);
          });
        });

        if (captureResponse) {
          captures.push({ y: actualY, dataUrl: captureResponse });
        }

        const prevScroll = currentScroll;
        currentScroll += viewportHeight;

        if (currentScroll >= endY && prevScroll < endY - viewportHeight) {
          currentScroll = endY - viewportHeight;
          if (currentScroll < 0) currentScroll = 0;
        }

        const percent = Math.min(Math.round(((currentScroll - startY) / (endY - startY)) * 100), 92);
        updateWidget(percent, "웹페이지 스크롤 캡처 수집 중... (" + percent + "%)");

        if (totalHeight <= viewportHeight) break;
        if (prevScroll === currentScroll) break;
      }

      updateWidget(95, "캡처 조각들을 고화질로 병합하는 중...");

      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');

      if (isAreaMode) {
        canvas.width = selectionRect.width * devicePixelRatio;
        canvas.height = selectionRect.height * devicePixelRatio;
      } else {
        canvas.width = viewportWidth * devicePixelRatio;
        canvas.height = totalHeight * devicePixelRatio;
      }

      for (let i = 0; i < captures.length; i++) {
        const cap = captures[i];
        const img = new Image();

        await new Promise((resolve) => {
          img.onload = () => {
            if (isAreaMode) {
              const currentScrollPos = cap.y;
              const intersectTop = Math.max(currentScrollPos, startY);
              const intersectBottom = Math.min(currentScrollPos + viewportHeight, endY);

              if (intersectTop < intersectBottom) {
                const sx = selectionRect.x * devicePixelRatio;
                const sy = (intersectTop - currentScrollPos) * devicePixelRatio;
                const sw = selectionRect.width * devicePixelRatio;
                const sh = (intersectBottom - intersectTop) * devicePixelRatio;

                const dx = 0;
                const dy = (intersectTop - startY) * devicePixelRatio;
                const dw = sw;
                const dh = sh + 1;

                ctx.drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh);
              }
            } else {
              const dy = Math.round(cap.y * devicePixelRatio);
              const dHeight = Math.ceil(img.height) + 1;
              ctx.drawImage(img, 0, 0, img.width, img.height, 0, dy, canvas.width, dHeight);
            }
            resolve();
          };
          img.src = cap.dataUrl;
        });
      }

      updateWidget(98, "캡처 결과물 파일 변환 중...");

      const finalDataUrl = canvas.toDataURL('image/png');
      const safeTitle = pageTitle.replace(/[^a-zA-Z0-9가-힣]/g, "_");
      const modeSuffix = isAreaMode ? "_area_capture" : "_full_capture";
      const filename = safeTitle + modeSuffix + ".png";

      updateWidget(99, "다운로드 저장 창 실행 중...");

      await new Promise((resolve) => {
        chrome.runtime.sendMessage({
          action: "downloadFile",
          url: finalDataUrl,
          filename: filename
        }, (res) => { resolve(); });
      });

      updateWidget(100, "완료!");

    } catch (err) {
      console.error(err);
      updateWidget(100, "에러 발생! 작업을 중단합니다.");
    } finally {
      if (hideSticky && window.hiddenElementsLog) {
        window.hiddenElementsLog.forEach(item => {
          item.element.style.opacity = item.originalOpacity;
          item.element.style.pointerEvents = 'auto';
        });
        window.hiddenElementsLog = [];
      }

      document.documentElement.style.overflowY = '';
      document.body.style.overflowY = '';
      window.scrollTo(originalScrollX, originalScrollY);

      setTimeout(() => {
        if (progressWidget.parentNode) progressWidget.parentNode.removeChild(progressWidget);
      }, 1800);
    }
  }
}
