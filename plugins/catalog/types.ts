export const comment = (text: string, pad: string): string => {
  const lines = text.trim().replaceAll('*/', '* /').split('\n').map((l) => l.replace(/[ \t\f\v\r]+/g, ' ').trim()).filter((l, i, all) => l || (i > 0 && all[i - 1]))
  return lines.length === 1 ? `${pad}/** ${lines[0]} */` : [`${pad}/**`, ...lines.map((l) => `${pad} * ${l}`.trimEnd()), `${pad} */`].join('\n')
}

/** JSON Schema as a TypeScript type. What it does not know becomes unknown. */
export function typeOf(schema: any, pad = '', root: any = schema, seen: string[] = []): string {
  const type = baseOf(schema, pad, root, seen)
  if (schema && typeof schema === 'object' && schema.nullable === true && !type.split(' | ').includes('null')) return `${type} | null`
  return type
}

function baseOf(schema: any, pad: string, root: any, seen: string[]): string {
  if (schema === true || schema === undefined || schema === null || typeof schema !== 'object') return 'unknown'
  const inner = (s: any): string => typeOf(s, pad, root, seen)
  const arrayOf = (t: string): string => /[|&]/.test(t) && !t.startsWith('{') ? `(${t})[]` : `${t}[]`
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
  if (Array.isArray(schema.type)) return schema.type.map((type: string) => inner({ ...schema, type, nullable: false })).join(' | ')
  switch (schema.type ?? (schema.properties ? 'object' : schema.prefixItems || schema.items ? 'array' : undefined)) {
    case 'string': return 'string'
    case 'number': case 'integer': return 'number'
    case 'boolean': return 'boolean'
    case 'null': return 'null'
    case 'array': {
      if (Array.isArray(schema.prefixItems)) {
        const tuple = schema.prefixItems.map(inner)
        if (schema.items !== undefined && schema.items !== false) tuple.push(`...${arrayOf(inner(schema.items))}`)
        return `[${tuple.join(', ')}]`
      }
      return arrayOf(inner(schema.items))
    }
    case 'object': {
      const fields = Object.entries<any>(schema.properties ?? {})
      const extra = schema.additionalProperties === true ? 'Record<string, unknown>'
        : schema.additionalProperties && typeof schema.additionalProperties === 'object' ? `Record<string, ${inner(schema.additionalProperties)}>` : undefined
      if (!fields.length) return schema.additionalProperties === false ? '{}' : extra ?? 'Record<string, unknown>'
      const needed = new Set(schema.required ?? [])
      const lines = fields.flatMap(([k, s]) => {
        const about = [s?.description, s?.default !== undefined ? `Default ${JSON.stringify(s.default)}.` : ''].filter(Boolean).join(' ')
        return [...(about ? [comment(about, `${pad}  `)] : []), `${pad}  ${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}${needed.has(k) ? '' : '?'}: ${typeOf(s, `${pad}  `, root, seen)}`]
      })
      const object = `{\n${lines.join('\n')}\n${pad}}`
      return extra ? `${object} & ${extra}` : object
    }
    default: return 'unknown'
  }
}
