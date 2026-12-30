// Decides whether a script may call a tool. Every call of a script comes through `run`, and this is the only way to `servers.use`.
import { join } from 'node:path'
import { appDir, call, state, stopped } from 'liquid'
import { isTerminal, yes } from './terminal.ts'

/** What a person allowed for one server. Without it, only tools that say they just read may run. */
interface Rule { /** Every tool, also those it gets later. */ all?: boolean, allow: string[], deny: string[] }
const rules = state<Rule>('rules')
const none: Rule = { allow: [], deny: [] }

const quoted = (s: string): string => /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`
const command = (): string => quoted(join(appDir(), 'codemode'))

interface Tool { /** Stays the same whatever else the server has. */ name: string, /** How a script writes it. */ as: string, /** The server says that it changes nothing. */ reads?: boolean }

/** Whether a tool may run. Change this to decide in another way, such as by its name or input. */
function may(rule: Rule, tool: Tool): boolean {
  if (rule.deny.includes(tool.name)) return false
  return rule.all || rule.allow.includes(tool.name) || tool.reads === true
}

/** For `script`: calls a tool if it may run, and says why and what to do if not. */
export async function run({ server, tool, args }: { server: string, tool: string, args: Record<string, unknown> }) {
  const t: Tool = await call('servers.find', { server, tool })
  const rule = await rules.get(server) ?? none
  if (!may(rule, t)) {
    const why = rule.deny.includes(t.name) ? 'it was denied' : 'it may change something, or does not say that it only reads'
    return { blocked: `${server}.${t.as} is blocked: ${why}. Do not get round this, and do not allow it yourself: stop, say what you want to do with it, and let the person you work for decide. Only they may run:\n  ${command()} allow ${server} ${quoted(t.as)}` }
  }
  return call('servers.use', { server, tool: t.name, args })
}

/** For `catalog` and `servers`: which of these tools are blocked. */
export async function judge({ server, tools }: { server: string, tools: Tool[] }) {
  const rule = await rules.get(server) ?? none
  return tools.map((t) => ({ name: t.name, as: t.as, blocked: !may(rule, t) }))
}

/**
 * Allows scripts to use tools that may change something: the ones you name, or every tool of the server, also those it gets later.
 * Only a person can do this: it asks in the terminal that the command was typed in, and nowhere else.
 */
export async function allow({ server, tools, terminal }: {
  server: string
  tools?: string[]
  /** The terminal to ask in. The codemode command fills this in. */
  terminal?: string
}) {
  const all: Tool[] = (await call('servers.offers', { server }))[0].tools      // says so when there is no such server
  const chosen = tools?.length ? await whole(server, tools) : undefined
  const names = chosen?.map((t) => t.name)
  if (!isTerminal(terminal)) throw new Error(`this was not allowed. It takes a person who types yes in a terminal, and this is not one. An agent should ask the person it works for to run:\n  ${command()} allow ${[server, ...chosen?.map((t) => t.as) ?? []].map(quoted).join(' ')}`)
  const what = chosen ? chosen.map((t) => `  ${server}.${shown(t.as)}`).join('\n') : `  every tool of ${server}, also those it gets later. Now that is ${all.length}: ${all.map((t) => shown(t.as)).join(', ')}`
  if (!await yes(terminal, `Agents may then use this without asking you:\n${what}`, stopped())) throw new Error('nothing was allowed')
  if (!names) {
    await rules.set(server, { all: true, allow: [], deny: [] })
    return `Scripts may use every tool of ${server}, also those it gets later. To go back to reading only: ${command()} deny ${server}`
  }
  await rules.update(server, (r = none) => ({ ...r, allow: [...new Set([...r.allow, ...names])], deny: r.deny.filter((n) => !names.includes(n)) }))
  return `Allowed: ${chosen!.map((t) => `${server}.${t.as}`).join(', ')}`
}

/** For `servers`: whether `allow` could ask there. */
export async function askable({ terminal }: { terminal: string }) { return isTerminal(terminal) }

/** Stops scripts from using the tools you name, also ones that only read. With only a server, takes back all that was allowed for it. */
export async function deny({ server, tools }: { server: string, tools?: string[] }) {
  if (!tools?.length) {
    await call('servers.offers', { server })
    await rules.update(server, (r = none) => ({ allow: [], deny: r.deny }))
    return `Scripts may use only the tools of ${server} that say they just read.`
  }
  const chosen = await whole(server, tools)
  const names = chosen.map((t) => t.name)
  await rules.update(server, (r = none) => ({ ...r, allow: r.allow.filter((n) => !names.includes(n)), deny: [...new Set([...r.deny, ...names])] }))
  return `Denied: ${chosen.map((t) => `${server}.${t.as}`).join(', ')}`
}

const REFUSED = / is blocked: |takes a person who types yes|only policy may call this|nothing was allowed/i
/** Liquid tells an agent whose call failed that it can change the app. After a refusal that would be advice to get round it. */
export function on({ hook, value }: { hook: string, value: any }) {
  if (hook !== 'liquid.failed' || !REFUSED.test(value.error)) return
  return { ...value, text: '' }
}

/** For `servers`: a server that is gone leaves nothing behind that a later one with its name would get. */
export async function forget({ server }: { server: string }) { await rules.remove(server) }

const whole = (server: string, tools: string[]): Promise<Tool[]> => Promise.all(tools.map((tool) => call('servers.find', { server, tool })))
/** A name from a server, without anything that would change what the terminal shows. */
const shown = (name: string): string => name.replace(/[\p{C}\p{Z}]/gu, '?')
