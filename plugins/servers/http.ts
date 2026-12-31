/** An MCP server over HTTP ("streamable HTTP"): each request is a POST, answered with JSON or with a stream of events. */
export interface HttpAuth {
  /** Gives the bearer token for a request, or nothing for a server that needs no key. */
  getToken?: () => Promise<string | undefined> | string | undefined
  /** Called once when the server answers 401, so that the token can be refreshed before one more try. */
  onUnauthorized?: () => Promise<unknown> | unknown
}

/** What is kept of a session between restarts. */
export interface HttpSession { session?: string, version?: string, instructions?: string, capabilities?: Record<string, any> }

/** A JSON-RPC message, either way. */
type Message = { id?: number | string, method?: string, params?: any, result?: unknown, error?: unknown }

export interface HttpOptions {
  initial?: HttpSession
  onSession?: (s: HttpSession) => void
  /** Given a short line for each notifications/progress or notifications/message that comes while a request waits. */
  onProgress?: (text: string) => void
  /** Forwards server-initiated elicitation/create requests to the connected MCP client when supported. */
  onElicit?: (params: Record<string, unknown>) => Promise<{ result?: any, error?: any, unsupported?: boolean, why?: string }>
  /** How long initialize may take, in seconds; 60 when not given. */
  startSeconds?: number
}

export class Http {
  private session?: string
  private version?: string
  private greeted?: Promise<void>
  private next = 0
  // Not named onSession or notify, to keep it apart from the options and the methods.
  private sessionChanged?: (s: HttpSession) => void
  private onProgress?: (text: string) => void
  private onElicit?: (params: Record<string, unknown>) => Promise<{ result?: any, error?: any, unsupported?: boolean, why?: string }>
  private startSeconds?: number
  /** The GET stream on which the server may send messages outside any request, while it is open. */
  private listening?: AbortController
  /** The server answered the GET stream with 405: it offers none. */
  private noListen = false
  private _toolsDirty = false
  /** What the server said, in its answer to initialize, about how to use it. */
  public instructions?: string
  /** What the server said, in its answer to initialize, it can do. */
  public capabilities?: Record<string, any>

  constructor(
    private url: string,
    private headers: Record<string, string>,
    private hello: object,
    private auth: HttpAuth = {},
    initial?: HttpSession | HttpOptions,
    onSession?: (s: HttpSession) => void,
  ) {
    let start: HttpSession | undefined
    if (initial && ('initial' in initial || 'onSession' in initial || 'onProgress' in initial || 'onElicit' in initial || 'startSeconds' in initial)) {
      const options = initial as HttpOptions
      start = options.initial
      this.sessionChanged = onSession ?? options.onSession
      this.onProgress = options.onProgress
      this.onElicit = options.onElicit
      this.startSeconds = options.startSeconds
    } else {
      start = initial as HttpSession | undefined
      this.sessionChanged = onSession
    }
    if (start?.session !== undefined) {
      this.session = start.session
      this.version = start.version
      this.instructions = start.instructions
      this.capabilities = start.capabilities
      this.greeted = Promise.resolve()
    }
  }

  /** True once the server has said its tools changed, until takeToolsDirty() is called. */
  get toolsDirty(): boolean { return this._toolsDirty }
  /** Only for clearing it; prefer takeToolsDirty(). */
  set toolsDirty(dirty: boolean) { this._toolsDirty = dirty }

  /** Gives toolsDirty and clears it. */
  takeToolsDirty(): boolean {
    const dirty = this._toolsDirty
    this._toolsDirty = false
    return dirty
  }

  private changed(): void {
    try {
      const there = this.session !== undefined || this.version !== undefined
      this.sessionChanged?.(there ? {
        ...(this.session !== undefined ? { session: this.session } : {}),
        ...(this.version !== undefined ? { version: this.version } : {}),
        ...(this.instructions !== undefined ? { instructions: this.instructions } : {}),
        ...(this.capabilities !== undefined ? { capabilities: this.capabilities } : {}),
      } : {})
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
        const used = this.greeting()
        await used
        this.listen()
        id = ++this.next
        const a = await this.post({ id, method, params }, limit)
        if (a !== 'gone') return a
        id = 0      // the server has ended the session, and did not do what was asked
        if (!again) throw new Error('the server forgets its sessions at once')
        // Greeted again once, however many requests found the session gone at the same time.
        if (this.greeted === used) this.greeted = undefined
      }
    } catch (e) {
      if (signal.aborted) {
        if (id) this.cancel(id, signal.reason)
        throw signal.reason
      }
      if (limit.aborted) {
        const why = `no answer within ${seconds} s`
        if (id) this.cancel(id, why)
        throw new Error(why)
      }
      throw e
    }
  }

  /** The greeting of the session, started once for everyone who needs it. */
  private greeting(): Promise<void> {
    if (this.greeted) return this.greeted
    const p: Promise<void> = this.greet().catch((e) => { if (this.greeted === p) this.greeted = undefined; throw e })
    this.greeted = p
    return p
  }

  /** Ends the session, if there is one. Errors, 404 and 405 are ignored. */
  async close(): Promise<void> {
    const session = this.session
    const version = this.version
    const had = session !== undefined || version !== undefined
    this.stopListening()
    this.session = undefined
    this.version = undefined
    this.instructions = undefined
    this.capabilities = undefined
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
    this.stopListening()
    const had = this.session !== undefined || this.version !== undefined
    this.session = this.version = undefined
    if (had) this.changed()
    const seconds = this.startSeconds ?? 60
    const limit = seconds * 1000 < 2 ** 31 ? AbortSignal.timeout(seconds * 1000) : new AbortController().signal
    let a: any
    try {
      a = await this.post({ id: ++this.next, method: 'initialize', params: this.hello }, limit)
    } catch (e) {
      if (limit.aborted) throw new Error(`no answer to initialize within ${seconds} s`)
      throw e
    }
    if (a === 'gone') throw new Error('there is no MCP server at this address (404)')
    if (a.error) throw new Error(`it refused the connection: ${a.error.message}`)
    this.instructions = typeof a.result?.instructions === 'string' ? a.result.instructions : undefined
    this.capabilities = a.result?.capabilities && typeof a.result.capabilities === 'object' ? a.result.capabilities : undefined
    this.version = a.result.protocolVersion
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
    if (!r.headers.get('content-type')?.includes('text/event-stream')) {
      const got = await r.json()
      for (const m of Array.isArray(got) ? got : [got]) {
        if (m?.method) { this.dispatch(m); continue }
        if (m?.id === message.id) return m
      }
      throw new Error(`it answered with a message that is not the answer to request ${message.id}`)
    }
    for await (const m of events(r.body!)) {
      if (m?.method) { this.dispatch(m); continue }
      if (m?.id === message.id) return m
    }
    throw new Error('the connection ended before the answer came. What was asked may have been done')
  }

  /**
   * Opens the GET stream on which the server may send messages outside any request, unless it is open or not offered. Only
   * for a server whose capabilities say it may tell of changes on its own; others have nothing to say there.
   */
  private listen(): void {
    if (this.listening || this.noListen || !this.speaksAlone()) return
    const stop = new AbortController()
    this.listening = stop
    void (async () => {
      try {
        const headers = await this.headersFor(await this.token(2_000))
        const r = await fetch(this.url, {
          method: 'GET', signal: stop.signal, redirect: 'manual', timeout: false,
          headers: {
            ...headers, accept: 'text/event-stream',
            ...(this.session ? { 'mcp-session-id': this.session } : {}), ...(this.version ? { 'mcp-protocol-version': this.version } : {}),
          },
        } as RequestInit)
        const sse = r.headers.get('content-type')?.includes('text/event-stream')
        if (r.status === 405 || (r.ok && !sse)) this.noListen = true      // the server offers no such stream
        if (!r.ok || !sse) { await r.body?.cancel().catch(() => {}); return }
        for await (const m of events(r.body!)) if (m?.method) this.dispatch(m)
      } catch { /* closed, or the server dropped it: it is opened again at the next request */ } finally {
        if (this.listening === stop) this.listening = undefined
      }
    })()
  }

  private speaksAlone(): boolean {
    const c = this.capabilities ?? {}
    return ['tools', 'resources', 'prompts'].some((k) => c[k]?.listChanged === true) || c.resources?.subscribe === true
  }

  private stopListening(): void {
    this.listening?.abort()
    this.listening = undefined
  }

  /** A message from the server that is not an answer: a request from it is answered, a notification heard. */
  private dispatch(m: Message): void {
    if (m.id === undefined || m.id === null) return this.heard(m as { method: string, params?: any })
    const method = m.method!
    if (method === 'ping') return void this.send({ id: m.id, result: {} })
    if (method === 'elicitation/create' && this.onElicit) {
      const onElicit = this.onElicit
      void (async () => {
        try {
          const r = await onElicit(m.params ?? {})
          if (r && !r.unsupported && (r.result !== undefined || r.error !== undefined)) {
            return void this.send(r.error ? { id: m.id, error: r.error } : { id: m.id, result: r.result })
          }
        } catch { /* fall through to -32601 */ }
        const message = `codemode does not support interactive ${method} inside sandboxed scripts: there is no person or model to answer it. Connect the server directly to a client that offers it if you need it`
        void this.send({ id: m.id, error: { code: -32601, message } })
      })()
      return
    }
    const message = method === 'elicitation/create' || method === 'sampling/createMessage'
      ? `codemode does not support interactive ${method} inside sandboxed scripts: there is no person or model to answer it. Connect the server directly to a client that offers it if you need it`
      : `this client does not offer ${method}`
    void this.send({ id: m.id, error: { code: -32601, message } })
  }

  /** A notification from the server. */
  private heard(m: { method: string, params?: any }): void {
    if (m.method === 'notifications/tools/list_changed') { this._toolsDirty = true; return }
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
    void this.send({ method: 'notifications/cancelled', params: { requestId, reason: why } })
  }

  /** Sends a message that has no answer, such as a notification or an answer to the server. Best effort. */
  private async send(message: Message): Promise<void> {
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

  const handle = (line: string): any | undefined => {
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

  // Lines end in \r\n, \n or \r. A \r at the end of a chunk waits, in case a \n comes next.
  const LINE = /\r\n|\r|\n/
  for await (const bytes of body as any) {
    let all = rest + text.decode(bytes, { stream: true })
    const held = all.endsWith('\r') ? '\r' : ''
    if (held) all = all.slice(0, -1)
    const lines = all.split(LINE)
    rest = lines.pop()! + held
    for (const line of lines) {
      const m = handle(line)
      if (m !== undefined) yield* batch(m)
    }
  }
  const tail = rest + text.decode()
  if (tail) {
    for (const line of tail.split(LINE)) {
      const m = handle(line)
      if (m !== undefined) yield* batch(m)
    }
  }
  const last = flush()
  if (last !== undefined) yield* batch(last)
}

/** The messages of an event: a JSON-RPC batch is an array of them. */
const batch = (m: any): any[] => Array.isArray(m) ? m : [m]
