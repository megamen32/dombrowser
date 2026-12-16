# DOMBrowser workspace

Open `~/dombrowser/` for the whole workspace. It is a directory of independent
repositories: run Git, builds and tests in the relevant child. The shared
workspace is not a dependency between products.

| Directory | Responsibility |
| --- | --- |
| `browser/` | DOMBrowser engine, profiles, viewers, Connections and the published Go client |
| `airlock/` | Optional shared provider, host integration and dashboard checks |
| `bezbrowser/` | Browser actions, cursor, MCP, extension and the Embedded bundle |
| `site-assistant/` | Independent agent, widget, usage and owner controls |
| `site-analytics/` | Reserved for independent intent analytics when it gets its own repository |

Google Trends and Jira belong to `AIfence/apps/`. Reuse their production
deployments, not a copy under `airlock/`. See the
[integration contract](airlock-integration-spec.md). Put temporary worktrees
in `~/worktrees/<repo>/<task>/`, and builds and runtime data outside this root.
