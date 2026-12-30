# Writing plugins in TypeScript

The functions that a plugin exports from `index.ts` or `server.ts` are its tools. Put code that other plugins import in other files,
or in `lib/`. They get a copy of it, not the variables of the running plugin.

```ts
import { state } from 'liquid'

const notes = state<string>('notes')      // the name is all it needs

/** Keeps a note. */
export async function add({ title, text }: { title: string, /** Markdown. */ text?: string }) {
  await notes.set(title, text ?? '')
  return `Kept ${title}.`
}
```

- A tool takes one object, whose type is written in the same file, or nothing. Comments on the function and on its
  fields are what an agent reads.
- **Schema extractor (`read.ts`) rules:** Parameter types must be defined in the same file (no imported types).
  Supported types: `string`, `number`, `boolean`, arrays (`T[]` / `Array<T>`), object literals / `interface`s,
  string-literal unions (`'a' | 'b'`), `null`, and `Record<K, V>`. Unsupported types fall back to `{}`.
- A return type written at the function, such as `Promise<Note>`, tells agents what they get, and an answer has to fit it. It follows
  the same rules, and MCP has room only for objects: return `{ notes: [...] }` rather than a bare list if scripts should know its type.
- `@readonly` in the comment of a function says that it changes nothing, so that an agent may use it without asking.
- It returns text or anything JSON can hold. An error's message is what the agent gets, so say what to do.
- `state(name)` has `get`, `set`, `update(key, now => next)`, `remove`, `all` and `search`. Use `update` when the new
  value depends on the old one: calls run at the same time. `all({ from, to, limit, last })` gives a part, by key;
  `search('some words', 20)` the entries that have any of them, best match first.
- `step(name, work)` is one step of long work. `call('other.tool', input)` calls another plugin, in any language.
  `caller()` says who called, and `callerInstance()` which running program of a plugin did, if one did. `folder()` is a folder of the plugin's own, for files. `appDir()` is the app's source
  folder, for resolving files outside `plugins/` (such as `examples/`).
- A tool can give its answer in pieces: write it as `async function*` and `yield` each. The answer is what it returns,
  or else all pieces together. `for await (const part of pieces('model.say', { text }))` reads them from another
  plugin, and leaving the loop stops that call.
- `stopped()` is an `AbortSignal` for the call that is running: `fetch(url, { signal: stopped() })` ends when nobody
  waits any more.
- `tell(text)` says something to everyone who is connected. `await hook('saving', value)` lets other plugins join in
  at that point sequentially (transforming the value). `emit('saved', value)` broadcasts non-blockingly without waiting.
- `offer('name', { description, input }, run)` adds a tool while the plugin runs, with `input` as JSON Schema
  (and `output` and `readOnly` if you like), and returns a function that removes it. Use it for tools you only know about at that point, such as those of a server
  the plugin connects to.
- To give an agent a picture, return `{ type: 'image', file: '/path/shot.png' }`.
- Settings and keys: `process.env.NAME`, from the `.env` files that `liquid docs` tells of.
- Five exports are not tools. `health()` runs while a new version is checked, and throwing refuses it.
  `start({ replaces })` sets the plugin up: put servers, timers and connections there, not at the top of the file. If
  it throws, the new version is refused and the old one carries on. If only one program can hold what it opens, such
  as a port, put `{ "single": true }` in `plugin.json`. `convert({ state, from, key, value })` gives a value in the
  state's new shape, or null to drop it; `plugin.json` then says `{ "state": { "notes": 2 } }`.
- The other two join in on tools of other plugins, which `plugin.json` names:
  `{ "joins": { "before": ["notes.save"], "after": ["notes.save"] } }`. `before({ tool, input })` returns the input to
  go on with, and throwing refuses the call. `after({ tool, input, value })` returns the value to go on with. For
  moments, `on({ hook, value })` goes with `{ "joins": { "on": ["notes.saving"] } }`. Returning nothing leaves things
  as they are, so write `{ list.push(value) }` with braces: without them the number that `push` gives becomes the
  value.
- `package.json` can list packages: in the app's folder for all plugins, or in a plugin's own folder, so that they go
  with it when it is given away. Keep `bun.lock` with it.
