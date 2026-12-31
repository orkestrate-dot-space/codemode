# codemode

An agent with ten MCP servers reads the description of every tool in every session, and every result of every call. With
codemode it has two tools instead. `search` finds what it needs, and `exec` runs a script that calls it, loops and combines.
Only what the script returns reaches the agent.

It connects your Liquid apps and any MCP server, so one script can use all of them:

```ts
const open = await tools.github.list_issues({ owner: 'acme', repo: 'shop' })
for (const i of open.filter((i) => i.comments > 5)) await tools.tasks.add({ title: i.title })
```

A Liquid app with several plugins keeps them apart: `tools.openswarm.worktree.create(...)`, `tools.openswarm.check.all(...)`. Scripts also have `sleep(ms)`, `map(items, fn, opts)`, `mapSettled(items, fn, opts)`, `retry(fn, opts)`, and read-only `resources.SERVER.list/read` and `prompts.SERVER.list/get`. `codemode` is the standalone multi-server MCP gateway (`tools.*`), distinct from OpenSwarm's built-in `exec`/`launch` swarm script runner (`app.*`).

```sh
codemode run - <<'TS'         # run a script from stdin (or a file path)
return await map([1, 2, 3], (n) => n * 2, { concurrency: 2 })
TS
codemode import               # auto-discover MCP configs (Claude Code, OpenCode, omp, Cursor, VS Code), read-only
codemode discover             # show what import would find, without connecting
codemode doctor               # check Liquid, Bun on PATH, and connected servers
codemode audit                # inspect the append-only 0o600 policy audit log
```

Auto-discovery also reads a project-local `.cursor/mcp.json`, and accepts JSONC comments and trailing commas in `.vscode/mcp.json` and the other configs. `import` exits non-zero when nothing was connected and there were invalid configs or failed connects. `doctor` checks `bun` with `Bun.which` and runs `bun --version` (not only the embedded runtime), prints each server as `ok (ms)` or `down (ms)` with a hint, and exits non-zero when it finds problems. Every command accepts `--help` or `-h`.

Background runs are available through the Liquid app/CLI tools `script.launch`, `script.status`, `script.cancel`, `script.suspend`, and `script.resume` (the CLI exposes them as `codemode launch`, `status`, `cancel`, `suspend`, and `resume`), and `script.preflight({ code })` is a Liquid app/CLI tool too (`codemode preflight`).

The MCP server exposes `search` and `exec`, proxies the connected servers' resources and prompts (`resources/list`, `resources/templates/list`, `resources/read`, `prompts/list`, `prompts/get`), and sends `notifications/tools/list_changed` when what is connected changes. Proxied resource URIs are `codemode://SERVER/ENCODED-URI`, and proxied prompts are named `SERVER:PROMPT`. `search` includes a server's own instructions as `// Instructions (SERVER): ...` lines (up to 500 characters). Scripts can also import local reviewed helpers from `codemode/lib/<name>.ts` (`import { ... } from 'lib/<name>'`) and page long spilled outputs with `sliceResult(id, offset, length)`. `console.log` lines also stream to the agent as MCP progress while a script runs (up to 50 chunks of 300 characters each), and still appear in the final `--- console ---` trailer.

Liquid's own commands `list`, `status`, `search`, and `run` are shadowed by codemode's. To run the Liquid command, use `codemode app <cmd>` (for example `codemode app list`).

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
`CODEMODE_MAX_OUTPUT` in `plugins/script/.env` change that for every script; run `codemode load -m "limits"` after editing that file. Tool calls have no limit unless `maxCalls` is given,
and no time limit of their own. A server has 60 seconds to start; `connect --start-seconds` changes that. Your agent may have a
time limit of its own for a tool.

## v0.2.0

This tree is ready for v0.2.0: the MCP surface proxies resources and prompts, sends live tool-list notifications, carries server instructions into `search`, streams `console` progress, and has stricter `doctor` and `import` checks. The old npm package warning below still applies.

## If you used the old npm package

codemode 0.1.0 is a new Liquid app. It does not read the settings, imported servers or plugins of the older npm CLI (`@orkestrate/codemode` 0.3.3), so connect your servers again. The tool `execute` is now `exec`, and scripts call `tools.server.tool(...)`.

The npm package `@orkestrate/codemode` stays at 0.3.3 and keeps working. Its command is called `codemode` too, so if you installed it with `npm install -g`, run `npm uninstall -g @orkestrate/codemode` first.

## License

[MIT](LICENSE)
