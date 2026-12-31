// What an agent finds: the tools of every connected server, as TypeScript that a script can be written from.
import { join } from 'node:path'
import { appDir, call } from 'liquid'
import { comment, typeOf } from './types.ts'

const LIMIT = 12      // tools shown in full for a search; `limit` says otherwise for one

interface Tool {
  id: string
  /** How a script writes it, such as worktree.create. */
  as: string
  description?: string
  inputSchema?: any
  outputSchema?: any
  annotations?: {
    readOnlyHint?: boolean
    destructiveHint?: boolean
    idempotentHint?: boolean
    openWorldHint?: boolean
  }
}
interface Found { server: string, tool: Tool, blocked: boolean, score: number, matched: number }
/** What servers.offers may give besides tools; any of it may be missing or malformed. */
interface Offer {
  name: string
  tools: Tool[]
  why?: string
  authHint?: string
  instructions?: string
  resources?: { uri: string, name?: string, description?: string }[]
  prompts?: { name: string, description?: string, arguments?: { name: string, required?: boolean }[] }[]
}
/** A resource or prompt that a search found. */
interface Extra { server: string, kind: 'resource' | 'prompt', key: string, description?: string, args?: { name: string, required?: boolean }[], score: number, matched: number }

const INSTRUCTIONS = 500   // characters of a server's instructions shown

const text = (v: unknown): string | undefined => typeof v === 'string' && v.trim() ? v.replace(/\s+/g, ' ').trim() : undefined
const list = <T>(v: unknown, ok: (x: any) => boolean): T[] => Array.isArray(v) ? v.filter((x) => x && typeof x === 'object' && ok(x)) : []
const plural = (n: number, one: string): string => `${n} ${n === 1 ? one : `${one}s`}`

/**
 * Finds tools for `exec` and shows how to call them, as TypeScript. Without a query it lists the names of all tools by server.
 * Search before writing a script: the names and inputs are not to be guessed. Inside `exec`, use `await search('words')`.
 * @readonly
 */
export async function search({ query, server, limit = LIMIT }: {
  /** What the tools should do, in a few words, or part of a name. */
  query?: string
  /** Only this server. */
  server?: string
  /** The most tools to show, 12 if left out. 0 shows all that match. */
  limit?: number
}) {
  const servers: Offer[] = await call('servers.offers', { now: true, ...(server ? { server } : {}) })
  if (!servers.length) return 'Nothing is connected to codemode yet. The person you work for can connect a Liquid app or an MCP server; `codemode list` in a shell says how.'
  const all: Found[] = (await Promise.all(servers.map(async (s) => {
    const judged: { name: string, blocked: boolean }[] = await call('policy.judge', {
      server: s.name,
      tools: s.tools.map((t) => ({
        name: t.id,
        as: t.as,
        reads: t.annotations?.readOnlyHint === true,
        destructive: t.annotations?.destructiveHint === true,
        idempotent: t.annotations?.idempotentHint === true,
      })),
    })
    const blocked = new Set(judged.filter((j) => j.blocked).map((j) => j.name))
    return s.tools.map((tool) => ({ server: s.name, tool, blocked: blocked.has(tool.id), score: 0, matched: 0 }))
  }))).flat()
  const lost = servers.filter((s) => s.why).map((s) => {
    const hint = text(s.authHint)
    return `// ${s.name} cannot be reached now: ${s.why!.replace(/[\r\n]+/g, ' ')}${hint ? ` (${hint})` : ''}`
  })
  const extras: Extra[] = servers.flatMap((s) => [
    ...list<NonNullable<Offer['resources']>[number]>(s.resources, (r) => typeof r.uri === 'string')
      .map((r): Extra => ({ server: s.name, kind: 'resource', key: r.uri, description: text(r.description) ?? text(r.name), score: 0, matched: 0 })),
    ...list<NonNullable<Offer['prompts']>[number]>(s.prompts, (p) => typeof p.name === 'string')
      .map((p): Extra => ({ server: s.name, kind: 'prompt', key: p.name, description: text(p.description), args: list(p.arguments, (a) => typeof a.name === 'string'), score: 0, matched: 0 })),
  ])
  const words = [...new Set(tokenize(query ?? ''))]

  if (!words.length && !server) {
    const lines = servers.map((s) => {
      const mine = all.filter((f) => f.server === s.name)
      const r = extras.filter((e) => e.server === s.name && e.kind === 'resource').length
      const p = extras.filter((e) => e.server === s.name && e.kind === 'prompt').length
      const more = [r ? plural(r, 'resource') : '', p ? plural(p, 'prompt') : ''].filter(Boolean).join(', ')
      return `${s.name}: ${mine.map((f) => f.tool.as + (f.blocked ? '*' : '')).join(', ') || 'no tools'}${more ? ` (${more})` : ''}`
    })
    return [...lines, ...(all.some((f) => f.blocked) ? ['', `* refused until the person you work for allows them. Only they may run: ${allowed()}`] : []), ...lost, '', 'Search with a few words, or with a server, to see how to call them.'].join('\n')
  }

  for (const f of all) {
    if (words.length) {
      const found = score(f, words)
      f.score = found.score
      f.matched = found.matched
    } else {
      f.score = 1
    }
  }
  const hits = all.filter((f) => f.score > 0).sort((a, b) => {
    const full = Number(b.matched === words.length) - Number(a.matched === words.length)
    return full || b.score - a.score || compare(a.server, b.server) || compare(a.tool.as, b.tool.as)
  })
  for (const e of extras) {
    const found = words.length ? scoreText(`${e.server}.${e.key}`, e.description ?? '', words) : { score: 1, matched: 0 }
    e.score = found.score
    e.matched = found.matched
  }
  const found = extras.filter((e) => e.score > 0).sort((a, b) => b.score - a.score || compare(a.server, b.server) || compare(a.key, b.key))
  const extra = limit > 0 ? found.slice(0, limit) : found
  // The instructions of the server searched, or of those whose tools, resources or prompts matched.
  const told = [...new Set([...(server ? [server] : []), ...hits.slice(0, limit > 0 ? limit : hits.length).map((f) => f.server), ...extra.map((e) => e.server)])]
    .flatMap((name) => {
      const said = text(servers.find((s) => s.name === name)?.instructions)
      return said ? [`// Instructions (${name}): ${said.length > INSTRUCTIONS ? `${said.slice(0, INSTRUCTIONS - 3)}...` : said}`] : []
    })
  if (!hits.length && !extra.length) {
    const names = servers.map((s) => s.name).join(', ')
    return [`No tool matches "${query}". Connected servers: ${names} (${all.length} ${all.length === 1 ? 'tool' : 'tools'}). Search without a query to see all ${all.length}.`, ...told, ...lost].join('\n')
  }
  const shown = limit > 0 ? hits.slice(0, limit) : hits
  const rest = hits.slice(shown.length)
  return [
    ...(shown.length ? [
      '// For the script that you give to `exec`:', 'declare const tools: {',
      ...[...new Set(shown.map((f) => f.server))].flatMap((name) => [`  ${name}: {`, ...body(shown.filter((f) => f.server === name)), '  }']),
      '}',
    ] : [`// No tool matches "${query}".`]),
    ...(shown.some((f) => f.blocked) ? [`// Tools marked BLOCKED are refused until the person you work for allows them. Ask first; only they may run: ${allowed()}`] : []),
    ...(rest.length ? [`// ${rest.length} more match: ${rest.slice(0, 30).map((f) => `${f.server}.${f.tool.as}`).join(', ')}${rest.length > 30 ? ', ...' : ''}. Give a higher limit to see them.`] : []),
    ...described(extra, found.length - extra.length),
    ...told,
    ...lost,
  ].join('\n')
}

/** Matching resources and prompts, one line each. */
function described(shown: Extra[], more: number): string[] {
  const line = (e: Extra): string => {
    const args = e.args?.length ? `, { ${e.args.map((a) => `${a.name}${a.required ? '' : '?'}`).join(', ')} }` : ''
    const how = e.kind === 'resource' ? `resources.${e.server}.read(${JSON.stringify(e.key)})` : `prompts.${e.server}.get(${JSON.stringify(e.key)}${args})`
    return `//   ${how}${e.description ? `  ${e.description}` : ''}`
  }
  const of = (kind: Extra['kind'], title: string): string[] => {
    const mine = shown.filter((e) => e.kind === kind)
    return mine.length ? [`// ${title}:`, ...mine.map(line)] : []
  }
  return [...of('resource', 'Resources'), ...of('prompt', 'Prompts'), ...(more > 0 ? [`// ${more} more resources or prompts match. Give a higher limit to see them.`] : [])]
}

const allowed = (): string => `${join(appDir(), 'codemode')} allow SERVER TOOL`

/** The tools of one server, those of a group together. */
function body(all: Found[]): string[] {
  const groupOf = (f: Found): string => f.tool.as.includes('.') ? f.tool.as.split('.')[0]! : ''
  return [...new Set(all.map(groupOf))].flatMap((g) => {
    const mine = all.filter((f) => groupOf(f) === g)
    return g ? [`    ${g}: {`, ...mine.flatMap((f) => signature(f, '      ')), '    }'] : mine.flatMap((f) => signature(f, '    '))
  })
}

function signature({ tool, blocked }: Found, pad: string): string[] {
  const badges = [
    blocked ? 'BLOCKED.' : '',
    tool.annotations?.readOnlyHint === true ? '@readonly' : '',
    tool.annotations?.destructiveHint === true ? '@destructive' : '',
    tool.annotations?.idempotentHint === true ? '@idempotent' : '',
  ].filter(Boolean).join(' ')
  const about = [badges, tool.description ?? ''].filter(Boolean).join(' ')
  const input = tool.inputSchema ?? {}
  const none = !Object.keys(input.properties ?? {}).length && !input.additionalProperties && !input.anyOf && !input.oneOf && !input.allOf
  const object = input.type === 'object' || (input.type === undefined && input.properties != null && typeof input.properties === 'object')
  const may = none || (object && !input.required?.length)
  const gives = tool.outputSchema ? typeOf(tool.outputSchema, pad) : 'unknown'
  return [...(about ? [comment(about, pad)] : []), `${pad}${tool.as.split('.').at(-1)}(${none ? '' : `input${may ? '?' : ''}: ${typeOf(input, pad)}`}): Promise<${gives}>`]
}

/** Splits HTTPServer, getInvoices, get_invoices and sha256 into lower-case words. */
function tokenize(text: string): string[] {
  return text
    .replace(/([A-Za-z])(\d)/g, '$1 $2')
    .replace(/(\d)([A-Za-z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
}

const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0

/** A word in the name counts most. Returns the points and how many query words matched. */
function score({ server, tool }: Found, words: string[]): { score: number, matched: number } {
  const name = tokenize(`${server}.${tool.as}`)
  const about = tokenize(tool.description ?? '')
  const fields = tokenize(Object.keys(tool.inputSchema?.properties ?? {}).join(' '))
  const has = (tokens: string[], stem: string): boolean => tokens.some((t) => t.includes(stem)) || tokens.join('').includes(stem)
  let sum = 0
  let matched = 0
  for (const w of words) {
    const stem = w.length > 4 ? w.replace(/(ies|es|s|ing|ed)$/, '') : w
    const points = has(name, stem) ? 10 : has(about, stem) ? 3 : has(fields, stem) ? 1 : 0
    if (points) matched++
    sum += points
  }
  return { score: sum, matched }
}

/** The same points for a resource or prompt: its name, then what it says of itself. */
function scoreText(named: string, about: string, words: string[]): { score: number, matched: number } {
  return score({ server: '', tool: { id: named, as: named, description: about }, blocked: false, score: 0, matched: 0 }, words)
}
