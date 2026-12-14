#!/bin/sh
# Run from anywhere in this checkout. No existing installation is used.
set -eu
cd "$(dirname "$0")/../.."
cargo build --locked --quiet --bin codemode
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cm() {
    "${CARGO_TARGET_DIR:-target}/debug/codemode" --state-dir "$work/state" --demo "$@"
}
for plugin in plugins/discover/ts-compact examples/discover/aliases plugins/policy/read-only; do
    cm plugin install "$plugin" >/dev/null
done
cm compatibility export > "$work/current.json"
python3 - "$work/current.json" > "$work/candidate.json" <<'PY'
import json, sys
with open(sys.argv[1]) as source:
    host = json.load(source)
host["version"] = "0.4.0"
discover = host["slots"]["discover"]
discover["contract_version"] = "2.0.0"
discover["input_schema"]["properties"]["server"] = {"type": "string"}
json.dump(host, sys.stdout)
PY
cm compatibility report "$work/candidate.json" "$@"
