// Serve the packed tarball to a clean npx client over loopback.
const { execFileSync, execFile } = require('node:child_process');
const run = require('node:util').promisify(execFile);
const { createServer } = require('node:http');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const { join } = require('node:path');
const assert = require('node:assert/strict');
const {name, version} = require('./package.json');

async function main() {
  const cwd = fs.mkdtempSync(join(require('node:os').tmpdir(), 'npx-codemode-'));
  const tarball = fs.readFileSync(`orkestrate-codemode-${version}.tgz`);
  const meta = JSON.parse(execFileSync('tar',['xzOf','-', 'package/package.json'],{input:tarball}));
  assert.equal(meta.name,name);
  assert.equal(meta.version,version);
  const server = createServer((req,res) => {
    if (req.url === '/package.tgz') return res.end(tarball);
    if (decodeURIComponent(req.url) !== '/' + name) return res.writeHead(404).end();
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({name, 'dist-tags':{latest:version},versions:{[version]:meta}}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const registry = 'http://127.0.0.1:' + server.address().port + '/';
  meta.dist = {tarball:registry+'package.tgz',integrity:'sha512-'+createHash('sha512').update(tarball).digest('base64')};
  const env = {PATH:process.env.PATH, HOME:cwd, npm_config_registry:registry,
    npm_config_cache:join(cwd,'cache'), npm_config_yes:'true', npm_config_ignore_scripts:'true',
    npm_config_fetch_retries:'0', npm_config_audit:'false', npm_config_update_notifier:'false'};
  function npx(args,input='') {
    const task = run('npx',[name,...args],{cwd,env,timeout:45000});
    task.child.stdin.end(input);
    return task.then(({stdout})=>stdout.trim());
  }
  try {
    assert.match(await npx([]), /Try the built-in demo/);
    assert.equal(await npx(['--version']), 'codemode '+version);
    assert.match(await npx(['--help']), /Usage: codemode/);
    assert.equal(JSON.parse(await npx(['search'])).tools.length, 0);
    assert.equal(JSON.parse(await npx(['--demo','search','math'])).tools[0].name,'math_add');
    const code = 'return await tools.call("math_add", {a: 2, b: 3});';
    assert.equal(JSON.parse(await npx(['--demo','execute',code])).value.result,5);
    assert.equal(JSON.parse(await npx(['--demo','execute','-'],code)).value.result,5);
    await assert.rejects(npx(['bad-command']), e=> e.code === 1);
    const msg = JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list',params:{}})+'\n';
    const reply = JSON.parse(await npx(['mcp'],msg));
    assert.deepEqual(reply.result.tools.map(t=>t.name).sort(),['execute','search']);
    await npx(['plugin','install','discover/ts-compact']);
    assert.match(await npx(['plugin','list']),/ts-compact/);
    console.log('Passed clean npx, help, version, search, execute, stdin, exit status, MCP and Plugins');
  } finally {
    server.close();
    fs.rmSync(cwd,{recursive:true,force:true});
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});
