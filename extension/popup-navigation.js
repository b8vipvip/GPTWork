const checkUpdateButton = document.getElementById('checkUpdate');

checkUpdateButton?.addEventListener('click', async (event) => {
  event.preventDefault();
  event.stopImmediatePropagation();
  try {
    const url = chrome.runtime.getURL('update.html?check=1');
    await chrome.tabs.create({ url });
    window.close();
  } catch {
    const message = document.getElementById('message');
    if (message) message.textContent = '无法打开版本更新中心，请重试。';
  }
}, { capture: true });

const debugToolsButton = document.getElementById('debugTools');
debugToolsButton?.addEventListener('click', (event) => {
  event.preventDefault();
  event.stopImmediatePropagation();
  const url = chrome.runtime.getURL('debug-tools.html');
  void chrome.tabs.create({ url }).then(() => window.close());
}, { capture: true });
