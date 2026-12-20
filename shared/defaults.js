/**
 * defaults.js - 共用預設值（單一來源）
 *
 * 由三處載入：
 * - content script（manifest.json 的 content_scripts，排在最前面）
 * - background/service-worker.js（importScripts）
 * - popup/popup.html（<script>）
 */

// 字幕樣式預設值
const NF_DUAL_SUB_DEFAULTS = Object.freeze({
  fontSize: 38, // px
  position: 'above', // above | below
  opacity: 0.9,
  fontColor: '#ffffff',
  bgColor: 'rgba(0, 0, 0, 0.75)'
});

// 字體大小快捷選項（px）；1.3.0 以前 settings.fontSize 也以這三個鍵儲存
const NF_DUAL_SUB_FONT_PRESETS = Object.freeze({
  small: 29,
  medium: 38,
  large: 48
});
