# codemode

An agent with ten MCP servers reads the description of every tool in every session, and every result of every call. With
codemode it has two tools instead. `search` finds what it needs, and `exec` runs a script that calls it, loops and combines.
Only what the script returns reaches the agent.

It connects your Liquid apps and any MCP server, so one script can use all of them:

```ts
const open = await tools.github.list_issues({ owner: 'acme', repo: 'shop' })
for (const i of open.filter((i) => i.comments > 5)) await tools.tasks.add({ title: i.title })
```

A Liquid app with several plugins keeps them apart: `tools.openswarm.worktree.create(...)`, `tools.openswarm.check.all(...)`. Scripts also have `sleep(ms)`, `map(items, fn, opts)`, `mapSettled(items, fn, opts)`, `retry(fn, opts)`, and read-only `resources.SERVER.list/read` and `prompts.SERVER.list/get`.

```sh
codemode run - <<'TS'         # run a script from stdin (or a file path)
return await map([1, 2, 3], (n) => n * 2, { concurrency: 2 })
TS
codemode import               # auto-discover MCP configs (Claude Code, OpenCode, omp, Cursor, VS Code), read-only
codemode doctor               # check Liquid, Bun, and connected servers
codemode audit                # inspect the append-only 0o600 policy audit log
```

Background runs are available through the Liquid app/CLI tools `script.launch`, `script.status`, `script.cancel`, `script.suspend`, and `script.resume` (the CLI exposes them as `codemode launch`, `status`, `cancel`, `suspend`, and `resume`), and `script.preflight({ code })` is a Liquid app/CLI tool too (`codemode preflight`). The MCP server exposes only `catalog.search` and `script.exec`. Scripts can also import local reviewed helpers from `codemode/lib/<name>.ts` (`import { ... } from 'lib/<name>'`), page long spilled outputs with `sliceResult(id, offset, length)`.

codemode is a [Liquid](https://github.com/orkestrate-dot-space/liquid) app: its source is yours, and an agent can change it
while it works. An agent that runs scripts over its tools by itself does not need codemode. Connect it to your apps directly.

## Install

You need Linux or Mac, [Git](https://git-scm.com/downloads) and [Bun](https://bun.sh). Then:

```sh
curl -fsSL https://github.com/orkestrate-dot-space/liquid/releases/latest/download/install.sh | sh -s github.com/orkestrate-dot-space/codemode
```

**Already have an old npm `codemode`?** If `command -v codemode` points to the global `@orkestrate/codemode` v0.3.3, run `npm uninstall -g @orkestrate/codemode` first; the two commands clash.

This brings [Liquid](https://github.com/orkestrate-dot-space/liquid) too if you don't have it. If you do,
`liquid install github.com/orkestrate-dot-space/codemode` is enough. codemode needs Liquid 0.4.0 or newer. To update an older one,
run [Liquid's install line](https://github.com/orkestrate-dot-space/liquid#install) first.

Then connect what you use, and add codemode to your agent:

```sh
codemode connect notes                                     # a Liquid app, by its name
codemode connect files -- npx -y @modelcontextprotocol/server-filesystem ~/Documents
codemode connect linear --url https://example.com/mcp --header Authorization='Bearer ${LINEAR_KEY}'
codemode mcp --help                                        # how to add codemode to your agent
```

The `npx` example needs Node.js and npm on your `PATH`; if you do not have them, use `bunx` instead of `npx`.

`codemode apps` lists the Liquid apps you could connect, `list` shows what is connected, and `disconnect NAME` ends it.

Keys belong in `plugins/servers/.env` in codemode's folder (`~/.local/share/liquid/apps/codemode`), as `LINEAR_KEY=...`, and are named with `${LINEAR_KEY}`. Run
`codemode load -m "a key"` after you change that file. To sign in through the browser for an HTTP server, connect it with
`codemode connect NAME --url URL --oauth`; if the sign-in ends, run `codemode login NAME` to sign in again.

## What scripts may do

A script has no files, network, processes or keys of its own. It reaches the tools of what you connected, and of a Liquid app
only those that the app shows to agents.

Tools that say they only read can be used at once. Any other tool is refused, and the refusal names it and says how to allow it.
Many servers do not say which of their tools only read, so you will often have to allow those too.

| | |
|---|---|
| `codemode allow github create_issue` | that tool |
| `codemode allow github` | every tool of it, also those it gets later |
| `codemode connect github --writes -- ...` | the same, from the start |
| `codemode deny github delete_repo` | not that one, whatever else is allowed |
| `codemode deny github` | back to reading only |

`allow` and `connect --writes` ask you in the terminal, and only a typed `yes` counts. There is no option that says yes, and an answer
that is piped in is not read, so a script cannot set this up for you either.

This keeps an agent from giving itself permission in passing. It is not a sandbox: an agent that can use your shell runs with
your rights, and one that is set on it could change codemode's source or start the servers itself. Whether a tool only reads is
what its server says.

## Limits

None is a ceiling. A script stops after 600 seconds and shows 40,000 characters of its result, unless `exec` is given another
`timeoutSeconds` or `maxOutput`; 0 is no limit. A longer result is kept in a file. `CODEMODE_TIMEOUT_SECONDS` and
`CODEMODE_MAX_OUTPUT` in `plugins/script/.env` change that for every script. Tool calls have no limit unless `maxCalls` is given,
and no time limit of their own. A server has 60 seconds to start; `connect --start-seconds` changes that. Your agent may have a
time limit of its own for a tool.

## If you used 0.3.3 or older

codemode 0.4.0 is a new program. It does not read the settings, imported servers or plugins of the older ones, so connect your
servers again. The tool `execute` is now `exec`, and scripts call `tools.server.tool(...)`.

The npm package `@orkestrate/codemode` stays at 0.3.3 and keeps working. Its command is called `codemode` too, so if you installed
it with `npm install -g`, run `npm uninstall -g @orkestrate/codemode` first. Its source and guide are under the tag
[`v0.3.3`](https://github.com/orkestrate-dot-space/codemode/tree/v0.3.3).

## License

[MIT](LICENSE)
