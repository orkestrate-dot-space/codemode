// Runs a script in Psychoscript, a JavaScript interpreter in which a program has nothing but what `globals` below gives it: no
// files, network, processes, keys or timers. Every tool it calls goes through `policy`.
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { appDir, call, folder, piece, state, stopped } from 'liquid'
import { Host, Runtime } from 'psychoscript'

/** A setting from the environment, or `fallback` when it is missing or not a finite number of at least 0. */
const setting = (name: string, fallback: number): number => {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

// What holds for a script that does not say otherwise. None of these is a ceiling: 0 is no limit, and any number is taken.
// They can also be set for every script, in plugins/script/.env.
const TIMEOUT_SECONDS = setting('CODEMODE_TIMEOUT_SECONDS', 600)
const MAX_OUTPUT = setting('CODEMODE_MAX_OUTPUT', 40_000)      // characters
const MAX_CALLS = setting('CODEMODE_MAX_CALLS', 0)
const MAX_LOG_LINE = 4_000
const MAX_LOG_TOTAL = 20_000
const MAX_STREAM_PIECES = 50
const MAX_STREAM_LINE = 300
const MAX_RECENT = 20
const KEEP = 20      // whole results that were too long to show

interface OfferTool {
  /** `as` is how a script writes it: add, or worktree.create for one in a group. */
  as: string
  id?: string
  name?: string
  annotations?: { readOnlyHint?: boolean, destructiveHint?: boolean, idempotentHint?: boolean }
}
interface Offer { name: string, tools: OfferTool[] }
interface Ran {
  calls: Map<string, number>, blocked: Set<string>, log: string[], logBytes: number, logTruncated: boolean, streamed: number
  /** Tool calls started, for maxCalls. */
  made: number
}
/** A `Ran` as it is kept with a suspended job. */
interface SavedRan { calls: [string, number][], blocked: string[], log: string[], logBytes: number, logTruncated: boolean, streamed: number, made: number }
interface Limits { timeoutSeconds: number, maxCalls: number, maxOutput: number }
const freshRan = (): Ran => ({ calls: new Map(), blocked: new Set(), log: [], logBytes: 0, logTruncated: false, streamed: 0, made: 0 })
const saveRan = (r: Ran): SavedRan => ({ calls: [...r.calls], blocked: [...r.blocked], log: [...r.log], logBytes: r.logBytes, logTruncated: r.logTruncated, streamed: r.streamed, made: r.made })
const loadRan = (s: SavedRan | undefined): Ran => s
  ? { calls: new Map(s.calls), blocked: new Set(s.blocked), log: [...s.log], logBytes: s.logBytes, logTruncated: s.logTruncated, streamed: s.streamed, made: s.made ?? 0 }
  : freshRan()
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
  /** What the run had done when it was suspended, so that a resumed run goes on counting. */
  ran?: SavedRan
}
interface LiveJob {
  record: JobRecord
  controller: AbortController
  program?: any
  ran: Ran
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
 * `retry(fn, opts)`, `sliceResult(id, offset?, length?)`, and `await search('words')`.
 * `search` also takes `search('words', { server, limit })` or `search({ query, server, limit })`.
 * Use Promise.all or map for calls that do not wait for each other. It has no files or network of its own. Return only what you need.
 * The client that calls this may have a tool timeout of its own that cuts a script off sooner than timeoutSeconds: for long
 * work use `launch` and `status`.
 */
export async function exec({ code, args = {}, timeoutSeconds = TIMEOUT_SECONDS, maxCalls = MAX_CALLS, maxOutput = MAX_OUTPUT }: {
  /** The script: the body of an async function. */
  code: string
  /** What the script finds in `args`. */
  args?: Record<string, unknown>
  /** When to stop the script, 600 if left out. Any number is fine; 0 is no limit. A client's own tool timeout may end it sooner. */
  timeoutSeconds?: number
  /** The most tool calls it may make. 0 or left out is no limit. */
  maxCalls?: number
  /** The most characters of the result to show, 40000 if left out. Any number is fine; 0 is no limit. A longer result is kept in a file. */
  maxOutput?: number
}) {
  const offers: Offer[] = await call('servers.offers', {})
  return run(code, args, offers, { timeoutSeconds, maxCalls, maxOutput }, stopped())
}

/** Starts a script in the background and returns its runId immediately. */
export async function launch({ code, args = {}, timeoutSeconds = TIMEOUT_SECONDS, maxCalls = MAX_CALLS, maxOutput = MAX_OUTPUT }: {
  /** The script: the body of an async function. */
  code: string
  /** What the script finds in `args`. */
  args?: Record<string, unknown>
  /** When to stop the script, 600 if left out. Any number is fine; 0 is no limit. */
  timeoutSeconds?: number
  /** The most tool calls it may make. 0 or left out is no limit. */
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
  const live: LiveJob = { record, controller, ran: freshRan(), done: Promise.resolve() }
  liveJobs.set(runId, live)

  live.done = (async () => {
    try {
      const result = await run(code, args, offers, limits, controller.signal, (p) => { live.program = p }, live.ran)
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

/** A job without the list of servers and tools it was started with, nor what it kept for resuming. */
const summary = ({ offers: _offers, ran: _ran, ...rest }: JobRecord): Omit<JobRecord, 'offers' | 'ran'> => rest
/**
 * Returns one background run's record when `runId` is given, or `{ active, recent, suspended }`. Records leave out the
 * servers and tools a run was started with unless `full` is true.
 * @readonly
 */
export async function status({ runId, full = false }: {
  /** Specific background run ID. Omit to list active, recent, and suspended runs. */
  runId?: string
  /** Include everything kept for a run, such as the servers and tools it was started with. */
  full?: boolean
} = {}) {
  const shown = (j: JobRecord) => full ? j : summary(j)
  if (runId) {
    const rec = await jobs.get(runId)
    if (!rec) throw new Error(`Unknown run "${runId}".`)
    return shown(rec)
  }
  const all = (await jobs.all()).map((e) => e.value).sort((a, b) => a.startedAt.localeCompare(b.startedAt))
  return {
    active: all.filter((j) => j.status === 'running').map(shown),
    suspended: all.filter((j) => j.status === 'suspended').map(shown),
    recent: all.filter((j) => j.status === 'done' || j.status === 'failed' || j.status === 'cancelled').map(shown),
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
  live.record.ran = saveRan(live.ran)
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
  const ran = loadRan(rec.ran)
  const runtime = makeRuntime(rec.args, rec.offers, rec.limits, ran)
  if (typeof (runtime as any).resume !== 'function') {
    throw new Error('This Psychoscript runtime does not support resume().')
  }
  const bytes = new Uint8Array(readFileSync(rec.snapshotFile))
  const controller = new AbortController()
  const outer = stopped()
  const onOuter = () => controller.abort(outer.reason)
  outer.addEventListener('abort', onOuter, { once: true })
  rec.status = 'running'
  delete rec.ran
  await jobs.set(runId, rec)
  const live: LiveJob = { record: rec, controller, ran, done: Promise.resolve() }
  liveJobs.set(runId, live)
  const snapFile = rec.snapshotFile

  live.done = (async () => {
    try {
      const resumed = (runtime as any).resume(bytes)
      live.program = resumed
      const r = await resumed.run({ signal: controller.signal })
      if (!r.ok) {
        rec.status = 'failed'
        rec.error = `The script failed: ${cleanError(r.error.message)}`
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

/**
 * Checks a script without running it: lists the `tools.SERVER.TOOL` references it contains, which of them are blocked, and commands to allow them.
 * @readonly
 */
export async function preflight({ code }: {
  /** The script to check. */
  code: string
}) {
  const offers: Offer[] = await call('servers.offers', {})
  const sources = await collectCodeSources(code)
  const refs = extractToolRefsFromSources(sources)
  const blockedByServer = await findBlockedRefs(refs, offers)
  const referenced = [...new Set(refs.map((r) => `${r.server}.${r.tool}`))].sort()
  const blocked: string[] = []
  const allowCommands: string[] = []
  for (const [server, tools] of blockedByServer) {
    for (const tool of tools) blocked.push(`${server}.${tool}`)
    if (tools.length) allowCommands.push(`${command()} allow ${server} ${tools.map(quoted).join(' ')}`)
  }
  blocked.sort()
  return { referenced, blocked, allowCommands }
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

const PRELUDE = `async function map(items,fn,opts){const c=Math.max(1,Number(opts?.concurrency??5)||5);const out=new Array(items.length);let k=0,bad=false,err;const w=async()=>{while(!bad&&k<items.length){const i=k++;try{out[i]=await fn(items[i],i)}catch(e){if(!bad){bad=true;err=e}}}};await Promise.all(Array.from({length:Math.min(c,items.length)},w));if(bad)throw err;return out};async function mapSettled(items,fn,opts){const c=Math.max(1,Number(opts?.concurrency??5)||5);const out=new Array(items.length);let k=0;const w=async()=>{while(k<items.length){const i=k++;try{out[i]={ok:true,value:await fn(items[i],i)}}catch(e){out[i]={ok:false,error:e?.message??String(e)}}}};await Promise.all(Array.from({length:Math.min(c,items.length)},w));return out};async function retry(fn,opts){const n=Math.max(0,Number(opts?.retries??2));let d=Math.max(0,Number(opts?.delayMs??250));const f=Math.max(1,Number(opts?.factor??2));const ok=opts?.shouldRetry;let a=0;for(;;){try{return await fn(a)}catch(e){if(a>=n)throw e;if(ok&&!(await ok(e,a)))throw e;await sleep(d);a++;d*=f}}};function __fmt(v,seen,js){if(typeof v==='string')return js?JSON.stringify(v):v;if(typeof v==='bigint')return js?JSON.stringify(v+'n'):v+'n';if(v===null||v===undefined||typeof v!=='object')return String(v);if(v instanceof Date){const t=isNaN(v.getTime())?'Invalid Date':v.toISOString();return js?JSON.stringify(t):t}if(v instanceof RegExp||v instanceof Error){const t=v instanceof Error?(v.stack||v.name+': '+v.message):String(v);return js?JSON.stringify(t):t}seen=seen||[];if(seen.indexOf(v)>=0)return js?'"[Circular]"':'[Circular]';seen.push(v);try{if(v instanceof Map){const t='Map('+v.size+') { '+Array.from(v.entries()).map(([k,val])=>__fmt(k,seen,false)+' => '+__fmt(val,seen,false)).join(', ')+' }';return js?JSON.stringify(t):t}if(v instanceof Set){const t='Set('+v.size+') { '+Array.from(v.values()).map(val=>__fmt(val,seen,false)).join(', ')+' }';return js?JSON.stringify(t):t}if(Array.isArray(v))return '['+v.map(x=>__fmt(x,seen,js)).join(',')+']';return '{'+Object.keys(v).map(k=>{try{return JSON.stringify(k)+':'+__fmt(v[k],seen,true)}catch(e){return JSON.stringify(k)+':"[Unreadable]"'}}).join(',')+'}'}finally{seen.pop()}};const console={log:(...a)=>__log('',a.map(x=>__fmt(x)).join(' '),'log'),info:(...a)=>__log('',a.map(x=>__fmt(x)).join(' '),'info'),debug:(...a)=>__log('',a.map(x=>__fmt(x)).join(' '),'debug'),warn:(...a)=>__log('warning: ',a.map(x=>__fmt(x)).join(' '),'warn'),error:(...a)=>__log('error: ',a.map(x=>__fmt(x)).join(' '),'error')};`

// ---- virtual modules: lib/<name> from the app's lib folder, sdk/<server>/<name> from servers.sdk
// Modules are transpiled and wrapped into the script itself as IIFEs, so their code runs only with the
// script's own globals inside Psychoscript, with no host filesystem, network, or environment access.

interface ParsedImport { start: number, end: number, clause: string, spec: string }
interface ModuleExport { local: string, exported: string }
interface Edited { start: number, end: number, text: string }

function skipQuoted(src: string, i: number): number {
  const q = src[i]
  if (q === '`') return skipTemplate(src, i)
  i++
  while (i < src.length) {
    if (src[i] === '\\') { i += 2; continue }
    if (src[i] === q) return i + 1
    i++
  }
  return i
}

function skipTemplate(src: string, i: number): number {
  i++
  while (i < src.length) {
    if (src[i] === '\\') { i += 2; continue }
    if (src[i] === '`') return i + 1
    if (src[i] === '$' && src[i + 1] === '{') { i = skipJsUntilBrace(src, i + 2); continue }
    i++
  }
  return i
}

function skipJsUntilBrace(src: string, i: number): number {
  let depth = 1
  while (i < src.length) {
    const c = src[i]
    if (c === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i++; continue }
    if (c === '/' && src[i + 1] === '*') {
      i += 2
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++
      i = Math.min(src.length, i + 2)
      continue
    }
    if (c === "'" || c === '"' || c === '`') { i = c === '`' ? skipTemplate(src, i) : skipQuoted(src, i); continue }
    if (c === '{') depth++
    else if (c === '}') { depth--; if (depth === 0) return i + 1 }
    i++
  }
  return i
}

function skipComment(src: string, i: number): number | null {
  if (src[i] === '/' && src[i + 1] === '/') {
    const n = src.indexOf('\n', i + 2)
    return n === -1 ? src.length : n
  }
  if (src[i] === '/' && src[i + 1] === '*') {
    const n = src.indexOf('*/', i + 2)
    return n === -1 ? src.length : n + 2
  }
  return null
}

const identifierChar = (c: string | undefined): boolean => c !== undefined && /[A-Za-z0-9_$]/.test(c)

function skipBlank(src: string, i: number): number {
  while (i < src.length) {
    if (/\s/.test(src[i]!)) { i++; continue }
    const c = skipComment(src, i)
    if (c !== null) { i = c; continue }
    break
  }
  return i
}

function blankText(s: string): string {
  return s.replace(/[^\n]/g, ' ')
}

/** Finds static top-level ES import statements and their specifiers. */
function parseImports(src: string): ParsedImport[] {
  const found: ParsedImport[] = []
  let i = 0
  let depth = 0
  while (i < src.length) {
    const c = src[i]!
    const skippedComment = skipComment(src, i)
    if (skippedComment !== null) { i = skippedComment; continue }
    if (c === "'" || c === '"' || c === '`') { i = c === '`' ? skipTemplate(src, i) : skipQuoted(src, i); continue }
    if (c === '{' || c === '(' || c === '[') { depth++; i++; continue }
    if (c === '}' || c === ')' || c === ']') { depth = Math.max(0, depth - 1); i++; continue }
    if (depth === 0 && c === 'i' && src.startsWith('import', i) && !identifierChar(src[i - 1]) && !identifierChar(src[i + 6])) {
      let j = skipBlank(src, i + 6)
      if (src[j] === '(' || src[j] === '.') { i += 6; continue }
      if (src[j] === "'" || src[j] === '"') {
        const endQuote = skipQuoted(src, j)
        const spec = src.slice(j + 1, endQuote - 1)
        let end = endQuote
        if (src[end] === ';') end++
        found.push({ start: i, end, clause: '', spec })
        i = end
        continue
      }
      const clauseStart = j
      let fromAt = -1
      let brace = 0
      let k = j
      while (k < src.length) {
        const ch = src[k]!
        const commentEnd = skipComment(src, k)
        if (commentEnd !== null) { k = commentEnd; continue }
        if (ch === "'" || ch === '"' || ch === '`') { k = ch === '`' ? skipTemplate(src, k) : skipQuoted(src, k); continue }
        if (ch === '{') brace++
        else if (ch === '}') brace = Math.max(0, brace - 1)
        if (brace === 0 && ch === 'f' && src.startsWith('from', k) && !identifierChar(src[k - 1]) && !identifierChar(src[k + 4])) {
          fromAt = k
          break
        }
        k++
      }
      if (fromAt < 0) throw new Error(`Could not read the import near: ${src.slice(i, i + 60)}`)
      let q = skipBlank(src, fromAt + 4)
      if (src[q] !== "'" && src[q] !== '"') throw new Error(`An import needs a quoted module name near: ${src.slice(i, i + 80)}`)
      const endQuote = skipQuoted(src, q)
      const spec = src.slice(q + 1, endQuote - 1)
      let end = endQuote
      if (src[end] === ';') end++
      const clause = src.slice(clauseStart, fromAt).trim()
      found.push({ start: i, end, clause, spec })
      i = end
      continue
    }
    i++
  }
  return found
}

function importBindingLines(clause: string, ref: string): string[] {
  const out: string[] = []
  let rest = clause.trim()
  if (!rest) return out
  if (rest.startsWith('type ')) rest = rest.slice(5).trim()
  if (!rest) return out
  if (!rest.startsWith('{') && !rest.startsWith('*')) {
    const m = /^([A-Za-z_$][\w$]*)\s*(?:,|$)/.exec(rest)
    if (!m) throw new Error(`Invalid import: ${clause}`)
    out.push(`const ${m[1]} = ${ref}.default;`)
    rest = rest.slice(m[0].length).trim()
  }
  if (rest.startsWith('*')) {
    const m = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(rest)
    if (!m) throw new Error(`Invalid namespace import: ${clause}`)
    out.push(`const ${m[1]} = ${ref};`)
    return out
  }
  if (rest.startsWith('{')) {
    const close = rest.lastIndexOf('}')
    if (close < 0) throw new Error(`Invalid named import: ${clause}`)
    const inner = rest.slice(1, close).trim()
    const entries = inner ? inner.split(',').map((p) => p.trim()).filter(Boolean).flatMap((p) => {
      if (/^type\s+/.test(p)) return []
      const m = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(p)
      if (m) return [`${m[1]}: ${m[2]}`]
      if (/^[A-Za-z_$][\w$]*$/.test(p)) return [p]
      throw new Error(`Invalid named import: ${p}`)
    }) : []
    if (entries.length) out.push(`const { ${entries.join(', ')} } = ${ref};`)
  }
  return out
}

/** Rewrites top-level `export` declarations into a returned object. */
function rewriteExports(src: string): { body: string, exports: ModuleExport[] } {
  const edits: Edited[] = []
  const exports: ModuleExport[] = []
  let i = 0
  let depth = 0
  while (i < src.length) {
    const c = src[i]!
    const skippedComment = skipComment(src, i)
    if (skippedComment !== null) { i = skippedComment; continue }
    if (c === "'" || c === '"' || c === '`') { i = c === '`' ? skipTemplate(src, i) : skipQuoted(src, i); continue }
    if (c === '{' || c === '(' || c === '[') { depth++; i++; continue }
    if (c === '}' || c === ')' || c === ']') { depth = Math.max(0, depth - 1); i++; continue }
    if (!(depth === 0 && c === 'e' && src.startsWith('export', i) && !identifierChar(src[i - 1]) && !identifierChar(src[i + 6]))) { i++; continue }

    const afterExport = skipBlank(src, i + 6)
    // export default ...
    if (src.startsWith('default', afterExport) && !identifierChar(src[afterExport + 7])) {
      const k = skipBlank(src, afterExport + 7)
      let fk = k
      if (src.startsWith('async', fk) && !identifierChar(src[fk + 5])) fk = skipBlank(src, fk + 5)
      if (src.startsWith('function', fk) && !identifierChar(src[fk + 8])) {
        let nk = skipBlank(src, fk + 8)
        if (src[nk] === '*') nk = skipBlank(src, nk + 1)
        const m = /^[A-Za-z_$][\w$]*/.exec(src.slice(nk))
        if (m) {
          edits.push({ start: i, end: k, text: blankText(src.slice(i, k)) })
          exports.push({ local: m[0], exported: 'default' })
        } else {
          edits.push({ start: i, end: k, text: 'const __default = ' })
          exports.push({ local: '__default', exported: 'default' })
        }
        i = k
        continue
      }
      if (src.startsWith('class', fk) && !identifierChar(src[fk + 5])) {
        const nk = skipBlank(src, fk + 5)
        const m = /^[A-Za-z_$][\w$]*/.exec(src.slice(nk))
        if (m) {
          edits.push({ start: i, end: k, text: blankText(src.slice(i, k)) })
          exports.push({ local: m[0], exported: 'default' })
        } else {
          edits.push({ start: i, end: k, text: 'const __default = ' })
          exports.push({ local: '__default', exported: 'default' })
        }
        i = k
        continue
      }
      edits.push({ start: i, end: k, text: 'const __default = ' })
      exports.push({ local: '__default', exported: 'default' })
      i = k
      continue
    }

    // export { a, b as c }
    if (src[afterExport] === '{') {
      let k = afterExport + 1
      let brace = 1
      while (k < src.length && brace > 0) {
        const ch = src[k]!
        const commentEnd = skipComment(src, k)
        if (commentEnd !== null) { k = commentEnd; continue }
        if (ch === "'" || ch === '"' || ch === '`') { k = ch === '`' ? skipTemplate(src, k) : skipQuoted(src, k); continue }
        if (ch === '{') brace++
        else if (ch === '}') brace--
        k++
      }
      if (brace !== 0) throw new Error('Unclosed export { ... }')
      const inner = src.slice(afterExport + 1, k - 1).trim()
      const afterBrace = skipBlank(src, k)
      if (src.startsWith('from', afterBrace) && !identifierChar(src[afterBrace + 4])) {
        throw new Error('Re-exporting from another module is not supported; import it and export it instead.')
      }
      for (const part of inner ? inner.split(',').map((p) => p.trim()).filter(Boolean) : []) {
        const m = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(part)
        if (m) exports.push({ local: m[1]!, exported: m[2]! })
        else if (/^[A-Za-z_$][\w$]*$/.test(part)) exports.push({ local: part, exported: part })
        else if (/^type\s+/.test(part)) continue
        else throw new Error(`Invalid export: ${part}`)
      }
      let end = k
      if (src[end] === ';') end++
      edits.push({ start: i, end, text: blankText(src.slice(i, end)) })
      i = end
      continue
    }

    // export [async] function foo / export class Foo
    let kw = afterExport
    let afterAsync = kw
    if (src.startsWith('async', kw) && !identifierChar(src[kw + 5])) afterAsync = skipBlank(src, kw + 5)
    if (src.startsWith('function', afterAsync) && !identifierChar(src[afterAsync + 8])) {
      let nk = skipBlank(src, afterAsync + 8)
      if (src[nk] === '*') nk = skipBlank(src, nk + 1)
      const m = /^[A-Za-z_$][\w$]*/.exec(src.slice(nk))
      if (!m) throw new Error('Exported function needs a name.')
      edits.push({ start: i, end: kw, text: blankText(src.slice(i, kw)) })
      exports.push({ local: m[0], exported: m[0] })
      i = kw
      continue
    }
    if (src.startsWith('class', afterExport) && !identifierChar(src[afterExport + 5])) {
      const nk = skipBlank(src, afterExport + 5)
      const m = /^[A-Za-z_$][\w$]*/.exec(src.slice(nk))
      if (!m) throw new Error('Exported class needs a name.')
      edits.push({ start: i, end: afterExport, text: blankText(src.slice(i, afterExport)) })
      exports.push({ local: m[0], exported: m[0] })
      i = afterExport
      continue
    }

    // export const|let|var a = ..., b = ...
    const decl = /^(const|let|var)\b/.exec(src.slice(afterExport))
    if (decl) {
      const declStart = afterExport
      let k = skipBlank(src, declStart + decl[1]!.length)
      edits.push({ start: i, end: declStart, text: blankText(src.slice(i, declStart)) })
      let expectName = true
      let brace = 0
      let paren = 0
      let bracket = 0
      while (k < src.length) {
        const ch = src[k]!
        const commentEnd = skipComment(src, k)
        if (commentEnd !== null) { k = commentEnd; continue }
        if (ch === "'" || ch === '"' || ch === '`') { k = ch === '`' ? skipTemplate(src, k) : skipQuoted(src, k); expectName = false; continue }
        if (expectName) {
          k = skipBlank(src, k)
          const chNow = src[k]
          if (chNow === '{' || chNow === '[') {
            const closeChar = chNow === '{' ? '}' : ']'
            let p = k + 1
            let d = 1
            while (p < src.length && d > 0) {
              if (src[p] === chNow) d++
              else if (src[p] === closeChar) d--
              p++
            }
            const pat = src.slice(k + 1, p - 1)
            for (const part of pat.split(',').map((x) => x.trim()).filter(Boolean)) {
              const cleaned = part.replace(/^\.\.\./, '').split('=')[0]!.trim()
              const alias = /^[A-Za-z_$][\w$]*\s*:\s*([A-Za-z_$][\w$]*)$/.exec(cleaned)
              const ident = alias ? alias[1]! : /^[A-Za-z_$][\w$]*$/.exec(cleaned)?.[0]
              if (ident) exports.push({ local: ident, exported: ident })
            }
            k = p
            expectName = false
            continue
          }
          const m = /^[A-Za-z_$][\w$]*/.exec(src.slice(k))
          if (m) {
            exports.push({ local: m[0], exported: m[0] })
            k += m[0].length
            expectName = false
            continue
          }
          expectName = false
        }
        if (ch === '{') brace++
        else if (ch === '}') brace = Math.max(0, brace - 1)
        else if (ch === '(') paren++
        else if (ch === ')') paren = Math.max(0, paren - 1)
        else if (ch === '[') bracket++
        else if (ch === ']') bracket = Math.max(0, bracket - 1)
        else if (brace === 0 && paren === 0 && bracket === 0) {
          if (ch === ';') { k++; break }
          if (ch === ',') { expectName = true; k++; continue }
        }
        k++
      }
      i = declStart
      continue
    }

    i += 6
  }
  const body = applyEdits(src, edits)
  return { body, exports }
}

function applyEdits(src: string, edits: Edited[]): string {
  let out = ''
  let last = 0
  for (const e of [...edits].sort((a, b) => a.start - b.start)) {
    if (e.start < last) continue
    out += src.slice(last, e.start) + e.text
    last = e.end
  }
  return out + src.slice(last)
}

interface ParsedModule { body: string, exports: ModuleExport[], imports: { clause: string, spec: string }[] }

function parseModuleSource(source: string): ParsedModule {
  const transpiled = new Bun.Transpiler({ loader: 'ts' }).transformSync(source)
  const imports = parseImports(transpiled)
  let clean = ''
  let last = 0
  for (const imp of imports) {
    clean += transpiled.slice(last, imp.start) + blankText(transpiled.slice(imp.start, imp.end))
    last = imp.end
  }
  clean += transpiled.slice(last)
  const { body, exports } = rewriteExports(clean)
  return { body, exports, imports: imports.map((imp) => ({ clause: imp.clause, spec: imp.spec })) }
}

function availableModules(): string[] {
  const lib: string[] = []
  try {
    const dir = join(appDir(), 'lib')
    if (existsSync(dir)) {
      for (const name of readdirSync(dir)) {
        const m = /^([A-Za-z0-9_-]+)\.(ts|js)$/.exec(name)
        if (m) {
          const spec = `lib/${m[1]}`
          if (!lib.includes(spec)) lib.push(spec)
        }
      }
    }
  } catch {}
  return lib.sort()
}

function availableSummary(): string {
  const lib = availableModules()
  return `Available lib/ modules: ${lib.length ? lib.join(', ') : 'none'}.`
}

async function readModuleSource(spec: string): Promise<string> {
  if (spec.startsWith('lib/')) {
    const name = spec.slice(4)
    if (!/^[A-Za-z0-9_-]+$/.test(name)) {
      throw new Error(`Invalid module "${spec}": lib/<name> takes letters, digits, _ and -. ${availableSummary()}`)
    }
    for (const ext of ['ts', 'js']) {
      const file = join(appDir(), 'lib', `${name}.${ext}`)
      if (existsSync(file)) return readFileSync(file, 'utf8')
    }
    throw new Error(`There is no module "${spec}". ${availableSummary()}`)
  }
  throw new Error(`Cannot import "${spec}". Only local lib/<name> modules are available. ${availableSummary()}`)
}

async function collectCodeSources(code: string): Promise<string[]> {
  const sources = [code]
  const seen = new Set<string>()
  const visit = async (src: string) => {
    for (const imp of parseImports(src)) {
      if (seen.has(imp.spec)) continue
      seen.add(imp.spec)
      try {
        const mod = await readModuleSource(imp.spec)
        sources.push(mod)
        await visit(mod)
      } catch {
        // Advisory preflight ignores missing/invalid modules; runtime reports them.
      }
    }
  }
  await visit(code)
  return sources
}

async function loadModules(code: string): Promise<{ prelude: string, code: string }> {
  const imports = parseImports(code)
  if (!imports.length) return { prelude: '', code }
  const declarations: string[] = []
  const loaded = new Map<string, number>()

  const ensure = async (spec: string, stack: string[]): Promise<number> => {
    const existing = loaded.get(spec)
    if (existing !== undefined) return existing
    if (stack.includes(spec)) throw new Error(`Circular module import: ${[...stack, spec].join(' -> ')}`)
    const source = await readModuleSource(spec)
    const parsed = parseModuleSource(source)
    const depIndexes: { clause: string, index: number }[] = []
    for (const imp of parsed.imports) {
      depIndexes.push({ clause: imp.clause, index: await ensure(imp.spec, [...stack, spec]) })
    }
    const index = declarations.length
    loaded.set(spec, index)
    const lines: string[] = []
    for (const dep of depIndexes) {
      for (const line of importBindingLines(dep.clause, `__mod_${dep.index}`)) lines.push(`  ${line}`)
    }
    const ret = parsed.exports.length
      ? `{ ${parsed.exports.map((e) => e.exported === e.local ? e.local : `${JSON.stringify(e.exported)}: ${e.local}`).join(', ')} }`
      : '{}'
    declarations.push(`const __mod_${index} = await (async () => {\n${lines.length ? `${lines.join('\n')}\n` : ''}${parsed.body}\n  return ${ret};\n})();`)
    return index
  }

  const topBindings: string[] = []
  const stripped: string[] = []
  let last = 0
  for (const imp of imports) {
    const isTypeOnly = /^\s*type\s+/.test(imp.clause)
    if (!isTypeOnly) {
      const index = await ensure(imp.spec, [])
      for (const line of importBindingLines(imp.clause, `__mod_${index}`)) topBindings.push(line)
    }
    stripped.push(code.slice(last, imp.start), blankText(code.slice(imp.start, imp.end)))
    last = imp.end
  }
  stripped.push(code.slice(last))
  const prelude = `${declarations.join('\n')}${declarations.length ? '\n' : ''}${topBindings.length ? `${topBindings.join('\n')}\n` : ''}`
  return { prelude, code: stripped.join('') }
}

// ---- advisory pre-flight: static `tools.SERVER.TOOL` extraction and policy judgement

interface ToolRef { server: string, tool: string }

function stripCommentsAndStrings(src: string): string {
  let out = ''
  let i = 0
  while (i < src.length) {
    const c = src[i]!
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') { out += ' '; i++ }
      continue
    }
    if (c === '/' && src[i + 1] === '*') {
      out += '  '
      i += 2
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        out += src[i] === '\n' ? '\n' : ' '
        i++
      }
      if (i < src.length) { out += '  '; i += 2 }
      continue
    }
    if (c === '`') {
      out += ' '
      i++
      while (i < src.length && src[i] !== '`') {
        if (src[i] === '\\') { out += '  '; i += 2; continue }
        if (src[i] === '$' && src[i + 1] === '{') {
          out += '  '
          i += 2
          let depth = 1
          let expr = ''
          while (i < src.length && depth > 0) {
            const ch = src[i]!
            if (ch === "'" || ch === '"') {
              const qEnd = skipQuoted(src, i)
              expr += blankText(src.slice(i, qEnd))
              i = qEnd
              continue
            }
            if (ch === '{') depth++
            else if (ch === '}') { depth--; if (depth === 0) { i++; break } }
            expr += ch
            i++
          }
          out += stripCommentsAndStrings(expr) + ' '
          continue
        }
        out += src[i] === '\n' ? '\n' : ' '
        i++
      }
      if (i < src.length) { out += ' '; i++ }
      continue
    }
    if (c === "'" || c === '"') {
      const end = skipQuoted(src, i)
      out += blankText(src.slice(i, end))
      i = end
      continue
    }
    out += c
    i++
  }
  return out
}

function extractToolRefs(code: string): ToolRef[] {
  const clean = stripCommentsAndStrings(code)
  const re = /(?<![A-Za-z0-9_$.])tools\.([A-Za-z0-9_$-]+)\.([A-Za-z0-9_$-]+)(?:\.([A-Za-z0-9_$-]+))?/g
  const seen = new Set<string>()
  const refs: ToolRef[] = []
  for (const m of clean.matchAll(re)) {
    const server = m[1]!
    const tool = m[3] === undefined ? m[2]! : `${m[2]!}.${m[3]!}`
    const key = `${server}.${tool}`
    if (seen.has(key)) continue
    seen.add(key)
    refs.push({ server, tool })
  }
  return refs
}

const quoted = (s: string): string => /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`
const command = (): string => quoted(join(appDir(), 'codemode'))

async function findBlockedRefs(refs: ToolRef[], offers: Offer[]): Promise<Map<string, string[]>> {
  const byServer = new Map<string, Set<string>>()
  for (const ref of refs) {
    const offer = offers.find((o) => o.name === ref.server)
    if (!offer || !offer.tools.some((t) => t.as === ref.tool)) continue
    let set = byServer.get(ref.server)
    if (!set) { set = new Set(); byServer.set(ref.server, set) }
    set.add(ref.tool)
  }
  const blocked = new Map<string, string[]>()
  await Promise.all([...byServer].map(async ([server, wanted]) => {
    const offer = offers.find((o) => o.name === server)!
    const tools = offer.tools.filter((t) => wanted.has(t.as)).map((t) => ({
      name: t.id ?? t.name ?? t.as,
      as: t.as,
      reads: t.annotations?.readOnlyHint === true,
      destructive: t.annotations?.destructiveHint === true,
      idempotent: t.annotations?.idempotentHint === true,
    }))
    const judged: { name: string, as?: string, blocked: boolean }[] = await call('policy.judge', { server, tools })
    const names = judged.filter((j) => j.blocked).map((j) => j.as ?? j.name)
    if (names.length) blocked.set(server, [...new Set(names)].sort())
  }))
  return new Map([...blocked].sort(([a], [b]) => a.localeCompare(b)))
}

function extractToolRefsFromSources(sources: string[]): ToolRef[] {
  const seen = new Set<string>()
  const refs: ToolRef[] = []
  for (const src of sources) {
    for (const ref of extractToolRefs(src)) {
      const key = `${ref.server}.${ref.tool}`
      if (seen.has(key)) continue
      seen.add(key)
      refs.push(ref)
    }
  }
  return refs
}

async function batchAllowHints(code: string, offers: Offer[]): Promise<string[]> {
  const sources = await collectCodeSources(code)
  const refs = extractToolRefsFromSources(sources)
  if (!refs.length) return []
  const blockedByServer = await findBlockedRefs(refs, offers)
  const hints: string[] = []
  for (const [server, tools] of blockedByServer) {
    if (tools.length < 2) continue
    hints.push(`To allow all blocked tools in this script at once:\n  ${command()} allow ${server} ${tools.map(quoted).join(' ')}`)
  }
  return hints
}

/**
 * An error as the script's author would want it: `Error: Error: ` said once, and places in the program given as lines of
 * their own code, without the lines of helpers put in front of it.
 */
function cleanError(message: string, offset = 0): string {
  let text = String(message ?? '')
  while (/\b(\w*Error): \1: /.test(text)) text = text.replace(/\b(\w*Error): \1: /g, '$1: ')
  if (offset > 0) {
    text = text
      .split('\n')
      .filter((line) => {
        const m = /^\s*at <program>:(\d+):\d+\s*$/.exec(line) ?? /^\s*>?\s*(\d+) \|/.exec(line)
        return !m || Number(m[1]) > offset
      })
      .join('\n')
      .replace(/<program>:(\d+):(\d+)/g, (_all, l: string, c: string) => Number(l) > offset ? `<program>:${Number(l) - offset}:${c}` : '<helpers>')
      .replace(/^(\s*>?\s*)(\d+)( \|)/gm, (_all, pre: string, l: string, bar: string) => `${pre}${Number(l) - offset}${bar}`)
  }
  return text
}

async function run(code: string, args: Record<string, unknown>, offers: Offer[], most: Limits, signal: AbortSignal, onProgram?: (p: any) => void, ran: Ran = freshRan()): Promise<string> {
  const loaded = await loadModules(code)
  const runtime = makeRuntime(args, offers, most, ran)
  // The helpers and imported modules each on lines of their own, so that a place in the script can be given as a line of it.
  const head = `${PRELUDE}\n${loaded.prelude}${loaded.prelude && !loaded.prelude.endsWith('\n') ? '\n' : ''}`
  const offset = head.split('\n').length - 1
  const fullCode = `${head}${loaded.code}`
  let r
  try {
    if (typeof (runtime as any).program === 'function') {
      const program = (runtime as any).program(fullCode)
      onProgram?.(program)
      r = await program.run({ signal })
    } else {
      r = await runtime.execute(fullCode, { signal })
    }
  } catch (e) {
    if (signal.aborted) {
      const log = formatLogTrailer(ran)
      throw new Error(`The script was stopped.${effects(ran)}${log}`)
    }
    if (e instanceof Error) {
      e.message = cleanError(e.message, offset)
      if (ran.blocked.size > 0) {
        const hints = await batchAllowHints(code, offers).catch(() => [])
        if (hints.length) e.message = `${e.message}\n${hints.join('\n')}`
      }
    }
    throw e
  }
  const log = formatLogTrailer(ran)
  // A script may have caught it, and its answer would not say so.
  const blocked = [...ran.blocked]
  if (!r.ok) {
    const late = r.error.kind === 'TimeoutExceeded'
    const what = late ? `The script was stopped after ${most.timeoutSeconds} s. For more time give timeoutSeconds; 0 is no limit.` : `The script failed: ${cleanError(r.error.message, offset)}`
    const extra = blocked.filter((b) => !what.includes(b))
    const hints = ran.blocked.size > 0 ? await batchAllowHints(code, offers).catch(() => []) : []
    throw new Error(cut([what, ...extra, ...hints].join('\n') + effects(ran) + log, most.maxOutput))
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

function streamLog(ran: Ran, line: string): void {
  if (ran.streamed > MAX_STREAM_PIECES) return
  ran.streamed++
  try {
    // The last piece says that there is more, and the result still has all of the console that it keeps.
    piece(ran.streamed > MAX_STREAM_PIECES
      ? '...further console output withheld'
      : line.length > MAX_STREAM_LINE ? line.slice(0, MAX_STREAM_LINE) : line)
  } catch {}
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
  const use = (server: string, tool: string) => Host.fn(async ([input], { signal }) => {
    if (maxCalls > 0 && ++ran.made > maxCalls) throw Host.fail('TooManyCalls', `the script may make at most ${maxCalls} tool calls; raise maxCalls to allow more`)
    const name = `${server}.${tool}`
    if (input !== undefined && (typeof input !== 'object' || input === null || Array.isArray(input))) throw Host.fail('WrongInput', `${name} takes one object, such as { id: 1 }`)
    let r: { value?: unknown, news?: string, blocked?: string }
    try { r = await call('policy.run', { server, tool, args: input ?? {} }, { signal }) } catch (e) {
      const message = (e as Error).message
      // Refused before it reached the server: nothing was done that the script should be told stays.
      if (!NOT_SENT.test(message)) count(ran, name)
      throw Host.fail('ToolFailed', `${name}: ${message}`)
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
  const say = (mark: string, stream = false) => Host.fn((all: readonly unknown[]) => {
    const line = mark + all.map((a) => formatValue(a)).join(' ')
    pushLog(ran, line)
    if (stream) streamLog(ran, line)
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
          return audited('resources/read', server!, uri, () => call('servers.readResource', { server, uri }, { signal }))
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
          return audited('prompts/get', server!, name, () => call('servers.getPrompt', { server, name, ...(pArgs !== undefined ? { args: pArgs } : {}) }, { signal }))
        }, { type: 'async', idempotent: true })
        return Host.missing(`prompts.${path.join('.')} is not available; use .list() or .get(name, args?)`, [`prompts.${server}.list`, `prompts.${server}.get`])
      },
    }),
    search: Host.fn(([query, options]) => call('catalog.search', searchInput(query, options)), { type: 'async', idempotent: true }),
    elicit: Host.fn(async ([params]) => {
      if (!params || typeof params !== 'object' || Array.isArray(params)) {
        throw Host.fail('WrongInput', 'elicit takes { message, requestedSchema } (or URL-mode params)')
      }
      const r: any = await call('agents.elicit', { params })
      if (r?.unsupported) throw Host.fail('Unsupported', r.why ?? 'the connected MCP client does not advertise elicitation support')
      if (r?.error) throw Host.fail('ElicitError', r.error.message ?? JSON.stringify(r.error))
      return r?.result ?? {}
    }, { type: 'async' }),
    sleep: Host.fn(([ms], { signal }) => sleepMs(Number(ms), signal), { type: 'async', idempotent: true }),
    sliceResult: Host.fn(([id, offset = 0, length = 8000]) => {
      if (typeof id !== 'string' || !SPILL_ID.test(id)) {
        throw Host.fail('WrongInput', 'sliceResult id must be the 32 hex characters given as id= where the result was cut')
      }
      const off = Number(offset)
      const len = Number(length)
      if (!Number.isInteger(off) || off < 0) throw Host.fail('WrongInput', 'sliceResult offset must be a non-negative whole number')
      if (!Number.isInteger(len) || len <= 0) throw Host.fail('WrongInput', 'sliceResult length must be a positive whole number')
      const file = join(folder(), 'results', `${id}.txt`)
      if (!existsSync(file)) throw Host.fail('NotFound', `there is no saved result with id ${id}`)
      const full = readFileSync(file, 'utf8')
      const text = full.slice(off, off + len)
      return { id, offset: off, length: text.length, total: full.length, done: off + text.length >= full.length, text }
    }, { idempotent: true }),
    setTimeout: Host.fn(() => { throw Host.fail('NoTimers', 'there is no setTimeout here; to wait, use: await sleep(ms)') }),
    __log: Host.fn(([mark, text, kind]) => {
      const line = String(mark ?? '') + String(text ?? '')
      pushLog(ran, line)
      if (kind === 'log' || kind === 'info' || kind === 'warn' || kind === 'error') streamLog(ran, line)
    }),
    console: { log: say('', true), info: say('', true), debug: say(''), warn: say('warning: ', true), error: say('error: ', true) },
  }
}

/** An error of `policy.run` that came before the call was sent to the server. */
const NOT_SENT = /has no tool|\bBLOCKED\b/
/** The ids that `cut` gives a result it keeps: 128 random bits in hex. */
const SPILL_ID = /^[a-f0-9]{32}$/

/** What `catalog.search` takes, from `search(query)`, `search(query, { server, limit })` or `search({ query, server, limit })`. */
function searchInput(query: unknown, options: unknown): { query: string, server?: string, limit?: number } {
  const o = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
  const opts = typeof query === 'object' && query !== null && !Array.isArray(query) ? o(query) : { ...o(options), query }
  const out: { query: string, server?: string, limit?: number } = { query: opts.query == null ? '' : String(opts.query) }
  if (typeof opts.server === 'string' && opts.server) out.server = opts.server
  const limit = Number(opts.limit)
  if (opts.limit !== undefined && Number.isFinite(limit) && limit > 0) out.limit = Math.trunc(limit)
  return out
}

/**
 * Reads a resource or gets a prompt, and has `policy` record it. The record never holds up or fails the read: a `policy`
 * without `auditEvent`, or a log that cannot be written, is left be.
 */
async function audited<T>(kind: 'resources/read' | 'prompts/get', server: string, target: string, read: () => Promise<T>): Promise<T> {
  const note = (ok: boolean, why?: string) => {
    try { void Promise.resolve(call('policy.auditEvent', { kind, server, target, ok, ...(why ? { why } : {}) })).catch(() => {}) } catch {}
  }
  try {
    const value = await read()
    note(true)
    return value
  } catch (e) {
    note(false, (e as Error)?.message)
    throw e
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
  // Not to be guessed: 128 bits from the system's random source. The newest are kept by when they were written.
  const id = randomBytes(16).toString('hex')
  const file = join(dir, `${id}.txt`)
  writeFileSync(file, text, { mode: 0o600 })
  const kept = readdirSync(dir).map((name) => {
    const path = join(dir, name)
    try { return { path, at: statSync(path).mtimeMs } } catch { return { path, at: 0 } }
  }).sort((a, b) => a.at - b.at)
  for (const old of kept.slice(0, -KEEP)) if (old.path !== file) rmSync(old.path, { force: true })
  return `${text.slice(0, most)}\n[Cut: ${most} of ${text.length} characters shown (id=${id}). All of it is in ${file}. To see more here, return less or give maxOutput; 0 is no limit. In a script: sliceResult("${id}", offset, length).]`
}

/** A version in which scripts do not run is refused. */
export async function health(): Promise<void> {
  const offers = [{ name: 'a', tools: [{ as: 'b_c' }, { as: 'd.e' }] }]
  const got = await run(
    'const n: number = args.n as number; const mapped = await map([1, 2], async (x: number) => x * 2, { concurrency: 2 }); const settled = await mapSettled([1, 2], async (x: number) => { if (x === 2) throw new Error("boom"); return x }); let tries = 0; const rv = await retry(async () => { tries++; if (tries < 2) throw new Error("again"); return 42 }, { retries: 2, delayMs: 1 }); console.log("ok", { k: 1 }); return [n + 1, Object.keys(tools), Object.keys(tools.a), Object.keys(tools.a.d), typeof process, typeof fetch, mapped, settled[0].ok, settled[1].ok, rv, Object.keys(resources.a), Object.keys(prompts.a)]',
    { n: 1 },
    offers,
    { timeoutSeconds: 10, maxCalls: 0, maxOutput: 0 },
    new AbortController().signal,
  )
  const expected = '[2,["a"],["b_c","d"],["e"],"undefined","undefined",[2,4],true,false,42,["list","read"],["list","get"]]'
  if (!got.startsWith(expected)) throw new Error(`a trial script gave ${got}`)
}
