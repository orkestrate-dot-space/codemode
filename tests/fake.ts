// A pretend MCP server. `bun fake.ts crm` speaks over standard input and output, `bun fake.ts crm PORT` over HTTP, where it wants
// the key "sesame" and answers calls as a stream of events.
import { appendFileSync } from 'node:fs'
const port = Number(process.argv[3] ?? 0)
const NOTES = process.env.FAKE_NOTES      // a file in which it writes what it was told to stop

const O = (properties: object, required: string[] = []) => ({ type: 'object', properties, required })
const reads = { annotations: { readOnlyHint: true } }
const customers = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, name: `cust${i + 1}`, plan: (i + 1) % 3 ? 'free' : 'pro' }))
const tools = [
  { name: 'list_customers', description: 'List every customer with id, name and plan.', inputSchema: O({}), ...reads },
  { name: 'get-invoices', description: 'The invoices of one customer.', inputSchema: O({ customer_id: { type: 'integer', description: 'Whose.' } }, ['customer_id']), outputSchema: O({ invoices: { type: 'array', items: O({ amount: { type: 'number' }, paid: { type: 'boolean' } }, ['amount', 'paid']) } }, ['invoices']), ...reads },
  { name: 'delete_customer', description: 'Removes a customer.', inputSchema: O({ id: { type: 'integer' } }, ['id']) },
  { name: 'add_note', description: 'Adds a note to a customer.', inputSchema: O({ id: { type: 'integer' }, text: { type: 'string' } }, ['id', 'text']) },
  { name: 'pid', description: 'Its process.', inputSchema: O({}), ...reads },
  { name: 'secret', description: 'What it was given in KEY.', inputSchema: O({}), ...reads },
  { name: 'slow', description: 'Waits some seconds.', inputSchema: O({ seconds: { type: 'number' } }, ['seconds']), ...reads },
  { name: 'big', description: 'A lot of text.', inputSchema: O({ size: { type: 'integer' } }, ['size']), ...reads },
  { name: 'boom', description: 'Always fails.', inputSchema: O({}), ...reads },
  { name: 'die', description: 'Ends the server.', inputSchema: O({}), ...reads },
]
const text = (v: unknown) => ({ content: [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v) }] })
async function use(name: string, a: any): Promise<any> {
  switch (name) {
    case 'list_customers': return text(customers)
    case 'get-invoices': { const v = { invoices: [1, 2, 3].map((n) => ({ amount: a.customer_id * 10 + n, paid: n % 2 === 0 })) }; return { ...text('see the structured content'), structuredContent: v } }
    case 'delete_customer': return text(`deleted ${a.id}`)
    case 'add_note': return text({ kept: a.text })
    case 'pid': return text({ pid: process.pid })
    case 'secret': return text(process.env.KEY ?? 'none')
    case 'slow': await Bun.sleep(a.seconds * 1000); return text({ waited: a.seconds })
    case 'big': return text('x'.repeat(a.size))
    case 'die': console.error('fake: told to die'); process.exit(3)
  }
  return { ...text('it went wrong'), isError: true }
}
async function answer(m: any): Promise<any> {
  if (m.method === 'notifications/cancelled' && NOTES) appendFileSync(NOTES, `cancelled ${typeof m.params.requestId}\n`)
  if (m.id === undefined) return
  const result = m.method === 'initialize' ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } }
    // In two pages.
    : m.method === 'tools/list' ? (m.params?.cursor ? { tools: tools.slice(4) } : { tools: tools.slice(0, 4), nextCursor: 'more' })
    : m.method === 'tools/call' ? await use(m.params.name, m.params.arguments ?? {}) : undefined
  return { jsonrpc: '2.0', id: m.id, ...(result ? { result } : { error: { code: -32601, message: 'unknown' } }) }
}

if (port) {
  let session = 0
  Bun.serve({ port, idleTimeout: 0, async fetch(r) {
    if (r.headers.get('authorization') !== 'Bearer sesame') return new Response('no', { status: 401 })
    if (new URL(r.url).pathname === '/forget') { session++; return new Response('ok') }      // as a server that was started again
    if (r.method === 'DELETE') return new Response(null, { status: 204 })
    const m: any = await r.json()
    if (m.method === 'initialize') return Response.json(await answer(m), { headers: { 'mcp-session-id': `s${session}` } })
    if (r.headers.get('mcp-session-id') !== `s${session}`) return new Response('no such session', { status: 404 })
    const a = await answer(m)
    if (!a) return new Response(null, { status: 202 })
    if (m.method !== 'tools/call') return Response.json(a)
    return new Response(`event: message\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\r\n\r\ndata: ${JSON.stringify(a)}\r\n\r\n`, { headers: { 'content-type': 'text/event-stream' } })
  } })
} else {
  for await (const line of console) if (line.trim()) void answer(JSON.parse(line)).then((a) => { if (a) process.stdout.write(JSON.stringify(a) + '\n') })
}
