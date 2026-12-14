"""Rebuild bundled third-party notices from the Cargo lock and local toolchains."""
import json
import subprocess
from pathlib import Path
from urllib.request import urlopen

def run(*args):
    return subprocess.check_output(args, text=True).strip()

packages = json.loads(run('cargo', 'metadata', '--locked', '--format-version', '1'))['packages']
paths = {p['name']: Path(p['manifest_path']).parent for p in packages}
texts = {}

def add(label, body):
    texts.setdefault(body.strip(), set()).add(label)

for package in packages:
    name = package['name']
    if name in ('codemode', 'r-efi'):
        continue
    folder = Path(package['manifest_path']).parent
    if name.startswith('clay-'):
        folder = folder.parent.parent
    if name.startswith('jsonschema-'):
        folder = paths['jsonschema']
    if name.startswith('rquickjs-'):
        folder = paths['rquickjs']
    label = f"{name} {package['version']}"
    if name in ('uuid-simd', 'vsimd'):
        rev = json.loads((folder / '.cargo_vcs_info.json').read_text())['git']['sha1']
        add(label, urlopen(f'https://raw.githubusercontent.com/Nugine/simd/{rev}/LICENSE', timeout=20).read().decode())
        continue
    files = [f for f in folder.iterdir() if f.is_file() and f.name.lower().startswith(('license', 'notice', 'copyright'))]
    if not files:
        raise ValueError(label)
    for file in sorted(files):
        add(label, file.read_text())

add('QuickJS', (paths['rquickjs-sys'] / 'quickjs/LICENSE').read_text())
add('MinGW-w64 runtime', Path('/usr/share/licenses/mingw-w64-crt/COPYING.MinGW-w64-runtime.txt').read_text())
zig = Path(run('which', 'zig')).resolve().parent
add('musl', (zig / 'lib/libc/musl/COPYRIGHT').read_text())
rust = Path(run('rustc','--print','sysroot')) / 'share/doc/rust/licenses'
for file in ('MIT.txt', 'Apache-2.0.txt', 'LLVM-exception.txt'):
    add('Rust standard library and compiler runtime', (rust / file).read_text())
Path('npm/THIRD-PARTY.txt').write_text('\n\n'.join(', '.join(sorted(names)) + '\n\n' + text for text, names in texts.items()) + '\n')
