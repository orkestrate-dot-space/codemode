// Reads the tools of a plugin from its source: names, comments and the types of what they take. Nothing is run.
import ts from 'typescript'

export interface Tool { name: string, description: string, /** JSON Schema of an object. */ input: Record<string, any>, /** The same of what it gives, when the function says so. */ output?: Record<string, any>, readOnly?: boolean }

export function toolsOf(text: string, file: string, plugin: string, hooks: string[]): Tool[] {
  const src = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const wrong = src as unknown as { parseDiagnostics?: ts.Diagnostic[] }
  const bad = wrong.parseDiagnostics?.[0]
  const at = (pos: number): string => `${file}:${src.getLineAndCharacterOfPosition(pos).line + 1}`
  if (bad) throw new Error(`${at(bad.start ?? 0)}: ${ts.flattenDiagnosticMessageText(bad.messageText, '\n')}`)

  const types = new Map<string, ts.TypeNode | ts.InterfaceDeclaration>()
  for (const s of src.statements) {
    if (ts.isInterfaceDeclaration(s)) types.set(s.name.text, s)
    if (ts.isTypeAliasDeclaration(s)) types.set(s.name.text, s.type)
  }
  const doc = (n: ts.Node): string => {
    const d = ts.getJSDocCommentsAndTags(n).find((x) => ts.isJSDoc(x)) as ts.JSDoc | undefined
    if (d) return (ts.getTextOfJSDocComment(d.comment) ?? '').trim()
    // `{ a: string, /** about b */ b: string }`: TypeScript counts a comment on the same line as part of what is before it.
    const near = ts.getTrailingCommentRanges(text, n.getFullStart())?.at(-1)
    const said = near && /^\/\*\*([\s\S]*)\*\/$/.exec(text.slice(near.pos, near.end))
    return said ? said[1]!.replace(/^\s*\* ?/gm, '').trim() : ''
  }
  const object = (members: readonly ts.TypeElement[], deep: number): any => {
    const properties: Record<string, any> = {}
    const required: string[] = []
    for (const m of members) {
      if (!ts.isPropertySignature(m) || !(ts.isIdentifier(m.name) || ts.isStringLiteral(m.name))) continue
      properties[m.name.text] = { ...schema(m.type, deep + 1), ...(doc(m) ? { description: doc(m) } : {}) }
      const maybe = m.type && ts.isUnionTypeNode(m.type) && m.type.types.some((x) => x.kind === ts.SyntaxKind.UndefinedKeyword)
      if (!m.questionToken && !maybe) required.push(m.name.text)
    }
    return { type: 'object', properties, ...(required.length ? { required } : {}) }
  }
  function schema(t: ts.TypeNode | undefined, deep = 0): any {
    if (!t || deep > 8) return {}
    if (ts.isParenthesizedTypeNode(t)) return schema(t.type, deep)
    if (t.kind === ts.SyntaxKind.StringKeyword) return { type: 'string' }
    if (t.kind === ts.SyntaxKind.NumberKeyword) return { type: 'number' }
    if (t.kind === ts.SyntaxKind.BooleanKeyword) return { type: 'boolean' }
    if (ts.isArrayTypeNode(t)) return { type: 'array', items: schema(t.elementType, deep + 1) }
    if (ts.isTypeLiteralNode(t)) return object(t.members, deep)
    if (ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword) return { type: 'null' }
    if (ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal)) return { type: 'string', enum: [t.literal.text] }
    if (ts.isUnionTypeNode(t)) {
      const parts = t.types.filter((x) => x.kind !== ts.SyntaxKind.UndefinedKeyword)
      if (parts.length === 1) return schema(parts[0], deep)
      const each = parts.map((x) => schema(x, deep + 1))
      if (each.every((e) => e.enum && e.type === 'string')) return { type: 'string', enum: each.flatMap((e) => e.enum) }
      return each.every((e) => Object.keys(e).length) ? { anyOf: each } : {}
    }
    if (ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName)) {
      const name = t.typeName.text
      if (name === 'Array' && t.typeArguments?.[0]) return { type: 'array', items: schema(t.typeArguments[0], deep + 1) }
      if (name === 'Record') return { type: 'object', additionalProperties: schema(t.typeArguments?.[1], deep + 1) }
      const known = types.get(name)
      if (known) return ts.isInterfaceDeclaration(known) ? object(known.members, deep) : schema(known, deep + 1)
    }
    return {}
  }

  /** The return type that is written at the function, without its promise. Nothing when it says nothing. */
  const given = (t: ts.TypeNode | undefined): any => {
    if (t && ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName) && t.typeName.text === 'Promise') return given(t.typeArguments?.[0])
    const s = schema(t)
    if (s.anyOf?.every((x: any) => x.type === 'object')) return { type: 'object', ...s }
    return Object.keys(s).length ? s : undefined
  }
  const reads = (n: ts.Node): boolean => ts.getJSDocCommentsAndTags(n).some((d) => ts.isJSDoc(d) && d.tags?.some((t) => t.tagName.text === 'readonly'))

  const tools: Tool[] = []
  const add = (name: string, fn: ts.FunctionLikeDeclaration, n: ts.Node): void => {
    if (hooks.includes(name)) return
    const p = fn.parameters
    if (p.length > 1) throw new Error(`${at(n.getStart(src))}: ${name} takes ${p.length} parameters. A tool takes one object, such as { title: string }`)
    const input = p[0] ? schema(p[0].type) : { type: 'object', properties: {} }
    if (input.type !== 'object') throw new Error(`${at(n.getStart(src))}: ${name} must take one object whose type is written in ${file}, such as { title: string }`)
    // `({ n = 5 }: { n: number })`: a field with a value to fall back on can be left out. `= {}` or `?` on the whole changes nothing.
    const fallback = p[0] && ts.isObjectBindingPattern(p[0].name) ? p[0].name.elements.filter((e) => e.initializer).map((e) => (e.propertyName ?? e.name).getText(src)) : []
    if (input.required && fallback.length) {
      input.required = input.required.filter((r: string) => !fallback.includes(r))
      if (!input.required.length) delete input.required
    }
    const output = given(fn.type)
    tools.push({ name: `${plugin}.${name}`, description: doc(n), input, ...(output ? { output } : {}), ...(reads(n) ? { readOnly: true } : {}) })
  }
  const exported = (n: ts.HasModifiers): boolean => !!ts.getModifiers(n)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
  for (const s of src.statements) {
    if (ts.isFunctionDeclaration(s) && s.name && s.body && exported(s)) add(s.name.text, s, s)
    if (ts.isVariableStatement(s) && exported(s)) for (const d of s.declarationList.declarations) {
      if (ts.isIdentifier(d.name) && d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))) add(d.name.text, d.initializer, s)
    }
  }
  return tools
}

/** The tools of other plugins that a file names in `call('plugin.tool', ...)`, so that taking one away is refused. */
export function callsOf(text: string, file: string): string[] {
  const src = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS)
  const names = new Set<string>()
  for (const s of src.statements) {
    if (!ts.isImportDeclaration(s) || !ts.isStringLiteral(s.moduleSpecifier) || s.moduleSpecifier.text !== 'liquid') continue
    const named = s.importClause?.namedBindings
    if (named && ts.isNamedImports(named)) for (const e of named.elements) if ((e.propertyName ?? e.name).text === 'call') names.add(e.name.text)
  }
  const found = new Set<string>()
  const visit = (n: ts.Node): void => {
    const to = ts.isCallExpression(n) && ts.isIdentifier(n.expression) && names.has(n.expression.text) ? n.arguments[0] : undefined
    if (to && ts.isStringLiteralLike(to) && !to.text.startsWith('liquid.')) found.add(to.text)
    ts.forEachChild(n, visit)
  }
  if (names.size) visit(src)
  return [...found]
}
