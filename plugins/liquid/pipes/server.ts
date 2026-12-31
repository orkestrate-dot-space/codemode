// Holds processes that speak JSON-RPC, one message per line, such as MCP servers, so that every other plugin can change
// while they run. It starts one, sends it a message, and hands back the message that answers it. It knows JSON-RPC's ids and
// nothing of what the messages mean: that belongs in the plugins that call it.
//
// Any change in this folder closes every process, so what can be anywhere else should be.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { call, stopped } from 'liquid'

/** A message to send before anyone else may use the process. With `seconds` it is a request, and its answer is waited for. */
interface First { method: string, params?: unknown, seconds?: number }
/** A notification the process sent, numbered in the order it came. */
interface Heard { seq: number, method: string, params?: unknown }
interface Held {
  greeted: Promise<object[]>, child: ChildProcess, closed?: boolean, waiting: Map<number, (answer: object) => void>, errors: string, next: number,
  heard: Heard[], seq: number, toolsDirty: boolean,
}
const held = new Map<string, Held>()
/** How many notifications are kept per process; older ones are dropped. */
const KEEP = 100
/** The longest line kept from a process's stdout; a longer one is dropped. */
const MAX_LINE = 16 * 1024 * 1024
/** Only these of our own environment variables reach a process, with the ones of `env` on top. */
const SAFE_ENV = ['PATH', 'HOME', 'USER', 'TMPDIR', 'SHELL', 'LANG', 'LC_ALL', 'TERM', 'NODE_ENV', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'SYSTEMROOT', 'COMSPEC', 'TEMP', 'TMP', 'PATHEXT']
/** On Unix each process leads a group of its own, so that it can be ended with everything it started. */
const GROUPS = process.platform !== 'win32'

function baseEnv(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    // Windows names them in any case.
    const upper = process.platform === 'win32' ? key.toUpperCase() : key
    if (SAFE_ENV.includes(upper) || upper.startsWith('XDG_')) out[key] = value
  }
  return out
}

/**
 * Starts a process that speaks JSON-RPC, one message per line, unless one with this name runs. Gives {pid, fresh, first}; fresh is
 * false when it ran already. The messages in first are sent before anyone else can use the process, and their answers are in
 * the result; one with seconds is a request, one without needs no answer. When one fails, the process is closed. For
 * environment variables, use env: unlike the command, they are not in the list of processes that other users see.
 */
export async function open({ name, command, cwd, env, first }: { name: string, command: string[], cwd: string, env?: Record<string, string>, first?: First[] }) {
  if (!name) throw new Error('a process needs a name')
  const there = held.get(name)
  if (there) return { first: await there.greeted, pid: there.child.pid, fresh: false }
  const child = spawn(command[0]!, command.slice(1), { cwd, stdio: 'pipe', detached: GROUPS, env: { ...baseEnv(), ...env } })
  const h: Held = { greeted: Promise.resolve([]), child, waiting: new Map(), errors: '', next: 0, heard: [], seq: 0, toolsDirty: false }
  held.set(name, h)
  let left: string[] = []
  let size = 0
  let dropping = false      // in a line that is too long, until its end
  child.stdout.setEncoding('utf8').on('data', (text: string) => {
    const lines = text.split('\n')
    const last = lines.pop()!
    for (const l of lines) {
      if (!dropping) hear(h, left.join('') + l)
      left = []; size = 0; dropping = false
    }
    if (dropping) return
    left.push(last); size += last.length
    if (size > MAX_LINE) {
      process.stderr.write(`pipes: ${name} sent a line longer than ${MAX_LINE} characters; it is dropped\n`)
      left = []; size = 0; dropping = true
    }
  })
  child.stdout.on('end', () => { if (!dropping && size) hear(h, left.join('')); left = []; size = 0 })
  child.stderr.setEncoding('utf8').on('data', (text: string) => { h.errors = (h.errors + text).slice(-600) })
  child.stdin.on('error', () => {})      // it has ended, which 'close' tells
  child.on('close', (code, signal) => {
    if (held.get(name) === h) held.delete(name)
    const why = h.closed ? 'it was closed' : (signal ? `killed by ${signal}` : `exit status ${code}`) + lastWords(h)
    for (const answer of h.waiting.values()) answer({ gone: { sent: true, why } })
  })
  const started = new Promise<void>((yes, no) => {
    child.on('spawn', yes)
    child.on('error', (e) => { if (held.get(name) === h) held.delete(name); no(new Error(`it could not be started: ${e.message}`)) })
  })
  h.greeted = started.then(() => greet(h, first ?? [])).catch((e) => {
    if (held.get(name) === h) held.delete(name)
    void end(child)
    throw e
  })
  return { first: await h.greeted, pid: child.pid, fresh: true }
}

async function greet(h: Held, first: First[]): Promise<object[]> {
  const answers: object[] = []
  for (const { method, params, seconds } of first) {
    if (seconds === undefined) { say(h, { method, params: params ?? {} }); continue }
    const a: any = await request(h, method, params ?? {}, seconds)
    if (h.closed) throw new Error(`it was closed before it answered ${method}`)
    if (a.gone) throw new Error(`it stopped before it answered ${method}: ${a.gone.why}`)
    if (a.late) throw new Error(`no answer to ${method} within ${seconds} s${lastWords(h)}`)
    if (a.error) throw new Error(`${method} was refused: ${JSON.stringify(a.error)}`)
    answers.push(a)
  }
  return answers
}

/** The process, once it can be used. */
async function ready(name: string): Promise<Held | undefined> {
  const h = held.get(name)
  await h?.greeted.catch(() => {})
  return h && held.get(name) === h ? h : undefined
}

/**
 * Sends a request and gives the answer as it came ({result} or {error}), {late: {id, why}} when it took too long, or
 * {gone: {sent, why}} when the process is not there. Without seconds it waits as long as it takes. When the caller stops
 * waiting, the process is sent the message that cancel names, with the id of the request, as MCP servers want it.
 */
export async function ask({ name, method, seconds, params, cancel }: { name: string, method: string, seconds?: number, params: unknown, cancel?: string }) {
  const h = await ready(name)
  if (!h) return { gone: { sent: false, why: `${name} is not running` } }
  return request(h, method, params, seconds, cancel)
}

function request(h: Held, method: string, params: unknown, seconds?: number, cancel?: string): Promise<object> {
  const id = ++h.next
  const signal = cancel ? stopped() : undefined      // setting up a process serves everyone, not only who asked first
  return new Promise<object>((done) => {
    const answer = (a: object): void => { clearTimeout(timer); signal?.removeEventListener('abort', leave); h.waiting.delete(id); done(a) }
    const drop = (why: string): void => { if (cancel) say(h, { method: cancel, params: { requestId: id, reason: why } }); answer({ late: { id, why } }) }
    const leave = (): void => drop('the caller stopped waiting')
    // A timer cannot be longer than 24 days: more than that is no limit.
    const timer = seconds !== undefined && seconds * 1000 < 2 ** 31 ? setTimeout(() => drop(`no answer within ${seconds} s${lastWords(h)}`), seconds * 1000) : undefined
    signal?.addEventListener('abort', leave, { once: true })
    h.waiting.set(id, answer)
    say(h, { id, method, params })
    if (signal?.aborted) leave()      // it stopped waiting while the process was being set up
  })
}

/** Sends a message that has no answer. */
export async function tell({ name, method, params }: { name: string, method: string, params: unknown }) {
  const h = await ready(name)
  if (!h) return { gone: { sent: false, why: `${name} is not running` } }
  say(h, { method, params })
}

/**
 * The notifications the process sent (the last 100), oldest first, as {seq, method, params}; with since, only those after
 * that seq. toolsDirty is true when it said its tools changed since the last call, and is cleared by this call. A process
 * that is not running gives no events and toolsDirty false.
 */
export function events({ name, since }: { name: string, since?: number }) {
  const h = held.get(name)
  if (!h) return { events: [] as Heard[], toolsDirty: false }
  const events = since === undefined ? [...h.heard] : h.heard.filter((e) => e.seq > since)
  const toolsDirty = h.toolsDirty
  h.toolsDirty = false
  return { events, toolsDirty }
}

/** Ends a process. */
export async function close({ name }: { name: string }) {
  const h = held.get(name)
  if (!h) return
  // Gone from here on, so that an open starts a new one.
  held.delete(name)
  h.closed = true
  const ended = new Promise((done) => h.child.once('close', done))
  await end(h.child)
  await ended
}

/** Ends every process. Named closeAll so it does not shadow Liquid's built-in `stop` command; the exit handler below covers shutdown. */
export async function closeAll() {
  await Promise.all([...held.keys()].map((name) => close({ name })))
}

// Processes lead groups of their own, so they would outlive this one: whatever is left is killed as it exits.
process.on('exit', () => { for (const h of held.values()) if (h.child.pid !== undefined) signal(h.child.pid, 'SIGKILL') })

const alive = (child: ChildProcess): boolean => child.exitCode === null && child.signalCode === null

/** Sends a signal to a process and everything it started, such as the server behind `npx`. */
function signal(pid: number, sig: NodeJS.Signals, walk = true): void {
  if (GROUPS) try { process.kill(-pid, sig); return } catch { /* not a group leader, or the group has gone */ }
  if (!walk) return
  const table = spawnSync('ps', ['-A', '-o', 'pid=', '-o', 'ppid='], { encoding: 'utf8' }).stdout ?? ''
  const pairs = table.trim().split('\n').map((line) => line.trim().split(/\s+/).map(Number))
  const all = [pid]
  for (const p of all) for (const [of, parent] of pairs) if (parent === p) all.push(of!)
  for (const p of all) try { process.kill(p, sig) } catch {}
}

/** Asks a process and everything it started to end, waits up to 1.5 s, then kills what is left. */
async function end(child: ChildProcess): Promise<void> {
  const pid = child.pid
  if (pid !== undefined && alive(child)) {
    signal(pid, 'SIGTERM')
    if (alive(child)) {
      await new Promise<void>((done) => {
        const timer = setTimeout(done, 1_500)
        child.once('exit', () => { clearTimeout(timer); done() })
      })
    }
    signal(pid, 'SIGKILL', alive(child))      // the group may outlive its leader
  }
  for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe?.destroy()
}

/** The processes that run, with their ids. @readonly */
export const running = () => [...held].map(([name, h]) => ({ name, pid: h.child.pid }))

const say = (h: Held, message: object): void => void h.child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const lastWords = (h: Held): string => h.errors.trim() ? `. Its last words on stderr: ${h.errors.trim()}` : ''

function hear(h: Held, line: string): void {
  let m: any
  try { m = JSON.parse(line) } catch { return }
  if (typeof m !== 'object' || m === null) return
  if (!m.method) return h.waiting.get(m.id)?.(m)
  if (typeof m.method !== 'string') return
  // A request from the process to us: ping is answered, elicitation/create is relayed to the MCP client when supported.
  if (m.id !== undefined) {
    if (m.method === 'ping') return say(h, { id: m.id, result: {} })
    if (m.method === 'elicitation/create') {
      void relayElicit(h, m.id, m.params ?? {})
      return
    }
    return say(h, { id: m.id, error: { code: -32601, message: refusal(m.method) } })
  }
  // A notification, such as progress or a log message, even in the middle of a request: kept, never matched to an answer.
  h.heard.push({ seq: ++h.seq, method: m.method, ...(m.params !== undefined ? { params: m.params } : {}) })
  if (h.heard.length > KEEP) h.heard.splice(0, h.heard.length - KEEP)
  if (m.method === 'notifications/tools/list_changed') h.toolsDirty = true
}

async function relayElicit(h: Held, id: number | string, params: Record<string, unknown>): Promise<void> {
  try {
    const r: any = await call('agents.elicit', { params })
    if (r && !r.unsupported && (r.result !== undefined || r.error !== undefined)) {
      if (!h.closed) say(h, r.error ? { id, error: r.error } : { id, result: r.result })
      return
    }
  } catch { /* fall through to clear -32601 refusal */ }
  if (!h.closed) say(h, { id, error: { code: -32601, message: refusal('elicitation/create') } })
}

function refusal(method: string): string {
  if (method === 'elicitation/create' || method === 'sampling/createMessage') {
    return `codemode does not support interactive ${method} inside sandboxed scripts: there is no person or model to answer it. Connect the server directly to a client that offers it if you need it`
  }
  return `this client does not offer ${method}`
}
