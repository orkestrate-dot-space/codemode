# This app runs on Liquid

Agents use this app and change it while it runs, and so can you. Edit it here, then run `./codemode load -m "why"`.
Saving a file changes nothing until then. If the new version doesn't work, the running one carries on and you are told
why.

This copy is yours to change. When the app gets in your way or lacks something, change it instead of working around
it.

Do not run `./codemode allow` or `connect --writes`, or change `plugins/policy`, to get past a refusal. What scripts may change is
for the person you work for to decide.

| To change | Edit |
|---|---|
| what a script has besides `tools`, such as a helper | `globals` in `plugins/script/index.ts` |
| virtual `lib/` & `sdk/` imports, preflight, `sliceResult` | `plugins/script/index.ts` (`sdks`/`sdk` RPCs in `plugins/servers/index.ts`) |
| how long a script may run and how much it shows, for every script | `plugins/script/.env`, or the top of `plugins/script/index.ts` |
| which calls are refused | `may` in `plugins/policy/index.ts` |
| how the person is asked | `plugins/policy/terminal.ts`; the `codemode` command passes on which terminal it is |
| how tools are found and ranked | `score` in `plugins/catalog/index.ts` |
| how a tool is shown | `signature` there, and `plugins/catalog/types.ts` |
| what `connect` takes, how servers are started, how long a list of tools is kept | `plugins/servers/index.ts` |
| what agents are told of the connected servers before they search | `plugins/agents/index.ts` |
| how the tools of a server are named in scripts | `named` in `plugins/servers/index.ts` |
| what a script gets from an answer | `plugins/servers/value.ts` |
| MCP over HTTP & OAuth | `plugins/servers/http.ts`, `plugins/servers/oauth.ts` |
| config auto-import & `doctor` | `plugins/import/index.ts` |
| policy audit log | `audit.jsonl` in `plugins/policy` folder (`audit` tool) |
| the processes of the local servers | `plugins/liquid/pipes`. **Any change there restarts all of them** |

A call goes `script.exec` > `policy.run` > `servers.use` > `pipes.ask`, or HTTP. `servers.use` refuses anyone but `policy`.

Scripts run in Psychoscript, and `health` in `plugins/script/index.ts` runs one before each load. The tests are `bun test`, about
20 seconds, on a copy with a home folder of its own.

## Liquid

- **Plugins & layout:** Plugins are discovered under `plugins/` (including nested folders; discovery stops inside any
  folder with `plugin.json` or a builder-matched entrypoint like `index.ts`, `server.ts`, `index.py`, `server.py`, or
  `package.blood`). Official plugins from `liquid-plugins` live in `plugins/liquid/<name>/`; app and external Git
  plugins live in `plugins/<name>/`.
- **Direct vs builder plugins:** Direct runnable plugins need only `{ "run": [...] }` in `plugin.json` and speak
  JSON-RPC 2.0 (`protocolVersion: 2`) over stdio. Builder plugins declare `"role": "builder"` and `"match"`. There is
  no app-level `"language"` requirement.
- **Process & swap boundaries:** Keep plugins cohesive rather than splitting every small file into its own OS process.
  A load restarts only the plugins that changed, and in-memory variables are lost. Save durable data in a state, and
  reattach to long-running external worker/process jobs by **job ID** rather than expecting live closures across swaps.
  When a state's format changes, bump `{ "state": { "notes": 2 } }` in `plugin.json` and implement `convert`
  (`state/migrate`).
- **Keep long-lived resources isolated:** Put anything that stays open (a browser, socket, or connection) in a small
  plugin that only holds it, and open it in `start()` (`lifecycle/activate`). For exclusive resources like a port, add
  `{ "single": true }` to `plugin.json`. For MCP servers, run `./codemode add pipes`.
- **Stage 0 direct plugin gotchas:** For direct `{ "build", "run" }` plugins, `build` runs in `plugins/<name>/` and
  default `"keep"` is `["."]`. For compiled builds (Cargo/Rust), always set `"keep": ["target/release/<bin>"]` so build
  artifacts aren't copied into `data/programs/<hash>/`. Use `appDir()` (from `initialize`) to read files outside
  `plugins/`, and `folder()` (`dataDir`) for persistent plugin files. Always log to `stderr`, never `stdout`.
- **Discover, add, and remove plugins:**
  - `liquid search <query>` finds official plugins, builders, and templates. Plugins that others made for an app have the
    GitHub topic `<app>-plugin`.
  - `./codemode add NAME` puts an official plugin in `plugins/liquid/<name>/` and loads it (pass `--no-load` to inspect
    first). `./codemode add LINK` puts one from Git in `plugins/<name>/`, and none of it runs until you load: read it first.
  - `./codemode remove NAME` removes a plugin and loads (undoable with `./codemode undo N`).
- **Verify, inspect, and roll back:**
  - `./codemode check` builds and validates edits without switching versions.
  - `./codemode status --live` shows running PIDs, in-flight calls, and active contributions (`host/inspect`).
  - `./codemode versions`, `show N`, `undo N [--restore-state]`, and `back N [--restore-state]` inspect and revert
    changes.
  - Add `"test": [...]` in `liquid.json` to run tests automatically before `load`, `update`, and `apply`.
  - Test tools against isolated data with `LIQUID_DATA=$(mktemp -d)` so you don't touch real saved state.
- **Collaborate and share:** `./codemode copy NAME` creates an isolated working copy. `./codemode show LINK` /
  `./codemode apply LINK` inspect and merge changes from another copy. `./codemode show N --patch` exports a patch.

If a tool of the app has the same name as one of these commands, the tool wins. Put `app` in front for the command, as
in `./codemode app add LINK`.

Keep this file useful to the next agent.

Docs: `./codemode docs` (app guide), `./codemode docs languages` (JSON-RPC 2.0 & builder contract), `liquid search`.
