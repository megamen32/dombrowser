# DOMBrowser: ordinary application pages in Airlock

Approved direction, 2026-12-16. Implementation and acceptance are separate. The
identity/embedding experiment below gates the routing design, not the removal
of the unwanted UI. This document is the handoff and acceptance contract.

## Existing Airlock applications (2026-12-16)

Decision and rationale: [ADR-0001 — One browser tab strip and settings menu](adr/0001-browser-controls.md).

**Integration boundary:** Airlock itself cannot be modified for this project.
Use its existing user-authorized routes and native application dependencies.
An Airlock user opening Trends or Jira must not have to open the DOMBrowser
application separately. Signing in to an external site remains independent.

Google Trends and Jira use `RegisterWorkspace` from the v0.4.0 Go client on
their original deployments. Preserve their existing forms and data tools;
pin the original form in the same native tab list as the website. Do not
implement tabs in app templates. Connections belong in the browser settings,
not below the viewer. Keep the form usable while the browser starts.
Google Trends keeps Analytics and the HasData connection. Jira resolves the
selected cloud ID against the caller's authorized sites before opening its
dedicated profile. Browser login is independent of the read-only Jira API.
`read_site` reads the same personal tab. The browser iframe and the existing
interface stay mounted when switching. Test the actual dashboard with
`airlock-dombrowser/deployment/yc44/check.py`.

The app's protected `/browser` loads the engine directly through its own
Airlock MCP binding. App-local storage scopes persistent profiles to the
signed-in person, authorized site and connection name. A shared engine does
not require an Airlock application inside another application. Do not try to
discover other containers. Bind the deployment using Airlock settings.

**Single-entry acceptance:** test with a clean Chrome
profile, sign into Airlock only, and open each original app without priming the
provider. Fail on any extra page, provider sign-in prompt, or unavailable
address bar. Check Settings → Connections, retained drafts and profile
isolation with a second user. A successful `read_site` alone proves only the
server path.

## Optional native provider pilot (historical)

Airlock can run without the browser. One separately deployed DOMBrowser app
registers the engine MCP resource; other apps register only the
[Go client](../adapters/airlock-client/README.md) (`v0.1.0`). An administrator
binds each consumer to that deployment after deploying it. `RegisterApp` is
not an installer. A provider source or image change invalidated both pilot
bindings until the new deployment was assessed and selected again.

Native `CallTool` preserved both the calling application and initiating human.
The provider maps those identities and a named account slot to an opaque
handle and a separate random engine profile in PostgreSQL. Only the human can
list their connections at `/connections` and open `/view?handle=…`. The
application receives no raw engine control URL. The initial login must be able
to open the provider as a top-level page because the Airlock relay expects a
dashboard parent. The browser has no model or chat dependency.

Two separate pilot apps using the same `primary` slot read the Lexis Voice
sign-in form and the Google Trends trending page with different handles.
The IANA test connection reopened `/domains` rather than its home page after
the provider container was replaced. This proves provider persistence with
the engine still running. It does not establish vendor login, cross-app
account sharing, or automatic installation. The pilot uses an existing external
engine; packaging Chromium inside this rootless Docker deployment still needs
a supported execution environment. No Kubernetes deployment was tested.

## User experience and ownership

See [DOMBrowser Connections](dombrowser-connections.md) for the proposed
cross-host account model, developer interface and OAuth discovery. This is
independent of the nested Airlock HTML experiment below.

- Airlock owns chat, identity, authorization, the app origin and backend. Its
  right pane gives the browser the entire available area. No extra call bar,
  coaching panel, floating buttons or duplicate site controls.
- DOMBrowser owns site presentation, navigation, tab lifecycle and mode changes.
  It must work standalone, embedded without AI, and with arbitrary integrations.
  No product names, selectors, business prompts or domain branches in the engine.
- For agent control reuse BezBrowser MCP and page-declared WebMCP, including the
  compatible Local adapter. An app page uses the same tab, snapshot, click, type
  and navigation operations as a third-party site. No second control protocol.
- Each product owns its own private repo, domain logic, API client, prompts,
  authorized tools and optional HTML. The first is `airlock-lexisvoice`;
  the second pilot is Google Trends. No OpenUI, agent-generated screens,
  UI builder or new tool family for creating interfaces in this scope.

## One origin, ordinary routes

Airlock AgentSDK v0.15.0 already serves HTML, static assets and JSON through
`RegisterRoute` and `RegisterStaticAsset`. Obtain the synchronized app origin
at runtime via `AgentURL()` / `AgentURLFromContext(ctx)`. See SDK `SKILL.md`
(RegisterRoute), `reference/html-ui.md`, `ingress.md`, `caller.md` and
`suggested-prompts.md` in the app's pinned toolchain.

| Route | Responsibility |
| --- | --- |
| `/` | Authenticated shell hosting the viewer. Never launch this shell recursively inside itself. |
| `/app/` | Optional standalone HTML workspace on the same origin. Only add when there is a useful independent workflow. |
| `/api/…` | App-owned authorized handlers sharing caller-scoped domain services with chat tools. |
| `/static/…` | Versioned public assets only, without private data. |

No additional server, DNS zone, special `App` rendering mode or separate MCP is
required by this design. A normal app URL is the preferred path, **subject to
the following experiment**. App root and integration Home are distinct.

## First gate: identity and embedding

1. Use an isolated test user and a protected HTML route with a caller-specific
   marker, editable input and same-origin action. Establish the authenticated
   baseline via Airlock and a signed-out control. A JSON probe alone proves
   neither HTML embedding nor inherited identity.
2. From an authenticated dashboard load the real shell, then the protected page
   in Local (Scramjet), DOM and Screen. Record origin, route, HTTP outcome,
   visible marker, any login/ancestor denial, and MCP read, click, type and
   readback. Repeat after reload, mode handoff and reopening. A successful
   wrapper response, public asset, simulated dashboard or CLI-only call is
   insufficient. Verify a second user cannot see the first user's marker.
3. Check actual ancestor policy, auth relay, same-origin API requests and the
   lifetime of the user grant. The SDK's trusted parent handshake expects the
   dashboard, not an arbitrary nested viewer. A caller snapshot is not a
   transferable login. Local and remote Chromium have different storage.
4. If direct access fails, document the failing boundary before choosing a
   supported, caller-scoped delivery path. Evaluate a host-supported app launch
   or request delegation with the same authorized handlers. Do not copy browser
   cookies, put secrets in launch URLs, weaken access to public, or assume a
   host extension exists. Keep changes in the applications and DOMBrowser.

## Launch contract (proposal, not a shipped API)

```json
{
  "tabs": [
    {"url":"https://example.test/app/", "pinned":true},
    {"url":"https://vendor.example/", "active":true}
  ],
  "home":"https://vendor.example/"
}
```

- Keep legacy single-URL launches working. The optional pinned page is first;
  the original vendor page is active by default. Without a workspace launch
  only the original site. Keep the existing standalone Home behavior.
- Apply the existing URL and session policy to every entry. Validate the whole
  launch before changing state. Reject conflicting active flags. Pinned tabs
  survive ordinary close and restore; focus an existing tab on resume, without
  duplicates or discarding user-added tabs, drafts or navigation history.
- DOM and Screen share Chromium. Switching focus to another tab must not close,
  reload, mute or transfer an active media peer. Local remains the execution
  owner of device media. On failure retain the last usable source and drafts.
  The current single-tab committed handoff restriction is a known gap: test
  multi-tab state and rollback explicitly, not just changing the active label.
- Exercise the same contract with two unrelated products and one standalone
  launch. New integrations require no browser release or new control verbs.

## First consumer: Lexis Voice

1. Preserve the deployed source in a separate private Git repository before
   edits. Exclude credentials, `.airlock/local`, downloaded toolchains and
   build products. Keep the existing Airlock deployment binding and app URL.
2. Remove the coaching panel, its polling script, static registration and
   UI-only `/brief` handler. Keep the original site full-height, its own start
   controls and microphone. Keep chat preparation, not a hardcoded coach.
3. Read the actual selection and the provider's current scenario, client,
   position, character, situation and minimum/maximum goals. Use stable IDs
   where available; resolve ambiguity from the visible page, never guess from
   a matching name. Fall back to the page if the API lacks context. Remove the
   fixed template search, numbered-name dependency, role branches and canned
   plans. Support newly published trainers without code changes.
4. Before a call the **left chat** should give a short concrete example even
   if the source already has a description. Include what is sold, to whom,
   deal size or other useful constraints, allowed concessions, objective and
   opening line. Mark invented details as practice assumptions; do not override
   known facts. Offer a plan, then tailor questions, objection responses and
   next step on request. Do not start a paid call merely to prepare it.
5. Verify whether Airlock can deliver a proactive message to the correct
   conversation. A suggested prompt only fills a composer. Avoid duplicates on
   reconnect and cross-chat delivery. If no supported event exists, report the
   limitation; user-initiated chat preparation is not automatic delivery.
6. After hangup offer a transcript-based review against the goals. Distinguish
   provider scores, unavailable scores and the assistant's own assessment.
   Keep personal history distinct from company analytics. Keep existing access
   tiers and require explicit intent for changes. Catalog coverage is not proof
   that all provider operations have run.

## Sequence and evidence

1. Product source preservation and UI cleanup; run the routing experiment in
   parallel where independent. Record before/after user-visible evidence.
2. Implement the smallest verified launch and restore contract. Test pure
   decisions first; isolate real browser checks. Publish to main, pass required
   CI, deploy and validate the installed release through the consuming app.
3. Verify chat preparation with an unknown trainer, changed selection, missing
   product and a completed training. Check actual chat tool receipts and visible
   answer. Validate tab changes during speech, mute, scrolling, hangup and
   return from history. Repeat on the second product when provided.
4. Record outstanding results here or in the linked project plan. Clean up
   only owned temporary resources after preserving sources and unique results.

### Baseline on 2026-12-16

- Existing DOMBrowser main `94b4ec0` passed a single-tab training, history
  return and device-audio mode changes. This does not prove multi-tab handoff.
- Airlock has `/` and `/brief`, no dedicated `/app/` yet. The authenticated
  `GET /brief` returned JSON with the selected client and training goals; a
  signed-out GET returned 401. The latter's ancestor policy allowed self,
  Airlock dashboards and Telegram Web, not the DOMBrowser origin. Check the
  authenticated HTML policy separately.
- A real chat question invoked preparation, catalog and two API reads. The
  configured provider advertised 27 operations. The current UI panel, poller
  and template-specific logic remain pending removal at this baseline.

### Routing experiment, 2026-12-16

**Direct URL launch does not inherit the dashboard login.** In an authenticated
Airlock dashboard, a temporary `AccessUser` HTML form at `/app/` accepted input
and returned the submitted value via a same-origin GET. The signed-out HTML
request also returned HTTP 200, but served the authentication relay, not the
form. The relay expects the dashboard origin as its messaging peer.

The same dashboard then embedded an isolated DOMBrowser viewer launched by
the app's existing MCP binding with that exact URL. In both DOM and Screen,
`browser_snapshot` returned the dashboard's `/login` page (six nodes), not
the form. The dashboard run switched to Local but sampled the viewer before
the handoff finished. In a separate run of the app-issued viewer, waiting for
the Local address bar to become editable and navigating to `/app/` returned
to `/login` (Airlock title, zero accessible nodes in `browser_snapshot`).
At the time, the Local MCP bridge forwarded only snapshot and click.
No protected field was available for MCP input. Identity continuity, second-user
isolation and successful nested readback remain unproven.

Local now forwards `browser_type` with a fresh field ref to the active viewer.
`adapters/scramjet/viewer.js` maps native fields, ARIA controls and clickable
cards, returns selection flags, rechecks element identity and shows a temporary
pointer in the outer viewer on clicks and typing. The pointer contains no field
text. Reload the viewer after upgrading its scripts. The separately deployed
Lexis app exposes this through `fill_training_field` without submitting a form.

Keep the application workspace optional. Before enabling it, establish a
supported, scoped Airlock launch or delegation with the platform owner. A
different URL path alone does not solve authentication. The ordinary website
and chat-only integration do not depend on this feature.
