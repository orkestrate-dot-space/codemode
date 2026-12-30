/** What a script gets from an MCP answer: the structured content, else the text, parsed when it is a JSON object or list, else the content as it came. */
export function valueOf(r: any, liquidApp: boolean): { value: unknown, news?: string } {
  let content: any[] = r.content ?? []
  let news: string | undefined
  // A Liquid app adds what changed in it to an answer, in brackets, as the last text.
  const last = content.at(-1)
  if (liquidApp && content.length > 1 && last?.type === 'text' && /^\[[\s\S]*\]$/.test(last.text)) { news = last.text.slice(1, -1); content = content.slice(0, -1) }
  const texts = content.every((c) => c.type === 'text')
  const text = content.filter((c) => c.type === 'text').map((c) => c.text).join('\n')
  if (r.isError) throw new Error(text || 'the tool failed and did not say why')
  const said = news ? { news } : {}
  if (r.structuredContent !== undefined) {
    const { _news, ...rest } = r.structuredContent      // it says there too what changed
    return { value: news && _news === news ? rest : r.structuredContent, ...said }
  }
  if (!texts) return { value: content, ...said }
  // Only objects and lists: whether 123 was meant as a number or as text cannot be told.
  if (/^\s*[[{]/.test(text)) try { return { value: JSON.parse(text), ...said } } catch { /* it is text */ }
  return { value: text, ...said }
}
