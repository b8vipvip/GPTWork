const SETTINGS_RUNTIME_KEY = 'gptlockSettingsRuntimeInfo';
const UPDATE_STATUS_KEY = 'gptlockUiUpdateStatus';
const SETTINGS_REVISION = 'v0521-single-authority-1';

function getRuntimeState() {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type: 'GPTLOCK_GET_STATE' }, (response) => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else if (!response?.ok) reject(new Error(response?.error || 'Extension request failed'));
      else resolve(response.data);
    });
  });
}

let coreReconcileRunning = false;
async function reconcileDisplayedCoreVersion() {
  const coreNode = document.getElementById('updateCoreVersion');
  if (!coreNode || coreReconcileRunning) return;
  coreReconcileRunning = true;
  try {
    const state = await getRuntimeState();
    const nativeVersion = state?.nativeStatus?.connected ? state.nativeStatus.version : null;
    // Only the updater owns its status record; do not persist a version from this view.
    if (nativeVersion) coreNode.textContent = nativeVersion;
  } catch {
    // The options/update modules remain authoritative; version reconciliation is display-only.
  } finally {
    coreReconcileRunning = false;
  }
}

async function persistRuntimeFingerprint() {
  try {
    await chrome.storage.local.set({
      [SETTINGS_RUNTIME_KEY]: {
        schemaVersion: 2,
        extensionVersion: chrome.runtime.getManifest().version,
        extensionId: chrome.runtime.id,
        entrypoint: location.pathname.split('/').pop() || location.pathname,
        settingsRevision: SETTINGS_REVISION,
        documentUrl: location.href,
        recordedAt: new Date().toISOString(),
      },
    });
  } catch {
    // Diagnostics are best effort.
  }
}

// Ownership is explicit: master-ui-controller is the only settings-page master writer;
// feature-toggle-controller owns only per-tab Work/Model state.
void import('./master-ui-controller.js').catch(() => {});
void import('./model-availability-options.js').catch(() => {});
void persistRuntimeFingerprint();
void reconcileDisplayedCoreVersion();

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'local' && changes[UPDATE_STATUS_KEY]) {
    window.setTimeout(() => void reconcileDisplayedCoreVersion(), 0);
  }
});

window.addEventListener('pageshow', () => {
  void reconcileDisplayedCoreVersion();
});
