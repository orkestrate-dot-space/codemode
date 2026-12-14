#!/usr/bin/env node
'use strict';
const { spawn } = require('node:child_process');
const { join } = require('node:path');
const { version } = require('./package.json');

const platform = process.platform + '-' + process.arch;
if (!['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64', 'win32-x64'].includes(platform)) {
  console.error('Codemode has no prebuilt binary for ' + platform +
    '. See https://github.com/orkestrate-dot-space/codemode#readme for Cargo installation.');
  process.exit(1);
}

const args = process.argv.slice(2);
if (!args.length) {
  console.log(`Codemode v${version} — search and execute MCP tools

Try the built-in demo
  npx @orkestrate/codemode --demo search math
  npx @orkestrate/codemode --demo execute "return 2 + 3"

Connect your tools
  npx @orkestrate/codemode import <client-config.json>
  npx @orkestrate/codemode search
  npx @orkestrate/codemode mcp

Run these from the same directory or pass --state-dir <path>.
For all commands run npx @orkestrate/codemode --help`);
} else {
  const exe = process.platform === 'win32' ? 'codemode.exe' : 'codemode';
  const file = join(__dirname, 'prebuilt', platform, exe);
  const child = spawn(file, args, { stdio: 'inherit' });
  child.on('error', err => {
    console.error('Could not start Codemode for ' + platform + ': ' + err.message);
    process.exitCode = 1;
  });
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const handlers = signals.map(signal => () => child.kill(signal));
  signals.forEach((signal, i) => process.on(signal, handlers[i]));
  child.once('exit', (code, signal) => {
    signals.forEach((sig, i) => process.off(sig, handlers[i]));
    if (signal) process.kill(process.pid, signal);
    else process.exitCode = code;
  });
}
