// src/oauth.ts — MCP OAuth 2.1 (2025-11-25 / 2026-07-28): RFC 9728 PRM,
// RFC 8414 AS discovery, RFC 7591 DCR, PKCE S256 + RFC 8707 resource,
// single-flight token refresh, 0o600 token store. No secrets in logs.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type OAuthStoredToken = {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  tokenType?: string;
  scope?: string;
  resource?: string;
  authorizationServer?: string;
  clientId?: string;
  clientSecret?: string;
  tokenEndpoint?: string;
  registrationMethod?: string;
  redirectUri?: string;
  tokenEndpointAuthMethod?: string;
};

type AuthFile = { version: 1; servers: Record<string, OAuthStoredToken> };

export function authFilePath(): string {
  const o = process.env["ORKESTRATE_CODEMODE_AUTH"];
  if (o) return o;
  return join(homedir(), ".config", "orkestrate", "codemode-auth.json");
}

function loadAuthFile(): AuthFile {
  const p = authFilePath();
  try {
    if (!existsSync(p)) return { version: 1, servers: {} };
    const raw = readFileSync(p, "utf8");
    const v = JSON.parse(raw) as AuthFile;
    if (v && v.version === 1 && v.servers) return v;
    return { version: 1, servers: {} };
  } catch {
    return { version: 1, servers: {} };
  }
}

function saveAuthFile(f: AuthFile): void {
  const p = authFilePath();
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
  const tmp = p + ".tmp";
  writeFileSync(tmp, JSON.stringify(f, null, 2), { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch { /* ignore */ }
  renameSync(tmp, p);
  try {
    chmodSync(p, 0o600);
  } catch { /* ignore */ }
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isLoopbackHostnameOAuth(h: string): boolean {
  const n = h.trim().toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  return n === "127.0.0.1" || n === "localhost" || n === "::1";
}

function isPrivateIpHostname(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  // IPv4 checks.
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    const parts = h.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) return false;
    const [a, b] = parts;
    if (a === 169 && b === 254) return true; // link-local
    if (a === 10) return true;
    if (a === 172 && b! >= 16 && b! <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 0 && b === 0 && parts[2] === 0 && parts[3] === 0) return true; // 0.0.0.0
    return false;
  }
  // IPv6 checks: fc00::/7 (fc00-fdff) and fe80::/10 (fe80-febf).
  if (h.includes(":")) {
    const norm = h.split("%")[0]!;
    const first = norm.split(":")[0]!;
    if (!first) {
      // :: or ::1 etc — check expanded prefix via full string.
      if (norm === "::" || norm === "::1") return false;
    }
    const low = norm.toLowerCase();
    if (low.startsWith("fc") || low.startsWith("fd")) {
      // fc00::/7: first 7 bits 1111110 — top byte fc-fd.
      const top = low.slice(0, 2);
      if (top === "fc" || top === "fd") return true;
    }
    // fe80::/10: first hextet fe80-febf.
    const firstGroup = low.split(":").find((g) => g.length > 0) ?? "";
    if (/^fe[89ab][0-9a-f]?$/.test(firstGroup) || (/^fe/.test(firstGroup) && firstGroup.length >= 4)) {
      try {
        const v = parseInt(firstGroup.padEnd(4, "0").slice(0, 4), 16);
        if (v >= 0xfe80 && v <= 0xfebf) return true;
      } catch { /* ignore */ }
    }
    if (low.startsWith("fe80:") || low.startsWith("fe90:") || low.startsWith("fea0:") || low.startsWith("feb")) return true;
    return false;
  }
  return false;
}

/** Validate an OAuth URL: https required (http only for loopback), no private/link-local SSRF. */
export function assertSafeOAuthUrl(urlStr: string, opts: { serverUrl?: string; kind?: string } = {}): void {
  let u: URL;
  try {
    u = new URL(urlStr);
  } catch {
    throw new Error(`Unsafe OAuth URL (${opts.kind ?? "url"}): unparseable ${urlStr.slice(0, 200)}`);
  }
  if (u.protocol === "https:") {
    // ok
  } else if (u.protocol === "http:") {
    if (!isLoopbackHostnameOAuth(u.hostname)) {
      throw new Error(`Unsafe OAuth URL (${opts.kind ?? "url"}): http only allowed for loopback, got ${urlStr.slice(0, 200)}`);
    }
  } else {
    throw new Error(`Unsafe OAuth URL (${opts.kind ?? "url"}): unsupported scheme ${u.protocol}`);
  }
  // SSRF: reject private/link-local unless same origin as serverUrl.
  if (opts.serverUrl) {
    try {
      const s = new URL(opts.serverUrl);
      if (s.origin === u.origin) return;
    } catch { /* fall through to SSRF check */ }
  }
  if (isPrivateIpHostname(u.hostname)) {
    throw new Error(`Unsafe OAuth URL (${opts.kind ?? "url"}): private/link-local target rejected ${u.hostname}`);
  }
}

function normalizeOriginPath(u: string): string {
  try {
    const uu = new URL(u);
    let p = uu.pathname || "/";
    if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
    return `${uu.origin}${p === "/" ? "" : p}`;
  } catch {
    return u;
  }
}

/** RFC 9728 s3.3: PRM resource must match canonical resource or be a prefix. */
export function assertResourceMatches(serverUrl: string, prmResource: string): void {
  const canon = canonicalResource(serverUrl);
  const prmNorm = normalizeOriginPath(prmResource);
  if (canon === prmNorm) return;
  if (canon.startsWith(prmNorm.endsWith("/") ? prmNorm : prmNorm + "/") || canon.startsWith(prmNorm)) return;
  throw new Error(`PRM resource mismatch (RFC 9728 s3.3): prm.resource ${prmNorm} does not match ${canon}`);
}

/** RFC 8414 s3.3: AS issuer must match the authorization server origin/path. */
export function assertIssuerMatches(authorizationServer: string, issuer: string): void {
  const a = normalizeOriginPath(authorizationServer);
  const b = normalizeOriginPath(issuer);
  if (a !== b) {
    throw new Error(`AS issuer mismatch (RFC 8414 s3.3): issuer ${b} does not match ${a}`);
  }
}

/** Canonical resource URL: origin + pathname, no query/fragment, no trailing slash (except root). */
export function canonicalResource(serverUrl: string): string {
  try {
    const u = new URL(serverUrl);
    let path = u.pathname || "/";
    if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
    return `${u.origin}${path === "/" ? "" : path}`;
  } catch {
    return serverUrl;
  }
}

export function getStoredToken(resource: string): OAuthStoredToken | null {
  const f = loadAuthFile();
  return f.servers[canonicalResource(resource)] ?? f.servers[resource] ?? null;
}

export function storeToken(resource: string, tok: OAuthStoredToken): void {
  const f = loadAuthFile();
  f.servers[canonicalResource(resource)] = tok;
  saveAuthFile(f);
}

export function clearToken(resource: string): boolean {
  const f = loadAuthFile();
  const k = canonicalResource(resource);
  const had = k in f.servers || resource in f.servers;
  delete f.servers[k];
  delete f.servers[resource];
  saveAuthFile(f);
  return had;
}

export function listStoredAuth(): Array<{
  resource: string;
  scopes?: string;
  expiresAt?: number;
  registrationMethod?: string;
  expired: boolean;
}> {
  const f = loadAuthFile();
  const now = Date.now();
  return Object.entries(f.servers).map(([resource, t]) => ({
    resource,
    scopes: t.scope,
    expiresAt: t.expiresAt,
    registrationMethod: t.registrationMethod,
    expired: t.expiresAt !== undefined && t.expiresAt <= now,
  }));
}

// ---------------------------------------------------------------------------
// WWW-Authenticate parsing
// ---------------------------------------------------------------------------

export type WwwAuthChallenge = {
  resourceMetadata?: string;
  scope?: string;
  error?: string;
  errorDescription?: string;
};

/** Parse Bearer WWW-Authenticate challenge (RFC 9728 resource_metadata, scope, error). */
export function parseWwwAuthenticate(header: string | null): WwwAuthChallenge | null {
  if (!header) return null;
  const m = header.match(/Bearer\s+(.*)/i);
  if (!m) return null;
  const params = m[1]!;
  const out: WwwAuthChallenge = {};
  const re = /([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*("([^"]*)"|([^\s,]+))/g;
  let g: RegExpExecArray | null;
  while ((g = re.exec(params)) !== null) {
    const k = g[1]!;
    const v = g[3] !== undefined ? g[3] : g[4]!;
    if (k === "resource_metadata") out.resourceMetadata = v;
    else if (k === "scope") out.scope = v;
    else if (k === "error") out.error = v;
    else if (k === "error_description") out.errorDescription = v;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Discovery: RFC 9728 PRM + RFC 8414 AS metadata
// ---------------------------------------------------------------------------

export type ProtectedResourceMetadata = {
  resource: string;
  authorizationServers?: string[];
  scopesSupported?: string[];
  resourceName?: string;
};

export type AuthorizationServerMetadata = {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  scopesSupported?: string[];
  clientIdMetadataDocumentSupported?: boolean;
  [k: string]: unknown;
};

async function fetchJson(url: string): Promise<{ status: number; json: unknown; headers: Headers } | null> {
  try {
    const res = await fetch(url, { headers: { accept: "application/json" } });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      return null;
    }
    return { status: res.status, json, headers: res.headers };
  } catch {
    return null;
  }
}

export async function fetchProtectedResourceMetadata(
  serverUrl: string,
  wwwResourceMetadata?: string,
): Promise<ProtectedResourceMetadata | null> {
  const urls: string[] = [];
  if (wwwResourceMetadata) urls.push(wwwResourceMetadata);
  try {
    const u = new URL(serverUrl);
    // Fallbacks: origin/.well-known/oauth-protected-resource<pathname>, then origin-level.
    urls.push(`${u.origin}/.well-known/oauth-protected-resource${u.pathname === "/" ? "" : u.pathname}`);
    urls.push(`${u.origin}/.well-known/oauth-protected-resource`);
  } catch { /* ignore */ }
  for (const url of urls) {
    const r = await fetchJson(url);
    if (r && r.status === 200 && r.json && typeof r.json === "object") {
      const j = r.json as Record<string, unknown>;
      const servers = Array.isArray(j["authorization_servers"])
        ? (j["authorization_servers"] as unknown[]).map(String)
        : Array.isArray(j["authorizationServers"])
          ? (j["authorizationServers"] as unknown[]).map(String)
          : undefined;
      const scopes = Array.isArray(j["scopes_supported"])
        ? (j["scopes_supported"] as unknown[]).map(String)
        : Array.isArray(j["scopesSupported"])
          ? (j["scopesSupported"] as unknown[]).map(String)
          : undefined;
      return {
        resource: String(j["resource"] ?? serverUrl),
        authorizationServers: servers,
        scopesSupported: scopes,
        resourceName: typeof j["resource_name"] === "string" ? String(j["resource_name"]) : undefined,
      };
    }
  }
  return null;
}

export async function fetchAuthorizationServerMetadata(
  authorizationServer: string,
): Promise<AuthorizationServerMetadata | null> {
  const urls: string[] = [];
  try {
    const u = new URL(authorizationServer);
    const base = `${u.origin}${u.pathname === "/" ? "" : u.pathname}`;
    urls.push(`${base}/.well-known/oauth-authorization-server`);
    urls.push(`${u.origin}/.well-known/oauth-authorization-server`);
    urls.push(`${base}/.well-known/openid-configuration`);
  } catch {
    urls.push(`${authorizationServer}/.well-known/oauth-authorization-server`);
  }
  for (const url of urls) {
    const r = await fetchJson(url);
    if (r && r.status === 200 && r.json && typeof r.json === "object") {
      const j = r.json as Record<string, unknown>;
      if (typeof j["authorization_endpoint"] === "string" && typeof j["token_endpoint"] === "string") {
        return {
          issuer: String(j["issuer"] ?? authorizationServer),
          authorizationEndpoint: String(j["authorization_endpoint"]),
          tokenEndpoint: String(j["token_endpoint"]),
          registrationEndpoint: typeof j["registration_endpoint"] === "string" ? String(j["registration_endpoint"]) : undefined,
          scopesSupported: Array.isArray(j["scopes_supported"]) ? (j["scopes_supported"] as unknown[]).map(String) : undefined,
          clientIdMetadataDocumentSupported: j["client_id_metadata_document_supported"] === true,
          ...j,
        };
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// PKCE helpers
// ---------------------------------------------------------------------------

export function base64url(buf: Uint8Array | Buffer): string {
  return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function newCodeVerifier(): string {
  return base64url(randomBytes(32));
}

export function codeChallengeS256(verifier: string): string {
  return base64url(createHash("sha256").update(verifier, "utf8").digest());
}

// ---------------------------------------------------------------------------
// Client registration: preconfigured -> cached -> DCR (RFC 7591)
// ---------------------------------------------------------------------------

export type RegistrationResult = {
  clientId: string;
  clientSecret?: string;
  method: string;
  redirectUri?: string;
  tokenEndpointAuthMethod?: string;
};

export async function resolveClientRegistration(opts: {
  resource: string;
  asMetadata: AuthorizationServerMetadata | null;
  preconfigured?: { clientId?: string; clientSecret?: string };
  scopes?: string[];
  redirectUri?: string;
}): Promise<RegistrationResult> {
  // 1) Pre-configured oauth.clientId.
  if (opts.preconfigured?.clientId) {
    return {
      clientId: opts.preconfigured.clientId,
      clientSecret: opts.preconfigured.clientSecret,
      method: "preconfigured",
      redirectUri: opts.redirectUri,
    };
  }
  // 2) Cached registration in codemode-auth.json (re-register on redirectUri/scope drift).
  const cached = getStoredToken(opts.resource);
  if (cached?.clientId) {
    const cachedScopes = (cached.scope ?? "").split(" ").filter(Boolean);
    const wantScopes = opts.scopes ?? [];
    const narrower = wantScopes.some((s) => !cachedScopes.includes(s));
    const uriDrift =
      !!opts.redirectUri && !!cached.redirectUri && opts.redirectUri !== cached.redirectUri;
    const isDcr = cached.registrationMethod === "dcr" || !!cached.clientSecret || !!cached.redirectUri;
    if (!narrower && !uriDrift) {
      return {
        clientId: cached.clientId,
        clientSecret: cached.clientSecret,
        method: "cached",
        redirectUri: cached.redirectUri ?? opts.redirectUri,
        tokenEndpointAuthMethod: cached.tokenEndpointAuthMethod,
      };
    }
    // Fall through to DCR re-registration.
  }
  // 3) DCR (RFC 7591).
  const regEndpoint = opts.asMetadata?.registrationEndpoint;
  if (!regEndpoint) throw new Error("No registration_endpoint advertised and no preconfigured oauth.clientId");
  const body: Record<string, unknown> = {
    redirect_uris: [opts.redirectUri ?? "http://127.0.0.1/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: (opts.scopes ?? []).join(" "),
  };
  const res = await fetch(regEndpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    // Retry with client_secret_basic fallback hint if server demands it.
    const text = await res.text().catch(() => "");
    throw new Error(`Dynamic client registration failed (${res.status}): ${text.slice(0, 300)}`);
  }
  const j = (await res.json()) as Record<string, unknown>;
  if (typeof j["client_id"] !== "string") throw new Error("DCR response missing client_id");
  const authMethod =
    typeof j["token_endpoint_auth_method"] === "string" ? String(j["token_endpoint_auth_method"]) : "none";
  return {
    clientId: String(j["client_id"]),
    clientSecret: typeof j["client_secret"] === "string" ? String(j["client_secret"]) : undefined,
    method: "dcr",
    redirectUri: opts.redirectUri ?? "http://127.0.0.1/callback",
    tokenEndpointAuthMethod: authMethod,
  };
}

// ---------------------------------------------------------------------------
// Single-flight token fetch / refresh
// ---------------------------------------------------------------------------

const inflightRefresh = new Map<string, Promise<OAuthStoredToken>>();

function tokenExpiresSoon(t: OAuthStoredToken | null, skewMs = 60_000): boolean {
  if (!t?.accessToken) return true;
  if (!t.expiresAt) return false;
  return t.expiresAt - Date.now() <= skewMs;
}

async function tokenRequest(
  tokenEndpoint: string,
  params: Record<string, string>,
  basic?: { id: string; secret: string },
  tokenEndpointAuthMethods?: string[] | unknown,
): Promise<OAuthStoredToken> {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  const methods = Array.isArray(tokenEndpointAuthMethods) ? (tokenEndpointAuthMethods as unknown[]).map(String) : [];
  const prefersPost =
    basic &&
    methods.includes("client_secret_post") &&
    !methods.includes("client_secret_basic");
  if (basic && !prefersPost) {
    headers["authorization"] = `Basic ${Buffer.from(`${basic.id}:${basic.secret}`).toString("base64")}`;
  }
  const bodyParams = { ...params };
  if (basic && prefersPost) {
    bodyParams["client_id"] = basic.id;
    bodyParams["client_secret"] = basic.secret;
  }
  const res = await fetch(tokenEndpoint, {
    method: "POST",
    headers,
    body: new URLSearchParams(bodyParams).toString(),
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`Token endpoint error (${res.status}): ${text.slice(0, 300)}`);
    (err as Record<string, unknown>)["status"] = res.status;
    (err as Record<string, unknown>)["body"] = text;
    throw err;
  }
  const j = JSON.parse(text) as Record<string, unknown>;
  const expiresIn = typeof j["expires_in"] === "number" ? (j["expires_in"] as number) : undefined;
  return {
    accessToken: String(j["access_token"] ?? ""),
    refreshToken: typeof j["refresh_token"] === "string" ? String(j["refresh_token"]) : undefined,
    expiresAt: expiresIn !== undefined ? Date.now() + expiresIn * 1000 : undefined,
    tokenType: typeof j["token_type"] === "string" ? String(j["token_type"]) : undefined,
    scope: typeof j["scope"] === "string" ? String(j["scope"]) : undefined,
  };
}

/** Refresh an access token (deduplicated per resource URL). */
export function refreshAccessToken(serverUrl: string): Promise<OAuthStoredToken> {
  const key = canonicalResource(serverUrl);
  const existing = inflightRefresh.get(key);
  if (existing) return existing;
  const p = (async (): Promise<OAuthStoredToken> => {
    const stored = getStoredToken(serverUrl);
    if (!stored?.refreshToken || !stored.tokenEndpoint) {
      throw new Error(`No refresh_token for ${key}. Run: codemode login ${key}`);
    }
    const params: Record<string, string> = {
      grant_type: "refresh_token",
      refresh_token: stored.refreshToken,
      client_id: stored.clientId ?? "",
    };
    if (stored.resource) params["resource"] = stored.resource;
    let tok: OAuthStoredToken;
    try {
      // Prefer stored auth method; fall back to fetching AS metadata is out of
      // scope for a hot refresh — stored method suffices for client_secret_post.
      const methods = stored.tokenEndpointAuthMethod ? [stored.tokenEndpointAuthMethod] : undefined;
      tok = await tokenRequest(stored.tokenEndpoint, params, stored.clientSecret ? { id: stored.clientId ?? "", secret: stored.clientSecret } : undefined, methods);
    } catch (e) {
      throw e;
    }
    const merged: OAuthStoredToken = {
      ...stored,
      accessToken: tok.accessToken,
      refreshToken: tok.refreshToken ?? stored.refreshToken,
      expiresAt: tok.expiresAt ?? stored.expiresAt,
      tokenType: tok.tokenType ?? stored.tokenType,
      scope: tok.scope ?? stored.scope,
    };
    storeToken(serverUrl, merged);
    return merged;
  })();
  inflightRefresh.set(key, p);
  p.finally(() => {
    if (inflightRefresh.get(key) === p) inflightRefresh.delete(key);
  });
  return p;
}

/** Get a valid access token, refreshing when within 60s of expiry (single-flight). */
export async function getAccessToken(serverUrl: string): Promise<string | null> {
  const stored = getStoredToken(serverUrl);
  if (!stored?.accessToken) return null;
  if (!tokenExpiresSoon(stored)) return stored.accessToken;
  if (!stored.refreshToken) return stored.accessToken; // no refresh possible; use as-is
  try {
    const refreshed = await refreshAccessToken(serverUrl);
    return refreshed.accessToken;
  } catch {
    return stored.accessToken;
  }
}

// ---------------------------------------------------------------------------
// Authorization Code + PKCE flow (interactive login)
// ---------------------------------------------------------------------------

export type LoginOptions = {
  scope?: string[];
  noOpen?: boolean;
  timeoutMs?: number;
  preconfigured?: { clientId?: string; clientSecret?: string };
};

function openBrowser(url: string): void {
  try {
    // Only open https or loopback http — never file:, javascript:, or other schemes.
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return;
    }
    if (u.protocol === "https:") {
      // ok
    } else if (u.protocol === "http:") {
      if (!isLoopbackHostnameOAuth(u.hostname)) return;
    } else {
      return;
    }
    const platform = process.platform;
    // Avoid Windows `cmd /c start` shell metacharacter injection: use rundll32.
    const cmd = platform === "darwin" ? "open" : platform === "win32" ? "rundll32" : "xdg-open";
    const args = platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
    Bun.spawn([cmd, ...args], { stdio: ["ignore", "ignore", "ignore"] });
  } catch { /* best-effort */ }
}

/** Interactive OAuth 2.1 login: discovery -> DCR -> PKCE authorize -> loopback callback -> token exchange. */
export async function loginServer(serverUrl: string, opts: LoginOptions = {}): Promise<OAuthStoredToken> {
  // Probe for challenge to learn resource_metadata / scope.
  let challenge: WwwAuthChallenge | null = null;
  try {
    const probe = await fetch(serverUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "oauth-probe", method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "codemode", version: "0.1.0" } } }),
    });
    if (probe.status === 401 || probe.status === 403) {
      challenge = parseWwwAuthenticate(probe.headers.get("www-authenticate"));
    }
    await probe.text().catch(() => "");
  } catch { /* offline in tests -> caller stubs */ }

  if (challenge?.resourceMetadata) {
    assertSafeOAuthUrl(challenge.resourceMetadata, { serverUrl, kind: "resource_metadata" });
  }
  const prm = await fetchProtectedResourceMetadata(serverUrl, challenge?.resourceMetadata).catch(() => null);
  if (prm?.resource) {
    assertResourceMatches(serverUrl, prm.resource);
    assertSafeOAuthUrl(prm.resource, { serverUrl, kind: "resource" });
  }
  if (prm?.authorizationServers) {
    for (const a of prm.authorizationServers) assertSafeOAuthUrl(a, { serverUrl, kind: "authorization_server" });
  }
  const asUrl = prm?.authorizationServers?.[0];
  if (!asUrl) throw new Error(`OAuth discovery failed for ${serverUrl}: no authorization server found`);
  const asMeta = await fetchAuthorizationServerMetadata(asUrl);
  if (!asMeta) throw new Error(`Authorization server metadata fetch failed for ${asUrl}`);
  // RFC 8414 s3.3 issuer check + endpoint safety.
  assertIssuerMatches(asUrl, asMeta.issuer);
  assertSafeOAuthUrl(asMeta.authorizationEndpoint, { serverUrl: asUrl, kind: "authorization_endpoint" });
  assertSafeOAuthUrl(asMeta.tokenEndpoint, { serverUrl: asUrl, kind: "token_endpoint" });
  if (asMeta.registrationEndpoint) {
    assertSafeOAuthUrl(asMeta.registrationEndpoint, { serverUrl: asUrl, kind: "registration_endpoint" });
  }

  // Scope: explicit --scope -> challenge scope -> PRM scopes_supported -> AS scopes_supported (+ offline_access).
  let scopes: string[] = [];
  if (opts.scope && opts.scope.length > 0) scopes = [...opts.scope];
  else if (challenge?.scope) scopes = challenge.scope.split(" ").filter(Boolean);
  else if (prm?.scopesSupported) scopes = [...prm.scopesSupported];
  else if (asMeta.scopesSupported) scopes = [...asMeta.scopesSupported];
  const supportedAll = [...(prm?.scopesSupported ?? []), ...(asMeta.scopesSupported ?? [])];
  if (supportedAll.includes("offline_access") && !scopes.includes("offline_access")) scopes.push("offline_access");

  const verifier = newCodeVerifier();
  const challengeS256 = codeChallengeS256(verifier);
  const state = base64url(randomBytes(16));
  const resource = prm?.resource ?? canonicalResource(serverUrl);

  // Ephemeral loopback callback server STARTED BEFORE DCR so the real port
  // flows into registration (RFC 7591 redirect_uris).
  const timeoutMs = opts.timeoutMs ?? 180_000;
  let cbServer: ReturnType<typeof Bun.serve> | null = null;
  let codeResolve: ((v: { code: string; state: string }) => void) | null = null;
  let codeReject: ((e: Error) => void) | null = null;
  let settled = false;
  const timerRef: { t?: ReturnType<typeof setTimeout> } = {};
  const codePromise = new Promise<{ code: string; state: string }>((resolveCb, rejectCb) => {
    codeResolve = resolveCb;
    codeReject = rejectCb;
    timerRef.t = setTimeout(() => {
      if (!settled) {
        settled = true;
        rejectCb(new Error(`OAuth login timed out after ${timeoutMs}ms`));
        try {
          cbServer?.stop();
        } catch { /* ignore */ }
      }
    }, timeoutMs);
  });
  cbServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      const url = new URL(req.url);
      if (url.pathname !== "/callback") return new Response("not found", { status: 404 });
      const code = url.searchParams.get("code") ?? "";
      const st = url.searchParams.get("state") ?? "";
      const err = url.searchParams.get("error");
      if (err) {
        const safeErr = escapeHtml(err);
        const safeDesc = escapeHtml(url.searchParams.get("error_description") ?? "");
        if (!settled) {
          settled = true;
          if (timerRef.t) clearTimeout(timerRef.t);
          codeReject?.(new Error(`OAuth error: ${err} ${url.searchParams.get("error_description") ?? ""}`.trim()));
          try {
            cbServer?.stop();
          } catch { /* ignore */ }
        }
        return new Response(`<html><body><h1>Login failed: ${safeErr} ${safeDesc}</h1></body></html>`.trim(), { headers: { "content-type": "text/html" } });
      }
      if (!settled) {
        settled = true;
        if (timerRef.t) clearTimeout(timerRef.t);
        codeResolve?.({ code, state: st });
        setTimeout(() => {
          try {
            cbServer?.stop();
          } catch { /* ignore */ }
        }, 100);
      }
      return new Response(`<html><body><h1>Login successful</h1><p>You can close this window.</p></body></html>`, { headers: { "content-type": "text/html" } });
    },
  });
  const port = (cbServer as unknown as { port: number }).port;
  const redirectUri = `http://127.0.0.1:${port}/callback`;

  let reg: RegistrationResult;
  try {
    reg = await resolveClientRegistration({ resource: canonicalResource(serverUrl), asMetadata: asMeta, preconfigured: opts.preconfigured, scopes, redirectUri });
  } catch (e) {
    try {
      cbServer.stop();
    } catch { /* ignore */ }
    if (timerRef.t) clearTimeout(timerRef.t);
    throw e;
  }

  const authUrl = new URL(asMeta.authorizationEndpoint);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", reg.clientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("code_challenge", challengeS256);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("resource", resource);
  if (scopes.length > 0) authUrl.searchParams.set("scope", scopes.join(" "));

  console.error(`\nAuthorize codemode for ${serverUrl}:\n${authUrl.toString()}\n`);
  if (!opts.noOpen) openBrowser(authUrl.toString());

  const { code, state: gotState } = await codePromise;
  if (gotState !== state) throw new Error("OAuth state mismatch (possible CSRF)");
  if (!code) throw new Error("OAuth callback missing code");

  const exchangeParams: Record<string, string> = {
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: reg.clientId,
    code_verifier: verifier,
    resource,
  };
  const asMethods = (asMeta as Record<string, unknown>)["token_endpoint_auth_methods_supported"];
  const tok = await tokenRequest(
    asMeta.tokenEndpoint,
    exchangeParams,
    reg.clientSecret ? { id: reg.clientId, secret: reg.clientSecret } : undefined,
    asMethods,
  );
  const stored: OAuthStoredToken = {
    ...tok,
    resource,
    authorizationServer: asUrl,
    clientId: reg.clientId,
    clientSecret: reg.clientSecret,
    tokenEndpoint: asMeta.tokenEndpoint,
    registrationMethod: reg.method,
    redirectUri,
    tokenEndpointAuthMethod: reg.tokenEndpointAuthMethod ?? (Array.isArray(asMethods) ? String((asMethods as unknown[])[0] ?? "none") : "none"),
  };
  storeToken(serverUrl, stored);
  return stored;
}

/** Surface a step-up hint for 403 insufficient_scope. */
export function stepUpMessage(serverUrl: string, scope?: string): string {
  const s = scope ? ` (scope: ${scope})` : "";
  return `Step-up auth required${s}. Run: codemode login ${serverUrl}${s ? ` --scope "${scope}"` : ""}`;
}
