/* 서비스 워커
 * captureVisibleTab 은 초당 약 2회로 제한된다(MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND).
 * 초과하면 lastError 와 함께 undefined 가 오는데, 이를 확인하지 않으면
 * 캡처 조각이 조용히 누락되어 결과물에 빈 줄이 생긴다.
 */

function captureOnce(windowId) {
  return new Promise((resolve) => {
    chrome.tabs.captureVisibleTab(windowId, { format: 'png' }, (dataUrl) => {
      if (chrome.runtime.lastError || !dataUrl) {
        resolve({ error: chrome.runtime.lastError?.message || 'empty result' });
      } else {
        resolve({ dataUrl });
      }
    });
  });
}

async function captureWithRetry(windowId, attempts = 4) {
  let last = null;
  for (let i = 0; i < attempts; i++) {
    const res = await captureOnce(windowId);
    if (res.dataUrl) return res;
    last = res;
    // 레이트 리밋이면 잠시 쉬었다 재시도 (600ms, 1200ms, 1800ms)
    await new Promise((r) => setTimeout(r, 600 * (i + 1)));
  }
  return last;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'captureVisible') {
    const windowId = sender.tab ? sender.tab.windowId : null;
    captureWithRetry(windowId).then(sendResponse);
    return true;
  }

  if (message.action === 'downloadFile') {
    chrome.downloads.download(
      { url: message.url, filename: message.filename, saveAs: true },
      (id) => {
        if (chrome.runtime.lastError || id === undefined) {
          sendResponse({ success: false, error: chrome.runtime.lastError?.message });
        } else {
          sendResponse({ success: true, id });
        }
      }
    );
    return true;
  }
});
