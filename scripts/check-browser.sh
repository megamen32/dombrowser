#!/usr/bin/env bash
set -euo pipefail
umask 077

repo_root="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
cd "$repo_root"
if [[ $# -ne 0 ]]; then
  printf 'Usage: bash scripts/check-browser.sh\nConfigure CHROME_BIN and optional DOMBROWSER_TEST_{BINARY,ASSETS,REPORT}.\n' >&2
  exit 2
fi
if [[ "$(uname -s)" != Linux || "$(id -u)" -eq 0 ]]; then
  printf 'The browser smoke requires a non-root Linux user and sandboxed Chrome.\n' >&2
  exit 2
fi
for tool in node flock go; do
  command -v "$tool" >/dev/null || { printf 'Required executable is missing: %s\n' "$tool" >&2; exit 2; }
done
node -e 'if(Number(process.versions.node.split(".")[0])<22)throw Error("Node.js 22 or newer is required")'

export CHROME_BIN="${CHROME_BIN:-$(command -v google-chrome || command -v google-chrome-stable || true)}"
if [[ -z "$CHROME_BIN" || ! -x "$CHROME_BIN" ]]; then
  printf 'Set CHROME_BIN to an installed sandbox-capable Chrome executable.\n' >&2
  exit 2
fi
export FIXTURE_ENGINE_DIR="$(node -p 'require("node:path").resolve(process.argv[1])' "${FIXTURE_ENGINE_DIR:-$repo_root/engine}")"
export FIXTURE_ADAPTER_DIR="$(node -p 'require("node:path").resolve(process.argv[1])' "${FIXTURE_ADAPTER_DIR:-$repo_root/adapters/scramjet}")"
if [[ ! -f "$FIXTURE_ENGINE_DIR/node_modules/rrweb/dist/rrweb.umd.min.cjs" || ! -d "$FIXTURE_ADAPTER_DIR/node_modules" ]]; then
  printf 'Install the existing dependencies first: npm ci --prefix engine; npm ci --prefix adapters/scramjet\n' >&2
  exit 2
fi
# The explicit native tab regression is mandatory in this browser gate, even
# when its viewer run uses prebuilt binary/assets.
export RRWEB_BUNDLE="$FIXTURE_ENGINE_DIR/node_modules/rrweb/dist/rrweb.umd.min.cjs"
go_root="$(CDPATH= cd -- "$FIXTURE_ENGINE_DIR/../go-engine" && pwd)"
if [[ -n "${DOMBROWSER_TEST_BINARY:-}" && -z "${DOMBROWSER_TEST_ASSETS:-}" || -z "${DOMBROWSER_TEST_BINARY:-}" && -n "${DOMBROWSER_TEST_ASSETS:-}" ]]; then
  printf 'Supply DOMBROWSER_TEST_BINARY and DOMBROWSER_TEST_ASSETS together, or neither.\n' >&2
  exit 2
fi

# Reports survive removal of the private build and Chrome profile directory.
if [[ -z "${DOMBROWSER_TEST_REPORT:-}" ]]; then
  report_dir="$(mktemp -d "${TMPDIR:-/tmp}/dombrowser-browser-report.XXXXXX")"
  export DOMBROWSER_TEST_REPORT="$report_dir/report.json"
else
  export DOMBROWSER_TEST_REPORT="$(node -p 'require("node:path").resolve(process.argv[1])' "$DOMBROWSER_TEST_REPORT")"
fi
if [[ -e "$DOMBROWSER_TEST_REPORT" || -e "$DOMBROWSER_TEST_REPORT.log" || -e "$DOMBROWSER_TEST_REPORT.build.json" ]]; then
  printf 'Use a fresh report path; existing evidence will not be overwritten: %s\n' "$DOMBROWSER_TEST_REPORT" >&2
  exit 2
fi
mkdir -p -- "$(dirname -- "$DOMBROWSER_TEST_REPORT")"
exec > >(tee "$DOMBROWSER_TEST_REPORT.log") 2>&1
printf 'Retained browser report: %s\n' "$DOMBROWSER_TEST_REPORT"

# Keep Chrome's Unix socket paths short even in a deeply nested CI checkout.
build_dir="$(mktemp -d /tmp/db-ci.XXXXXX)"
trap 'rm -rf -- "$build_dir"' EXIT
mkdir "$build_dir/t"
export TMPDIR="$build_dir/t"
native_seconds=0
assets_seconds=0
provided=false
if [[ -z "${DOMBROWSER_TEST_BINARY:-}" ]]; then
  export DOMBROWSER_TEST_BINARY="$build_dir/dombrowser"
  export DOMBROWSER_TEST_ASSETS="$build_dir/assets"
  start=$SECONDS
  go -C "$go_root" build -trimpath -o "$DOMBROWSER_TEST_BINARY" ./cmd/stage
  native_seconds=$((SECONDS-start))
  start=$SECONDS
  env -u DOMBROWSER_ENABLE_SCRAMJET -u DOMBROWSER_ENABLE_DOM -u DOMBROWSER_ENABLE_SCREEN -u DOMBROWSER_START_URL \
    node "$go_root/build-assets.mjs" "$DOMBROWSER_TEST_ASSETS"
  assets_seconds=$((SECONDS-start))
else
  provided=true
  export DOMBROWSER_TEST_BINARY="$(node -p 'require("node:path").resolve(process.argv[1])' "$DOMBROWSER_TEST_BINARY")"
  export DOMBROWSER_TEST_ASSETS="$(node -p 'require("node:path").resolve(process.argv[1])' "$DOMBROWSER_TEST_ASSETS")"
fi
if [[ ! -x "$DOMBROWSER_TEST_BINARY" || ! -f "$DOMBROWSER_TEST_ASSETS/viewer.html" || ! -f "$DOMBROWSER_TEST_ASSETS/widget.html" ]]; then
  printf 'Native binary or canonical viewer assets are missing.\n' >&2
  exit 2
fi
start=$SECONDS
native_regressions='TestExplicitTabActivationLive|TestViewerTabPolicyLive|TestMCPSlowChromeStartupLive'
(
  cd "$go_root"
  go test -race -mod=readonly -p 2 -count=1 -v -run "^(${native_regressions})$" -timeout 120s . ./cmd/stage
)
native_regression_seconds=$((SECONDS-start))
node --input-type=module - "$DOMBROWSER_TEST_REPORT.build.json" "$native_seconds" "$assets_seconds" "$provided" "$native_regression_seconds" "$native_regressions" <<'NODE'
import {writeFileSync} from 'node:fs';
const [file,native,assets,provided,nativeRegression,regressionNames]=process.argv.slice(2);
writeFileSync(file,JSON.stringify({profile:'canonical-launcher-build-timing-v1',provided_artifacts:provided==='true',native_build_seconds:Number(native),asset_build_seconds:Number(assets),native_regression_seconds:Number(nativeRegression),native_regression:regressionNames.replaceAll('|',' + ')},null,2)+'\n',{flag:'wx',mode:0o600});
NODE
node --test adapters/scramjet/local-tools.test.mjs
node test-fixtures/server-browser/canonical_launcher_probe.mjs
if [[ -n "${DOMBROWSER_TEST_ISSUER:-}" ]]; then
  node test-fixtures/server-browser/connections.mjs "$DOMBROWSER_TEST_ISSUER" "$DOMBROWSER_TEST_BINARY" "$DOMBROWSER_TEST_ASSETS"
fi
