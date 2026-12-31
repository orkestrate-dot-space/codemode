// OAuth 2.1 for MCP servers over HTTP: discovery, dynamic client registration, PKCE S256 and loopback redirects.
// Tokens live in a 0600 file under this plugin's data folder, never in servers state or .env.
import { createHash, randomBytes } from 'node:crypto'
import { Buffer } from 'node:buffer'
import {
  chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync,
  unlinkSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { folder } from 'liquid'

/** The MCP protocol version codemode asks for, here and in index.ts. */
export const PROTOCOL_VERSION = '2025-11-25'
const HELLO = { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'codemode', version: '1' } }

export interface OAuthChallenge {
  resourceMetadata?: string
  scope?: string
  error?: string
  errorDescription?: string
}

export interface OAuthDiscovery {
  resource: string
  resourceMetadataUrl?: string
  resourceMetadata: any
  issuer: string
  authorizationEndpoint: string
  tokenEndpoint: string
  registrationEndpoint?: string
  scope?: string
  scopesSupported: string[]
  authorizationServerMetadata: any
}

export interface StoredTokens {
  tokenEndpoint: string
  clientId: string
  clientSecret?: string
  accessToken: string
  refreshToken?: string
  tokenType?: string
  scope?: string
  expiresAt?: number
  resource?: string
  issuer?: string
  updatedAt: number
}

export interface TokenStatus {
  status: 'none' | 'valid' | 'expired'
  authenticated: boolean
  signedIn: boolean
  hasAccessToken: boolean
  hasRefreshToken: boolean
  expired: boolean
  expiresAt?: number
  scope?: string
  tokenType?: string
  resource?: string
  tokenEndpoint?: string
}

export interface AuthorizeOptions {
  url?: string
  headers?: Record<string, string>
  scope?: string
  resource?: string
  openBrowser?: boolean
  timeoutMs?: number
  discovery?: OAuthDiscovery
}

const b64url = (b: Buffer): string => b.toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')

/** Parses the parameters of a `WWW-Authenticate: Bearer ...` challenge. */
export function parseWWWAuthenticate(header: string): OAuthChallenge {
  const out: OAuthChallenge = {}
  const bearer = /\bBearer\b/i.exec(header)
  const rest = bearer ? header.slice(bearer.index + bearer[0].length) : header
  const re = /([!#$%&'*+\-.^_`|~0-9A-Za-z]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^,\s]+))/g
  for (let m = re.exec(rest); m; m = re.exec(rest)) {
    const key = m[1]!.toLowerCase()
    const value = m[2] !== undefined ? m[2].replace(/\\(.)/g, '$1') : m[3]!
    if (key === 'resource_metadata') out.resourceMetadata = value
    else if (key === 'scope') out.scope = value
    else if (key === 'error') out.error = value
    else if (key === 'error_description') out.errorDescription = value
  }
  return out
}

const canonical = (url: string): string => {
  const u = new URL(url)
  u.hash = ''
  return u.href
}

const isLoopback = (host: string): boolean => {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase()
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127(?:\.\d{1,3}){3}$/.test(h)
}
/** OAuth over plain HTTP only on this computer: anywhere else, a token or code would cross the network in the clear. */
function requireSecure(url: string, what: string): URL {
  const u = new URL(url)
  if (u.protocol === 'https:' || (u.protocol === 'http:' && isLoopback(u.hostname))) return u
  throw new Error(`the OAuth ${what} ${u.origin} must use https://`)
}
const sameOrigin = (a: string, b: string): boolean => {
  try { return new URL(a).origin === new URL(b).origin } catch { return false }
}
/** The registrable part of a host, roughly: example.com for auth.example.com, and example.co.uk for a.example.co.uk. */
function site(host: string): string {
  const h = host.toLowerCase()
  if (isLoopback(h) || /^[\d.]+$/.test(h) || h.includes(':')) return h
  const labels = h.split('.')
  const n = labels.length >= 3 && labels.at(-1)!.length === 2 && labels.at(-2)!.length <= 3 ? 3 : 2
  return labels.slice(-n).join('.')
}
const sameSite = (a: URL, b: URL): boolean => a.protocol === b.protocol && site(a.hostname) === site(b.hostname)
const trimSlash = (s: string): string => s.replace(/\/+$/, '')

/** Custom headers, which may hold a key, go only to the origin they were given for. */
const headersFor = (target: string, origin: string, headers: Record<string, string>): Record<string, string> =>
  sameOrigin(target, origin) ? headers : {}

/** GETs JSON, following up to three redirects by hand: each must be secure, and loses the custom headers once it leaves `origin`. */
async function fetchJson(url: string, headers: Record<string, string>, origin: string, seconds = 20): Promise<any | undefined> {
  try {
    let at = url
    for (let hops = 0; hops <= 3; hops++) {
      requireSecure(at, 'metadata address')
      const r = await fetch(at, {
        method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(seconds * 1000), timeout: false,
        headers: { ...headersFor(at, origin, headers), accept: 'application/json' },
      } as RequestInit)
      if (r.status >= 300 && r.status < 400) {
        await r.body?.cancel().catch(() => {})
        const location = r.headers.get('location')
        if (!location) return undefined
        at = new URL(location, at).href
        continue
      }
      if (!r.ok) { await r.body?.cancel().catch(() => {}); return undefined }
      const text = await r.text()
      try { return JSON.parse(text) } catch { return undefined }
    }
    return undefined
  } catch { return undefined }
}

async function probeChallenge(url: string, headers: Record<string, string>): Promise<OAuthChallenge> {
  try {
    const r = await fetch(url, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(15_000), timeout: false,
      headers: { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: HELLO }),
    } as RequestInit)
    const header = r.headers.get('www-authenticate')
    await r.body?.cancel().catch(() => {})
    return header ? parseWWWAuthenticate(header) : {}
  } catch { return {} }
}

function authorizationServerCandidates(issuer: string): string[] {
  const u = new URL(issuer)
  const path = u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '')
  const origin = u.origin
  const base = issuer.replace(/\/+$/, '')
  const out = path
    ? [
        `${origin}/.well-known/oauth-authorization-server${path}`,
        `${origin}/.well-known/openid-configuration${path}`,
        `${base}/.well-known/oauth-authorization-server`,
        `${base}/.well-known/openid-configuration`,
      ]
    : [
        `${origin}/.well-known/oauth-authorization-server`,
        `${origin}/.well-known/openid-configuration`,
      ]
  return [...new Set(out)]
}

/**
 * Finds the protected resource metadata (RFC 9728) and authorization server metadata (RFC 8414) for an MCP server.
 * Uses `WWW-Authenticate: Bearer` when the server gives it, and the well-known locations otherwise.
 */
export async function discoverOAuth(
  urlOrOptions: string | { url: string, headers?: Record<string, string> },
  headers: Record<string, string> = {},
): Promise<OAuthDiscovery> {
  const url = typeof urlOrOptions === 'string' ? urlOrOptions : urlOrOptions.url
  const custom = typeof urlOrOptions === 'string' ? headers : urlOrOptions.headers ?? {}
  if (!url) throw new Error('OAuth discovery needs the address of the MCP server')
  requireSecure(url, 'MCP server')
  const resource = canonical(url)
  const challenge = await probeChallenge(url, custom)

  const u = new URL(url)
  const path = u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '')
  const candidates: string[] = []
  if (challenge.resourceMetadata) {
    try { candidates.push(new URL(challenge.resourceMetadata, url).href) } catch { /* bad header URL */ }
  }
  if (path) candidates.push(`${u.origin}/.well-known/oauth-protected-resource${path}`)
  candidates.push(`${u.origin}/.well-known/oauth-protected-resource`)

  let prm: any
  let resourceMetadataUrl: string | undefined
  for (const candidate of [...new Set(candidates)]) {
    const got = await fetchJson(candidate, custom, url)
    if (got && typeof got === 'object') { prm = got; resourceMetadataUrl = candidate; break }
  }
  if (!prm) {
    throw new Error(`could not find OAuth protected resource metadata for ${url}. The server gave no resource_metadata in WWW-Authenticate, and its well-known locations did not answer`)
  }

  const servers: unknown = prm.authorization_servers
  const issuer = Array.isArray(servers) && typeof servers[0] === 'string' && servers[0]
    ? servers[0]
    : new URL(url).origin

  const issuerUrl = requireSecure(issuer, 'authorization server')
  let meta: any
  for (const candidate of authorizationServerCandidates(issuer)) {
    const got = await fetchJson(candidate, custom, url)
    if (got && typeof got === 'object') { meta = got; break }
  }
  if (!meta) throw new Error(`could not find OAuth authorization server metadata for ${issuer}`)
  if (typeof meta.authorization_endpoint !== 'string' || typeof meta.token_endpoint !== 'string') {
    throw new Error(`the OAuth authorization server metadata for ${issuer} has no authorization_endpoint or token_endpoint`)
  }
  // RFC 8414 section 3.3: the metadata must be of the issuer it was looked up for.
  if (typeof meta.issuer === 'string' && meta.issuer && trimSlash(meta.issuer) !== trimSlash(issuer)) {
    throw new Error(`the OAuth metadata found for ${issuer} says it is of ${meta.issuer}`)
  }
  // Its endpoints may be on another host of the issuer's site (auth.example.com, api.example.com), but not elsewhere.
  const endpoint = (value: string, what: string): string => {
    const u = requireSecure(new URL(value, issuer).href, what)
    if (!sameSite(u, issuerUrl)) throw new Error(`the OAuth ${what} ${u.origin} is not on the site of its issuer ${issuerUrl.origin}`)
    return u.href
  }
  const authorizationEndpoint = endpoint(meta.authorization_endpoint, 'authorization endpoint')
  const tokenEndpoint = endpoint(meta.token_endpoint, 'token endpoint')
  const registrationEndpoint = typeof meta.registration_endpoint === 'string'
    ? endpoint(meta.registration_endpoint, 'registration endpoint')
    : undefined
  const methods: unknown = meta.code_challenge_methods_supported
  if (Array.isArray(methods) && !methods.includes('S256')) {
    throw new Error(`the OAuth authorization server for ${issuer} does not support PKCE S256`)
  }
  const scopes: unknown = prm.scopes_supported
  const scopesSupported = Array.isArray(scopes) ? scopes.filter((s): s is string => typeof s === 'string') : []
  const fallbackScope = Array.isArray(meta.scopes_supported)
    ? meta.scopes_supported.filter((s: unknown): s is string => typeof s === 'string').join(' ')
    : ''
  const scope = challenge.scope || scopesSupported.join(' ') || fallbackScope || undefined
  const resolvedResource = typeof prm.resource === 'string' && prm.resource ? prm.resource : resource

  return {
    resource: resolvedResource,
    ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
    resourceMetadata: prm,
    issuer: typeof meta.issuer === 'string' && meta.issuer ? meta.issuer : issuer,
    authorizationEndpoint,
    tokenEndpoint,
    ...(registrationEndpoint ? { registrationEndpoint } : {}),
    ...(scope ? { scope } : {}),
    scopesSupported,
    authorizationServerMetadata: meta,
  }
}

/** A POST to an OAuth endpoint carries a code or a secret, so a redirect of it is not followed. */
async function refuseRedirect(r: Response, what: string): Promise<void> {
  if (r.status < 300 || r.status >= 400) return
  await r.body?.cancel().catch(() => {})
  throw new Error(`the OAuth ${what} answered ${r.status}, a redirect to ${r.headers.get('location') ?? 'nowhere'}, which is not followed`)
}

async function registerClient(discovery: OAuthDiscovery, redirectUri: string): Promise<{ clientId: string, clientSecret?: string }> {
  if (!discovery.registrationEndpoint) {
    throw new Error('the OAuth authorization server has no registration_endpoint for dynamic client registration')
  }
  const r = await fetch(discovery.registrationEndpoint, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(30_000), timeout: false,
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      client_name: 'codemode',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      ...(discovery.scope ? { scope: discovery.scope } : {}),
    }),
  } as RequestInit)
  await refuseRedirect(r, 'registration endpoint')
  if (!r.ok) {
    const said = await r.text().catch(() => '')
    throw new Error(`OAuth client registration failed (${r.status})${said ? `: ${said.slice(0, 300)}` : ''}`)
  }
  const got = await r.json() as any
  if (!got || typeof got.client_id !== 'string' || !got.client_id) {
    throw new Error('the OAuth client registration answer had no client_id')
  }
  return {
    clientId: got.client_id,
    ...(typeof got.client_secret === 'string' && got.client_secret ? { clientSecret: got.client_secret } : {}),
  }
}

const tokenDir = (): string => join(folder(), 'oauth')
const tokenFile = (name: string): string => join(tokenDir(), `${encodeURIComponent(name)}.json`)

function writeTokens(name: string, tokens: StoredTokens): void {
  const dir = tokenDir()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { chmodSync(dir, 0o700) } catch { /* best effort */ }
  const file = tokenFile(name)
  const temp = join(dir, `.${encodeURIComponent(name)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  const fd = openSync(temp, 'wx', 0o600)
  try {
    writeFileSync(fd, JSON.stringify(tokens, null, 2))
    try { fsyncSync(fd) } catch { /* not every filesystem */ }
  } finally {
    closeSync(fd)
  }
  try {
    chmodSync(temp, 0o600)
    renameSync(temp, file)
    try { chmodSync(file, 0o600) } catch { /* best effort */ }
  } catch (e) {
    try { unlinkSync(temp) } catch { /* nothing left to remove */ }
    throw e
  }
}

function readTokens(name: string): StoredTokens | undefined {
  try {
    const got = JSON.parse(readFileSync(tokenFile(name), 'utf8'))
    if (got && typeof got.accessToken === 'string' && got.accessToken) return got as StoredTokens
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') { /* corrupt or unreadable: treat as signed out */ }
  }
  return undefined
}

const expiresAtFrom = (expiresIn: unknown): number | undefined => {
  const n = typeof expiresIn === 'number' ? expiresIn : typeof expiresIn === 'string' && expiresIn.trim() ? Number(expiresIn) : NaN
  return Number.isFinite(n) && n >= 0 ? Date.now() + n * 1000 : undefined
}

const isExpired = (t: StoredTokens): boolean => typeof t.expiresAt === 'number' && t.expiresAt <= Date.now()

const refreshing = new Map<string, Promise<string | undefined>>()
/** Raised by deleteTokens, so that a refresh or sign-in that began before cannot write the deleted tokens back. */
const generations = new Map<string, number>()
const generation = (name: string): number => generations.get(name) ?? 0
function writeTokensIf(name: string, at: number, tokens: StoredTokens): boolean {
  if (generation(name) !== at) return false
  writeTokens(name, tokens)
  return true
}
function singleFlight(name: string, work: () => Promise<string | undefined>): Promise<string | undefined> {
  const running = refreshing.get(name)
  if (running) return running
  const p = work().finally(() => { if (refreshing.get(name) === p) refreshing.delete(name) })
  refreshing.set(name, p)
  return p
}

function tokenForm(t: StoredTokens, grant: string, extra: Record<string, string>): URLSearchParams {
  const form = new URLSearchParams({
    grant_type: grant,
    client_id: t.clientId,
    ...extra,
  })
  if (t.clientSecret) form.set('client_secret', t.clientSecret)
  if (t.resource) form.set('resource', t.resource)
  return form
}

async function doRefresh(name: string): Promise<string | undefined> {
  const at = generation(name)
  const t = readTokens(name)
  if (!t || !t.refreshToken || !t.tokenEndpoint || !t.clientId) return undefined
  requireSecure(t.tokenEndpoint, 'token endpoint')
  let r: Response
  try {
    r = await fetch(t.tokenEndpoint, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(30_000), timeout: false,
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: tokenForm(t, 'refresh_token', { refresh_token: t.refreshToken }).toString(),
    } as RequestInit)
  } catch (e) {
    throw new Error(`could not refresh the OAuth sign-in for ${name}: ${(e as Error).message}`)
  }
  await refuseRedirect(r, 'token endpoint')
  if (!r.ok) {
    const raw = await r.text().catch(() => '')
    let detail = raw.slice(0, 300)
    try {
      const j = JSON.parse(raw)
      detail = j?.error_description || j?.error || detail
    } catch { /* not JSON */ }
    throw new Error(`could not refresh the OAuth sign-in for ${name} (${r.status})${detail ? `: ${detail}` : ''}`)
  }
  const got = await r.json() as any
  if (!got || typeof got.access_token !== 'string' || !got.access_token) {
    throw new Error(`the OAuth token endpoint for ${name} returned no access_token`)
  }
  const expiresAt = expiresAtFrom(got.expires_in)
  const next: StoredTokens = {
    ...t,
    accessToken: got.access_token,
    refreshToken: typeof got.refresh_token === 'string' && got.refresh_token ? got.refresh_token : t.refreshToken,
    tokenType: typeof got.token_type === 'string' ? got.token_type : t.tokenType,
    scope: typeof got.scope === 'string' ? got.scope : t.scope,
    updatedAt: Date.now(),
    ...(expiresAt !== undefined ? { expiresAt } : { expiresAt: undefined }),
  }
  if (expiresAt === undefined) delete next.expiresAt
  if (!writeTokensIf(name, at, next)) return undefined      // disconnected meanwhile
  return next.accessToken
}

/** Returns a usable access token for `name`, refreshing it once if it has expired. */
export async function getValidToken(name: string): Promise<string | undefined> {
  const t = readTokens(name)
  if (!t) return undefined
  if (!isExpired(t)) return t.accessToken
  return singleFlight(name, async () => {
    const latest = readTokens(name)
    if (!latest) return undefined
    if (!isExpired(latest)) return latest.accessToken
    return doRefresh(name)
  })
}

/**
 * Forces a refresh of the access token for `name`. Concurrent callers share one refresh, so rotated refresh tokens are not reused.
 * With `stale`, the token a refused request carried, it refreshes only while that is still the stored token: when another
 * request has already replaced it, the new one is given instead.
 */
export async function refreshOAuthToken(name: string, stale?: string): Promise<string | undefined> {
  return singleFlight(name, async () => {
    const t = readTokens(name)
    if (stale !== undefined && t && t.accessToken !== stale && !isExpired(t)) return t.accessToken
    return doRefresh(name)
  })
}

/** Removes the stored tokens for a server. */
export async function deleteTokens(name: string): Promise<void> {
  generations.set(name, generation(name) + 1)
  const running = refreshing.get(name)
  if (running) await running.catch(() => {})
  try { unlinkSync(tokenFile(name)) } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  try { rmdirSync(tokenDir()) } catch { /* not empty, or already gone */ }
}

/** What is known about the stored sign-in for a server, without exposing the tokens themselves. */
export async function tokenStatus(name: string): Promise<TokenStatus> {
  const t = readTokens(name)
  if (!t) {
    return {
      status: 'none', authenticated: false, signedIn: false, hasAccessToken: false,
      hasRefreshToken: false, expired: false,
    }
  }
  const expired = isExpired(t)
  const authenticated = !expired || !!t.refreshToken
  return {
    status: expired ? 'expired' : 'valid',
    authenticated,
    signedIn: authenticated,
    hasAccessToken: true,
    hasRefreshToken: !!t.refreshToken,
    expired,
    ...(typeof t.expiresAt === 'number' ? { expiresAt: t.expiresAt } : {}),
    ...(t.scope ? { scope: t.scope } : {}),
    ...(t.tokenType ? { tokenType: t.tokenType } : {}),
    ...(t.resource ? { resource: t.resource } : {}),
    ...(t.tokenEndpoint ? { tokenEndpoint: t.tokenEndpoint } : {}),
  }
}

function openBrowser(url: string): void {
  try {
    if (!/^https?:$/.test(new URL(url).protocol)) return      // only a web address is handed to another program
    const chosen = process.env.BROWSER
    if (chosen) {
      const argv = existsSync(chosen) ? [chosen, url] : [...chosen.trim().split(/\s+/).filter(Boolean), url]
      if (argv.length > 1) Bun.spawn(argv, { stdio: ['ignore', 'ignore', 'ignore'], detached: true }).unref()
      return
    }
    if (process.platform === 'darwin') Bun.spawn(['open', url], { stdio: ['ignore', 'ignore', 'ignore'], detached: true }).unref()
    // Not `cmd /c start`: cmd would read & | ^ in the address as commands. rundll32 takes it as one argument, unparsed.
    else if (process.platform === 'win32') Bun.spawn(['rundll32', 'url.dll,FileProtocolHandler', url], { stdio: ['ignore', 'ignore', 'ignore'], detached: true }).unref()
    else Bun.spawn(['xdg-open', url], { stdio: ['ignore', 'ignore', 'ignore'], detached: true }).unref()
  } catch { /* the URL is printed, so a person can still open it */ }
}

const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
/** A page for the browser after the sign-in. `said` is escaped, so it may hold what the authorization server sent. */
function html(said: string, status = 200): Response {
  return new Response(`<!doctype html><meta charset="utf-8"><title>codemode</title><p>${escapeHtml(said)}</p>`, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'" },
  })
}

async function loopbackCallback(state: string, timeoutMs: number): Promise<{ port: number, code: Promise<string>, stop: () => void }> {
  let finish!: (r: { code?: string, error?: Error }) => void
  let settled = false
  const result = new Promise<{ code?: string, error?: Error }>((resolve) => { finish = resolve })
  const done = (r: { code?: string, error?: Error }): void => {
    if (settled) return
    settled = true
    finish(r)
  }
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const u = new URL(req.url)
      if (u.pathname !== '/callback') return new Response('not found', { status: 404 })
      const gotState = u.searchParams.get('state')
      if (!gotState || gotState !== state) return new Response('invalid state', { status: 400 })
      const error = u.searchParams.get('error')
      if (error) {
        const description = u.searchParams.get('error_description')
        done({ error: new Error(`the OAuth sign-in was refused: ${error}${description ? ` (${description})` : ''}`) })
        return html(`The sign-in was refused: ${error}${description ? ` (${description.slice(0, 300)})` : ''}. You can close this window.`)
      }
      const code = u.searchParams.get('code')
      if (!code) {
        done({ error: new Error('the OAuth callback had no code') })
        return new Response('missing code', { status: 400 })
      }
      done({ code })
      return html('Signed in. You can close this window.')
    },
  })
  const port = (server as any).port ?? (server as any).address?.port
  if (typeof port !== 'number') {
    try { server.stop(true) } catch { /* ignore */ }
    throw new Error('could not start the local OAuth callback server')
  }
  const timer = setTimeout(() => done({ error: new Error(`the OAuth sign-in timed out after ${Math.round(timeoutMs / 1000)} s`) }), timeoutMs)
  const code = result.then((r) => {
    clearTimeout(timer)
    if (r.error) throw r.error
    return r.code!
  })
  code.catch(() => { /* handled by whoever awaits it */ })
  const stop = (): void => {
    clearTimeout(timer)
    try { server.stop(true) } catch { /* ignore */ }
  }
  return { port, code, stop }
}

/**
 * Runs the browser sign-in for `name`: discovers the server's OAuth metadata, registers a loopback client,
 * opens the authorization page with PKCE S256 and stores the tokens it receives.
 */
export async function authorizeOAuth(
  nameOrOptions: string | ({ name: string } & AuthorizeOptions),
  urlOrOptions?: string | AuthorizeOptions,
  maybeOptions: AuthorizeOptions = {},
): Promise<StoredTokens> {
  let name: string
  let url: string
  let options: AuthorizeOptions
  if (typeof nameOrOptions === 'string') {
    name = nameOrOptions
    if (typeof urlOrOptions === 'string') { url = urlOrOptions; options = maybeOptions }
    else { options = urlOrOptions ?? {}; url = options.url ?? '' }
  } else {
    name = nameOrOptions.name
    url = nameOrOptions.url ?? ''
    options = { ...nameOrOptions, ...(typeof urlOrOptions === 'string' ? { url: urlOrOptions } : urlOrOptions ?? {}), ...maybeOptions }
    url = options.url ?? url
  }
  if (!name) throw new Error('OAuth sign-in needs the server name')
  if (!url) throw new Error('OAuth sign-in needs the address of the MCP server')
  const at = generation(name)
  const headers = options.headers ?? {}
  const discovery = options.discovery ?? await discoverOAuth(url, headers)
  requireSecure(discovery.authorizationEndpoint, 'authorization endpoint')
  requireSecure(discovery.tokenEndpoint, 'token endpoint')
  if (discovery.registrationEndpoint) requireSecure(discovery.registrationEndpoint, 'registration endpoint')
  const scope = options.scope ?? discovery.scope
  const resource = options.resource ?? discovery.resource
  const timeoutMs = options.timeoutMs ?? 300_000

  const state = b64url(randomBytes(32))
  const verifier = b64url(randomBytes(48))
  const challenge = b64url(createHash('sha256').update(verifier).digest())

  const callback = await loopbackCallback(state, timeoutMs)
  try {
    const redirectUri = `http://127.0.0.1:${callback.port}/callback`
    const client = await registerClient(discovery, redirectUri)
    const authUrl = new URL(discovery.authorizationEndpoint)
    authUrl.searchParams.set('response_type', 'code')
    authUrl.searchParams.set('client_id', client.clientId)
    authUrl.searchParams.set('redirect_uri', redirectUri)
    authUrl.searchParams.set('state', state)
    authUrl.searchParams.set('code_challenge', challenge)
    authUrl.searchParams.set('code_challenge_method', 'S256')
    if (scope) authUrl.searchParams.set('scope', scope)
    if (resource) authUrl.searchParams.set('resource', resource)

    process.stderr.write(`\nSign in to ${name}: open this URL in your browser:\n${authUrl.href}\n\n`)
    if (options.openBrowser !== false && process.env.CODEMODE_NO_BROWSER !== '1') openBrowser(authUrl.href)

    const code = await callback.code
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: client.clientId,
      code_verifier: verifier,
    })
    if (client.clientSecret) body.set('client_secret', client.clientSecret)
    if (resource) body.set('resource', resource)

    let r: Response
    try {
      r = await fetch(discovery.tokenEndpoint, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(30_000), timeout: false,
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: body.toString(),
      } as RequestInit)
    } catch (e) {
      throw new Error(`could not reach the OAuth token endpoint: ${(e as Error).message}`)
    }
    await refuseRedirect(r, 'token endpoint')
    if (!r.ok) {
      const raw = await r.text().catch(() => '')
      let detail = raw.slice(0, 300)
      try {
        const j = JSON.parse(raw)
        detail = j?.error_description || j?.error || detail
      } catch { /* not JSON */ }
      throw new Error(`the OAuth token exchange failed (${r.status})${detail ? `: ${detail}` : ''}`)
    }
    const got = await r.json() as any
    if (!got || typeof got.access_token !== 'string' || !got.access_token) {
      throw new Error('the OAuth token endpoint returned no access_token')
    }
    const expiresAt = expiresAtFrom(got.expires_in)
    const stored: StoredTokens = {
      tokenEndpoint: discovery.tokenEndpoint,
      clientId: client.clientId,
      ...(client.clientSecret ? { clientSecret: client.clientSecret } : {}),
      accessToken: got.access_token,
      ...(typeof got.refresh_token === 'string' && got.refresh_token ? { refreshToken: got.refresh_token } : {}),
      ...(typeof got.token_type === 'string' && got.token_type ? { tokenType: got.token_type } : {}),
      ...(typeof got.scope === 'string' && got.scope ? { scope: got.scope } : scope ? { scope } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(resource ? { resource } : {}),
      ...(discovery.issuer ? { issuer: discovery.issuer } : {}),
      updatedAt: Date.now(),
    }
    if (!writeTokensIf(name, at, stored)) throw new Error(`${name} was disconnected during the sign-in, so its tokens were not kept`)
    return stored
  } finally {
    callback.stop()
  }
}
