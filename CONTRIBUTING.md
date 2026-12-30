# Contributing

You need [Liquid](https://github.com/orkestrate-dot-space/liquid) 0.4.0 or newer, [Bun](https://bun.sh) and Git, on Linux or Mac.

```sh
git clone https://github.com/orkestrate-dot-space/codemode
cd codemode
bun test
```

The tests take about 20 seconds. They run on a copy of codemode with a home folder of its own, so they leave alone what you have
connected.

- [AGENTS.md](AGENTS.md) says which file to change for what.
- Keep each change small and about one thing. Add a test that fails without it.
- If you change something people see, update `README.md` too.
- `plugins/liquid/typescript` and `plugins/liquid/pipes` come from
  [liquid-plugins](https://github.com/orkestrate-dot-space/liquid-plugins). Change them there.
