/**
 * service-worker.js - Background Service Worker
 *
 * 只負責安裝/更新時的設定初始化；執行期間 Popup 與 Content Script 直接溝通，
 * 不經過這裡。
 */

// 與 content/subtitle-renderer.js 的 DEFAULT_SETTINGS 一致
const DEFAULT_SETTINGS = {
  fontSize: 38,
  position: 'above',
  opacity: 0.9,
  fontColor: '#ffffff',
  bgColor: 'rgba(0, 0, 0, 0.75)'
};

// 1.3.0 以前字體大小存成 small / medium / large，改為像素值
const LEGACY_FONT_SIZES = { small: 29, medium: 38, large: 48 };

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') {
    chrome.storage.local.set({
      isEnabled: true,
      secondLanguage: null,
      settings: DEFAULT_SETTINGS
    });
  } else if (details.reason === 'update') {
    // 以預設值補齊新增的設定鍵；使用者已設定的值不受影響
    chrome.storage.local.get(['settings'], (result) => {
      const settings = { ...DEFAULT_SETTINGS, ...(result.settings || {}) };
      if (typeof settings.fontSize === 'string') {
        settings.fontSize = LEGACY_FONT_SIZES[settings.fontSize] || DEFAULT_SETTINGS.fontSize;
      }
      chrome.storage.local.set({ settings });
    });
  }
});
