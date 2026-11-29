# Security

Report vulnerabilities to support@orkestrate.space. Include what you ran,
what you expected, and what happened; reports are kept confidential.

In scope:

- Sandbox isolation (`psychoscript` running in a secret-free Bun Worker, `maxToolCalls`, `attachcall` caps).
- Project `.codemode.json` trust gating (`~/.config/orkestrate/codemode-trusted.json`, `0o600`).
- Loopback HTTP `/mcp` protections (`Host` / `Origin` checks, `0o600` Bearer token auth).
- OAuth 2.1 discovery/DCR/PKCE validation and `0o600` token storage (`~/.config/orkestrate/codemode-auth.json`).

Out of scope: downstream third-party MCP servers and the actions performed by their tools.

There is no bounty program.
