/**
 * service-worker.js - Background Service Worker
 *
 * 只負責安裝/更新時的設定初始化；執行期間 Popup 與 Content Script 直接溝通，
 * 不經過這裡。
 */

importScripts('/shared/defaults.js'); // NF_DUAL_SUB_DEFAULTS, NF_DUAL_SUB_FONT_PRESETS

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') {
    chrome.storage.local.set({
      isEnabled: true,
      secondLanguage: null,
      settings: { ...NF_DUAL_SUB_DEFAULTS }
    });
  } else if (details.reason === 'update') {
    // 以預設值補齊新增的設定鍵；使用者已設定的值不受影響
    chrome.storage.local.get(['settings'], (result) => {
      const settings = { ...NF_DUAL_SUB_DEFAULTS, ...(result.settings || {}) };
      // 1.3.0 以前字體大小存成 small / medium / large，改為像素值
      if (typeof settings.fontSize === 'string') {
        settings.fontSize = NF_DUAL_SUB_FONT_PRESETS[settings.fontSize] || NF_DUAL_SUB_DEFAULTS.fontSize;
      }
      chrome.storage.local.set({ settings });
    });
  }
});
