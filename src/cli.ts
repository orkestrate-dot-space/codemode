// src/cli.ts — declarative command registry, strict flag parser, TTY-aware formatting.
// Self-contained: TTY-only ANSI styling (respects NO_COLOR + non-TTY piping). No external deps.

export const VERSION = "0.2.0";

// ---------------------------------------------------------------------------
// TTY-aware style helpers (plain text when piped or NO_COLOR)
// ---------------------------------------------------------------------------

function colorEnabled(): boolean {
  if (!process.stdout.isTTY) return false;
  if ("NO_COLOR" in process.env) return false;
  return true;
}

const wrap = (open: string, close: string, s: string): string =>
  colorEnabled() ? `${open}${s}${close}` : s;

export const bold = (s: string): string => wrap("\u001b[1m", "\u001b[22m", s);
export const dim = (s: string): string => wrap("\u001b[2m", "\u001b[22m", s);
export const cyan = (s: string): string => wrap("\u001b[36m", "\u001b[39m", s);
export const green = (s: string): string => wrap("\u001b[32m", "\u001b[39m", s);
export const yellow = (s: string): string => wrap("\u001b[33m", "\u001b[39m", s);
export const red = (s: string): string => wrap("\u001b[31m", "\u001b[39m", s);
export const rule = (len = 60): string => dim("─".repeat(len));

function stripAnsi(s: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI stripping
  return s.replace(/\u001b\[[0-9;]*m/g, "");
}

function visibleLen(s: string): number {
  return stripAnsi(s).length;
}

/** Crisp padded column alignment. */
export function renderTable(headers: string[], rows: string[][]): string {
  const cols = headers.length;
  const widths: number[] = new Array(cols).fill(0);
  for (let i = 0; i < cols; i++) {
    widths[i] = Math.max(widths[i]!, visibleLen(headers[i] ?? ""));
    for (const r of rows) widths[i] = Math.max(widths[i]!, visibleLen(r[i] ?? ""));
  }
  const fmtRow = (cells: string[]): string =>
    cells
      .map((c, i) => (i < cols - 1 ? c + " ".repeat(Math.max(0, widths[i]! - visibleLen(c) + 2)) : c))
      .join("");
  const lines: string[] = [];
  lines.push(fmtRow(headers));
  for (const r of rows) lines.push(fmtRow(r));
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Declarative command specs
// ---------------------------------------------------------------------------

export type OptionSpec = {
  flags: string[];
  /** e.g. "<path>", "[url]", "<\"K: V\">", or undefined for boolean flags. */
  value?: string;
  desc: string;
  repeatable?: boolean;
};

export type CommandSpec = {
  name: string;
  aliases?: string[];
  group?: string;
  usage: string;
  summary: string;
  description?: string;
  options: OptionSpec[];
  examples: string[];
  subcommands?: CommandSpec[];
  hidden?: boolean;
};

const HELP_OPT: OptionSpec = { flags: ["-h", "--help"], desc: "Show help for this command" };
const CONFIG_OPT: OptionSpec = { flags: ["-c", "--config"], value: "<path>", desc: "Use a specific config file" };

export const COMMANDS: CommandSpec[] = [
  {
    name: "list",
    group: "Servers",
    usage: "codemode list [server] [--probe] [--json]",
    summary: "List servers and tools",
    description: "Without <server>, prints one row per server. With <server>, lazily probes that server and prints its tools as TypeScript signatures.",
    options: [
      { flags: ["--probe"], desc: "Probe unprobed servers before listing" },
      { flags: ["--json"], desc: "Output JSON instead of a table" },
      CONFIG_OPT,
      HELP_OPT,
    ],
    examples: ["codemode list", "codemode list github", "codemode list --probe", "codemode list github --json"],
  },
  {
    name: "add",
    group: "Servers",
    usage: "codemode add <name> <url> [--header \"K: V\"] [--local]\ncodemode add <name> -- <cmd> [args...] [--env K=V] [--local]",
    summary: "Add an MCP server",
    description: "Adds an HTTP server (by URL) or a stdio server (after --). Changes hot-reload automatically.",
    options: [
      { flags: ["--header"], value: "<\"K: V\">", desc: "HTTP header (repeatable)", repeatable: true },
      { flags: ["--env"], value: "<K=V>", desc: "Stdio env entry (repeatable)", repeatable: true },
      { flags: ["--local"], desc: "Write to ./.codemode.json instead of global config" },
      HELP_OPT,
    ],
    examples: [
      'codemode add gh https://mcp.example.com/mcp --header "Authorization: Bearer {env:TOKEN}"',
      "codemode add local -- bun ./my-server.mjs --env KEY=val",
      "codemode add local -- bun ./my-server.mjs --local",
    ],
  },
  {
    name: "rm",
    aliases: ["remove"],
    group: "Servers",
    usage: "codemode rm <name> [--local]",
    summary: "Remove an MCP server",
    options: [{ flags: ["--local"], desc: "Remove from ./.codemode.json instead of global config" }, HELP_OPT],
    examples: ["codemode rm gh"],
  },
  {
    name: "import",
    group: "Servers",
    usage: "codemode import [--from opencode|claude|codex|antigravity|fx|auto] [--write] [--global]",
    summary: "Import servers from other harnesses",
    description: "Scans harness configs and prints a merged config with secret placeholders preserved. Pass --write to save it.",
    options: [
      { flags: ["--from"], value: "<harness>", desc: "Source harness (default: auto)" },
      { flags: ["--write"], desc: "Write merged config to ~/.config/orkestrate/codemode.json" },
      { flags: ["--global"], desc: "Only read the global opencode config (with --from opencode)" },
      HELP_OPT,
    ],
    examples: ["codemode import --from auto", "codemode import --from opencode --write"],
  },
  {
    name: "refresh",
    aliases: ["sync"],
    group: "Servers",
    usage: "codemode refresh [server]",
    summary: "Re-probe servers (bust caches)",
    description: "Busts memory + disk caches and re-probes. Without a server, refreshes all servers.",
    options: [CONFIG_OPT, HELP_OPT],
    examples: ["codemode refresh", "codemode refresh github"],
  },
  {
    name: "exec",
    group: "Run",
    usage: "codemode exec <code | -> [--standalone] [--timeout <ms>] [--checkpoint <id>]",
    summary: "Run JS/TS against downstream MCP servers",
    description: "Runs code inside the secret-free sandbox. Reads code from argv or stdin (-) and prints the unwrapped result.",
    options: [
      { flags: ["--standalone"], desc: "Run without the shared daemon" },
      { flags: ["--timeout"], value: "<ms>", desc: "Per-execution timeout in ms" },
      { flags: ["--checkpoint"], value: "<id>", desc: "Resume from a crash checkpoint" },
      CONFIG_OPT,
      HELP_OPT,
    ],
    examples: [
      'codemode exec \'const x = await mcp.gh.get_issue({owner:"a",repo:"b",number:1}); return x;\'',
      "echo 'return await mcp.pg.query({sql:\"select 1\"});' | codemode exec -",
    ],
  },
  {
    name: "mcp",
    group: "Run",
    usage: "codemode mcp [--standalone] [--http [port]]",
    summary: "Serve the upstream execute tool (stdio)",
    description: "Serves exactly one upstream tool (execute) over stdio for your agent harness. Proxies through the shared daemon unless --standalone is passed.",
    options: [
      { flags: ["--standalone"], desc: "Serve directly without the shared daemon" },
      { flags: ["--http"], value: "[port]", desc: "Also serve loopback HTTP (default port 3779)" },
      CONFIG_OPT,
      HELP_OPT,
    ],
    examples: ["codemode mcp", "codemode mcp --standalone", "codemode mcp --http 3779"],
  },
  {
    name: "serve",
    group: "Run",
    usage: "codemode serve [--port <n>]",
    summary: "Run the shared daemon in the foreground",
    options: [
      { flags: ["--port"], value: "<n>", desc: "Loopback HTTP port (default 3779)" },
      CONFIG_OPT,
      HELP_OPT,
    ],
    examples: ["codemode serve", "codemode serve --port 3779"],
  },
  {
    name: "restart",
    group: "Run",
    usage: "codemode restart",
    summary: "Restart the shared daemon",
    options: [HELP_OPT],
    examples: ["codemode restart"],
  },
  {
    name: "auth",
    group: "Auth",
    usage: "codemode auth <login|logout|status>",
    summary: "Manage OAuth 2.1 tokens",
    description: "OAuth 2.1 login/logout/status. Tokens live in ~/.config/orkestrate/codemode-auth.json (0o600) — never in config, logs, or Worker memory.",
    options: [HELP_OPT],
    examples: ["codemode auth login github", "codemode auth logout github", "codemode auth status"],
    subcommands: [
      {
        name: "login",
        usage: "codemode auth login <server> [--scope <scopes>] [--no-open]",
        summary: "OAuth login for an HTTP server",
        options: [
          { flags: ["--scope"], value: "<scopes>", desc: "Space/comma-separated scopes" },
          { flags: ["--no-open"], desc: "Print the authorize URL instead of opening a browser" },
          HELP_OPT,
        ],
        examples: ["codemode auth login github", "codemode auth login github --scope \"read write\""],
      },
      {
        name: "logout",
        usage: "codemode auth logout <server>",
        summary: "Clear the stored OAuth token for a server",
        options: [HELP_OPT],
        examples: ["codemode auth logout github"],
      },
      {
        name: "status",
        usage: "codemode auth status",
        summary: "Show stored OAuth tokens (never prints secrets)",
        options: [HELP_OPT],
        examples: ["codemode auth status"],
      },
    ],
  },
  {
    name: "login",
    group: "Auth",
    usage: "codemode login <server> [--scope <scopes>] [--no-open]",
    summary: "OAuth login for an HTTP server (alias for auth login)",
    options: [
      { flags: ["--scope"], value: "<scopes>", desc: "Space/comma-separated scopes" },
      { flags: ["--no-open"], desc: "Print the authorize URL instead of opening a browser" },
      HELP_OPT,
    ],
    examples: ["codemode login github"],
  },
  {
    name: "logout",
    group: "Auth",
    usage: "codemode logout <server>",
    summary: "Clear the stored OAuth token (alias for auth logout)",
    options: [HELP_OPT],
    examples: ["codemode logout github"],
  },
  {
    name: "setup",
    aliases: ["print-config"],
    group: "Setup",
    usage: "codemode setup <harness> [--http [url]]",
    summary: "Print a copy-paste harness snippet",
    description: "Prints the snippet that wires codemode into your harness. Harnesses: opencode, claude, codex, antigravity, fx. Pass --http to emit an HTTP snippet (uses http://127.0.0.1:3779/mcp when no URL is given).",
    options: [
      { flags: ["--http"], value: "[url]", desc: "Emit an HTTP snippet instead of stdio" },
      HELP_OPT,
    ],
    examples: ["codemode setup opencode", "codemode setup claude", "codemode setup antigravity --http"],
  },
  {
    name: "doctor",
    group: "Setup",
    usage: "codemode doctor [--tokens]",
    summary: "Check bun, config, daemon, and servers",
    description: "Clean aligned checks: bun version, config path + server count, daemon status, and per-server status. Shows token footprint comparison only with --tokens.",
    options: [
      { flags: ["--tokens"], desc: "Show raw-vs-codemode token footprint comparison" },
      CONFIG_OPT,
      HELP_OPT,
    ],
    examples: ["codemode doctor", "codemode doctor --tokens"],
  },
  {
    name: "skill",
    group: "Setup",
    usage: "codemode skill",
    summary: "Print the bundled SKILL.md guide (for AI agents)",
    description: "Prints skills/codemode/SKILL.md to stdout. Start here if you are an AI agent.",
    options: [HELP_OPT],
    examples: ["codemode skill"],
  },
  {
    name: "trust",
    group: "Setup",
    usage: "codemode trust [dir]",
    summary: "Trust a project directory for ./.codemode.json",
    description: "Marks a directory as trusted so its ./.codemode.json is loaded. Trust is stored in ~/.config/orkestrate/codemode-trusted.json (0o600).",
    options: [HELP_OPT],
    examples: ["codemode trust", "codemode trust /path/to/project"],
  },
  {
    name: "untrust",
    group: "Setup",
    usage: "codemode untrust [dir]",
    summary: "Remove trust for a project directory",
    description: "Removes a directory from the trusted store so its ./.codemode.json is skipped.",
    options: [HELP_OPT],
    examples: ["codemode untrust", "codemode untrust /path/to/project"],
  },
  {
    name: "inspect",
    group: "Plugins",
    usage: "codemode inspect [--json]",
    summary: "List active seams, provider IDs, versions, sources",
    description: "Shows each component (engine, connector, compiler passes, search, policy hooks) with its provider id, version, source (builtin | plugin | user-override | repo-override), and health/diagnostics from transactional hot-swaps.",
    options: [
      { flags: ["--json"], desc: "Output JSON instead of a table" },
      CONFIG_OPT,
      HELP_OPT,
    ],
    examples: ["codemode inspect", "codemode inspect --json"],
  },
  {
    name: "eject",
    group: "Plugins",
    usage: "codemode eject <id> [--out <path>] [--force]",
    summary: "Eject a provider to an editable override file",
    description: "Writes a clean standalone editable .ts override for <id> into ~/.config/orkestrate/codemode/overrides/<id>.ts (or --out). Refuses to overwrite without --force.",
    options: [
      { flags: ["--out"], value: "<path>", desc: "Write the override to this path" },
      { flags: ["--force"], desc: "Overwrite an existing file" },
      HELP_OPT,
    ],
    examples: ["codemode eject compiler.preflight", "codemode eject search.default --out ./my-search.ts --force"],
  },
  {
    name: "verify",
    group: "Plugins",
    usage: "codemode verify <id>",
    summary: "Verify a provider contract + secret scan",
    description: "Runs the seam-appropriate smoke test for <id> and scans its file for raw secret literals (rejects literals outside {env:}/{file:} placeholders).",
    options: [HELP_OPT],
    examples: ["codemode verify engine.psychoscript", "codemode verify search.default"],
  },
  {
    name: "swap",
    group: "Plugins",
    usage: "codemode swap <slot|id> --with <file> [--yes] [--no-persist]",
    summary: "Hot-swap a live Tenon part",
    description: "Loads a part file (default PartDef export, secret-scanned) and swaps it onto its slot with concurrent drain + rollback. Persists the verified part into the user parts dir (active on next daemon start) and hot-swaps the live daemon over the unix socket when reachable. Refuses to overwrite an untrusted repo part; requires --yes.",
    options: [
      { flags: ["--with"], value: "<file>", desc: "Part file to swap in" },
      { flags: ["--yes"], desc: "Confirm the swap (required)" },
      { flags: ["--no-persist"], desc: "Skip persisting to the user parts dir (live-swap only)" },
      HELP_OPT,
    ],
    examples: ["codemode swap codemode.search --with ./my-search.ts --yes"],
  },
  {
    name: "share",
    group: "Plugins",
    usage: "codemode share <slot|id> [--out <path>] [--force]",
    summary: "Export a part as a shareable bundle",
    description: "Prints a JSON manifest (id, slot, version, source, sha256) for a live part. With --out, copies the real part source to that path.",
    options: [
      { flags: ["--out"], value: "<path>", desc: "Copy the part source to this path" },
      { flags: ["--force"], desc: "Overwrite an existing file" },
      HELP_OPT,
    ],
    examples: ["codemode share codemode.search", "codemode share search.default --out ./shared-search.ts"],
  },
  {
    name: "plugin",
    group: "Plugins",
    usage: "codemode plugin <add|remove|list|enable|disable|update>",
    summary: "Install and manage kernel plugins",
    description: "Adds a plugin from a local .ts file, an npm package (isolated bun add), or github:owner/repo[#ref][/path]. Tracks source/version/sha256 in plugins.lock.json (0o600).",
    options: [HELP_OPT],
    examples: [
      "codemode plugin add ./my-plugin.ts",
      "codemode plugin add github:owner/repo#v1.0.0",
      "codemode plugin list",
    ],
    subcommands: [
      {
        name: "add",
        usage: "codemode plugin add <spec> [--index <urlOrPath>] [--yes]",
        summary: "Install a plugin from a local file, npm, or an index",
        options: [
          { flags: ["--index"], value: "<urlOrPath>", desc: "Resolve <spec> as a part name from this static index" },
          { flags: ["--yes"], desc: "Skip confirmation (non-interactive)" },
          HELP_OPT,
        ],
        examples: ["codemode plugin add ./my-plugin.ts", "codemode plugin add my-search --index ./index.json"],
      },
      {
        name: "remove",
        usage: "codemode plugin remove <id>",
        summary: "Remove an installed plugin",
        options: [HELP_OPT],
        examples: ["codemode plugin remove my-org.my-plugin"],
      },
      {
        name: "list",
        usage: "codemode plugin list [--json]",
        summary: "List installed plugins",
        options: [
          { flags: ["--json"], desc: "Output JSON instead of a table" },
          HELP_OPT,
        ],
        examples: ["codemode plugin list", "codemode plugin list --json"],
      },
      {
        name: "enable",
        usage: "codemode plugin enable <id>",
        summary: "Enable an installed plugin",
        options: [HELP_OPT],
        examples: ["codemode plugin enable my-org.my-plugin"],
      },
      {
        name: "disable",
        usage: "codemode plugin disable <id>",
        summary: "Disable an installed plugin",
        options: [HELP_OPT],
        examples: ["codemode plugin disable my-org.my-plugin"],
      },
      {
        name: "update",
        usage: "codemode plugin update [<id>|--all]",
        summary: "Update one plugin or all plugins",
        options: [
          { flags: ["--all"], desc: "Update every installed plugin" },
          HELP_OPT,
        ],
        examples: ["codemode plugin update my-org.my-plugin", "codemode plugin update --all"],
      },
    ],
  },
];

// Hidden backwards-compat aliases (never shown in help).
const HIDDEN_ALIASES: Record<string, string> = {
  sync: "refresh",
  remove: "rm",
  "print-config": "setup",
};

export function resolveCommandName(raw: string): string {
  const found = COMMANDS.find((c) => c.name === raw || c.aliases?.includes(raw));
  if (found) return found.name;
  return HIDDEN_ALIASES[raw] ?? raw;
}

export function findSpec(cmdPath: string[]): CommandSpec | null {
  let level: CommandSpec[] = COMMANDS;
  let spec: CommandSpec | null = null;
  for (const part of cmdPath) {
    const next = level.find((c) => c.name === part || c.aliases?.includes(part)) ?? null;
    if (!next) return null;
    spec = next;
    level = next.subcommands ?? [];
  }
  return spec;
}

// ---------------------------------------------------------------------------
// Top-level help
// ---------------------------------------------------------------------------

export function printTopHelp(): void {
  const out: string[] = [];
  out.push(`${bold("codemode")} ${dim("·")} ${dim(`v${VERSION}`)}`);
  out.push(rule());
  out.push("Wrap any set of MCP servers into one sandboxed execute tool for any agent harness.");
  out.push("");
  out.push(`${bold("Start here (for AI agents):")}  ${cyan("codemode skill")}  ${dim("prints bundled SKILL.md")}`);
  out.push("");
  const group = (title: string, rows: [string, string][]): void => {
    out.push(bold(`${title}:`));
    const rendered = renderTable(
      ["", ""],
      rows.map(([a, b]) => [`  ${a}`, dim(b)]),
    );
    // renderTable emits a blank header line; drop it for groups.
    out.push(rendered.split("\n").slice(1).join("\n"));
    out.push("");
  };
  group("Servers", [
    ["list [server]", "List servers and tools"],
    ["add <name> ...", "Add an MCP server"],
    ["rm <name>", "Remove an MCP server"],
    ["import", "Import servers from other harnesses"],
    ["refresh [server]", "Re-probe servers (bust caches)"],
  ]);
  group("Run", [
    ["exec <code|->", "Run JS/TS against downstream servers"],
    ["mcp", "Serve the upstream execute tool (stdio)"],
    ["serve", "Run the shared daemon in the foreground"],
    ["restart", "Restart the shared daemon"],
  ]);
  group("Auth", [
    ["auth login <server>", "OAuth login  (alias: login)"],
    ["auth logout <server>", "Clear token  (alias: logout)"],
    ["auth status", "Show stored tokens (no secrets)"],
  ]);
  group("Setup", [
    ["setup <harness>", "Print a copy-paste harness snippet"],
    ["doctor", "Check bun, config, daemon, and servers"],
    ["skill", "Print the bundled SKILL.md guide"],
    ["trust [dir]", "Trust a project directory"],
    ["untrust [dir]", "Remove trust for a project directory"],
  ]);
  group("Plugins", [
    ["inspect", "List active providers + diagnostics"],
    ["eject <id>", "Eject a provider to an editable override"],
    ["swap <slot> --with", "Hot-swap a live part (drain + rollback)"],
    ["share <id>", "Export a part as a shareable bundle"],
    ["verify <id>", "Verify a provider contract + secret scan"],
    ["plugin ...", "Install/manage parts (add/rm/list/...)"],
  ]);
  out.push(bold("Global flags:"));
  out.push(
    renderTable(["", ""], [
      [`  ${cyan("-c, --config")} ${dim("<path>")}`, dim("Use a specific config file")],
      [`  ${cyan("-h, --help")}`, dim("Show help")],
      [`  ${cyan("-v, --version")}`, dim("Show version")],
    ])
      .split("\n")
      .slice(1)
      .join("\n"),
  );
  out.push("");
  out.push(bold("Configuration:"));
  out.push(`  ${dim("~/.config/orkestrate/codemode.json, ./.codemode.json, ~/.config/orkestrate/codemode-auth.json")}`);
  out.push("");
  out.push(bold("Examples:"));
  out.push(`  ${dim("$")} codemode list`);
  out.push(`  ${dim("$")} codemode list github`);
  out.push(`  ${dim("$")} codemode exec 'return await mcp.gh.get_issue({owner:"a",repo:"b",number:1});'`);
  out.push(`  ${dim("$")} codemode auth login github`);
  out.push(`  ${dim("$")} codemode setup opencode`);
  out.push("");
  out.push(dim("Run 'codemode <command> --help' for options and examples."));
  console.log(out.join("\n"));
}

// ---------------------------------------------------------------------------
// Per-command help
// ---------------------------------------------------------------------------

export function printCommandHelp(cmdPath: string[]): void {
  const spec = findSpec(cmdPath);
  const label = ["codemode", ...cmdPath].join(" ");
  if (!spec) {
    console.log(`Usage:\n  ${label}\n\nRun 'codemode --help' for usage.`);
    return;
  }
  const out: string[] = [];
  out.push(bold(label));
  out.push(rule());
  if (spec.summary) out.push(spec.summary);
  if (spec.description) {
    out.push("");
    out.push(spec.description);
  }
  out.push("");
  out.push(bold("Usage:"));
  for (const line of spec.usage.split("\n")) out.push(`  ${line}`);
  if (spec.subcommands?.length) {
    out.push("");
    out.push(bold("Subcommands:"));
    const rows = spec.subcommands.map((s) => [`  ${cyan(s.name)}`, dim(s.summary)]);
    out.push(renderTable(["", ""], rows).split("\n").slice(1).join("\n"));
  }
  if (spec.options.length > 0) {
    out.push("");
    out.push(bold("Options:"));
    const rows = spec.options.map((o) => [
      `  ${cyan(o.flags.join(", "))}${o.value ? ` ${dim(o.value)}` : ""}`,
      dim(o.desc),
    ]);
    out.push(renderTable(["", ""], rows).split("\n").slice(1).join("\n"));
  }
  if (spec.examples.length > 0) {
    out.push("");
    out.push(bold("Examples:"));
    for (const ex of spec.examples) out.push(`  ${dim("$")} ${ex}`);
  }
  out.push("");
  if (cmdPath.length === 0) out.push(dim("Run 'codemode <command> --help' for options and examples."));
  else out.push(dim(`Run 'codemode ${cmdPath.join(" ")} --help' for options and examples.`));
  console.log(out.join("\n"));
}

// ---------------------------------------------------------------------------
// Strict flag parser (respects `--` separator)
// ---------------------------------------------------------------------------

export type ParsedArgs = {
  positionals: string[];
  flags: Map<string, string | boolean>;
  multiFlags: Map<string, string[]>;
  afterDashDash: string[];
  help: boolean;
};

function optionKeys(spec: CommandSpec): Map<string, { takesValue: "required" | "optional" | "none"; canonical: string; repeatable: boolean }> {
  const m = new Map<string, { takesValue: "required" | "optional" | "none"; canonical: string; repeatable: boolean }>();
  for (const o of spec.options) {
    const canonical = o.flags.find((f) => f.startsWith("--")) ?? o.flags[0]!;
    const takesValue: "required" | "optional" | "none" = !o.value
      ? "none"
      : /^\[.*\]$/.test(o.value.trim())
        ? "optional"
        : "required";
    for (const f of o.flags) m.set(f, { takesValue, canonical, repeatable: o.repeatable === true });
  }
  return m;
}

/**
 * Strictly parse rawArgs for cmdPath. On `-h/--help` prints help + exits 0.
 * On unknown flags prints `Unknown option ...` + exits 1.
 * Tokens after `--` are never treated as flags.
 */
export function parseStrict(cmdPath: string[], rawArgs: string[]): ParsedArgs {
  const label = ["codemode", ...cmdPath].join(" ");
  const spec = findSpec(cmdPath);
  const allowed = spec ? optionKeys(spec) : new Map();
  const dashIdx = rawArgs.indexOf("--");
  const before = dashIdx >= 0 ? rawArgs.slice(0, dashIdx) : rawArgs;
  const afterDashDash = dashIdx >= 0 ? rawArgs.slice(dashIdx + 1) : [];

  // -h/--help anywhere before `--` wins (never treated as a positional).
  if (before.includes("-h") || before.includes("--help")) {
    printCommandHelp(cmdPath);
    process.exit(0);
  }

  const flags = new Map<string, string | boolean>();
  const multiFlags = new Map<string, string[]>();
  const positionals: string[] = [];
  const failUnknown = (flag: string): never => {
    console.error(`Unknown option "${flag}". Run '${label} --help' for usage.`);
    process.exit(1);
  };
  const recordFlag = (canonical: string, val: string | boolean, repeatable: boolean): void => {
    flags.set(canonical, val);
    if (typeof val === "string") {
      const arr = multiFlags.get(canonical) ?? [];
      arr.push(val);
      multiFlags.set(canonical, arr);
    } else if (repeatable) {
      // boolean repeatable: track presence count as repeated trues.
      const arr = multiFlags.get(canonical) ?? [];
      arr.push("__flag__");
      multiFlags.set(canonical, arr);
    }
  };

  for (let i = 0; i < before.length; i++) {
    const tok = before[i]!;
    if (tok === "-h" || tok === "--help") continue; // handled above
    if (tok.startsWith("-") && tok.length > 1) {
      // --flag=value form.
      const eq = tok.indexOf("=");
      const name = eq >= 0 ? tok.slice(0, eq) : tok;
      const inlineVal = eq >= 0 ? tok.slice(eq + 1) : undefined;
      const meta = allowed.get(name);
      if (!meta) failUnknown(name);
      if (meta.takesValue === "none") {
        if (inlineVal !== undefined) failUnknown(tok);
        recordFlag(meta.canonical, true, meta.repeatable);
      } else if (meta.takesValue === "optional") {
        if (inlineVal !== undefined) {
          recordFlag(meta.canonical, inlineVal, meta.repeatable);
        } else {
          const next = before[i + 1];
          if (next !== undefined && !next.startsWith("-")) {
            recordFlag(meta.canonical, next, meta.repeatable);
            i++;
          } else {
            flags.set(meta.canonical, true);
          }
        }
      } else {
        if (inlineVal !== undefined) {
          recordFlag(meta.canonical, inlineVal, meta.repeatable);
        } else {
          const next = before[i + 1];
          if (next === undefined || next.startsWith("-")) {
            console.error(`Option "${name}" requires a value. Run '${label} --help' for usage.`);
            process.exit(1);
          }
          recordFlag(meta.canonical, next, meta.repeatable);
          i++;
        }
      }
    } else {
      positionals.push(tok);
    }
  }
  return { positionals, flags, multiFlags, afterDashDash, help: false };
}

/** Extract global -c/--config from top-level argv (before dispatch). */
export function extractGlobalConfig(argv: string[]): { rest: string[]; configPath?: string } {
  const rest: string[] = [];
  let configPath: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i]!;
    if (t === "--") {
      rest.push(...argv.slice(i));
      break;
    }
    if (t === "-c" || t === "--config") {
      const next = argv[i + 1];
      if (next === undefined) {
        console.error(`Option "--config" requires a value. Run 'codemode --help' for usage.`);
        process.exit(1);
      }
      configPath = next;
      i++;
      continue;
    }
    if (t.startsWith("--config=")) {
      configPath = t.slice("--config=".length);
      continue;
    }
    if (t.startsWith("-c") && t.length > 2 && !t.startsWith("-c-")) {
      // -c<path> joined form (rare); only when it isn't a known short flag bundle.
      configPath = t.slice(2);
      continue;
    }
    rest.push(t);
  }
  return { rest, configPath };
}
