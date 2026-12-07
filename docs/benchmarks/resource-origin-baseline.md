# Resource Origin measurements (server 100, 2026-12-07)

## Baseline, a578eba
Real Pikabu: 12,670 recorded DOM nodes, 79 inline stylesheets / 82,772
bytes, external main stylesheet CSSOM SecurityError, 51 image elements,
zero embedded image payloads. Normal Chromium used Roboto/Open Sans.

## Resource slice, isolated
Real Pikabu capture: cross-origin main CSS 706,371 bytes, 24 captured
responses, 23 unique blobs / 1,562,321 bytes; 11 of 15 rewritten image
references in the recorded full snapshot ready. No capture failures in that
sample. Existing hybrid fallback prevented delivery in that particular run.
Subsequent real-site run had no usable full snapshot; do not treat capture
metrics as a verified end-to-end live preview.

Deterministic two-origin fixture: exact measured geometry and font, 0
pixels exceeding RGB difference threshold 20 at 420x240, CSS, import, TTF
and raster all fetched from upstream exactly once. Dynamic image mutation
also replayed. 4 initial contract tests RED, then GREEN.

Full baseline npm test: 12/17 passed, five failures.
Candidate before adding visual fixture to npm test: 16/21 passed, same
five test names (native frame AX, hybrid stale ref, live viewer AX,
owner profile, and two-owner AX actions). Visual fixture passed separately.
No production deployment or real ChatGPT CSP validation performed.

Additional RED/GREEN regression: rrweb defaults to waiting for full load.
On the real Pikabu page, readyState remained interactive and takeFullSnapshot
failed with "please take full snapshot after start recording". A fixture
with a stalled image reproduced the defect. recordAfter: DOMContentLoaded
passes that test. The next live Pikabu navigation timed out at the existing
16-second timeout; the real-site visual gate is still open.
