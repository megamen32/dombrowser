# Security boundary

- Run Chromium as an unprivileged user with its sandbox enabled.
- Standalone MCP binds only to loopback and shares one authenticated tenant.
  Run a separate instance and state directory for each unrelated tenant.
- A native worker must only be reachable from trusted application adapters.
  Protect its service credential and TLS private key; use certificate validation.
- Never accept an owner identifier supplied directly by an untrusted browser client.
- Browser profile directories contain sensitive site state. Keep them private;
  do not include them in logs, backups intended for publication, or Git.
- The public URL mode rejects private and special-use network destinations.
  Only a DNS answer to an address the operator named in `allow` is exempt;
  a private literal URL is always refused.
  A site registry is operator-controlled, not an untrusted URL allowlist.
- Do not expose Chromium DevTools endpoints or the native worker publicly.
