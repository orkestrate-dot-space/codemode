// What an agent finds: the tools of every connected server, as TypeScript that a script can be written from.
import { join } from 'node:path'
import { appDir, call } from 'liquid'
import { comment, typeOf } from './types.ts'

const LIMIT = 5        // tools shown in full for a search; `limit` says otherwise for one
const EXTRAS = 5       // resources, and prompts, shown for a search
const NAMES = 30       // names of the other tools that matched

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
  resources?: { uri: string, name?: string, description?: string, mimeType?: string, size?: number }[]
  prompts?: { name: string, description?: string, arguments?: { name: string, required?: boolean }[] }[]
}
/** A resource or prompt that a search found. */
interface Extra {
  server: string, kind: 'resource' | 'prompt', key: string, description?: string, title?: string, mime?: string, size?: number
  args?: { name: string, required?: boolean }[], score: number, matched: number
}

const INSTRUCTIONS = 400   // characters of a server's instructions shown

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
  /** The most tools to show in full, 5 if left out. 0 shows all that match. */
  limit?: number
}) {
  let servers: Offer[]
  try {
    servers = await call('servers.offers', { now: true, ...(server ? { server } : {}) })
  } catch (e) {
    if (server && /there is no server/i.test((e as Error).message)) return noServer(server)
    throw e
  }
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
      .map((r): Extra => {
        const description = text(r.description)
        const title = text(r.name)
        return {
          server: s.name, kind: 'resource', key: r.uri, description,
          ...(title && title !== r.uri && title !== description ? { title } : {}),
          ...(text(r.mimeType) ? { mime: text(r.mimeType) } : {}),
          ...(typeof r.size === 'number' && r.size >= 0 ? { size: r.size } : {}),
          score: 0, matched: 0,
        }
      }),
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
    const found = words.length ? score(f, words) : { score: 1, matched: 0 }
    f.score = found.score
    f.matched = found.matched
  }
  const hits = all.filter((f) => f.score > 0).sort((a, b) => {
    const full = Number(b.matched === words.length) - Number(a.matched === words.length)
    return full || b.score - a.score || compare(a.server, b.server) || compare(a.tool.as, b.tool.as)
  })
  for (const e of extras) {
    const found = words.length ? scoreText(`${e.server}.${e.key}`, [e.description, e.title].filter(Boolean).join(' '), words) : { score: 1, matched: 0 }
    e.score = found.score
    e.matched = found.matched
  }
  const found = extras.filter((e) => e.score > 0).sort((a, b) => b.score - a.score || compare(a.server, b.server) || compare(a.key, b.key))
  const cap = limit > 0 ? Math.min(limit, EXTRAS) : found.length
  const extra = (['resource', 'prompt'] as const).flatMap((kind) => found.filter((e) => e.kind === kind).slice(0, cap))
  // The instructions of the server searched, else of the one that matched best. They are the server's own words, not codemode's.
  const top = server ?? hits[0]?.server ?? extra[0]?.server
  const said = top ? text(servers.find((s) => s.name === top)?.instructions) : undefined
  const told = said ? [`// Instructions (${top}, third-party): ${said.length > INSTRUCTIONS ? `${said.slice(0, INSTRUCTIONS - 3)}...` : said}`] : []
  if (!hits.length && !extra.length) {
    const names = servers.map((s) => s.name).join(', ')
    return [`No tool matches "${query}". Connected servers: ${names} (${all.length} ${all.length === 1 ? 'tool' : 'tools'}). Search without a query to see all ${all.length}.`, ...told, ...lost].join('\n')
  }
  const shown = limit > 0 ? hits.slice(0, limit) : hits
  const rest = hits.slice(shown.length)
  const refused = shown.filter((f) => f.blocked)
  return [
    ...(shown.length ? [
      '// For the script that you give to `exec`:', 'declare const tools: {',
      ...[...new Set(shown.map((f) => f.server))].flatMap((name) => [`  ${name}: {`, ...body(shown.filter((f) => f.server === name)), '  }']),
      '}',
    ] : [`// No tool matches "${query}".`]),
    ...(refused.length ? [
      `// BLOCKED tools are refused until the person you work for allows them. Ask first; only they may run ${allowed()}:`,
      ...refused.map((f) => `//   ${command()} allow ${f.server} ${f.tool.as}`),
    ] : []),
    ...(rest.length ? [`// ${rest.length} more match: ${rest.slice(0, NAMES).map((f) => `${f.server}.${f.tool.as}${f.blocked ? '*' : ''}`).join(', ')}${rest.length > NAMES ? ', ...' : ''}. Give a higher limit to see them.`] : []),
    ...described(extra, found.length - extra.length),
    ...told,
    ...lost,
  ].join('\n')
}

/** What search says when there is no such server, with the name meant if one is close. */
async function noServer(name: string): Promise<string> {
  const names = ((await call('servers.offers', {}).catch(() => [])) as Offer[]).map((s) => s.name)
  if (!names.length) return `No server "${name}". Nothing is connected yet.`
  const near = closest(name, names)
  return `No server "${name}". Connected: ${names.join(', ')}.${near ? ` Did you mean "${near}"?` : ''}`
}

/** The name that differs least from `name`, if it is close enough to be a slip. */
function closest(name: string, names: string[]): string | undefined {
  const a = name.toLowerCase()
  let best: { name: string, d: number } | undefined
  for (const n of names) {
    const b = n.toLowerCase()
    const d = b.startsWith(a) || a.startsWith(b) ? 0 : distance(a, b)
    if (!best || d < best.d) best = { name: n, d }
  }
  return best && best.d <= Math.max(1, Math.floor(a.length / 3)) ? best.name : undefined
}

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1))
    row = next
  }
  return row[b.length]!
}

/** Matching resources and prompts, one line each, with what reading or getting them gives. */
function described(shown: Extra[], more: number): string[] {
  const line = (e: Extra): string => {
    const args = e.args?.length ? `, { ${e.args.map((a) => `${a.name}${a.required ? '' : '?'}`).join(', ')} }` : ''
    const how = e.kind === 'resource' ? `resources.${e.server}.read(${JSON.stringify(e.key)})` : `prompts.${e.server}.get(${JSON.stringify(e.key)}${args})`
    const about = [e.description, e.title ? `(${e.title})` : ''].filter(Boolean).join(' ')
    const facts = [e.mime, e.size !== undefined ? `${e.size} bytes` : ''].filter(Boolean).join(', ')
    return `//   ${how}${about ? `  ${about}` : ''}${facts ? ` [${facts}]` : ''}`
  }
  const of = (kind: Extra['kind'], title: string, gives: string): string[] => {
    const mine = shown.filter((e) => e.kind === kind)
    return mine.length ? [`// ${title}, ${gives}:`, ...mine.map(line)] : []
  }
  return [
    ...of('resource', 'Resources', 'each read gives Promise<{ contents: { uri: string, mimeType?: string, text?: string, blob?: string }[] }>'),
    ...of('prompt', 'Prompts', 'each get gives Promise<{ description?: string, messages: { role: "user" | "assistant", content: unknown }[] }>'),
    ...(more > 0 ? [`// ${more} more resources or prompts match. Give a higher limit, or 0, to see them.`] : []),
  ]
}

const command = (): string => join(appDir(), 'codemode')
const allowed = (): string => `${command()} allow SERVER TOOL`

/** The tools of one server, those of a group together. */
function body(all: Found[]): string[] {
  const groupOf = (f: Found): string => f.tool.as.includes('.') ? f.tool.as.split('.')[0]! : ''
  return [...new Set(all.map(groupOf))].flatMap((g) => {
    const mine = all.filter((f) => groupOf(f) === g)
    return g ? [`    ${g}: {`, ...mine.flatMap((f) => signature(f, '      ')), '    }'] : mine.flatMap((f) => signature(f, '    '))
  })
}

/** A tool in full; one that is blocked in one line, as there is no use in its types until it is allowed. */
function signature({ tool, blocked }: Found, pad: string): string[] {
  const leaf = tool.as.split('.').at(-1)
  if (blocked) {
    const about = text(tool.description)
    return [`${pad}${leaf}(...) // BLOCKED.${about ? ` ${about.length > 100 ? `${about.slice(0, 97)}...` : about}` : ''}`]
  }
  const badges = [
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
  return [...(about ? [comment(about, pad)] : []), `${pad}${leaf}(${none ? '' : `input${may ? '?' : ''}: ${typeOf(input, pad)}`}): Promise<${gives}>`]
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

/**
 * A word in the name counts most. A query word matches a whole word or the start of one; a word of one or two letters only a
 * whole word. In the name, it may also run on across words from the start of one, as listcustomers does. Returns the points and
 * how many query words matched.
 */
function score({ server, tool }: Found, words: string[]): { score: number, matched: number } {
  const name = tokenize(`${server}.${tool.as}`)
  const about = tokenize(tool.description ?? '')
  const fields = tokenize(Object.keys(tool.inputSchema?.properties ?? {}).join(' '))
  const joined = name.join('')
  const starts = name.reduce<number[]>((at, t, i) => [...at, i ? at[i - 1]! + name[i - 1]!.length : 0], [])
  let sum = 0
  let matched = 0
  for (const w of words) {
    const stem = w.length > 4 ? w.replace(/(ies|es|s|ing|ed)$/, '') : w
    const has = (tokens: string[]): boolean => tokens.some((t) => w.length < 3 ? t === w : t.startsWith(stem))
    const across = stem.length >= 4 && starts.some((at) => joined.startsWith(stem, at))
    const points = has(name) || across ? 10 : has(about) ? 3 : has(fields) ? 1 : 0
    if (points) matched++
    sum += points
  }
  return { score: sum, matched }
}

/** The same points for a resource or prompt: its name, then what it says of itself. */
function scoreText(named: string, about: string, words: string[]): { score: number, matched: number } {
  return score({ server: '', tool: { id: named, as: named, description: about }, blocked: false, score: 0, matched: 0 }, words)
}
