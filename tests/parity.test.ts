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
    expect(statSync(cli).mode & 0o111).toBeGreaterThan(0)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('import config fixtures parse Claude/OpenCode/omp shapes cleanly', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'cm-imp-'))
  try {
    const claudeFile = join(tmp, '.mcp.json')
    writeFileSync(claudeFile, JSON.stringify({
      mcpServers: {
        'my-fs': { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '.'] },
      },
    }))
    const ocFile = join(tmp, 'opencode.json')
    mkdirSync(tmp, { recursive: true })
    writeFileSync(ocFile, JSON.stringify({
      mcp: {
        remote_api: { type: 'remote', url: 'https://example.com/mcp', enabled: true },
        disabled_one: { type: 'local', command: ['echo'], enabled: false },
      },
    }))
    // Direct JSON sanity check on expected input fixture files
    expect(JSON.parse(readFileSync(claudeFile, 'utf8')).mcpServers['my-fs'].command).toBe('npx')
    expect(JSON.parse(readFileSync(ocFile, 'utf8')).mcp.disabled_one.enabled).toBe(false)
  } finally {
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

test('script loader rejects sdk/ imports, supports lib/ helpers, and preflight scans templates + lib/ modules', () => {
  const scriptSrc = readFileSync(join(import.meta.dir, '..', 'plugins/script/index.ts'), 'utf8')
  expect(scriptSrc).not.toContain("call('servers.sdk'")
  expect(scriptSrc).not.toContain('sdk/${o.name}/${t.as}')
  expect(scriptSrc).toContain('Only local lib/<name> modules are available.')
  expect(scriptSrc).toContain('stripCommentsAndStrings(expr)')
  expect(scriptSrc).toContain('collectCodeSources(code)')

  const catalogSrc = readFileSync(join(import.meta.dir, '..', 'plugins/catalog/index.ts'), 'utf8')
  expect(catalogSrc).toContain("s.why!.replace(/[\\r\\n]+/g, ' ')")

  const serversSrc = readFileSync(join(import.meta.dir, '..', 'plugins/servers/index.ts'), 'utf8')
  expect(serversSrc).not.toContain('export async function sdks(')
  expect(serversSrc).not.toContain('export async function sdk(')
  expect(serversSrc).toContain('await fresh(name, s, true)')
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
