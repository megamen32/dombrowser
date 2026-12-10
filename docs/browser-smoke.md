# Actual browser smoke

Run the same canonical launcher check locally and in CI:

```bash
npm ci --prefix engine --include=dev --no-audit --no-fund
npm ci --prefix adapters/scramjet --include=dev --no-audit --no-fund
CHROME_BIN=/usr/bin/google-chrome bash scripts/check-browser.sh
```

Use Linux, a non-root user, Node.js 22+, the Go version from `go-engine/go.mod`, `flock`, and an installed Chrome that can run with its sandbox. The script does not install a browser or disable its sandbox. The official Ubuntu 24.04 GitHub runner image includes Google Chrome; its installation script sets `CHROME_BIN=/usr/bin/google-chrome` ([image software](https://github.com/actions/runner-images/blob/main/images/ubuntu/Ubuntu2404-Readme.md), [installation source](https://github.com/actions/runner-images/blob/main/images/ubuntu/scripts/build/install-google-chrome.sh)). The script still checks that the executable exists.

The runner is `test-fixtures/server-browser/canonical_launcher_probe.mjs`. It owns its native engine, adapter, launcher state, Chrome viewer and browser sessions. It opens the plain canonical root in a clean browser with no URL fragment or saved capabilities. It checks automatic launcher issuance without native allocation, automatic blank warmup, URL entry while the real launch response is held, rendered IANA DOM, DOM → Screen → DOM on the same native session, reload, a new tab reusing the existing session, expiration recovery, and cleanup. It does not use a production service or production capability.

This check needs outbound access to `https://www.iana.org/domains/reserved`. The server session is public; the reserved offline fixture remains outside that session's policy. Airlock Run remains the product's visible default shortcut, but this test does not depend on Airlock Run being reachable. A network failure fails the check; it is not converted into a skip or a success.

## Public product entry

Set `DOMBROWSER_PUBLIC_LAUNCH=true` on the frontend service to let a clean browser start from the main site address. The page automatically obtains its launcher credential through a same-origin POST and saves it internally before starting Chrome. The user does not need a private link. Existing native admission limits, durable launch recovery and per-session View authorization still apply. The test runner enables this configuration on its own isolated frontend.

## Inputs and retained output

| Environment variable | Purpose |
| --- | --- |
| `CHROME_BIN` | Installed Chrome executable; otherwise discover `google-chrome` or `google-chrome-stable` on PATH. |
| `FIXTURE_ENGINE_DIR` | Engine source and installed dependencies; defaults to this checkout's `engine`. |
| `FIXTURE_ADAPTER_DIR` | Adapter source and installed dependencies; defaults to this checkout's `adapters/scramjet`. |
| `DOMBROWSER_TEST_BINARY` and `DOMBROWSER_TEST_ASSETS` | Supply both to use an existing matching native binary and canonical assets. If neither is supplied, build both in a private temporary directory. |
| `DOMBROWSER_TEST_REPORT` | Fresh JSON output path. By default, create a unique retained directory under the caller's temporary directory. Existing evidence is not overwritten. |

The raw JSON, adjacent `.log`, and `.build.json` survive removal of the build directory. Print a readable summary with:

```bash
node scripts/browser-report.mjs /path/to/report.json
```

The report contains observed launch, DOM presentation, mode switching, reload and recovery durations. The cold allocation HTTP duration includes adapter/native work and Chrome startup; it does not isolate only Chrome process startup. This smoke is not the full complex-content or production release acceptance suite.

CI preserves the existing unit job and adds a separate Ubuntu 24.04 browser job. Its summary and artifact steps run even after failure. The artifact uploader is pinned to official [`actions/upload-artifact` v7.0.0, commit `bbbca2ddaa5d8feaa63e36b76fdaad77386f024f`](https://github.com/actions/upload-artifact/commit/bbbca2ddaa5d8feaa63e36b76fdaad77386f024f); see the [release](https://github.com/actions/upload-artifact/releases/tag/v7.0.0). Raw receipts, logs and build timing are retained for seven days.
