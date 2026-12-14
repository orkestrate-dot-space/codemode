# Publishing the Codemode CLI

Run from the Codemode repository root on Linux x64 with stable Rust, Zig, LLVM ar, MinGW-w64 GCC, Python 3, Node and npm installed. The cross-build here uses Zig 0.17.1 and Rust 1.99. The notices generator uses the installed MinGW license location on Arch Linux. Match npm/package.json to the released Cargo version. Keep the example client pin in npm/README.md current.

```bash
targets=(x86_64-unknown-linux-musl aarch64-unknown-linux-musl x86_64-apple-darwin aarch64-apple-darwin x86_64-pc-windows-gnu)
rustup target add "${targets[@]}"
bash npm/build.sh "${targets[@]}"
python3 npm/notices.py
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cd npm
npm pack
npm test
```

The pack step checks the five binary formats and compares them with the Cargo outputs. The test uses an isolated loopback registry and a new npx cache. It tests only the current platform. For a native smoke test elsewhere, use the same archive with `npm install --ignore-scripts ./orkestrate-codemode-0.3.3.tgz` in an empty directory, then `npx --offline @orkestrate/codemode --demo search math`.

Publish the exact archive that passed the checks. This replaces the TypeScript release on the latest tag.

```bash
npm login --auth-type=web --registry=https://registry.npmjs.org/
npm whoami --registry=https://registry.npmjs.org/
npm publish ./orkestrate-codemode-0.3.3.tgz --access public --tag latest --registry=https://registry.npmjs.org/
npm view @orkestrate/codemode version
npx --yes @orkestrate/codemode@latest --version
```
