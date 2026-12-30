// TypeScript builder: the functions a plugin exports from index.ts or server.ts are its tools. Bun runs the source, so nothing is built.
// Speaks JSON-RPC 2.0 (protocolVersion 2) and exposes the internal `typescript.prepare` tool.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { posix } from 'node:path'
import { callsOf, toolsOf, type Tool } from './read.ts'

/** Files have the same names on every system, and Windows takes / too. */
const { join } = posix

/** Exports of index.ts / server.ts that Liquid calls itself. */
const HOOKS = ['health', 'start', 'convert', 'before', 'after']

interface Asked { dir: string, program: string, pluginPath?: string, plugins?: string[] }

function entryOf(dir: string, folder: string): string {
  for (const name of ['index.ts', 'server.ts']) {
    const file = `${folder}/${name}`
    if (existsSync(join(dir, file))) return file
  }
  throw new Error(`${folder}/index.ts (or server.ts) is missing: a plugin's tools are the functions it exports`)
}

function prepare({ dir, program, pluginPath, plugins }: Asked): object {
  const list = plugins?.length ? plugins : [program]
  const tools: Tool[] = []
  const calls = new Set<string>()
  const main = ["import { run as _liquid_run } from 'liquid/run'"]
  const entries: string[] = []
  const folders: string[] = []
  const entryFiles: string[] = []

  for (const [i, p] of list.entries()) {
    const folder = list.length === 1 && pluginPath ? pluginPath : `plugins/${p}`
    folders.push(folder)
    const file = entryOf(dir, folder)
    entryFiles.push(file)
    const text = readFileSync(join(dir, file), 'utf8')
    // `on` is a tool like any other, unless the plugin says that it joins in on something with it.
    const about = join(dir, folder, 'plugin.json')
    const on = existsSync(about) && JSON.parse(readFileSync(about, 'utf8')).joins?.on !== undefined
    tools.push(...toolsOf(text, file, p, on ? [...HOOKS, 'on'] : HOOKS))
    for (const c of callsOf(text, file)) calls.add(c)
    main.push(`import * as _p_${i} from ${JSON.stringify(`../${file}`)}`)
    entries.push(`${JSON.stringify(p)}: _p_${i}`)
  }

  main.push(`await _liquid_run({ ${entries.join(', ')} }, ${JSON.stringify(tools)}, ${JSON.stringify([...calls])})`)
  const kit = join(dir, 'node_modules', 'liquid')
  mkdirSync(kit, { recursive: true })
  mkdirSync(join(dir, '.liquid'), { recursive: true })
  for (const f of ['package.json', 'index.ts', 'run.ts']) copyFileSync(join('kit', f), join(kit, f))
  writeFileSync(join(dir, '.liquid', `${program}.ts`), main.join('\n') + '\n')

  const packages = ['package.json', 'bun.lock'].filter((f) => existsSync(join(dir, f)))
  const wants = packages.length > 0 && Object.keys(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).dependencies ?? {}).length > 0
  const shared = ['lib', 'tsconfig.json'].filter((f) => existsSync(join(dir, f)))
  // A plugin may import from other plugins, so it is made from the files it names.
  const others = reached(dir, entryFiles[0]!)
  // A plugin can bring packages of its own, and so can one whose code it imports.
  const mainFolder = folders[0]!
  const reachedFolders = others
    .map((f) => /^(plugins\/.+)\/[^/]+$/.exec(f)?.[1])
    .filter((f): f is string => f !== undefined)
  const bring = [...new Set([mainFolder, ...reachedFolders])]
    .filter((f) => existsSync(join(dir, f, 'package.json')))
  const install = [...(wants ? ['.'] : []), ...bring]
  if (install.length) writeFileSync(join(dir, '.liquid', 'packages.js'), PACKAGES)

  return {
    ...(install.length ? { build: ['bun', '.liquid/packages.js', ...install] } : {}),
    run: ['bun', `.liquid/${program}.ts`],
    keep: ['plugins', '.liquid', 'node_modules', ...shared, ...packages],
    // Also those that are not there, so that adding one is noticed.
    uses: [...folders, 'lib', 'tsconfig.json', 'package.json', 'bun.lock', ...others, ...bring.flatMap((f) => [`${f}/package.json`, `${f}/bun.lock`])],
  }
}

/** Gets the packages of each folder it is given. `bun install` clears what it does not know, so Liquid's module is put back. */
const PACKAGES = `import { cpSync, existsSync } from 'node:fs'
cpSync('node_modules/liquid', '.liquid/kit', { recursive: true })
for (const at of process.argv.slice(2)) {
  const { exitCode } = Bun.spawnSync([process.execPath, 'install', ...(existsSync(at + '/bun.lock') ? ['--frozen-lockfile'] : [])], { cwd: at, stdout: 'inherit', stderr: 'inherit' })
  if (exitCode !== 0) process.exit(exitCode ?? 1)
}
cpSync('.liquid/kit', 'node_modules/liquid', { recursive: true })
`

/** The files of other plugins that a file imports, directly or not. */
function reached(dir: string, from: string): string[] {
  const found = new Set<string>()
  const scan = { ts: new Bun.Transpiler({ loader: 'ts' }), tsx: new Bun.Transpiler({ loader: 'tsx' }) }
  const visit = (file: string): void => {
    if (found.has(file) || !existsSync(join(dir, file))) return
    found.add(file)
    if (!/\.[cm]?[jt]sx?$/.test(file)) return      // such as a page or a picture
    for (const { path } of scan[file.endsWith('x') ? 'tsx' : 'ts'].scanImports(readFileSync(join(dir, file), 'utf8'))) {
      if (path.startsWith('.')) visit(join(file, '..', path))
    }
  }
  visit(from)
  return [...found]
}

const send = (m: object, cb?: () => void): void => {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n', cb)
}

const CAPABILITIES = {
  protocolVersion: 2,
  capabilities: {
    tools: [{
      name: 'typescript.prepare',
      description: 'Prepare a TypeScript plugin to run',
      internal: true,
      input: {
        type: 'object',
        properties: {
          dir: { type: 'string' },
          program: { type: 'string' },
          pluginPath: { type: 'string' },
          plugins: { type: 'array', items: { type: 'string' } },
        },
        required: ['dir', 'program'],
      },
    }],
  },
}

const decoder = new TextDecoder()
let rest = ''
for await (const chunk of process.stdin) {
  const parts = (rest + decoder.decode(chunk as Uint8Array, { stream: true })).split('\n')
  rest = parts.pop()!
  for (const line of parts) {
    if (!line.trim()) continue
    let m: any
    try { m = JSON.parse(line) } catch { continue }
    const method = m?.method
    const params = m?.params ?? {}
    if (method === 'initialize') {
      send({ id: m.id, result: CAPABILITIES })
    } else if (method === 'lifecycle/activate') {
      send({ id: m.id, result: {} })
    } else if (method === 'shutdown') {
      send({ id: m.id, result: {} }, () => process.exit(0))
    } else if (method === 'tools/call') {
      const name = String(params.name ?? '')
      if (name === 'typescript.prepare' || name === 'prepare') {
        try {
          send({ id: m.id, result: { value: prepare(params.arguments ?? {}) } })
        } catch (e) {
          send({ id: m.id, error: { code: -32603, message: e instanceof Error ? e.message : String(e) } })
        }
      } else {
        send({ id: m.id, error: { code: -32601, message: `unknown tool: ${name}` } })
      }
    } else if (m?.id !== undefined) {
      send({ id: m.id, error: { code: -32601, message: `unknown method: ${method}` } })
    }
  }
}
process.exit(0)
