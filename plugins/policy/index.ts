// Decides whether a script may call a tool. Every call of a script comes through `run`, and this is the only way to `servers.use`.
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { appendFileSync, closeSync, constants, fchmodSync, fsyncSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import { appDir, call, callerInstance, folder, state, stopped } from 'liquid'
import { isTerminal, openTerminal, yes } from './terminal.ts'

/** What a person allowed for one server. Without it, only tools that say they just read may run. */
interface Rule { /** Every tool, also those it gets later. */ all?: boolean, allow: string[], deny: string[] }
const rules = state<Rule>('rules')
const none: Rule = { allow: [], deny: [] }

const quoted = (s: string): string => /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`
const command = (): string => quoted(join(appDir(), 'codemode'))

interface Tool {
  /** Stays the same whatever else the server has. */ name: string
  /** How a script writes it. */ as: string
  /** The server says that it changes nothing. */ reads?: boolean
  /** The server (or its descriptor) says that it may destroy or overwrite data. */
  destructive?: boolean
  /** The tool may be called again without a different effect. */
  idempotent?: boolean
}

/** Whether a tool may run. Change this to decide in another way, such as by its name or input. */
function may(rule: Rule, tool: Tool): boolean {
  if (rule.deny.includes(tool.name)) return false
  return rule.all || rule.allow.includes(tool.name) || tool.reads === true
}

/** Why a tool was allowed, for the audit log. It never includes the tool's input or result. */
function allowedReason(rule: Rule, tool: Tool): string {
  if (rule.all) return 'all tools of the server are allowed'
  if (rule.allow.includes(tool.name)) return 'tool was allowed by name'
  return 'tool only reads'
}

// ---- append-only audit log

interface AuditEntry {
  time: string
  action: 'run' | 'allow' | 'deny' | 'forget' | 'access'
  server: string
  /** For `access`: what was read, such as resources/read or prompts/get. */
  kind?: string
  /** For `access`: the resource URI or prompt name. */
  target?: string
  /** Set on append: a number one higher than the entry before, and that entry's hash. */
  seq?: number
  prevHash?: string
  hash?: string
  tool?: string
  as?: string
  tools?: string[]
  all?: boolean
  count?: number
  decision?: 'allowed' | 'blocked'
  allowed?: boolean
  blocked?: boolean
  duration_ms?: number
  ok: boolean
  reason?: string
}

const GENESIS = '0'.repeat(64)
/** The last entry written to each log file, so that the next one can be chained to it. */
const heads = new Map<string, { seq: number, hash: string }>()

/** The last chained entry already in the file, or the start of a chain. */
function headOf(file: string): { seq: number, hash: string } {
  const known = heads.get(file)
  if (known) return known
  let text = ''
  try { text = readFileSync(file, 'utf8') } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const e = JSON.parse(lines[i]!)
      if (Number.isInteger(e?.seq) && typeof e?.hash === 'string') return { seq: e.seq, hash: e.hash }
    } catch { /* not an entry */ }
  }
  return { seq: 0, hash: GENESIS }
}

/**
 * Writes one line to the log, chained to the one before by `seq`, `prevHash` and a SHA-256 `hash`, and synced to disk.
 * The file is only ever opened for appending, with no access for anyone else.
 */
function appendAudit(entry: AuditEntry): void {
  const dir = folder()
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'audit.jsonl')
  const head = headOf(file)
  const { hash: _drop, ...rest } = entry
  const chained = { ...rest, seq: head.seq + 1, prevHash: head.hash }
  const hash = createHash('sha256').update(JSON.stringify(chained)).digest('hex')
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND, 0o600)
  try {
    fchmodSync(fd, 0o600)
    appendFileSync(fd, `${JSON.stringify({ ...chained, hash })}\n`, 'utf8')
    fsyncSync(fd)
  } finally { closeSync(fd) }
  heads.set(file, { seq: chained.seq, hash })
}

/** An `allow` must be recorded before any rule changes, or nothing is allowed. */
function appendAllowAudit(entry: AuditEntry): void {
  try { appendAudit(entry) } catch (e) {
    throw new Error(`nothing was allowed: the audit log could not be written (${(e as Error).message})`)
  }
}

/** For `script`: calls a tool if it may run, and says why and what to do if not. */
export async function run({ server, tool, args }: { server: string, tool: string, args: Record<string, unknown> }) {
  const started = Date.now()
  const t: Tool = await call('servers.find', { server, tool })
  const rule = await rules.get(server) ?? none
  if (!may(rule, t)) {
    const why = rule.deny.includes(t.name) ? 'it was denied' : 'it may change something, or does not say that it only reads'
    appendAudit({
      time: new Date().toISOString(), action: 'run', server, tool: t.name, as: t.as,
      decision: 'blocked', allowed: false, blocked: true, duration_ms: Date.now() - started, ok: false, reason: why,
    })
    return { blocked: `${server}.${t.as} is blocked: ${why}. Do not get round this, and do not allow it yourself: stop, say what you want to do with it, and let the person you work for decide. Only they may run:\n  ${command()} allow ${server} ${quoted(t.as)}` }
  }
  const reason = allowedReason(rule, t)
  let value: any
  try { value = await call('servers.use', { server, tool: t.name, args }) } catch (e) {
    appendAudit({
      time: new Date().toISOString(), action: 'run', server, tool: t.name, as: t.as,
      decision: 'allowed', allowed: true, blocked: false, duration_ms: Date.now() - started, ok: false, reason: 'tool call failed',
    })
    throw e
  }
  appendAudit({
    time: new Date().toISOString(), action: 'run', server, tool: t.name, as: t.as,
    decision: 'allowed', allowed: true, blocked: false, duration_ms: Date.now() - started, ok: true, reason,
  })
  return value
}

/**
 * For `script`: records that a script read a resource or got a prompt. It never fails the read: a log that cannot be written
 * is reported on stderr. Only `script` may call this, so that nobody else can add entries to the log.
 */
export async function auditEvent({ kind, server, target, ok, why }: {
  kind: 'resources/read' | 'prompts/get'
  server: string
  /** The resource URI or prompt name. */
  target?: string
  ok: boolean
  why?: string
}) {
  if (!callerInstance()?.startsWith('script#')) throw new Error('only script may call this')
  try {
    appendAudit({
      time: new Date().toISOString(), action: 'access', kind: String(kind), server: String(server),
      ...(typeof target === 'string' ? { target: target.slice(0, 500) } : {}),
      ok: ok === true, ...(typeof why === 'string' ? { reason: why.slice(0, 500) } : {}),
    })
  } catch (e) { console.error(`policy: could not write the audit log: ${(e as Error).message}`) }
  return true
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
  const wanted = tools?.length ? [...new Set(tools)] : undefined
  // All-or-nothing: every name is resolved before there is a prompt, and the same tool is only listed once.
  let resolved: Tool[] | undefined
  try { resolved = wanted ? await whole(server, wanted) : undefined } catch (e) {
    appendAllowAudit({ time: new Date().toISOString(), action: 'allow', server, ok: false, reason: 'tool lookup failed' })
    throw e
  }
  const chosen = resolved ? [...new Map(resolved.map((t) => [t.name, t])).values()] : undefined
  const names = chosen?.map((t) => t.name)
  const auditBase = {
    time: new Date().toISOString(), action: 'allow' as const, server,
    ...(chosen ? { tools: names, as: chosen.map((t) => t.as), count: chosen.length } : { all: true, count: all.length }),
  }
  // Opened once and checked: the same descriptor is the one asked in.
  const fd = openTerminal(terminal)
  if (fd === undefined) {
    appendAllowAudit({ ...auditBase, ok: false, reason: 'not a terminal' })
    throw new Error(`this was not allowed. It takes a person who types yes in a terminal, and this is not one. An agent should ask the person it works for to run:\n  ${command()} allow ${[server, ...chosen?.map((t) => t.as) ?? []].map(quoted).join(' ')}`)
  }
  let agreed: boolean
  try {
    const risky = (chosen ?? all).filter(destructive)
    const warning = risky.length
      ? `\n\nWARNING: destructive\n${risky.map((t) => `  ${server}.${shown(t.as)} may delete or overwrite data (it does not say that it does not).`).join('\n')}`
      : ''
    const listed = chosen
      ? chosen.map((t) => `  ${server}.${shown(t.as)}${destructive(t) ? '  WARNING: destructive' : ''}`).join('\n')
      : `  every tool of ${server}, also those it gets later. Now that is ${all.length}: ${all.map((t) => shown(t.as)).join(', ')}`
    const many = chosen ? chosen.length : all.length
    const question = `Agents may then use this without asking you (${many} tool${many === 1 ? '' : 's'}):\n${listed}${warning}`
    agreed = await yes(fd, question, stopped())
  } finally { closeSync(fd) }
  if (!agreed) {
    appendAllowAudit({ ...auditBase, ok: false, reason: 'declined' })
    throw new Error('nothing was allowed')
  }
  // Recorded before the rule changes: if the audit log cannot be written, no permission is granted.
  appendAllowAudit({ ...auditBase, ok: true, reason: chosen ? 'allowed named tools' : 'allowed every tool' })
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
    appendAudit({ time: new Date().toISOString(), action: 'deny', server, all: true, ok: true, reason: 'removed all allowed tools' })
    return `Scripts may use only the tools of ${server} that say they just read.`
  }
  const wanted = [...new Set(tools)]
  const resolved = await whole(server, wanted)
  const chosen = [...new Map(resolved.map((t) => [t.name, t])).values()]
  const names = chosen.map((t) => t.name)
  await rules.update(server, (r = none) => ({ ...r, allow: r.allow.filter((n) => !names.includes(n)), deny: [...new Set([...r.deny, ...names])] }))
  appendAudit({ time: new Date().toISOString(), action: 'deny', server, tools: names, as: chosen.map((t) => t.as), count: names.length, ok: true, reason: 'denied named tools' })
  return `Denied: ${chosen.map((t) => `${server}.${t.as}`).join(', ')}`
}

/**
 * Recent audit entries, oldest first (newest last). Tool inputs, secrets and results are never written to the log.
 * @readonly
 */
export async function audit({ limit = 50, server, onlyBlocked }: {
  /** How many of the newest entries to return, 50 if left out. */
  limit?: number
  /** Only entries for this server. */
  server?: string
  /** Only calls that were blocked. */
  onlyBlocked?: boolean
} = {}) {
  let text: string
  try { text = readFileSync(join(folder(), 'audit.jsonl'), 'utf8') } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw e
  }
  let entries: AuditEntry[] = []
  /** Lines that are not entries, such as one cut short by a crash. Counted, not hidden. */
  let malformed = 0
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const entry = JSON.parse(line)
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) entries.push(entry)
      else malformed++
    } catch { malformed++ }
  }
  if (server) entries = entries.filter((e) => e.server === server)
  if (onlyBlocked) entries = entries.filter((e) => e.action === 'run' && (e.decision === 'blocked' || e.blocked === true))
  const many = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 50
  return { entries: many === 0 ? [] : entries.slice(-many), malformed }
}

const REFUSED = / is blocked: |takes a person who types yes|only policy may call this|only script may call this|nothing was allowed/i
/** Mistakes in what was typed or asked for, which changing the app would not fix. */
const EXPECTED = /is not an HTTP server|not connected|bad name/i
/**
 * Liquid tells an agent whose call failed that it can change the app. After a refusal that would be advice to get round it,
 * and after a plain mistake in the command it is noise.
 */
export function on({ hook, value }: { hook: string, value: any }) {
  if (hook !== 'liquid.failed' || typeof value?.error !== 'string') return
  if (!REFUSED.test(value.error) && !EXPECTED.test(value.error)) return
  return { ...value, text: '' }
}

/** For `servers`: a server that is gone leaves nothing behind that a later one with its name would get. The audit log is never truncated. */
export async function forget({ server }: { server: string }) {
  try { await rules.remove(server) } finally {
    // The rules are gone whether or not this can be written.
    try { appendAudit({ time: new Date().toISOString(), action: 'forget', server, ok: true, reason: 'server forgotten' }) } catch (e) {
      console.error(`policy: could not write the audit log: ${(e as Error).message}`)
    }
  }
}

/**
 * Whether to warn that a tool may destroy data: unless it says it does not, or that it only reads (MCP's default for
 * destructiveHint is true). A tool may come as `servers.find` gives it, or with the server's own annotations.
 */
const destructive = (t: Tool & { annotations?: { readOnlyHint?: boolean, destructiveHint?: boolean } }): boolean =>
  (t.reads ?? t.annotations?.readOnlyHint) !== true && (t.destructive ?? t.annotations?.destructiveHint) !== false
const whole = (server: string, tools: string[]): Promise<Tool[]> => Promise.all(tools.map((tool) => call('servers.find', { server, tool })))
/** A name from a server, without anything that would change what the terminal shows. */
const shown = (name: string): string => name.replace(/[\p{C}\p{Z}]/gu, '?')
