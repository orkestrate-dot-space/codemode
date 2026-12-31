import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { typeOf } from '../plugins/catalog/types.ts'
import { valueOf } from '../plugins/servers/value.ts'
import { Http } from '../plugins/servers/http.ts'

test('catalog types handle nullable, prefixItems tuples, and additionalProperties', () => {
  expect(typeOf({ type: 'string', nullable: true })).toBe('string | null')
  expect(typeOf({ type: 'array', prefixItems: [{ type: 'string' }, { type: 'number' }] })).toBe('[string, number]')
  expect(typeOf({ type: 'array', prefixItems: [{ type: 'string' }], items: { type: 'boolean' } })).toBe('[string, ...boolean[]]')
  expect(typeOf({ type: 'object', additionalProperties: false })).toBe('{}')
  const mixed = typeOf({ type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: { type: 'number' } })
  expect(mixed).toContain('id: string')
  expect(mixed).toContain('& Record<string, number>')
})

test('valueOf preserves mixed text alongside compact binary descriptors and handles structured isError', () => {
  const mixed = valueOf({
    content: [
      { type: 'text', text: 'Chart generated' },
      { type: 'image', mimeType: 'image/png', data: 'a'.repeat(1000) },
      { type: 'resource_link', uri: 'file:///report.pdf', name: 'report.pdf', mimeType: 'application/pdf' },
    ],
  }, false)
  const val = mixed.value as any
  expect(val.text).toBe('Chart generated')
  expect(JSON.stringify(val)).not.toContain('a'.repeat(100))
  expect(val.content[0]).toMatchObject({ type: 'image', mimeType: 'image/png' })
  expect(val.content[1]).toMatchObject({ type: 'resource_link', uri: 'file:///report.pdf', name: 'report.pdf' })

  expect(() => valueOf({
    isError: true,
    content: [],
    structuredContent: { code: 'E_NOPE', detail: 'denied' },
  }, false)).toThrow('E_NOPE')
})

test('Http sends DELETE on close and flushes SSE events at EOF without trailing blank line', async () => {
  let deleted = false
  let sessionSeen: string | null = null
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.method === 'DELETE') {
        deleted = true
        sessionSeen = req.headers.get('mcp-session-id')
        return new Response(null, { status: 204 })
      }
      const msg: any = await req.json()
      if (msg.method === 'initialize') {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: {} } }),
          { headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' } },
        )
      }
      if (msg.method === 'notifications/initialized') return new Response(null, { status: 202 })
      // Intentionally omit trailing \n\n to verify EOF flush
      const sse = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } })}`
      return new Response(sse, { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  try {
    const http = new Http(`http://127.0.0.1:${server.port}/mcp`, {}, { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } })
    const res = await http.request('ping', {}, 5, new AbortController().signal)
    expect(res.result).toEqual({ ok: true })
    await http.close()
    expect(deleted).toBe(true)
    expect(sessionSeen).toBe('sess-1')
  } finally {
    server.stop(true)
  }
})

test('codemode CLI runs script from stdin via `codemode run -` and supports doctor/audit/import routing', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'cm-cli-'))
  try {
    const fakeBin = join(tmp, 'liquid')
    const log = join(tmp, 'calls.log')
    writeFileSync(fakeBin, `#!/bin/sh\necho "$@" >> "${log}"\n`)
    spawnSync('chmod', ['+x', fakeBin])
    const cli = join(import.meta.dir, '..', 'codemode')
    const r = spawnSync(cli, ['run', '-', '--timeout', '30'], {
      input: 'return 1 + 2',
      env: { ...process.env, LIQUID: fakeBin },
      encoding: 'utf8',
    })
    expect(r.status).toBe(0)
    const logged = readFileSync(log, 'utf8')
    expect(logged).toContain('call script.exec')
    expect(logged).toContain('return 1 + 2')
    expect(logged).toContain('"timeoutSeconds":30')

    const d = spawnSync(cli, ['doctor'], { env: { ...process.env, LIQUID: fakeBin }, encoding: 'utf8' })
    expect(d.status).toBe(0)
    expect(readFileSync(log, 'utf8')).toContain('call import.doctor')
    const a = spawnSync(cli, ['audit'], { env: { ...process.env, LIQUID: fakeBin }, encoding: 'utf8' })
    expect(a.status).toBe(0)
    expect(readFileSync(log, 'utf8')).toContain('call policy.audit')
    const imp = spawnSync(cli, ['import', '--dry-run'], { env: { ...process.env, LIQUID: fakeBin }, encoding: 'utf8' })
    expect(imp.status).toBe(0)
    expect(readFileSync(log, 'utf8')).toContain('call import.importConfig')
    expect(statSync(cli).mode & 0o111).toBeGreaterThan(0)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

const writeNodeModule = (root: string, name: string, source: string): void => {
  const dir = join(root, 'node_modules', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'index.js'), source)
}

test('import discovery parses real Claude/OpenCode/VS Code configs and dry-run import skips problems', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'cm-imp-'))
  try {
    const app = join(tmp, 'app')
    const configs = join(tmp, 'configs')
    mkdirSync(join(app, 'plugins/import'), { recursive: true })
    mkdirSync(join(configs, '.vscode'), { recursive: true })
    writeFileSync(join(app, 'plugins/import/index.ts'), readFileSync(join(import.meta.dir, '..', 'plugins/import/index.ts'), 'utf8'))

    writeFileSync(join(configs, '.mcp.json'), JSON.stringify({
      mcpServers: {
        'my-fs': { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '.'] },
        'ready-one': { command: 'bun', args: ['server.js'] },
        'needs-key': { command: 'node', args: ['x.js'], env: { TOKEN: '${input:token}' } },
        'off': { command: 'echo', disabled: true },
      },
    }))
    writeFileSync(join(configs, 'opencode.json'), `{
  // comments are accepted in OpenCode config
  "mcp": {
    "remote-api": { "type": "remote", "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer \${input:key}" } },
    "local-off": { "type": "local", "command": ["echo"], "enabled": false }
  }
}`)
    writeFileSync(join(configs, '.vscode/mcp.json'), JSON.stringify({
      servers: {
        'my-fs': { type: 'stdio', command: 'other-cmd', args: [] },
      },
    }))

    const state = {
      calls: [] as { name: string, args: any }[],
      call: async (name: string, args: any) => {
        state.calls.push({ name, args })
        if (name === 'servers.offers') return []
        if (name === 'servers.connect') return 'connected ready_one'
        throw new Error(`unexpected call ${name}`)
      },
    }
    ;(globalThis as any).__cmImportTest = state
    writeNodeModule(app, 'liquid', `
const g = globalThis.__cmImportTest
export const call = (name, args, opts) => g.call(name, args, opts)
`)
    const discovery = await import(join(app, 'plugins/import/index.ts'))

    const out = await discovery.discover({ from: configs })
    expect(out).toContain('Scanned 3 config files:')
    expect(out).toContain('ready_one (from "ready-one")  stdio  ready')
    expect(out).toContain('needs_key (from "needs-key")  stdio  unresolved')
    expect(out).toContain('remote_api (from "remote-api")  http  unresolved')
    expect(out).toContain('my_fs (from "my-fs")  stdio  collision')
    expect(out).not.toContain('local_off')
    expect(out).not.toContain('  off  ')
    expect(out).toContain('unresolved placeholder ${input:token} in env.TOKEN')
    expect(out).toContain('unresolved placeholder ${input:key} in headers.Authorization')
    expect(out).toContain('Name collisions:')
    expect(out).toContain('my_fs: "my-fs" in')

    const dry = await discovery.importConfig({ from: configs, dryRun: true })
    expect(dry).toContain('Import dry run: would connect 1, skipped 4, failed 0.')
    expect(dry).toContain('Would connect:')
    expect(dry).toContain('ready_one  stdio')
    expect(state.calls.map((c) => c.name)).toEqual(['servers.offers'])

    state.calls.length = 0
    const real = await discovery.importConfig({ from: configs })
    expect(real).toContain('Import: connected 1, skipped 4, failed 0.')
    expect(real).toContain('connected ready_one')
    expect(real).toContain('Skipped:')
    expect(state.calls.find((c) => c.name === 'servers.connect')?.args).toEqual({ name: 'ready_one', command: ['bun', 'server.js'] })
  } finally {
    delete (globalThis as any).__cmImportTest
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('Http resumes initial session without initialize, falls back on 404, and clears on close', async () => {
  const seen: string[] = []
  let validSession = 'persisted-1'
  let cleared: any = 'unset'
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.method === 'DELETE') {
        seen.push('DELETE')
        return new Response(null, { status: 204 })
      }
      const msg: any = await req.json()
      seen.push(msg.method)
      if (msg.method === 'initialize') {
        validSession = 'fresh-2'
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: {} } }),
          { headers: { 'content-type': 'application/json', 'mcp-session-id': validSession } },
        )
      }
      if (msg.method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (req.headers.get('mcp-session-id') !== validSession) return new Response('gone', { status: 404 })
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { session: validSession } }),
        { headers: { 'content-type': 'application/json' } },
      )
    },
  })
  try {
    const http = new Http(
      `http://127.0.0.1:${server.port}/mcp`,
      {},
      { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } },
      {},
      {
        initial: { session: 'persisted-1', version: '2025-06-18' },
        onSession: (s) => { cleared = s },
      },
    )
    const r1 = await http.request('ping', {}, 5, new AbortController().signal)
    expect(r1.result).toEqual({ session: 'persisted-1' })
    expect(seen).toEqual(['ping'])

    validSession = 'rotated-server-drop'
    const r2 = await http.request('ping', {}, 5, new AbortController().signal)
    expect(r2.result).toEqual({ session: 'fresh-2' })
    expect(seen).toContain('initialize')

    await http.close()
    expect(seen.at(-1)).toBe('DELETE')
    expect(cleared).toEqual({})
  } finally {
    server.stop(true)
  }
})

test('script loader loads lib/ helpers, rejects sdk/ imports, and preflight scans templates + lib/ modules', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'cm-script-'))
  try {
    const app = join(tmp, 'app')
    mkdirSync(join(app, 'plugins/script'), { recursive: true })
    mkdirSync(join(app, 'lib'), { recursive: true })
    writeFileSync(join(app, 'plugins/script/index.ts'), readFileSync(join(import.meta.dir, '..', 'plugins/script/index.ts'), 'utf8'))
    writeFileSync(join(app, 'lib/base.ts'), `export const suffix = '!'\n`)
    writeFileSync(join(app, 'lib/checks.ts'), `import { suffix } from 'lib/base'
export const amount = 2
export async function look() {
  return (await tools.crm.list_customers()) + suffix
}
`)

    const offers = [{
      name: 'crm',
      tools: [
        { as: 'list_customers', id: 'list_customers', annotations: { readOnlyHint: true } },
        { as: 'delete_customer', id: 'delete_customer' },
      ],
    }]
    const state = {
      calls: [] as { name: string, args: any }[],
      executed: [] as string[],
      call: async (name: string, args: any) => {
        state.calls.push({ name, args })
        if (name === 'servers.offers') return offers
        if (name === 'policy.judge') {
          return (args.tools as any[]).map((t) => ({ name: t.name, as: t.as, blocked: !t.reads }))
        }
        throw new Error(`unexpected call ${name}`)
      },
      onExecute: async (code: string) => {
        state.executed.push(code)
        return { ok: true, value: 'stub-ran' }
      },
    }
    ;(globalThis as any).__cmScriptTest = state
    writeNodeModule(app, 'liquid', `
const g = globalThis.__cmScriptTest
export const appDir = () => ${JSON.stringify(app)}
export const folder = () => ${JSON.stringify(join(tmp, 'data'))}
export const call = (name, args, opts) => g.call(name, args, opts)
export const state = () => ({ get: async () => undefined, set: async () => {}, all: async () => [], remove: async () => {} })
export const stopped = () => new AbortController().signal
export const piece = () => {}
`)
    writeNodeModule(app, 'psychoscript', `
const g = globalThis.__cmScriptTest
export const Host = {}
export const Runtime = { make: () => ({ execute: async (code) => g.onExecute(code) }) }
`)
    const script = await import(join(app, 'plugins/script/index.ts'))

    const plan = await script.preflight({ code: [
      "import { look, amount } from 'lib/checks'",
      "// tools.crm.ignored_in_comment()",
      "const text = 'tools.crm.ignored_in_string'",
      "return [await look(), await tools.crm.delete_customer({ id: 1 }), amount, text]",
    ].join('\n') })
    expect(plan.referenced).toEqual(['crm.delete_customer', 'crm.list_customers'])
    expect(plan.blocked).toEqual(['crm.delete_customer'])
    expect(plan.allowCommands).toEqual([`${app}/codemode allow crm delete_customer`])
    const judged = state.calls.find((c) => c.name === 'policy.judge')
    expect(judged?.args.server).toBe('crm')
    expect(judged?.args.tools).toMatchObject([
      { name: 'list_customers', as: 'list_customers', reads: true },
      { name: 'delete_customer', as: 'delete_customer', reads: false },
    ])

    expect(await script.exec({ code: "import { look, amount } from 'lib/checks'\nreturn [await look(), amount]" })).toBe('stub-ran')
    const generated = state.executed.at(-1)!
    expect(generated).toContain('const suffix = "!"')
    expect(generated).toContain('async function look()')
    expect(generated).toContain('const amount = 2;')
    expect(generated).toContain('const { look, amount } = __mod_')
    expect(generated).not.toContain("from 'lib/checks'")

    await expect(script.exec({ code: "import x from 'sdk/crm/foo'\nreturn x" })).rejects.toThrow('Only local lib/<name> modules are available.')
    await expect(script.exec({ code: "import x from 'lib/missing'\nreturn x" })).rejects.toThrow('There is no module "lib/missing". Available lib/ modules: lib/base, lib/checks.')
  } finally {
    delete (globalThis as any).__cmScriptTest
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('codemode help is curated and codemode run --help prints usage without invoking Liquid', () => {
  const cli = join(import.meta.dir, '..', 'codemode')
  const h = spawnSync(cli, ['help'], { encoding: 'utf8' })
  expect(h.status).toBe(0)
  expect(h.stdout).toContain('run <file|->')
  expect(h.stdout).toContain('import')
  expect(h.stdout).toContain('doctor')
  expect(h.stdout).toContain('audit')
  expect(h.stdout).not.toContain('askable')
  expect(h.stdout).not.toContain('forget')

  const rh = spawnSync(cli, ['run', '--help'], { encoding: 'utf8' })
  expect(rh.status).toBe(0)
  expect(rh.stdout).toContain('usage: codemode run <file|->')
  expect(rh.stdout).not.toContain('import-source')
})
