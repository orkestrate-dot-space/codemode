// The whole of codemode, as an agent meets it (`codemode mcp`) and as a person does (the shell). It works on a copy of the app
// with a home folder of its own. `bun test` in the app's folder; Liquid has to be on the PATH.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

setDefaultTimeout(60_000)
const SOURCE = join(import.meta.dir, '..')
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'codemode-')))
const APP = join(ROOT, 'codemode')
const NOTES = join(ROOT, 'notes')
const STOPS = join(ROOT, 'stops')
const LIQUID = process.env.LIQUID ?? Bun.which('liquid') ?? join(homedir(), '.local/bin/liquid')
const env: Record<string, string> = { ...process.env as any, HOME: ROOT, LIQUID, LIQUID_NO_UPDATE_NOTIFIER: '1' }
delete env.LIQUID_DATA; delete env.XDG_DATA_HOME
const FAKE = join(SOURCE, 'tests/fake.ts')
const PORT = 20_000 + Math.floor(Math.random() * 20_000)
const web = Bun.spawn(['bun', FAKE, 'web', String(PORT)], { stdout: 'ignore', stderr: 'inherit' })

async function sh(...words: string[]): Promise<{ ok: boolean, out: string }> {
  const p = Bun.spawn([join(APP, 'codemode'), ...words], { cwd: ROOT, env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { ok: code === 0, out: (out + err).trim() }
}
async function good(...words: string[]): Promise<string> { const r = await sh(...words); if (!r.ok) throw new Error(`${words.join(' ')}\n${r.out}`); return r.out }
/** The same at a terminal, where a person answers once they are asked. */
async function person(answer: string, words: string[], stop = false): Promise<{ ok: boolean, out: string }> {
  let out = ''
  let answered = false
  const text = new TextDecoder()
  const p = Bun.spawn([join(APP, 'codemode'), ...words], { cwd: ROOT, env, terminal: { cols: 200, rows: 50, data(t: any, b: Uint8Array) {
    out += text.decode(b, { stream: true })
    if (!answered && out.includes('Type yes to allow it: ')) { answered = true; if (stop) p.kill('SIGINT'); else t.write(answer + '\r') }
  } } } as any)
  const code = await p.exited
  await Bun.sleep(50)
  return { ok: code === 0, out: out.replaceAll('\r', '').trim() }
}
async function allow(...words: string[]): Promise<string> { const r = await person('yes', ['allow', ...words]); if (!r.ok) throw new Error(r.out); return r.out }

/** An agent's connection. */
class Agent {
  private p = Bun.spawn([join(APP, 'codemode'), 'mcp'], { cwd: ROOT, env, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' })
  private waiting = new Map<number, (m: any) => void>()
  private n = 0
  constructor() { void this.read() }
  private async read(): Promise<void> {
    let rest = ''
    const text = new TextDecoder()
    for await (const b of this.p.stdout) {
      const lines = (rest + text.decode(b, { stream: true })).split('\n')
      rest = lines.pop()!
      for (const l of lines) { const m = JSON.parse(l); if (m.method) this.heard.push(m.method); this.waiting.get(m.id)?.(m); this.waiting.delete(m.id) }
    }
  }
  ask(method: string, params: object = {}): { id: number, answer: Promise<any> } {
    const id = ++this.n
    const answer = new Promise<any>((done) => this.waiting.set(id, done)).then((m) => m.result)
    this.tell({ id, method, params })
    return { id, answer }
  }
  /** What it was told without asking. */
  heard: string[] = []
  tell(m: object): void { this.p.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n'); this.p.stdin.flush() }
  async call(name: string, args: object): Promise<{ ok: boolean, text: string, all: string }> {
    const r = await this.ask('tools/call', { name, arguments: args }).answer
    return { ok: !r.isError, text: r.content[0].text, all: r.content.map((c: any) => c.text).join('\n') }
  }
  async run(code: string, more: object = {}): Promise<any> {
    const r = await this.call('exec', { code, ...more })
    if (!r.ok) throw new Error(r.text)
    try { return JSON.parse(r.text) } catch { return r.text }
  }
  async fails(code: string, more: object = {}): Promise<string> { const r = await this.call('exec', { code, ...more }); expect(r.ok, r.text).toBe(false); this.advice = r.all; return r.text }
  /** What came with the last failure: the whole answer. */
  advice = ''
  end(): void { this.p.kill() }
}
let agent: Agent
const edit = (file: string, a: string, b: string): void => { const f = join(APP, file); const s = readFileSync(f, 'utf8'); expect(s).toContain(a); writeFileSync(f, s.replace(a, () => b)) }

beforeAll(async () => {
  cpSync(SOURCE, APP, { recursive: true, filter: (f) => !/\/(\.git|\.liquid|node_modules)(\/|$)/.test(f) })
  // A Liquid app with a tool that it does not show to agents.
  for (const d of ['plugins/notes', 'plugins/tags', 'plugins/liquid']) mkdirSync(join(NOTES, d), { recursive: true })
  cpSync(join(SOURCE, 'plugins/liquid/typescript'), join(NOTES, 'plugins/liquid/typescript'), { recursive: true, filter: (f) => !f.includes('node_modules') })
  writeFileSync(join(NOTES, 'liquid.json'), JSON.stringify({ name: 'notes', description: 'Keeps notes. And more.', mcp: ['notes.add', 'notes.all', 'notes.size', 'tags'] }))
  writeFileSync(join(NOTES, 'plugins/notes/index.ts'), `import { state } from 'liquid'
const kept = state<string>('kept')
/** Keeps a note. */
export async function add({ title, text }: { title: string, text: string }) { await kept.set(title, text); return { title, size: text.length } }
/** Every note. */
export const all = async () => (await kept.all()).map((e) => ({ title: e.key, text: e.value }))
/** How much there is. @readonly */
export const size = async (): Promise<{ notes: number, /** The longest title. */ longest: string | null }> => { const all = (await kept.all()).map((e) => e.key).sort((a, b) => b.length - a.length); return { notes: all.length, longest: all[0] ?? null } }
export const wipe = () => 'the hidden tool ran'`)
  // Both have an `all`, so that Liquid's own short names for agents are notes_all and tags_all.
  writeFileSync(join(NOTES, 'plugins/tags/index.ts'), `/** Every tag. @readonly */
export const all = async (): Promise<{ tags: string[] }> => ({ tags: ['red'] })
/** Makes a tag. */
export const make = async ({ name }: { name: string }) => 'made ' + name`)
  const liquid = Bun.spawn([LIQUID, '--app', NOTES, 'tools'], { env, stdout: 'ignore', stderr: 'pipe' })
  expect(await liquid.exited, await new Response(liquid.stderr).text()).toBe(0)
  expect(await good('list')).toContain('Nothing is connected yet')
  agent = new Agent()
  await agent.ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }).answer
}, 180_000)
afterAll(async () => {
  agent?.end(); web.kill()
  await sh('stop')
  await Bun.spawn([LIQUID, '--app', NOTES, 'stop'], { env, stdout: 'ignore', stderr: 'ignore' }).exited
  rmSync(ROOT, { recursive: true, force: true })
}, 60_000)

test('an agent sees two tools, and is told when nothing is connected', async () => {
  const { tools } = await agent.ask('tools/list').answer
  expect(tools.map((t: any) => t.name).sort()).toEqual(['exec', 'search'])
  expect(tools.find((t: any) => t.name === 'search')).toMatchObject({ description: expect.stringContaining('Nothing is connected yet.'), annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } })
  expect((await agent.call('search', {})).text).toContain('Nothing is connected')
  expect(await agent.fails('return await tools.crm.pid()')).toContain('there is no server crm')
})

test('connecting an MCP server says what is ready, what is refused, and the exact command to allow it', async () => {
  const out = await good('connect', 'crm', '--env', `FAKE_NOTES=${STOPS}`, '--', 'bun', FAKE, 'crm')
  expect(out).toContain('Connected crm: 10 tools, 8 of them ready')
  expect(out).toContain('delete_customer, add_note')
  expect(out).toContain(`${APP}/codemode allow crm delete_customer`)
  expect((await sh('connect', 'crm', '--', 'bun', FAKE)).out).toContain('disconnect crm')
  const bad = await sh('connect', 'nope', '--', 'false')
  expect(bad.ok).toBe(false)
  expect(bad.out).toContain('nope was not connected')
  expect(await good('list')).not.toContain('nope')
})

test('a Liquid app is connected by its name, and shows only what it shows to agents', async () => {
  expect(await good('apps')).toContain(NOTES)
  expect(await good('connect', 'notes')).toContain('Connected notes: 5 tools, 2 of them ready')
  expect(await good('apps')).toContain('no other Liquid apps')
  for (const code of ['return await tools.notes.wipe({})', "return await tools.notes['notes.wipe']({})", 'return await tools.notes.notes_wipe({})']) {
    expect(await agent.fails(code)).toContain('notes has no tool')
  }
  // Also not once all of it is allowed.
  await allow('notes')
  expect(await agent.fails('return await tools.notes.wipe({})')).toMatch(/It has (?=.*\badd\b)(?=.*\btags\.all\b)(?=.*\btags\.make\b)/)
  expect((await sh('connect', 'me', '--folder', APP)).out).toContain('this codemode itself')
})

test('a Liquid app says what its tools give and which only read, and what changed in it stays out of the value', async () => {
  const found = (await agent.call('search', { query: 'size', server: 'notes' })).text
  expect(found).toMatch(/\/\*\* (?:@readonly )?How much there is\. \*\/\n\s*size\(\): Promise<\{\n\s*notes: number\n\s*\/\*\* The longest title\. \*\/\n\s*longest: string \| null\n\s*\}>/)
  expect(await agent.run('return await tools.notes.size()')).toMatchObject({ longest: null })
  const f = join(NOTES, 'plugins/notes/index.ts')
  writeFileSync(f, readFileSync(f, 'utf8') + '\nexport const later = () => 1')
  expect(await Bun.spawn([LIQUID, '--app', NOTES, 'load', '-m', 'one more'], { env, stdout: 'ignore', stderr: 'ignore' }).exited).toBe(0)
  const said = (await agent.call('exec', { code: 'return Object.keys(await tools.notes.size())' })).text
  expect(said).toMatch(/^\["notes","longest"\]\n--- console ---\n\[notes\] notes is now version 2/)
})

test('the description of search says what is connected, and an agent hears when that changes', async () => {
  const about = async (a: Agent) => (await a.ask('tools/list').answer).tools.find((t: any) => t.name === 'search').description
  const other = new Agent()
  expect(await about(other)).toEndWith('Connected now:\n- crm (10 tools)\n- notes (5 tools): Keeps notes (tags)')
  await good('connect', 'second', '--', 'bun', FAKE)
  const before = other.heard.length
  await other.run('return 1')
  await other.run('return 1')
  expect(other.heard.slice(before)).toEqual(['notifications/tools/list_changed'])
  expect(await about(other)).toContain('- second')
  await good('disconnect', 'second')
  other.end()
})

test('tools of a Liquid app keep the name of their plugin, in scripts, in search and for what is allowed', async () => {
  await good('deny', 'notes')
  expect((await agent.call('search', { query: 'tag', server: 'notes' })).text).toMatch(/  notes: \{\n    tags: \{\n(.*\n)*      all\(\): Promise<\{\n        tags: string\[\]\n      \}>\n(.*\n)*    \}\n  \}/)
  expect(await agent.run('return [await tools.notes.tags.all(), Object.keys(tools.notes.tags).sort(), Object.keys(tools.notes).includes("tags")]')).toEqual([{ tags: ['red'] }, ['all', 'make'], true])
  expect(await agent.fails('return await tools.notes.tags.make({ name: "x" })')).toContain(`notes.tags.make is blocked`)
  expect(await agent.fails('return await tools.notes.tags.make({ name: "x" })')).toContain(`${APP}/codemode allow notes tags.make`)
  // Only one way to write each: the short names that Liquid gives agents change with what else the app has.
  expect(await agent.fails('return await tools.notes.make({ name: "x" })')).toContain('Did you mean tags.make?')
  expect(await agent.fails('return await tools.notes.tags_all()')).toContain('notes has no tool tags_all')
  expect(await agent.fails('return await tools.notes.tags()')).toContain('tools.notes.tags is a group, not a tool')
  expect(await allow('notes', 'tags.make')).toContain('Allowed: notes.tags.make')
  expect(await agent.run('return await tools.notes.tags.make({ name: "x" })')).toBe('made x')
  expect(await agent.fails('return await tools.notes.add({ title: "x", text: "y" })')).toContain('allow notes add')
  await allow('notes')
})

test('a script can wait: to poll, and to try again', async () => {
  expect(await agent.run(`
    const from = Date.now()
    async function again(work, times = 4) { for (let n = 1; ; n++) try { return await work(n) } catch (e) { if (n === times) throw e; await sleep(50 * n) } }
    const got = await again(async (n) => { if (n < 3) await tools.crm.boom(); return n })
    while (Date.now() - from < 400) await sleep(100)
    return [got, Date.now() - from >= 400]`)).toEqual([3, true])
  expect(await agent.fails('await new Promise((done) => setTimeout(done, 5))')).toContain('use: await sleep(ms)')
})

test('search gives signatures with types of input and output, and marks what is blocked', async () => {
  const found = (await agent.call('search', { query: 'invoices of a customer' })).text
  expect(found).toStartWith('// For the script that you give to `exec`:\ndeclare const tools: {')
  expect(found).toContain('get_invoices(input: {')
  expect(found).toContain('customer_id: number')
  expect(found).toContain('invoices: {\n')
  expect(found.indexOf('get_invoices')).toBeLessThan(found.indexOf('list_customers'))
  expect((await agent.call('search', { query: 'remove customer' })).text).toMatch(/BLOCKED\. Removes a customer[\s\S]*allow SERVER TOOL/)
  const all = (await agent.call('search', {})).text
  expect(all).toContain('delete_customer*')
  expect(all).toMatch(/^notes: (?=.*\badd\b)(?=.*\btags\.all\b)/m)
  expect((await agent.call('search', { query: 'zzqq' })).text).toContain('No tool matches')
  expect((await agent.call('search', { query: 'customer', limit: 1 })).text).toContain('more match')
})

test('one script combines a Liquid app and an MCP server', async () => {
  expect(await agent.run(`
    interface Customer { id: number, plan: string, name: string }
    const pro = (await tools.crm.list_customers() as Customer[]).filter((c) => c.plan === 'pro')
    const bills = await Promise.all(pro.map((c) => tools.crm.get_invoices({ customer_id: c.id })))
    await Promise.all(pro.map((c, i) => tools.notes.add({ title: c.name, text: String(bills[i].invoices.filter((x) => !x.paid).reduce((a, x) => a + x.amount, 0)) })))
    return await tools.notes.all()`)).toEqual([{ title: 'cust12', text: '244' }, { title: 'cust3', text: '64' }, { title: 'cust6', text: '124' }, { title: 'cust9', text: '184' }])
})

test('a refusal names the tool and the command, which works as printed, and can be taken back', async () => {
  const said = await agent.fails('await tools.crm.list_customers(); return await tools.crm.delete_customer({ id: 1 })')
  expect(said).toContain('crm.delete_customer is blocked')
  expect(said).toContain('It had called crm.list_customers')
  // Liquid tells whoever fails for the first time that it can change the app. Not after a refusal.
  const other = new Agent()
  expect(await other.fails('await tools.crm.delete_customer({ id: 1 })')).toContain('Only they may run')
  expect(other.advice).not.toContain('yours to change')
  const third = new Agent()
  await third.fails('await tools.crm.boom()')
  expect(third.advice).toContain('yours to change')
  other.end(); third.end()
  const line = said.split('\n').find((l) => l.trim().startsWith(APP))!.trim()
  expect(line).toBe(`${APP}/codemode allow crm delete_customer`)
  // One that the script caught is still told of.
  expect(await agent.run('try { await tools.crm.add_note({ id: 1, text: "x" }) } catch {} return "all done"')).toMatch(/^all done\n--- blocked ---\ncrm\.add_note is blocked/)
  const typed = line.split(' ').slice(1)
  expect(await allow(...typed.slice(1))).toContain('Allowed: crm.delete_customer')
  expect(await agent.run('return await tools.crm.delete_customer({ id: 1 })')).toBe('deleted 1')
  expect(await agent.fails('return await tools.crm.add_note({ id: 1, text: "x" })')).toContain('blocked')
  await good('deny', 'crm', 'pid')
  expect(await agent.fails('return await tools.crm.pid()')).toContain('it was denied')
  await allow('crm', 'pid', 'add_note')
  expect(await agent.run('return await tools.crm.add_note({ id: 1, text: "x" })')).toEqual({ kept: 'x' })
  await good('deny', 'crm')
  expect(await agent.fails('return await tools.crm.delete_customer({ id: 1 })')).toContain('blocked')
  expect((await sh('allow', 'crm', 'nonsense')).out).toContain('crm has no tool nonsense')
})

test('only a person at a terminal can allow something', async () => {
  const blocked = async () => expect(await agent.fails('return await tools.crm.delete_customer({ id: 1 })')).toContain('blocked')
  // As an agent would try: without a terminal, with an answer piped in, with an option, or past the command.
  const script = join(APP, 'codemode')
  const file = join(ROOT, 'answer')
  writeFileSync(file, 'yes\n')
  for (const line of [`${script} allow crm delete_customer < /dev/null`, `echo yes | ${script} allow crm delete_customer`, `${script} allow crm delete_customer < ${file}`]) {
    const p = Bun.spawn(['sh', '-c', line], { env, stdout: 'pipe', stderr: 'pipe' })
    const said = await new Response(p.stderr).text()
    expect(said, line).toContain(`ask the person it works for to run:\n  ${script} allow crm delete_customer`)
    expect(said, line).not.toContain('yours to change')
    expect(await p.exited).not.toBe(0)
  }
  expect((await sh('allow', 'crm', 'delete_customer', '--yes')).ok).toBe(false)
  for (const words of [['policy.allow', 'crm', 'delete_customer'], ['policy.allow', 'crm', '--terminal', file], ['policy.allow', '{"server":"crm","tools":["delete_customer"]}']]) expect((await sh(...words)).out).toContain('It takes a person')
  const past = (await sh('servers.use', 'crm', 'delete_customer', '--args', 'id=1')).out
  expect(past).toContain('only policy may call this')
  expect(past).not.toContain('yours to change')
  const writes = (await sh('connect', 'more', '--writes', '--', 'bun', FAKE, 'crm')).out
  expect(writes).toContain('takes a person who types yes')
  expect(writes).not.toContain('yours to change')
  await blocked()
  // A person who says anything but yes, or leaves.
  for (const answer of ['', 'y', 'no', 'yes please']) expect((await person(answer, ['allow', 'crm', 'delete_customer'])).out).toContain('nothing was allowed')
  expect((await person('', ['allow', 'crm', 'delete_customer'], true)).ok).toBe(false)
  await blocked()
  const all = (await person('yes', ['allow', 'crm'])).out
  expect(all).toContain('every tool of crm, also those it gets later. Now that is 10: ')
  expect(await agent.run('return await tools.crm.delete_customer({ id: 1 })')).toBe('deleted 1')
  await good('deny', 'crm')
  await blocked()
})

test('a script has nothing of the computer', async () => {
  expect(await agent.run('return [typeof process, typeof Bun, typeof fetch, typeof call, typeof servers]')).toEqual(Array(5).fill('undefined'))
  for (const m of ['fs', 'node:fs', 'child_process', 'net', 'http', 'os', 'bun', './index.ts']) expect(await agent.fails(`return Object.keys(require('${m}'))`)).toContain('failed')
  expect(await agent.fails("const fs = await import('node:fs'); return fs.readdirSync('/')")).not.toContain('home')
  expect(await agent.fails("return (() => {}).constructor('return process')()")).toContain('failed')
})

test('limits hold only when asked for, take any number, and say how to change them', async () => {
  expect(await agent.fails('while (true) {}', { timeoutSeconds: 1 })).toMatch(/after 1 s.*timeoutSeconds; 0 is no limit/)
  expect(await agent.run('await sleep(1200); return 1', { timeoutSeconds: 0 })).toBe(1)
  expect(await agent.run('return 2', { timeoutSeconds: 1e9, maxCalls: 1e9, maxOutput: 1e9 })).toBe(2)
  expect(await agent.fails('for (;;) await tools.crm.pid()', { maxCalls: 3 })).toContain('maxCalls')
  expect(await agent.run('let n = 0; for (let i = 0; i < 1500; i++) { await tools.crm.pid(); n++ } return n')).toBe(1500)
  const cut = await agent.run('return await tools.crm.big({ size: 50000 })')
  expect(cut).toContain('40000 of 50000')
  expect(readFileSync(/is in (\S+)\. To/.exec(cut)![1]!, 'utf8')).toHaveLength(50_000)
  expect(await agent.run('return await tools.crm.big({ size: 300000 })', { maxOutput: 0 })).toHaveLength(300_000)
})

test('failures say what happened, and what was done before', async () => {
  expect(await agent.fails('await tools.crm.boom()')).toContain('crm.boom: it went wrong')
  expect(await agent.fails('await tools.crm.lst()')).toContain('crm has no tool lst. It has list_customers')
  expect(await agent.fails("await tools.crm.pid('x')")).toContain('takes one object')
  expect(await agent.fails('return (')).toContain('SyntaxError')
  const before = (await agent.run('return await tools.crm.pid()')).pid
  expect(await agent.fails('await tools.crm.die()')).toContain('told to die')
  expect((await agent.run('return await tools.crm.pid()')).pid).not.toBe(before)
  expect(await agent.run('console.log("seen", { a: 1 }); return "done"')).toBe('done\n--- console ---\nseen {"a":1}')
})

test('when the agent stops waiting, the script ends and the server is told', async () => {
  const { id } = agent.ask('tools/call', { name: 'exec', arguments: { code: 'await tools.crm.slow({ seconds: 50 })' } })
  await Bun.sleep(1000)
  agent.tell({ method: 'notifications/cancelled', params: { requestId: id } })
  for (let i = 0; i < 50 && !existsSync(STOPS); i++) await Bun.sleep(100)
  expect(readFileSync(STOPS, 'utf8')).toBe('cancelled number\n')
})

test('over HTTP: keys come from .env and are not saved, and a session that ended is started again', async () => {
  const url = `http://127.0.0.1:${PORT}/mcp`
  expect((await sh('connect', 'web', '--url', url)).out).toContain('--header Authorization=')
  expect((await sh('connect', 'web', '--url', url, '--header', 'Authorization=Bearer ${WEB_KEY}')).out).toContain('${WEB_KEY} is not set')
  writeFileSync(join(APP, 'plugins/servers/.env'), 'WEB_KEY=sesame\nCRM_KEY=from-env\n')
  await good('load', '-m', 'keys')
  const words = ['connect', 'web', '--url', url, '--header', 'Authorization=Bearer ${WEB_KEY}', '--writes']
  expect((await sh(...words)).out).toContain('nothing was connected')
  const no = await person('no', words)
  expect(no.out).toContain('--writes had no effect: nothing was allowed')
  expect(no.out).toContain('8 of them ready')
  await good('disconnect', 'web')
  const { out } = await person('yes', words)
  expect(out).toContain('10 of them ready')
  expect(out).not.toContain('saved as you typed it')
  expect(await good('list')).not.toContain('sesame')
  expect(await agent.run('return [(await tools.web.get_invoices({ customer_id: 1 })).invoices.length, await tools.web.delete_customer({ id: 4 })]')).toEqual([3, 'deleted 4'])
  await fetch(`http://127.0.0.1:${PORT}/forget`, { headers: { authorization: 'Bearer sesame' } })
  expect((await agent.run('return await tools.web.list_customers()')).length).toBe(12)
  // A server on this computer gets only the keys it was given.
  expect(await good('connect', 'keyed', '--env', 'KEY=${CRM_KEY}', '--', 'bun', FAKE)).not.toContain('saved as you typed it')
  expect(await agent.run('return [await tools.keyed.secret(), await tools.crm.secret()]')).toEqual(['from-env', 'none'])
  await good('disconnect', 'keyed')
})

test('codemode changes in the middle of the work: servers, scripts that run and what was allowed stay', async () => {
  await allow('crm', 'add_note')
  const pid = (await agent.run('return await tools.crm.pid()')).pid
  const long = agent.run('const seen = []; for (let i = 0; i < 12; i++) seen.push((await tools.crm.slow({ seconds: 1 })).waited); return seen.length')
  await Bun.sleep(500)
  edit('plugins/policy/index.ts', 'if (rule.deny.includes(tool.name)) return false', "if (rule.deny.includes(tool.name) || tool.name === 'boom') return false")
  edit('plugins/script/index.ts', '    args,\n', "    args,\n    sum: Host.fn(([all]) => (all as number[]).reduce((a, b) => a + b, 0)),\n")
  edit('plugins/servers/index.ts', 'const FRESH_MS = 30_000', 'const FRESH_MS = 20_000')
  await good('load', '-m', 'no boom, and a sum')
  expect(await agent.fails('await tools.crm.boom()')).toContain('crm.boom is blocked')
  expect(await agent.run('return sum([1, 2, 3])')).toBe(6)
  expect(await agent.run('return await tools.crm.add_note({ id: 1, text: "y" })')).toEqual({ kept: 'y' })
  expect(await long).toBe(12)
  expect((await agent.run('return await tools.crm.pid()')).pid).toBe(pid)
  // A version in which scripts do not run is refused.
  edit('plugins/script/index.ts', 'typescript: true', 'typescript: false')
  expect((await sh('load', '-m', 'broken')).out).toMatch(/Not loaded[\s\S]*check failed/)
  expect(await agent.run('return sum([1])')).toBe(1)
})

test('what was allowed goes with the server', async () => {
  await good('disconnect', 'crm')
  expect(await agent.fails('return await tools.crm.pid()')).toContain('there is no server crm')
  expect(await good('connect', 'crm', '--', 'bun', FAKE)).toContain('delete_customer, add_note')
})
