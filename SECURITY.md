# Security

Read this before you connect something to codemode:

- **Scripts are confined, and what you connect is not.** A script has no files, network, processes or keys of its own. The Liquid
  apps and MCP servers it calls run as your user, or on someone else's computer, and can do whatever they can do there. Connect
  only what you trust.
- **What only reads is what the server says.** codemode lets scripts use tools that are marked as read-only at once. It does not
  check that the mark is true.
- **Anything else needs your yes.** `codemode allow` and `connect --writes` ask in your terminal, and only a typed `yes` counts.
  The terminal check opens the terminal fd and requires `isatty`, so piped answers and options cannot count.
  This keeps an agent from giving itself permission in passing. It is not a wall: an agent that can use your shell runs with your
  rights and could change codemode itself.
- **What tools return can try to steer your agent.** Text from a web page, an issue or an email may hold instructions. The more a
  script may change, the more that can do.
- **Keys are kept in plain text** in `plugins/servers/.env`, which Git ignores. Name them with `${NAME}` when you connect a
  server. A key typed straight into a `connect` command is saved with the connection. Local MCP servers start with a minimal
  environment: `PATH`, `HOME` and the variables you pass with `--env`, not codemode's whole environment.
- **OAuth tokens are kept in plain text** in a `0600` file under the servers plugin's data folder (`plugins/servers/oauth.ts`).
  They are not encrypted; protect access to your user account and that data folder. OAuth cross-origin header stripping drops
  custom headers when discovery or token requests redirect to another origin, so a key for one host is not sent to another.
- **Long results are kept in files** on your computer, not encrypted. Spill files use `0600` and 128-bit CSPRNG ids.
- **Every call and resource/prompt access is audited.** The append-only `0600` `audit.jsonl` records tool calls, resources/
  prompts and allow/deny decisions without inputs, results or secrets, and hash-chains entries so edits or gaps are detectable.

codemode is a Liquid app, so [Liquid's security page](https://github.com/orkestrate-dot-space/liquid/blob/main/SECURITY.md) applies
too.

## Reporting a vulnerability

Please email **support@orkestrate.space** with a description and steps to reproduce it. Don't open a public issue.
