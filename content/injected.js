/**
 * injected.js - 注入到 Netflix 頁面 MAIN world 的腳本
 *
 * 功能：
 * 1. Monkey-patch XMLHttpRequest 與 fetch，攔截 Netflix 下載的字幕檔並轉發給 content.js
 * 2. 透過 Netflix Cadmium Player API 取得可用字幕軌道
 * 3. 依 content.js 要求暫時切換播放器字幕軌道，觸發目標語言字幕下載
 */
(function () {
  'use strict';

  // 避免重複注入
  if (window.__nfDualSubInjected) return;
  window.__nfDualSubInjected = true;

  const LOG_PREFIX = '[NF雙語字幕]';
  const SOURCE_INJECTED = 'nf-dual-sub-injected';
  const SOURCE_CONTENT = 'nf-dual-sub-content';

  const DETECT_MAX_ATTEMPTS = 30;    // 每輪偵測最多 30 次（約 30 秒）
  const DETECT_INTERVAL_MS = 1000;
  const SWITCH_RESTORE_TIMEOUT_MS = 2000;

  // Netflix Player 可能使用的字幕切換方法名稱（版本間不一致，逐一嘗試）
  const SWITCH_METHODS = [
    'setTimedTextTrack', 'selectTimedTextTrack', 'changeTimedTextTrack',
    'setTextTrack', 'selectTextTrack', 'changeTextTrack',
    'setSubtitleTrack', 'switchTimedTextTrack', 'setTrack', 'selectTrack'
  ];

  // 主動切換字幕軌道時的還原函式；攔截器抓到目標語言字幕後會立即呼叫以縮短原生字幕閃爍
  let pendingSwitchRestore = null;
  // 目前主動切換的目標語言；用來判斷攔截到的字幕是否就是要抓的那個
  // （換集時 Netflix 可能同時在下載原生字幕，不能攔到任何字幕就還原）
  let pendingSwitchLanguage = null;

  function postToContentScript(type, data) {
    window.postMessage({ source: SOURCE_INJECTED, type, data }, '*');
  }

  // ==================== Netflix Player API ====================

  /**
   * 取得目前作用中的 Netflix Cadmium player（尚未就緒時回傳 null）
   * 優先挑選 watch 開頭的 session：換集或預覽時 session 清單可能殘留
   * 預告片/billboard 的 session，直接取最後一個會拿到錯誤的 player。
   */
  function getActivePlayer() {
    try {
      const videoPlayer = window.netflix?.appContext?.state?.playerApp?.getAPI?.()?.videoPlayer;
      if (!videoPlayer) return null;
      const sessionIds = videoPlayer.getAllPlayerSessionIds?.();
      if (!sessionIds || !sessionIds.length) return null;
      const watchIds = sessionIds.filter(id => typeof id === 'string' && id.startsWith('watch'));
      const candidates = watchIds.length ? watchIds : sessionIds;
      return videoPlayer.getVideoPlayerBySessionId(candidates[candidates.length - 1]) || null;
    } catch (e) {
      return null;
    }
  }

  /**
   * 判斷是否為「關閉/Off」佔位軌道。
   * Netflix 的 Off 軌道會帶著影片原始語言的 bcp47（例如日文影片的 Off 軌 bcp47 = "ja"），
   * 依語言碼比對時會搶在真正的語言軌道之前被選中，導致切換後只抓到近乎空白的佔位字幕。
   */
  function isOffTrack(t) {
    if (!t) return false;
    if (t.isNoneTrack === true) return true;
    const name = (t.displayName || t.languageDescription || '').trim().toLowerCase();
    return name === 'off' || name === 'none' || name === '關閉' || name === '关闭';
  }

  /**
   * 可供選擇的字幕軌道：排除 Off 佔位軌與強制字幕（forced narrative）軌
   */
  function isSelectableTrack(t) {
    return !!t && !isOffTrack(t) && !(t.isForced || t.isForcedNarrative);
  }

  function getTimedTextTracks(player) {
    try {
      return player?.getTimedTextTrackList?.() || [];
    } catch (e) {
      return [];
    }
  }

  function getCurrentTimedTextTrack(player) {
    try {
      return player.getTimedTextTrack?.() || player.getCurrentTimedTextTrack?.() || player.getActiveTimedTextTrack?.() || null;
    } catch (e) {
      return null;
    }
  }

  /**
   * 從 Player API 取得目前啟用的字幕語言
   * Off 軌道回傳 null：它帶著原始語言的 bcp47，會讓攔截到的檔案被錯誤歸類
   */
  function getCurrentPlayerSubtitleLanguage() {
    const player = getActivePlayer();
    const track = player && getCurrentTimedTextTrack(player);
    if (track && !isOffTrack(track)) return track.bcp47 || track.language || null;
    return null;
  }

  // ==================== 攔截字幕檔案（XHR / Fetch） ====================

  /**
   * 影片/音訊串流（/range/ 開頭的是 media segments）不需檢查內容
   */
  function isMediaStreamUrl(url) {
    return url.includes('/range/') || url.includes('/audio/') || url.includes('/video/');
  }

  // 字幕檔最大約數 MB（含振り仮名的 TTML 也遠小於此）；超過就不讀內容
  const MAX_SUBTITLE_BYTES = 10 * 1024 * 1024;

  // 明顯不是字幕的 Content-Type：不讀取內容。
  // 採排除清單而非允許清單，因為字幕 CDN 的 Content-Type 並不固定（text/xml、text/vtt、octet-stream…）
  const NON_SUBTITLE_TYPE = /json|javascript|ecmascript|html|css|image\/|video\/|audio\/|font\/|protobuf|grpc|mpegurl|dash\+xml|event-stream/i;

  /**
   * 依回應標頭判斷是否值得讀內容（避免把 Netflix 每個 API 回應都複製、讀進記憶體再掃描）
   */
  function mayBeSubtitleResponse(contentType, contentLength) {
    if (contentType && NON_SUBTITLE_TYPE.test(contentType)) return false;
    const length = parseInt(contentLength, 10);
    if (length > MAX_SUBTITLE_BYTES) return false;
    return true;
  }

  /**
   * 判斷回應內容是否為字幕檔案（WebVTT 或 TTML/XML）
   * 只檢查開頭：字幕格式的特徵都在檔案前段，不需掃描整份內容
   */
  function looksLikeSubtitleContent(text) {
    if (!text || text.length < 20) return false;
    let head = text.slice(0, 4096);
    if (head.charCodeAt(0) === 0xFEFF) head = head.slice(1); // BOM
    head = head.trimStart();
    if (head.startsWith('WEBVTT')) return true;
    if (!head.startsWith('<')) return false;
    // <tt …>、<tt>、帶前綴的 <ttml:tt …>，或 TTML 命名空間 / Netflix 的 timedtext 標記
    return /<(?:[\w-]+:)?tt[\s>]/i.test(head) ||
      head.includes('www.w3.org/ns/ttml') ||
      head.includes('timedtext');
  }

  /**
   * 從 URL 嘗試提取語言代碼
   * 只接受 BCP-47 形狀的值；字幕 CDN 上的 o/v/e 等參數是不透明值，不能當語言用
   */
  function extractLanguageFromUrl(url) {
    try {
      const params = new URL(url, location.href).searchParams;
      const lang = params.get('lang') || params.get('bcp47') || params.get('language') || params.get('locale');
      if (lang && /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(lang)) return lang;
    } catch (e) {}
    return null;
  }

  /**
   * 檢查攔截到的回應；若是字幕檔就轉發給 content.js
   */
  function handleResponseText(text, url, via) {
    if (!looksLikeSubtitleContent(text)) return;

    // 主動切換期間攔到無法判斷語言的字幕，視為切換目標語言
    const lang = extractLanguageFromUrl(url) || getCurrentPlayerSubtitleLanguage() || pendingSwitchLanguage;
    console.log(LOG_PREFIX, `[${via}] 攔截到字幕檔案，語言: ${lang || '未知'}，來源: ${url.substring(0, 80)}`);
    postToContentScript('SUBTITLE_FILE_INTERCEPTED', { language: lang, content: text });

    // 僅在抓到「目標語言」時才還原軌道；換集時原生字幕也會同時下載，不能誤觸發
    if (pendingSwitchRestore && lang === pendingSwitchLanguage) pendingSwitchRestore();
  }

  const originalXhrOpen = XMLHttpRequest.prototype.open;
  const originalXhrSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url) {
    this._nfDualSubUrl = String(url);
    return originalXhrOpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function () {
    const url = this._nfDualSubUrl || '';
    if (!isMediaStreamUrl(url)) {
      this.addEventListener('load', () => {
        if (this.status !== 200) return;
        if (this.responseType !== '' && this.responseType !== 'text') return;
        try {
          if (!mayBeSubtitleResponse(this.getResponseHeader('content-type'), this.getResponseHeader('content-length'))) return;
          handleResponseText(this.responseText, url, 'XHR');
        } catch (e) {}
      });
    }
    return originalXhrSend.apply(this, arguments);
  };

  const originalFetch = window.fetch;

  window.fetch = function (input) {
    const url = typeof input === 'string' ? input : (input instanceof Request ? input.url : String(input));
    const fetchPromise = originalFetch.apply(this, arguments);

    if (!isMediaStreamUrl(url)) {
      fetchPromise
        .then(response => {
          // 先看標頭再決定要不要 clone + 讀取內容；不是字幕就完全不碰 body
          if (!response.ok || response.type === 'opaque') return;
          const headers = response.headers;
          if (!mayBeSubtitleResponse(headers.get('content-type'), headers.get('content-length'))) return;
          return response.clone().text().then(text => handleResponseText(text, url, 'Fetch'));
        })
        .catch(() => {});
    }

    return fetchPromise;
  };

  // ==================== 偵測字幕軌道 ====================

  let detectAttempts = 0;
  let detectTimer = null; // 單一計時器，確保同時只有一條重試鏈，避免多個入口堆疊

  /**
   * 排程一次軌道偵測；restart 為 true 時重新計算嘗試次數（新一輪偵測）
   */
  function scheduleDetect(delay, restart) {
    if (restart) detectAttempts = 0;
    if (detectTimer) clearTimeout(detectTimer);
    detectTimer = setTimeout(detectTracks, delay);
  }

  function detectTracks() {
    detectTimer = null;
    detectAttempts++;
    if (detectAttempts > DETECT_MAX_ATTEMPTS) {
      console.log(LOG_PREFIX, '[Player API] 已達最大嘗試次數，停止偵測');
      return;
    }

    const tracks = getTimedTextTracks(getActivePlayer())
      .filter(isSelectableTrack)
      .map(t => ({
        language: t.language || t.bcp47 || '',
        bcp47: t.bcp47 || t.language || '',
        displayName: t.displayName || t.languageDescription || t.language || ''
      }))
      .filter(t => t.bcp47);

    if (tracks.length > 0) {
      console.log(LOG_PREFIX, `[Player API] 發現 ${tracks.length} 個字幕軌道:`, tracks.map(t => t.bcp47).join(', '));
      postToContentScript('SUBTITLE_TRACKS_FOUND', { tracks });
      return;
    }

    scheduleDetect(DETECT_INTERVAL_MS, false);
  }

  // ==================== 主動切換字幕軌道 ====================

  /**
   * Netflix 不再提供字幕下載網址，因此暫時把播放器字幕切到目標語言，
   * 讓 Netflix 自己下載該字幕檔，由上方攔截器捕捉後再切回原本的軌道。
   */
  function switchToLanguage(language) {
    const player = getActivePlayer();
    const targetTrack = getTimedTextTracks(player).find(t =>
      (t.bcp47 === language || t.language === language) && isSelectableTrack(t)
    );
    if (!targetTrack) {
      console.log(LOG_PREFIX, `[切換] 播放器中找不到 ${language} 字幕軌道，等待被動攔截`);
      return;
    }

    const origTrack = getCurrentTimedTextTrack(player);
    const args = [targetTrack, targetTrack.trackId, targetTrack.bcp47].filter(Boolean);

    for (const method of SWITCH_METHODS) {
      if (typeof player[method] !== 'function') continue;
      for (const arg of args) {
        try {
          player[method](arg);
        } catch (e) {
          continue;
        }
        console.log(LOG_PREFIX, `[切換] 透過 ${method} 切換至 ${language}，等待攔截字幕...`);
        armSwitchRestore(player, method, origTrack, language);
        return;
      }
    }

    console.log(LOG_PREFIX, `[切換] 無法主動切換至 ${language}，等待被動攔截`);
  }

  /**
   * 設定還原函式：攔截器抓到目標語言後立即還原，逾時則強制還原
   */
  function armSwitchRestore(player, method, origTrack, language) {
    let restored = false;
    const restore = () => {
      if (restored) return;
      restored = true;
      pendingSwitchRestore = null;
      pendingSwitchLanguage = null;
      try {
        if (origTrack) player[method](origTrack);
      } catch (e) {}
      postToContentScript('SUBTITLE_SWITCH_DONE', { language });
    };
    pendingSwitchRestore = restore;
    pendingSwitchLanguage = language;
    setTimeout(restore, SWITCH_RESTORE_TIMEOUT_MS);
  }

  // ==================== 來自 content.js 的指令 ====================

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    if (!event.data || event.data.source !== SOURCE_CONTENT) return;

    switch (event.data.type) {
      case 'DETECT_TRACKS':
        scheduleDetect(0, true);
        break;
      case 'SWITCH_SUBTITLE_TRACK':
        switchToLanguage(event.data.data.language);
        break;
    }
  });

  // ==================== 啟動 ====================

  // 影片元素出現時（進入播放頁、換集）稍待 player 初始化後重新偵測。
  // 只在播放頁檢查：首頁的預告片 billboard 也有 video，且 Netflix DOM 變動極頻繁，
  // 瀏覽首頁時不需要為每個新增節點做子樹搜尋。
  // （從首頁進入播放頁時 content.js 也會自行送出 DETECT_TRACKS）
  new MutationObserver((mutations) => {
    if (!location.pathname.startsWith('/watch')) return;
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node.nodeType !== 1) continue;
        // getElementsByTagName 比 querySelector 便宜，且沒有子元素時直接略過
        if (node.tagName === 'VIDEO' || (node.firstElementChild && node.getElementsByTagName('video').length)) {
          scheduleDetect(2000, true);
          return;
        }
      }
    }
  }).observe(document.documentElement, { childList: true, subtree: true });

  scheduleDetect(3000, true);

  console.log(LOG_PREFIX, '攔截腳本已載入');
})();
