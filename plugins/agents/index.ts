// Tells agents what is connected before they search: the description of `search` names it. Many agent apps show their agent a tool only
// when its description fits what it looks for, and without this nothing would say that openswarm is behind codemode.
// Also passes on the resources and prompts of the connected servers, each named after its server.
import { AsyncLocalStorage } from 'node:async_hooks'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { appDir, call, piece, pieces, stopped } from 'liquid'

interface Offer { name: string, about?: string, tools: { as: string }[], resources?: unknown, prompts?: unknown }

/** What each agent was last told: the tools of every server, so a change in any of them is heard. Oldest first. */
const told = new Map<string, string>()
/** What each agent said in initialize it can do (e.g. elicitation). */
const clientCaps = new Map<string, Record<string, any>>()
/** In-flight exec calls whose agent can receive raw server-to-client requests (elicitation/create) via piece(). */
const activeEmitters = new Map<string, { count: number, emit: (v: any) => void }>()
/** Pending elicitation/create requests awaiting the MCP client's JSON-RPC response. */
const pendingElicits = new Map<string, { resolve: (m: any) => void, reject: (e: Error) => void, timer: ReturnType<typeof setTimeout> }>()
let elicitSeq = 0
const ELICIT_MS = 5 * 60_000
const TOLD = 64           // agents remembered; the oldest are forgotten
const CHECK_MS = 1_000    // how often an agent's other messages may look at what is connected

const SCHEME = 'codemode://'
const VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']
const LATEST = '2025-11-25'

/** JSON-RPC error codes: bad arguments, a resource that is not there, and a server that cannot answer. */
const BAD = -32602
const MISSING = -32002
const INTERNAL = -32603
class Bad extends Error {}

/** Every message of an agent comes through here. Liquid answers those for which this gives nothing. */
export async function message({ agent, message: m }: { agent: string, message: any }) {
  // Response from the MCP client to a server-initiated request we sent (e.g. elicitation/create).
  if (!m.method && m.id !== undefined) {
    const key = String(m.id)
    const waiter = pendingElicits.get(key)
    if (waiter) {
      clearTimeout(waiter.timer)
      pendingElicits.delete(key)
      waiter.resolve(m)
    }
    return
  }
  if (m.method === 'initialize') {
    clientCaps.delete(agent)
    clientCaps.set(agent, m.params?.capabilities && typeof m.params.capabilities === 'object' ? m.params.capabilities : {})
    while (clientCaps.size > TOLD) clientCaps.delete(clientCaps.keys().next().value!)
    return { result: hello(m.params) }
  }
  const passed = await pass(m)
  if (passed) return passed
  if (m.method === 'tools/call' && m.params?.name === 'exec' && clientCaps.get(agent)?.elicitation) {
    return runExecWithElicit(agent, m.params)
  }
  if (m.method !== 'tools/list') {
    if (!told.has(agent)) return
    const now = await connected(m.method !== 'tools/call')
    if (told.get(agent) === now.key) return
    remember(agent, now.key)
    piece({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
    return
  }
  const [tools, now] = await Promise.all([call('liquid.tools'), connected(false)])
  remember(agent, now.key)
  return { result: { tools: tools.map((t: any) => ({
    name: t.name,
    description: t.tool === 'catalog.search' ? `${t.description}\n\n${now.text}` : t.description,
    inputSchema: t.input,
    ...(t.readOnly ? { annotations: { readOnlyHint: true } } : {}),
  })) } }
}

/**
 * Runs `script.exec` inside `agents.message` when the MCP client advertised `elicitation`, so `piece()` stays live on the
 * wire and upstream `elicitation/create` requests can round-trip to the user mid-script.
 */
async function runExecWithElicit(agent: string, params: any) {
  const token = params?._meta?.progressToken
  const snap = AsyncLocalStorage.snapshot()
  const emit = (v: any) => snap(() => piece(v))
  const entry = activeEmitters.get(agent) ?? { count: 0, emit }
  entry.count += 1
  entry.emit = emit
  activeEmitters.set(agent, entry)
  let progress = 0
  try {
    const gen = pieces('script.exec', params?.arguments ?? {}, { from: agent })
    let step = await gen.next()
    while (!step.done) {
      if (token !== undefined && token !== null) {
        piece({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: ++progress, message: String(step.value) } })
      }
      step = await gen.next()
    }
    const value = step.value
    return { result: { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }], isError: false } }
  } catch (e) {
    return { result: { content: [{ type: 'text', text: (e as Error)?.message ?? String(e) }], isError: true } }
  } finally {
    const cur = activeEmitters.get(agent)
    if (cur) {
      cur.count -= 1
      if (cur.count <= 0) activeEmitters.delete(agent)
    }
  }
}

/**
 * Forwards an MCP `elicitation/create` request to the connected MCP client that advertised `capabilities.elicitation`.
 * Returns `{ result }` / `{ error }` from the client, or `{ unsupported: true, why }` when no eligible client is listening.
 */
export async function elicit({ agent, params }: { agent?: string, params: Record<string, unknown> }) {
  const target = agent && activeEmitters.has(agent) ? agent
    : activeEmitters.size === 1 ? activeEmitters.keys().next().value
    : undefined
  if (!target || !clientCaps.get(target)?.elicitation) {
    return { unsupported: true, why: 'the connected MCP client does not advertise elicitation support (or this is a headless CLI run)' }
  }
  const emitter = activeEmitters.get(target)!
  const id = `elicit-${++elicitSeq}`
  const signal = stopped()
  try {
    const resp = await new Promise<any>((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer)
        pendingElicits.delete(id)
        reject(new Error('elicitation cancelled'))
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort)
        pendingElicits.delete(id)
        reject(new Error('elicitation timed out after 5 minutes'))
      }, ELICIT_MS)
      signal.addEventListener('abort', onAbort, { once: true })
      pendingElicits.set(id, {
        timer,
        resolve: (m) => { signal.removeEventListener('abort', onAbort); resolve(m) },
        reject: (e) => { signal.removeEventListener('abort', onAbort); reject(e) },
      })
      emitter.emit({ jsonrpc: '2.0', id, method: 'elicitation/create', params: params ?? {} })
    })
    return resp.error ? { error: resp.error } : { result: resp.result ?? {} }
  } catch (e) {
    return { error: { code: INTERNAL, message: (e as Error).message } }
  }
}

/** What codemode answers to initialize: the version the agent asked for when it is known, and all that it offers. */
function hello(params: any) {
  const asked = params?.protocolVersion
  const about = instructions()
  return {
    protocolVersion: VERSIONS.includes(asked) ? asked : LATEST,
    capabilities: { tools: { listChanged: true }, logging: {}, resources: { listChanged: false }, prompts: { listChanged: false } },
    serverInfo: { name: 'codemode', version: '0.2.0' },
    ...(about ? { instructions: about } : {}),
  }
}

let said: string | undefined
/** The description in liquid.json. */
function instructions(): string | undefined {
  if (said === undefined) {
    try { said = String(JSON.parse(readFileSync(join(appDir(), 'liquid.json'), 'utf8')).description ?? '') } catch { said = '' }
  }
  return said || undefined
}

function remember(agent: string, key: string): void {
  told.delete(agent)
  told.set(agent, key)
  while (told.size > TOLD) told.delete(told.keys().next().value!)
}

/** Resources and prompts, from every connected server. Nothing for any other message. */
async function pass(m: any): Promise<{ result: any } | { error: { code: number, message: string } } | undefined> {
  const p = m.params ?? {}
  try {
    switch (m.method) {
      case 'resources/list':
        return { result: { resources: await each('resources', 'servers.resources', (server, r: any) => ({ ...r, uri: `${SCHEME}${server}/${encodeURIComponent(r.uri)}` })) } }
      case 'resources/templates/list':
        return { result: { resourceTemplates: await each(undefined, 'servers.resourceTemplates', (server, t: any) => ({ ...t, name: `${server}:${t.name}`, uriTemplate: `${SCHEME}${server}/${t.uriTemplate}` })) } }
      case 'resources/read': {
        const { server, uri } = parseUri(String(p.uri ?? ''))
        return { result: await call('servers.readResource', { server, uri }) }
      }
      case 'prompts/list':
        return { result: { prompts: await each('prompts', 'servers.prompts', (server, x: any) => ({ ...x, name: `${server}:${x.name}` })) } }
      case 'prompts/get': {
        const name = String(p.name ?? '')
        const at = name.indexOf(':')
        if (at <= 0) throw new Bad(`${name} is not SERVER:PROMPT, as prompts/list names them`)
        return { result: await call('servers.getPrompt', { server: name.slice(0, at), name: name.slice(at + 1), args: p.arguments }) }
      }
    }
  } catch (e) {
    const message = (e as Error).message
    const code = e instanceof Bad || /there is no server/i.test(message) ? BAD
      : /-32002|not found|no such|unknown (?:resource|prompt)/i.test(message) ? MISSING : INTERNAL
    return { error: { code, message } }
  }
  return undefined
}

/**
 * Asks every connected server; one that fails or cannot do it gives nothing, and the others still answer. Where servers already
 * keeps the list (`cached`), that is used: it was asked for without counting against the server's circuit, and asking again could.
 */
async function each(cached: 'resources' | 'prompts' | undefined, method: string, name: (server: string, item: any) => any): Promise<any[]> {
  const all: Offer[] = await call('servers.offers', {})
  const lists = await Promise.all(all.map(async (s) => {
    try {
      const kept = cached ? s[cached] : undefined
      const items = Array.isArray(kept) ? kept : await call(method, { server: s.name })
      return Array.isArray(items) ? items.map((i) => name(s.name, i)) : []
    } catch { return [] }
  }))
  return lists.flat()
}

/** codemode://SERVER/URI back into the server and its own uri: encoded as resources/list gives it, or as a filled template. */
function parseUri(uri: string): { server: string, uri: string } {
  if (!uri.startsWith(SCHEME)) throw new Bad(`${uri} is not a codemode:// uri, as resources/list gives them`)
  const rest = uri.slice(SCHEME.length)
  const at = rest.indexOf('/')
  if (at <= 0) throw new Bad(`${uri} names no server`)
  const own = rest.slice(at + 1)
  if (!own) throw new Bad(`${uri} names no resource`)
  if (own.includes('://')) return { server: rest.slice(0, at), uri: own }
  try { return { server: rest.slice(0, at), uri: decodeURIComponent(own) } } catch { return { server: rest.slice(0, at), uri: own } }
}

let last: { at: number, value: { text: string, key: string } } | undefined
/**
 * One line for each server: its name, what it says of itself, and its groups of tools. `key` also holds the names of all tools.
 * With `throttled`, servers are asked at most once a second; in between, what they last said is given.
 */
async function connected(throttled: boolean): Promise<{ text: string, key: string }> {
  if (throttled && last && Date.now() - last.at < CHECK_MS) return last.value
  const all: Offer[] = await call('servers.offers', {})
  const value = describe(all)
  last = { at: Date.now(), value }
  return value
}

function describe(all: Offer[]): { text: string, key: string } {
  if (!all.length) return { text: 'Nothing is connected yet.', key: '' }
  const text = `Connected now:\n${all.map((s) => {
    const groups = [...new Set(s.tools.filter((t) => t.as.includes('.')).map((t) => t.as.split('.')[0]!))]
    const count = `${s.tools.length} ${s.tools.length === 1 ? 'tool' : 'tools'}`
    return `- ${s.name} (${count})${s.about ? `: ${s.about}` : ''}${groups.length ? ` (${groups.join(', ')})` : ''}`
  }).join('\n')}`
  const key = `${text}\n${all.map((s) => `${s.name}:${s.tools.map((t) => t.as).sort().join(',')}`).join('\n')}`
  return { text, key }
}
