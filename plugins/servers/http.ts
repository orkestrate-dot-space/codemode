/** An MCP server over HTTP ("streamable HTTP"): each request is a POST, answered with JSON or with a stream of events. */
export interface HttpAuth {
  /** Gives the bearer token for a request, or nothing for a server that needs no key. */
  getToken?: () => Promise<string | undefined> | string | undefined
  /** Called once when the server answers 401, so that the token can be refreshed before one more try. */
  onUnauthorized?: () => Promise<unknown> | unknown
}

export interface HttpSession { session?: string, version?: string }

export interface HttpOptions {
  initial?: HttpSession
  onSession?: (s: HttpSession) => void
  /** Given a short line for each notifications/progress or notifications/message that comes while a request waits. */
  onProgress?: (text: string) => void
}

export class Http {
  private session?: string
  private version?: string
  private greeted?: Promise<void>
  private next = 0
  // Not named notify: an instance field of that name would hide the notify method.
  private sessionChanged?: (s: HttpSession) => void
  private onProgress?: (text: string) => void
  /** What the server said, in its answer to initialize, about how to use it. */
  public instructions?: string
  /** True once the server has said its tools changed, until takeToolsDirty() is called. */
  public toolsDirty = false

  constructor(
    private url: string,
    private headers: Record<string, string>,
    private hello: object,
    private auth: HttpAuth = {},
    initial?: HttpSession | HttpOptions,
    onSession?: (s: HttpSession) => void,
  ) {
    let start: HttpSession | undefined
    if (initial && ('initial' in initial || 'onSession' in initial || 'onProgress' in initial)) {
      const options = initial as HttpOptions
      start = options.initial
      this.sessionChanged = onSession ?? options.onSession
      this.onProgress = options.onProgress
    } else {
      start = initial as HttpSession | undefined
      this.sessionChanged = onSession
    }
    if (start?.session !== undefined) {
      this.session = start.session
      this.version = start.version
      this.greeted = Promise.resolve()
    }
  }

  private changed(): void {
    try {
      this.sessionChanged?.({
        ...(this.session !== undefined ? { session: this.session } : {}),
        ...(this.version !== undefined ? { version: this.version } : {}),
      })
    } catch { /* a failing listener must not break the request */ }
  }

  private setSession(session: string | undefined): void {
    if (this.session === session) return
    this.session = session
    this.changed()
  }

  async request(method: string, params: object, seconds: number | undefined, signal: AbortSignal): Promise<any> {
    const limit = seconds !== undefined && seconds * 1000 < 2 ** 31 ? AbortSignal.any([signal, AbortSignal.timeout(seconds * 1000)]) : signal
    let id = 0
    try {
      for (const again of [true, false]) {
        await (this.greeted ??= this.greet().catch((e) => { this.greeted = undefined; throw e }))
        id = ++this.next
        const a = await this.post({ id, method, params }, limit)
        if (a !== 'gone') return a
        if (!again) throw new Error('the server forgets its sessions at once')
        this.greeted = undefined      // the server has ended the session, and did not do what was asked
      }
    } catch (e) {
      if (signal.aborted) {
        if (id) this.cancel(id, signal.reason)
        throw signal.reason
      }
      if (limit.aborted) throw new Error(`no answer within ${seconds} s`)
      throw e
    }
  }

  /** Ends the session, if there is one. Errors, 404 and 405 are ignored. */
  async close(): Promise<void> {
    const session = this.session
    const version = this.version
    const had = session !== undefined || version !== undefined
    this.session = undefined
    this.version = undefined
    this.greeted = undefined
    if (had) this.changed()
    if (!session) return
    try {
      const headers = await this.headersFor(await this.token(2_000))
      const r = await fetch(this.url, {
        method: 'DELETE', redirect: 'manual', signal: AbortSignal.timeout(5_000), timeout: false,
        headers: {
          ...headers,
          'mcp-session-id': session,
          ...(version ? { 'mcp-protocol-version': version } : {}),
        },
      } as RequestInit)
      await r.body?.cancel().catch(() => {})
    } catch { /* best effort */ }
  }

  private async greet(): Promise<void> {
    const had = this.session !== undefined || this.version !== undefined
    this.session = this.version = undefined
    if (had) this.changed()
    const limit = AbortSignal.timeout(60_000)
    const a = await this.post({ id: ++this.next, method: 'initialize', params: this.hello }, limit)
    if (a === 'gone') throw new Error('there is no MCP server at this address (404)')
    if (a.error) throw new Error(`it refused the connection: ${a.error.message}`)
    this.version = a.result.protocolVersion
    this.instructions = typeof a.result?.instructions === 'string' ? a.result.instructions : undefined
    this.changed()
    await this.post({ method: 'notifications/initialized' }, limit)
  }

  private async token(waitMs?: number): Promise<string | undefined> {
    if (!this.auth.getToken) return undefined
    const asked = Promise.resolve().then(() => this.auth.getToken!())
    if (waitMs === undefined) return asked
    asked.catch(() => {})
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        asked,
        new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), waitMs) }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  private async headersFor(bearer?: string): Promise<Record<string, string>> {
    const headers = { ...this.headers }
    if (bearer) {
      for (const key of Object.keys(headers)) if (key.toLowerCase() === 'authorization') delete headers[key]
      headers.Authorization = `Bearer ${bearer}`
    }
    return headers
  }

  private async fetchPost(message: { id?: number, method: string, params?: object }, signal: AbortSignal): Promise<Response> {
    const headers = await this.headersFor(await this.token())
    return fetch(this.url, {
      method: 'POST', signal, redirect: 'manual', body: JSON.stringify({ jsonrpc: '2.0', ...message }),
      timeout: false,      // Bun would end it after five minutes
      headers: {
        ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        ...(this.session ? { 'mcp-session-id': this.session } : {}), ...(this.version ? { 'mcp-protocol-version': this.version } : {}),
      },
    } as RequestInit)
  }

  private async post(message: { id?: number, method: string, params?: object }, signal: AbortSignal): Promise<any> {
    let r: Response
    for (let tried = false; ; tried = true) {
      r = await this.fetchPost(message, signal)
      if (r.status === 401 && !tried && this.auth.onUnauthorized) {
        await r.body?.cancel().catch(() => {})
        await this.auth.onUnauthorized()
        continue
      }
      break
    }
    if (r.status === 404) { await r.body?.cancel(); return 'gone' }
    if (r.status === 401 || r.status === 403) {
      await r.body?.cancel()
      throw new Error(`it refuses the key, or needs one (${r.status}). Give one with --header Authorization='Bearer \${NAME}', or connect with --oauth to sign in through the browser`)
    }
    if (r.status >= 300 && r.status < 400) { await r.body?.cancel(); throw new Error(`it has moved to ${r.headers.get('location')}. Connect that address instead`) }
    if (!r.ok) throw new Error(`it answered ${r.status}: ${(await r.text()).slice(0, 300)}`)
    const rotated = r.headers.get('mcp-session-id')
    if (rotated) this.setSession(rotated)
    if (message.id === undefined) { await r.body?.cancel(); return }
    if (!r.headers.get('content-type')?.includes('text/event-stream')) return r.json()
    for await (const m of events(r.body!)) {
      if (m?.method) { this.heard(m); continue }
      if (m?.id === message.id) return m
    }
    throw new Error('the connection ended before the answer came. What was asked may have been done')
  }

  /** Gives toolsDirty and clears it. */
  takeToolsDirty(): boolean {
    const dirty = this.toolsDirty
    this.toolsDirty = false
    return dirty
  }

  /** A message from the server in a stream, other than the answer. Requests from it are not answered here. */
  private heard(m: { method: string, params?: any }): void {
    if (m.method === 'notifications/tools/list_changed') { this.toolsDirty = true; return }
    if (!this.onProgress) return
    const p = m.params ?? {}
    let text: string | undefined
    if (m.method === 'notifications/progress') {
      const of = typeof p.total === 'number' ? `${p.progress}/${p.total}` : `${p.progress ?? '?'}`
      text = `progress ${of}${typeof p.message === 'string' && p.message ? `: ${p.message}` : ''}`
    } else if (m.method === 'notifications/message') {
      const data = typeof p.data === 'string' ? p.data : JSON.stringify(p.data)
      text = `${p.level ?? 'info'}${p.logger ? ` ${p.logger}` : ''}: ${data ?? ''}`.slice(0, 500)
    }
    if (text === undefined) return
    try { this.onProgress(text) } catch { /* a failing listener must not break the request */ }
  }

  /** Tells the server that an in-flight request will not be waited for. Best effort, with its own 5 s limit. */
  private cancel(requestId: number, reason: unknown): void {
    const why = reason instanceof Error ? reason.message
      : typeof reason === 'string' ? reason
      : reason === undefined || reason === null ? 'cancelled' : String(reason)
    void this.notify({ method: 'notifications/cancelled', params: { requestId, reason: why } })
  }

  private async notify(message: { method: string, params?: object }): Promise<void> {
    try {
      const headers = await this.headersFor(await this.token(2_000))
      const r = await fetch(this.url, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(5_000), timeout: false,
        body: JSON.stringify({ jsonrpc: '2.0', ...message }),
        headers: {
          ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
          ...(this.session ? { 'mcp-session-id': this.session } : {}), ...(this.version ? { 'mcp-protocol-version': this.version } : {}),
        },
      } as RequestInit)
      await r.body?.cancel().catch(() => {})
    } catch { /* best effort */ }
  }
}

async function* events(body: ReadableStream<Uint8Array>): AsyncGenerator<any> {
  const text = new TextDecoder()
  let rest = ''
  let data: string[] = []
  let event = ''
  let id: string | undefined

  const flush = (): any | undefined => {
    if (!data.length) { event = ''; id = undefined; return }
    const all = data.join('\n')
    const kind = event
    data = []
    event = ''
    id = undefined
    if (kind && kind !== 'message') return
    try { return JSON.parse(all) } catch { return /* not a message */ }
  }

  const handle = (raw: string): any | undefined => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (line === '') return flush()
    if (line.startsWith(':')) return
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'data') { data.push(value); return }
    if (field === 'event') { event = value; return }
    if (field === 'id') { id = value; return }
    // retry and unknown fields are ignored
  }

  for await (const bytes of body as any) {
    const lines = (rest + text.decode(bytes, { stream: true })).split('\n')
    rest = lines.pop()!
    for (const raw of lines) {
      const m = handle(raw)
      if (m !== undefined) yield m
    }
  }
  const tail = rest + text.decode()
  if (tail) {
    for (const raw of tail.split('\n')) {
      const m = handle(raw)
      if (m !== undefined) yield m
    }
  }
  const last = flush()
  if (last !== undefined) yield last
}
