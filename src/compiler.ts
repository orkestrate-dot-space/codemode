// src/compiler.ts — AST pre-flight validation + safe read-only auto-parallelizer.
import * as acorn from "acorn";
import type { TenonRuntime } from "@orkestrate/tenon";
import type { ToolCatalogEntry } from "./catalog.ts";
import { suggestMatches, toolSignature } from "./catalog.ts";

export type CatalogMap = Record<string, { tools: Record<string, ToolCatalogEntry>; probed?: boolean }>;

/** The Tenon slot consulted for mounted compiler passes. */
const COMPILER_SLOT_ID = "codemode.compiler";
const DEFAULT_COMPILER_ID = "compiler.default";

/** Minimal CompilerPass provider shape (mounted at `compilerPass*` slots). */
export type CompilerPassProvider = {
  id?: string;
  compile?: (code: string, catalog: unknown) => { code: string; referencedServers: string[]; parallelizedCount: number };
  transform?: (code: string, catalog: unknown) => { code: string; referencedServers?: string[]; parallelizedCount?: number };
};

/** Collect mounted CompilerPass providers from the Tenon runtime (sorted by part id). */
export function collectCompilerPasses(runtime: TenonRuntime | null | undefined): CompilerPassProvider[] {
  if (!runtime) return [];
  const out: CompilerPassProvider[] = [];
  try {
    for (const e of runtime.parts.values()) {
      // The default compiler IS the builtin below: running it as a pass
      // would recurse, so skip it here.
      if (e.def.slot !== COMPILER_SLOT_ID || e.def.id === DEFAULT_COMPILER_ID) continue;
      const api = (e.next?.api ?? e.api) as CompilerPassProvider | null;
      if (!api || typeof api !== "object") continue;
      if (typeof api.compile !== "function" && typeof api.transform !== "function") continue;
      out.push(api);
    }
  } catch {
    return [];
  }
  return out;
}

/** Run mounted CompilerPass providers sequentially (best-effort, fail-open). */
export function runCompilerPasses(
  code: string,
  catalog: CatalogMap,
  runtime: TenonRuntime | null | undefined,
): { code: string; referencedServers: string[]; parallelizedCount: number } {
  let current = code;
  let servers: string[] = [];
  let count = 0;
  for (const pass of collectCompilerPasses(runtime)) {
    try {
      const fn = pass.compile ?? pass.transform;
      if (typeof fn !== "function") continue;
      const res = (fn as (c: string, cat: unknown) => { code: string; referencedServers?: string[]; parallelizedCount?: number })(current, catalog);
      if (res && typeof res.code === "string") current = res.code;
      if (Array.isArray(res?.referencedServers)) servers = res.referencedServers as string[];
      if (typeof res?.parallelizedCount === "number") count += res.parallelizedCount as number;
    } catch { /* a throwing pass must never break compilation */ }
  }
  return { code: current, referencedServers: servers, parallelizedCount: count };
}

export class PreflightError extends Error {
  suggestions: string[];
  signature?: string;
  override name = "PreflightError";
  constructor(message: string, suggestions: string[] = [], signature?: string) {
    super(message);
    this.suggestions = suggestions;
    this.signature = signature;
  }
}

export type McpCallSite = {
  server: string;
  tool: string;
  /** start/end offsets of the full `await mcp...(...)` or `mcp...(...)` expression */
  start: number;
  end: number;
  /** when the call appears as `const id = await mcp...(args)` declarator info */
  declId?: string;
  awaited: boolean;
  /** static literal object arg source (if first arg is ObjectExpression) */
  staticArg?: { keys: string[]; text: string; node: unknown };
  readOnly?: boolean;
};

export type CompileResult = {
  code: string;
  referencedServers: string[];
  parallelizedCount: number;
};

export function sanitizeAlias(name: string): string {
  return name.replace(/[^A-Za-z0-9_$]/g, "_");
}

export function aliasMapFor(servers: string[]): { toReal: Map<string, string>; toAlias: Map<string, string> } {
  const toReal = new Map<string, string>();
  const toAlias = new Map<string, string>();
  for (const s of servers) {
    const a = sanitizeAlias(s);
    toReal.set(a, s);
    if (!toReal.has(s)) toReal.set(s, s);
    toAlias.set(s, a);
  }
  return { toReal, toAlias };
}

const PARSE_OPTS = {
  ecmaVersion: "latest" as const,
  sourceType: "module" as const,
  allowAwaitOutsideFunction: true,
  allowReturnOutsideFunction: true,
};

function parseWithFallback(code: string): { ast: any; transformed: string; topLevel: boolean } {
  try {
    const ast = acorn.parse(code, PARSE_OPTS as any);
    return { ast, transformed: code, topLevel: true };
  } catch {
    // TS fallback: wrap in async fn, transpile, extract body.
    const transpiler = new Bun.Transpiler({ loader: "ts", target: "browser", deadCodeElimination: false });
    const wrapped = `async function __cm__() {\n${code}\n}`;
    const out: string = transpiler.transformSync(wrapped);
    // Extract body between outer { and last }.
    const first = out.indexOf("{");
    const last = out.lastIndexOf("}");
    const body = first >= 0 && last > first ? out.slice(first + 1, last) : out;
    const ast = acorn.parse(body, PARSE_OPTS as any);
    return { ast, transformed: body, topLevel: false };
  }
}

type WalkState = {
  calls: McpCallSite[];
  code: string;
};

function extractMcpCall(node: any, code: string): { server: string; tool: string } | null {
  // Matches mcp.<server>.<tool>(...) and mcp["server"]["tool"](...) chains.
  if (!node || node.type !== "CallExpression") return null;
  let callee = node.callee;
  const parts: string[] = [];
  while (callee && callee.type === "MemberExpression") {
    if (callee.computed) {
      const prop = callee.property;
      if (prop.type === "Literal" && typeof prop.value === "string") parts.unshift(prop.value);
      else return null;
    } else {
      if (callee.property.type !== "Identifier") return null;
      parts.unshift(callee.property.name);
    }
    callee = callee.object;
  }
  if (!callee || callee.type !== "Identifier" || callee.name !== "mcp") return null;
  // mcp.call(server, tool, args) / mcp.raw(...) are dynamic — skip static extraction
  // except mcp.list / mcp.schema / mcp.attach (no server).
  if (parts.length === 1 && ["list", "schema", "attach", "call", "raw"].includes(parts[0]!)) return null;
  if (parts.length < 2) return null;
  return { server: parts[0]!, tool: parts[1]! };
}

function walkNode(node: any, code: string, calls: McpCallSite[], parent?: any): void {
  if (!node || typeof node !== "object" || typeof node.type !== "string") return;
  if (node.type === "CallExpression") {
    const m = extractMcpCall(node, code);
    if (m) {
      const awaited = parent?.type === "AwaitExpression";
      // Find declarator: parent chain handled by caller for VariableDeclarator.
      calls.push({
        server: m.server,
        tool: m.tool,
        start: (awaited ? parent.start : node.start) as number,
        end: (awaited ? parent.end : node.end) as number,
        awaited,
        staticArg: staticArgOf(node, code),
      });
    }
  }
  for (const key of Object.keys(node)) {
    if (key === "parent") continue;
    const child = (node as any)[key];
    if (Array.isArray(child)) {
      for (const c of child) {
        if (c && typeof c === "object" && typeof c.type === "string") walkNode(c, code, calls, node);
      }
    } else if (child && typeof child === "object" && typeof child.type === "string") {
      walkNode(child, code, calls, node);
    }
  }
}

function staticArgOf(callNode: any, code: string): McpCallSite["staticArg"] {
  const arg = callNode.arguments?.[0];
  if (arg?.type === "ObjectExpression") {
    const keys: string[] = [];
    for (const prop of arg.properties) {
      if (prop.type === "Property" && !prop.computed) {
        if (prop.key.type === "Identifier") keys.push(prop.key.name);
        else if (prop.key.type === "Literal") keys.push(String(prop.key.value));
      }
    }
    return { keys, text: code.slice(arg.start, arg.end), node: arg };
  }
  return undefined;
}

function literalPropType(prop: any): string | null {
  const v = prop.value;
  if (!v) return null;
  if (v.type === "Literal") {
    if (v.value === null) return "null";
    return typeof v.value;
  }
  if (v.type === "ObjectExpression") return "object";
  if (v.type === "ArrayExpression") return "array";
  if (v.type === "TemplateLiteral" && v.expressions.length === 0) return "string";
  if (v.type === "UnaryExpression" && (v.operator === "-" || v.operator === "+") && v.argument.type === "Literal") {
    return typeof v.argument.value;
  }
  return null; // dynamic
}

function schemaTypeOf(node: unknown): string | null {
  const s = node as Record<string, unknown>;
  const t = s?.["type"];
  if (typeof t === "string") return t;
  if (Array.isArray(t)) return String(t[0]);
  return null;
}

export function compileScript(code: string, catalog: CatalogMap, runtime?: TenonRuntime | null): CompileResult {
  const { ast, transformed } = parseWithFallback(code);
  const servers = Object.keys(catalog);
  const { toReal } = aliasMapFor(servers);
  const rawCalls: McpCallSite[] = [];
  walkNode(ast, transformed, rawCalls);

  // Resolve sanitized aliases.
  const calls = rawCalls.map((c) => {
    const real = toReal.get(c.server) ?? c.server;
    return { ...c, server: real, alias: c.server };
  });

  const referencedServers = [...new Set(calls.map((c) => c.server))];

  // ---- Pre-flight validation (before running line 1) ----
  const serverNames = new Set(servers);
  for (const c of calls) {
    if (!serverNames.has(c.server)) {
      // Could be an alias that didn't resolve because server unknown.
      const suggestions = suggestMatches((c as any).alias ?? c.server, servers);
      throw new PreflightError(
        `Unknown MCP server "${(c as any).alias ?? c.server}"${suggestions.length ? ` (did you mean: ${suggestions.join(", ")})?` : ""}`,
        suggestions,
      );
    }
    const tools = catalog[c.server]!.tools;
    if (catalog[c.server]!.probed === false) continue; // unprobed: let call pass through; host lazily connects.
    if (!tools[c.tool]) {
      const suggestions = suggestMatches(c.tool, Object.keys(tools));
      const first = Object.values(tools)[0];
      throw new PreflightError(
        `Unknown tool "${c.tool}" on server "${c.server}"${suggestions.length ? ` (did you mean: ${suggestions.join(", ")})?` : ""}`,
        suggestions,
        first ? toolSignature(c.server, first) : undefined,
      );
    }
    // Static literal arg validation: required fields + primitive type mismatch.
    const entry = tools[c.tool]!;
    const schema = entry.inputSchema as Record<string, unknown> | undefined;
    if (c.staticArg && schema && typeof schema === "object" && schema["type"] === "object") {
      const required = new Set(Array.isArray(schema["required"]) ? (schema["required"] as string[]) : []);
      const props = ((schema["properties"] ?? {}) as Record<string, unknown>);
      for (const req of required) {
        if (!c.staticArg.keys.includes(req)) {
          throw new PreflightError(
            `Missing required field "${req}" for ${c.server}.${c.tool}(${c.staticArg.text || "{}"})`,
            [],
            toolSignature(c.server, entry),
          );
        }
      }
      const nodeProps: any[] = ((c.staticArg.node as any)?.properties ?? []).filter(
        (p: any) => p.type === "Property" && !p.computed,
      );
      for (const prop of nodeProps) {
        const key = prop.key.type === "Identifier" ? prop.key.name : String(prop.key.value);
        const propSchema = props[key];
        if (!propSchema) continue;
        const expected = schemaTypeOf(propSchema);
        const actual = literalPropType(prop);
        if (!expected || !actual || expected === actual) continue;
        if ((expected === "number" || expected === "integer") && actual === "number") continue;
        if (expected === "integer" && actual === "number") continue;
        throw new PreflightError(
          `Type mismatch for field "${key}" in ${c.server}.${c.tool}: expected ${expected}, got ${actual}`,
          [],
          toolSignature(c.server, entry),
        );
      }
    }
  }

  // ---- Conservative read-only auto-parallelizer ----
  rejectPrototypeMutation(ast);
  const rewritten = parallelizeReadOnly(transformed, ast, calls, catalog);
  let out: CompileResult = { code: rewritten.code, referencedServers, parallelizedCount: rewritten.count };
  // Mounted codemode.compiler providers run after builtins (best-effort).
  if (runtime) {
    const extra = runCompilerPasses(out.code, catalog, runtime);
    // Preserve builtin referencedServers when passes don't report their own.
    const servers = extra.referencedServers.length > 0 ? extra.referencedServers : out.referencedServers;
    out = { code: extra.code, referencedServers: servers, parallelizedCount: out.parallelizedCount + extra.parallelizedCount };
  }
  return out;
}

function isReadOnly(server: string, tool: string, catalog: CatalogMap): boolean {
  return catalog[server]?.tools[tool]?.readOnlyHint === true;
}

/** Fail fast on explicit prototype mutation (`o.__proto__ = …`,
 * `o["__proto__"] = …`, `Object.setPrototypeOf(…)`, `Object.prototype.x = …`). */
function rejectPrototypeMutation(ast: any): void {
  const visit = (node: any): void => {
    if (!node || typeof node !== "object") return;
    if (node.type === "AssignmentExpression") {
      const left = node.left;
      if (left?.type === "MemberExpression") {
        const prop = left.property;
        const propName = left.computed
          ? (prop.type === "Literal" ? String(prop.value) : null)
          : (prop.type === "Identifier" ? prop.name : null);
        if (propName === "__proto__") {
          throw new PreflightError("Prototype mutation (__proto__ assignment) is not allowed in the sandbox");
        }
        // `Object.prototype.<anything> = …`
        const obj = left.object;
        if (
          obj?.type === "MemberExpression" &&
          !obj.computed &&
          obj.property?.type === "Identifier" &&
          obj.property.name === "prototype" &&
          obj.object?.type === "Identifier" &&
          obj.object.name === "Object"
        ) {
          throw new PreflightError("Mutation of Object.prototype is not allowed in the sandbox");
        }
      }
    }
    if (
      node.type === "CallExpression" &&
      node.callee?.type === "MemberExpression" &&
      !node.callee.computed &&
      node.callee.property?.type === "Identifier" &&
      node.callee.property.name === "setPrototypeOf" &&
      node.callee.object?.type === "Identifier" &&
      node.callee.object.name === "Object"
    ) {
      throw new PreflightError("Object.setPrototypeOf is not allowed in the sandbox");
    }
    for (const key of Object.keys(node)) {
      if (key === "parent") continue;
      const child = (node as any)[key];
      if (Array.isArray(child)) {
        for (const c of child) if (c && typeof c === "object") visit(c);
      } else if (child && typeof child === "object") visit(child);
    }
  };
  visit(ast);
}

function parallelizeReadOnly(
  code: string,
  ast: any,
  calls: McpCallSite[],
  catalog: CatalogMap,
): { code: string; count: number } {
  // Find `const id = await mcp.s.t(args)` declarators via AST body walk.
  // Only parallelize runs of length >= 2 in the same body array where:
  // - every call readOnlyHint === true
  // - no data deps on earlier declarations in the batch (args source must not
  //   reference batch-declared ids)
  // - args contain no assignment/update expressions (side-effect free).
  const edits: { start: number; end: number; text: string }[] = [];
  let count = 0;

  const processBody = (body: any[]): void => {
    let i = 0;
    while (i < body.length) {
      // Collect a run.
      const run: { stmt: any; id: string; callNode: any; argsText: string }[] = [];
      let j = i;
      while (j < body.length) {
        const stmt = body[j];
        const info = declaratorCallInfo(stmt);
        if (!info) break;
        const { id, callNode } = info;
        const m = extractMcpCall(callNode, code);
        if (!m) break;
        const real = aliasMapFor(Object.keys(catalog)).toReal.get(m.server) ?? m.server;
        if (!isReadOnly(real, m.tool, catalog)) break;
        const argsText = code.slice(callNode.arguments?.[0]?.start ?? callNode.start, callNode.arguments?.[0]?.end ?? callNode.end);
        run.push({ stmt, id, callNode, argsText });
        j++;
      }
      if (run.length >= 2) {
        // Split a longer run into maximal safe sub-batches: an unsafe
        // statement stays sequential instead of abandoning the whole run.
        let cur: typeof run = [];
        const flush = () => {
          if (cur.length >= 2) {
            const first = cur[0]!.stmt;
            const last = cur[cur.length - 1]!.stmt;
            const ids = cur.map((r) => r.id).join(", ");
            const exprs = cur.map((r) => code.slice(r.callNode.start, r.callNode.end));
            const kind = first.kind ?? "const";
            const text = `${kind} [${ids}] = await Promise.all([${exprs.map((e) => `(${e})`).join(", ")}]);`;
            edits.push({ start: first.start, end: last.end, text });
            count += cur.length;
          }
          cur = [];
        };
        for (const r of run) {
          // Singleton-unsafe statements (impure args) are barriers.
          if (!batchIsSafe([{ ...r }], code)) {
            flush();
            continue;
          }
          const tentative = [...cur, r];
          if (batchIsSafe(tentative, code)) {
            cur.push(r);
          } else {
            flush();
            cur = [r];
          }
        }
        flush();
        // Recurse into each statement for nested bodies even when parallelized.
        for (const r of run) recurseNested(r.stmt);
        i = j;
      } else {
        // Recurse into nested bodies to find inner runs.
        const stmt = body[i];
        recurseNested(stmt);
        i++;
      }
    }
  };

  const recurseNested = (node: any): void => {
    if (!node || typeof node !== "object") return;
    if (node.type === "BlockStatement" && Array.isArray(node.body)) processBody(node.body);
    else if ((node.type === "Program" || node.type === "StaticBlock") && Array.isArray(node.body)) processBody(node.body);
    else {
      for (const key of Object.keys(node)) {
        const child = (node as any)[key];
        if (Array.isArray(child)) {
          for (const c of child) {
            if (c?.type === "BlockStatement" && Array.isArray(c.body)) processBody(c.body);
            else if (c && typeof c === "object" && typeof c.type === "string") recurseNested(c);
          }
        } else if (child && typeof child === "object" && typeof child.type === "string") {
          recurseNested(child);
        }
      }
    }
  };

  const topBody: any[] = ast.body ?? [];
  processBody(topBody);

  if (edits.length === 0) return { code, count: 0 };
  // Apply edits back-to-front.
  edits.sort((a, b) => b.start - a.start);
  let out = code;
  for (const e of edits) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return { code: out, count };
}

function declaratorCallInfo(stmt: any): { id: string; callNode: any } | null {
  if (stmt?.type !== "VariableDeclaration" || stmt.declarations?.length !== 1) return null;
  const decl = stmt.declarations[0];
  if (decl.id?.type !== "Identifier" || !decl.init) return null;
  // REQUIRE awaited binding: un-awaited Promise bindings (`const p1 = mcp.s.r()`)
  // must NEVER be rewritten to `await Promise.all(...)`.
  if (decl.init.type !== "AwaitExpression") return null;
  const init = decl.init.argument;
  if (init?.type !== "CallExpression") return null;
  if (!extractMcpCall(init, "")) return null;
  return { id: decl.id.name, callNode: init };
}

function batchIsSafe(run: { id: string; callNode: any; argsText: string }[], code: string): boolean {
  void code;
  const batchIds = new Set(run.map((r) => r.id));
  // Check ALL args for side effects + deps on batch ids.
  for (const r of run) {
    const args: any[] = Array.isArray(r.callNode.arguments) ? r.callNode.arguments : [];
    if (args.length === 0) continue;
    let bad = false;
    let dep = false;
    const visit = (n: any): void => {
      if (!n || bad || dep) return;
      if (
        n.type === "AssignmentExpression" ||
        n.type === "UpdateExpression" ||
        n.type === "CallExpression" ||
        n.type === "NewExpression" ||
        n.type === "AwaitExpression"
      ) {
        bad = true;
        return;
      }
      if (n.type === "Identifier" && batchIds.has(n.name)) {
        // Any reference to a batch id is a potential dep; only safe when
        // referencing nothing in the batch.
        dep = true;
        return;
      }
      for (const k of Object.keys(n)) {
        const c = (n as any)[k];
        if (Array.isArray(c)) {
          for (const el of c) if (el?.type) visit(el);
        } else if ((c as unknown as { type?: unknown })?.type) {
          visit(c);
        }
      }
    };
    for (const a of args) {
      visit(a);
      if (bad || dep) break;
    }
    if (bad || dep) return false;
  }
  return true;
}
