// Runs a script in Psychoscript, a JavaScript interpreter in which a program has nothing but what `globals` below gives it: no
// files, network, processes, keys or timers. Every tool it calls goes through `policy`.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { call, folder, state, stopped } from 'liquid'
import { Host, Runtime } from 'psychoscript'

// What holds for a script that does not say otherwise. None of these is a ceiling: 0 is no limit, and any number is taken.
// The first two can also be set for every script, in plugins/script/.env.
const TIMEOUT_SECONDS = Number(process.env.CODEMODE_TIMEOUT_SECONDS ?? 600)
const MAX_OUTPUT = Number(process.env.CODEMODE_MAX_OUTPUT ?? 40_000)      // characters
const MAX_LOG_LINE = 4_000
const MAX_LOG_TOTAL = 20_000
const MAX_RECENT = 20
const KEEP = 20      // whole results that were too long to show

interface Offer { name: string, /** `as` is how a script writes it: add, or worktree.create for one in a group. */ tools: { as: string }[] }
interface Ran { calls: Map<string, number>, blocked: Set<string>, log: string[], logBytes: number, logTruncated: boolean }
interface Limits { timeoutSeconds: number, maxCalls: number, maxOutput: number }
interface JobRecord {
  runId: string
  status: 'running' | 'done' | 'failed' | 'cancelled' | 'suspended'
  startedAt: string
  finishedAt?: string
  result?: string
  error?: string
  args: Record<string, unknown>
  offers: Offer[]
  limits: Limits
  snapshotFile?: string
}
interface LiveJob {
  record: JobRecord
  controller: AbortController
  program?: any
  done: Promise<void>
}

const jobs = state<JobRecord>('jobs')
const liveJobs = new Map<string, LiveJob>()

/**
 * Runs a JavaScript or TypeScript script that calls the tools `search` finds, and gives what it returns.
 *
 * const open = await tools.github.list_issues({ state: 'open' })
 * return open.filter((i) => i.comments > 5).map((i) => i.title)
 *
 * The script has `tools.SERVER.TOOL(input)` (or `tools.SERVER.GROUP.TOOL(input)` as `search` shows it),
 * `resources.SERVER.list()`/`.read(uri)`, `prompts.SERVER.list()`/`.get(name, args)`,
 * `args`, `console.log`, `sleep(ms)`, `map(items, fn, opts)`, `mapSettled(items, fn, opts)`,
 * `retry(fn, opts)`, and `await search('words')`.
 * Use Promise.all or map for calls that do not wait for each other. It has no files or network of its own. Return only what you need.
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

/** Starts a script in the background and returns its runId immediately. */
export async function launch({ code, args = {}, timeoutSeconds = TIMEOUT_SECONDS, maxCalls = 0, maxOutput = MAX_OUTPUT }: {
  /** The script: the body of an async function. */
  code: string
  /** What the script finds in `args`. */
  args?: Record<string, unknown>
  /** When to stop the script, 600 if left out. Any number is fine; 0 is no limit. */
  timeoutSeconds?: number
  /** The most tool calls it may make. No limit if left out. */
  maxCalls?: number
  /** The most characters of the result to show, 40000 if left out. Any number is fine; 0 is no limit. */
  maxOutput?: number
}) {
  const runId = `cm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  const offers: Offer[] = await call('servers.offers', {})
  const limits: Limits = { timeoutSeconds, maxCalls, maxOutput }
  const record: JobRecord = { runId, status: 'running', startedAt: new Date().toISOString(), args, offers, limits }
  await jobs.set(runId, record)
  await pruneFinishedJobs()
  const controller = new AbortController()
  const outer = stopped()
  const onOuter = () => controller.abort(outer.reason)
  outer.addEventListener('abort', onOuter, { once: true })
  const live: LiveJob = { record, controller, done: Promise.resolve() }
  liveJobs.set(runId, live)

  live.done = (async () => {
    try {
      const result = await run(code, args, offers, limits, controller.signal, (p) => { live.program = p })
      if (live.record.status === 'suspended') return
      record.status = 'done'
      record.result = result
    } catch (e) {
      if (live.record.status === 'suspended') return
      if (controller.signal.aborted && !outer.aborted) {
        record.status = 'cancelled'
        record.error = (e as Error).message
      } else {
        record.status = 'failed'
        record.error = (e as Error).message
      }
    } finally {
      outer.removeEventListener('abort', onOuter)
      if (record.status !== 'suspended') {
        record.finishedAt = new Date().toISOString()
        liveJobs.delete(runId)
      }
      await jobs.set(runId, record)
      await pruneFinishedJobs()
    }
  })()

  return { runId, status: 'running' as const }
}

/**
 * Returns one background run's record when `runId` is given, or `{ active, recent, suspended }`.
 * @readonly
 */
export async function status({ runId }: {
  /** Specific background run ID. Omit to list active, recent, and suspended runs. */
  runId?: string
} = {}) {
  if (runId) {
    const rec = await jobs.get(runId)
    if (!rec) throw new Error(`Unknown run "${runId}".`)
    return rec
  }
  const all = (await jobs.all()).map((e) => e.value).sort((a, b) => a.startedAt.localeCompare(b.startedAt))
  return {
    active: all.filter((j) => j.status === 'running'),
    suspended: all.filter((j) => j.status === 'suspended'),
    recent: all.filter((j) => j.status === 'done' || j.status === 'failed' || j.status === 'cancelled'),
  }
}

/** Cancels a running background script. */
export async function cancel({ runId }: { runId: string }) {
  const live = liveJobs.get(runId)
  if (live) {
    live.controller.abort(new Error(`Cancelled run ${runId}.`))
    await live.done.catch(() => {})
    return await jobs.get(runId) ?? { runId, status: 'cancelled' }
  }
  const rec = await jobs.get(runId)
  if (!rec) throw new Error(`Unknown run "${runId}".`)
  if (rec.status === 'running' || rec.status === 'suspended') {
    rec.status = 'cancelled'
    rec.finishedAt = new Date().toISOString()
    if (rec.snapshotFile && existsSync(rec.snapshotFile)) rmSync(rec.snapshotFile, { force: true })
    await jobs.set(runId, rec)
    await pruneFinishedJobs()
  }
  return rec
}

/** Suspends a running background script using Psychoscript checkpoints when supported. */
export async function suspend({ runId }: { runId: string }) {
  const live = liveJobs.get(runId)
  if (!live || !live.program) throw new Error(`Run "${runId}" is not actively running.`)
  if (typeof live.program.suspend !== 'function') {
    throw new Error('This Psychoscript runtime does not support suspend() for the active run.')
  }
  let snap: any
  try {
    snap = await live.program.suspend()
  } catch (e) {
    throw new Error(`Could not suspend run "${runId}": ${(e as Error).message}`)
  }
  const bytes: Uint8Array = typeof snap?.toBytes === 'function' ? snap.toBytes() : snap
  const dir = join(folder(), 'snapshots')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${runId}.snap`)
  writeFileSync(file, bytes, { mode: 0o600 })
  live.record.status = 'suspended'
  live.record.snapshotFile = file
  liveJobs.delete(runId)
  await jobs.set(runId, live.record)
  return { runId, status: 'suspended' as const, bytes: bytes.byteLength }
}

/** Resumes a previously suspended background script from its saved snapshot. */
export async function resume({ runId }: { runId: string }) {
  const rec = await jobs.get(runId)
  if (!rec) throw new Error(`Unknown run "${runId}".`)
  if (rec.status !== 'suspended' || !rec.snapshotFile || !existsSync(rec.snapshotFile)) {
    throw new Error(`Run "${runId}" is not suspended or its snapshot is missing.`)
  }
  const runtime = makeRuntime(rec.args, rec.offers, rec.limits, { calls: new Map(), blocked: new Set(), log: [], logBytes: 0, logTruncated: false })
  if (typeof (runtime as any).resume !== 'function') {
    throw new Error('This Psychoscript runtime does not support resume().')
  }
  const bytes = new Uint8Array(readFileSync(rec.snapshotFile))
  const controller = new AbortController()
  const outer = stopped()
  const onOuter = () => controller.abort(outer.reason)
  outer.addEventListener('abort', onOuter, { once: true })
  rec.status = 'running'
  await jobs.set(runId, rec)
  const live: LiveJob = { record: rec, controller, done: Promise.resolve() }
  liveJobs.set(runId, live)
  const snapFile = rec.snapshotFile

  live.done = (async () => {
    try {
      const resumed = (runtime as any).resume(bytes)
      live.program = resumed
      const r = await resumed.run({ signal: controller.signal })
      if (!r.ok) {
        rec.status = 'failed'
        rec.error = `The script failed: ${r.error.message}`
      } else {
        rec.status = 'done'
        rec.result = r.value === undefined ? '(The script returned nothing. Use `return`.)' : typeof r.value === 'string' ? r.value : JSON.stringify(r.value)
        rmSync(snapFile, { force: true })
        delete rec.snapshotFile
      }
    } catch (e) {
      if (live.record.status === 'suspended') return
      rec.status = controller.signal.aborted && !outer.aborted ? 'cancelled' : 'failed'
      rec.error = (e as Error).message
    } finally {
      outer.removeEventListener('abort', onOuter)
      if (rec.status !== 'suspended') {
        rec.finishedAt = new Date().toISOString()
        liveJobs.delete(runId)
      }
      await jobs.set(runId, rec)
      await pruneFinishedJobs()
    }
  })()

  return { runId, status: 'running' as const }
}

async function pruneFinishedJobs(): Promise<void> {
  const all = (await jobs.all()).map((e) => e.value)
  const finished = all
    .filter((j) => j.status === 'done' || j.status === 'failed' || j.status === 'cancelled')
    .sort((a, b) => (a.finishedAt ?? a.startedAt).localeCompare(b.finishedAt ?? b.startedAt))
  for (const old of finished.slice(0, Math.max(0, finished.length - MAX_RECENT))) {
    if (old.snapshotFile && existsSync(old.snapshotFile)) rmSync(old.snapshotFile, { force: true })
    await jobs.remove(old.runId)
  }
}

function makeRuntime(args: Record<string, unknown>, offers: Offer[], most: Limits, ran: Ran) {
  const ms = most.timeoutSeconds * 1000
  return Runtime.make({
    typescript: true,
    translate: { functions: 'drop', promises: 'await', arrayBuffers: 'preserve' } as any,
    // A timer cannot be longer than 24 days: more than that is no limit.
    limits: ms > 0 && ms < 2 ** 31 ? { timeoutMs: Math.max(1, Math.ceil(ms)) } : {},
    globals: () => globals(args, offers, most.maxCalls, ran),
  })
}

async function run(code: string, args: Record<string, unknown>, offers: Offer[], most: Limits, signal: AbortSignal, onProgram?: (p: any) => void): Promise<string> {
  const ran: Ran = { calls: new Map(), blocked: new Set(), log: [], logBytes: 0, logTruncated: false }
  const runtime = makeRuntime(args, offers, most, ran)
  let r
  try {
    if (typeof (runtime as any).program === 'function') {
      const program = (runtime as any).program(code)
      onProgram?.(program)
      r = await program.run({ signal })
    } else {
      r = await runtime.execute(code, { signal })
    }
  } catch (e) {
    if (signal.aborted) {
      const log = formatLogTrailer(ran)
      throw new Error(`The script was stopped.${effects(ran)}${log}`)
    }
    throw e
  }
  const log = formatLogTrailer(ran)
  // A script may have caught it, and its answer would not say so.
  const blocked = [...ran.blocked]
  if (!r.ok) {
    const late = r.error.kind === 'TimeoutExceeded'
    const what = late ? `The script was stopped after ${most.timeoutSeconds} s. For more time give timeoutSeconds; 0 is no limit.` : `The script failed: ${r.error.message}`
    const extra = blocked.filter((b) => !what.includes(b))
    throw new Error(cut([what, ...extra].join('\n') + effects(ran) + log, most.maxOutput))
  }
  const value = r.value === undefined
    ? '(The script returned nothing. Use `return`.)'
    : typeof r.value === 'string'
      ? r.value
      : safeStringify(r.value)
  return cut(value + (blocked.length ? `\n--- blocked ---\n${blocked.join('\n')}` : '') + log, most.maxOutput)
}

function formatLogTrailer(ran: Ran): string {
  if (!ran.log.length && !ran.logTruncated) return ''
  const lines = [...ran.log]
  if (ran.logTruncated) lines.push('[console output truncated]')
  return `\n--- console ---\n${lines.join('\n')}`
}

function formatValue(v: unknown, seen = new WeakSet<object>()): string {
  if (typeof v === 'string') return v
  if (typeof v === 'bigint') return `${v}n`
  if (v === null || v === undefined || typeof v !== 'object') return String(v)
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? 'Invalid Date' : v.toISOString()
  if (v instanceof RegExp) return String(v)
  if (v instanceof Error) return v.stack || `${v.name}: ${v.message}`
  if (seen.has(v)) return '[Circular]'
  seen.add(v)
  try {
    if (v instanceof Map) return `Map(${v.size}) { ${[...v.entries()].map(([k, val]) => `${formatValue(k, seen)} => ${formatValue(val, seen)}`).join(', ')} }`
    if (v instanceof Set) return `Set(${v.size}) { ${[...v.values()].map((val) => formatValue(val, seen)).join(', ')} }`
    if (Array.isArray(v)) return `[${v.map((item) => formatValue(item, seen)).join(',')}]`
    const parts = Object.entries(v).map(([k, val]) => `${JSON.stringify(k)}:${safeStringify(val, seen)}`)
    return `{${parts.join(',')}}`
  } finally {
    seen.delete(v)
  }
}

function safeStringify(v: unknown, seen = new WeakSet<object>()): string {
  if (v === undefined) return 'undefined'
  if (typeof v === 'bigint') return JSON.stringify(`${v}n`)
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? String(v)
  if (v instanceof Date || v instanceof RegExp || v instanceof Map || v instanceof Set || v instanceof Error) {
    return JSON.stringify(formatValue(v, seen))
  }
  if (seen.has(v)) return JSON.stringify('[Circular]')
  seen.add(v)
  try {
    if (Array.isArray(v)) return `[${v.map((x) => x === undefined ? 'null' : safeStringify(x, seen)).join(',')}]`
    const out: string[] = []
    for (const [k, val] of Object.entries(v)) {
      if (val === undefined || typeof val === 'function' || typeof val === 'symbol') continue
      out.push(`${JSON.stringify(k)}:${safeStringify(val, seen)}`)
    }
    return `{${out.join(',')}}`
  } finally {
    seen.delete(v)
  }
}

function pushLog(ran: Ran, line: string): void {
  if (ran.logTruncated) return
  const clipped = line.length > MAX_LOG_LINE ? `${line.slice(0, MAX_LOG_LINE)}…[line truncated]` : line
  if (ran.logBytes + clipped.length + 1 > MAX_LOG_TOTAL) {
    ran.logTruncated = true
    return
  }
  ran.log.push(clipped)
  ran.logBytes += clipped.length + 1
}

function sleepMs(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((done) => {
    if (signal.aborted) { done(); return }
    const timer = setTimeout(done, Math.min(Math.max(0, Number(ms) || 0), 2 ** 31 - 1))
    signal.addEventListener('abort', () => { clearTimeout(timer); done() }, { once: true })
  })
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
    if (r.news) pushLog(ran, `[${server}] ${r.news}`)
    return r.value
  }, { type: 'async' })
  /** The tools below `tools.SERVER` or `tools.SERVER.GROUP`. */
  const within = ([server, ...rest]: string[]): string[] => {
    const all = offers.find((o) => o.name === server)?.tools.map((t) => t.as) ?? []
    const start = rest.map((r) => `${r}.`).join('')
    return all.filter((a) => a.startsWith(start)).map((a) => a.slice(start.length))
  }
  const say = (mark: string) => Host.fn((all: readonly unknown[]) => {
    pushLog(ran, mark + all.map((a) => formatValue(a)).join(' '))
  })
  const serverNames = offers.map((o) => o.name)

  return {
    args,
    tools: Host.namespace({
      keys: (path) => path.length === 0 ? serverNames : [...new Set(within(path as string[]).map((a) => a.split('.')[0]!))],
      // A tool that is not known here may be new: `servers` asks, and says what there is if it does not exist.
      resolve: (path) => {
        const [server, ...rest] = path as string[]
        const inside = within(path as string[])
        const tool = rest.join('.')
        const known = offers.find((o) => o.name === server)
        if (rest.length === 1 && inside.length && !known?.tools.some((t) => t.as === tool)) return Host.missing(`tools.${server}.${tool} is a group, not a tool`, inside.map((a) => `tools.${server}.${tool}.${a}`))
        if (known && (rest.length === 1 || rest.length === 2)) return use(server!, tool)
        if (path.length === 1 || path.length === 2) return Host.missing(offers.some((o) => o.name === server) ? `tools.${server} is a server, not a tool` : `there is no server ${server}. Connected: ${serverNames.join(', ') || 'none'}`, offers.map((o) => `tools.${o.name}`))
        return Host.missing(`tools.${path.join('.')} is not a tool; write tools.SERVER.TOOL(input)`, [])
      },
    }),
    resources: Host.namespace({
      keys: (path) => path.length === 0 ? serverNames : path.length === 1 && serverNames.includes(path[0] as string) ? ['list', 'read'] : [],
      resolve: (path) => {
        const [server, op] = path as string[]
        if (!serverNames.includes(server!)) return Host.missing(`there is no server ${server}. Connected: ${serverNames.join(', ') || 'none'}`, serverNames.map((n) => `resources.${n}`))
        if (op === 'list') return Host.fn(async (_args, { signal }) => call('servers.resources', { server }, { signal }), { type: 'async', idempotent: true })
        if (op === 'read') return Host.fn(async ([input], { signal }) => {
          const uri = typeof input === 'string' ? input : (input as any)?.uri
          if (typeof uri !== 'string' || !uri) throw Host.fail('WrongInput', `resources.${server}.read takes a URI string or { uri }`)
          return call('servers.readResource', { server, uri }, { signal })
        }, { type: 'async', idempotent: true })
        return Host.missing(`resources.${path.join('.')} is not available; use .list() or .read(uri)`, [`resources.${server}.list`, `resources.${server}.read`])
      },
    }),
    prompts: Host.namespace({
      keys: (path) => path.length === 0 ? serverNames : path.length === 1 && serverNames.includes(path[0] as string) ? ['list', 'get'] : [],
      resolve: (path) => {
        const [server, op] = path as string[]
        if (!serverNames.includes(server!)) return Host.missing(`there is no server ${server}. Connected: ${serverNames.join(', ') || 'none'}`, serverNames.map((n) => `prompts.${n}`))
        if (op === 'list') return Host.fn(async (_args, { signal }) => call('servers.prompts', { server }, { signal }), { type: 'async', idempotent: true })
        if (op === 'get') return Host.fn(async ([input, maybeArgs], { signal }) => {
          const name = typeof input === 'string' ? input : (input as any)?.name
          const pArgs = typeof input === 'object' && input !== null ? (input as any).args ?? (input as any).arguments : maybeArgs
          if (typeof name !== 'string' || !name) throw Host.fail('WrongInput', `prompts.${server}.get takes a name string or { name, args? }`)
          return call('servers.getPrompt', { server, name, ...(pArgs !== undefined ? { args: pArgs } : {}) }, { signal })
        }, { type: 'async', idempotent: true })
        return Host.missing(`prompts.${path.join('.')} is not available; use .list() or .get(name, args?)`, [`prompts.${server}.list`, `prompts.${server}.get`])
      },
    }),
    map: Host.fn(async ([items, fn, opts], { signal, call: invoke }: any) => {
      if (!Array.isArray(items)) throw Host.fail('WrongInput', 'map takes an array as its first argument')
      const concurrency = Math.max(1, Number((opts as any)?.concurrency ?? 5) || 5)
      const out = new Array(items.length)
      let cursor = 0
      let failed = false
      let firstError: unknown
      const worker = async () => {
        while (!failed && !signal.aborted && cursor < items.length) {
          const i = cursor++
          try {
            out[i] = typeof invoke === 'function' ? await invoke(fn, [items[i], i]) : await (fn as any)(items[i], i)
          } catch (e) {
            if (!failed) { failed = true; firstError = e }
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker))
      if (failed) throw firstError
      return out
    }, { type: 'async' }),
    mapSettled: Host.fn(async ([items, fn, opts], { signal, call: invoke }: any) => {
      if (!Array.isArray(items)) throw Host.fail('WrongInput', 'mapSettled takes an array as its first argument')
      const concurrency = Math.max(1, Number((opts as any)?.concurrency ?? 5) || 5)
      const out = new Array(items.length)
      let cursor = 0
      const worker = async () => {
        while (!signal.aborted && cursor < items.length) {
          const i = cursor++
          try {
            const value = typeof invoke === 'function' ? await invoke(fn, [items[i], i]) : await (fn as any)(items[i], i)
            out[i] = { ok: true, value }
          } catch (e) {
            out[i] = { ok: false, error: (e as Error)?.message ?? String(e) }
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker))
      return out
    }, { type: 'async' }),
    retry: Host.fn(async ([fn, opts], { signal, call: invoke }: any) => {
      const retries = Math.max(0, Number((opts as any)?.retries ?? 2))
      const delayMs = Math.max(0, Number((opts as any)?.delayMs ?? 250))
      const factor = Math.max(1, Number((opts as any)?.factor ?? 2))
      const shouldRetry = (opts as any)?.shouldRetry
      let attempt = 0
      let wait = delayMs
      for (;;) {
        try {
          return typeof invoke === 'function' ? await invoke(fn, [attempt]) : await (fn as any)(attempt)
        } catch (e) {
          if (signal.aborted || attempt >= retries) throw e
          if (shouldRetry !== undefined) {
            const ok = typeof invoke === 'function' ? await invoke(shouldRetry, [e, attempt]) : await shouldRetry(e, attempt)
            if (!ok) throw e
          }
          await sleepMs(wait, signal)
          if (signal.aborted) throw e
          attempt++
          wait *= factor
        }
      }
    }, { type: 'async' }),
    search: Host.fn(([query]) => call('catalog.search', { query: String(query ?? '') }), { type: 'async', idempotent: true }),
    sleep: Host.fn(([ms], { signal }) => sleepMs(Number(ms), signal), { type: 'async', idempotent: true }),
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
  const got = await run(
    'const n: number = args.n as number; const mapped = await map([1, 2], async (x: number) => x * 2, { concurrency: 2 }); const settled = await mapSettled([1, 2], async (x: number) => { if (x === 2) throw new Error("boom"); return x }); let tries = 0; const rv = await retry(async () => { tries++; if (tries < 2) throw new Error("again"); return 42 }, { retries: 2, delayMs: 1 }); console.log(1n, new Map([["k", 1]]), new Set([2])); return [n + 1, Object.keys(tools), Object.keys(tools.a), Object.keys(tools.a.d), typeof process, typeof fetch, mapped, settled[0].ok, settled[1].ok, rv, Object.keys(resources.a), Object.keys(prompts.a)]',
    { n: 1 },
    offers,
    { timeoutSeconds: 10, maxCalls: 0, maxOutput: 0 },
    new AbortController().signal,
  )
  const expected = '[2,["a"],["b_c","d"],["e"],"undefined","undefined",[2,4],true,false,42,["list","read"],["list","get"]]'
  if (!got.startsWith(expected)) throw new Error(`a trial script gave ${got}`)
}
