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
  const servers: { name: string, tools: Tool[], why?: string }[] = await call('servers.offers', { now: true, ...(server ? { server } : {}) })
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
  const lost = servers.filter((s) => s.why).map((s) => `// ${s.name} cannot be reached now: ${s.why!.replace(/[\r\n]+/g, ' ')}`)
  const words = [...new Set(tokenize(query ?? ''))]

  if (!words.length && !server) {
    const lines = servers.map((s) => {
      const mine = all.filter((f) => f.server === s.name)
      return `${s.name}: ${mine.map((f) => f.tool.as + (f.blocked ? '*' : '')).join(', ') || 'no tools'}`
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
  if (!hits.length) {
    const names = servers.map((s) => s.name).join(', ')
    return [`No tool matches "${query}". Connected servers: ${names} (${all.length} ${all.length === 1 ? 'tool' : 'tools'}). Search without a query to see all ${all.length}.`, ...lost].join('\n')
  }
  const shown = limit > 0 ? hits.slice(0, limit) : hits
  const rest = hits.slice(shown.length)
  return [
    '// For the script that you give to `exec`:', 'declare const tools: {',
    ...[...new Set(shown.map((f) => f.server))].flatMap((name) => [`  ${name}: {`, ...body(shown.filter((f) => f.server === name)), '  }']),
    '}',
    ...(shown.some((f) => f.blocked) ? [`// Tools marked BLOCKED are refused until the person you work for allows them. Ask first; only they may run: ${allowed()}`] : []),
    ...(rest.length ? [`// ${rest.length} more match: ${rest.slice(0, 30).map((f) => `${f.server}.${f.tool.as}`).join(', ')}${rest.length > 30 ? ', ...' : ''}. Give a higher limit to see them.`] : []),
    ...lost,
  ].join('\n')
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
