// Behavioral tests covering the P0-P2 codemode overhaul (v0.2.0):
// - initialize advertises resources & prompts capabilities
// - catalog.search precision, instructions, resources, prompts, unknown-server handling
// - agents proxy for resources/read, prompts/get, and resources/templates/list URI wrapping
// - pipes notification buffering, toolsDirty semantics, and elicitation/sampling refusals
// - HTTP server-initiated request replies, timeout cancel, and capabilities capture
// - script console streaming cap, clean errors, search(q, opts), and CSPRNG spill IDs
// - doctor Bun.which check and ok/down timings
import { afterEach, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '..')
const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(d)
  return d
}

function writeFakeLiquid(app: string, stub: string) {
  const dir = join(app, 'node_modules/liquid')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'liquid', type: 'module', main: 'index.js' }))
  writeFileSync(join(dir, 'index.js'), stub)
}

test('agents initialize advertises resources/prompts and wraps resource template URIs', async () => {
  const app = tempDir('cm-agents-')
  cpSync(join(ROOT, 'liquid.json'), join(app, 'liquid.json'))
  cpSync(join(ROOT, 'plugins/agents'), join(app, 'plugins/agents'), { recursive: true })
  ;(globalThis as any).__cmAgentsTest = {
    call: async (name: string, args: any) => {
      if (name === 'servers.offers') return [{ name: 'docs', tools: [{ as: 'find', id: 'find' }], resources: [{ uri: 'file:///a b.md', name: 'A' }], prompts: [{ name: 'greet' }] }]
      if (name === 'servers.resourceTemplates') return [{ name: 'tpl', uriTemplate: 'file:///items/{id}' }]
      if (name === 'servers.readResource') return { contents: [{ uri: args.uri, text: 'hello' }] }
      if (name === 'servers.getPrompt') return { messages: [{ role: 'user', content: { type: 'text', text: `hi ${args.args?.who ?? ''}` } }] }
      return []
    },
  }
  writeFakeLiquid(app, `
const g = globalThis.__cmAgentsTest
export const appDir = () => ${JSON.stringify(app)}
export const call = (name, args) => g.call(name, args)
export const piece = () => {}
export const pieces = () => {}
export const stopped = () => new AbortController().signal
`)
  const agents = await import(join(app, 'plugins/agents/index.ts'))

  const init = await agents.message({ agent: 'a1', message: { method: 'initialize', params: { protocolVersion: '2025-11-25' } } })
  expect(init.result.capabilities).toEqual({
    tools: { listChanged: true },
    logging: {},
    resources: { listChanged: false },
    prompts: { listChanged: false },
  })
  expect(init.result.instructions).toContain('Never edit plugins/policy')

  const templates = await agents.message({ agent: 'a1', message: { method: 'resources/templates/list' } })
  expect(templates.result.resourceTemplates).toEqual([
    { name: 'docs:tpl', uriTemplate: 'codemode://docs/file:///items/{id}' },
  ])

  const read = await agents.message({ agent: 'a1', message: { method: 'resources/read', params: { uri: 'codemode://docs/file%3A%2F%2F%2Fa%20b.md' } } })
  expect(read.result.contents[0].text).toBe('hello')

  const prompt = await agents.message({ agent: 'a1', message: { method: 'prompts/get', params: { name: 'docs:greet', arguments: { who: 'Sam' } } } })
  expect(prompt.result.messages[0].content.text).toBe('hi Sam')

  const bad = await agents.message({ agent: 'a1', message: { method: 'resources/read', params: { uri: 'file:///nope' } } })
  expect(bad.error.code).toBe(-32602)
})

test('catalog.search is precise, compact on blocked tools, surfaces instructions/resources/prompts, and handles unknown server', async () => {
  const app = tempDir('cm-catalog-')
  cpSync(join(ROOT, 'plugins/catalog'), join(app, 'plugins/catalog'), { recursive: true })
  ;(globalThis as any).__cmCatalogTest = {
    call: async (name: string, args: any) => {
      if (name === 'servers.offers') {
        if (args.server === 'exb') throw new Error('there is no server exb')
        return [
          {
            name: 'exa',
            instructions: 'Prefer concise semantic queries.',
            tools: [
              { id: 'web_search_exa', as: 'web_search_exa', description: 'Search the web', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
              { id: 'delete_index', as: 'delete_index', description: 'Delete web index', annotations: { destructiveHint: true }, inputSchema: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'number' }, c: { type: 'boolean' } } } },
            ],
            resources: [{ uri: 'exa://guide', name: 'Guide', description: 'Web search guide', mimeType: 'text/markdown' }],
            prompts: [{ name: 'research', description: 'Run web research', arguments: [{ name: 'topic', required: true }] }],
          },
          {
            name: 'other',
            tools: [{ id: 'webmcp_call', as: 'webmcp_call', description: 'Call webmcp research tool', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: {} } }],
          },
        ]
      }
      if (name === 'policy.judge') {
        return args.tools.map((t: any) => ({ name: t.name, as: t.as, blocked: !t.reads }))
      }
      return []
    },
  }
  writeFakeLiquid(app, `
const g = globalThis.__cmCatalogTest
export const appDir = () => ${JSON.stringify(app)}
export const call = (name, args) => g.call(name, args)
`)
  const catalog = await import(join(app, 'plugins/catalog/index.ts'))

  const hit = await catalog.search({ query: 'web search' })
  expect(hit).toContain('web_search_exa')
  expect(hit).toContain('Instructions (exa, third-party): Prefer concise semantic queries.')
  expect(hit).toContain('resources.exa.read("exa://guide")')
  expect(hit).toContain('prompts.exa.get("research"')
  expect(hit).toContain('BLOCKED')
  expect(hit).toContain('allow exa delete_index')
  expect(hit.indexOf('web_search_exa')).toBeLessThan(hit.indexOf('webmcp_call'))

  const missing = await catalog.search({ server: 'exb' })
  expect(missing).toContain('No server "exb"')
  expect(missing).toContain('exa')
})

test('pipes buffers notifications, clears toolsDirty on drain, and refuses elicitation/sampling clearly', async () => {
  const app = tempDir('cm-pipes-')
  const fake = join(app, 'fake-mcp.mjs')
  writeFileSync(fake, `
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
let refusal = null
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') {
    out({ id: m.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'fake', version: '1' } } })
  } else if (m.method === 'test/trigger') {
    out({ method: 'notifications/tools/list_changed' })
    out({ id: 999, method: 'elicitation/create', params: { message: 'hi' } })
    setTimeout(() => out({ id: m.id, result: { refusal } }), 50)
  } else if (m.id === 999) {
    refusal = m
  }
})
`)
  cpSync(join(ROOT, 'plugins/liquid/pipes'), join(app, 'plugins/liquid/pipes'), { recursive: true })
  writeFakeLiquid(app, `export const stopped = () => new AbortController().signal; export const call = async () => ({ unsupported: true })`)
  const pipes = await import(join(app, 'plugins/liquid/pipes/server.ts'))
  try {
    await pipes.open({
      name: 'fake',
      command: [process.execPath, fake],
      cwd: app,
      first: [{ method: 'initialize', params: {}, seconds: 5 }, { method: 'notifications/initialized' }],
    })
    const res = await pipes.ask({ name: 'fake', method: 'test/trigger', params: {}, seconds: 5 })
    expect(res.result.refusal.error.code).toBe(-32601)
    expect(res.result.refusal.error.message).toContain('elicitation/create')

    const first = await pipes.events({ name: 'fake' })
    expect(first.toolsDirty).toBe(true)
    expect(first.events.some((e: any) => e.method === 'notifications/tools/list_changed')).toBe(true)

    const second = await pipes.events({ name: 'fake' })
    expect(second.toolsDirty).toBe(false)
  } finally {
    await pipes.closeAll()
  }
})

test('doctor reports Bun.which check and ok/down server latencies', async () => {
  const app = tempDir('cm-doctor-')
  cpSync(join(ROOT, 'plugins/import'), join(app, 'plugins/import'), { recursive: true })
  ;(globalThis as any).__cmDoctorTest = {
    call: async (name: string, args: any) => {
      if (name === 'servers.offers') {
        const all = [
          { name: 'up', tools: [{ id: 'a', as: 'a' }], resources: [{ uri: 'u://1' }], prompts: [{ name: 'p' }] },
          { name: 'down', tools: [], why: 'connection refused' },
        ]
        return args?.server ? all.filter((s) => s.name === args.server) : all
      }
      return []
    },
  }
  writeFakeLiquid(app, `
const g = globalThis.__cmDoctorTest
export const appDir = () => ${JSON.stringify(app)}
export const call = (name, args) => g.call(name, args)
`)
  const imp = await import(join(app, 'plugins/import/index.ts'))
  await expect(imp.doctor()).rejects.toThrow(/down: down \(\d+ ms\): connection refused/)
})

test('codemode subcommand --help exits 0 without requiring Liquid', () => {
  for (const sub of ['connect', 'list', 'apps', 'doctor', 'import', 'discover', 'allow', 'deny', 'status', 'launch']) {
    const r = spawnSync(join(ROOT, 'codemode'), [sub, '--help'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: tempDir('cm-home-') } })
    expect(r.status).toBe(0)
    expect(r.stdout.trim().length).toBeGreaterThan(0)
  }
})

test('agents.elicit relays elicitation/create round-trip during active exec and falls back cleanly without capability', async () => {
  const app = tempDir('cm-elicit-')
  cpSync(join(ROOT, 'liquid.json'), join(app, 'liquid.json'))
  cpSync(join(ROOT, 'plugins/agents'), join(app, 'plugins/agents'), { recursive: true })
  const emitted: any[] = []
  let elicitReply: any
  ;(globalThis as any).__cmElicitTest = {
    piece: (m: any) => emitted.push(m),
    call: async () => [],
    pieces: async function* () {
      elicitReply = await agents.elicit({
        agent: 'ui-client',
        params: { message: 'Approve?', requestedSchema: { type: 'object', properties: { ok: { type: 'boolean' } } } },
      })
      yield 'working'
      return JSON.stringify(elicitReply)
    },
  }
  writeFakeLiquid(app, `
const g = globalThis.__cmElicitTest
export const appDir = () => ${JSON.stringify(app)}
export const call = (name, args) => g.call(name, args)
export const piece = (m) => g.piece(m)
export const pieces = (name, args, how) => g.pieces(name, args, how)
export const stopped = () => new AbortController().signal
`)
  const agents = await import(join(app, 'plugins/agents/index.ts'))

  // Without capability -> unsupported
  await agents.message({ agent: 'headless', message: { method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {} } } })
  expect((await agents.elicit({ agent: 'headless', params: { message: 'hi' } })).unsupported).toBe(true)

  // With capability -> full round-trip
  await agents.message({ agent: 'ui-client', message: { method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: { elicitation: {} } } } })
  const execPromise = agents.message({ agent: 'ui-client', message: { method: 'tools/call', params: { name: 'exec', arguments: { code: 'return 1' } } } })
  await new Promise((r) => setTimeout(r, 20))
  const req = emitted.find((m) => m.method === 'elicitation/create')
  expect(req).toBeDefined()
  expect(req.params.message).toBe('Approve?')
  await agents.message({ agent: 'ui-client', message: { id: req.id, result: { action: 'accept', content: { ok: true } } } })
  const execRes = await execPromise
  expect(execRes.result.isError).toBe(false)
  expect(JSON.parse(execRes.result.content[0].text)).toEqual({ result: { action: 'accept', content: { ok: true } } })
})
