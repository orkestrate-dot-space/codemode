// Tells agents what is connected before they search: the description of `search` names it. Many agent apps show their agent a tool only
// when its description fits what it looks for, and without this nothing would say that openswarm is behind codemode.
import { call, piece } from 'liquid'

interface Offer { name: string, about?: string, tools: { as: string }[] }

/** What each agent was last told. */
const told = new Map<string, string>()

/** Every message of an agent comes through here. Liquid answers those for which this gives nothing. */
export async function message({ agent, message: m }: { agent: string, message: any }) {
  if (m.method !== 'tools/list') {
    if (!told.has(agent)) return
    const now = await connected()
    if (told.get(agent) === now) return
    told.set(agent, now)
    piece({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
    return
  }
  const [tools, now] = await Promise.all([call('liquid.tools'), connected()])
  told.set(agent, now)
  return { result: { tools: tools.map((t: any) => ({
    name: t.name,
    description: t.tool === 'catalog.search' ? `${t.description}\n\n${now}` : t.description,
    inputSchema: t.input,
    ...(t.readOnly ? { annotations: { readOnlyHint: true } } : {}),
  })) } }
}

/** One line for each server: its name, what it says of itself, and its groups of tools. */
async function connected(): Promise<string> {
  const all: Offer[] = await call('servers.offers', {})
  if (!all.length) return 'Nothing is connected yet.'
  return `Connected now:\n${all.map((s) => {
    const groups = [...new Set(s.tools.filter((t) => t.as.includes('.')).map((t) => t.as.split('.')[0]!))]
    const count = `${s.tools.length} ${s.tools.length === 1 ? 'tool' : 'tools'}`
    return `- ${s.name} (${count})${s.about ? `: ${s.about}` : ''}${groups.length ? ` (${groups.join(', ')})` : ''}`
  }).join('\n')}`
}
