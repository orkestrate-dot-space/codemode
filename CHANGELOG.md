# Codemode changes

## 0.3.3

- Add `compatibility export` and `compatibility report <target.json> [--json]` for read-only upgrade checks, with a runnable discovery migration example.
- Add Slot versions, package digest pins and host-owned behavioral tests. Both Clay dependencies are pinned to v0.1.0.
- Bump `discover/ts-compact` to 0.2.0 for the output change. The four other starters move to 0.1.1 for their contract metadata.
- Apply Plugin installs, removals and resets to running stdio sessions at the next tool call. Retain the complete working stack if a candidate fails.
- Bundle all five indexed starter packages for offline installation.
- Add a shareable discovery example and tests for live composition and recovery.
- Compact discovery now returns a generic object schema with the typed signature in the description. Clients that consume full JSON Schema should keep default discovery.

## 0.3.2

The existing release tag pins Clay v0.0.2. Its compact discovery Plugin retains the original schema.
