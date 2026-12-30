#!/usr/bin/env bash
set -euo pipefail

bezbrowser="$1"
output="$2"
sha="$(git rev-parse HEAD)"
archive="dombrowser-linux-amd64-$sha.tar.gz"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
stage="$work/tree"
mkdir -p "$stage"/{bin,static,evidence} "$output"

# Stage tracked sources only. Credentials and profiles stay on the host.
git archive HEAD adapters engine go-engine/build-assets.mjs | tar -x -C "$stage"
npm ci --prefix "$stage/engine" --omit=dev --no-audit --no-fund
npm ci --prefix "$stage/adapters/scramjet" --omit=dev --no-audit --no-fund
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go -C go-engine build -mod=readonly -trimpath \
  -o "$stage/bin/dombrowser-go" ./cmd/stage

(
  cd "$stage"
  unset DOMBROWSER_ENABLE_SCRAMJET DOMBROWSER_ENABLE_DOM DOMBROWSER_ENABLE_SCREEN DOMBROWSER_START_URL
  node go-engine/build-assets.mjs go-assets
  cp go-assets/viewer.html static/viewer.html
  node --input-type=module <<'JS'
import {writeFileSync} from 'node:fs';
import {buildClientViewer, buildLiveViewer} from './engine/viewer-bundle.mjs';
writeFileSync('static/local.html', buildClientViewer());
writeFileSync('static/mirror.html', buildLiveViewer(true, {publicLaunch: true}));
JS
  rm -r go-engine
)

node "$bezbrowser/scripts/context-extension.mjs" "$stage/extension"
cmp "$stage/extension/bezbrowser.js" "$stage/engine/vendor/bezbrowser-webmcp.js"
cp "$bezbrowser/LICENSE" "$stage/extension/LICENSE"
printf '%s\n' "$sha" > "$stage/evidence/source"

tar -czf "$work/$archive" -C "$stage" .
mv "$work/$archive" "$output/$archive"
(cd "$output" && sha256sum "$archive" > "$archive.sha256")
