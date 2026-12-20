/**
 * tests.js - 字幕解析器與渲染器測試（由 tests/index.html 載入）
 */
(async function () {
  'use strict';

  const { parseSubtitle, Renderer } = SubtitleRenderer;
  const RUBY = (base, reading) => '' + base + '' + reading + '';

  const tests = [];
  const test = (name, fn) => tests.push({ name, fn });
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const nextFrames = (n = 2) => new Promise(r => {
    const step = () => (--n <= 0 ? r() : requestAnimationFrame(step));
    requestAnimationFrame(step);
  });

  function assertEqual(actual, expected, label = '') {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a !== e) throw new Error(`${label}\n  預期: ${e}\n  實際: ${a}`);
  }
  function assertClose(actual, expected, label = '') {
    if (Math.abs(actual - expected) > 1e-6) throw new Error(`${label}\n  預期: ${expected}\n  實際: ${actual}`);
  }

  // ==================== WebVTT ====================

  test('WebVTT：基本時間與多行文字', () => {
    const cues = parseSubtitle('WEBVTT\n\n1\n00:00:01.500 --> 00:00:03.000\n第一行\n第二行\n\n01:02:03.004 --> 01:02:04.000\nB');
    assertEqual(cues.length, 2);
    assertClose(cues[0].startTime, 1.5);
    assertClose(cues[0].endTime, 3);
    assertEqual(cues[0].text, '第一行\n第二行');
    assertClose(cues[1].startTime, 3723.004);
  });

  test('WebVTT：BOM、CRLF、HTML 實體與標籤', () => {
    const cues = parseSubtitle('﻿WEBVTT\r\n\r\n00:00:01.000 --> 00:00:02.000\r\n<i>Tom &amp; Jerry</i>&lrm;\r\n');
    assertEqual(cues.length, 1);
    assertEqual(cues[0].text, 'Tom & Jerry‎');
  });

  test('WebVTT：<ruby> 振り仮名', () => {
    const cues = parseSubtitle('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n<ruby>漢字<rt>かんじ</rt></ruby>です');
    assertEqual(cues[0].text, RUBY('漢字', 'かんじ') + 'です');
  });

  test('WebVTT：line: 位置', () => {
    const cues = parseSubtitle('WEBVTT\n\n00:00:01.000 --> 00:00:02.000 line:85% align:center\nA');
    assertEqual(cues[0].position, 85);
  });

  // ==================== TTML ====================

  const ttml = (body, ttAttrs = '', head = '') =>
    `<?xml version="1.0" encoding="utf-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:tts="http://www.w3.org/ns/ttml#styling"
    xmlns:ttp="http://www.w3.org/ns/ttml#parameter" ${ttAttrs}>
  <head><styling>${head}</styling></head>
  <body><div>${body}</div></body>
</tt>`;

  test('TTML：tick 時間（自訂 tickRate）與 dur', () => {
    const cues = parseSubtitle(ttml(
      '<p begin="20000000t" end="30000000t">A</p><p begin="50000000t" dur="10000000t">B</p>',
      'ttp:tickRate="10000000"'
    ));
    assertClose(cues[0].startTime, 2);
    assertClose(cues[0].endTime, 3);
    assertClose(cues[1].endTime, 6);
  });

  test('TTML：HH:MM:SS.fff 小數秒（任意位數）', () => {
    const cues = parseSubtitle(ttml('<p begin="00:00:01.5" end="00:00:02.2500">A</p>'));
    assertClose(cues[0].startTime, 1.5);
    assertClose(cues[0].endTime, 2.25);
  });

  test('TTML：HH:MM:SS:FF 影格時間使用 ttp:frameRate', () => {
    const cues = parseSubtitle(ttml('<p begin="00:00:01:12" end="00:00:02:00">A</p>', 'ttp:frameRate="24"'));
    assertClose(cues[0].startTime, 1.5); // 12 / 24
    assertClose(cues[0].endTime, 2);
  });

  test('TTML：frameRateMultiplier（29.97）', () => {
    const cues = parseSubtitle(ttml('<p begin="00:00:00:30" end="00:00:02:00">A</p>',
      'ttp:frameRate="30" ttp:frameRateMultiplier="1000 1001"'));
    assertClose(cues[0].startTime, 30 / (30 * 1000 / 1001));
  });

  test('TTML：<br/> 換行與相鄰 span 的空白', () => {
    const cues = parseSubtitle(ttml('<p begin="1s" end="2s"><span>Hello</span> <span>world</span><br/>second</p>'));
    assertEqual(cues[0].text, 'Hello world\nsecond');
  });

  test('TTML：透過 style 標記的振り仮名，略過 delimiter', () => {
    const head = `
      <style xml:id="rc" tts:ruby="container"/>
      <style xml:id="rb" tts:ruby="base"/>
      <style xml:id="rt" tts:ruby="text"/>
      <style xml:id="rd" tts:ruby="delimiter"/>`;
    const body = '<p begin="1s" end="2s"><span style="rc"><span style="rb">漢字</span><span style="rd">(</span><span style="rt">かんじ</span><span style="rd">)</span></span>です</p>';
    const cues = parseSubtitle(ttml(body, '', head));
    assertEqual(cues[0].text, RUBY('漢字', 'かんじ') + 'です');
  });

  test('TTML：region 位置，並依開始時間排序', () => {
    const body = '<p begin="3s" end="4s" region="bottom">B</p><p begin="1s" end="2s" region="top">A</p>';
    const doc = `<?xml version="1.0"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:tts="http://www.w3.org/ns/ttml#styling">
  <head><layout>
    <region xml:id="top" tts:origin="10% 10%"/>
    <region xml:id="bottom" tts:origin="10% 80%"/>
  </layout></head>
  <body><div>${body}</div></body>
</tt>`;
    const cues = parseSubtitle(doc);
    assertEqual(cues.map(c => c.text), ['A', 'B']);
    assertEqual(cues.map(c => c.position), [10, 80]);
  });

  test('無法辨識的格式回傳空陣列', () => {
    assertEqual(parseSubtitle('{"not":"subtitle"}'), []);
    assertEqual(parseSubtitle(''), []);
  });

  // ==================== 渲染器 ====================

  const video = document.getElementById('test-video');
  let fakeTime = 0;
  let fakePaused = true;
  Object.defineProperty(video, 'currentTime', { get: () => fakeTime, configurable: true });
  Object.defineProperty(video, 'paused', { get: () => fakePaused, configurable: true });

  const VTT = 'WEBVTT\n\n00:00:01.000 --> 00:00:10.000\n長的那句\n\n00:00:02.000 --> 00:00:03.000\n短的那句\n\n00:00:20.000 --> 00:00:21.000\n後面';

  function newRenderer() {
    const r = new Renderer();
    r.loadSubtitles(VTT);
    r.start();
    return r;
  }

  test('渲染器：重疊的字幕都會顯示（較早開始、較晚結束的不漏掉）', () => {
    const r = newRenderer();
    try {
      fakeTime = 2.5;
      video.dispatchEvent(new Event('timeupdate'));
      assertEqual(r.textElement.textContent, '長的那句\n短的那句');
      fakeTime = 5;
      video.dispatchEvent(new Event('timeupdate'));
      assertEqual(r.textElement.textContent, '長的那句');
      fakeTime = 15;
      video.dispatchEvent(new Event('timeupdate'));
      assertEqual(r.textElement.style.opacity, '0');
    } finally { r.stop(); }
  });

  test('渲染器：播放中逐格更新，不必等 timeupdate', async () => {
    const r = newRenderer();
    try {
      fakeTime = 15;
      fakePaused = false;
      video.dispatchEvent(new Event('play'));
      await nextFrames();
      fakeTime = 20.5; // 不發出 timeupdate
      await nextFrames(3);
      assertEqual(r.textElement.textContent, '後面');
    } finally {
      fakePaused = true;
      video.dispatchEvent(new Event('pause'));
      r.stop();
    }
  });

  test('渲染器：暫停後停止逐格迴圈', async () => {
    const r = newRenderer();
    try {
      fakePaused = false;
      video.dispatchEvent(new Event('play'));
      await nextFrames();
      fakePaused = true;
      video.dispatchEvent(new Event('pause'));
      assertEqual(r._frameHandle, null);
    } finally { r.stop(); }
  });

  test('渲染器：兩個實例不會互刪容器、不會無限重建', async () => {
    const a = newRenderer();
    const b = newRenderer();
    try {
      let creates = 0;
      for (const r of [a, b]) {
        const orig = r._createContainer.bind(r);
        r._createContainer = () => { creates++; orig(); };
      }
      document.body.appendChild(document.createElement('div')); // 觸發 MutationObserver
      await sleep(800);
      assertEqual(creates, 0, '重建次數');
      assertEqual([document.contains(a.container), document.contains(b.container)], [true, true]);
    } finally { a.stop(); b.stop(); }
  });

  test('渲染器：關閉後容器被移除再掛回，仍維持隱藏', async () => {
    const r = newRenderer();
    try {
      r.setVisible(false);
      r.container.remove();
      document.body.appendChild(document.createElement('div'));
      await sleep(600);
      assertEqual(document.contains(r.container), true, '已掛回');
      assertEqual(r.container.style.display, 'none', '維持隱藏');
    } finally { r.stop(); }
  });

  test('渲染器：容器掛回時字幕不淡出（不閃）', async () => {
    const r = newRenderer();
    try {
      fakeTime = 5;
      video.dispatchEvent(new Event('timeupdate'));
      r.container.remove();
      document.body.appendChild(document.createElement('div'));
      await sleep(600);
      assertEqual([r.textElement.style.opacity, r.textElement.textContent], ['1', '長的那句']);
    } finally { r.stop(); }
  });

  test('渲染器：原生字幕暫時消失時保留上一次位置', () => {
    const r = newRenderer();
    const nf = document.createElement('div');
    nf.className = 'player-timedtext-text-container';
    Object.assign(nf.style, { position: 'fixed', bottom: '60px', height: '40px', width: '200px' });
    try {
      document.body.appendChild(nf);
      r._repositionContainer();
      const withNative = r.container.style.bottom;
      nf.remove();
      r._repositionContainer();
      assertEqual(r.container.style.bottom, withNative);
    } finally { nf.remove(); r.stop(); }
  });

  // ==================== 執行 ====================

  const log = document.getElementById('log');
  const results = { passed: 0, failed: 0, failures: [] };
  for (const t of tests) {
    const line = document.createElement('div');
    try {
      await t.fn();
      results.passed++;
      line.className = 'pass';
      line.textContent = '✓ ' + t.name;
    } catch (e) {
      results.failed++;
      results.failures.push({ name: t.name, error: String(e && e.message || e) });
      line.className = 'fail';
      line.textContent = '✗ ' + t.name;
      const pre = document.createElement('pre');
      pre.textContent = String(e && e.message || e);
      line.appendChild(pre);
    }
    log.appendChild(line);
  }
  document.getElementById('summary').textContent =
    `${results.passed} 通過，${results.failed} 失敗（共 ${tests.length} 項）`;
  window.testResults = results;
})();
