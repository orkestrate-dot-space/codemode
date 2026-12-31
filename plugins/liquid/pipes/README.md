# pipes: processes that stay open

`memory add pipes` adds this plugin to an app called memory. It comes in TypeScript and Blood, and works in an app of
any language. It keeps processes running that speak JSON-RPC over standard input and output, one message per line, as
MCP servers do. It only passes messages on, so every other plugin can change while the processes keep running.

| Tool | Input | What it gives |
|---|---|---|
| `pipes.open` | `name`, `command` (a list), `cwd`, `env` (optional), `first` (messages, optional) | `{pid, fresh, first}`. `fresh` is false when one with this name ran already; `first` has the answers to the first messages |
| `pipes.ask` | `name`, `method`, `params`, `seconds` (optional), `cancel` (optional: the message that tells the process to stop working on it) | the whole answer, with `result` or `error`; `{late: {id, why}}` after `seconds`; or `{gone: {sent, why}}` when the process is not there or stopped. `sent`: it may have got the message |
| `pipes.tell` | `name`, `method`, `params` | nothing, or `gone`. For a message that has no answer |
| `pipes.events` | `name`, `since` (optional: a `seq`) | `{events, toolsDirty}`. `events` are the notifications the process sent, oldest first, as `[{seq, method, params}]`, only those after `since` when given. `toolsDirty` is true when it sent `notifications/tools/list_changed` since the last call, and this call clears it. A process that is not running gives `{events: [], toolsDirty: false}` |
| `pipes.close` | `name` | nothing. Ends the process and everything it started, even while it is being set up |
| `pipes.running` | nothing | `[{name, pid}]` |
| `pipes.stop` | nothing | nothing. Closes every process |

- `first` holds the messages that set up a new process, as `[{method, params, seconds}]`. They are sent in order when
  it starts. One with `seconds` is a request; one without expects no answer. Nobody can use the process until they are
  answered. If one fails, the process is closed and `open` says why. Call `open` before each use: it does nothing when
  the process is already running.
- Put everything else in another plugin: how to set up a server, what to do when it is slow or gone, and which servers
  there are.
- Environment variables go in `env`. In the command, other users of the computer could read them in the list of processes.
  A process gets only those and a few of ours: `PATH`, `HOME`, `USER`, `TMPDIR`, `SHELL`, `LANG`, `LC_ALL`, `TERM`,
  `NODE_ENV`, `XDG_*`, and on Windows `APPDATA`, `LOCALAPPDATA`, `USERPROFILE`, `SYSTEMROOT`, `COMSPEC`, `TEMP`, `TMP`,
  `PATHEXT`. Anything else it needs, such as a key, goes in `env`.
- On Unix each process leads a process group of its own. Closing it sends `SIGTERM` to the group, waits up to 1.5 s,
  then sends `SIGKILL` to what is left. Without a group, as on Windows, the signals go to the process and the children
  that `ps` lists. Whatever is still running
  when `pipes` exits is killed then.
- A line on stdout longer than 16 MiB is dropped, with a warning on stderr. A last line without a newline is read when
  the process ends.
- It answers a `ping` from a process and refuses its other requests with error `-32601`. `elicitation/create` and
  `sampling/createMessage` are refused with a message saying that codemode does not support them inside sandboxed
  scripts, and that the server should be connected directly to a client that offers them; any other method is named in
  the refusal.
- It keeps the last 100 notifications of each process, numbered by a `seq` that only grows, for `pipes.events`. Ones that
  come while a request is waiting, such as `notifications/progress` or `notifications/message`, are kept the same way
  and never taken for its answer. They go when the process ends.
- Changing `pipes` itself closes every process.
- These tools can start any program. `mcp` in `liquid.json` keeps them out of an agent's sight.

In TypeScript, a plugin that uses it:

```ts
import { call } from 'liquid'

/** Starts an MCP server and greets it, unless it runs. */
async function reach(name: string, command: string[]) {
  const params = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'my-app', version: '1' } }
  const first = [{ method: 'initialize', params, seconds: 30 }, { method: 'notifications/initialized' }]
  await call('pipes.open', { name, command, cwd: process.cwd(), first })
}

/** Calls a tool of the files server. */
export async function files({ tool, args }: { tool: string, args?: Record<string, unknown> }) {
  await reach('files', ['npx', '-y', '@modelcontextprotocol/server-filesystem', '/tmp'])
  const r = await call('pipes.ask', { name: 'files', method: 'tools/call', seconds: 60, params: { name: tool, arguments: args ?? {} } })
  if (!r.result) throw new Error(JSON.stringify(r))
  return r.result
}
```

In Blood it is `l.ask(call, "pipes.ask", json)?`, which gives the answer as JSON text.
