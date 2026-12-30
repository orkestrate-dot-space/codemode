/** An MCP server over HTTP ("streamable HTTP"): each request is a POST, answered with JSON or with a stream of events. */
export class Http {
  private session?: string
  private version?: string
  private greeted?: Promise<void>
  private next = 0
  constructor(private url: string, private headers: Record<string, string>, private hello: object) {}

  async request(method: string, params: object, seconds: number | undefined, signal: AbortSignal): Promise<any> {
    const limit = seconds !== undefined && seconds * 1000 < 2 ** 31 ? AbortSignal.any([signal, AbortSignal.timeout(seconds * 1000)]) : signal
    try {
      for (const again of [true, false]) {
        await (this.greeted ??= this.greet().catch((e) => { this.greeted = undefined; throw e }))
        const a = await this.post({ id: ++this.next, method, params }, limit)
        if (a !== 'gone') return a
        if (!again) throw new Error('the server forgets its sessions at once')
        this.greeted = undefined      // the server has ended the session, and did not do what was asked
      }
    } catch (e) {
      if (signal.aborted) throw signal.reason
      if (limit.aborted) throw new Error(`no answer within ${seconds} s`)
      throw e
    }
  }
  private async greet(): Promise<void> {
    this.session = this.version = undefined
    const limit = AbortSignal.timeout(60_000)
    const a = await this.post({ id: ++this.next, method: 'initialize', params: this.hello }, limit)
    if (a === 'gone') throw new Error('there is no MCP server at this address (404)')
    if (a.error) throw new Error(`it refused the connection: ${a.error.message}`)
    this.version = a.result.protocolVersion
    await this.post({ method: 'notifications/initialized' }, limit)
  }
  private async post(message: { id?: number, method: string, params?: object }, signal: AbortSignal): Promise<any> {
    const r = await fetch(this.url, {
      method: 'POST', signal, redirect: 'manual', body: JSON.stringify({ jsonrpc: '2.0', ...message }),
      timeout: false,      // Bun would end it after five minutes
      headers: {
        ...this.headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        ...(this.session ? { 'mcp-session-id': this.session } : {}), ...(this.version ? { 'mcp-protocol-version': this.version } : {}),
      },
    } as RequestInit)
    if (r.status === 404) { await r.body?.cancel(); return 'gone' }
    if (r.status === 401 || r.status === 403) { await r.body?.cancel(); throw new Error(`it refuses the key, or needs one (${r.status}). Give one with --header Authorization='Bearer \${NAME}'. Signing in through the browser does not work yet`) }
    if (r.status >= 300 && r.status < 400) { await r.body?.cancel(); throw new Error(`it has moved to ${r.headers.get('location')}. Connect that address instead`) }
    if (!r.ok) throw new Error(`it answered ${r.status}: ${(await r.text()).slice(0, 300)}`)
    this.session ??= r.headers.get('mcp-session-id') ?? undefined
    if (message.id === undefined) { await r.body?.cancel(); return }
    if (!r.headers.get('content-type')?.includes('text/event-stream')) return r.json()
    for await (const m of events(r.body!)) if (m.id === message.id && !m.method) return m
    throw new Error('the connection ended before the answer came. What was asked may have been done')
  }
}

async function* events(body: ReadableStream<Uint8Array>): AsyncGenerator<any> {
  const text = new TextDecoder()
  let rest = ''
  let data: string[] = []
  for await (const bytes of body as any) {
    const lines = (rest + text.decode(bytes, { stream: true })).split('\n')
    rest = lines.pop()!
    for (const raw of lines) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      if (line.startsWith('data:')) { data.push(line.slice(5).replace(/^ /, '')); continue }
      if (line === '' && data.length) { const all = data.join('\n'); data = []; try { yield JSON.parse(all) } catch { /* not a message */ } }
    }
  }
}
