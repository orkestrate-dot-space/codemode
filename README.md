# Codemode

Codemode is a single-tool MCP gateway built on
[Clay](https://github.com/orkestrate-dot-space/clay) v0.0.2, the
substrate underneath it. Clay's job is narrow: it loads JavaScript
modules into capability-checked isolates, lets named **plugins** (small
JSON-manifest-plus-JavaScript packages, explained below) reshape those
modules at runtime, and refuses every change until it passes admission
(schema, capability, budget, and declared-test checks). Clay knows
nothing about tools, catalogs, or scripts — that domain logic lives
here, in this crate.

Install it standalone:

```sh
cargo install --git https://github.com/orkestrate-dot-space/codemode
# installs the `codemode` binary on your PATH
```

By default `codemode` starts with an **empty tool registry**: real
users point it at their own stdio MCP servers with
`codemode import <client-config>` (below) and see only those tools.
Pass `--demo` anywhere on the command line (e.g.
`codemode --demo search math`) to also register the six built-in demo
tools (`math_add`, `kv_get`, …) — handy for trying codemode and for
running the five starter-plugin walkthroughs in this README.

Codemode itself answers one question: *how does an agent safely use a
set of host tools from inside a short JavaScript script?* The agent
discovers tools with `search`, then writes a script that calls them with
`await tools.call(name, args)` — or, for imported downstream servers,
`await mcp.<server>.<tool>(args)` (the same call through the same path). The script runs in a throwaway isolate
with no filesystem, network, environment, `eval`, or timers. Every tool
call routes back through one checked path (the `policy` slot and the
`call` effect below), so no script can reach a host tool any other way,
and plugins can reshape discovery, execution, policy, and result
shaping only through Clay admission.

This README is written for two readers:

1. **Operators/developers** who want to run Codemode from the CLI or
   over MCP and see exactly what happens (first half).
2. **Plugin authors and agents** who want to write or stack new
   behavior without changing any Rust (second half).

One running example is used throughout: searching for `math_add`, then
calling it from a script.

## Build and run

From the repository root:

```sh
cargo build

# Search the catalog (the `discover` slot). `--demo` registers the
# built-in demo tools; without it only imported servers are visible:
./target/debug/codemode --demo --state-dir /tmp/clay-codemode-smoke search math
# {"tools":[{"description":"Add two numbers: {a, b} -> {result}", ...,"name":"math_add","read_only":true}]}

# Run a script (the `execute` slot). Scripts may use
# `await tools.call(name, args)`, `console.log`, and `return <json>`:
./target/debug/codemode --demo --state-dir /tmp/clay-codemode-smoke \
  execute 'return await tools.call("math_add", {a: 2, b: 3});'
# {"error":null,"logs":[],"ok":true,"stats":{"duration_ms":5,"tool_calls":1},"value":{"result":5}}
```

Equivalently, skip the build step with
`cargo run -- --demo --state-dir /tmp/clay-codemode-smoke search math`.
The `--state-dir <path>` flag (default `./.clay-codemode`) and the
`--demo` flag may appear before or after the subcommand. `help`
prints the command list.

| Command | What it does |
|---|---|
| `search [query]` | Search tool name/description by substring (no query / empty query = all tools). Prints `{tools: [...]}` JSON. |
| `execute <code>\|-\|--file <path> [-f <path>] [--lang js]` | Run JavaScript in the sandbox. Code is one argument, `-` (stdin), or `--file <path>` / `-f <path>` (not both). Prints the ScriptResult JSON (below). A script failure is reported in the envelope (`ok: false`), not as a CLI failure. |
| `import <path>` | Import downstream stdio MCP servers from a client config into `<state-dir>/servers.json` (see "Downstream stdio MCP servers" below). |
| `inspect [--pretty]` | Print the runtime snapshot JSON (indented with `--pretty`): active plugins, every slot with its grants and layer chain, and admission history. |
| `mcp` | Run the stdio JSON-RPC MCP server (next-but-one section). |
| `skill` | Print a compact agent cheat-sheet for using and extending codemode. |
| `plugin <subcommand>` | Manage plugins (next table; `codemode plugin --help` prints the same). |

Plugin subcommands:

| Subcommand | What it does |
|---|---|
| `plugin list` | List active plugins, one per line (`(base only)` when empty). |
| `plugin list --available [--index <path>]` | List starter plugins from the index: name, slot, mode, capabilities badge (`none` / `catalog` / `call`), and description. `--index` reads a custom index file instead of the embedded one. |
| `plugin install <source> [--index <path>]` | Install a plugin from a local directory, a `github:owner/repo[/subpath][@ref]` source, or a short index name. Prints the requested capabilities and the four admission checks; activates only if admitted (non-zero exit on rejection). |
| `plugin remove <name>` (alias `plugin rm <name>`) | Remove an active plugin; previous definitions return (effects already performed are not undone). |
| `plugin new <dir> --slot <slot>` | Scaffold a plugin directory (`manifest.json` with the slot's exact schemas, a `<slot>.js` pass-through, and a passing `test/check.js`). Slot is one of `discover|execute|policy|shape`. |
| `plugin check <dir>` | Dry-run admission for a plugin directory: prints the four checks (schema, capability, budget, declared tests), then throwaway-activates on a per-process runtime, and exits 0 on pass / non-zero on rejection — without persisting or installing anything. |

The ScriptResult envelope every `execute` returns has exactly these
keys: `{ok, value, logs, error, stats: {duration_ms, tool_calls}}`.
`value` is the script's returned JSON (or `null` on failure), `logs`
collects `console.log/warn/error` lines, and `error` is a string or
`null`.

Scripts produce a value only via an explicit `return <value>;` —
expression-only scripts (no `return`) return `null`. Longer scripts
can come from stdin or a file instead of one shell argument:
`printf 'return 1;' | codemode execute -`, or
`codemode execute --file script.js` (alias `-f script.js`); passing
both inline code and `--file` is an error. Default guest limits are
2s wall time, 32 MiB memory, and 100 tool calls per script.

## The demo tools guests can call (`--demo`)

These six tools are registered in the host process **only with
`--demo`**; guest scripts reach them only via `tools.call(...)`. They
exist to demonstrate each behavior above (search, failure, mutation,
secrets). Without `--demo` the registry starts empty, so a real user
who has run `import` sees only their own downstream tools — never
`flaky_ping` or `echo_secret`:

| Tool | Read-only? | What it does |
|---|---|---|
| `kv_get {key}` | yes | Read from a demo in-memory key-value store. |
| `kv_put {key, value}` | no | Store a value. |
| `math_add {a, b}` | yes | Returns `{result: a + b}`. |
| `flaky_ping {}` | yes | Fails with a *transient* error on its first call in a process, then succeeds — the demo target for retry plugins. |
| `delete_item {key}` | no | Deletes a key (destructive — the demo target for read-only policy plugins). |
| `echo_secret {text}` | yes | Echoes text verbatim — the demo target for secret-scrubbing plugins. |

The key-value store (and the `flaky_ping` counter) live in memory for
one process: a single `execute` script sees its own writes, but separate
CLI invocations each start empty. An MCP server process, by contrast,
keeps its store for as long as it runs.

## How a script runs: effects and slots

Codemode has a **3-effect kernel** — the only code with real host
authority. Every effect call passes Clay's capability, exact-match
constraint, and budget checks before its handler runs:

| Effect | Input → output | Granted to |
|---|---|---|
| `catalog` | `{query}` → matching tool descriptors | `discover` only |
| `call` | `{tool, args}` → that tool's result | `policy` only |
| `run_script` | `{language, code}` → ScriptResult envelope | `execute` only |

Behavior above the kernel lives in four **slots** — named JavaScript
modules with fixed input/output schemas and fixed grant ceilings;
[`src/base.rs`](src/base.rs) is the authoritative contract:

| Slot | Grants | Input → output | Job |
|---|---|---|---|
| `discover` | `catalog` | `{query}` → `{tools: [descriptor]}` | Query the catalog; return matching descriptors (`{name, description, input_schema, read_only}`). |
| `execute` | `run_script` | `{code, language?}` → ScriptResult | Run the guest script, then pass the result through `shape` (below). Only `js`/`javascript` are supported. |
| `policy` | `call` | `{tool, args?}` → any JSON | Forward one tool call to the `call` effect. **This is the sole path from any guest script to a registered tool** — reshape it and you reshape what scripts may do. No guest code can skip it. |
| `shape` | *nothing* | ScriptResult → ScriptResult | Normalize/pass through the envelope. Because it holds no grants, `shape` code can never call a tool or run a script itself. |

The full path for a script that calls a tool:

```text
agent ─execute─▶ execute slot ─run_script▶ guest isolate (zero ambient authority)
                                                    │ tools.call(name, args)
                                                    ▼
                              parent Runtime.invoke("policy", {tool, args})
                                                    │ policy slot ─call effect─▶ registered tool
guest result ─▶ shape slot ─▶ agent
```

Two consequences worth internalizing before writing plugins:

- **Visibility is not authority.** A slot only receives the effects in
  its grant ceiling, and a plugin layer only receives the subset it
  declared in its manifest. `shape` plugins therefore cannot gain
  `call` at admission, no matter what their code tries.
- **Guest failures are data, not crashes.** Unsupported languages,
  guest throws, load failures, and the 2-second guest wall-time limit
  all come back as `{ok: false, error: "..."}` envelopes.

## MCP: the same two operations over stdio

`mcp` serves newline-delimited JSON-RPC 2.0 on stdin/stdout (stdout is
the protocol channel; nothing else is written there). It exposes two
tools — `search(query)` and `execute(code, language?)` — which invoke
the same `discover` and `execute` slots as the CLI, so plugins affect
MCP calls identically. Tool results carry both text `content` and the
raw result as `structuredContent`; a ScriptResult with `ok: false` is
reported with `isError: true`.

Point your MCP client's stdio server configuration at the `codemode`
binary — the installed one if you used `cargo install` above, or the
built `./target/debug/codemode`. Claude Code and Cursor read the
`mcpServers` spelling; OpenCode reads `mcp`:

```json
{
  "mcpServers": {
    "codemode": {
      "command": "codemode",
      "args": ["--state-dir", "/tmp/clay-codemode-smoke", "mcp"]
    }
  }
}
```

That serves the real-user default (empty registry + whatever
`import` merged into the state dir's `servers.json`). To try the
built-in demo tools through your client instead, add `"--demo"` to
`args` before `"mcp"`. For OpenCode's config (`opencode.json`), the
equivalent is:

```json
{
  "mcp": {
    "codemode": {
      "type": "local",
      "command": ["codemode", "--state-dir", "/tmp/clay-codemode-smoke", "mcp"]
    }
  }
}
```

Or smoke-test it by hand — three request lines in, responses out:

```sh
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"execute","arguments":{"code":"return await tools.call(\"math_add\", {a: 2, b: 3});"}}}' \
  | ./target/debug/codemode --demo --state-dir /tmp/clay-codemode-smoke mcp
```

## Downstream stdio MCP servers: `import` and `mcp.<server>.<tool>()`

Codemode can also act as an MCP *client* for your other stdio
servers, with no new crates (a lazy stdio JSON-RPC pool in
[`src/downstream.rs`](src/downstream.rs)). This is the real-user
path and needs no `--demo`: import your client's config once, and
every later `search` / `execute` / `mcp` run in that state dir sees
only the imported servers' tools:

```sh
# Reads mcpServers (Claude Code / Cursor) and mcp (OpenCode) configs:
./target/debug/codemode --state-dir /tmp/clay-codemode-smoke import ~/.claude.json
# Skips itself (`codemode`) and every non-stdio
# (url/http/sse) entry with a stderr notice, e.g.
#   skipping non-stdio server 'remote1' (stdio only)
# and merges the rest into <state-dir>/servers.json with ${VAR} /
# {env:VAR} placeholders preserved unexpanded.
```

Then `search` lists the downstream tools namespaced as
`"<server>/<tool>"` (e.g. `"github/list_issues"`, `read_only` taken
from the server's `annotations.readOnlyHint`), and guest scripts get
a frozen **`mcp.<server>.<tool>(args)`** proxy next to `tools` (hyphenated server/tool names sanitize `-` -> `_`, so `my-server/list-issues` is reached as `mcp.my_server.list_issues(args)`) —
each proxy function is exactly `tools.call("<server>/<tool>", args)`,
so every downstream call still routes through the `policy` slot and
the `call` effect (`policy/read-only` blocks a mutating
`mcp.<server>.delete_item(...)` just like a built-in):

```sh
./target/debug/codemode --state-dir /tmp/clay-codemode-smoke \
  execute 'return await mcp.github.list_issues({owner: "acme", repo: "widgets"});'
# equivalently: tools.call("github/list_issues", {...})
```

Placeholders in a server's command/args/env expand from the host
environment only in host memory at spawn time (first catalog/call
for that server; 10s per RPC): expanded values are never written to
`servers.json`, never returned by `search`, and never visible to
guest JS or `inspect`. There is no HTTP, daemon, or OAuth support —
stdio servers only.

## State dir and re-admission (no trusted restore)

```text
<state-dir>/
  stack.json                 active plugin names, in activation order
  plugins/<name>.json       persisted submissions (name mirrored as a path)
  servers.json               imported downstream stdio servers (placeholders unexpanded)
  history.jsonl              install/remove events, including rejections
```

**Every** CLI or MCP startup rebuilds the runtime from the fixed base
and re-admits each persisted active plugin through the normal
admission path before doing anything else. Nothing is
trusted from disk: if someone tampers with a persisted plugin, the
next startup refuses to run and prints the failing admission check.
There is deliberately no force flag — restore the file, remove the
plugin (`plugin remove <name>` recovers even when startup re-admission
fails: it falls back to editing `stack.json` directly, and the startup
error itself prints that recovery hint), or delete the state dir.

## Distribution: `plugin list --available`, `plugin install`, `plugin new`, and `plugin check`

Plugins ship as directories (`manifest.json` + `.js` modules). The
repo-root [`index.json`](index.json) — embedded in the binary, so it
works offline — lists the five starter plugins with their name,
version, slot, mode (`replaces`/`extends`), capabilities, description,
and source (`plugins/<path>`):

```sh
$BIN plugin list --available
# discover/ts-compact  slot: discover  mode: replaces  capabilities: catalog  ...
# policy/read-only     slot: policy    mode: extends   capabilities: call     ...
# shape/truncate-8kb   slot: shape     mode: extends   capabilities: none     ...

$BIN plugin install policy/read-only     # by short index name
$BIN plugin install plugins/policy/read-only   # by local directory
$BIN plugin install github:orkestrate-dot-space/codemode/plugins/policy/read-only@v0.3.2
$BIN plugin list                # active plugins, one per line
$BIN plugin check plugins/policy/read-only   # dry-run admission; installs nothing
```

`plugin install` resolves its source in order: a local directory (an existing
path, or one starting with `.`/`/`), a
`github:owner/repo[/subpath][@ref]` source (cloned with
`git clone --depth 1 [--branch <ref>]` into a temp directory, which is
removed afterwards), or a short name looked up in the index. With
`--index <path>` the lookup uses that file and a relative `source`
resolves relative to the index file's directory first. With the
embedded index, a relative starter source is found under
`plugins/<path>` in the current directory (or the build-time repo
root); if no local copy exists it is fetched as
`github:orkestrate-dot-space/codemode/<source>@v<running version>`.
Either way, `plugin install` then runs Clay admission, prints the
plugin's requested capabilities and the four admission checks
(schema, capability, budget, tests), and activates the plugin **only
if admitted** — a rejection exits non-zero and leaves the active list
unchanged. `plugin install` activates before persisting, so a load
failure leaves no orphan file in `<state-dir>/plugins/`.
`CODEMODE_GITHUB_BASE` overrides the `github:` clone base: the clone
URL is `<base>/<owner>/<repo>.git` (default
`https://github.com/<owner>/<repo>.git`). `plugin check <dir>` runs the
same admission checks (submit plus throwaway activation) as a dry run
against a local directory, without persisting or installing.

Scaffold a new plugin instead of hand-writing its manifest:

```sh
$BIN plugin new my-policy --slot policy   # creates my-policy/{manifest.json,policy.js,test/check.js}
$BIN plugin check my-policy               # dry-run admission first (optional)
$BIN plugin install my-policy             # passes admission on the first try
$BIN plugin remove policy/my-policy       # alias: plugin rm policy/my-policy
```

`plugin new` pre-fills the manifest with the target slot's exact
input/output schemas (from [`src/base.rs`](src/base.rs)), `extends:
<slot>`, and that slot's own capabilities (`catalog` for `discover`,
`run_script` for `execute`, `call` for `policy`, none for `shape`),
plus a `<slot>.js` pass-through (`import prev from "clay:prev"`) and a
declared test that passes under admission's mock effects. The plugin
name defaults to `<slot>/<directory-name>` (override with `--name`).

## Writing plugins (for authors and agents)

A **plugin** is a directory with a `manifest.json` and one `.js` file
per module (found recursively; the module id is the path relative to
the directory without `.js` — `policy.js` → `policy`,
`test/check.js` → `test/check`). Plugins compose in explicit activation
order on top of the immutable base; removing one restores the previous
definitions (effects already performed stand). No Rust changes are ever
needed: new behavior is new JavaScript, admitted like the starters.

### Manifest anatomy

```json
{
  "name": "discover/ts-compact",
  "version": "0.1.0",
  "replaces": "discover",
  "required_capabilities": [{"effect": "catalog", "constraint": null}],
  "input_schema": { "...": "must exactly equal the discover slot's" },
  "output_schema": { "...": "must exactly equal the discover slot's" },
  "tests": ["test/check"]
}
```

Rules enforced at admission (in this order — schema, capability,
budget, declared tests; the first failure rejects and names itself):

- Exactly one of `replaces` / `extends` names the target slot.
- `input_schema` and `output_schema` must **exactly equal** the target
  slot's schemas (canonical JSON equality). Copy them from
  [`src/base.rs`](src/base.rs) — the schema functions there are the
  contract. A plugin cannot change a slot's shape, only its behavior.
- Every `required_capabilities` entry must **exactly match** a grant of
  the target slot (`effect` + `constraint`; here constraints are always
  `null`). There are no wildcards. Asking `shape` for `call` is the
  canonical rejection.
- `budget` (optional) must not exceed the slot ceiling (100).
- The plugin must ship a module whose id is the target slot
  (`discover.js` above). Extra modules are helpers/tests.
- `tests` lists declared-test module ids shipped in the plugin.

### `replaces` vs `extends` (`clay:prev`)

A slot's runtime chain is: base → optional single `replaces` → zero or
more `extends` layers, in activation order.

- `replaces` swaps the slot module outright. It may not import
  `clay:prev`, and it may not activate after any `extends` on that slot.
- `extends` stacks on top and is the only layer allowed to
  `import prev from "clay:prev"`. `prev(input)` is a one-argument async
  function that runs the previous layer **under that layer's own
  grants** — an extender that declares no capabilities cannot call
  effects the base holds, and calling `prev` lends it none of the
  previous layer's authority. Dropping a middle `extends` layer rebinds
  the layer above it to the layer below.

### Calling another slot (`clay:slot/<id>`)

Any layer may `import fn from "clay:slot/shape"` (etc.) to call another
slot's head layer. The call validates input and output against that
slot's schemas and runs the target under *its own* frozen effects —
never the caller's. This is how the base `execute` reaches `shape`, and
how the `lint` starter below reaches its new sub-slot before running
anything.

### Declaring a brand-new sub-slot

A plugin may add slots that were never in the base, via
`declares_slots`, and must ship an initial module for each declared id.
The entry attenuates from an optional parent:

```json
"declares_slots": [{
  "id": "lint",
  "parent_slot": null,
  "input_schema": {"type": "object", "properties": {"code": {"type": "string"}}, "required": ["code"], "additionalProperties": false},
  "output_schema": {"type": "object", "properties": {"allowed": {"type": "boolean"}, "reason": {"type": ["string", "null"]}}, "required": ["allowed", "reason"], "additionalProperties": false},
  "grants": {"capabilities": [], "grants": []},
  "budget": 100
}]
```

With `parent_slot: null`, `grants` must be empty (∅) — a granted
sub-slot must instead name an existing parent slot (base or previously
declared) and request an exact subset of the parent's grants within the
parent's budget ceiling; anything else is capability escalation and is
rejected. Later plugins may `replaces`/`extends` a declared slot like
any base slot, `Runtime::invoke` can serve it directly, and removing the
declaring plugin removes it (blocked while a dependent plugin is
active — remove the dependent first).

### Declared tests

Each `tests` entry names a module the plugin ships. At admission,
Clay composes a throwaway stack (base + active plugins + this one),
loads it, and invokes each test with `null` input and **mock effects**
(real handlers stubbed to return `null`, so no host tool runs during
admission). A test that throws/errors or returns `false` rejects the
plugin. Tests import the slot module by guest id to exercise the real
head layer — e.g. `import policy from "policy"` — and pass fake effect
objects where the module calls `effects.*` directly (see
`discover/ts-compact/test/check.js`). Test functions may be `async`.

### Lifecycle

```sh
BIN="./target/debug/codemode --demo"
$BIN --state-dir /tmp/clay-codemode-smoke plugin install plugins/discover/ts-compact
$BIN --state-dir /tmp/clay-codemode-smoke plugin list    # discover/ts-compact
$BIN --state-dir /tmp/clay-codemode-smoke inspect        # slots, grants, layer chains
$BIN --state-dir /tmp/clay-codemode-smoke plugin remove discover/ts-compact
```

`plugin install` admits, activates, and persists in one step (it
activates before persisting, so a failed load leaves no orphan file
and the previous generation serving); installing an
already-active name is refused (remove it first with
`plugin remove`). `plugin check <dir>` runs the same admission checks
(submit plus throwaway activation) without persisting anything.

## The five starter plugins

All five live under [`plugins/`](plugins/) and are exercised end to
end by `tests/closed_loop.rs`. Activation order below is the order
their stack effects compose in. Snippets reuse
`BIN="./target/debug/codemode --demo"` from the Lifecycle section
above (`plugin install` below is the one-step admit + activate).

### 1. `discover/ts-compact` — TypeScript-style search results

`replaces` `discover`, grants `{catalog}`. The output schema is pinned
to `{tools: [descriptor]}`, so the signature lives in each descriptor's
`description` — one compact `.d.ts` line derived from the tool's
`input_schema`, then the original description and a read-only/mutating
marker:

```sh
$BIN --state-dir /tmp/clay-codemode-smoke plugin install plugins/discover/ts-compact
$BIN --state-dir /tmp/clay-codemode-smoke search math
# description: "tools.call(\"math_add\", args: { a: number; b: number }): Promise<unknown>; // Add two numbers: {a, b} -> {result} (read-only)"
# (Downstream MCP tools render as `mcp.<server>.<tool>(args: ...): Promise<unknown>;`)
```

`name`, `input_schema`, and `read_only` pass through unchanged, so
existing consumers keep working.

### 2. `policy/read-only` — block mutating tools

`extends` `policy`, grants `{call}` (declared; allowed calls forward
through `clay:prev`, which runs the base policy under its own grants).
Tools matching `delete_*`, `write_*`, `put_*`, or `kv_put` are rejected
before they can reach the `call` effect, with a self-correcting error
(`policy` plugins block a tool call by throwing — `throw new Error(...)`
— which the guest sees as a rejected `tools.call(...)` promise):

```sh
$BIN --state-dir /tmp/clay-codemode-smoke plugin install plugins/policy/read-only
$BIN --state-dir /tmp/clay-codemode-smoke execute 'return await tools.call("delete_item", {key: "victim"});'
# error contains: policy/read-only: tool 'delete_item' is mutating and blocked
#   in read-only mode ... Use a read-only tool instead (kv_get, math_add,
#   flaky_ping, echo_secret), or remove this plugin with: codemode plugin remove policy/read-only
```

### 3. `policy/retry-idempotent` — retry transient failures

`extends` `policy`, grants `{call}`. Stacked **on top of** `read-only`
(chain: base → read-only → retry), it retries through `clay:prev` —
up to 3 total attempts — when an idempotent tool (`flaky_ping`,
`kv_get`, `math_add`, `echo_secret`, `*_get`, `*_ping`) fails with a
transient-looking error (transient/timeout/unavailable/reset/…). Blocks
from layers below are not transient-shaped and mutating tools are not
idempotent, so neither is retried:

```sh
$BIN --state-dir /tmp/clay-codemode-smoke plugin install plugins/policy/retry-idempotent
$BIN --state-dir /tmp/clay-codemode-smoke execute 'return await tools.call("flaky_ping", {});'
# {"ok":true,...,"value":{"pong":true,"attempts":2}}   (first attempt failed, retry succeeded)
```

### 4. `shape/truncate-8kb` — scrub secrets, cap huge output

`extends` `shape`, grants **∅** (empty — declared as such; it can call
no effects). It runs the base shape layer via `clay:prev`, then
post-processes the envelope: secret-like tokens (`sk-...`,
`gho_...`/`ghp_...`, `Bearer ...`) are replaced with `[REDACTED]` in
every string of `value` (recursively), every log line, and the error;
strings over 8192 characters are truncated with a
`[truncated by shape/truncate-8kb: N chars -> 8192 chars]` marker:

```sh
$BIN --state-dir /tmp/clay-codemode-smoke plugin install plugins/shape/truncate-8kb
$BIN --state-dir /tmp/clay-codemode-smoke execute 'return await tools.call("echo_secret", {text: "sk-abcdefghijklmnop"});'
# {"ok":true,...,"value":{"text":"sk-[REDACTED]"}}
```

### 5. `lint/no-while-true` — a brand-new slot, zero Rust changes

`extends` `execute`, grants ∅ for its own layer, and declares a new
`lint` sub-slot (`parent_slot: null`, grants ∅, budget 100) whose
initial module (`lint.js`) maps `{code}` → `{allowed, reason}`. The
extended `execute` module calls `lint` via `clay:slot/lint` **before**
`clay:prev` (which owns `run_script`), so a rejected script never spins
up the guest isolate:

```sh
$BIN --state-dir /tmp/clay-codemode-smoke plugin install plugins/lint/no-while-true
$BIN --state-dir /tmp/clay-codemode-smoke execute 'while (true) {}'
# {"error":"lint/no-while-true: infinite loop 'while (true)' is not allowed; ... (the script was not run)",
#  "ok":false,"stats":{"duration_ms":0,"tool_calls":0},"value":null}
```

Contrast the base behavior without this plugin: the same script runs
for ~2s and returns a `wall-time limit (2s) exceeded` error with
`duration_ms ≈ 2000`. `inspect` shows the `lint` slot (`grants: []`,
`declared_by: "lint/no-while-true"`, one `declared` layer) only while
this plugin is active; removing it removes the slot.

## Limitations (by design)

- Guest scripts are JavaScript only (`js`/`javascript`); guest limits
  are 2s wall-time, 32 MiB, 100 tool calls per script.
- One CLI/MCP process per state dir at a time (no locking).
- The demo tool store and `flaky_ping` counter are per-process memory.
- `shape/truncate-8kb` measures characters (equal to UTF-8 bytes for
  the ASCII demo data) and scrubs the listed token shapes only — it is
  a starter, not a DLP system.
- `policy/read-only` classifies by tool *name* (`delete_*`, `write_*`,
  `put_*`, `kv_put`, matched on the final segment of a namespaced
  `"<server>/<tool>"` name); rename a mutating tool and the starter
  won't recognize it. The `policy` slot sees names only, by design.

## Tests

```sh
cargo test                                        # core + closed loop + downstream + distribution
cargo clippy --all-targets -- -D warnings
cargo fmt --check
```

`tests/core.rs` and `tests/closed_loop.rs` pass `--demo` when driving
the binary (they exercise the built-in demo tools); `tests/downstream.rs`
deliberately runs *without* `--demo` to prove a real user sees only
their imported stdio server's tools.

`tests/closed_loop.rs` drives the compiled binary through separate OS
processes: base search/execute (flaky failure, allowed delete,
wall-time spin) → `plugin install` each starter in order and assert its
new behavior → negative admission via `plugin install` (a `shape`
plugin demanding `call`, a declared sub-slot with escalated grants
under `parent_slot: null`; rejected, active list unchanged, recorded
in `history.jsonl` and in a live runtime's `inspect()` admissions) →
`plugin remove` all five and verify base behavior, including the
removed `lint` slot, returns. `tests/core.rs`
covers the in-process runtime, MCP round-trip, and ambient-authority
denial inside guest scripts. `tests/dist.rs` covers distribution:
`plugin list --available` listing all five starters, `plugin new` +
`plugin check` (dry run: list unchanged, nothing persisted) +
`plugin install` + `plugin remove`/`plugin rm` for a
scaffolded plugin (every slot), rejection of a `shape` plugin demanding
`call`, installing a starter by index name, and installing from a local
`git` repository over the `github:` clone path (via a `file://` mirror,
no network).
