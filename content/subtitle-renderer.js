/**
 * subtitle-renderer.js - 字幕解析、同步與渲染引擎
 * 
 * 功能：
 * 1. 解析 TTML/DFXP/WebVTT 格式的字幕
 * 2. 監聽影片時間更新，同步顯示字幕
 * 3. 在 Netflix 播放器上渲染第二語言字幕
 */

const SubtitleRenderer = (() => {
  'use strict';

  const LOG_PREFIX = '[NF雙語字幕-渲染]';

  // 字幕樣式預設值（shared/defaults.js，manifest 中排在本檔之前載入）
  const DEFAULT_SETTINGS = NF_DUAL_SUB_DEFAULTS;

  // ==================== TTML/DFXP 解析器 ====================

  // Netflix TTML 預設 10,000,000 ticks per second；檔案可用 ttp:tickRate 覆寫
  const DEFAULT_TICK_RATE = 10000000;

  // TTML 影格時間（HH:MM:SS:FF）的預設影格率；檔案可用 ttp:frameRate / ttp:frameRateMultiplier 覆寫
  const DEFAULT_FRAME_RATE = 30;

  /**
   * 解析時間字串為秒數
   * 支援格式: "HH:MM:SS.fff"（小數秒）, "HH:MM:SS:FF"（影格）, "123.456s", "12345ms", "12345t" (tick)
   */
  function parseTimeString(timeStr, tickRate = DEFAULT_TICK_RATE, frameRate = DEFAULT_FRAME_RATE) {
    if (!timeStr) return 0;

    // tick-based format (Netflix 常用)
    const tickMatch = timeStr.match(/^(\d+)t$/);
    if (tickMatch) {
      return parseInt(tickMatch[1]) / tickRate;
    }

    // 毫秒格式
    const msMatch = timeStr.match(/^(\d+(?:\.\d+)?)ms$/);
    if (msMatch) {
      return parseFloat(msMatch[1]) / 1000;
    }

    // 秒格式
    const sMatch = timeStr.match(/^(\d+(?:\.\d+)?)s$/);
    if (sMatch) {
      return parseFloat(sMatch[1]);
    }

    // HH:MM:SS、HH:MM:SS.fff（小數秒）或 HH:MM:SS:FF（影格）格式
    const timeMatch = timeStr.match(/^(\d+):(\d+):(\d+)(?:([.:])(\d+))?$/);
    if (timeMatch) {
      const [, hours, minutes, seconds, separator, fractionStr] = timeMatch;
      let totalSeconds = parseInt(hours) * 3600 + parseInt(minutes) * 60 + parseInt(seconds);

      if (fractionStr) {
        totalSeconds += separator === '.'
          ? parseInt(fractionStr) / Math.pow(10, fractionStr.length) // 小數秒，位數不限
          : parseInt(fractionStr) / frameRate; // 影格數
      }

      return totalSeconds;
    }

    return 0;
  }

  /**
   * 從 XML 文字節點中提取純文字（保留換行）
   * 注意：只在最外層 trim；遞迴中不可 trim，否則相鄰 span 之間的空格會遺失
   */
  function extractTextFromNode(node, styleRuby) {
    return collectNodeText(node, styleRuby || {}).trim();
  }

  // 振り仮名（ruby）以私用區字元編碼在 cue.text 中：OPEN 基底 SEP 讀音 CLOSE，
  // 渲染時再轉成 <ruby>/<rt>。這樣 cue.text 仍是單一字串，比對與換行合併都不受影響。
  const RUBY_OPEN = '\uE000';
  const RUBY_SEP = '\uE001';
  const RUBY_CLOSE = '\uE002';
  const RUBY_PATTERN = /\uE000([^\uE001\uE002]*)\uE001([^\uE002]*)\uE002/g;

  function encodeRuby(base, reading) {
    if (!reading.trim()) return base;
    if (!base.trim()) return reading;
    return RUBY_OPEN + base + RUBY_SEP + reading + RUBY_CLOSE;
  }

  const TTS_NS = 'http://www.w3.org/ns/ttml#styling';

  /**
   * 取得 TTML 元素的 tts:ruby 角色（container / base / text / delimiter …），
   * 可能直接寫在元素上，也可能透過 style 引用（IMSC 1.1 / Netflix 兩種寫法都有）
   */
  function getRubyRole(el, styleRuby) {
    const direct = el.getAttribute('tts:ruby') || el.getAttributeNS(TTS_NS, 'ruby');
    if (direct) return direct;
    for (const ref of (el.getAttribute('style') || '').split(/\s+/).filter(Boolean)) {
      if (styleRuby[ref]) return styleRuby[ref];
    }
    return null;
  }

  function collectNodeText(node, styleRuby) {
    let text = '';
    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        text += child.textContent;
      } else if (child.nodeName === 'br' || child.localName === 'br') {
        text += '\n';
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        const role = getRubyRole(child, styleRuby);
        if (role === 'container') {
          text += collectRubyContainer(child, styleRuby);
        } else if (role !== 'delimiter') {
          // span 及其他元素一律遞迴取出內部文字（ruby 括號 delimiter 略過）
          text += collectNodeText(child, styleRuby);
        }
      }
    }
    return text;
  }

  /**
   * 將 ruby container 拆成基底文字與讀音，避免讀音被直接接在漢字後面
   */
  function collectRubyContainer(container, styleRuby) {
    let base = '';
    let reading = '';
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType !== Node.ELEMENT_NODE) continue;
        const role = getRubyRole(child, styleRuby);
        if (role === 'base' || role === 'baseContainer') {
          base += collectNodeText(child, styleRuby);
        } else if (role === 'text' || role === 'textContainer') {
          reading += collectNodeText(child, styleRuby);
        } else if (role !== 'delimiter') {
          walk(child);
        }
      }
    };
    walk(container);
    return encodeRuby(base, reading);
  }

  /**
   * WebVTT：將 <ruby>漢字<rt>かんじ</rt></ruby> 轉為 ruby 編碼（</rt> 可省略）
   */
  function convertVTTRuby(text) {
    const stripTags = (s) => s.replace(/<[^>]+>/g, '');
    return text.replace(/<ruby\b[^>]*>([\s\S]*?)<\/ruby>/gi, (_, inner) => {
      const pieces = inner.split(/<rt\b[^>]*>/i);
      let out = '';
      let base = pieces[0];
      for (let i = 1; i < pieces.length; i++) {
        const [reading, rest = ''] = pieces[i].split(/<\/rt>/i);
        out += encodeRuby(stripTags(base), stripTags(reading));
        base = rest;
      }
      return out + stripTags(base);
    });
  }

  /**
   * 從 tts:origin（如 "10% 80%" 或 "192px 864px"）取出垂直 (Y) 數值，
   * 用於排序同時出現的多行字幕。回傳 undefined 表示無法解析。
   */
  function parseOriginY(originStr) {
    if (!originStr) return undefined;
    const parts = originStr.trim().split(/\s+/);
    if (parts.length < 2) return undefined;
    const y = parseFloat(parts[1]);
    return isNaN(y) ? undefined : y;
  }

  /**
   * 解析 TTML/DFXP XML 字幕
   */
  function parseTTML(xmlText) {
    const cues = [];

    try {
      const parser = new DOMParser();
      const doc = parser.parseFromString(xmlText, 'application/xml');

      // 檢查解析錯誤
      const parseError = doc.querySelector('parsererror');
      if (parseError) {
        console.warn(LOG_PREFIX, 'XML 解析警告:', parseError.textContent.substring(0, 100));
      }

      const ttElement = doc.querySelector('tt') || doc.documentElement;
      const TTP_NS = 'http://www.w3.org/ns/ttml#parameter';
      const getParam = (name) => ttElement.getAttribute('ttp:' + name) || ttElement.getAttributeNS(TTP_NS, name);
      const tickRate = parseInt(getParam('tickRate')) || DEFAULT_TICK_RATE;
      // 實際影格率 = frameRate × frameRateMultiplier（例如 "1000 1001" → 29.97）
      let frameRate = parseFloat(getParam('frameRate')) || DEFAULT_FRAME_RATE;
      const multiplier = (getParam('frameRateMultiplier') || '').trim().split(/\s+/).map(Number);
      if (multiplier.length === 2 && multiplier[0] > 0 && multiplier[1] > 0) {
        frameRate = frameRate * multiplier[0] / multiplier[1];
      }
      const parseTime = (s) => parseTimeString(s, tickRate, frameRate);

      // ---- 建立垂直位置對照表，用於排序同時出現的多行字幕 ----
      const XML_NS = 'http://www.w3.org/XML/1998/namespace';
      const getId = (el) => el.getAttribute('xml:id') || el.getAttributeNS(XML_NS, 'id');
      const getOrigin = (el) => el.getAttribute('tts:origin') || el.getAttributeNS(TTS_NS, 'origin');

      // style id → Y；style id → tts:ruby 角色（日文振り仮名）
      const styleY = {};
      const styleRuby = {};
      doc.querySelectorAll('style').forEach(s => {
        const id = getId(s);
        if (!id) return;
        const y = parseOriginY(getOrigin(s));
        if (y !== undefined) styleY[id] = y;
        const ruby = s.getAttribute('tts:ruby') || s.getAttributeNS(TTS_NS, 'ruby');
        if (ruby) styleRuby[id] = ruby;
      });

      // region id → Y（region 自身 origin、其引用的 style，或子 style）
      const regionY = {};
      doc.querySelectorAll('region').forEach(r => {
        const id = getId(r);
        if (!id) return;
        let y = parseOriginY(getOrigin(r));
        if (y === undefined) {
          for (const ref of (r.getAttribute('style') || '').split(/\s+/).filter(Boolean)) {
            if (styleY[ref] !== undefined) { y = styleY[ref]; break; }
          }
        }
        if (y === undefined) {
          const childStyle = r.querySelector('style');
          if (childStyle) y = parseOriginY(getOrigin(childStyle));
        }
        if (y !== undefined) regionY[id] = y;
      });

      // 取得單一 <p> 的垂直位置（region → 引用 style → 自身 origin）
      const getParagraphPosition = (p) => {
        const regionRef = p.getAttribute('region');
        if (regionRef && regionY[regionRef] !== undefined) return regionY[regionRef];
        let y = parseOriginY(getOrigin(p));
        if (y === undefined) {
          for (const ref of (p.getAttribute('style') || '').split(/\s+/).filter(Boolean)) {
            if (styleY[ref] !== undefined) { y = styleY[ref]; break; }
          }
        }
        return y;
      };

      // 每個 <p> 是一段字幕
      doc.querySelectorAll('p').forEach(p => {
        const begin = p.getAttribute('begin');
        const text = extractTextFromNode(p, styleRuby);
        if (!begin || !text) return;

        const startTime = parseTime(begin);
        const end = p.getAttribute('end');
        const dur = p.getAttribute('dur');
        let endTime;
        if (end) {
          endTime = parseTime(end);
        } else if (dur) {
          endTime = startTime + parseTime(dur);
        } else {
          endTime = startTime + 5; // 預設顯示 5 秒
        }

        cues.push({ startTime, endTime, text, position: getParagraphPosition(p) });
      });

      // 按開始時間排序
      cues.sort((a, b) => a.startTime - b.startTime);

    } catch (e) {
      console.error(LOG_PREFIX, '解析 TTML 字幕失敗:', e);
    }

    return cues;
  }

  /**
   * 解析 WebVTT 字幕
   */
  function parseWebVTT(vttText) {
    const cues = [];
    const lines = vttText.split('\n');
    let i = 0;

    // 跳過 WEBVTT header
    while (i < lines.length && !lines[i].includes('-->')) {
      i++;
    }

    while (i < lines.length) {
      const line = lines[i].trim();

      if (line.includes('-->')) {
        const timeParts = line.split('-->');
        const startTime = parseVTTTime(timeParts[0].trim());
        const rest = timeParts[1].trim();
        const endTime = parseVTTTime(rest.split(/\s+/)[0]);
        // 取出 cue 設定中的 line:（垂直位置），用來排序同時出現的多行字幕
        const lineMatch = rest.match(/\bline:(-?\d+(?:\.\d+)?)/);
        const position = lineMatch ? parseFloat(lineMatch[1]) : undefined;

        let text = '';
        i++;
        while (i < lines.length && lines[i].trim() !== '') {
          if (text) text += '\n';
          text += lines[i].trim();
          i++;
        }

        if (text) {
          // 先保留 <ruby> 振り仮名，再移除其餘標籤並還原 HTML 實體
          text = decodeVTTEntities(convertVTTRuby(text).replace(/<[^>]+>/g, ''));
          cues.push({ startTime, endTime, text, position });
        }
      } else {
        i++;
      }
    }

    return cues;
  }

  const VTT_ENTITIES = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
    nbsp: String.fromCharCode(0xA0),
    lrm: String.fromCharCode(0x200E),
    rlm: String.fromCharCode(0x200F)
  };

  function decodeVTTEntities(text) {
    return text.replace(/&(amp|lt|gt|nbsp|lrm|rlm|quot|apos);/g, (_, name) => VTT_ENTITIES[name]);
  }

  function parseVTTTime(timeStr) {
    const match = timeStr.match(/(?:(\d+):)?(\d{2}):(\d{2})\.(\d{3})/);
    if (!match) return 0;
    const hours = match[1] ? parseInt(match[1]) : 0;
    return hours * 3600 + parseInt(match[2]) * 60 + parseInt(match[3]) + parseInt(match[4]) / 1000;
  }

  /**
   * 自動偵測格式並解析字幕
   */
  function parseSubtitle(data) {
    if (!data) return [];

    if (data.charCodeAt(0) === 0xFEFF) data = data.slice(1); // 去除 BOM 再判斷格式
    const trimmed = data.trim();
    // injected.js 只會轉送 WebVTT 或 TTML（XML）
    if (trimmed.startsWith('WEBVTT')) return parseWebVTT(trimmed);
    if (trimmed.startsWith('<')) return parseTTML(trimmed);

    console.warn(LOG_PREFIX, '無法識別字幕格式');
    return [];
  }

  // ==================== 二分搜尋 ====================

  /**
   * 使用二分搜尋找到當前時間對應的字幕
   *
   * cues 依 startTime 排序，但 endTime 不保證單調（重疊的多行 cue 會打破單調性），
   * 直接對 endTime 二分搜尋會漏掉「較早開始、較晚結束」的 cue。
   * 因此改對「累計最大 endTime」（單調不減）搜尋：該值 < currentTime 的前綴
   * 之內所有 cue 必定已結束，可以安全跳過。
   */
  function findCurrentCues(cues, currentTime) {
    if (!cues || cues.length === 0) return [];

    // 惰性建立累計最大 endTime 快取（每次 loadSubtitles 產生新陣列即重建）
    if (!cues._cumMaxEnd || cues._cumMaxEnd.length !== cues.length) {
      const cum = new Array(cues.length);
      let max = -Infinity;
      for (let i = 0; i < cues.length; i++) {
        if (cues[i].endTime > max) max = cues[i].endTime;
        cum[i] = max;
      }
      cues._cumMaxEnd = cum;
    }
    const cumMaxEnd = cues._cumMaxEnd;

    // 找到第一個「累計最大 endTime >= currentTime」的索引
    let low = 0;
    let high = cues.length - 1;
    let startIdx = cues.length; // 全部都已結束時，直接回傳空陣列

    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      if (cumMaxEnd[mid] < currentTime) {
        low = mid + 1;
      } else {
        startIdx = mid;
        high = mid - 1;
      }
    }

    // 從 startIdx 開始，找到所有包含 currentTime 的字幕
    const results = [];
    for (let i = startIdx; i < cues.length; i++) {
      if (cues[i].startTime > currentTime) break;
      if (cues[i].endTime >= currentTime) {
        results.push(cues[i]);
      }
    }

    return results;
  }

  // ==================== 渲染器類別 ====================

  class Renderer {
    constructor() {
      this.cues = [];
      this.container = null;
      this.textElement = null;
      this.videoElement = null;
      this.isActive = false;
      this.isVisible = true; // 使用者開關狀態；重建容器時必須沿用，否則關閉後又會自己跑出來
      this.lastDisplayedText = '';
      this._lastBottom = null; // 上一次採用的 bottom 值，原生字幕暫時消失時沿用，避免上下跳動
      this.settings = { ...DEFAULT_SETTINGS };

      this._onTimeUpdate = this._onTimeUpdate.bind(this);
      this._onFrame = this._onFrame.bind(this);
      this._onPlay = this._onPlay.bind(this);
      this._onPause = this._onPause.bind(this);
      this._onFullscreenChange = this._onFullscreenChange.bind(this);
      this._observerCallback = this._observerCallback.bind(this);

      this.domObserver = null;
      this._positionTimer = null;
      this._observerTimer = null;
      this._startRetryTimer = null;
      this._frameHandle = null;
    }

    /**
     * 載入字幕數據
     */
    loadSubtitles(data) {
      this.cues = parseSubtitle(data);
      console.log(LOG_PREFIX, `已載入 ${this.cues.length} 段字幕`);
      if (this.isActive) this._onTimeUpdate(); // 暫停中換字幕也立即重繪
      return this.cues.length;
    }

    /**
     * 更新設定
     */
    updateSettings(newSettings) {
      Object.assign(this.settings, newSettings);
      this._applyStyles();
    }

    /**
     * 啟動渲染器
     */
    start() {
      if (this.isActive) return;

      if (this._startRetryTimer) {
        clearTimeout(this._startRetryTimer);
        this._startRetryTimer = null;
      }

      this._findVideoElement();
      if (!this.videoElement) {
        console.warn(LOG_PREFIX, '找不到影片元素，稍後重試...');
        this._startRetryTimer = setTimeout(() => {
          this._startRetryTimer = null;
          this.start();
        }, 2000);
        return;
      }

      this._createContainer();
      this.isActive = true;
      this._attachListeners();
      console.log(LOG_PREFIX, '渲染器已啟動');
    }

    /**
     * 停止渲染器
     */
    stop() {
      this.isActive = false;
      if (this._startRetryTimer) {
        clearTimeout(this._startRetryTimer);
        this._startRetryTimer = null;
      }
      this._detachListeners();
      this._removeContainer();
      this.cues = [];
      this.lastDisplayedText = '';
      console.log(LOG_PREFIX, '渲染器已停止');
    }

    /**
     * 暫時隱藏/顯示（不銷毀）
     */
    setVisible(visible) {
      this.isVisible = !!visible;
      if (this.container) {
        this.container.style.display = this.isVisible ? 'flex' : 'none';
      }
    }

    /**
     * 尋找 Netflix 播放器中的 video 元素
     */
    _findVideoElement() {
      // Netflix 的 video 元素通常在特定的 player 容器中
      this.videoElement = document.querySelector('video');
    }

    /**
     * 建立字幕容器（掛在 body 上，所有關鍵樣式用 inline style 避免被 Netflix CSS 覆蓋）
     */
    _createContainer() {
      this._removeContainer();

      this.container = document.createElement('div');
      this.container.id = 'nf-dual-sub-container';
      Object.assign(this.container.style, {
        position: 'fixed',
        left: '0',
        right: '0',
        bottom: this._lastBottom || '22%',
        zIndex: '2147483646',
        display: this.isVisible ? 'flex' : 'none',
        justifyContent: 'center',
        alignItems: 'flex-end',
        pointerEvents: 'none',
        padding: '0 10%',
        boxSizing: 'border-box',
        transition: 'opacity 0.2s ease-in-out'
      });

      this.textElement = document.createElement('div');
      Object.assign(this.textElement.style, {
        display: 'inline-block',
        padding: '4px 12px',
        borderRadius: '4px',
        fontFamily: "'Helvetica Neue', Helvetica, Arial, sans-serif",
        fontWeight: '500',
        lineHeight: '1.4',
        textAlign: 'center',
        textShadow: '1px 1px 2px rgba(0, 0, 0, 0.8)',
        whiteSpace: 'pre-wrap',
        wordWrap: 'break-word',
        maxWidth: '80%',
        opacity: '0', // 有字幕時才由 _onTimeUpdate 顯示，避免出現空白底框
        transition: 'opacity 0.15s ease-in-out'
      });

      this.container.appendChild(this.textElement);
      this._attachContainer();

      // 新容器是空的：清掉上次顯示的文字，讓下一次 timeupdate 立即重繪目前字幕
      this.lastDisplayedText = '';
      this._applyStyles(); // 內含 _repositionContainer()
    }

    /**
     * 動態定位：偵測 Netflix 原生字幕位置，將覆蓋層放在其正上方
     */
    _repositionContainer() {
      if (!this.container) return;

      if (this.settings.position === 'below') {
        this._setBottom('4%');
        return;
      }

      // 優先找實際文字容器（更精確），其次找外層容器
      const nfSub = document.querySelector('.player-timedtext-text-container') ||
                    document.querySelector('[class*="timedtext-text"]') ||
                    document.querySelector('.player-timedtext');

      if (nfSub) {
        const rect = nfSub.getBoundingClientRect();
        // 元素的底部在視口下半區才採用（避免誤判大容器）
        if (rect.height > 0 && rect.bottom > window.innerHeight * 0.5 && rect.height < window.innerHeight * 0.4) {
          this._setBottom(Math.round(window.innerHeight - rect.top + 12) + 'px');
          return;
        }
      }
      // 原生字幕在兩句之間會暫時消失：沿用上一次的位置，不要跳回 22% 再跳回來（看起來像閃爍）。
      // 從未偵測到原生字幕時才 fallback：Netflix 字幕通常在底部 10–15%，設 22% 確保在其上方
      if (this._lastBottom && this._lastBottom !== '4%') return;
      this._setBottom('22%');
    }

    _setBottom(value) {
      this._lastBottom = value;
      if (this.container && this.container.style.bottom !== value) {
        this.container.style.bottom = value;
      }
    }

    /**
     * 把容器掛到正確的父元素（全螢幕時須在全螢幕元素內，否則會被遮住）。
     * 只搬移、不重建，字幕文字與透明度維持原狀，不會閃一下。
     */
    _attachContainer() {
      if (!this.container) return;
      const targetParent = document.fullscreenElement || document.body;
      if (targetParent && this.container.parentElement !== targetParent) {
        targetParent.appendChild(this.container);
      }
    }

    /**
     * 移除字幕容器（只移除自己的容器；用 getElementById 會誤刪其他實例的容器，
     * 兩個實例互刪互建就會不停閃爍）
     */
    _removeContainer() {
      if (this.container) {
        this.container.remove();
      }
      this.container = null;
      this.textElement = null;
    }

    /**
     * 套用使用者設定到字幕樣式
     */
    _applyStyles() {
      if (!this.container || !this.textElement) return;

      const fontSize = Number(this.settings.fontSize);
      this.textElement.style.fontSize = Number.isFinite(fontSize)
        ? `${Math.min(96, Math.max(12, fontSize))}px`
        : `${DEFAULT_SETTINGS.fontSize}px`;
      this.textElement.style.color = this.settings.fontColor || DEFAULT_SETTINGS.fontColor;
      this.textElement.style.backgroundColor = this.settings.bgColor || DEFAULT_SETTINGS.bgColor;
      this.container.style.opacity = String(this.settings.opacity ?? DEFAULT_SETTINGS.opacity);

      this._repositionContainer();
    }

    /**
     * 監聽事件
     */
    _attachListeners() {
      this._bindVideo(this.videoElement);

      document.addEventListener('fullscreenchange', this._onFullscreenChange);
      document.addEventListener('webkitfullscreenchange', this._onFullscreenChange);

      // 定期重新對齊 Netflix 原生字幕位置（字幕元素可能延遲出現）
      this._positionTimer = setInterval(() => this._repositionContainer(), 500);

      this.domObserver = new MutationObserver(this._observerCallback);
      this.domObserver.observe(document.body, {
        childList: true,
        subtree: true
      });
    }

    /**
     * 移除事件監聽
     */
    _detachListeners() {
      this._unbindVideo();

      document.removeEventListener('fullscreenchange', this._onFullscreenChange);
      document.removeEventListener('webkitfullscreenchange', this._onFullscreenChange);

      if (this._positionTimer) {
        clearInterval(this._positionTimer);
        this._positionTimer = null;
      }

      if (this.domObserver) {
        this.domObserver.disconnect();
        this.domObserver = null;
      }

      if (this._observerTimer) {
        clearTimeout(this._observerTimer);
        this._observerTimer = null;
      }
    }

    // ==================== 影片時間同步 ====================
    // timeupdate 在 Chrome 約每 250ms 才觸發一次，字幕會比原生字幕慢半拍出現/消失。
    // 播放中改以 requestAnimationFrame 逐格比對（二分搜尋 + 字串比較，成本極低）；
    // 暫停時停止迴圈。timeupdate 仍保留：處理暫停中跳轉，也是背景分頁（rAF 暫停）時的後備。

    _bindVideo(video) {
      if (!video) return;
      video.addEventListener('timeupdate', this._onTimeUpdate);
      video.addEventListener('seeked', this._onTimeUpdate);
      video.addEventListener('play', this._onPlay);
      video.addEventListener('pause', this._onPause);
      video.addEventListener('ended', this._onPause);
      if (!video.paused) this._scheduleFrame();
    }

    _unbindVideo() {
      this._cancelFrame();
      const video = this.videoElement;
      if (!video) return;
      video.removeEventListener('timeupdate', this._onTimeUpdate);
      video.removeEventListener('seeked', this._onTimeUpdate);
      video.removeEventListener('play', this._onPlay);
      video.removeEventListener('pause', this._onPause);
      video.removeEventListener('ended', this._onPause);
    }

    _onPlay() {
      this._scheduleFrame();
    }

    _onPause() {
      this._cancelFrame();
      this._onTimeUpdate();
    }

    _scheduleFrame() {
      if (this._frameHandle !== null) return;
      if (!this.isActive || !this.videoElement || this.videoElement.paused) return;
      this._frameHandle = requestAnimationFrame(this._onFrame);
    }

    _cancelFrame() {
      if (this._frameHandle === null) return;
      cancelAnimationFrame(this._frameHandle);
      this._frameHandle = null;
    }

    _onFrame() {
      this._frameHandle = null;
      this._onTimeUpdate();
      this._scheduleFrame();
    }

    /**
     * 依目前播放時間更新字幕（每個畫格、timeupdate、seeked 都會呼叫）
     */
    _onTimeUpdate() {
      if (!this.isActive || !this.videoElement || !this.textElement) return;

      const currentTime = this.videoElement.currentTime;
      let currentCues = findCurrentCues(this.cues, currentTime);

      // 同時出現多行字幕時，依垂直位置（上→下）重新排序，避免上下行顛倒
      if (currentCues.length > 1 && currentCues.every(c => c.position != null)) {
        currentCues = currentCues.slice().sort((a, b) => a.position - b.position);
      }

      const newText = currentCues.map(c => c.text).join('\n');

      if (newText !== this.lastDisplayedText) {
        this.lastDisplayedText = newText;

        // 只用 textContent / createElement，避免字幕內容被當成 HTML 執行；
        // white-space: pre-wrap 已能正確呈現 \n 換行
        if (newText) {
          this._renderText(newText);
          this.textElement.style.opacity = '1';
        } else {
          this.textElement.textContent = '';
          this.textElement.style.opacity = '0';
        }
      }
    }

    /**
     * 輸出字幕文字；ruby 編碼段落轉為 <ruby>基底<rt>讀音</rt></ruby>，讀音顯示在漢字上方
     */
    _renderText(text) {
      const el = this.textElement;
      if (text.indexOf(RUBY_OPEN) === -1) {
        el.textContent = text;
        return;
      }

      el.textContent = '';
      let last = 0;
      RUBY_PATTERN.lastIndex = 0;
      let m;
      while ((m = RUBY_PATTERN.exec(text)) !== null) {
        if (m.index > last) el.appendChild(document.createTextNode(text.slice(last, m.index)));

        const ruby = document.createElement('ruby');
        ruby.style.rubyPosition = 'over';
        ruby.appendChild(document.createTextNode(m[1]));
        const rt = document.createElement('rt');
        // inline style 防止 Netflix 頁面 CSS 影響讀音的顯示
        Object.assign(rt.style, {
          display: 'ruby-text',
          fontSize: '0.5em',
          lineHeight: '1',
          fontWeight: 'inherit',
          color: 'inherit'
        });
        rt.textContent = m[2];
        ruby.appendChild(rt);
        el.appendChild(ruby);

        last = RUBY_PATTERN.lastIndex;
      }
      if (last < text.length) el.appendChild(document.createTextNode(text.slice(last)));
    }

    /**
     * 全螢幕變更處理
     */
    _onFullscreenChange() {
      // 確保在全螢幕時將容器移入全螢幕元素內，否則會被遮擋
      setTimeout(() => {
        if (!this.isActive) return;

        if (this.container) {
          this._attachContainer();
          this._repositionContainer();
        } else {
          this._createContainer();
        }
      }, 500);
    }

    /**
     * DOM 變化觀察回呼
     */
    _observerCallback() {
      // Netflix DOM 變動非常頻繁，將實際檢查節流為最多每 250ms 一次
      if (this._observerTimer) return;
      this._observerTimer = setTimeout(() => {
        this._observerTimer = null;
        this._checkDomIntegrity();
      }, 250);
    }

    /**
     * 檢查影片元素與字幕容器是否仍存在，必要時重新接上
     */
    _checkDomIntegrity() {
      if (!this.isActive) return;

      // 偵測影片元素是否被替換
      if (!document.contains(this.videoElement)) {
        const newVideo = document.querySelector('video');
        if (newVideo && newVideo !== this.videoElement) {
          this._unbindVideo();
          this.videoElement = newVideo;
          this._bindVideo(newVideo);
        }
      }

      // 容器被移除或掛錯位置（例如進出全螢幕）：直接搬回去，不重建，避免字幕淡出再淡入
      if (this.container) {
        this._attachContainer();
      } else {
        this._createContainer();
      }
    }
  }

  return { Renderer, parseSubtitle };
})();
