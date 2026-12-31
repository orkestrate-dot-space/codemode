// Finds the MCP servers that other tools already configured, imports them as read-only servers, and checks the setup.
// A config only says how to reach a server. Whether its tools may change something is decided by `policy`, not by the config.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { call } from 'liquid'

interface Connection {
  name: string
  originalName: string
  source: string
  transport: 'stdio' | 'http'
  command?: string[]
  cwd?: string
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
  placeholders: string[]
  status: 'ready' | 'unresolved' | 'collision' | 'invalid'
  issues: string[]
}

interface Collision {
  name: string
  entries: { originalName: string, source: string }[]
}

interface Scan {
  files: string[]
  candidates: Connection[]
  collisions: Collision[]
  errors: { file: string, message: string }[]
  disabled: number
}

const written = (name: string): string => name.replace(/[^A-Za-z0-9_$]/g, '_').replace(/^(?=\d)/, '_')
const expandHome = (p: string): string => p === '~' ? homedir() : p.startsWith('~/') ? join(homedir(), p.slice(2)) : p
const isDir = (p: string): boolean => { try { return statSync(p).isDirectory() } catch { return false } }
/** Where the person ran codemode from. A plugin runs in its own build folder, so PWD is the caller's folder. */
const projectDir = (): string => {
  const pwd = process.env.PWD
  if (pwd && isAbsolute(pwd) && isDir(pwd)) return pwd
  return process.cwd()
}
const unique = <T>(items: T[]): T[] => [...new Set(items)]

function sourcePaths(from?: string): string[] {
  const home = homedir()
  const cwd = projectDir()
  if (from !== undefined) {
    const asked = expandHome(from)
    const path = isAbsolute(asked) ? asked : resolve(cwd, asked)
    if (!existsSync(path)) throw new Error(`no config file at ${path}`)
    if (isDir(path)) {
      return [
        join(path, '.claude.json'),
        join(path, '.mcp.json'),
        join(path, '.config/opencode/opencode.json'),
        join(path, 'opencode.json'),
        join(path, '.omp/mcp.json'),
        join(path, '.cursor/mcp.json'),
        join(path, '.vscode/mcp.json'),
      ].filter(existsSync)
    }
    return [path]
  }
  return unique([
    join(home, '.claude.json'),
    join(cwd, '.mcp.json'),
    join(home, '.config/opencode/opencode.json'),
    join(cwd, 'opencode.json'),
    join(home, '.omp/mcp.json'),
    join(home, '.cursor/mcp.json'),
    join(cwd, '.cursor/mcp.json'),
    join(cwd, '.vscode/mcp.json'),
  ].map((p) => resolve(p))).filter((p) => existsSync(p) && !isDir(p))
}

/** JSON with comments and trailing commas, as VS Code and OpenCode allow. */
function stripComments(text: string): string {
  let out = ''
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    const n = text[i + 1]
    if (inString) {
      out += c
      if (c === '\\') { out += n ?? ''; i++; continue }
      if (c === '"') inString = false
      continue
    }
    if (c === '"') { inString = true; out += c; continue }
    if (c === '/' && n === '/') { i += 2; while (i < text.length && text[i] !== '\n') i++; i--; continue }
    if (c === '/' && n === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++; i++; continue }
    out += c
  }
  let clean = ''
  inString = false
  for (let i = 0; i < out.length; i++) {
    const c = out[i]!
    if (inString) {
      clean += c
      if (c === '\\') { clean += out[i + 1] ?? ''; i++; continue }
      if (c === '"') inString = false
      continue
    }
    if (c === '"') { inString = true; clean += c; continue }
    if (c === ',') {
      let j = i + 1
      while (j < out.length && /\s/.test(out[j]!)) j++
      if (out[j] === '}' || out[j] === ']') continue
    }
    clean += c
  }
  return clean
}

function readConfig(file: string): any {
  const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  try { return JSON.parse(text) } catch (first) {
    try { return JSON.parse(stripComments(text)) } catch { throw new Error(`invalid JSON: ${(first as Error).message}`) }
  }
}

function recordOf(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => [k, typeof v === 'string' ? v : String(v)] as const)
  return entries.length ? Object.fromEntries(entries) : undefined
}

function commandOf(entry: any): string[] | undefined {
  const args = Array.isArray(entry.args) ? entry.args.map(String) : entry.args !== undefined && entry.args !== null ? [String(entry.args)] : []
  if (Array.isArray(entry.command)) {
    const words = entry.command.map(String).filter((w: string) => w.length > 0)
    if (words.length) return [...words, ...args]
  } else if (typeof entry.command === 'string' && entry.command.length) {
    return [entry.command, ...args]
  }
  return undefined
}

const PLACEHOLDER = /\$\{input:[^}]+\}/g
function scanStrings(values: [string, unknown][], base: string): { placeholders: string[], issues: string[] } {
  const placeholders: string[] = []
  const issues: string[] = []
  const visit = (field: string, value: unknown): void => {
    if (typeof value === 'string') {
      for (const match of value.matchAll(PLACEHOLDER)) {
        const token = match[0]
        if (!placeholders.includes(token)) placeholders.push(token)
        const issue = `unresolved placeholder ${token} in ${field}`
        if (!issues.includes(issue)) issues.push(issue)
      }
    } else if (Array.isArray(value)) value.forEach((v, i) => visit(`${field}[${i}]`, v))
    else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) visit(`${field}.${k}`, v)
  }
  for (const [field, value] of values) visit(base ? `${base}.${field}` : field, value)
  return { placeholders, issues }
}

function addSection(scan: Scan, file: string, section: unknown, format: 'claude' | 'opencode' | 'vscode', scope?: string): void {
  if (!section || typeof section !== 'object' || Array.isArray(section)) return
  const source = scope ? `${file} (projects: ${scope})` : file
  for (const [originalName, raw] of Object.entries(section as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const entry = raw as any
    if (entry.enabled === false || entry.disabled === true) { scan.disabled++; continue }
    const name = written(originalName)
    if (!name) continue
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      scan.candidates.push({
        name, originalName, source, transport: 'stdio', placeholders: [], status: 'invalid',
        issues: [`"${originalName}" cannot be used as a name in a script`],
      })
      continue
    }
    const type = typeof entry.type === 'string' ? entry.type.toLowerCase() : ''
    const remoteType = ['http', 'sse', 'streamable-http', 'remote'].includes(type)
    const command = commandOf(entry)
    const url = typeof entry.url === 'string' && entry.url.trim() ? entry.url.trim() : undefined
    const remote = remoteType || (!command && !!url)
    if (remote) {
      if (!url) {
        scan.candidates.push({
          name, originalName, source, transport: 'http', placeholders: [], status: 'invalid',
          issues: ['remote server has no url'],
        })
        continue
      }
      const headers = recordOf(entry.headers ?? entry.header)
      const cwd = typeof entry.cwd === 'string' ? resolve(projectDir(), expandHome(entry.cwd)) : undefined
      const checked = scanStrings([
        ['url', url],
        ...(headers ? [['headers', headers] as [string, unknown]] : []),
        ...(cwd ? [['cwd', cwd] as [string, unknown]] : []),
      ], '')
      scan.candidates.push({
        name, originalName, source, transport: 'http', url,
        ...(headers ? { headers } : {}),
        ...(cwd ? { cwd } : {}),
        placeholders: checked.placeholders,
        status: checked.placeholders.length ? 'unresolved' : 'ready',
        issues: checked.issues,
      })
      continue
    }
    if (!command) {
      scan.candidates.push({
        name, originalName, source, transport: 'stdio', placeholders: [], status: 'invalid',
        issues: ['server has no command and no url'],
      })
      continue
    }
    const env = recordOf(format === 'opencode' ? (entry.environment ?? entry.env) : entry.env)
    const cwd = typeof entry.cwd === 'string' ? resolve(projectDir(), expandHome(entry.cwd)) : undefined
    const checked = scanStrings([
      ['command', command],
      ...(env ? [['env', env] as [string, unknown]] : []),
      ...(cwd ? [['cwd', cwd] as [string, unknown]] : []),
    ], '')
    scan.candidates.push({
      name, originalName, source, transport: 'stdio', command,
      ...(env ? { env } : {}),
      ...(cwd ? { cwd } : {}),
      placeholders: checked.placeholders,
      status: checked.placeholders.length ? 'unresolved' : 'ready',
      issues: checked.issues,
    })
  }
}

function scanConfigs({ from }: { from?: string }): Scan {
  const scan: Scan = { files: [], candidates: [], collisions: [], errors: [], disabled: 0 }
  for (const file of sourcePaths(from)) {
    scan.files.push(file)
    let data: any
    try { data = readConfig(file) } catch (e) {
      scan.errors.push({ file, message: (e as Error).message })
      continue
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      scan.errors.push({ file, message: 'config is not a JSON object' })
      continue
    }
    if (data.mcpServers !== undefined) addSection(scan, file, data.mcpServers, 'claude')
    if (data.projects && typeof data.projects === 'object' && !Array.isArray(data.projects)) {
      for (const [project, value] of Object.entries(data.projects as Record<string, any>)) {
        if (value && typeof value === 'object' && value.mcpServers !== undefined) addSection(scan, file, value.mcpServers, 'claude', project)
      }
    }
    if (data.mcp !== undefined) addSection(scan, file, data.mcp, 'opencode')
    if (data.servers !== undefined) addSection(scan, file, data.servers, 'vscode')
  }

  // The same name from two places with different commands is not safe to guess between.
  const groups = new Map<string, Connection[]>()
  for (const candidate of scan.candidates) {
    const all = groups.get(candidate.name)
    if (all) all.push(candidate)
    else groups.set(candidate.name, [candidate])
  }
  const kept: Connection[] = []
  for (const [name, group] of groups) {
    if (group.length === 1) { kept.push(group[0]!); continue }
    const signatures = new Set(group.map((c) => JSON.stringify({
      transport: c.transport,
      command: c.command,
      cwd: c.cwd,
      env: c.env ? Object.fromEntries(Object.entries(c.env).sort()) : undefined,
      url: c.url,
      headers: c.headers ? Object.fromEntries(Object.entries(c.headers).sort()) : undefined,
    })))
    const sameOriginal = group.every((c) => c.originalName === group[0]!.originalName)
    if (sameOriginal && signatures.size === 1) { kept.push(group[0]!); continue }
    scan.collisions.push({ name, entries: group.map((c) => ({ originalName: c.originalName, source: c.source })) })
    for (const candidate of group) {
      const others = group.filter((c) => c !== candidate).map((c) => `"${c.originalName}" in ${c.source}`).join(', ')
      candidate.status = 'collision'
      candidate.issues = [...candidate.issues, ...(others ? [`name collision for ${name} with ${others}`] : [])]
      kept.push(candidate)
    }
  }
  scan.candidates = kept
  return scan
}

function formatDiscover(scan: Scan): string {
  if (!scan.files.length) return 'No MCP config files found.'
  const lines = [`Scanned ${scan.files.length} config file${scan.files.length === 1 ? '' : 's'}:`]
  for (const file of scan.files) lines.push(`  ${file}`)
  if (!scan.candidates.length) lines.push('', 'No MCP servers found.')
  else {
    lines.push('', `Found ${scan.candidates.length} MCP server${scan.candidates.length === 1 ? '' : 's'}:`)
    for (const candidate of scan.candidates) {
      const renamed = candidate.originalName !== candidate.name ? ` (from "${candidate.originalName}")` : ''
      lines.push(`  ${candidate.name}${renamed}  ${candidate.transport}  ${candidate.status}  ${candidate.source}`)
      for (const issue of candidate.issues) lines.push(`    - ${issue}`)
    }
  }
  if (scan.collisions.length) {
    lines.push('', 'Name collisions:')
    for (const collision of scan.collisions) {
      lines.push(`  ${collision.name}: ${collision.entries.map((e) => `"${e.originalName}" in ${e.source}`).join('; ')}`)
    }
  }
  const unresolved = scan.candidates.filter((c) => c.placeholders.length)
  if (unresolved.length) {
    lines.push('', 'Unresolved placeholders:')
    for (const candidate of unresolved) lines.push(`  ${candidate.name}: ${candidate.placeholders.join(', ')}  (${candidate.source})`)
  }
  if (scan.errors.length) {
    lines.push('', 'Config errors:')
    for (const error of scan.errors) lines.push(`  ${error.file}: ${error.message}`)
  }
  return lines.join('\n')
}

/**
 * Finds MCP servers in Claude Code, OpenCode, omp, Cursor and VS Code configs, and shows what can be imported.
 * With `from`, reads only that config file. Secret values are never shown.
 * @readonly
 */
export async function discover({ from }: {
  /** A specific config file or folder to scan instead of the usual places. */
  from?: string
}) {
  return formatDiscover(scanConfigs({ from }))
}

function connectInput(candidate: Connection): Record<string, unknown> {
  const input: Record<string, unknown> = { name: candidate.name }
  if (candidate.url) {
    input.url = candidate.url
    if (candidate.headers) input.header = candidate.headers
    if (candidate.cwd) input.cwd = candidate.cwd
  } else if (candidate.command) {
    input.command = candidate.command
    if (candidate.cwd) input.cwd = candidate.cwd
    if (candidate.env) input.env = candidate.env
  }
  return input
}

/**
 * Imports the MCP servers found by `discover`. Servers that are already connected or cannot be resolved are skipped.
 * New ones are connected read-only: this never asks to allow tools that change something and never passes source allow-lists.
 */
export async function importConfig({ from, dryRun = false }: {
  /** A specific config file or folder to scan instead of the usual places. */
  from?: string
  /** Show what would happen without connecting anything. */
  dryRun?: boolean
}) {
  const scan = scanConfigs({ from })
  const offers: { name: string }[] = await call('servers.offers', {})
  const connectedNow = new Set(offers.map((s) => s.name))
  const would: Connection[] = []
  const connected: { candidate: Connection, result: string }[] = []
  const skipped: { name: string, reason: string }[] = []
  const failed: { name: string, reason: string }[] = []

  for (const candidate of scan.candidates) {
    if (connectedNow.has(candidate.name)) { skipped.push({ name: candidate.name, reason: 'already connected' }); continue }
    if (candidate.status === 'collision') { skipped.push({ name: candidate.name, reason: candidate.issues.find((i) => i.startsWith('name collision')) ?? 'name collision' }); continue }
    if (candidate.status === 'unresolved') { skipped.push({ name: candidate.name, reason: candidate.issues.join('; ') }); continue }
    if (candidate.status === 'invalid') {
      const reason = candidate.issues.join('; ') || 'invalid config'
      if (dryRun) skipped.push({ name: candidate.name, reason: `invalid: ${reason}` })
      else failed.push({ name: candidate.name, reason })
      continue
    }
    if (dryRun) { would.push(candidate); continue }
    try {
      const result = await call('servers.connect', connectInput(candidate))
      connected.push({ candidate, result: typeof result === 'string' ? result : JSON.stringify(result) })
      connectedNow.add(candidate.name)
    } catch (e) {
      failed.push({ name: candidate.name, reason: (e as Error).message })
    }
  }

  const lines: string[] = []
  if (dryRun) lines.push(`Import dry run: would connect ${would.length}, skipped ${skipped.length}, failed ${failed.length}.`)
  else lines.push(`Import: connected ${connected.length}, skipped ${skipped.length}, failed ${failed.length}.`)
  if (would.length) {
    lines.push('', 'Would connect:')
    for (const c of would) lines.push(`  ${c.name}  ${c.transport}  ${c.source}`)
  }
  if (connected.length) {
    lines.push('', 'Connected:')
    for (const { candidate, result } of connected) {
      lines.push(`  ${candidate.name}  ${candidate.transport}  ${candidate.source}`)
      for (const line of result.split('\n')) lines.push(`    ${line}`)
    }
  }
  if (skipped.length) {
    lines.push('', 'Skipped:')
    for (const s of skipped) lines.push(`  ${s.name}  ${s.reason}`)
  }
  if (failed.length) {
    lines.push('', 'Failed:')
    for (const f of failed) lines.push(`  ${f.name}  ${f.reason}`)
  }
  if (scan.errors.length) {
    lines.push('', 'Config errors:')
    for (const error of scan.errors) lines.push(`  ${error.file}: ${error.message}`)
  }
  if (!scan.candidates.length && !scan.errors.length) lines.push('', 'No MCP servers to import.')
  const summary = lines.join('\n')
  if (!dryRun && connected.length === 0 && (failed.length > 0 || scan.errors.length > 0)) {
    throw new Error(`${summary}\n\nImport failed: nothing was connected. Fix the errors above, or run: codemode import --from PATH`)
  }
  return summary
}

function versionOf(text: string): [number, number, number] | undefined {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text)
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined
}
const older = (a: [number, number, number], b: [number, number, number]): boolean => a[0] !== b[0] ? a[0] < b[0] : a[1] !== b[1] ? a[1] < b[1] : a[2] < b[2]
const liquidBinary = (): string => process.env.LIQUID ?? Bun.which('liquid') ?? join(homedir(), '.local/bin/liquid')

/**
 * Checks Bun, Liquid, and whether the connected servers can be reached now, with hints for what to fix.
 * @readonly
 */
export async function doctor() {
  const lines: string[] = ['Codemode doctor', '']
  const hints: string[] = []
  let allGood = true

  const bunPath = typeof Bun !== 'undefined' && typeof Bun.which === 'function' ? Bun.which('bun') : undefined
  if (!bunPath) {
    allGood = false
    lines.push('Bun: not found on PATH')
    hints.push('Install Bun: curl -fsSL https://bun.sh/install | bash')
  } else {
    try {
      const out = execFileSync(bunPath, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
      const v = versionOf(out)
      const shown = v ? v.join('.') : out.split('\n')[0] || 'unknown'
      if (!v) {
        allGood = false
        lines.push(`Bun: ${shown} (warning: could not read the version; codemode needs 1.0.0 or newer)`)
        hints.push('Update Bun: bun upgrade')
      } else if (older(v, [1, 0, 0])) {
        allGood = false
        lines.push(`Bun: ${shown} (warning: 1.0.0 or newer is recommended)`)
        hints.push('Update Bun: bun upgrade')
      } else lines.push(`Bun: ${shown} (ok)`)
    } catch (e) {
      allGood = false
      lines.push(`Bun: could not run ${bunPath}: ${(e as Error).message}`)
      hints.push('Install Bun: curl -fsSL https://bun.sh/install | bash')
    }
  }

  const liquid = liquidBinary()
  try {
    const out = execFileSync(liquid, ['--version'], {
      encoding: 'utf8',
      env: { ...process.env, LIQUID_NO_UPDATE_NOTIFIER: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
    const v = versionOf(out)
    const shown = v ? v.join('.') : out.split('\n')[0] || 'unknown'
    if (!v) {
      allGood = false
      lines.push(`Liquid: ${shown} (warning: could not read the version; codemode needs 0.4.0 or newer)`)
      hints.push('Update Liquid to 0.4.0 or newer: curl -fsSL https://github.com/orkestrate-dot-space/liquid/releases/latest/download/install.sh | sh')
    } else if (older(v, [0, 4, 0])) {
      allGood = false
      lines.push(`Liquid: ${shown} (warning: codemode needs Liquid 0.4.0 or newer)`)
      hints.push('Update Liquid to 0.4.0 or newer: curl -fsSL https://github.com/orkestrate-dot-space/liquid/releases/latest/download/install.sh | sh')
    } else lines.push(`Liquid: ${shown} (ok)`)
  } catch (e) {
    allGood = false
    lines.push(`Liquid: could not run ${liquid}: ${(e as Error).message}`)
    hints.push('Install Liquid: curl -fsSL https://github.com/orkestrate-dot-space/liquid/releases/latest/download/install.sh | sh')
  }

  type Offer = { name: string, tools: { as: string }[], resources?: unknown[], prompts?: unknown[], why?: string, authHint?: string }
  let names: string[] | undefined
  try { names = (await call('servers.offers', {}) as Offer[]).map((s) => s.name) } catch (e) {
    allGood = false
    lines.push(`Servers: could not check: ${(e as Error).message}`)
    hints.push('Could not load connected servers. Run codemode list to see the error.')
  }
  if (names && !names.length) {
    lines.push('Servers: none connected')
    hints.push('Connect a server: codemode connect NAME -- COMMAND, or import existing configs: codemode import')
  } else if (names) {
    lines.push(`Servers: ${names.length} connected`)
    // Each server is asked on its own, so that one that is down or slow cannot hide the others.
    const checked = await Promise.all(names.map(async (name) => {
      const started = Date.now()
      let s: Offer
      try { s = (await call('servers.offers', { now: true, server: name }) as Offer[])[0] ?? { name, tools: [], why: 'it is no longer connected' } } catch (e) { s = { name, tools: [], why: (e as Error).message } }
      return { s, ms: Date.now() - started }
    }))
    const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
    for (const { s, ms } of checked) {
      const counts = [plural(s.tools.length, 'tool'), ...(s.resources ? [plural(s.resources.length, 'resource')] : []), ...(s.prompts ? [plural(s.prompts.length, 'prompt')] : [])].join(', ')
      if (s.why) {
        allGood = false
        lines.push(`  ${s.name}: down (${ms} ms): ${s.why.replace(/[\r\n]+/g, ' ')}${s.tools.length ? ` [${counts} cached]` : ''}`)
        hints.push(s.authHint ? `Fix ${s.name}: ${s.authHint}` : `Fix ${s.name}: check its command or URL and keys in plugins/servers/.env, or remove it: codemode disconnect ${s.name}`)
      } else {
        lines.push(`  ${s.name}: ok (${ms} ms), ${counts}`)
      }
    }
  }

  lines.push('', 'Hints:')
  if (!hints.length) {
    hints.push(allGood ? 'Everything looks good. Run codemode list to see what is connected and codemode search to find tools.' : 'Review the warnings above.')
  }
  for (const hint of hints) lines.push(`  - ${hint}`)
  if (!allGood) throw new Error(`${lines.join('\n')}\n\nStatus: problems found`)
  return lines.join('\n')
}
