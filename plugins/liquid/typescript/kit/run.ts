// The program Liquid starts: the plugins' functions behind the JSON-RPC 2.0 messages (protocolVersion 2) in docs/languages.md.
import { AsyncLocalStorage } from 'node:async_hooks'

delete process.env.BUN_BE_BUN      // only for this program, not for what it starts

export const PROTOCOL_VERSION = 2

export class RpcError extends Error {
  constructor(public code: number, message: string, public data?: unknown) {
    super(message)
    this.name = 'RpcError'
  }
}

interface Now { id: number, from?: string, instanceId?: string, progressToken?: string | number, stop: AbortController }
const running = new AsyncLocalStorage<Now>()
export const current = (): Now | undefined => running.getStore()

const waiting = new Map<string, { done: (v: any) => void, fail: (e: Error) => void, piece?: (v: any) => void }>()
const calls = new Map<number, Now>()
let asks = 0
// A print in a plugin must not mix with the messages.
const write = process.stdout.write.bind(process.stdout)
const send = (m: object, cb?: () => void): void => { write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n', cb) }
const reply = (id: number, result: object): void => send({ id, result })
const replyError = (id: number, code: number, message: string, data?: unknown): void =>
  send({ id, error: { code, message, ...(data !== undefined ? { data } : {}) } })
export const notify = (method: string, params: object = {}): void => send({ method, params })

console.log = console.info = console.debug = console.error

let runs = false
export interface How { /** Gets the parts of an answer that comes in pieces. */ piece?: (v: any) => void, signal?: AbortSignal, /** For whom, when it is not the one this works for. */ from?: string }

export async function request(method: string, params: object = {}, how: How = {}): Promise<any> {
  if (!runs) throw new Error(`${method} was used before it runs. While a new version is checked, the old one is still at work; do this in a tool, or in an exported start()`)
  const id = `p${++asks}`
  how.signal?.throwIfAborted()
  return new Promise((done, fail) => {
    const stop = (): void => notify('notifications/cancelled', { requestId: id })
    how.signal?.addEventListener('abort', stop, { once: true })
    const over = <T>(f: (v: T) => void) => (v: T): void => { how.signal?.removeEventListener('abort', stop); f(v) }
    waiting.set(id, { done: over(done), fail: over(fail), piece: how.piece })
    const finalParams = how.piece ? { ...params, _meta: { ...((params as any)._meta ?? {}), progressToken: id } } : params
    send({ id, method, params: finalParams })
  })
}

export async function ask(tool: string, input: unknown, how: How = {}): Promise<any> {
  const parentId = current()?.id
  const meta: Record<string, unknown> = {}
  if (parentId !== undefined) meta.parentId = parentId
  if (how.from) meta.from = how.from
  const params: Record<string, unknown> = { name: tool, arguments: input ?? {} }
  if (Object.keys(meta).length) params._meta = meta
  const res = await request('tools/call', params, how)
  return res?.value
}

/** A part of the answer to the call that is running, before the rest is there. */
export function piece(value: unknown): void {
  const now = current()
  if (now && !now.stop.signal.aborted) {
    notify('notifications/progress', { progressToken: now.progressToken ?? now.id, value: value ?? null })
  }
}

/** The tools a plugin has only while it runs. */
const live = new Map<string, { tool: object, run: (input: any) => unknown }>()
export function offer(name: string, about: { description?: string, input?: object, output?: object, readOnly?: boolean, internal?: boolean }, run: (input: any) => unknown): () => void {
  const full = `${me}.${name}`
  const tool = { ...about, name: full }
  live.set(full, { tool, run })
  void request('contributions/register', { id: full, kind: 'tool', spec: tool }).catch(() => {})
  return () => {
    if (live.get(full)?.run === run) {
      live.delete(full)
      notify('contributions/dispose', { id: full })
    }
  }
}

let me = ''
let files = ''
let appFolder = ''
/** A folder of the plugin's own, for files. It stays through changes and restarts, and is copied when the app is. */
export function folder(): string {
  if (!files) throw new Error('folder() is known from health() and start() on, not at the top of the file')
  return files
}
/** The app's source folder (for resolving files outside plugins/, such as examples/ or scripts/). */
export function appDir(): string {
  if (!appFolder) throw new Error('appDir() is known from health() and start() on (requires Liquid passing appDir in initialize)')
  return appFolder
}

const text = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** What a tool gave. From a generator, each value it yields is a piece; the answer is what it returns, or else all pieces together. */
async function whole(value: any, stopped: AbortSignal): Promise<unknown> {
  const parts = value?.[Symbol.asyncIterator] ? value[Symbol.asyncIterator]() : typeof value?.next === 'function' && value[Symbol.iterator] ? value : undefined
  if (!parts) return value
  const all: unknown[] = []
  const end = (): void => void Promise.resolve(parts.return?.()).catch(() => {})
  stopped.addEventListener('abort', end, { once: true })
  for (;;) {
    const { done, value: v } = await parts.next()
    if (done) return v ?? (all.every((x) => typeof x === 'string') ? all.join('') : all)
    all.push(v ?? null)
    piece(v)
  }
}

export async function run(plugins: Record<string, Record<string, any>>, tools: { name: string }[], uses: string[] = []): Promise<void> {
  /** What Liquid calls by itself, beside the tools. */
  const own = ['convert', 'before', 'after', 'on']
  const names = new Set(tools.map((t) => t.name))
  me = Object.keys(plugins)[0] ?? ''
  let set = (): void => {}
  const started = new Promise<void>((done) => { set = done })

  const act = async (m: any): Promise<void> => {
    if (!m || typeof m !== 'object') return

    // Response to a plugin -> host request.
    if (typeof m.id === 'string' && ('result' in m || 'error' in m)) {
      const w = waiting.get(m.id)
      waiting.delete(m.id)
      if (!w) return
      if (m.error) w.fail(new RpcError(m.error.code ?? -32603, m.error.message ?? String(m.error), m.error.data))
      else w.done(m.result)
      return
    }

    const method: string | undefined = m.method
    const params = m.params ?? {}

    if (method === 'initialize') {
      if (typeof params.protocolVersion === 'number' && params.protocolVersion > PROTOCOL_VERSION) {
        return replyError(m.id, -32004, `unsupported protocolVersion ${params.protocolVersion}; this kit speaks ${PROTOCOL_VERSION}`)
      }
      if (params.plugin) me = params.plugin
      files = params.dataDir ?? ''
      appFolder = params.appDir ?? ''
      try {
        for (const p of Object.values(plugins)) await p.health?.()
        reply(m.id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {
            tools,
            uses,
            joins: ['before', 'after'].filter((w) => Object.values(plugins).some((p) => typeof p[w] === 'function')),
          },
        })
      } catch (e) {
        replyError(m.id, -32603, `the check failed: ${text(e)}`)
      }
    } else if (method === 'lifecycle/activate') {
      runs = true
      for (const [name, p] of Object.entries(plugins)) {
        if (typeof p.start !== 'function') continue
        try { await p.start(params) } catch (e) {
          return replyError(m.id, -32603, `${name}.start failed: ${text(e)}`)
        }
      }
      reply(m.id, {})
      set()
    } else if (method === 'shutdown') {
      send({ id: m.id, result: {} }, () => process.exit(0))
    } else if (method === 'state/migrate') {
      const target = plugins[me]?.convert
      if (typeof target !== 'function') {
        return replyError(m.id, -32601, `the plugin ${me} has no function convert()`)
      }
      try {
        const value = await target({ state: params.state, from: params.fromVersion, key: params.key, value: params.value })
        if (value === undefined || value === null) reply(m.id, { drop: true })
        else reply(m.id, { value })
      } catch (e) {
        replyError(m.id, -32603, text(e))
      }
    } else if (method === 'tools/call') {
      const fullName = String(params.name ?? '')
      const dot = fullName.indexOf('.')
      const [plugin, fn] = dot >= 0 ? [fullName.slice(0, dot), fullName.slice(dot + 1)] : [me, fullName]
      const meta = params._meta ?? {}
      // Known from the start, because it can be stopped before it begins.
      const now: Now = { id: m.id, from: meta.from, instanceId: meta.instanceId, progressToken: meta.progressToken, stop: new AbortController() }
      calls.set(m.id, now)
      try {
        if (fn !== 'convert') await started       // the plugins set themselves up first
        now.stop.signal.throwIfAborted()
        const f = live.get(fullName)?.run ?? (names.has(fullName) || own.includes(fn) ? plugins[plugin]?.[fn] : undefined)
        if (typeof f !== 'function') {
          return replyError(m.id, -32601, own.includes(fn) ? `the plugin ${plugin} has no function ${fn}()` : `there is no tool ${fullName}`)
        }
        const value = await running.run(now, async () => whole(await f(params.arguments ?? {}), now.stop.signal))
        reply(m.id, { value: value ?? null })
      } catch (e) {
        const code = e instanceof RpcError ? e.code : now.stop.signal.aborted ? -32001 : -32603
        replyError(m.id, code, text(e), e instanceof RpcError ? e.data : undefined)
      } finally {
        calls.delete(m.id)
      }
    } else if (method === 'notifications/cancelled') {
      calls.get(params.requestId)?.stop.abort(new Error(params.reason || 'it was stopped'))
    } else if (method === 'notifications/progress') {
      const token = String(params.progressToken)
      waiting.get(token)?.piece?.(params.value)
    } else if (m.id !== undefined) {
      replyError(m.id, -32601, `unknown method: ${method}`)
    }
  }

  const decoder = new TextDecoder()
  let rest = ''
  for await (const chunk of process.stdin) {
    const parts = (rest + decoder.decode(chunk as Uint8Array, { stream: true })).split('\n')
    rest = parts.pop()!
    for (const line of parts) {
      if (!line.trim()) continue
      let parsed: any
      try { parsed = JSON.parse(line) } catch { continue }
      void act(parsed)
    }
  }
  process.exit(0)
}
