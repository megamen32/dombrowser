# DOMBrowser architecture decisions

| Decision | Status |
| --- | --- |
| [0001 — One browser tab strip and settings menu](0001-browser-controls.md) | Accepted |
| [0002 — Embed the engine directly in each Airlock app](0002-direct-airlock-workspaces.md) | Accepted |
| [0003 — Manual switches may disconnect the source](0003-manual-network-switch.md) | Accepted |

Before changing a listed path, compare the proposed behavior with the record.
A path match prompts review; it does not by itself mean a violation.

For a new architectural choice, add `NNNN-short-name.md` here and link it
above. Include a title, date, `**Status:**` and `**Touches:**` with paths
relative to the Git root. Explain the problem, decision, alternatives, trade-offs
and an observable acceptance check. Link other repositories rather than naming
their files as local paths. Update anchors when code moves.

Use `Proposed` until accepted. To reverse an accepted decision, record the
reason in a new ADR, link both ways, and mark the old one `Superseded by …`.
Keep the original rationale available.
