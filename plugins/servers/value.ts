import { Buffer } from 'node:buffer'

/** What a script gets from an MCP answer: the structured content, else the text, parsed when it is a JSON object or list,
 * else compact content (binary data is described, not copied into the script). */
export function valueOf(r: any, liquidApp: boolean): { value: unknown, news?: string } {
  let content: any[] = r.content ?? []
  let news: string | undefined
  // A Liquid app adds what changed in it to an answer, in brackets, as the last text.
  const last = content.at(-1)
  if (liquidApp && content.length > 1 && last?.type === 'text' && /^\[[\s\S]*\]$/.test(last.text)) { news = last.text.slice(1, -1); content = content.slice(0, -1) }
  const texts = content.every((c) => c.type === 'text')
  const text = content.filter((c) => c.type === 'text').map((c) => c.text).join('\n')
  if (r.isError) {
    const structured = r.structuredContent
    const hasStructured = structured !== undefined && structured !== null && (
      typeof structured === 'string' ? structured.length > 0
        : Array.isArray(structured) ? structured.length > 0
        : typeof structured === 'object' ? Object.keys(structured).length > 0
        : true
    )
    throw new Error(text || (hasStructured ? JSON.stringify(structured) : 'the tool failed and did not say why'))
  }
  const said = news ? { news } : {}
  if (r.structuredContent !== undefined) {
    const { _news, ...rest } = r.structuredContent      // it says there too what changed
    return { value: news && _news === news ? rest : r.structuredContent, ...said }
  }
  if (!texts) {
    const items = content.filter((c) => c.type !== 'text').map(compact)
    if (text) return { value: { text, content: items }, ...said }
    return { value: items, ...said }
  }
  // Only objects and lists: whether 123 was meant as a number or as text cannot be told.
  if (/^\s*[[{]/.test(text)) try { return { value: JSON.parse(text), ...said } } catch { /* it is text */ }
  return { value: text, ...said }
}

/** An image, audio or resource link without its base64 payload. */
function compact(c: any): Record<string, unknown> {
  const d: Record<string, unknown> = { type: c.type }
  const mimeType = typeof c.mimeType === 'string' ? c.mimeType : undefined
  if (mimeType) d.mimeType = mimeType
  if (typeof c.data === 'string') d.bytes = Buffer.byteLength(c.data, 'base64')
  if (typeof c.uri === 'string') d.uri = c.uri
  if (typeof c.name === 'string') d.name = c.name
  if (c.type === 'resource' && c.resource && typeof c.resource === 'object') {
    const inner = c.resource
    if (!d.mimeType && typeof inner.mimeType === 'string') d.mimeType = inner.mimeType
    if (!d.uri && typeof inner.uri === 'string') d.uri = inner.uri
    if (!d.name && typeof inner.name === 'string') d.name = inner.name
    if (typeof inner.blob === 'string') d.bytes = Buffer.byteLength(inner.blob, 'base64')
    else if (typeof inner.text === 'string' && !textBytes(d)) d.bytes = Buffer.byteLength(inner.text)
  }
  return d
}

const textBytes = (d: Record<string, unknown>): boolean => typeof d.bytes === 'number'
