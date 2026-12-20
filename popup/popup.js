/**
 * popup.js - Popup 控制面板邏輯
 * 
 * 功能：
 * 1. 顯示擴充功能啟用/停用狀態
 * 2. 載入並顯示可用字幕語言
 * 3. 管理使用者偏好設定
 */
(function () {
  'use strict';

  // ==================== DOM 元素 ====================

  const toggleEnabled = document.getElementById('toggle-enabled');
  const statusDot = document.getElementById('status-dot');
  const statusText = document.getElementById('status-text');
  const languageSelect = document.getElementById('language-select');
  const fontSizeGroup = document.getElementById('font-size-group');
  const fontSizeSlider = document.getElementById('font-size-slider');
  const fontSizeValue = document.getElementById('font-size-value');
  const positionGroup = document.getElementById('position-group');
  const opacitySlider = document.getElementById('opacity-slider');
  const opacityValue = document.getElementById('opacity-value');
  const popupContainer = document.querySelector('.popup-container');

  // ==================== 狀態 ====================

  let currentTabId = null;
  let isNetflixTab = false;
  // 目前的樣式設定（記憶體中的副本）。拖動滑桿時直接合併後寫入 storage，
  // 不再每次「先讀再寫」，避免多次非同步讀寫交錯而互相覆蓋。
  let currentSettings = { ...NF_DUAL_SUB_DEFAULTS };

  const FONT_SIZE_PRESETS = NF_DUAL_SUB_FONT_PRESETS; // shared/defaults.js

  // ==================== 初始化 ====================

  async function init() {
    // 顯示版本號（以 manifest 為準，避免硬編碼過期）
    const footerVersion = document.getElementById('footer-version');
    if (footerVersion) {
      footerVersion.textContent = `v${chrome.runtime.getManifest().version} · `;
    }

    // 取得當前分頁
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab) return;

    currentTabId = tab.id;
    isNetflixTab = tab.url && tab.url.includes('netflix.com');

    // 載入儲存的設定
    const stored = await chrome.storage.local.get(['isEnabled', 'settings', 'secondLanguage']);

    // 設定開關狀態
    if (stored.isEnabled !== undefined) {
      toggleEnabled.checked = stored.isEnabled;
    }
    updateDisabledState();

    // 設定偏好
    if (stored.settings) {
      currentSettings = { ...currentSettings, ...stored.settings };
      applyStoredSettings(stored.settings);
    }

    if (isNetflixTab) {
      // 向 Content Script 要求目前狀態
      try {
        const response = await chrome.tabs.sendMessage(currentTabId, { type: 'GET_STATE' });
        if (response) {
          updateUI(response, stored.secondLanguage);
        }
      } catch (e) {
        // Content Script 可能尚未載入
        setStatus('warning', '請重新整理 Netflix 頁面');
      }
    } else {
      setStatus('error', '請開啟 Netflix 後使用');
      languageSelect.disabled = true;
    }
  }

  async function updateUI(state, savedLanguage) {
    if (state.isWatchPage) {
      if (state.availableTracks && state.availableTracks.length > 0) {
        setStatus('active', `已偵測到 ${state.availableTracks.length} 種字幕語言`);
        populateLanguages(state.availableTracks, state.currentSecondLanguage || savedLanguage);
      } else {
        setStatus('warning', '正在偵測字幕軌道...');
        languageSelect.disabled = true;

        // 主動觸發重新偵測
        try {
          await chrome.tabs.sendMessage(currentTabId, { type: 'RETRY_DETECT' });
        } catch (e) { }

        // 多次重試，每次間隔 2 秒
        let retryCount = 0;
        const maxRetries = 10;
        const retryInterval = setInterval(async () => {
          retryCount++;
          if (retryCount > maxRetries) {
            clearInterval(retryInterval);
            setStatus('warning', '未偵測到字幕，請確認影片已播放並重新開啟此面板');
            return;
          }
          try {
            const response = await chrome.tabs.sendMessage(currentTabId, { type: 'GET_STATE' });
            if (response && response.availableTracks && response.availableTracks.length > 0) {
              clearInterval(retryInterval);
              updateUI(response, savedLanguage);
            } else {
              setStatus('warning', `正在偵測字幕軌道... (${retryCount}/${maxRetries})`);
            }
          } catch (e) {
            clearInterval(retryInterval);
            setStatus('error', '通訊失敗，請重新整理 Netflix 頁面');
          }
        }, 2000);
      }
    } else {
      setStatus('warning', '請播放影片以偵測字幕');
      languageSelect.disabled = true;
    }
  }

  // ==================== UI 更新 ====================

  function setStatus(type, text) {
    statusDot.className = 'status-dot ' + type;
    statusText.textContent = text;
  }

  function populateLanguages(tracks, selectedLanguage) {
    languageSelect.innerHTML = '<option value="">-- 選擇第二字幕語言 --</option>';

    tracks.forEach(track => {
      const option = document.createElement('option');
      option.value = track.bcp47 || track.language;
      
      option.textContent = getLanguageLabel(track);

      if (selectedLanguage && (track.bcp47 === selectedLanguage || track.language === selectedLanguage)) {
        option.selected = true;
      }

      languageSelect.appendChild(option);
    });

    languageSelect.disabled = false;
  }

  // 語言名稱：以瀏覽器內建的 Intl.DisplayNames 產生「中文名稱 + 該語言自稱」，
  // 任何 BCP-47 代碼都適用，不需維護對照表
  const zhLanguageNames = createDisplayNames('zh-TW');

  function createDisplayNames(locale) {
    try {
      return new Intl.DisplayNames([locale], { type: 'language' });
    } catch (e) {
      return null;
    }
  }

  function getLanguageLabel(track) {
    const code = track.bcp47 || track.language;
    const fallback = track.displayName || code;
    try {
      const zhName = zhLanguageNames && zhLanguageNames.of(code);
      if (!zhName || zhName === code) return fallback;
      const nativeNames = createDisplayNames(code);
      const nativeName = nativeNames && nativeNames.of(code);
      return nativeName && nativeName !== zhName && nativeName !== code
        ? `${zhName} ${nativeName}`
        : zhName;
    } catch (e) {
      return fallback; // 非法語言代碼
    }
  }

  function applyStoredSettings(settings) {
    if (settings.fontSize) {
      updateFontSizeControl(settings.fontSize);
    }
    if (settings.position) {
      setActiveButton(positionGroup, settings.position);
    }
    if (settings.opacity !== undefined) {
      const percent = Math.round(settings.opacity * 100);
      opacitySlider.value = percent;
      opacityValue.textContent = percent + '%';
    }
  }

  function setActiveButton(group, value) {
    group.querySelectorAll('.btn-option').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.value === value);
    });
  }

  function normalizeFontSize(value) {
    const numericValue = Number(value);
    const min = Number(fontSizeSlider.min);
    const max = Number(fontSizeSlider.max);

    if (!Number.isFinite(numericValue)) return FONT_SIZE_PRESETS.medium;
    return Math.round(Math.min(max, Math.max(min, numericValue)));
  }

  function updateFontSizeControl(value) {
    const fontSize = normalizeFontSize(value);
    fontSizeSlider.value = String(fontSize);
    fontSizeValue.textContent = `${fontSize} px`;

    const activePreset = Object.keys(FONT_SIZE_PRESETS)
      .find(key => FONT_SIZE_PRESETS[key] === fontSize);
    setActiveButton(fontSizeGroup, activePreset || '');
  }

  function updateDisabledState() {
    if (toggleEnabled.checked) {
      popupContainer.classList.remove('disabled');
    } else {
      popupContainer.classList.add('disabled');
    }
  }

  // ==================== 事件處理 ====================

  // 啟用/停用切換
  toggleEnabled.addEventListener('change', async () => {
    const enabled = toggleEnabled.checked;
    updateDisabledState();

    // content.js 透過 chrome.storage.onChanged 套用，所有 Netflix 分頁同步
    await chrome.storage.local.set({ isEnabled: enabled });
  });

  // 語言選擇
  languageSelect.addEventListener('change', async () => {
    const language = languageSelect.value;

    if (!language) return;

    await chrome.storage.local.set({ secondLanguage: language });

    if (currentTabId && isNetflixTab) {
      try {
        await chrome.tabs.sendMessage(currentTabId, {
          type: 'SET_SECOND_LANGUAGE',
          data: { language }
        });
        setStatus('active', '載入字幕中...');
      } catch (e) {
        setStatus('error', '通訊失敗，請重新整理頁面');
      }
    }
  });

  // 字體大小
  fontSizeGroup.addEventListener('click', (e) => {
    const btn = e.target.closest('.btn-option');
    if (!btn) return;

    const fontSize = FONT_SIZE_PRESETS[btn.dataset.value];
    updateFontSizeControl(fontSize);
    sendSettingsUpdate({ fontSize });
  });

  fontSizeSlider.addEventListener('input', () => {
    const fontSize = normalizeFontSize(fontSizeSlider.value);
    updateFontSizeControl(fontSize);
    sendSettingsUpdate({ fontSize });
  });

  // 字幕位置
  positionGroup.addEventListener('click', (e) => {
    const btn = e.target.closest('.btn-option');
    if (!btn) return;

    setActiveButton(positionGroup, btn.dataset.value);
    sendSettingsUpdate({ position: btn.dataset.value });
  });

  // 透明度
  opacitySlider.addEventListener('input', () => {
    const value = parseInt(opacitySlider.value);
    opacityValue.textContent = value + '%';
    sendSettingsUpdate({ opacity: value / 100 });
  });

  function sendSettingsUpdate(settingsPartial) {
    // 同步合併到記憶體副本後寫入；content.js 透過 chrome.storage.onChanged 套用。
    // storage.set 依呼叫順序完成，最後一次寫入一定是最新值。
    currentSettings = { ...currentSettings, ...settingsPartial };
    chrome.storage.local.set({ settings: currentSettings });
  }

  // ==================== 啟動 ====================

  init();
})();
