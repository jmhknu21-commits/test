async function triggerCapture(mode) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;

  const hideSticky = document.getElementById('hideStickyOpt').checked;

  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    await chrome.tabs.sendMessage(tab.id, { action: 'startCapture', mode, hideSticky });
    window.close();
  } catch (err) {
    // chrome://, 웹스토어 등 주입이 금지된 페이지
    const el = document.getElementById('err');
    el.textContent = '이 페이지에서는 캡처할 수 없습니다. (' + err.message + ')';
    el.style.display = 'block';
  }
}

document.getElementById('captureBtn').addEventListener('click', () => triggerCapture('full'));
document.getElementById('areaCaptureBtn').addEventListener('click', () => triggerCapture('area'));
