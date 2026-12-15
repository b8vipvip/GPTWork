const helpButton = document.getElementById('help');
const message = document.getElementById('message');

helpButton?.addEventListener('click', async () => {
  try {
    const url = chrome.runtime.getURL('help.html');
    await chrome.tabs.create({ url });
    window.close();
  } catch {
    if (message) message.textContent = '无法打开帮助，请重试。';
  }
});
