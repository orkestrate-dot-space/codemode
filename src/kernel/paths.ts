// src/kernel/paths.ts — canonical <product>/ layout + non-destructive legacy fallbacks.
//
// Canonical:
//   ~/.config/orkestrate/codemode/{config.json, auth.json, trusted.json, http-token, overrides/, plugins/, plugins.lock.json}
//   ./.codemode/{config.json, overrides/}
//   ~/.cache/orkestrate/codemode/{schemas.json, daemon.sock}
// Legacy v0.1.0 reads (never written to, never migrated destructively):
//   ~/.config/orkestrate/{codemode.json, codemode-auth.json, codemode-trusted.json, codemode-http-token}
//   ./.codemode.json
//
// All $ORKESTRATE_CODEMODE_* env overrides keep working and take precedence.
import { chmodSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Home directory. Prefers the live $HOME (Node semantics; also honors
 * runtime overrides in tests) and falls back to os.homedir().
 */
export function homeDir(): string {
  const h = process.env.HOME;
  if (h && h.length > 0) return h;
  return homedir();
}

function homePath(...parts: string[]): string {
  return join(homeDir(), ...parts);
}

// ---------------------------------------------------------------------------
// Global (user-level) layout
// ---------------------------------------------------------------------------

/** Canonical global dir: ~/.config/orkestrate/codemode/ */
export function globalDir(): string {
  return homePath(".config", "orkestrate", "codemode");
}

/** Canonical global config (NEW). Reads fall back to legacyGlobalConfigPath(). */
export function globalConfigPath(): string {
  return join(globalDir(), "config.json");
}

/** Legacy v0.1.0 global config (read-only fallback). */
export function legacyGlobalConfigPath(): string {
  return homePath(".config", "orkestrate", "codemode.json");
}

/** Ordered global config candidates, low -> high precedence (later wins). */
export function globalConfigCandidates(): string[] {
  return [legacyGlobalConfigPath(), globalConfigPath()];
}

/** Stored OAuth tokens (NEW). Honors $ORKESTRATE_CODEMODE_AUTH. */
export function authPath(): string {
  const o = process.env["ORKESTRATE_CODEMODE_AUTH"];
  if (o) return o;
  return join(globalDir(), "auth.json");
}

/** Legacy v0.1.0 auth store (read-only fallback). */
export function legacyAuthPath(): string {
  return homePath(".config", "orkestrate", "codemode-auth.json");
}

/** Ordered auth candidates: explicit override wins, else [legacy, new]. */
export function authCandidates(): string[] {
  const o = process.env["ORKESTRATE_CODEMODE_AUTH"];
  if (o) return [o];
  return [legacyAuthPath(), authPath()];
}

/** Trusted-project store (NEW). Honors $ORKESTRATE_CODEMODE_TRUSTED. */
export function trustedPath(): string {
  const o = process.env["ORKESTRATE_CODEMODE_TRUSTED"];
  if (o) return o;
  return join(globalDir(), "trusted.json");
}

/** Legacy v0.1.0 trusted store (read-only fallback). */
export function legacyTrustedPath(): string {
  return homePath(".config", "orkestrate", "codemode-trusted.json");
}

/** Ordered trusted candidates: explicit override wins, else [legacy, new]. */
export function trustedCandidates(): string[] {
  const o = process.env["ORKESTRATE_CODEMODE_TRUSTED"];
  if (o) return [o];
  return [legacyTrustedPath(), trustedPath()];
}

/**
 * HTTP token path (NEW). Mirrors the legacy daemon semantics exactly:
 * when $ORKESTRATE_CODEMODE_HTTP_TOKEN contains no "/" it is the token
 * VALUE itself (backwards-compat), and callers should use the default path.
 */
export function httpTokenPath(): string {
  const o = process.env["ORKESTRATE_CODEMODE_HTTP_TOKEN"];
  if (o && o.includes("/")) return o;
  return join(globalDir(), "http-token");
}

/** Legacy v0.1.0 HTTP token path (read-only fallback). */
export function legacyHttpTokenPath(): string {
  return homePath(".config", "orkestrate", "codemode-http-token");
}

/** Ordered HTTP-token candidates for reads (new first, legacy fallback). */
export function httpTokenCandidates(): string[] {
  const o = process.env["ORKESTRATE_CODEMODE_HTTP_TOKEN"];
  if (o && o.includes("/")) return [o];
  return [httpTokenPath(), legacyHttpTokenPath()];
}

/** Global per-server override snippets dir: <globalDir>/overrides/ */
export function overridesDir(): string {
  return join(globalDir(), "overrides");
}

/** Plugin dir + lockfile (Phase 1: layout only, no loader yet). */
export function pluginsDir(): string {
  return join(globalDir(), "plugins");
}

export function pluginsLockPath(): string {
  return join(globalDir(), "plugins.lock.json");
}

// ---------------------------------------------------------------------------
// Local (project-level) layout
// ---------------------------------------------------------------------------

/** Canonical local dir: <cwd>/.codemode/ */
export function localDir(cwd = process.cwd()): string {
  return join(cwd, ".codemode");
}

/** Canonical local config (NEW): <cwd>/.codemode/config.json */
export function localConfigPath(cwd = process.cwd()): string {
  return join(localDir(cwd), "config.json");
}

/** Legacy v0.1.0 local config (read-only fallback): <cwd>/.codemode.json */
export function legacyLocalConfigPath(cwd = process.cwd()): string {
  return join(cwd, ".codemode.json");
}

/** True when either the new or the legacy local config exists. */
export function hasLocalConfig(cwd = process.cwd()): boolean {
  try {
    return existsSync(localConfigPath(cwd)) || existsSync(legacyLocalConfigPath(cwd));
  } catch {
    return false;
  }
}

/** Ordered local config candidates, low -> high precedence (later wins). */
export function localConfigCandidates(cwd = process.cwd()): string[] {
  return [legacyLocalConfigPath(cwd), localConfigPath(cwd)];
}

/** Local per-server override snippets dir: <cwd>/.codemode/overrides/ */
export function localOverridesDir(cwd = process.cwd()): string {
  return join(localDir(cwd), "overrides");
}

// ---------------------------------------------------------------------------
// Cache / socket layout (already canonical in v0.1.0)
// ---------------------------------------------------------------------------

/** Disk schema cache. Honors $ORKESTRATE_CODEMODE_CACHE. */
export function cacheFilePath(): string {
  const override = process.env["ORKESTRATE_CODEMODE_CACHE"];
  if (override) return override;
  return homePath(".cache", "orkestrate", "codemode", "schemas.json");
}

/** Daemon unix socket. Honors $ORKESTRATE_CODEMODE_SOCK. */
export function daemonSockPath(): string {
  return process.env["ORKESTRATE_CODEMODE_SOCK"] ?? homePath(".cache", "orkestrate", "codemode", "daemon.sock");
}

// ---------------------------------------------------------------------------
// Secure IO helpers (0o700 dirs, 0o600 files)
// ---------------------------------------------------------------------------

/** mkdir -p with 0o700 (also tightens an existing dir when possible). */
export function ensureDir700(dir: string): void {
  // Only tighten directories we create: never chmod pre-existing parents the
  // user selected (e.g. eject --out into a project dir), which would revoke
  // other users' access.
  let created = false;
  try {
    created = !existsSync(dir);
  } catch { /* ignore */ }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!created) return;
  try {
    chmodSync(dir, 0o700);
  } catch { /* ignore (e.g. pre-existing perms on some platforms) */ }
}

/** Atomic write (tmp + rename) with 0o600 file permissions. */
export function writeFile600(file: string, content: string): void {
  ensureDir700(dirname(file));
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch { /* ignore */ }
  renameSync(tmp, file);
  try {
    chmodSync(file, 0o600);
  } catch { /* ignore */ }
}

/** Explicit --config / $ORKESTRATE_CODEMODE_CONFIG override, if set. */
export function explicitConfigPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env["ORKESTRATE_CODEMODE_CONFIG"];
}
