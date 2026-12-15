# Browser mode configuration

## Embedded application home

Use the application's HTTPS landing page as `browser_open.url`. To make Home
return there in the current tab, set the iframe `src` to
`viewer_url + '&home=' + encodeURIComponent(landingPage)`. The returned
`viewer_url` already contains a private fragment; never log it. The optional
home address belongs in that fragment, not in the query string. Use a public
landing URL without credentials. A resumed session keeps its current page
until the user presses Home. Reloading the frame retains its setting when
session storage is available. Standalone viewers and frames without a valid
home address keep the browser start page. No per-site browser code is needed.

The Go-backed browser, its web adapter and the worker gateway use the same startup environment variables:

| Variable | User-visible mode | Protocol value | Default when absent |
| --- | --- | --- | --- |
| `DOMBROWSER_ENABLE_SCRAMJET` | Local / Scramjet | `scramjet` | enabled |
| `DOMBROWSER_ENABLE_DOM` | DOM from the server browser | `dom` | enabled |
| `DOMBROWSER_ENABLE_SCREEN` | Screen / image stream from the server browser | `pixels` | enabled |

Values are trimmed and case-insensitive. `true` and `1` enable a mode; `false` and `0` disable it. An explicitly empty value, any other spelling, or all three disabled is a startup error. Omitting all three preserves the existing three-mode default. A Scramjet-only configuration is valid; it cannot create a server session. With Screen as the only enabled server mode, a new server session starts in Screen without passing through DOM.

For the production server-only application:

```dotenv
DOMBROWSER_ENABLE_SCRAMJET=false
DOMBROWSER_ENABLE_DOM=true
DOMBROWSER_ENABLE_SCREEN=true
```

Set these values consistently on the native Go worker, web adapter and pool gateway. The adapter intersects its own policy with the worker's `allowedModes` advertisement; it never grants a mode that either side has disabled. Disabled modes are hidden from the menu and rejected by the backend. Go also checks direct MCP/public/private display requests and does not silently select a disabled full-Screen fallback. Canvas and video regions inside a permitted DOM presentation remain supported. Remote `DOM_GO_ENGINE_URL` hops require HTTPS with normal certificate verification. Plain HTTP is accepted only for literal `127.0.0.1`, `[::1]`, or `localhost` on the same host; a private network alone does not encrypt capabilities or browser state.

The settings are read at process startup. A container image may provide them through `ENV`, and deployment settings may override them when starting that same image. The runtime-generated web shell does not need a frontend rebuild just to change this policy. A normal process restart applies an environment change; editing the environment of an already running process does not.

## Canonical server-only entry

When Scramjet is disabled, the adapter serves the server viewer at the primary `/`; `/view` remains a compatible alias and the viewer normalizes back to `/`. Viewer HTTP and WebSocket traffic stays on that primary origin. Resource delivery keeps its separately configured origin. Do not make `CLIENT_FIRST_ORIGIN` and `CLIENT_FIRST_MIRROR_ORIGIN` equal or combine the resource host with the primary viewer host. The reverse proxy must forward WebSocket upgrades for primary `/view-api/ws` as well as ordinary viewer API traffic.

Session creation retains the existing private authority: Unix-socket `/new`, or the authenticated pool launcher. Public `/new` cannot mint a browser. The private launcher creates an ordinary server session through `open-server`, with an exact persistent operation ID. It does not import empty Local data or enter DAV1/CST migration. Empty URL opens `about:blank`; the authenticated viewer can then navigate through its address bar.

Private launch callers first send `/new` with `{ "prepare": true, "url": "…", "mode": "dom" }` (URL and mode are optional). This returns `prepared: true`, `launchToken`, `openOperationId`, `targetURL`, `mode`, and the selected `nativeInstanceId` for a direct worker, without allocating a browser. The caller must retain that exact descriptor before sending `/new` with `{ "launchToken": "…" }`. The signed token binds the original operation, native incarnation, URL, mode and adapter/backend route. Reusing the token after a lost response or adapter restart cannot rediscover and substitute a new worker. The durable pool owns its original worker binding when the adapter points to a pool. A raw `openOperationId` alone cannot start a server browser. A missing, changed or expired preparation fails before allocation; never replace an uncertain launch with another preparation automatically. The successful launch still returns the session-scoped `url`.

The exact native built-in test URL `https://demo.invalid/fixture` is available only through this private native preparation path. Other reserved domains, Local requests and ordinary public URL validation keep their existing restrictions.

The launch response contains a session-scoped View link on the primary origin. The capability is in the fragment, never a request-line query, and is remembered in that tab's session storage. An unauthenticated visit to the public root is not permission to allocate a browser. On reconnect the existing capability returns to the same live server session; a frontend restart adopts only an actual live ordinary native session, never a prepared migration copy. Native sessions remain owned by their native lifetime/explicit close rather than being retired merely because the web adapter restarts.

Disabling Scramjet disables its transport and transfer entry points, Local return, and automatic idle return. The old primary Scramjet service worker only handles its own `/~/sj/` routes and passes `/`, `/view` and `/view-api/` through. This change does not clear client storage, unregister unrelated workers, or discard retained migration journals.

There is no recovery-only Local GUI in the server-only shell. If an application has previously admitted a Local transfer whose outcome is still pending, drain or resolve that exact transfer before disabling Scramjet. Existing Local journal and backup bytes remain on the device. Resuming that Local journal currently requires re-enabling Scramjet with the same keys and origins; it is not permission to start a fresh operation or erase the retained data. Authenticated native/pool ownership recovery and cleanup remain operator tools, but the server-only root does not claim to complete a Local journal. Do not remove the deployment's existing active-session and transfer-drain checks.

## Legacy Node backend

The older in-process Node/Playwright engine retains its original all-three-modes behavior for its ordinary MCP/profile application. It rejects a non-default enabled-mode set at that native-engine entry point with a clear instruction to select the Go backend. This is deliberate: its independent automatic rendering fallback must not silently bypass an application policy. A Scramjet-only adapter does not load that native engine at all, so Local-only use remains valid and reports zero native capacity. Local-to-Node migration is disabled and rejected before any destination is created: the legacy backend has no inert deferred-activation contract. The Go-backed path supports every nonempty configured mode combination. Existing CST/Local migration work remains separate from server-only acceptance.
