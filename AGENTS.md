# AGENTS.md

Guidance for coding agents (and humans) working in this repository.

## Project Overview

A Chrome extension (Manifest V3) that displays a secondary subtitle track alongside Netflix's native subtitles — useful for language learning and multi-lingual viewing.

## Development Workflow

No build step. Load directly into Chrome:
1. Open `chrome://extensions/`
2. Enable "Developer mode"
3. Click "Load unpacked" and select this folder

After any code change, click the reload icon on the extension card in `chrome://extensions/`, then hard-refresh the Netflix tab.

When committing a user-visible fix or feature, bump `version` in `manifest.json` and update the version/last-updated line at the top of `README.md`.

To build the Chrome Web Store upload ZIP (runtime files only, manifest at ZIP root):
```
powershell -ExecutionPolicy Bypass -File package.ps1
```

The extension name is intentionally `雙語字幕 for Netflix` (nominative "for X" form) — do not lead with "Netflix" in the manifest name, popup title, or store listing; leading with the trademark risks Chrome Web Store rejection/takedown. `PRIVACY.md` is the privacy policy linked from the store listing and includes the non-affiliation disclaimer.

The store description text lives in `store-assets/description.zh-TW.txt` and `description.en.txt`
(plain text, pasted into the dashboard as-is). Keep them in sync with user-visible feature
changes, and keep the non-affiliation/trademark paragraph at the end.

Quick syntax validation:
```
node --check shared/defaults.js content/content.js content/injected.js content/subtitle-renderer.js popup/popup.js background/service-worker.js
```

Tests for the subtitle parsers and the renderer run in the browser (they need `DOMParser`,
real DOM and `requestAnimationFrame`). From the repo root:
```
python -m http.server 8000 --bind 127.0.0.1
```
then open `http://127.0.0.1:8000/tests/`. Results show on the page and in `window.testResults`
(`{ passed, failed, failures }`). The tab must be visible: `requestAnimationFrame` does not run
in background tabs. Add a test to `tests/tests.js` with any parser or renderer change.

`package.ps1` writes ZIP entries itself with forward slashes; do not switch it back to
`Compress-Archive`, which in Windows PowerShell 5.1 writes backslash paths (`content\content.js`).

## Repository layout

```
manifest.json            MV3 manifest
background/              service worker (install/update settings only)
content/                 content scripts + MAIN-world injected script
shared/defaults.js       default settings + font-size presets (single source for all contexts)
popup/                   toolbar popup UI
icons/                   extension icons (shipped)
store-assets/            Chrome Web Store listing: screenshots + description.zh-TW.txt / description.en.txt (not shipped)
tests/                   browser test page for parsers and renderer (not shipped)
package.ps1              builds the store upload ZIP
PRIVACY.md               privacy policy linked from the store listing
```

## Architecture

The extension spans four isolated JavaScript contexts that communicate via message passing:

```
Netflix Page (MAIN World)
    injected.js  ←→  window.postMessage  ←→  content.js (ISOLATED World)
                                                    ↕ chrome.tabs.sendMessage
                                              popup.js (Extension Popup)

service-worker.js (Background) — only writes default settings on install
```

`chrome.storage.local` is the source of truth for `isEnabled` and `settings`: the popup only
writes storage, and `content.js` applies changes from `chrome.storage.onChanged` (so every open
Netflix tab follows). `chrome.tabs.sendMessage` is used only for things that need an answer or
act on one tab (`GET_STATE`, `SET_SECOND_LANGUAGE`, `RETRY_DETECT`). The background service worker is not on the
runtime message path; it only seeds defaults on first install.

### Why the injected script exists

Chrome content scripts run in an isolated JavaScript world and cannot access `window.netflix` or intercept XHR/Fetch. `injected.js` is inserted into the MAIN world (declared as a web-accessible resource in `manifest.json`) to bridge this gap. It communicates back to `content.js` via `window.postMessage`.

### Module responsibilities

| File | Context | Role |
|------|---------|------|
| `shared/defaults.js` | Content Script, Background, Popup | `NF_DUAL_SUB_DEFAULTS` and `NF_DUAL_SUB_FONT_PRESETS`; loaded first in `content_scripts`, via `importScripts` in the service worker, and via `<script>` in the popup |
| `background/service-worker.js` | Background | Seeds default settings on install (`chrome.runtime.onInstalled`) |
| `content/content.js` | Content Script | Orchestrator — injects `injected.js`, bridges messages, owns renderer lifecycle, manages `subtitleContentCache`, detects SPA navigation |
| `content/subtitle-renderer.js` | Content Script | Parses TTML/WebVTT, renders overlay div, drives timing via `timeupdate`. Exposes `SubtitleRenderer.{Renderer, parseSubtitle}` |
| `content/injected.js` | MAIN World | Intercepts XHR/Fetch subtitle downloads, lists tracks via the Netflix Player API, performs the active track switch |
| `popup/popup.js` | Popup | UI controls, settings read/write via `chrome.storage.local` |

### Messages

| Direction | Type | Purpose |
|-----------|------|---------|
| injected → content | `SUBTITLE_TRACKS_FOUND` | Selectable tracks (`{language, bcp47, displayName}`) from `getTimedTextTrackList()` |
| injected → content | `SUBTITLE_FILE_INTERCEPTED` | A subtitle file Netflix downloaded (`{language, content}`) |
| injected → content | `SUBTITLE_SWITCH_DONE` | Active switch finished and the original track was restored |
| content → injected | `DETECT_TRACKS` | Start a fresh track-detection round |
| content → injected | `SWITCH_SUBTITLE_TRACK` | Temporarily switch the player to `{language}` to trigger its download |
| content → content | `CONTENT_INSTANCE_STARTED` | A new content-script instance announces `{id, extensionId}`; any older instance shuts itself down (see "Orphaned content scripts") |
| popup → content | `GET_STATE`, `SET_SECOND_LANGUAGE`, `RETRY_DETECT` | Popup controls (toggle and style settings go through `chrome.storage.onChanged` instead) |

`window.postMessage` traffic is tagged with `source: 'nf-dual-sub-injected'` / `'nf-dual-sub-content'`.

### Orphaned content scripts

Reloading or updating the extension does **not** stop the old content script in an open
Netflix tab: it keeps running with a dead `chrome.runtime` and can no longer receive popup
messages. Before 1.3.1 its renderer and the new one also deleted each other's container
(both looked it up by the shared ID) and recreated it every ~250 ms, so the subtitle
flashed and the toggle could not hide it. Now:
- each `content.js` instance posts `CONTENT_INSTANCE_STARTED` with a random ID and its
  extension ID (captured at startup, since an orphan's `chrome.runtime.id` is gone);
  an instance that sees a different instance ID **from the same extension ID** calls
  `shutdown()` (stops timers, destroys its renderer). The extension-ID check matters: the
  store build and an unpacked dev build share the page's `window`, and in 1.3.1 (without it)
  each shut the other down, so no second subtitle showed at all;
- `checkUrlChange()` and the injected-message handler also call `shutdown()` once
  `chrome.runtime.id` is gone;
- the renderer only ever removes **its own** container (`this.container`), never by ID.

An orphan left by a version before 1.3.1 does not know this message, so after upgrading
from one, the Netflix tab must be refreshed once.

### Enabled toggle

`setEnabled()` in `content.js` is the single entry point, called from
`chrome.storage.onChanged` on `isEnabled`. Turning it off hides the overlay **and** stops
the episode watchdog and active track switching, since a switch briefly changes Netflix's
own subtitle language. The renderer stores the state in `isVisible` and applies it whenever
the container is created, so re-creation never brings a hidden overlay back.

### Subtitle delivery flow

Netflix no longer exposes subtitle download URLs (neither in `getTimedTextTrackList()` nor
in a readable manifest), so the extension never fetches subtitles itself. The content reaches
the extension through **XHR/Fetch interception only**; tracks come only from the Player API.

1. **Passive interception** — `injected.js` monkey-patches `XMLHttpRequest` and `window.fetch`. To avoid copying and reading every Netflix API response, `mayBeSubtitleResponse()` first rejects responses by header — a deny-list of non-subtitle `Content-Type`s (JSON, HTML, JS, media, DASH manifests…) and anything over 10 MB; it is a deny-list because the subtitle CDN's `Content-Type` is not consistent. Only then is the body read, and `looksLikeSubtitleContent()` checks just the first 4 KB (BOM-tolerant). When Netflix downloads any subtitle file (WebVTT or TTML), it is detected and `SUBTITLE_FILE_INTERCEPTED` is posted to `content.js`, which caches it in `subtitleContentCache` keyed by language code.

2. **Language selection** — when the user picks a language in the popup, `selectSecondLanguage()` in `content.js` checks `subtitleContentCache` first. If found, it loads immediately; otherwise it posts `SWITCH_SUBTITLE_TRACK` to `injected.js`.

3. **Active switch** — `switchToLanguage()` in `injected.js` tries ~10 possible Player API setter method names (e.g. `setTimedTextTrack`, `selectTimedTextTrack`, …) to switch Netflix's player to that language, which triggers a subtitle download that the XHR interceptor catches. It restores the original track as soon as the interceptor catches a subtitle **whose language matches the switch target** (`pendingSwitchRestore` + `pendingSwitchLanguage`), with a 2-second timeout as a fallback, then posts `SUBTITLE_SWITCH_DONE`. The language match matters: during episode transitions Netflix concurrently downloads the *native* track, and restoring on that would abort the switch before the target language ever downloads. An intercepted subtitle with no detectable language during a pending switch is assumed to be the switch target.

4. **Cache hit after switch** — the `SUBTITLE_SWITCH_DONE` handler in `content.js` checks the cache and loads the subtitle if present.

**The "Off" track trap** — Netflix's `getTimedTextTrackList()` starts with an "Off"
placeholder track that carries the *original audio language's* bcp47 (e.g. `ja` on an
anime). Any lookup by language code must exclude it (`isOffTrack()` in `injected.js`,
which checks `isNoneTrack` plus Off/關閉 display names) — otherwise selecting the
original language matches the Off track first, the active switch flips subtitles to
"Off", Netflix downloads a near-empty placeholder file, and that ~1-cue file gets
cached in `subtitleContentCache` under the real language code, permanently shadowing
the real subtitle for the rest of the episode. Forced-narrative tracks
(`isForcedNarrative`) are excluded for the same reason. `getCurrentPlayerSubtitleLanguage()`
also returns `null` while the Off track is active so intercepted files aren't
mislabeled with its bcp47.

### Subtitle format support (subtitle-renderer.js)

Handles the two formats `injected.js` forwards, auto-detected by `parseSubtitle()`:
- **TTML/DFXP** — XML `<p>` elements; supports tick-based timing (`Nt` = N / `ttp:tickRate`, default 10,000,000), `HH:MM:SS.fff` fractional seconds, and `HH:MM:SS:FF` frames (`ttp:frameRate` × `ttp:frameRateMultiplier`, default 30)
- **WebVTT** — standard VTT cue parsing; tags are stripped and HTML entities (`&amp;`, `&lrm;`, …) decoded

Cue lookup at playback time uses binary search for performance.

**Timing** — `timeupdate` fires only about every 250 ms in Chrome, which made the second
subtitle appear and disappear noticeably later than the native one. While the video plays,
the renderer runs a `requestAnimationFrame` loop (`_scheduleFrame` / `_onFrame`) that calls
`_onTimeUpdate()` every frame; `pause`/`ended` stop it and `play` restarts it. `timeupdate`
and `seeked` stay bound as well, for seeks while paused and for background tabs where rAF
does not run. Video binding goes through `_bindVideo()` / `_unbindVideo()`.

**Japanese ruby (furigana)** — Netflix's Japanese TTML marks readings with `tts:ruby`
(`container` / `base` / `text` / `delimiter`), either directly on spans or via referenced
`<style>` elements; WebVTT uses `<ruby>…<rt>…</rt></ruby>`. Flattening these to plain
text puts the reading right after the kanji (「漢字かんじ」). The parser instead encodes each
ruby as `U+E000 base U+E001 reading U+E002` inside `cue.text`, and `_renderText()` rebuilds it
as `<ruby>`/`<rt>` via `createElement` (never `innerHTML`). Delimiter spans (fallback
parentheses) are dropped.

**Vertical ordering of stacked lines** — Netflix often emits a multi-line subtitle as
several positioned cues whose document order does *not* match their on-screen order. Each
cue records a `position` (TTML `region`/`tts:origin` Y value, or WebVTT `line:` setting).
When more than one cue is visible at once *and* all of them carry a position, `_onTimeUpdate`
sorts them top-to-bottom before rendering so the lines aren't swapped. Cues without position
data keep their original order (no regression for single-cue subtitles).

### Renderer positioning

The overlay `div` is appended to `document.body` with `position: fixed` set via **inline styles only** — never CSS classes — to prevent Netflix's page CSS from overriding it. `_repositionContainer()` runs on a 500 ms timer and tries to find `.player-timedtext-text-container` (or fallbacks) via `getBoundingClientRect()` to place the overlay just above the native subtitle. While the native subtitle is absent (between lines) the last position (`_lastBottom`) is kept; `bottom: 22%` is used only before any native subtitle has been seen, so the overlay doesn't jump up and down.

When the container is detached or sits under the wrong parent (fullscreen in/out), `_attachContainer()` moves the existing node rather than recreating it — recreation resets the text to opacity 0 and causes a visible fade-out/fade-in.

### Settings schema (`chrome.storage.local`)

```js
{
  isEnabled: boolean,
  secondLanguage: "language-code",   // BCP-47 tag, e.g. "en", "zh-Hant"
  settings: {
    fontSize: 38,                    // px (slider 18–72); popup presets 小/中/大 = 29/38/48
    position: "above" | "below",     // relative to native Netflix subtitles
    opacity: 0–1,
    fontColor: "#ffffff",
    bgColor: "rgba(...)"
  }
}
```

Defaults live only in `shared/defaults.js`. The popup keeps an in-memory copy of `settings`
and writes the merged object on every change (no read-modify-write, so fast slider drags
cannot overwrite each other). Language names in the popup come from `Intl.DisplayNames`
(Chinese name plus the language's own name), so no lookup table is needed. Before 1.3.0 `fontSize` was stored as
`"small" | "medium" | "large"`; the service worker migrates that to px on update.

### Netflix SPA considerations

- URL changes are detected in `content.js` by polling `location.href` every 1 s plus a `popstate` listener. Patching `history.pushState` in the content script does **not** work — the content script's isolated-world `history` binding never sees Netflix's own MAIN-world `pushState` calls.
- **Episode changes** (watch→watch navigation, e.g. auto-play next episode) are detected by comparing the `/watch/<id>` video ID in `checkUrlChange()`. On a change, `resetForNewEpisode()` clears `subtitleContentCache`, drops `availableTracks`, destroys the renderer, and re-posts `DETECT_TRACKS` **after a 1.5 s delay** — firing immediately tends to reach the previous episode's still-live player session and report stale tracks, which stops the retry chain prematurely. `getActivePlayer()` in `injected.js` also prefers session IDs starting with `watch` over trailer/billboard sessions.
- **Episode-change watchdog** — the subtitle reload chain (detect tracks → select language → active switch → intercept) can fail silently at several points during a transition. `startEpisodeRetry()` in `content.js` re-posts `DETECT_TRACKS` every 4 s (max 6 tries) until `showSecondSubtitle()` succeeds (`secondSubtitleLoaded` flag); each round re-enters the full chain via `handleTracksFound` → `selectSecondLanguage`. The previously selected language is preserved across episodes.
- The video element can be replaced; a `MutationObserver` in `subtitle-renderer.js` re-binds the video listeners. The observer callback is throttled (~250 ms) since Netflix mutates the DOM constantly.
- Fullscreen restructures the DOM; the renderer re-attaches after a 500 ms delay.
- Subtitle track metadata arrives asynchronously; `popup.js` retries detection up to 10 times at 2-second intervals. In `injected.js`, the video-element observer only checks added nodes on `/watch` pages (browse pages add many nodes, including billboard videos; entering a watch page also triggers `DETECT_TRACKS` from `content.js`). Every detection entry point (startup, video-element observer, `DETECT_TRACKS`) goes through `scheduleDetect()`, which uses a single timer (`detectTimer`) so repeated entry points don't stack parallel retry chains.
- `subtitleContentCache` in `content.js` persists subtitle content across language switches within the same episode; it is cleared on episode change and when leaving the watch page.
