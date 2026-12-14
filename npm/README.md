# Codemode

Give an agent two MCP tools. It can search a catalog, then run JavaScript that calls the tools it found. Change discovery, policy and result formatting with Plugins while the MCP session stays open.

Run the prebuilt CLI with Node.js 18+ on Linux or macOS 11+ (x64 and arm64) or Windows x64. No Rust installation or install scripts required.

```sh
npx @orkestrate/codemode
npx @orkestrate/codemode --demo search math
npx @orkestrate/codemode --demo execute 'return await tools.call("math_add", {a: 2, b: 3})'
```

The normal registry starts empty. Review your client config before importing it. Imported servers run local commands under your user account.

```sh
npx @orkestrate/codemode --state-dir /absolute/path/to/state import ./client-config.json
npx @orkestrate/codemode --state-dir /absolute/path/to/state search
```

Use that same state directory in your MCP client.

```json
{
  "mcpServers": {
    "codemode": {
      "command": "npx",
      "args": ["-y", "@orkestrate/codemode@0.3.3", "--state-dir", "/absolute/path/to/state", "mcp"]
    }
  }
}
```

This Rust-based CLI replaces the v0.2 TypeScript package. Clients now see both `search` and `execute`. Use a fresh state directory and import trusted stdio servers. See the [full guide](https://github.com/orkestrate-dot-space/codemode/blob/v0.3.3/README.md) for Plugins and configuration.
