// Runs a script in Psychoscript, a JavaScript interpreter in which a program has nothing but what `globals` below gives it: no
// files, network, processes, keys or timers. Every tool it calls goes through `policy`.
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { call, folder, stopped } from 'liquid'
import { Host, Runtime } from 'psychoscript'

// What holds for a script that does not say otherwise. None of these is a ceiling: 0 is no limit, and any number is taken.
// The first two can also be set for every script, in plugins/script/.env.
const TIMEOUT_SECONDS = Number(process.env.CODEMODE_TIMEOUT_SECONDS ?? 600)
const MAX_OUTPUT = Number(process.env.CODEMODE_MAX_OUTPUT ?? 40_000)      // characters
const KEEP = 20      // whole results that were too long to show

interface Offer { name: string, /** `as` is how a script writes it: add, or worktree.create for one in a group. */ tools: { as: string }[] }
interface Ran { calls: Map<string, number>, blocked: Set<string>, log: string[] }

/**
 * Runs a JavaScript or TypeScript script that calls the tools `search` finds, and gives what it returns.
 *
 * const open = await tools.github.list_issues({ state: 'open' })
 * return open.filter((i) => i.comments > 5).map((i) => i.title)
 *
 * The script has `tools.SERVER.TOOL(input)`, or `tools.SERVER.GROUP.TOOL(input)` as `search` shows it, `args`, `console.log`, `sleep(ms)` and `await search('words')`. Use Promise.all for
 * calls that do not wait for each other. It has no files or network of its own. Return only what you need.
 */
export async function exec({ code, args = {}, timeoutSeconds = TIMEOUT_SECONDS, maxCalls = 0, maxOutput = MAX_OUTPUT }: {
  /** The script: the body of an async function. */
  code: string
  /** What the script finds in `args`. */
  args?: Record<string, unknown>
  /** When to stop the script, 600 if left out. Any number is fine; 0 is no limit. */
  timeoutSeconds?: number
  /** The most tool calls it may make. No limit if left out. */
  maxCalls?: number
  /** The most characters of the result to show, 40000 if left out. Any number is fine; 0 is no limit. A longer result is kept in a file. */
  maxOutput?: number
}) {
  const offers: Offer[] = await call('servers.offers', {})
  return run(code, args, offers, { timeoutSeconds, maxCalls, maxOutput }, stopped())
}

async function run(code: string, args: Record<string, unknown>, offers: Offer[], most: { timeoutSeconds: number, maxCalls: number, maxOutput: number }, signal: AbortSignal): Promise<string> {
  const ran: Ran = { calls: new Map(), blocked: new Set(), log: [] }
  const ms = most.timeoutSeconds * 1000
  const runtime = Runtime.make({
    typescript: true,
    translate: { functions: 'drop', promises: 'await' },
    // A timer cannot be longer than 24 days: more than that is no limit.
    limits: ms > 0 && ms < 2 ** 31 ? { timeoutMs: Math.max(1, Math.ceil(ms)) } : {},
    globals: () => globals(args, offers, most.maxCalls, ran),
  })
  let r
  try { r = await runtime.execute(code, { signal }) } catch (e) {
    if (signal.aborted) throw new Error(`The script was stopped.${effects(ran)}`)
    throw e
  }
  const log = ran.log.length ? `\n--- console ---\n${ran.log.join('\n')}` : ''
  // A script may have caught it, and its answer would not say so.
  const blocked = [...ran.blocked]
  if (!r.ok) {
    const late = r.error.kind === 'TimeoutExceeded'
    const what = late ? `The script was stopped after ${most.timeoutSeconds} s. For more time give timeoutSeconds; 0 is no limit.` : `The script failed: ${r.error.message}`
    const extra = blocked.filter((b) => !what.includes(b))
    throw new Error(cut([what, ...extra].join('\n') + effects(ran) + log, most.maxOutput))
  }
  const value = r.value === undefined ? '(The script returned nothing. Use `return`.)' : typeof r.value === 'string' ? r.value : JSON.stringify(r.value)
  return cut(value + (blocked.length ? `\n--- blocked ---\n${blocked.join('\n')}` : '') + log, most.maxOutput)
}

/** Everything a script can reach. Add a helper for scripts here. */
function globals(args: Record<string, unknown>, offers: Offer[], maxCalls: number, ran: Ran): Record<string, unknown> {
  let made = 0
  const use = (server: string, tool: string) => Host.fn(async ([input], { signal }) => {
    if (maxCalls > 0 && ++made > maxCalls) throw Host.fail('TooManyCalls', `the script may make ${maxCalls} tool calls, as maxCalls says`)
    const name = `${server}.${tool}`
    if (input !== undefined && (typeof input !== 'object' || input === null || Array.isArray(input))) throw Host.fail('WrongInput', `${name} takes one object, such as { id: 1 }`)
    let r: { value?: unknown, news?: string, blocked?: string }
    try { r = await call('policy.run', { server, tool, args: input ?? {} }, { signal }) } catch (e) {
      count(ran, name)
      throw Host.fail('ToolFailed', `${name}: ${(e as Error).message}`)
    }
    if (r.blocked) { ran.blocked.add(r.blocked); throw Host.fail('Blocked', r.blocked) }
    count(ran, name)
    if (r.news) ran.log.push(`[${server}] ${r.news}`)
    return r.value
  }, { type: 'async' })
  /** The tools below `tools.SERVER` or `tools.SERVER.GROUP`. */
  const within = ([server, ...rest]: string[]): string[] => {
    const all = offers.find((o) => o.name === server)?.tools.map((t) => t.as) ?? []
    const start = rest.map((r) => `${r}.`).join('')
    return all.filter((a) => a.startsWith(start)).map((a) => a.slice(start.length))
  }
  const say = (mark: string) => Host.fn((all: readonly unknown[]) => { ran.log.push(mark + all.map((a) => typeof a === 'string' ? a : JSON.stringify(a) ?? String(a)).join(' ')) })
  return {
    args,
    tools: Host.namespace({
      keys: (path) => path.length === 0 ? offers.map((o) => o.name) : [...new Set(within(path as string[]).map((a) => a.split('.')[0]!))],
      // A tool that is not known here may be new: `servers` asks, and says what there is if it does not exist.
      resolve: (path) => {
        const [server, ...rest] = path as string[]
        const inside = within(path as string[])
        const tool = rest.join('.')
        const known = offers.find((o) => o.name === server)
        if (rest.length === 1 && inside.length && !known?.tools.some((t) => t.as === tool)) return Host.missing(`tools.${server}.${tool} is a group, not a tool`, inside.map((a) => `tools.${server}.${tool}.${a}`))
        if (known && (rest.length === 1 || rest.length === 2)) return use(server!, tool)
        if (path.length === 1 || path.length === 2) return Host.missing(offers.some((o) => o.name === server) ? `tools.${server} is a server, not a tool` : `there is no server ${server}. Connected: ${offers.map((o) => o.name).join(', ') || 'none'}`, offers.map((o) => `tools.${o.name}`))
        return Host.missing(`tools.${path.join('.')} is not a tool; write tools.SERVER.TOOL(input)`, [])
      },
    }),
    search: Host.fn(([query]) => call('catalog.search', { query: String(query ?? '') }), { type: 'async', idempotent: true }),
    sleep: Host.fn(([ms], { signal }) => new Promise<void>((done) => {
      const timer = setTimeout(done, Math.min(Math.max(0, Number(ms) || 0), 2 ** 31 - 1))
      signal.addEventListener('abort', () => { clearTimeout(timer); done() }, { once: true })
    }), { type: 'async', idempotent: true }),
    setTimeout: Host.fn(() => { throw Host.fail('NoTimers', 'there is no setTimeout here; to wait, use: await sleep(ms)') }),
    console: { log: say(''), info: say(''), debug: say(''), warn: say('warning: '), error: say('error: ') },
  }
}

const count = (ran: Ran, name: string): void => void ran.calls.set(name, (ran.calls.get(name) ?? 0) + 1)
/** What a script that did not end well may have done already. */
const effects = (ran: Ran): string => ran.calls.size ? `\nIt had called ${[...ran.calls].map(([n, c]) => c > 1 ? `${n} ${c} times` : n).join(', ')}. What those did stays.` : ''

/** Text that is too long is cut, and kept whole in a file, so that nobody has to run the script again to see the rest. */
function cut(text: string, most: number): string {
  if (!(most > 0) || text.length <= most) return text
  const dir = join(folder(), 'results')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${Date.now()}-${Math.random().toString(36).slice(2, 6)}.txt`)
  writeFileSync(file, text, { mode: 0o600 })
  for (const old of readdirSync(dir).sort().slice(0, -KEEP)) rmSync(join(dir, old), { force: true })
  return `${text.slice(0, most)}\n[Cut: ${most} of ${text.length} characters shown. All of it is in ${file}. To see more here, return less or give maxOutput; 0 is no limit.]`
}

/** A version in which scripts do not run is refused. */
export async function health(): Promise<void> {
  const offers = [{ name: 'a', tools: [{ as: 'b_c' }, { as: 'd.e' }] }]
  const got = await run('const n: number = args.n as number; return [n + 1, Object.keys(tools), Object.keys(tools.a), Object.keys(tools.a.d), typeof process, typeof fetch]', { n: 1 }, offers, { timeoutSeconds: 10, maxCalls: 0, maxOutput: 0 }, new AbortController().signal)
  if (got !== '[2,["a"],["b_c","d"],["e"],"undefined","undefined"]') throw new Error(`a trial script gave ${got}`)
}
