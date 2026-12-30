// What a plugin can ask Liquid for (JSON-RPC 2.0, protocolVersion 2).
import { ask, current, notify, request } from './run.ts'
export { RpcError, appDir, folder, notify, offer, piece, request } from './run.ts'

export interface State<T> {
  get(key: string): Promise<T | undefined>
  /** Changes a value. `change` gets what is there now, and may run again if someone else changed it at the same time. */
  update(key: string, change: (now: T | undefined) => T): Promise<T>
  set(key: string, value: T): Promise<void>
  remove(key: string): Promise<void>
  /** Its entries, in order of key: all of them, or those from one key to another, and at most `limit`, counted from the end with `last`. */
  all(part?: { from?: string, to?: string, limit?: number, last?: boolean }): Promise<{ key: string, value: T }[]>
  /** The entries with any of these words in the value or the key, best match first, 20 unless you say. "Quoted words" stay together. */
  search(text: string, limit?: number): Promise<{ key: string, value: T }[]>
}

const stateCall = async (method: string, params: object): Promise<any> => (await request(method, params))?.value

/** What the plugin remembers, under a name of its own. It outlives the code, and a call that wrote it is safe. */
export function state<T = any>(name: string): State<T> {
  const read = async (key: string): Promise<{ value: T, rev: number } | null> => stateCall('state/read', { state: name, key })
  return {
    get: async (key) => (await read(key))?.value,
    async update(key, change) {
      for (;;) {
        const now = await read(key)
        const value = change(now?.value)
        if (await stateCall('state/write', { state: name, key, value, rev: now?.rev ?? 0 })) return value
      }
    },
    set: async (key, value) => void await stateCall('state/write', { state: name, key, value }),
    remove: async (key) => void await stateCall('state/write', { state: name, key, remove: true }),
    all: (part = {}) => stateCall('state/list', { ...part, state: name }),
    search: (text, limit) => stateCall('state/search', { state: name, text, limit }),
  }
}

/** Calls a tool of another plugin, whatever its language: the one that runs, with what it holds in memory. */
export const call = (tool: string, input: object = {}, how: { signal?: AbortSignal, from?: string } = {}): Promise<any> => ask(tool, input, how)

/** The same for a tool whose answer comes in pieces: `for await (const part of pieces('model.say', { text }))`. Leaving the loop stops the call. */
export async function* pieces<T = any>(tool: string, input: object = {}, how: { from?: string } = {}): AsyncGenerator<T, any> {
  const stop = new AbortController()
  const here: T[] = []
  let wake = (): void => {}
  let over = false
  const end = ask(tool, input, { ...how, signal: stop.signal, piece: (v) => { here.push(v); wake() } }).finally(() => { over = true; wake() })
  end.catch(() => {})
  try {
    for (;;) {
      while (here.length) yield here.shift()!
      if (over) return await end
      await new Promise<void>((done) => { wake = done })
    }
  } finally {
    if (!over) stop.abort()
  }
}

/** Aborted when whoever made the call that is running does not want it any more. `fetch(url, { signal: stopped() })` stops with it. */
export const stopped = (): AbortSignal => current()?.stop.signal ?? new AbortController().signal

/** Says something to everyone who is connected, without being asked. */
export const tell = async (text: string): Promise<void> => { notify('notifications/message', { text }) }

/** A moment where other plugins can join in: each gets the value in turn and may pass on another one. Gives the last. */
export const hook = async <T>(name: string, value: T): Promise<T> => {
  const parentId = current()?.id
  const params: Record<string, unknown> = { name, value }
  if (parentId !== undefined) params._meta = { parentId }
  return (await request('hooks/emit', params))?.value
}

/** Broadcasts an event to subscribers without waiting for their results. */
export const emit = (name: string, value: unknown): void => notify('events/emit', { name, value })

/** Registers a contribution (tool, hook, role, or custom kind) scoped to this plugin instance. */
export const registerContribution = async (c: { id: string, scope?: string, kind: string, target?: string, spec: unknown }): Promise<void> => {
  await request('contributions/register', c)
}

/** Disposes contributions matching `id`, `scope`, and/or `kind`. */
export const disposeContribution = (match: { id?: string, scope?: string, kind?: string }): void => {
  notify('contributions/dispose', match)
}

/** Lists active contributions across the app. */
export const listContributions = async (match: { kind?: string, target?: string } = {}): Promise<any[]> =>
  (await request('contributions/list', match))?.items ?? []

/** Lists agent-facing tools (excludes internal tools). */
export const listTools = async (): Promise<any[]> => (await request('tools/list', {}))?.tools ?? []

/** Inspects live programs, active calls, and contributions. */
export const inspect = (): Promise<{ programs: any[], calls: any[], contributions: any[] }> => request('host/inspect', {})

/** Who made the call that is running: one agent's connection, or "cli". */
export const caller = (): string => current()?.from ?? 'app'

/** The running program that made the call, if a plugin did. `liquid.plugin.ended` names it when it ends, and `inspect` lists those that run. */
export const callerInstance = (): string | undefined => current()?.instanceId

/**
 * One step of long work. Its result is kept, so after a change or a crash the work goes on with the next step instead of
 * starting over. A step that was cut off runs again, so give anything outside the app the same key each time.
 */
export async function step<T>(name: string, work: () => Promise<T> | T): Promise<T> {
  const parentId = current()?.id
  const meta = parentId !== undefined ? { _meta: { parentId } } : {}
  const r = (await request('job/step', { name, ...meta }))?.value
  if (r.done) return r.value
  if (r.moved) return new Promise<T>(() => {})      // the new version goes on from here
  const value = await work()
  await request('job/complete', { name, value, ...meta })
  return value
}
