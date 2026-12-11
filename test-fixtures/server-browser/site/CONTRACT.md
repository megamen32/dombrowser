# Local server-browser fixture contract v1

This site is a deterministic application for exercising DOM and Screen presentation of the **same running native browser**. It does not choose a DOMBrowser mode or create a browser session. Its source is self-contained; media and configuration come from the fixture server. No test result is implied by the presence of these files.

## Server inputs and files

Serve this directory unchanged on one or two local HTTP(S) origins. Before each module, `/fixture-config.js` must define:

```js
globalThis.FIXTURE_CONFIG = {
  version: 1,
  primaryOrigin: 'http://127.0.0.1:PORT_A',
  secondaryOrigin: 'http://localhost:PORT_B',
  role: 'primary', // 'secondary' on the other server
  runId: 'unique-server-run-id'
};
```

Origins have no trailing slash; `secondaryOrigin` may equal, or be omitted to use, `primaryOrigin`. The same `runId` is required on both origins. The normal entry is primary `/index.html`. The files are `index.html`, `main.js`, `frame-one.html`, `frame-one.js`, `frame-two.html`, `frame-two.js`, `page-two.html`, `page-two.js`, `fixture-common.js`, and `fixture.css`.

The main document on A embeds `/frame-one.html` on B, which embeds `/frame-two.html` back on A. The leaf uses local `/media/fixture.webm`, with `/media/fixture.mp4` as a format fallback. Both are the supplied six-second, silent, 320 × 180, 15 fps color clip; `/media/manifest.json` describes exact probes. There are no CDN, font, analytics, remote image, remote media, service worker, fetch, or WebSocket dependencies in site code. Frame status messages remain inside this tree and require the exact parent origin, child window, run ID and parent document marker.

## Readiness and diagnostics

Each document has a non-writable, frozen `window.__DOMBROWSER_FIXTURE__` object with one method, `snapshot()`. This returns a detached copy; it does not expose actions. Read it in the **original native source document** for authoritative application state. A copied status label or the mirror's own JavaScript cannot establish source continuity.

Every snapshot includes `version`, `runId`, `documentRole`, `servingRole`, `bootId`, `origin`, `url`, `ready`, `error`, `revision`, `actionSequence`, `lastAction`, `viewport`, `resizeEvents`, and the last eight `events`. `lastAction` is `{sequence, name, trusted, result}` and `trusted` comes from the actual received DOM event. `viewport` includes `width`, `height`, `scrollX`, `scrollY`, and `devicePixelRatio`. The fresh random `bootId` exists only in that document's memory; no storage or restore path copies it into new documents.

Visible common selectors are `#document-marker`, `#document-role`, `#ready-state`, `#action-count`, `#viewport-value`, and `#last-action`. `body[data-fixture-ready]` is `loading`, `ready`, or `error`. Main readiness requires both nested frames and real leaf video metadata. Failure to obtain these in 12 seconds is visible as an error. Frame one has `child`; main has `frames.outer` and `frames.leaf`. These are exact-origin status reports, delayed by up to roughly 100 ms per level, not a replacement for direct native frame inspection.

## Actions and expected state

| Area | Viewer input target | Native observable result |
| --- | --- | --- |
| Canvas | `#canvas-step` | `canvas.phase` advances modulo 4; `canvas.frameSeq` increases; the central filled rectangle changes color. Initial phase 0 and frame 1. |
| Canvas animation | `#canvas-animate` | Toggles `canvas.animating`; while running the original canvas advances at approximately 150 ms intervals. It starts stopped. |
| Form draft | `#text-input`, `#text-area`, `#choice-select`, `#check-input`, `#range-input` | `form.text`, `note`, `choice`, `checked`, and numeric `range` reflect native values. `#range-value` is visible. |
| Form submit | `#form-submit` | `form.submissions` increments; `form.submitted` contains the exact five submitted values; `#form-result` shows them without navigation. |
| Dynamic DOM | `#add-item`, `#remove-item`, `#dynamic-list [data-item-id]` | `dynamic.count`, `ids`, and `selected` agree with `#dynamic-count`, the list, and `#selected-item`. Initial IDs are `[1,2]`. |
| Conditional DOM | `#toggle-details` | Toggles `dynamic.detailsVisible` and `#dynamic-details.hidden`. |
| Delayed DOM | `#schedule-update` | After 500 ms, `delayed.completed` increments, `pending` becomes false, and `#delayed-result` changes. Useful for a controlled viewer disconnect. |
| First frame | `#outer-frame` → `#frame-one-input`, `#frame-one-button` | Native frame-one `input` and `counter` change; `#frame-one-result` agrees. |
| Nested media | `#outer-frame` → `#inner-frame` → `#video-play` / `#video-pause` | Native leaf `video.paused` and actual playback state change. Playback starts only through user action. |
| Deterministic seek | Same leaf → `#video-seek` | Pauses and seeks exactly **2.5 s**; await native `seeking:false`, actual paused state and a decoded green frame. |
| Media reset | Same leaf → `#video-restart` | Pauses and seeks to **0 s**. It does not auto-play. |
| Scroll | `#scroll-bottom`, `#scroll-top`, ordinary wheel over root or a frame | Root/frame `viewport.scrollY` changes. Root bottom target is `#scroll-target`; nested targets are `#frame-one-bottom` and `#frame-two-bottom`. |
| Resize | Resize the actual viewer/browser surface | Native `viewport` and `resizeEvents` identify whether the resize reached the source. |
| Navigation | `#navigate-page-two` | A real `/page-two.html` document with role `page-two` and a new boot marker. Controls: `#page-two-input`, `#page-two-button`, `#page-two-result`. |
| Back / reload | `#history-back`, `#return-home`, `#reload-document` | Native history navigation or new document. Back may legitimately restore a previous marker via BFCache; a full reload must create a new marker. |

`#main-canvas` has intrinsic size 480 × 240. Probe inside its central rectangle, e.g. native canvas point `(120,90)`, after accounting for viewer scaling and borders. Phase colors are red `#d32f2f`, green `#16a34a`, blue `#2563eb`, yellow `#eab308`; the text/frame counter is outside this solid probe patch.

`#nested-video` exposes actual native media state in `video`: `paused`, `currentTime`, `duration`, `readyState`, `networkState`, `ended`, `muted`, `videoWidth`, `videoHeight`, `metadataLoaded`, `seeking`, `decodedFrames`, `presentedFrames`, `frameCallbacks`, `requestState`, `seekTarget`, `error`, and `currentSrc`. Counters come from browser media APIs, not a synthetic timer; unavailable counters are null. `#video-state` shows a readable subset. Match the displayed video region to the native paused/seeked source, not merely an advancing timestamp or independently replaying mirror video. The supplied manifest's video patch is `(24,24)`: red at 0.5 s `[211,47,47]`, green at 2.5 s `[22,163,74]`, blue at 4.5 s `[37,99,235]`, tolerance 24 per channel.

## DOM ↔ Screen continuity acceptance

Before a mode switch, record native session/tab/loader identities, all three native document `bootId` values, typed drafts, canvas phase, frame-one counter, media paused/time state, and scroll positions. Change mode through the real DOMBrowser viewer UI. Require the same native session, tab and live documents, unchanged application state, visible canvas/video agreement, and working input afterward in both modes. Keep these records separate from viewer document IDs, which may change legitimately.

User interactions must go through the displayed viewer surface; diagnostic evaluation is read-only. Do not call fixture handlers or use synthetic events to claim routed native input. Navigation intentionally changes document identity; presentation switches must not. The fixture contains no browser runner and cannot itself prove the DOMBrowser transport, source liveness, reconnect behavior, or pixel correctness. Those require the separate native browser test harness.
