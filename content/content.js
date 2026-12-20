/**
 * content.js - Content Script
 *
 * 功能：
 * 1. 注入 injected.js 到頁面 MAIN world，並與其以 window.postMessage 溝通
 * 2. 回應 Popup 的查詢與設定變更
 * 3. 快取攔截到的字幕內容，管理字幕渲染器的生命週期
 * 4. 偵測 Netflix 頁面導航（SPA）與換集
 */
(function () {
  'use strict';

  const LOG_PREFIX = '[NF雙語字幕-Content]';
  const SOURCE_INJECTED = 'nf-dual-sub-injected';
  const SOURCE_CONTENT = 'nf-dual-sub-content';

  const URL_POLL_INTERVAL_MS = 1000;
  // 換集當下新的 player session 尚未就緒，立刻偵測容易拿到上一集的舊軌道
  const DETECT_DELAY_AFTER_NAV_MS = 1500;
  // 換集後的載入監看：字幕鏈路上任一步靜默失敗時自動重試
  const EPISODE_RETRY_MAX = 6;
  const EPISODE_RETRY_INTERVAL_MS = 4000;

  // ==================== 狀態 ====================

  let renderer = null;
  let availableTracks = [];
  let currentSecondLanguage = null;
  let isEnabled = true;
  let currentSettings = {};
  let lastUrl = location.href;
  let lastWatchId = getWatchId();
  const subtitleContentCache = new Map(); // language → 字幕檔內容（僅限目前這一集）

  let secondSubtitleLoaded = false; // 本集的第二字幕是否已成功載入
  let episodeRetryTimer = null;
  let episodeRetryCount = 0;
  let urlPollTimer = null;

  // ==================== 孤兒實例處理 ====================
  // 擴充功能重新載入／更新後，舊的 content script 仍留在 Netflix 分頁裡繼續跑，
  // 但已收不到 Popup 的訊息（關不掉）；新舊兩個渲染器還會互相刪掉對方的字幕容器
  // 再各自重建（不停閃爍）。新實例啟動時廣播自己的 ID，舊實例收到後自行關閉。

  const INSTANCE_ID = Date.now().toString(36) + Math.random().toString(36).slice(2);
  // 啟動時記下擴充功能 ID（成為孤兒後 chrome.runtime.id 會消失）。
  // 同時安裝商店版與開發版時，兩者的 content script 共用同一個 window，
  // 只能讓「同一個擴充功能」的新實例取代舊實例，否則兩邊會互相關掉。
  const EXTENSION_ID = chrome.runtime.id;
  let isAlive = true;

  function isExtensionContextValid() {
    try {
      return !!(chrome.runtime && chrome.runtime.id);
    } catch (e) {
      return false;
    }
  }

  function shutdown(reason) {
    if (!isAlive) return;
    isAlive = false;
    console.log(LOG_PREFIX, `停止此實例：${reason}`);
    stopEpisodeRetry();
    if (urlPollTimer) {
      clearInterval(urlPollTimer);
      urlPollTimer = null;
    }
    window.removeEventListener('popstate', checkUrlChange);
    destroyRenderer();
  }

  // ==================== 與 injected.js 溝通 ====================

  function postToInjected(type, data) {
    if (!isAlive) return;
    window.postMessage({ source: SOURCE_CONTENT, type, data }, '*');
  }

  function injectScript() {
    const script = document.createElement('script');
    script.src = chrome.runtime.getURL('content/injected.js');
    script.onload = () => script.remove();
    (document.head || document.documentElement).appendChild(script);
  }

  window.addEventListener('message', (event) => {
    if (!isAlive) return;
    if (event.source !== window) return;
    if (!event.data) return;

    // 較新的 content script 實例已啟動 → 本實例是擴充功能重新載入前留下的，自行關閉
    if (event.data.source === SOURCE_CONTENT) {
      const started = event.data.type === 'CONTENT_INSTANCE_STARTED' && event.data.data;
      if (started && started.extensionId === EXTENSION_ID && started.id !== INSTANCE_ID) {
        shutdown('已有較新的實例接手');
      }
      return;
    }
    if (event.data.source !== SOURCE_INJECTED) return;

    if (!isExtensionContextValid()) {
      shutdown('擴充功能已重新載入或停用');
      return;
    }

    const { type, data } = event.data;
    switch (type) {
      case 'SUBTITLE_TRACKS_FOUND':
        handleTracksFound(data.tracks);
        break;

      case 'SUBTITLE_FILE_INTERCEPTED':
        if (!data.content || !data.language) break;
        subtitleContentCache.set(data.language, data.content);
        console.log(LOG_PREFIX, `[快取] 已快取 ${data.language} 字幕內容`);
        if (isEnabled && data.language === currentSecondLanguage) {
          showSecondSubtitle(data.language, data.content);
        }
        break;

      case 'SUBTITLE_SWITCH_DONE':
        // 攔截成功時字幕已在 SUBTITLE_FILE_INTERCEPTED 載入；這裡只回報切換後仍沒抓到的情況
        // （換集監看 startEpisodeRetry 會再重試）
        if (data.language === currentSecondLanguage && !subtitleContentCache.has(data.language)) {
          console.warn(LOG_PREFIX, `[切換] 切換後仍無法取得 ${data.language} 字幕`);
        }
        break;
    }
  });

  // ==================== 來自 Popup 的訊息 ====================

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    // 皆為同步回應，sendResponse 在 return 前已呼叫，無需回傳 true
    switch (message.type) {
      case 'GET_STATE':
        sendResponse({
          isEnabled,
          availableTracks,
          currentSecondLanguage,
          isWatchPage: isWatchPage()
        });
        break;

      case 'SET_SECOND_LANGUAGE':
        selectSecondLanguage(message.data.language);
        sendResponse({ success: true });
        break;

      case 'RETRY_DETECT':
        postToInjected('DETECT_TRACKS');
        sendResponse({ success: true });
        break;
    }
  });

  // ==================== 開關 ====================

  /**
   * 由 chrome.storage.onChanged 觸發（Popup 只寫 storage，不另外傳訊息）。
   * 關閉時不只隱藏覆蓋層，也停止換集重試與主動切換字幕軌道
   * （主動切換會讓 Netflix 原生字幕短暫變成別的語言，關閉後不該再發生）
   */
  function setEnabled(enabled) {
    enabled = !!enabled;
    if (enabled === isEnabled) {
      if (renderer) renderer.setVisible(isEnabled);
      return;
    }
    isEnabled = enabled;

    if (!isEnabled) {
      stopEpisodeRetry();
      if (renderer) renderer.setVisible(false);
      return;
    }

    if (renderer && secondSubtitleLoaded) {
      renderer.setVisible(true);
    } else if (currentSecondLanguage && isWatchPage()) {
      selectSecondLanguage(currentSecondLanguage);
    }
  }

  // ==================== 字幕載入 ====================

  function handleTracksFound(tracks) {
    if (!tracks || tracks.length === 0) return;

    availableTracks = tracks;
    console.log(LOG_PREFIX, '可用字幕語言:', tracks.map(t => `${t.displayName} (${t.bcp47})`).join(', '));

    // 沿用先前選擇的語言（含換集後）
    if (currentSecondLanguage) selectSecondLanguage(currentSecondLanguage);
  }

  /**
   * 選擇第二語言字幕：同一集已攔截過就直接使用，否則請 injected.js 主動切換觸發下載
   */
  function selectSecondLanguage(language) {
    if (!language) return;
    currentSecondLanguage = language;
    if (!isEnabled) return; // 關閉中只記住選擇，重新開啟時再載入

    if (subtitleContentCache.has(language)) {
      console.log(LOG_PREFIX, `[快取] 使用快取的 ${language} 字幕`);
      showSecondSubtitle(language, subtitleContentCache.get(language));
      return;
    }

    if (!availableTracks.some(t => t.bcp47 === language || t.language === language)) {
      console.warn(LOG_PREFIX, `找不到語言 ${language} 的字幕軌道`);
      return;
    }

    postToInjected('SWITCH_SUBTITLE_TRACK', { language });
  }

  function showSecondSubtitle(language, content) {
    if (!renderer) renderer = new SubtitleRenderer.Renderer();

    const cueCount = renderer.loadSubtitles(content);
    if (cueCount === 0) {
      console.warn(LOG_PREFIX, `${language} 字幕解析結果為空`);
      return;
    }

    renderer.updateSettings(currentSettings);
    renderer.start();
    renderer.setVisible(isEnabled);

    secondSubtitleLoaded = true;
    stopEpisodeRetry();
    console.log(LOG_PREFIX, `${language} 第二字幕已啟動 (${cueCount} 段)`);
  }

  function destroyRenderer() {
    if (renderer) {
      renderer.stop();
      renderer = null;
    }
  }

  // ==================== Netflix SPA 導航偵測 ====================

  function isWatchPage() {
    return location.pathname.startsWith('/watch');
  }

  /**
   * 從目前網址取得影片 ID（/watch/<id>）
   */
  function getWatchId() {
    const m = location.pathname.match(/\/watch\/(\d+)/);
    return m ? m[1] : null;
  }

  function stopEpisodeRetry() {
    if (episodeRetryTimer) {
      clearInterval(episodeRetryTimer);
      episodeRetryTimer = null;
    }
  }

  /**
   * 換集後監看第二字幕是否載入成功；失敗則定期重新觸發偵測。
   * 涵蓋的失效情境：換集當下 Player API 回報舊 session 的軌道、
   * 主動切換字幕被同時下載的原生字幕搶跑而提早還原等競態。
   */
  function startEpisodeRetry() {
    stopEpisodeRetry();
    episodeRetryCount = 0;
    episodeRetryTimer = setInterval(() => {
      if (secondSubtitleLoaded || !isEnabled || !isWatchPage() || !currentSecondLanguage) {
        stopEpisodeRetry();
        return;
      }
      episodeRetryCount++;
      if (episodeRetryCount > EPISODE_RETRY_MAX) {
        console.warn(LOG_PREFIX, '[監看] 多次重試仍未載入第二字幕，停止重試');
        stopEpisodeRetry();
        return;
      }
      console.log(LOG_PREFIX, `[監看] 第二字幕尚未載入，重新觸發偵測 (${episodeRetryCount}/${EPISODE_RETRY_MAX})`);
      // SUBTITLE_TRACKS_FOUND 到達後 handleTracksFound 會再走一次完整載入鏈
      postToInjected('DETECT_TRACKS');
    }, EPISODE_RETRY_INTERVAL_MS);
  }

  /**
   * 清除上一集的字幕狀態（快取以語言為鍵，但內容是該集專屬的）
   */
  function clearEpisodeState() {
    availableTracks = [];
    subtitleContentCache.clear();
    destroyRenderer();
    secondSubtitleLoaded = false;
  }

  function resetForNewEpisode() {
    clearEpisodeState();
    setTimeout(() => postToInjected('DETECT_TRACKS'), DETECT_DELAY_AFTER_NAV_MS);
    startEpisodeRetry();
  }

  function checkUrlChange() {
    if (!isAlive) return;
    if (!isExtensionContextValid()) {
      shutdown('擴充功能已重新載入或停用');
      return;
    }
    if (location.href === lastUrl) return;

    const wasWatch = lastUrl.includes('/watch');
    const prevWatchId = lastWatchId;
    lastUrl = location.href;
    lastWatchId = getWatchId();

    if (!isWatchPage()) {
      if (wasWatch) {
        // 離開觀看頁面
        clearEpisodeState();
        stopEpisodeRetry();
      }
    } else if (!wasWatch) {
      // 進入觀看頁面，等待 Netflix 播放器初始化
      resetForNewEpisode();
    } else if (lastWatchId && lastWatchId !== prevWatchId) {
      // 切換到另一集（watch → watch，影片 ID 改變）
      console.log(LOG_PREFIX, `偵測到切換影集 ${prevWatchId} → ${lastWatchId}，重新載入字幕`);
      resetForNewEpisode();
    }
  }

  // ==================== 初始化 ====================

  // 通知先前留下的舊實例（擴充功能重新載入前的 content script）停止運作
  window.postMessage({
    source: SOURCE_CONTENT,
    type: 'CONTENT_INSTANCE_STARTED',
    data: { id: INSTANCE_ID, extensionId: EXTENSION_ID }
  }, '*');

  injectScript(); // document_start 時立即注入，才能在 Netflix 發出請求前完成攔截

  chrome.storage.local.get(['isEnabled', 'settings', 'secondLanguage'], (result) => {
    if (result.isEnabled !== undefined) isEnabled = result.isEnabled;
    if (result.settings) currentSettings = result.settings;
    if (result.secondLanguage) currentSecondLanguage = result.secondLanguage;
  });

  // 開關與樣式設定以 storage 為唯一來源：Popup 只寫 storage，所有 Netflix 分頁都會同步套用
  chrome.storage.onChanged.addListener((changes, area) => {
    if (!isAlive || area !== 'local') return;
    if (changes.isEnabled) setEnabled(changes.isEnabled.newValue !== false);
    if (changes.settings) {
      currentSettings = changes.settings.newValue || {};
      if (renderer) renderer.updateSettings(currentSettings);
    }
  });

  // 輪詢 URL 變更。Netflix 以 History API 導航，但 content script 位於
  // isolated world，在這裡 patch history.pushState 攔截不到頁面自己的呼叫，
  // 因此以輪詢搭配 popstate（事件可跨 world）作為偵測機制。
  urlPollTimer = setInterval(checkUrlChange, URL_POLL_INTERVAL_MS);
  window.addEventListener('popstate', checkUrlChange);
})();
