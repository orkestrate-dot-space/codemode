// Run before packing. Reject missing, stale and mislabeled artifacts.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const { execFileSync } = require('node:child_process');
const { version } = require('./package.json');
const platforms = {
  'linux-x64': ['x86_64-unknown-linux-musl', /ELF .*x86-64.*static/],
  'linux-arm64': ['aarch64-unknown-linux-musl', /ELF .*aarch64.*static/],
  'darwin-arm64': ['aarch64-apple-darwin', /Mach-O .*arm64/],
  'darwin-x64': ['x86_64-apple-darwin', /Mach-O .*x86_64/],
  'win32-x64': ['x86_64-pc-windows-gnu', /PE32\+ .*x86-64/],
};
assert.equal(fs.readFileSync('../Cargo.toml','utf8').match(/^version = "(.+)"$/m)[1], version);
assert.deepEqual(fs.readdirSync('prebuilt').sort(), Object.keys(platforms).sort());
assert(fs.statSync('THIRD-PARTY.txt').size > 0);
for (const [platform, [target, pattern]] of Object.entries(platforms)) {
  const bin = platform.startsWith('win32') ? 'codemode.exe' : 'codemode';
  const file = join('prebuilt', platform, bin);
  assert.deepEqual(fs.readdirSync(join('prebuilt', platform)), [bin]);
  fs.accessSync(file, fs.constants.X_OK);
  assert.match(execFileSync('file', ['-b', file], {encoding:'utf8'}), pattern);
  const bytes = fs.readFileSync(file);
  assert(bytes.includes(version), 'version missing in ' + file);
  assert(bytes.equals(fs.readFileSync(join('..','target',target,'release',bin))), 'rebuild ' + file);
}
