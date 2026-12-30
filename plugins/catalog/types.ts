export const comment = (text: string, pad: string): string => {
  const lines = text.trim().replaceAll('*/', '* /').split('\n').map((l) => l.trimEnd())
  return lines.length === 1 ? `${pad}/** ${lines[0]} */` : [`${pad}/**`, ...lines.map((l) => `${pad} * ${l}`.trimEnd()), `${pad} */`].join('\n')
}

/** JSON Schema as a TypeScript type. What it does not know becomes unknown. */
export function typeOf(schema: any, pad = '', root: any = schema, seen: string[] = []): string {
  if (schema === true || schema === undefined || schema === null || typeof schema !== 'object') return 'unknown'
  const inner = (s: any): string => typeOf(s, pad, root, seen)
  if (typeof schema.$ref === 'string') {
    if (!schema.$ref.startsWith('#') || seen.includes(schema.$ref)) return 'unknown'
    const to = schema.$ref.slice(1).split('/').filter(Boolean).reduce((o: any, k: string) => o?.[decodeURIComponent(k).replaceAll('~1', '/').replaceAll('~0', '~')], root)
    return typeOf(to, pad, root, [...seen, schema.$ref])
  }
  if ('const' in schema) return JSON.stringify(schema.const)
  if (Array.isArray(schema.enum)) return schema.enum.map((v: unknown) => JSON.stringify(v)).join(' | ')
  const any = schema.anyOf ?? schema.oneOf
  if (Array.isArray(any)) return [...new Set(any.map(inner))].join(' | ')
  if (Array.isArray(schema.allOf)) return schema.allOf.map((s: any) => { const t = inner(s); return t.includes(' | ') ? `(${t})` : t }).join(' & ')
  if (Array.isArray(schema.type)) return schema.type.map((type: string) => inner({ ...schema, type })).join(' | ')
  switch (schema.type ?? (schema.properties ? 'object' : schema.items ? 'array' : undefined)) {
    case 'string': return 'string'
    case 'number': case 'integer': return 'number'
    case 'boolean': return 'boolean'
    case 'null': return 'null'
    case 'array': { const t = inner(schema.items); return /[|&]/.test(t) && !t.startsWith('{') ? `(${t})[]` : `${t}[]` }
    case 'object': {
      const fields = Object.entries<any>(schema.properties ?? {})
      if (!fields.length) return schema.additionalProperties && typeof schema.additionalProperties === 'object' ? `Record<string, ${inner(schema.additionalProperties)}>` : 'Record<string, unknown>'
      const needed = new Set(schema.required ?? [])
      const lines = fields.flatMap(([k, s]) => {
        const about = [s?.description, s?.default !== undefined ? `Default ${JSON.stringify(s.default)}.` : ''].filter(Boolean).join(' ')
        return [...(about ? [comment(about, `${pad}  `)] : []), `${pad}  ${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}${needed.has(k) ? '' : '?'}: ${typeOf(s, `${pad}  `, root, seen)}`]
      })
      return `{\n${lines.join('\n')}\n${pad}}`
    }
    default: return 'unknown'
  }
}
