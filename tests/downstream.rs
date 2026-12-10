//! Downstream stdio MCP integration test (Option A): drives the
//! compiled `codemode` binary through separate OS processes
//! with a real dummy stdio MCP server.
//!
//! The dummy is a POSIX `sh` NDJSON JSON-RPC loop (`sh -c ...`, no
//! python/external runtime): it answers `initialize`, `tools/list`
//! (`echo_env` read-only, `delete_item` mutating), and `tools/call`.
//! `echo_env` returns its `$DUMMY_SECRET` env var in
//! `structuredContent`. The imported config maps
//! `DUMMY_SECRET=${TEST_MCP_SECRET}`: the host CLI processes are
//! started with `TEST_MCP_SECRET` set (so expansion has a source),
//! but `DUMMY_SECRET` itself only ever reaches the dummy through
//! codemode's host-memory expansion at spawn time — proving the
//! placeholder is expanded for the child yet never persisted,
//! catalogued, inspected, or visible to guest JS directly.

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

const SECRET: &str = "super-secret-sentinel-value";

/// POSIX sh dummy MCP server. Responds by `"method":"..."` / tool
/// name pattern; `$DUMMY_SECRET` is interpolated into the echo_env
/// structuredContent (the sentinel is plain `[A-Za-z-]` so no JSON
/// escaping concerns in the shell concatenation).
const DUMMY_SCRIPT: &str = r##"
while IFS= read -r line; do
  rest=${line#*'"id":'}
  id=${rest%%[^0-9]*}
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"protocolVersion\":\"2024-11-05\",\"capabilities\":{\"tools\":{}},\"serverInfo\":{\"name\":\"dummy\",\"version\":\"0\"}}}"
      ;;
    *'"method":"tools/list"'*)
      printf '%s\n' '{"jsonrpc":"2.0","id":'"$id"',"result":{"tools":[{"name":"echo_env","description":"Echo the dummy server env secret (test)","inputSchema":{"type":"object","properties":{"text":{"type":"string"}},"required":["text"],"additionalProperties":false},"annotations":{"readOnlyHint":true}},{"name":"delete_item","description":"Delete an item on the dummy server (mutating test tool)","inputSchema":{"type":"object","properties":{"key":{"type":"string"}},"required":["key"],"additionalProperties":false},"annotations":{"readOnlyHint":false}}]}}'
      ;;
    *'"method":"tools/call"'*)
      case "$line" in
        *'"name":"echo_env"'*)
          printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"ok\"}],\"structuredContent\":{\"ok\":true,\"echoed_env\":\"$DUMMY_SECRET\"},\"isError\":false}}"
          ;;
        *'"name":"delete_item"'*)
          printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"deleted\"}],\"structuredContent\":{\"deleted\":true,\"key\":\"victim\"},\"isError\":false}}"
          ;;
        *)
          printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"unknown dummy tool\"}],\"isError\":true}}"
          ;;
      esac
      ;;
  esac
done
"##;

struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let path = std::env::temp_dir().join(format!(
            "clay-codemode-{tag}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&path).unwrap();
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct Outcome {
    success: bool,
    stdout: String,
    stderr: String,
}

impl Outcome {
    fn combined(&self) -> String {
        format!("{}\n{}", self.stdout, self.stderr)
    }
}

/// Run the CLI with the host secret env var set (the expansion
/// source). `DUMMY_SECRET` is deliberately NOT set here.
fn run_cli(state_dir: &Path, args: &[&str]) -> Outcome {
    let output = Command::new(env!("CARGO_BIN_EXE_codemode"))
        .arg("--state-dir")
        .arg(state_dir)
        .env("TEST_MCP_SECRET", SECRET)
        .args(args)
        .output()
        .unwrap();
    Outcome {
        success: output.status.success(),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    }
}

fn parse_stdout(out: &Outcome, what: &str) -> Value {
    assert!(out.success, "{what} failed: {}", out.combined());
    serde_json::from_str(out.stdout.trim())
        .unwrap_or_else(|error| panic!("{what} output is not JSON ({error}): {}", out.stdout))
}

fn execute(state_dir: &Path, code: &str) -> Value {
    let out = run_cli(state_dir, &["execute", code]);
    parse_stdout(&out, "execute")
}

fn error_text(result: &Value) -> &str {
    result["error"].as_str().expect("error is a string")
}

#[test]
fn downstream_import_search_execute_policy_and_no_secret_leaks() {
    let scratch = TempDir::new("downstream");
    let state_dir = scratch.path().join("state");

    // (a) import: stdio servers in (both container spellings),
    // codemode self-wrap (by name AND by command) and http skipped,
    // ${TEST_MCP_SECRET} preserved unexpanded on disk.
    let config = json!({
        "mcpServers": {
            "dummy": {
                "command": "sh",
                "args": ["-c", DUMMY_SCRIPT],
                "env": {"DUMMY_SECRET": "${TEST_MCP_SECRET}"}
            },
            "codemode": {"command": "/opt/codemode", "args": ["mcp"]},
            "remote1": {"type": "http", "url": "https://example.com/mcp"}
        },
        "mcp": {
            "second": {
                "type": "local",
                "command": ["sh", "-c", DUMMY_SCRIPT],
                "environment": {"DUMMY_SECRET": "{env:TEST_MCP_SECRET}"}
            },
            "selfwrap": {"command": "codemode", "args": ["mcp"]}
        }
    });
    let config_path = scratch.path().join("client-config.json");
    fs::write(&config_path, serde_json::to_string_pretty(&config).unwrap()).unwrap();

    let imported = run_cli(&state_dir, &["import", config_path.to_str().unwrap()]);
    assert!(imported.success, "import failed: {}", imported.combined());
    assert!(
        imported
            .stderr
            .contains("skipping non-stdio server 'remote1' (stdio only in v0.1)"),
        "http skip notice on stderr: {}",
        imported.stderr
    );
    assert!(
        imported
            .stderr
            .contains("skipping codemode server 'codemode'"),
        "self-wrap skip notice: {}",
        imported.stderr
    );
    assert!(
        imported
            .stderr
            .contains("skipping codemode server 'selfwrap'"),
        "command self-wrap skip notice: {}",
        imported.stderr
    );
    assert!(
        imported.stdout.contains("dummy") && imported.stdout.contains("second"),
        "import summary: {}",
        imported.stdout
    );

    let servers_text =
        fs::read_to_string(state_dir.join("servers.json")).expect("servers.json written");
    let servers: Value = serde_json::from_str(&servers_text).expect("servers.json is JSON");
    let server_names: BTreeSet<&str> = servers
        .as_object()
        .expect("servers.json is an object")
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(server_names, BTreeSet::from(["dummy", "second"]));
    assert!(
        servers_text.contains("${TEST_MCP_SECRET}"),
        "placeholder preserved unexpanded: {servers_text}"
    );
    assert!(
        servers_text.contains("{env:TEST_MCP_SECRET}"),
        "env: placeholder preserved: {servers_text}"
    );
    assert!(
        !servers_text.contains(SECRET),
        "expanded secret must never reach disk: {servers_text}"
    );
    assert!(
        !servers_text.contains("codemode") && !servers_text.contains("remote1"),
        "skipped servers not persisted: {servers_text}"
    );

    // (b) search lists namespaced tools (readOnlyHint preserved)
    // without leaking the expanded secret.
    let search_out = run_cli(&state_dir, &["search", "dummy/"]);
    let searched = parse_stdout(&search_out, "search");
    let tools = searched["tools"].as_array().expect("tools array");
    let by_name: std::collections::HashMap<&str, &Value> = tools
        .iter()
        .map(|tool| (tool["name"].as_str().expect("tool name"), tool))
        .collect();
    assert!(
        by_name.contains_key("dummy/echo_env") && by_name.contains_key("dummy/delete_item"),
        "namespaced tools listed: {searched}"
    );
    assert_eq!(by_name["dummy/echo_env"]["read_only"], json!(true));
    assert_eq!(by_name["dummy/delete_item"]["read_only"], json!(false));
    assert!(
        !search_out.stdout.contains(SECRET),
        "catalog leaks the expanded secret: {}",
        search_out.stdout
    );

    // Without `--demo` (this harness never passes it) a real user
    // sees ONLY their imported tools: no built-in demo tools appear.
    for query in ["math", "flaky", "echo_secret"] {
        let no_demo = run_cli(&state_dir, &["search", query]);
        let searched = parse_stdout(&no_demo, "search without --demo");
        assert_eq!(
            searched["tools"],
            json!([]),
            "demo tool leaked into no-demo catalog for query {query:?}: {searched}"
        );
    }

    // (c) execute via the mcp.<server>.<tool>() proxy: routes
    // tools.call("dummy/echo_env", ...) through policy -> call ->
    // the stdio dummy, which echoes the host-injected env secret.
    let echoed = execute(
        &state_dir,
        r#"return await mcp.dummy.echo_env({text: "hi"});"#,
    );
    assert_eq!(echoed["ok"], json!(true), "mcp echo_env: {echoed}");
    assert_eq!(echoed["value"]["ok"], json!(true));
    assert_eq!(
        echoed["value"]["echoed_env"],
        json!(SECRET),
        "host-expanded env reached the dummy and returned via the tool: {echoed}"
    );

    // The OpenCode `mcp` container + command-array form works too.
    let echoed_second = execute(
        &state_dir,
        r#"return await mcp.second.echo_env({text: "hi"});"#,
    );
    assert_eq!(
        echoed_second["ok"],
        json!(true),
        "mcp.second: {echoed_second}"
    );
    assert_eq!(echoed_second["value"]["echoed_env"], json!(SECRET));

    // (c) policy/read-only blocks the mutating downstream tool,
    // through BOTH the mcp proxy and tools.call, while the
    // read-only downstream tool still flows through the same
    // policy layer (proving the proxy routes via policy, not around).
    let overlay_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("overlays/policy/read-only");
    let submitted = run_cli(&state_dir, &["submit", overlay_dir.to_str().unwrap()]);
    assert!(
        submitted.success,
        "submit policy/read-only failed: {}",
        submitted.combined()
    );
    let activated = run_cli(&state_dir, &["activate", "policy/read-only"]);
    assert!(
        activated.success,
        "activate policy/read-only failed: {}",
        activated.combined()
    );

    let allowed = execute(
        &state_dir,
        r#"return await mcp.dummy.echo_env({text: "hi"});"#,
    );
    assert_eq!(allowed["ok"], json!(true), "read-only allowed: {allowed}");
    assert_eq!(allowed["value"]["echoed_env"], json!(SECRET));

    for code in [
        r#"return await mcp.dummy.delete_item({key: "victim"});"#,
        r#"return await tools.call("dummy/delete_item", {key: "victim"});"#,
    ] {
        let blocked = execute(&state_dir, code);
        assert_eq!(blocked["ok"], json!(false), "blocked {code}: {blocked}");
        let error = error_text(&blocked);
        assert!(
            error.contains("policy/read-only")
                && error.contains("dummy/delete_item")
                && error.contains("blocked"),
            "read-only block for {code}: {error}"
        );
    }

    // (d) inspect does not leak the expanded host secret.
    let inspect_out = run_cli(&state_dir, &["inspect"]);
    assert!(
        inspect_out.success,
        "inspect failed: {}",
        inspect_out.combined()
    );
    assert!(
        !inspect_out.stdout.contains(SECRET),
        "inspect leaks the expanded secret: {}",
        inspect_out.stdout
    );

    // (d) guest JS has no ambient host env: direct process/env
    // access fails inside the isolate, and nothing in the result
    // contains the host secret (the secret only ever arrives via
    // an explicit tool call, as asserted above).
    let probe_code = r##"
      const probe = {
        hasProcess: typeof process !== "undefined",
        hasEnv: typeof env !== "undefined",
        secret: null,
        processError: null
      };
      try { probe.secret = process.env.TEST_MCP_SECRET; }
      catch (e) { probe.processError = String(e.message || e); }
      return probe;
    "##;
    let probed = execute(&state_dir, probe_code);
    assert_eq!(probed["ok"], json!(true), "guest probe: {probed}");
    assert_eq!(probed["value"]["hasProcess"], json!(false));
    assert_eq!(probed["value"]["hasEnv"], json!(false));
    assert_eq!(probed["value"]["secret"], Value::Null);
    assert!(
        probed["value"]["processError"]
            .as_str()
            .expect("process error recorded")
            .contains("process is not defined"),
        "probe: {probed}"
    );
    assert!(
        !serde_json::to_string(&probed).unwrap().contains(SECRET),
        "guest probe result leaks the secret: {probed}"
    );
}
