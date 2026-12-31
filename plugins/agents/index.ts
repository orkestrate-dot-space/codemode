// Tells agents what is connected before they search: the description of `search` names it. Many agent apps show their agent a tool only
// when its description fits what it looks for, and without this nothing would say that openswarm is behind codemode.
// Also passes on the resources and prompts of the connected servers, each named after its server.
import { call, piece } from 'liquid'

interface Offer { name: string, about?: string, tools: { as: string }[] }

/** What each agent was last told: the tools of every server, so a change in any of them is heard. */
const told = new Map<string, string>()

const SCHEME = 'codemode://'

/** Every message of an agent comes through here. Liquid answers those for which this gives nothing. */
export async function message({ agent, message: m }: { agent: string, message: any }) {
  const passed = await pass(m)
  if (passed) return passed
  if (m.method !== 'tools/list') {
    if (!told.has(agent)) return
    const { key } = await connected()
    if (told.get(agent) === key) return
    told.set(agent, key)
    piece({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
    return
  }
  const [tools, now] = await Promise.all([call('liquid.tools'), connected()])
  told.set(agent, now.key)
  return { result: { tools: tools.map((t: any) => ({
    name: t.name,
    description: t.tool === 'catalog.search' ? `${t.description}\n\n${now.text}` : t.description,
    inputSchema: t.input,
    ...(t.readOnly ? { annotations: { readOnlyHint: true } } : {}),
  })) } }
}

/** Resources and prompts, from every connected server. Nothing for any other message. */
async function pass(m: any): Promise<{ result: any } | { error: { code: number, message: string } } | undefined> {
  const p = m.params ?? {}
  try {
    switch (m.method) {
      case 'resources/list':
        return { result: { resources: await each('servers.resources', (server, r: any) => ({ ...r, uri: `${SCHEME}${server}/${encodeURIComponent(r.uri)}` })) } }
      case 'resources/templates/list':
        return { result: { resourceTemplates: await each('servers.resourceTemplates', (server, t: any) => ({ ...t, name: `${server}:${t.name}` })) } }
      case 'resources/read': {
        const { server, uri } = parseUri(String(p.uri ?? ''))
        return { result: await call('servers.readResource', { server, uri }) }
      }
      case 'prompts/list':
        return { result: { prompts: await each('servers.prompts', (server, x: any) => ({ ...x, name: `${server}:${x.name}` })) } }
      case 'prompts/get': {
        const name = String(p.name ?? '')
        const at = name.indexOf(':')
        if (at <= 0) throw new Error(`${name} is not SERVER:PROMPT, as prompts/list names them`)
        return { result: await call('servers.getPrompt', { server: name.slice(0, at), name: name.slice(at + 1), args: p.arguments }) }
      }
    }
  } catch (e) {
    return { error: { code: -32602, message: (e as Error).message } }
  }
  return undefined
}

/** Asks every connected server; one that fails or cannot do it gives nothing, and the others still answer. */
async function each(method: string, name: (server: string, item: any) => any): Promise<any[]> {
  const all: Offer[] = await call('servers.offers', {})
  const lists = await Promise.all(all.map(async (s) => {
    try {
      const items = await call(method, { server: s.name })
      return Array.isArray(items) ? items.map((i) => name(s.name, i)) : []
    } catch { return [] }
  }))
  return lists.flat()
}

/** codemode://SERVER/ENCODED-URI back into the server and its own uri. */
function parseUri(uri: string): { server: string, uri: string } {
  if (!uri.startsWith(SCHEME)) throw new Error(`${uri} is not a codemode:// uri, as resources/list gives them`)
  const rest = uri.slice(SCHEME.length)
  const at = rest.indexOf('/')
  if (at <= 0) throw new Error(`${uri} names no server`)
  return { server: rest.slice(0, at), uri: decodeURIComponent(rest.slice(at + 1)) }
}

/** One line for each server: its name, what it says of itself, and its groups of tools. `key` also holds the names of all tools. */
async function connected(): Promise<{ text: string, key: string }> {
  const all: Offer[] = await call('servers.offers', {})
  if (!all.length) return { text: 'Nothing is connected yet.', key: '' }
  const text = `Connected now:\n${all.map((s) => {
    const groups = [...new Set(s.tools.filter((t) => t.as.includes('.')).map((t) => t.as.split('.')[0]!))]
    const count = `${s.tools.length} ${s.tools.length === 1 ? 'tool' : 'tools'}`
    return `- ${s.name} (${count})${s.about ? `: ${s.about}` : ''}${groups.length ? ` (${groups.join(', ')})` : ''}`
  }).join('\n')}`
  const key = `${text}\n${all.map((s) => `${s.name}:${s.tools.map((t) => t.as).sort().join(',')}`).join('\n')}`
  return { text, key }
}
