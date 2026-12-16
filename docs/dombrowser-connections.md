# DOMBrowser Connections

Design proposal for review, 2026-12-16. This is a contract for a future
implementation, not a description of shipped tools or a new login requirement.

## Outcome

An Airlock or BezHands developer can integrate an existing site by giving its
URL and selecting a connection. Open the actual site at full size, including
features the developer has never mapped. API wrappers and custom UI are optional.
No site-specific DOMBrowser build, additional dashboard or AI runtime. An agent
is optional; the human browser still works without one.

| Component | Owns |
| --- | --- |
| Host (Airlock, BezHands) | Identity, permitted connections, developer/user role, agent loop, model and external input providers |
| DOMBrowser | Browser UI, persistent profiles, connection catalog, launch/restore, OAuth access to this service, versioned site configuration |
| BezBrowser | Existing browser actions and page WebMCP, including equivalent Local operations where supported |
| Site integration | Launch defaults, optional site-specific presentation, sign-in UX hints and supported API adapters |
| Website | Sign-in, account identity, access checks, expiry and logout |

## What the user sees

- Opening Jira goes to the configured Jira project in the original site. If
  needed, the user signs in there. Reopening resumes the same connection while
  Jira accepts the login. An issue action absent from our API adapter must still
  work through the site's own controls.
- Google Trends can start without a sign-in, on a clean **persistent** profile.
  Its search, filters, comparison and export UI come from Google. A later
  sign-in belongs to that connection; don't demand a Google account up front.
- An assigned connection opens directly. No DOMBrowser account chooser or
  extra consent screen on every launch. Where the host already has an account
  picker, reuse it. Otherwise expose **Settings → Accounts** for selecting,
  adding, renaming or disconnecting a permitted connection. Only ask for a
  selection when ambiguous. Never guess from the last active browser tab.
- **Add account** starts clean and saves the new profile. Clean describes
  initial state, not lifetime. Closing the window is not logout. Disconnecting
  a host grant, signing out of the site and deleting local data are different
  operations. Explain their effects where users invoke them.

## Access and ownership

An external principal is not a browser profile. A BezHands secrets profile
selects the connections available to a request. Airlock supplies an authenticated
caller and authorized resource binding. Neither a display name nor an identifier
provided by an agent establishes access. Use host-authorized mappings. Don't
infer a shared identity across hosts from equal email addresses or usernames.

```text
host access context ──grants──> named connection ──owns──> durable browser profile
                                  │                         │
                              site config              live session → tabs
```

One context can allow several accounts on one site. For example a personal
context sees `work`, `personal` and `project` for the same site, while a work
context sees only `work`. Each connection has an opaque stable ID; renaming it
does not move the profile. A connection is visible in another context only by
explicit grant. Reuse the existing profile ownership/lease mechanism; opening
the same connection twice attaches to its current owner or reports a conflict,
never forks a second writer. Tab hints are not access controls.

On host-profile change or revocation, refresh available connections and stop
showing or controlling the previous profile through the old grant. Other
authorized contexts retain their own access. Do not delete a profile on revoke.
Browser access is as powerful as the selected website account; OAuth scopes
for browser operations are not fine-grained Jira permissions.

**Migration:** preserve single-URL launches and existing profile IDs. The
current Lexis app derives a profile from the Airlock caller and uses `resume`;
map that existing profile to its first connection without a new login. The
current shared DOMBrowser MCP binding is not proof of an individual caller.
Require a verified host-to-connection mapping before offering multiple accounts.

## Minimal integration contract

Illustrative data only. The host chooses the connection separately at launch.
Match the configuration to the site origin, not to page text. The existing
`url` launch is sufficient for the first working slice.

```json
{
  "id": "issue-tracker",
  "home": "https://issues.example.org/projects/TEAM",
  "authentication": {
    "kind": "interactive_browser",
    "identifierKinds": ["email", "phone", "username"],
    "inputProvider": "user"
  }
}
```

Only site ID and home are necessary for a basic connector. No login assumptions
for public pages. Optional sign-in hints describe steps the user may encounter:
identifier, password, or confirmation in an authenticator. Optional selectors
can locate the sign-in entry, the account menu and a visible signed-in state.
Selectors are presentation hints, never proof of access. Support redirects and
multi-step sign-in without requiring a single login form.

Start with the person entering sensitive values directly in the original site.
Account settings may refer to a host's contact choice; the manifest contains no
passwords, codes or authenticator seeds. A future host input provider (for
example UserIO) can notify the person that a confirmation is pending and return
completed, cancelled or expired. No mailbox/SMS access is required of the browser
or plugin. Recheck actual website state after confirmation. Keep private input
out of agent observations, plugin output and diagnostics.

## Developer experience without an embedded agent

Use one MCP surface with host-granted capabilities, not separate agent stacks.
The host runs its own code mode and model. Start with a declarative manifest.
If real Jira or Trends workflows need behavior beyond it, allow an optional
versioned JS module (TS compiled by developer tooling) for presentation and
state decisions. Input is an explicit, limited page model; output is proposed
UI changes or supported actions. No arbitrary host code execution. Site logic
lives in the integration repo, not in viewer or worker branches.

| Audience | MCP contract |
| --- | --- |
| User | Existing permitted browser operations, accounts within the current grant, available page tools. No development instructions or write tools. |
| Developer | Same runtime surface plus connector inspection, validation, preview, publication and rollback within assigned integrations. No implicit access to other accounts. |

Give developers short initialization instructions and an MCP resource such as
`dombrowser://developer/SKILL.md` containing the current schema, minimal example,
editing instructions, verification steps and rollback procedure. Also ship the
same file with the SDK for clients that don't forward MCP resources. Never rely
on the host automatically placing a resource in model context. If the host
caches tool catalogs per binding, bind development and runtime separately to
the same service and enforce permissions on every invocation and resource read.

Developer loop: read instructions → load existing revision → change manifest or
plugin → validate → preview on a clean test connection → publish that revision.
Reject stale edits, preserve the previous version and never reload an active call
on publication. Revert the connector revision without discarding user profiles.

For equally suitable agent actions prefer (1) official provider MCP, (2) the
active page's WebMCP, (3) official API, (4) ordinary browser actions. Combine
them when useful. Pick the channel that actually has the requested account and
context. A corporate API key is not a personal login. Don't repeat a write via
another channel merely because the first response was lost.

## OAuth boundary and discovery

Airlock and BezHands connect to **DOMBrowser's MCP resource**. OAuth grants
access to selected browser capabilities for authorized connections. It does
not turn a site's password form into an OAuth issuer or grant API access to
that site. A site's session stays in its profile. A host login identifies the
caller; a website login identifies the website account. Neither substitutes for
the other. Any required initial authorization belongs in host setup, not in
every launch. No second prompt when an existing valid grant suffices.

1. Enter the public MCP URL in the host. Publish protected resource metadata
   (RFC 9728) and authorization server metadata (RFC 8414). Advertise only
   implemented features. Use Authorization Code with PKCE S256, resource
   indicators (RFC 8707), exact registered callbacks and audience checks.
2. Airlock backend `9fb08d22053a`, `service/connections/mcp_resource_oauth.go`
   prefers Client ID Metadata Documents (CIMD) when available, then dynamic
   registration (RFC 7591); otherwise manual registration is necessary for a
   new client. Prefer CIMD for the first interoperability trial. Test the
   deployed Airlock and BezHands clients separately; URL-only setup is a goal,
   not a proven outcome. Pre-register known clients where needed.
3. Account mode and binding mode are independent in Airlock. Test a shared
   resource selection with personal OAuth accounts. A single personal grant
   can cover several allowed connections. Never substitute the app owner's
   account. Keep a current check of the host grant, including revoked access.
4. Before building a new issuer, test whether an existing trusted authorization
   service can represent the required principal, audience, scopes and revocation.
   If not, embed a protocol library behind DOMBrowser-owned endpoints. Keep the
   account catalog, permissions and browser orchestration product-owned.

**Unresolved host contract:** discovery registers the client, not the human.
Prove how each host establishes the principal and active secrets-profile grant
at first authorization and on later changes. A URL or caller string is not that
proof. A token for DOMBrowser does not sign a browser into protected Airlock
HTML. The [nested HTML experiment](airlock-integration-spec.md#routing-experiment-2026-12-16)
remains a separate issue. No Airlock core patch assumed.

## OAuth implementation comparison (2026-12-16)

Measured published Go module ZIPs and Rust crate archives in memory. Counted
nonblank lines including comments, not dependencies or compiled sizes. Go:
`.go` except `_test.go` and directories named test(s), testing, example(s),
mock(s), internal_test, integration, benchmark, cmd, vendor. Rust: `src/**/*.rs`
including inline tests. Gomode: `oauth/` subtree only (includes client helpers).
These are scale estimates, not comparable amounts of code to write or maintain.

| Candidate | Files | Lines | Decision factor |
| --- | ---: | ---: | --- |
| [go-oauth2 v4.6.0](https://pkg.go.dev/github.com/go-oauth2/oauth2/v4@v4.6.0) | 24 | 2,480 | Small core; verify MCP discovery, resource binding and registration work before choosing. |
| [Gomode v0.3.0](https://pkg.go.dev/github.com/maruel/gomode@v0.3.0/oauth) | 17 | 6,812 | CIMD, PKCE, resource indicators; module requires Go 1.27.1. |
| [Fosite v0.49.0](https://pkg.go.dev/github.com/ory/fosite@v0.49.0) | 140 | 13,042 | Extensible handlers, PKCE; verify remaining discovery/registration work. |
| [Authelia v0.4.7](https://pkg.go.dev/authelia.com/provider/oauth2@v0.4.7) | 383 | 70,734 | Metadata, resource indicators, dynamic registration; requires Go 1.27.0. |
| [oxide-auth 0.6.1](https://docs.rs/oxide-auth/0.6.1/oxide_auth/) | 45 | 11,845 | Pluggable server core; host supplies web and persistence adapters. |
| [oauth-as 1.2.0](https://docs.rs/oauth-as/1.2.0/oauth_as/) | 61 | 47,694 | PKCE, resource indicators, both metadata types, CIMD validation and optional DCR. Host fetches CIMD and provides policy and storage. |

DOMBrowser currently declares Go 1.25.0. First compare an in-process Go option
against `oauth-as` on the same end-to-end case. Don't add a service just for a
smaller source count. Measure **our** adapter code, runtime dependencies, build
impact, persistent state and recovery. A custom protocol implementation must
justify its cost against the same interoperability and lifecycle checks; source
line counts alone do not establish that it would be cheaper.

## Delivery and acceptance

For Local ↔ DOM/Screen, preserve the user's profile, tabs, navigation history,
drafts and scroll position. Network connections may drop during the switch;
let the site reconnect using its own recovery logic. Do not automatically
replay writes. Background network activity alone must not block a mode change
or require a second click. Test in both directions with ongoing requests and
verify the restored state in the destination. Distinguish reconnecting the same running page after a network
change from moving execution to another browser. Verify call continuity
separately; a restored URL and profile do not prove a call resumed.

1. **Browser first.** Use the browser tab inside the existing Jira and Google
   Trends applications. Verify the original UI, two accounts
   on one site, a clean third profile, restart, logout and profile switching.
   Check Local, DOM and Screen with the actual profile owner. Reject silent
   account changes. Keep each product on its existing deployment with its API tools.
2. **Host access.** Demonstrate discovery and first grant from Airlock and
   BezHands, reconnect without another site login while valid, expiry, revocation
   and switching secrets profiles. A different principal must see only their
   assigned accounts. Verify the site itself identifies the expected account.
3. **Developer workflow.** Add an independent site from its instructions without
   a browser release; compare the actual developer and user MCP catalogs and
   resource visibility, preview, publish and revert. Confirm page WebMCP works
   alongside provider tools. Verify an ordinary user cannot invoke a development
   operation even if they know its name.
4. **Regression.** Preserve standalone human use, legacy launches, existing
   Lexis sign-in and calls. Verify draft and media continuity during mode and
   tab changes. No extra panel above the original site.

References: [MCP authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization),
[OAuth security practice](https://www.rfc-editor.org/rfc/rfc9700.html), Airlock
`docs/resource-credentials.md` and AgentSDK `reference/integrations.md`.
