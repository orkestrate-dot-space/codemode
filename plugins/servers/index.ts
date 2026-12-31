// Which Liquid apps and MCP servers are connected, and how each is reached. A call to one of their tools comes from `policy`.
// Local servers are processes that `pipes` holds, so this plugin can change while they run.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { appDir, call, callerInstance, piece, state, stopped } from 'liquid'
import { Http } from './http.ts'
import { authorizeOAuth, deleteTokens, getValidToken, PROTOCOL_VERSION, refreshOAuthToken } from './oauth.ts'
import { valueOf } from './value.ts'

interface Server { command?: string[], cwd?: string, env?: Record<string, string>, url?: string, headers?: Record<string, string>, oauth?: boolean, /** The folder of a Liquid app. */ app?: string, startSeconds?: number }
interface Offered { name: string, description?: string, inputSchema?: any, outputSchema?: any, annotations?: { readOnlyHint?: boolean, destructiveHint?: boolean, idempotentHint?: boolean, openWorldHint?: boolean }, _meta?: Record<string, unknown> }
/** `id` is what is kept of a tool when a person allows it. `as` is how a script writes it: `add`, or `worktree.create` for a tool of the
 * plugin `worktree` of a Liquid app. */
interface Tool extends Offered { id: string, as: string }
interface Listed { tools: Tool[], at: number }
interface Breaker { failures: number, openUntil: number, lastError?: string, probing: boolean }

const START_SECONDS = 60      // the first start of a server with npx downloads it; `--start-seconds` says otherwise for one
const FRESH_MS = 30_000       // how long a list of tools is used without asking the server again

const servers = state<Server>('servers')
/** An HTTP session, and what the server said when it began, since a restored session is not greeted again. */
const httpSessions = state<{ session?: string, version?: string, instructions?: string, capabilities?: Record<string, unknown> }>('httpSessions')
const configs = state<string>('configHashes')
/** What each server offered when it was last asked, so that a script can start without waiting for all of them. */
const known = state<Tool[]>('known')
const lists = new Map<string, Listed>()
const asking = new Map<string, Promise<Tool[]>>()
const sites = new Map<string, { of: string, http: Http }>()
const configHashes = new Map<string, string>()
const breakers = new Map<string, Breaker>()
const sessionWrites = new Map<string, Promise<void>>()
/** What each server said in its answer to initialize: how to use it, and what it supports. Kept until it is hung up. */
const greetings = new Map<string, { instructions?: string, capabilities?: Record<string, unknown> }>()
/** The resources and prompts each server offered when last asked, alongside `lists`. */
const extras = new Map<string, { resources?: any[], prompts?: any[], at: number }>()
const EXTRAS_SECONDS = 5
let progressTokens = 0

/** A name as a script writes it: tools.my_server.list_issues for my-server and list-issues. */
const written = (name: string): string => name.replace(/[^A-Za-z0-9_$]/g, '_').replace(/^(?=\d)/, '_')
/** Liquid says which plugin a tool is from. The group is left out where it only repeats the name of the app: tools.notes.add. */
function named(server: string, s: Server, t: Offered): Tool {
  const whole = s.app ? t._meta?.['liquid/tool'] : undefined
  if (typeof whole !== 'string' || !whole.includes('.')) return { ...t, id: t.name, as: written(t.name) }
  const group = written(whole.slice(0, whole.indexOf('.')))
  const last = written(whole.slice(whole.indexOf('.') + 1))
  return { ...t, id: whole, as: group === server ? last : `${group}.${last}` }
}
const command = (): string => quoted(join(appDir(), 'codemode'))
const quoted = (s: string): string => /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`

/**
 * Connects a Liquid app, by its name or with --folder; an MCP server on this computer, with its command after --;
 * or one elsewhere, with --url. Its tools that only read can be used at once. The others are refused until you allow them:
 * all of them with --writes, or some later with `allow`. Write keys as '${NAME}' and put them in plugins/servers/.env.
 */
export async function connect({ name, folder: at, url, header, env, cwd, writes, terminal, startSeconds, oauth, command: words }: {
  /** What scripts call it: letters, digits and _. */
  name: string
  /** The folder of a Liquid app. */
  folder?: string
  /** The address of an MCP server that is reached over HTTP. */
  url?: string
  /** Sign in to an --url server through the browser with OAuth 2.1. Tokens are kept outside the server settings. */
  oauth?: boolean
  /** For --url, such as Authorization='Bearer ${LINEAR_TOKEN}'. */
  header?: Record<string, string>
  /** Environment variables for the command. */
  env?: Record<string, string>
  /** The folder in which the command runs. Your home folder if left out. */
  cwd?: string
  /** Also allow the tools that may change something, now and any it gets later. Asks you in the terminal. */
  writes?: boolean
  /** The terminal to ask in. The codemode command fills this in. */
  terminal?: string
  /** How long it may take to start, 60 if left out. 0 is as long as it takes. */
  startSeconds?: number
  /** The command of an MCP server, after --. */
  command?: string[]
}) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`"${name}" cannot be a name in a script. Use letters, digits and _, such as ${written(name || 'files')}`)
  const existing = await servers.get(name)
  if (existing?.url && oauth && !at && !words?.length && !writes) return signInInPlace(name, existing, url, header)
  if (existing) throw new Error(`there is a server ${name} already. To replace it, first: ${command()} disconnect ${name}${existing.url && !existing.oauth ? `. To sign it in through the browser and keep its allow rules: ${command()} connect ${name} --oauth --url ${existing.url}` : ''}`)
  if ([at, url, words?.length].filter(Boolean).length > 1) throw new Error('give one of --folder, --url and a command after --')
  if (oauth && !url) throw new Error('--oauth is only for an MCP server reached with --url')
  if (writes && !(terminal && await call('policy.askable', { terminal }))) throw new Error('--writes takes a person who types yes in a terminal, and this is not one, so nothing was connected. Without --writes the tools that only read can be used at once, and the person can allow others later')
  const s: Server = { ...(startSeconds !== undefined ? { startSeconds } : {}), ...(env ? { env } : {}) }
  if (url) {
    if (!/^https?:\/\//.test(url)) throw new Error('--url must begin with https:// or http://')
    Object.assign(s, { url, headers: header ?? {}, ...(oauth ? { oauth: true } : {}) })
  } else if (words?.length) {
    Object.assign(s, { command: words, cwd: resolve(homedir(), cwd ?? '.') })
  } else {
    const folder = at ? resolve(homedir(), at) : appNamed(name)
    const about = join(folder, 'liquid.json')
    if (!existsSync(about)) throw new Error(`${folder} is not a Liquid app: it has no liquid.json`)
    if (realpathSync(folder) === realpathSync(appDir())) throw new Error('that is this codemode itself')
    Object.assign(s, { app: folder, command: [liquid(), '--app', folder, 'mcp'], cwd: homedir() })
  }
  let tools: Tool[]
  try {
    if (s.url && s.oauth) await authorizeOAuth(name, expand(s.url), { headers: filled(s.headers ?? {}) })
    tools = await ask(name, s)
  } catch (e) {
    await hangUp(name)
    if (s.oauth) await deleteTokens(name).catch(() => {})
    throw new Error(`${name} was not connected: ${(e as Error).message}`)
  }
  await servers.set(name, s)
  await keep(name, tools)
  let refused = ''
  if (writes) await call('policy.allow', { server: name, terminal }, { signal: stopped() }).catch((e) => { refused = (e as Error).message })
  const blocked = (await call('policy.judge', { server: name, tools: brief(tools) })).filter((t: any) => t.blocked).map((t: any) => t.as)
  const plain = [...Object.entries(s.env ?? {}), ...Object.entries(s.headers ?? {})].filter(([, v]) => !v.includes('${')).map(([k]) => k)
  return [
    `Connected ${name}: ${tools.length} tool${tools.length === 1 ? '' : 's'}, ${tools.length - blocked.length} of them ready to use.`,
    ...(refused ? [`--writes had no effect: ${refused}.`] : []),
    ...(blocked.length ? [`${blocked.length} tool${blocked.length === 1 ? '' : 's'} not marked read-only and blocked until allowed:\n  ${blocked.join(', ')}\nTo allow some:  ${command()} allow ${name} ${quoted(blocked[0])}\nTo allow all:   ${command()} allow ${name}`] : []),
    ...(plain.length ? [`${plain.join(', ')}: saved as you typed it. To keep a key out of codemode's data, write '\${NAME}' instead and put NAME=... in ${join(appDir(), 'plugins/servers/.env')}`] : []),
  ].join('\n')
}

/** `connect NAME --oauth` for an HTTP server that is connected already: signs it in and keeps what was allowed for it. */
async function signInInPlace(name: string, old: Server, url?: string, header?: Record<string, string>): Promise<string> {
  const s: Server = { ...old, ...(url ? { url } : {}), ...(header ? { headers: header } : {}), oauth: true }
  if (!/^https?:\/\//.test(s.url!)) throw new Error('--url must begin with https:// or http://')
  let tools: Tool[]
  try {
    await hangUp(name)
    await httpSessions.remove(name)
    await authorizeOAuth(name, expand(s.url!), { headers: filled(s.headers ?? {}) })
    tools = await ask(name, s)
  } catch (e) {
    await hangUp(name).catch(() => {})
    if (!old.oauth) await deleteTokens(name).catch(() => {})
    throw new Error(`${name} was left as it was: ${(e as Error).message}`)
  }
  await servers.set(name, s)
  await keep(name, tools)
  const blocked = (await call('policy.judge', { server: name, tools: brief(tools) })).filter((t: any) => t.blocked).length
  return `Signed in to ${name} and kept its allow rules: ${tools.length} tool${tools.length === 1 ? '' : 's'}, ${tools.length - blocked} of them ready to use.`
}

/** Disconnects a server or app, and forgets what was allowed for it. */
export async function disconnect({ name }: { name: string }) {
  if (!await servers.get(name)) throw new Error(await noServer(name))
  await servers.remove(name)
  await known.remove(name)
  await httpSessions.remove(name)
  await configs.remove(name)
  configHashes.delete(name)
  breakers.delete(name)
  try { await call('policy.forget', { server: name }) } finally {
    try { await hangUp(name) } finally { await deleteTokens(name); await httpSessions.remove(name) }
  }
  return `Disconnected ${name}.`
}

/** Signs in through the browser to an HTTP server connected with --oauth, or signs in again after the old sign-in ended. */
export async function login({ name }: { name: string }) {
  const s = await servers.get(name)
  if (!s) throw new Error(await noServer(name))
  if (!s.url) throw new Error(`${name} is not an HTTP server`)
  if (!s.oauth) throw new Error(`${name} was not connected with --oauth. Disconnect it to clear its allow rules, then connect with --oauth: ${command()} disconnect ${name}, then ${command()} connect ${name} --url URL --oauth`)
  const old = sites.get(name)
  sites.delete(name)
  if (old) await old.http.close().catch(() => {})
  await sessionWrites.get(name)?.catch(() => {})
  await httpSessions.remove(name)
  await authorizeOAuth(name, expand(s.url), { headers: filled(s.headers ?? {}) })
  return `Signed in to ${name}.`
}

/** The connected servers and apps, and what scripts may use of them. */
export async function list() {
  const all = await servers.all()
  if (!all.length) return `Nothing is connected yet.\n  a Liquid app:   ${command()} connect NAME          (\`apps\` lists them)\n  an MCP server:  ${command()} connect NAME -- COMMAND...\n  over HTTP:      ${command()} connect NAME --url https://...`
  return (await Promise.all(all.map(async ({ key: name, value: s }) => {
    const what = s.url ?? (s.app ? `the Liquid app in ${s.app}` : s.command!.map(quoted).join(' '))
    try {
      const judged = await call('policy.judge', { server: name, tools: brief(await fresh(name, s, true)) })
      const blocked = judged.filter((t: any) => t.blocked).length
      return `${name}  ${judged.length - blocked} tools ready${blocked ? `, ${blocked} refused until allowed` : ''}\n    ${what}`
    } catch (e) { return `${name}  cannot be reached: ${(e as Error).message}\n    ${what}` }
  }))).join('\n')
}

/** The Liquid apps on this computer that are not connected. */
export async function apps() {
  const taken = new Set((await servers.all()).map((s) => s.value.app))
  const mine = realpathSync(appDir())
  const left = installed().filter((a) => !taken.has(a.folder) && existsSync(a.folder) && realpathSync(a.folder) !== mine)
  const shown = (a: { name: string }): string => written(a.name) === a.name ? a.name : `${a.name} (connect as ${written(a.name)})`
  return left.length ? `${left.map((a) => `${shown(a)}  ${a.folder}`).join('\n')}\n\nTo connect one: ${command()} connect NAME, or with a name of your choice: connect NAME --folder FOLDER` : 'There are no other Liquid apps.'
}

/** For the other plugins: what each server offered when it was last asked, or offers now when `now` is given. */
export async function offers({ now, server }: { now?: boolean, server?: string }) {
  const all = (await servers.all()).filter((s) => !server || s.key === server)
  if (server && !all.length) throw new Error(await noServer(server))
  const last = new Map((await known.all()).map((k) => [k.key, k.value]))
  return Promise.all(all.map(async ({ key: name, value: s }) => {
    const describe = () => {
      const instructions = greetings.get(name)?.instructions
      const x = extras.get(name)
      return {
        name, about: s.app ? purpose(s.app) : firstLine(instructions),
        ...(instructions ? { instructions } : {}),
        ...(x?.resources ? { resources: x.resources } : {}),
        ...(x?.prompts ? { prompts: x.prompts } : {}),
      }
    }
    const cached = () => lists.get(name)?.tools ?? last.get(name) ?? []
    if (!now) return { ...describe(), tools: cached() }
    try {
      const tools = await fresh(name, s, true)
      if (!s.app) await askExtras(name, s).catch(() => {})
      return { ...describe(), tools }
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e)
      const authHint = hintFor(name, s, why)
      return { ...describe(), tools: cached(), why, ...(authHint ? { authHint } : {}) }
    }
  }))
}

/** The URI templates of the resources an MCP server offers; none when it has no such list. */
export async function resourceTemplates({ server }: { server: string }) {
  const s = await connected(server)
  const all: any[] = []
  let cursor: string | undefined
  try {
    do {
      const r = await send(server, s, 'resources/templates/list', cursor ? { cursor } : {}, startTime(s), false)
      all.push(...(r?.resourceTemplates ?? []))
      cursor = r?.nextCursor
    } while (cursor)
  } catch (e) {
    if (unsupported(e)) return []
    throw e
  }
  return all
}

/** The first line of a text, cut at the end of a sentence or a word to fit in 160 characters, without a trailing colon. */
function firstLine(text?: string): string | undefined {
  const bare = (s: string): string => s.trim().replace(/[:\s]+$/, '')
  const line = bare(text?.trim().split('\n')[0] ?? '')
  if (line.length <= 160) return line || undefined
  const cut = line.slice(0, 160)
  const sentence = Math.max(...['. ', '! ', '? '].map((end) => cut.lastIndexOf(end)))
  if (sentence >= 40) return bare(cut.slice(0, sentence + 1))
  const word = cut.lastIndexOf(' ')
  return `${bare(word >= 40 ? cut.slice(0, word) : cut).replace(/[,;.]+$/, '')}…`
}
const unsupported = (e: unknown): boolean => /-32601|method not found|not (?:supported|implemented)|unsupported|unknown method/i.test(e instanceof Error ? e.message : String(e))
/** One line that says how to fix a server that cannot be reached because of its key or sign-in. */
function hintFor(name: string, s: Server, why: string): string | undefined {
  if (!/\b40[13]\b|unauthori[sz]ed|oauth|token|sign-in|expired|refuses the key/i.test(why)) return undefined
  if (s.oauth) return `${command()} login ${name}`
  if (s.url) return `set its key in ${join(appDir(), 'plugins/servers/.env')}, or reconnect with --oauth: ${command()} disconnect ${name}, then ${command()} connect ${name} --url ${s.url} --oauth`
  return `check the keys of ${name} in ${join(appDir(), 'plugins/servers/.env')}`
}
/** Asks a server for its resources and prompts, each within a few seconds; what it does not support or cannot answer is left out. */
async function askExtras(name: string, s: Server): Promise<void> {
  const had = extras.get(name)
  if (had && Date.now() - had.at < FRESH_MS) return
  const caps = greetings.get(name)?.capabilities
  const listed = async (method: string, key: string, capability: string): Promise<any[] | undefined> => {
    if (caps && !caps[capability]) return undefined
    try {
      const all: any[] = []
      let cursor: string | undefined
      do {
        const r = await send(name, s, method, cursor ? { cursor } : {}, EXTRAS_SECONDS, false)      // a slow list must not open the circuit
        all.push(...(r?.[key] ?? []))
        cursor = r?.nextCursor
      } while (cursor)
      return all
    } catch { return extras.get(name)?.[key as 'resources' | 'prompts'] }
  }
  const [resources, prompts] = await Promise.all([listed('resources/list', 'resources', 'resources'), listed('prompts/list', 'prompts', 'prompts')])
  if (await servers.get(name)) extras.set(name, { ...(resources ? { resources } : {}), ...(prompts ? { prompts } : {}), at: Date.now() })
}

/** For `policy`: the tool that a script or a person means. */
export async function find({ server, tool }: { server: string, tool: string }) {
  const s = await servers.get(server)
  if (!s) throw new Error(await noServer(server))
  const named = (all: Tool[]): Tool | undefined => all.find((t) => t.id === tool) ?? all.find((t) => t.as === tool)
  const t = named(await fresh(server, s)) ?? named(await fresh(server, s, true))
  if (t) return brief([t])[0]
  const all = lists.get(server)!.tools.map((t) => t.as)
  const near = all.filter((a) => a.endsWith(`.${tool}`))
  throw new Error(`${server} has no tool ${tool}.${near.length ? ` Did you mean ${near.join(' or ')}?` : ''} It has ${all.slice(0, 40).join(', ') || 'none'}${all.length > 40 ? ` and ${all.length - 40} more; search finds them` : ''}`)
}

/** For `policy`, which decides whether it may run: calls a tool by its id. */
export async function use({ server, tool, args }: { server: string, tool: string, args: Record<string, unknown> }) {
  if (!callerInstance()?.startsWith('policy#')) throw new Error(`only policy may call this. In a script it is tools.${server}.TOOL(input): ${command()} exec`)
  const s = await servers.get(server)
  if (!s) throw new Error(await noServer(server))
  const t = (await fresh(server, s)).find((t) => t.id === tool)
  if (!t) throw new Error(`${server} no longer has the tool ${tool}`)
  const progressToken = `codemode-${process.pid}-${++progressTokens}`
  return valueOf(await send(server, s, 'tools/call', { name: t.name, arguments: args, _meta: { progressToken } }), !!s.app)
}

// ---- lists of tools, resources and prompts

const brief = (tools: Tool[]) => tools.map((t) => ({
  name: t.id, as: t.as,
  reads: t.annotations?.readOnlyHint === true,
  destructive: t.annotations?.destructiveHint === true,
  idempotent: t.annotations?.idempotentHint === true,
}))

/** The resources an MCP server offers. */
export async function resources({ server }: { server: string }) {
  const s = await connected(server)
  const all: any[] = []
  let cursor: string | undefined
  do {
    const r = await send(server, s, 'resources/list', cursor ? { cursor } : {}, startTime(s), false)
    all.push(...(r?.resources ?? []))
    cursor = r?.nextCursor
  } while (cursor)
  return all
}

/** Reads one resource of an MCP server. */
export async function readResource({ server, uri }: { server: string, uri: string }) {
  const s = await connected(server)
  return send(server, s, 'resources/read', { uri }, startTime(s))
}

/** The prompts an MCP server offers. */
export async function prompts({ server }: { server: string }) {
  const s = await connected(server)
  const all: any[] = []
  let cursor: string | undefined
  do {
    const r = await send(server, s, 'prompts/list', cursor ? { cursor } : {}, startTime(s), false)
    all.push(...(r?.prompts ?? []))
    cursor = r?.nextCursor
  } while (cursor)
  return all
}

/** Gets one prompt of an MCP server, with its arguments. */
export async function getPrompt({ server, name, args }: { server: string, name: string, args?: Record<string, unknown> }) {
  const s = await connected(server)
  return send(server, s, 'prompts/get', { name, ...(args ? { arguments: args } : {}) }, startTime(s))
}

async function fresh(name: string, s: Server, now = false): Promise<Tool[]> {
  const have = lists.get(name)
  const changed = have ? await toolsChanged(name, s) : false
  if (changed) extras.delete(name)      // what changed may be its resources and prompts too
  if (!now && have && Date.now() - have.at < FRESH_MS && !changed) return have.tools
  const tools = await ask(name, s)
  if (await servers.get(name)) await keep(name, tools)      // it may have been disconnected meanwhile
  return tools
}
/** Whether the server has said notifications/tools/list_changed since this was last asked; asking clears it. Never throws. */
async function toolsChanged(name: string, s: Server): Promise<boolean> {
  try {
    if (s.url) {
      const http = sites.get(name)?.http as (Http & { takeToolsDirty?: () => boolean }) | undefined
      if (!http) return false
      if (typeof http.takeToolsDirty === 'function') return http.takeToolsDirty()
      if (!http.toolsDirty) return false
      http.toolsDirty = false
      return true
    }
    const e = await call('pipes.events', { name })
    return e?.toolsDirty === true
  } catch {
    return false      // perhaps for a moment only: it is asked again next time
  }
}
async function keep(name: string, tools: Tool[]): Promise<void> {
  lists.set(name, { tools, at: Date.now() })
  if (JSON.stringify(await known.get(name)) !== JSON.stringify(tools)) await known.set(name, tools)
}
/** Asks a server for its tools, once for everyone who wants to know at the same moment. */
function ask(name: string, s: Server): Promise<Tool[]> {
  const there = asking.get(name)
  if (there) return there
  const asked = (async () => {
    const tools: Tool[] = []
    let cursor: string | undefined
    do {
      const r = await send(name, s, 'tools/list', cursor ? { cursor } : {}, startTime(s))
      tools.push(...(r.tools ?? []).map((t: Offered) => named(name, s, t)))
      cursor = r.nextCursor
    } while (cursor)
    return tools
  })().finally(() => asking.delete(name))
  asking.set(name, asked)
  return asked
}

// ---- reaching a server

const startTime = (s: Server): number => s.startSeconds === 0 ? 1e9 : s.startSeconds ?? START_SECONDS
const HELLO = { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'codemode', version: '1' } }

/** Of the settings as they are used, after `${NAME}` is filled in, so that a changed key in .env starts the server again. */
function configHash(s: Server): string {
  const sorted = (record?: Record<string, string>): Record<string, string> | undefined => record
    ? Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]!]))
    : undefined
  const config = JSON.stringify([
    s.command?.map(expand) ?? null, s.cwd ?? null, sorted(s.env && filled(s.env)) ?? null,
    s.url ? expand(s.url) : null, sorted(s.headers && filled(s.headers)) ?? null,
  ])
  return createHash('sha256').update(config).digest('hex')
}
let envChecked = false
/** Once: plugins/servers/.env holds keys, so only its owner may read it. */
function checkEnvFile(): void {
  if (envChecked) return
  const file = join(appDir(), 'plugins/servers/.env')      // throws while appDir() is not known yet
  envChecked = true
  try {
    if (!existsSync(file) || (statSync(file).mode & 0o077) === 0) return
    chmodSync(file, 0o600)
    process.stderr.write(`servers: ${file} could be read by others; it is now readable only by you (0600)\n`)
  } catch (e) {
    process.stderr.write(`servers: could not check the permissions of plugins/servers/.env: ${(e as Error).message}\n`)
  }
}
try { checkEnvFile() } catch { /* appDir() is not known yet; send() checks */ }
async function checkConfig(name: string, s: Server): Promise<void> {
  checkEnvFile()
  const hash = configHash(s)
  let old = configHashes.get(name)
  if (old === undefined) {
    old = await configs.get(name)
    if (old !== undefined) configHashes.set(name, old)
  }
  if (old !== undefined && old !== hash) {
    await hangUp(name)
    await httpSessions.remove(name)
  }
  if (old !== hash) {
    configHashes.set(name, hash)
    await configs.set(name, hash)
  }
}

const OPEN_AFTER = 3
const MAX_COOLDOWN_MS = 30_000
const circuitCooldown = (failures: number): number => Math.min(MAX_COOLDOWN_MS, 2_000 * 2 ** Math.max(0, failures - OPEN_AFTER))
function enterCircuit(name: string): void {
  const breaker = breakers.get(name)
  if (!breaker) return
  const now = Date.now()
  if (breaker.openUntil > now) {
    const wait = Math.max(1, Math.ceil((breaker.openUntil - now) / 1000))
    throw new Error(`${name} is unavailable: the circuit is open after ${breaker.failures} failures (${breaker.lastError ?? 'no answer'}). Try again in ${wait} s`)
  }
  if (breaker.openUntil > 0) {
    if (breaker.probing) throw new Error(`${name} is unavailable: waiting for the circuit's retry after ${breaker.failures} failures (${breaker.lastError ?? 'no answer'})`)
    breaker.probing = true
  }
}
function passCircuit(name: string): void {
  breakers.delete(name)
}
function failCircuit(name: string, e: unknown): void {
  if (stopped().aborted) { const b = breakers.get(name); if (b) b.probing = false; return }      // the caller left; the server did not fail
  const now = Date.now()
  const message = e instanceof Error ? e.message : String(e)
  const breaker = breakers.get(name) ?? { failures: 0, openUntil: 0, probing: false }
  breaker.failures += 1
  breaker.lastError = message
  breaker.probing = false
  breaker.openUntil = breaker.failures >= OPEN_AFTER ? now + circuitCooldown(breaker.failures) : 0
  breakers.set(name, breaker)
}
function saveSession(name: string, session: { session?: string, version?: string }): void {
  const previous = sessionWrites.get(name) ?? Promise.resolve()
  const write = previous.catch(() => {}).then(async () => {
    if (session.session !== undefined || session.version !== undefined) await httpSessions.set(name, { ...session, ...greetings.get(name) })
    else await httpSessions.remove(name)
  }).catch(() => {})
  sessionWrites.set(name, write)
}

/** Sends a request and gives its result. Without `seconds` it waits as long as the caller does. */
async function send(name: string, s: Server, method: string, params: object, seconds?: number, circuit = true): Promise<any> {
  await checkConfig(name, s)
  let http: Http | undefined
  if (s.url) {
    const headers = filled(s.headers ?? {})
    const of = JSON.stringify([s.url, headers, !!s.oauth])
    const old = sites.get(name)
    if (old?.of !== of) {
      if (old) {      // its headers changed: end the old session before a new one begins
        sites.delete(name)
        await old.http.close().catch(() => {})
        await sessionWrites.get(name)?.catch(() => {})
      }
      let lastToken: string | undefined
      const auth = s.oauth ? {
        getToken: async () => (lastToken = await getValidToken(name).catch(() => undefined)),
        onUnauthorized: async () => {
          // Only the token the refused request carried is replaced; one that another request has refreshed meanwhile is kept.
          const token = await refreshOAuthToken(name, lastToken).catch(() => undefined)
          if (!token) throw new Error(`the sign-in for ${name} is missing or has expired. Sign in again: ${command()} login ${name}`)
        },
      } : undefined
      const kept = await httpSessions.get(name)
      if (kept?.instructions || kept?.capabilities) greeted(name, kept)
      const made: Http = new Http(expand(s.url), headers, HELLO, auth, {
        initial: kept && { ...(kept.session !== undefined ? { session: kept.session } : {}), ...(kept.version !== undefined ? { version: kept.version } : {}) },
        onSession: (session) => { greeted(name, made as unknown as { instructions?: unknown, capabilities?: unknown }); saveSession(name, session) },
        onProgress: (text) => { try { piece(text) } catch { /* nobody is listening */ } },
        onElicit: (params) => call('agents.elicit', { params }),
      })
      sites.set(name, { of, http: made })
    }
    http = sites.get(name)!.http
  }
  let raw: any
  enterCircuit(name)
  try {
    if (s.url) {
      raw = await http!.request(method, params, seconds, stopped())
      greeted(name, http as unknown as { instructions?: unknown, capabilities?: unknown })
    } else {
      for (const again of [true, false]) {
        const opened = await call('pipes.open', {
          name, command: s.command!.map(expand), cwd: s.cwd, env: filled(s.env ?? {}),
          first: [{ method: 'initialize', params: HELLO, seconds: startTime(s) }, { method: 'notifications/initialized' }],
        })
        greeted(name, opened?.first?.[0]?.result)
        const a = await call('pipes.ask', { name, method, params, ...(seconds !== undefined ? { seconds } : {}), cancel: 'notifications/cancelled' }, { signal: stopped() })
        if (a.late) throw new Error(a.late.why)
        if (!a.gone) { raw = a; break }
        if (a.gone.sent) throw new Error(`the server stopped before it answered (${a.gone.why}). What was asked may have been done. It is started again at the next call`)
        if (!again) throw new Error(`the server stops as soon as it is started: ${a.gone.why}`)
      }
    }
  } catch (e) {
    if (circuit) failCircuit(name, e)
    else { const b = breakers.get(name); if (b) b.probing = false }
    throw e
  }
  passCircuit(name)
  return answer(raw)
}
/** Keeps the instructions and capabilities of a server's answer to initialize. */
function greeted(name: string, result?: { instructions?: unknown, capabilities?: unknown }): void {
  if (!result) return
  const instructions = typeof result.instructions === 'string' && result.instructions.trim() ? result.instructions : undefined
  const capabilities = result.capabilities && typeof result.capabilities === 'object' ? result.capabilities as Record<string, unknown> : undefined
  if (instructions || capabilities) greetings.set(name, { ...(instructions ? { instructions } : {}), ...(capabilities ? { capabilities } : {}) })
}
function answer(a: any): any {
  if (a.error) throw new Error(a.error.message ?? JSON.stringify(a.error))
  return a.result ?? {}
}
async function hangUp(name: string): Promise<void> {
  lists.delete(name)
  extras.delete(name)
  greetings.delete(name)
  configHashes.delete(name)
  breakers.delete(name)
  await configs.remove(name).catch(() => {})
  const site = sites.get(name)
  sites.delete(name)
  if (site) await site.http.close().catch(() => {})
  await sessionWrites.get(name)?.catch(() => {})
  await call('pipes.close', { name })
}

const filled = (all: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(all).map(([k, v]) => [k, expand(v)]))
/** Puts the value of a setting where `${NAME}` stands. */
function expand(text: string): string {
  return text.replace(/\$\{(\w+)\}/g, (_, name: string) => {
    const v = process.env[name]
    if (v === undefined) throw new Error(`\${${name}} is not set. Put ${name}=... in ${join(appDir(), 'plugins/servers/.env')}, then: ${command()} load -m "a key"`)
    return v
  })
}

async function connected(name: string): Promise<Server> {
  const s = await servers.get(name)
  if (!s) throw new Error(await noServer(name))
  return s
}

async function noServer(name: string): Promise<string> {
  const all = (await servers.all()).map((s) => s.key)
  return `there is no server ${name}. ${all.length ? `Connected: ${all.join(', ')}` : `Nothing is connected yet; see ${command()} list`}`
}

// ---- Liquid apps

const liquid = (): string => process.env.LIQUID ?? Bun.which('liquid') ?? join(homedir(), '.local/bin/liquid')
/** What `liquid list` tells of: NAME VERSION STATUS FOLDER, where an app that never started is `my-app  -  new  /path`. */
function installed(): { name: string, folder: string }[] {
  const out = execFileSync(liquid(), ['list'], { encoding: 'utf8', cwd: homedir() })
  return out.split('\n').flatMap((l) => {
    const m = /^(\S.*?)\s+(\S+)\s+(\S+)\s+((?:\/|~\/|[A-Za-z]:[\\/]).*?)\s*$/.exec(l)
    return m && m[1] !== 'NAME' && !m[1]!.startsWith('(') ? [{ name: m[1]!, folder: m[4]!.replace(/^~(?=\/)/, homedir()) }] : []
  })
}
/** What an app says of itself, in one line. */
function purpose(folder: string): string | undefined {
  try {
    const { description } = JSON.parse(readFileSync(join(folder, 'liquid.json'), 'utf8'))
    return typeof description === 'string' ? description.split(/(?<=\.)\s|\n/)[0]!.slice(0, 160).replace(/\.$/, '') : undefined
  } catch { return undefined }
}
function appNamed(name: string): string {
  const all = installed().filter((a) => a.name === name || written(a.name) === name)
  if (all.length === 1) return all[0]!.folder
  if (all.length) throw new Error(`there are ${all.length} Liquid apps called ${name}. Say which with --folder:\n${all.map((a) => `  ${a.folder}`).join('\n')}`)
  throw new Error(`there is no Liquid app called ${name} (${command()} apps lists them). For an MCP server, give its command after --, or --url`)
}
