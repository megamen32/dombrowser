#!/usr/bin/env bash
set -euo pipefail

repo_root="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
cd "$repo_root"

if [[ $# -gt 1 || ( $# -eq 1 && "${1:-}" != --install ) ]]; then
  printf 'Usage: bash scripts/check.sh [--install]\n' >&2
  exit 2
fi

# Repeated local checks reuse existing dependencies. Installation is explicit;
# never let it modify dependencies linked from a running release.
if [[ ${1:-} == --install ]]; then
  for package in engine adapters/scramjet; do
    if [[ -L "$package/node_modules" ]]; then
      printf 'Refusing dependency installation through %s/node_modules symlink\n' "$package" >&2
      exit 2
    fi
  done
  npm ci --prefix engine --include=dev --no-audit --no-fund
  npm ci --prefix adapters/scramjet --include=dev --no-audit --no-fund
fi

# These checks have no live browser or deployment prerequisite. The separate
# sandboxed native acceptance runner supplies its own explicit opt-in inputs.
unset CHROME_BIN RRWEB_BUNDLE REWRITE_BUNDLE FRAME_DOM_BUNDLE STORAGE_CODEC_BUNDLE
unset CANONICAL_ASSETS PUBLIC_WEB_TEST PUBLIC_WEB_TEST_URL PUBLIC_WEB_TEST_TEXT
unset DOM_GO_TEST_BINARY DOM_GO_TEST_ASSETS STAGE_BINARY STAGE_URL
unset DOMBROWSER_ENABLE_SCRAMJET DOMBROWSER_ENABLE_DOM DOMBROWSER_ENABLE_SCREEN DOMBROWSER_PUBLIC_LAUNCH

npm run build:page-state --prefix engine
cmp engine/vendor/bezbrowser-webmcp.js adapters/airlock-client/bezbrowser-webmcp.js
git diff --exit-code -- engine/page-state.js engine/tab-strip.js
npm run check:cookie-bridge --prefix adapters/scramjet
node scripts/vendor-browser-core.mjs

assets="$(mktemp -d "${TMPDIR:-/tmp}/dombrowser-check-assets.XXXXXX")"
trap 'rm -rf -- "$assets"' EXIT
node go-engine/build-assets.mjs "$assets"
for generated in "$assets"/*.js; do
  node --check "$generated"
done

node --test --test-concurrency=1 --test-timeout=90000 \
  engine/admission.test.mjs \
  engine/session-lifecycle.test.mjs \
  engine/mirror-memory.test.mjs \
  engine/view-token.test.mjs \
  engine/test-widget-ax.test.mjs \
  engine/mode-policy.test.mjs \
  engine/mode-shell.test.mjs \
  engine/embed-host.test.mjs \
  engine/live-mode-policy.test.mjs \
  engine/live-launcher.test.mjs \
  engine/network-policy.test.mjs \
  engine/tab-strip.test.mjs \
  adapters/airlock-client/embed.test.mjs \
  engine/legacy-mode-policy.test.mjs \
  engine/server-ui-regressions.test.mjs \
  adapters/scramjet/go-backend-modes.test.mjs \
  adapters/scramjet/go-backend-hello-url.test.mjs \
  adapters/scramjet/server-launch-token.test.mjs \
  adapters/scramjet/server-launcher.test.mjs \
  adapters/scramjet/public-launcher.test.mjs \
  adapters/scramjet/owner-session.test.mjs \
  adapters/scramjet/server-only-http.test.mjs \
  adapters/scramjet/viewer-shell.test.mjs \
  pool/pool.test.mjs \
  pool/go-front-routing.test.mjs \
  pool/go-handoff.test.mjs \
  pool/open-operations.test.mjs \
  pool/open-operations-save.test.mjs \
  pool/open-recovery.test.mjs \
  pool/private-upstream.test.mjs \
  pool/server-launch-routing.test.mjs \
  pool/storage-return-routing.test.mjs
npm run test:storage --prefix adapters/scramjet

(
  cd adapters/airlock-client
  GOTOOLCHAIN=auto go vet ./...
  GOTOOLCHAIN=auto go test -race ./...
)

(
  cd go-engine
  go vet ./...
  go test -race -p 1 -count=1 -timeout=8m ./...
)
