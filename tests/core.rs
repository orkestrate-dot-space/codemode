//! Codemode v0.1 core integration tests: `search` + `execute` with
//! concurrent `tools.call`s, ambient-authority denial inside
//! `run_script`, policy non-bypass (including the grants-empty
//! `shape` slot and a `policy` overlay that blocks a tool), custom
//! tool registration, CLI smoke, and the stdio MCP round-trip.

use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{channel, Receiver};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use clay_core::{
    CapabilityGrant, EffectName, Module, Overlay, OverlayManifest, OverlayName, Version,
};
use codemode::{base, effects, state};
use serde_json::{json, Value};

/// Unique temp directory, removed on drop.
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

async fn builtin_runtime() -> std::sync::Arc<clay_core::Runtime> {
    state::build_in_memory_runtime(effects::builtin_registry())
        .await
        .expect("runtime builds")
}

async fn discover(runtime: &clay_core::Runtime, query: &str) -> Value {
    runtime
        .invoke(&base::discover_id(), json!({"query": query}))
        .await
        .expect("discover invoke succeeds")
}

async fn execute(runtime: &clay_core::Runtime, code: &str) -> Value {
    runtime
        .invoke(&base::execute_id(), json!({"language": "js", "code": code}))
        .await
        .expect("execute invoke succeeds (guest failures are in the envelope)")
}

fn tool_names(discover_result: &Value) -> Vec<String> {
    discover_result["tools"]
        .as_array()
        .expect("tools is an array")
        .iter()
        .map(|tool| tool["name"].as_str().expect("tool name").to_string())
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn search_and_execute_with_concurrent_tools() {
    let runtime = builtin_runtime().await;

    // search: substring matching over name/description; empty = all.
    assert_eq!(
        tool_names(&discover(&runtime, "kv").await),
        ["kv_get", "kv_put"]
    );
    assert_eq!(tool_names(&discover(&runtime, "math").await), ["math_add"]);
    let all = discover(&runtime, "").await;
    assert_eq!(
        tool_names(&all),
        [
            "delete_item",
            "echo_secret",
            "flaky_ping",
            "kv_get",
            "kv_put",
            "math_add"
        ]
    );
    let math = &all["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|tool| tool["name"] == "math_add")
        .expect("math_add descriptor");
    assert_eq!(math["read_only"], json!(true));
    assert!(math["description"]
        .as_str()
        .unwrap()
        .contains("Add two numbers"));
    assert_eq!(math["input_schema"]["type"], json!("object"));

    // execute: Promise.all fan-out over multiple tools in one script.
    let script = r##"
      await tools.call("kv_put", {key: "greeting", value: "hello"});
      const results = await Promise.all([
        tools.call("math_add", {a: 2, b: 3}),
        tools.call("kv_get", {key: "greeting"}),
        tools.call("math_add", {a: 10, b: 5}),
      ]);
      console.log("done", results.length);
      return results;
    "##;
    let result = execute(&runtime, script).await;
    assert_eq!(result["ok"], json!(true), "script result: {result}");
    assert_eq!(result["error"], Value::Null);
    assert_eq!(result["value"][0]["result"], json!(5));
    assert_eq!(result["value"][1], json!("hello"));
    assert_eq!(result["value"][2]["result"], json!(15));
    assert_eq!(result["logs"], json!(["done 3"]));
    assert_eq!(result["stats"]["tool_calls"], json!(4));
    assert!(
        result["stats"]["duration_ms"].as_u64().is_some(),
        "duration_ms is a number: {result}"
    );
    // The envelope has exactly the ScriptResult keys (shape passed it through).
    let keys: Vec<&str> = result
        .as_object()
        .expect("envelope is an object")
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(keys, ["error", "logs", "ok", "stats", "value"]);

    // Tool failures reject the guest promise and are catchable inside.
    let flaky_script = r##"
      let firstError = null;
      try { await tools.call("flaky_ping", {}); } catch (e) { firstError = String(e.message || e); }
      const second = await tools.call("flaky_ping", {});
      return {firstError: firstError, second: second};
    "##;
    let flaky = execute(&runtime, flaky_script).await;
    assert_eq!(flaky["ok"], json!(true), "flaky script: {flaky}");
    assert!(
        flaky["value"]["firstError"]
            .as_str()
            .unwrap()
            .contains("transient"),
        "first flaky error propagates: {flaky}"
    );
    assert_eq!(flaky["value"]["second"]["pong"], json!(true));
    assert_eq!(flaky["value"]["second"]["attempts"], json!(2));

    // Unsupported languages are rejected in the envelope, not thrown.
    let python = runtime
        .invoke(
            &base::execute_id(),
            json!({"language": "python", "code": "return 1;"}),
        )
        .await
        .expect("execute invoke succeeds");
    assert_eq!(python["ok"], json!(false));
    assert_eq!(python["value"], Value::Null);
    assert!(
        python["error"]
            .as_str()
            .unwrap()
            .contains("unsupported language 'python'"),
        "unsupported language error: {python}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn custom_tool_registration_is_searchable_and_callable() {
    let registry = effects::builtin_registry();
    registry
        .register_fn(
            effects::ToolDescriptor {
                name: "shout".to_string(),
                description: "Shout the supplied text in uppercase".to_string(),
                input_schema: json!({
                    "type": "object",
                    "properties": {"text": {"type": "string"}},
                    "required": ["text"],
                    "additionalProperties": false
                }),
                read_only: true,
            },
            |args: Value| {
                let text = args
                    .get("text")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "shout: input.text must be a string".to_string())?;
                Ok(json!({"text": text.to_uppercase()}))
            },
        )
        .expect("custom tool registers");

    let runtime = state::build_in_memory_runtime(registry)
        .await
        .expect("runtime builds");
    assert_eq!(tool_names(&discover(&runtime, "shout").await), ["shout"]);
    let result = execute(
        &runtime,
        r#"return await tools.call("shout", {text: "hi there"});"#,
    )
    .await;
    assert_eq!(result["ok"], json!(true), "shout script: {result}");
    assert_eq!(result["value"]["text"], json!("HI THERE"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ambient_authority_is_denied_inside_run_script() {
    let runtime = builtin_runtime().await;
    let cases: &[(&str, &str)] = &[
        ("return eval(\"1+1\");", "eval is not defined"),
        (
            "return Function(\"return 1\")();",
            "Function is not defined",
        ),
        ("return require(\"fs\");", "require is not defined"),
        (
            "return await fetch(\"https://example.com\");",
            "fetch is not defined",
        ),
        ("return process.env;", "process is not defined"),
        ("import \"fs\"; return 1;", "guest load failed"),
        (
            "return await import(\"fs\");",
            "not a module in the composed stack",
        ),
    ];
    for (code, expected) in cases {
        let result = execute(&runtime, code).await;
        assert_eq!(result["ok"], json!(false), "code {code:?}: {result}");
        assert_eq!(result["value"], Value::Null, "code {code:?}: {result}");
        let error = result["error"].as_str().expect("error is a string");
        assert!(
            error.contains(expected),
            "code {code:?}: expected error containing {expected:?}, got {error:?}"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn guest_cannot_bypass_policy() {
    let runtime = builtin_runtime().await;

    // Unregistered ("ungranted") tools fail through policy → call.
    let blocked = execute(&runtime, r#"return await tools.call("secret_admin", {});"#).await;
    assert_eq!(blocked["ok"], json!(false), "blocked script: {blocked}");
    let error = blocked["error"].as_str().unwrap();
    assert!(error.contains("secret_admin"), "error names tool: {error}");
    assert!(error.contains("unknown tool"), "error: {error}");

    // Slot grants: shape holds ∅; each other slot holds exactly its effect.
    let snapshot = runtime.inspect();
    let shape = &snapshot.slots[&base::shape_id()];
    assert!(shape.grants.is_empty(), "shape grants: {:?}", shape.grants);
    assert!(
        shape.effective_grants.is_empty(),
        "shape effective grants: {:?}",
        shape.effective_grants
    );
    let discover = &snapshot.slots[&base::discover_id()];
    assert_eq!(discover.grants.len(), 1);
    assert_eq!(discover.grants[0].effect.as_str(), "catalog");
    let execute_slot = &snapshot.slots[&base::execute_id()];
    assert_eq!(execute_slot.grants.len(), 1);
    assert_eq!(execute_slot.grants[0].effect.as_str(), "run_script");
    let policy = &snapshot.slots[&base::policy_id()];
    assert_eq!(policy.grants.len(), 1);
    assert_eq!(policy.grants[0].effect.as_str(), "call");

    // Admission refuses to lend shape the call/run_script effects.
    for effect in ["call", "run_script"] {
        let overlay = Overlay::new(
            OverlayManifest::builder(
                OverlayName::new(format!("shape/needs-{effect}")).unwrap(),
                Version::new(0, 1, 0),
            )
            .replaces(base::shape_id())
            .required_capabilities(vec![CapabilityGrant::new(
                EffectName::new(effect).unwrap(),
                json!(null),
            )])
            .input_schema(base::script_result_schema())
            .output_schema(base::script_result_schema())
            .build()
            .unwrap(),
            vec![Module::js(
                base::shape_id(),
                "export default function main(input, effects) { return input; }\n",
            )],
        );
        let report = runtime.submit(overlay).await;
        assert!(
            !report.is_admitted(),
            "shape overlay demanding {effect} was admitted"
        );
        let capability_failure = report
            .checks
            .iter()
            .find(|check| matches!(check.kind, clay_core::CheckKind::Capability))
            .expect("capability check ran");
        let reason = capability_failure
            .reason
            .as_deref()
            .expect("failure reason");
        assert!(
            reason.contains(effect) && reason.contains("not granted"),
            "shape/{effect} rejection reason: {reason}"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn policy_overlay_can_block_a_tool() {
    let scratch = TempDir::new("policy-overlay");
    let state_dir = scratch.path().join("state");
    let overlay_dir = scratch.path().join("policy-no-delete");
    fs::create_dir_all(&overlay_dir).unwrap();
    let manifest = json!({
        "name": "policy/no-delete",
        "version": "0.1.0",
        "replaces": "policy",
        "required_capabilities": [{"effect": "call", "constraint": null}],
        "input_schema": base::policy_input_schema(),
        "output_schema": base::policy_output_schema(),
        "tests": []
    });
    fs::write(
        overlay_dir.join("manifest.json"),
        serde_json::to_string_pretty(&manifest).unwrap(),
    )
    .unwrap();
    fs::write(
        overlay_dir.join("policy.js"),
        "export default async function main(input, effects) {\n\
           if (input.tool === \"delete_item\") { throw new Error(\"policy: delete_item is blocked\"); }\n\
           const args = input.args === undefined ? null : input.args;\n\
           return await effects.call({tool: input.tool, args: args});\n\
         }\n",
    )
    .unwrap();

    let runtime = state::build_runtime_with_registry(&state_dir, effects::builtin_registry())
        .await
        .expect("runtime builds");

    let overlay = state::load_overlay_dir(&overlay_dir).expect("overlay dir loads");
    let report = runtime.submit(overlay).await;
    assert!(
        report.is_admitted(),
        "policy overlay admitted: {:?}",
        report.checks
    );
    runtime
        .activate(report.into_admitted().expect("admission token"))
        .await
        .expect("policy overlay activates");

    // Blocked by the overlay policy.
    let blocked = execute(
        &runtime,
        r#"await tools.call("kv_put", {key: "victim", value: 1});
           return await tools.call("delete_item", {key: "victim"});"#,
    )
    .await;
    assert_eq!(blocked["ok"], json!(false), "blocked delete: {blocked}");
    assert!(
        blocked["error"].as_str().unwrap().contains("blocked"),
        "block reason: {blocked}"
    );
    // The policy cause is preserved after exactly one clean prefix:
    // no repetitive `invoke failed:` / `policy invoke …` nesting.
    let blocked_error = blocked["error"].as_str().unwrap();
    assert!(
        blocked_error.starts_with("tool 'delete_item' failed: "),
        "clean tool-failure prefix: {blocked_error}"
    );
    assert!(
        !blocked_error.contains("invoke failed:")
            && !blocked_error.contains("policy invoke for tool"),
        "repetitive invoke prefixes unwrapped: {blocked_error}"
    );

    // Non-blocked tools still work through the same policy overlay.
    let allowed = execute(
        &runtime,
        r#"return await tools.call("kv_get", {key: "victim"});"#,
    )
    .await;
    assert_eq!(allowed["ok"], json!(true), "allowed call: {allowed}");
    assert_eq!(allowed["value"], json!(1));
}

// -- CLI smoke (sync: drives the compiled binary) ----------------------------

struct CliOutcome {
    success: bool,
    stdout: String,
    stderr: String,
}

impl CliOutcome {
    fn combined(&self) -> String {
        format!("{}\n{}", self.stdout, self.stderr)
    }
}

fn run_cli(state_dir: &Path, args: &[&str]) -> CliOutcome {
    let output = Command::new(env!("CARGO_BIN_EXE_codemode"))
        .arg("--state-dir")
        .arg(state_dir)
        .arg("--demo")
        .args(args)
        .output()
        .unwrap();
    CliOutcome {
        success: output.status.success(),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    }
}

/// Like [`run_cli`] but feeds `input` to the child's stdin (for
/// `codemode execute -`).
fn run_cli_stdin(state_dir: &Path, args: &[&str], input: &str) -> CliOutcome {
    let mut child = Command::new(env!("CARGO_BIN_EXE_codemode"))
        .arg("--state-dir")
        .arg(state_dir)
        .arg("--demo")
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .expect("child stdin piped")
        .write_all(input.as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    CliOutcome {
        success: output.status.success(),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    }
}

#[test]
fn cli_search_and_execute() {
    let scratch = TempDir::new("cli");
    let state_dir = scratch.path().join("state");

    let search = run_cli(&state_dir, &["search", "math"]);
    assert!(search.success, "search failed: {}", search.stderr);
    let searched: Value = serde_json::from_str(search.stdout.trim()).expect("search prints JSON");
    assert_eq!(tool_names(&searched), ["math_add"]);

    let execute = run_cli(
        &state_dir,
        &[
            "execute",
            r#"return await tools.call("math_add", {a: 2, b: 3});"#,
        ],
    );
    assert!(execute.success, "execute failed: {}", execute.stderr);
    let executed: Value = serde_json::from_str(execute.stdout.trim()).expect("execute prints JSON");
    assert_eq!(executed["ok"], json!(true));
    assert_eq!(executed["value"]["result"], json!(5));

    // CLI `--lang python` flows through the execute slot (no eager
    // CLI rejection): with no language plugin installed the base
    // run_script rejects it inside the ScriptResult envelope
    // (exit 0, `ok: false`), exactly like `codemode mcp`.
    let lang = run_cli(&state_dir, &["execute", "return 1;", "--lang", "python"]);
    assert!(
        lang.success,
        "execute --lang python must exit 0 with an envelope:\n{}",
        lang.combined()
    );
    let lang_result: Value = serde_json::from_str(lang.stdout.trim()).expect("execute JSON");
    assert_eq!(lang_result["ok"], json!(false), "{lang_result}");
    assert_eq!(lang_result["value"], Value::Null, "{lang_result}");
    assert!(
        lang_result["error"]
            .as_str()
            .unwrap()
            .contains("unsupported language 'python'"),
        "unsupported language named in envelope:\n{lang_result}"
    );

    let listed = run_cli(&state_dir, &["plugin", "list"]);
    assert!(listed.success, "plugin list failed: {}", listed.stderr);
    assert_eq!(listed.stdout.trim(), "(base only)");
}

#[test]
fn cli_polish_frozen_tools_guest_envelope_version_search_and_inspect_pretty() {
    let scratch = TempDir::new("cli-polish");
    let state_dir = scratch.path().join("state");

    // `tools` is frozen in the guest, like `mcp`.
    let frozen = run_cli(&state_dir, &["execute", "return Object.isFrozen(tools);"]);
    assert!(frozen.success, "execute failed: {}", frozen.stderr);
    let frozen_result: Value =
        serde_json::from_str(frozen.stdout.trim()).expect("execute prints JSON");
    assert_eq!(frozen_result["ok"], json!(true));
    assert_eq!(frozen_result["value"], json!(true));

    // A guest compose failure (`clay:prev` is only for extends
    // layers) is returned inside the ScriptResult envelope with
    // exit 0, not as a CLI/execute failure.
    let prev = run_cli(
        &state_dir,
        &["execute", r#"await import("clay:prev"); return 1;"#],
    );
    assert!(
        prev.success,
        "guest clay:prev failure must exit 0 with an envelope: {}",
        prev.combined()
    );
    let prev_result: Value = serde_json::from_str(prev.stdout.trim()).expect("execute prints JSON");
    assert_eq!(
        prev_result["ok"],
        json!(false),
        "prev result: {prev_result}"
    );
    assert_eq!(prev_result["value"], json!(null));
    assert_eq!(prev_result["stats"]["tool_calls"], json!(0));
    let prev_error = prev_result["error"].as_str().expect("error message");
    assert!(
        prev_error.contains("clay:prev"),
        "error names the failed import: {prev_error}"
    );

    // `--version` / `-V` print `codemode 0.3.2` (the crate version).
    let expected_version = format!("codemode {}", env!("CARGO_PKG_VERSION"));
    assert_eq!(expected_version, "codemode 0.3.2");
    for flag in ["--version", "-V"] {
        let out = run_cli(&state_dir, &[flag]);
        assert!(out.success, "{flag} failed: {}", out.combined());
        assert_eq!(out.stdout.trim(), expected_version);
    }

    // `search` with no query defaults to "" and lists all tools.
    let searched = run_cli(&state_dir, &["search"]);
    assert!(
        searched.success,
        "search with no arg failed: {}",
        searched.combined()
    );
    let searched_json: Value =
        serde_json::from_str(searched.stdout.trim()).expect("search prints JSON");
    let names = tool_names(&searched_json);
    assert!(names.contains(&"math_add".to_string()), "tools: {names:?}");
    assert!(names.contains(&"kv_get".to_string()), "tools: {names:?}");

    // `inspect --pretty` prints indented (valid) JSON.
    let inspected = run_cli(&state_dir, &["inspect", "--pretty"]);
    assert!(
        inspected.success,
        "inspect --pretty failed: {}",
        inspected.combined()
    );
    assert!(
        inspected.stdout.contains("\n  \""),
        "inspect --pretty is not indented:\n{}",
        inspected.stdout
    );
    let inspected_json: Value =
        serde_json::from_str(&inspected.stdout).expect("inspect --pretty prints JSON");
    assert!(inspected_json["slots"].is_object());
    assert_eq!(inspected_json["active_overlays"], json!([]));

    // An unpluginned `--lang` flows through the execute slot and
    // the base run_script rejects it in the envelope (exit 0,
    // `ok: false`), in any case and in both `--lang` forms.
    for lang_value in ["python", "Python", "PYTHON"] {
        let lang = run_cli(&state_dir, &["execute", "return 1;", "--lang", lang_value]);
        assert!(
            lang.success,
            "execute --lang {lang_value} must exit 0 with an envelope:\n{}",
            lang.combined()
        );
        let result: Value = serde_json::from_str(lang.stdout.trim()).expect("execute JSON");
        assert_eq!(result["ok"], json!(false), "--lang {lang_value}: {result}");
        assert_eq!(result["value"], Value::Null, "{result}");
        assert!(
            result["error"]
                .as_str()
                .unwrap()
                .contains("unsupported language 'python'"),
            "envelope named ({lang_value}): {result}"
        );
        assert!(
            !lang.combined().contains("v0.1"),
            "stale version wording in error: {}",
            lang.combined()
        );
    }
    // The `--lang=<value>` form behaves the same way.
    let lang_eq = run_cli(&state_dir, &["execute", "return 1;", "--lang=rust"]);
    assert!(
        lang_eq.success,
        "execute --lang=rust must exit 0 with an envelope: {}",
        lang_eq.combined()
    );
    let lang_eq_result: Value = serde_json::from_str(lang_eq.stdout.trim()).expect("execute JSON");
    assert_eq!(lang_eq_result["ok"], json!(false), "{lang_eq_result}");
    assert!(
        lang_eq_result["error"]
            .as_str()
            .unwrap()
            .contains("unsupported language 'rust'"),
        "envelope: {lang_eq_result}"
    );
}

// -- MCP stdio round-trip (sync: drives the compiled binary) ------------------

struct McpClient {
    child: Child,
    stdin: Option<ChildStdin>,
    lines: Receiver<String>,
}

impl McpClient {
    fn spawn(state_dir: &Path) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_codemode"))
            .arg("--state-dir")
            .arg(state_dir)
            .arg("--demo")
            .arg("mcp")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("spawn mcp server");
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().expect("mcp stdout piped");
        let (tx, rx) = channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                match line {
                    Ok(line) => {
                        if tx.send(line).is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        });
        Self {
            child,
            stdin,
            lines: rx,
        }
    }

    fn send(&mut self, message: &Value) {
        let mut line = serde_json::to_string(message).unwrap();
        line.push('\n');
        self.stdin
            .as_mut()
            .expect("mcp stdin open")
            .write_all(line.as_bytes())
            .expect("write mcp request");
        self.stdin
            .as_mut()
            .unwrap()
            .flush()
            .expect("flush mcp request");
    }

    fn recv(&self) -> Value {
        let line = self
            .lines
            .recv_timeout(Duration::from_secs(20))
            .expect("mcp response within timeout");
        serde_json::from_str(&line)
            .unwrap_or_else(|error| panic!("mcp response not JSON ({error}): {line}"))
    }

    fn finish(mut self) {
        drop(self.stdin.take());
        let status = self.child.wait().expect("mcp server exits on EOF");
        assert!(status.success(), "mcp server exit status: {status}");
    }
}

#[test]
fn mcp_stdio_round_trip() {
    let scratch = TempDir::new("mcp");
    let state_dir = scratch.path().join("state");
    let mut client = McpClient::spawn(&state_dir);

    // initialize
    client.send(&json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": {"name": "core-test", "version": "0"}
        }
    }));
    let initialized = client.recv();
    assert_eq!(initialized["id"], json!(1));
    assert_eq!(initialized["jsonrpc"], json!("2.0"));
    assert_eq!(
        initialized["result"]["serverInfo"]["name"],
        json!("codemode")
    );
    assert_eq!(initialized["result"]["capabilities"]["tools"], json!({}));

    // notifications/initialized: no response expected.
    client.send(&json!({"jsonrpc": "2.0", "method": "notifications/initialized"}));

    // tools/list
    client.send(&json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}));
    let listed = client.recv();
    assert_eq!(listed["id"], json!(2));
    let tools = listed["result"]["tools"].as_array().expect("tools array");
    let names: Vec<&str> = tools
        .iter()
        .map(|tool| tool["name"].as_str().expect("tool name"))
        .collect();
    assert_eq!(names, ["search", "execute"]);
    // `search` query is optional: no `required`, with the optional
    // substring-filter description on the property.
    assert!(
        tools[0]["inputSchema"].get("required").is_none(),
        "search query must be optional: {}",
        tools[0]["inputSchema"]
    );
    assert!(
        tools[0]["inputSchema"]["properties"]["query"]["description"]
            .as_str()
            .unwrap_or("")
            .contains("Optional substring filter (omit or empty string lists all tools)"),
        "search query description: {}",
        tools[0]["inputSchema"]["properties"]["query"]
    );
    assert_eq!(tools[1]["inputSchema"]["required"], json!(["code"]));
    // `lang` is allowed alongside `language` (additionalProperties:
    // false would otherwise reject it before it ever ran).
    assert_eq!(
        tools[1]["inputSchema"]["properties"]["lang"]["type"],
        json!("string"),
        "execute lang alias in schema: {}",
        tools[1]["inputSchema"]
    );
    assert_eq!(
        tools[1]["inputSchema"]["properties"]["language"]["type"],
        json!("string")
    );
    // The execute tool description teaches MCP-only agents the guest
    // surface: the frozen `mcp.*` proxy, `tools.call`, parallel
    // calls, and console.log.
    let execute_description = tools[1]["description"]
        .as_str()
        .expect("execute description");
    for needle in [
        "await mcp.<server>.<tool>(args)",
        "await tools.call(name, args)",
        "await Promise.all([...])",
        "console.log(...)",
    ] {
        assert!(
            execute_description.contains(needle),
            "tools/list execute description missing {needle:?}:\n{execute_description}"
        );
    }

    // tools/call search
    client.send(&json!({
        "jsonrpc": "2.0",
        "id": 3,
        "method": "tools/call",
        "params": {"name": "search", "arguments": {"query": "kv"}}
    }));
    let searched = client.recv();
    assert_eq!(searched["id"], json!(3));
    assert_eq!(searched["result"]["isError"], json!(false));
    assert_eq!(
        tool_names(&searched["result"]["structuredContent"]),
        ["kv_get", "kv_put"]
    );

    // tools/call execute
    client.send(&json!({
        "jsonrpc": "2.0",
        "id": 4,
        "method": "tools/call",
        "params": {
            "name": "execute",
            "arguments": {"code": "return await tools.call(\"math_add\", {a: 2, b: 3});"}
        }
    }));
    let executed = client.recv();
    assert_eq!(executed["id"], json!(4));
    assert_eq!(executed["result"]["isError"], json!(false));
    let script_result = &executed["result"]["structuredContent"];
    assert_eq!(script_result["ok"], json!(true), "mcp execute: {executed}");
    assert_eq!(script_result["value"]["result"], json!(5));
    assert_eq!(script_result["stats"]["tool_calls"], json!(1));

    // tools/call search with `{}` (no `query`) defaults to "" and
    // lists all tools, exactly like an omitted `arguments` or a null
    // `query`; a present non-string query is still -32602.
    let all_demo_tools = [
        "delete_item",
        "echo_secret",
        "flaky_ping",
        "kv_get",
        "kv_put",
        "math_add",
    ];
    for (id, params) in [
        (5, json!({"name": "search", "arguments": {}})),
        (6, json!({"name": "search"})),
        (7, json!({"name": "search", "arguments": {"query": null}})),
    ] {
        client.send(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": params
        }));
        let all = client.recv();
        assert_eq!(all["id"], json!(id));
        assert_eq!(all["result"]["isError"], json!(false), "search: {all}");
        assert_eq!(
            tool_names(&all["result"]["structuredContent"]),
            all_demo_tools,
            "search with no query lists all tools: {all}"
        );
    }
    client.send(&json!({
        "jsonrpc": "2.0",
        "id": 8,
        "method": "tools/call",
        "params": {"name": "search", "arguments": {"query": 42}}
    }));
    let bad_query = client.recv();
    assert_eq!(bad_query["id"], json!(8));
    assert_eq!(bad_query["error"]["code"], json!(-32602), "{bad_query}");

    // `lang` alias: an unsupported language is an `isError: true`
    // envelope, never a silent JavaScript run.
    client.send(&json!({
        "jsonrpc": "2.0",
        "id": 9,
        "method": "tools/call",
        "params": {
            "name": "execute",
            "arguments": {"code": "return 1;", "lang": "python"}
        }
    }));
    let lang_python = client.recv();
    assert_eq!(lang_python["id"], json!(9));
    assert_eq!(
        lang_python["result"]["isError"],
        json!(true),
        "{lang_python}"
    );
    assert_eq!(
        lang_python["result"]["structuredContent"]["ok"],
        json!(false),
        "{lang_python}"
    );
    let lang_error = lang_python["result"]["structuredContent"]["error"]
        .as_str()
        .expect("unsupported-language error");
    assert!(
        lang_error.contains("unsupported language") && lang_error.contains("python"),
        "lang=python envelope: {lang_error}"
    );

    // A supported `lang` runs normally.
    client.send(&json!({
        "jsonrpc": "2.0",
        "id": 10,
        "method": "tools/call",
        "params": {
            "name": "execute",
            "arguments": {"code": "return 3;", "lang": "js"}
        }
    }));
    let lang_js = client.recv();
    assert_eq!(lang_js["result"]["isError"], json!(false), "{lang_js}");
    assert_eq!(lang_js["result"]["structuredContent"]["value"], json!(3));

    client.finish();
}

#[test]
fn corrupt_stack_json_error_includes_recovery_hint() {
    let scratch = TempDir::new("corrupt-stack");
    let state_dir = scratch.path().join("state");
    fs::create_dir_all(&state_dir).unwrap();
    fs::write(state_dir.join("stack.json"), "not json {{{ corrupt").unwrap();

    let out = run_cli(&state_dir, &["search"]);
    assert!(!out.success, "corrupt stack.json must fail startup");
    let combined = out.combined();
    assert!(
        combined.contains("stack file") && combined.contains("is corrupt"),
        "corrupt stack error names the file:\n{combined}"
    );
    assert!(
        combined.contains("'{\"active\":[]}'"),
        "corrupt stack error must include the reset hint '{{\"active\":[]}}':\n{combined}"
    );
}

// -- AX polish regressions: clean errors, execute sources, strict CLI,
//    no state-dir creation on read-only commands, mcp Proxy ---------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tool_errors_are_unwrapped_to_a_single_tool_failed_prefix() {
    let runtime = builtin_runtime().await;

    // Uncaught unknown-tool failure: exactly one clean prefix, the
    // underlying cause intact, no `invoke failed:` nesting at all.
    let blocked = execute(&runtime, r#"return await tools.call("secret_admin", {});"#).await;
    assert_eq!(blocked["ok"], json!(false), "blocked: {blocked}");
    let error = blocked["error"].as_str().unwrap();
    assert_eq!(
        error,
        "tool 'secret_admin' failed: unknown tool 'secret_admin'"
    );
    assert!(!error.contains("invoke failed:"), "unwrapped: {error}");
    assert!(
        !error.contains("policy invoke for tool"),
        "unwrapped: {error}"
    );

    // Caught in guest JS (flaky first attempt fails): the guest sees
    // the same single clean prefix, still with the cause intact.
    let caught = execute(
        &runtime,
        r#"try { await tools.call("flaky_ping", {}); } catch (e) { return String(e.message || e); }"#,
    )
    .await;
    assert_eq!(caught["ok"], json!(true), "caught script: {caught}");
    let caught_error = caught["value"].as_str().expect("caught message");
    assert!(
        caught_error.starts_with("tool 'flaky_ping' failed: "),
        "caught prefix: {caught_error}"
    );
    assert!(
        caught_error.contains("transient"),
        "cause kept: {caught_error}"
    );
    assert!(
        !caught_error.contains("invoke failed:"),
        "unwrapped: {caught_error}"
    );
    assert!(
        !caught_error.contains("policy invoke for tool"),
        "unwrapped: {caught_error}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn mcp_proxy_unknown_server_throws_helpful_and_stays_frozen() {
    let runtime = builtin_runtime().await;

    // No downstream servers: keys are empty, the namespace is frozen.
    let keys = execute(&runtime, "return Object.keys(mcp);").await;
    assert_eq!(keys["ok"], json!(true), "keys: {keys}");
    assert_eq!(keys["value"], json!([]));
    let frozen = execute(&runtime, "return Object.isFrozen(mcp);").await;
    assert_eq!(frozen["value"], json!(true), "frozen: {frozen}");

    // Unknown server: a helpful TypeError listing what is available
    // (here: none) and noting `-` -> `_` sanitization.
    let unknown = execute(&runtime, "return mcp.nope;").await;
    assert_eq!(unknown["ok"], json!(false), "unknown: {unknown}");
    let error = unknown["error"].as_str().unwrap();
    assert!(
        error.contains("unknown mcp server 'nope'"),
        "error: {error}"
    );
    assert!(
        error.contains("available servers are (none)"),
        "error: {error}"
    );
    assert!(error.contains("'-' -> '_'"), "sanitization note: {error}");

    // Mutation still throws (read-only traps intact behind the Proxy).
    let mutated = execute(&runtime, "mcp.evil = {}; return 1;").await;
    assert_eq!(mutated["ok"], json!(false), "mutated: {mutated}");
    assert!(
        mutated["error"]
            .as_str()
            .unwrap()
            .contains("mcp is read-only"),
        "mutation error: {mutated}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn mcp_proxy_known_server_lists_tools_and_rejects_unknown_tool() {
    let registry = effects::ToolRegistry::new();
    registry
        .register_fn(
            effects::ToolDescriptor {
                name: "my-server/list-issues".to_string(),
                description: "List issues on the fake downstream server".to_string(),
                input_schema: json!({"type": "object", "properties": {}, "additionalProperties": false}),
                read_only: true,
            },
            |_args: Value| Ok(json!({"issues": [1, 2]})),
        )
        .expect("namespaced tool registers");
    let runtime = state::build_in_memory_runtime(registry)
        .await
        .expect("runtime builds");

    let keys = execute(&runtime, "return Object.keys(mcp);").await;
    assert_eq!(keys["value"], json!(["my_server"]), "server keys: {keys}");
    let tool_keys = execute(&runtime, "return Object.keys(mcp.my_server);").await;
    assert_eq!(
        tool_keys["value"],
        json!(["list_issues"]),
        "tool keys: {tool_keys}"
    );

    // The known sanitized path still calls the exact namespaced tool.
    let called = execute(&runtime, "return await mcp.my_server.list_issues({});").await;
    assert_eq!(called["ok"], json!(true), "called: {called}");
    assert_eq!(called["value"], json!({"issues": [1, 2]}));

    // Unknown tool on a known server lists that server's tools.
    let unknown = execute(&runtime, "return mcp.my_server.nope;").await;
    assert_eq!(unknown["ok"], json!(false), "unknown tool: {unknown}");
    let error = unknown["error"].as_str().unwrap();
    assert!(error.contains("unknown mcp tool 'nope'"), "error: {error}");
    assert!(error.contains("list_issues"), "available tools: {error}");
    assert!(error.contains("'-' -> '_'"), "sanitization note: {error}");

    // Unknown server names the available servers.
    let bad_server = execute(&runtime, "return mcp.nope.list_issues({});").await;
    assert_eq!(bad_server["ok"], json!(false), "bad server: {bad_server}");
    let error = bad_server["error"].as_str().unwrap();
    assert!(
        error.contains("unknown mcp server 'nope'"),
        "error: {error}"
    );
    assert!(error.contains("my_server"), "available servers: {error}");

    // Server objects stay read-only through the Proxy.
    let mutated = execute(&runtime, "mcp.my_server.evil = 1; return 1;").await;
    assert_eq!(mutated["ok"], json!(false), "mutated: {mutated}");
    assert!(
        mutated["error"]
            .as_str()
            .unwrap()
            .contains("mcp is read-only"),
        "mutation error: {mutated}"
    );
    let frozen = execute(&runtime, "return Object.isFrozen(mcp.my_server);").await;
    assert_eq!(frozen["value"], json!(true), "server frozen: {frozen}");
}

#[test]
fn cli_execute_stdin_and_file_sources_and_conflicts() {
    let scratch = TempDir::new("cli-execute-sources");
    let state_dir = scratch.path().join("state");
    let script_path = scratch.path().join("script.js");
    fs::write(
        &script_path,
        r#"return await tools.call("math_add", {a: 2, b: 3});"#,
    )
    .unwrap();
    let script_arg = script_path.to_str().unwrap();

    // `-` reads JS from stdin.
    let stdin = run_cli_stdin(
        &state_dir,
        &["execute", "-"],
        r#"return await tools.call("math_add", {a: 2, b: 3});"#,
    );
    assert!(stdin.success, "execute - failed: {}", stdin.combined());
    let stdin_result: Value =
        serde_json::from_str(stdin.stdout.trim()).expect("execute prints JSON");
    assert_eq!(
        stdin_result["ok"],
        json!(true),
        "stdin result: {stdin_result}"
    );
    assert_eq!(stdin_result["value"]["result"], json!(5));

    // `--file <path>`, `-f <path>`, and `--file=<path>` read from a file.
    for args in [
        vec!["execute", "--file", script_arg],
        vec!["execute", "-f", script_arg],
        vec!["execute", &format!("--file={script_arg}")],
    ] {
        let out = run_cli(&state_dir, &args);
        assert!(out.success, "{args:?} failed: {}", out.combined());
        let result: Value = serde_json::from_str(out.stdout.trim()).expect("execute JSON");
        assert_eq!(result["ok"], json!(true), "{args:?}: {result}");
        assert_eq!(result["value"]["result"], json!(5), "{args:?}: {result}");
    }

    // Conflicting code + --file (including `-` + --file) is rejected.
    for args in [
        vec!["execute", "return 1;", "--file", script_arg],
        vec!["execute", "-", "--file", script_arg],
    ] {
        let out = run_cli(&state_dir, &args);
        assert!(!out.success, "{args:?} unexpectedly succeeded");
        assert!(
            out.combined().contains("conflicting"),
            "conflict named: {}",
            out.combined()
        );
    }

    // Extra stray positionals and unknown flags are rejected, not
    // concatenated into the code or treated as code.
    let extra = run_cli(&state_dir, &["execute", "return 1;", "extra;"]);
    assert!(!extra.success, "extra positional accepted");
    assert!(
        extra.combined().contains("unexpected extra argument"),
        "extra positional named: {}",
        extra.combined()
    );
    let bogus = run_cli(&state_dir, &["execute", "--bogus"]);
    assert!(!bogus.success, "unknown flag accepted as code");
    assert!(
        bogus.combined().contains("unknown flag '--bogus'"),
        "unknown flag named: {}",
        bogus.combined()
    );

    // A missing --file path is a clear read error.
    let missing = run_cli(
        &state_dir,
        &[
            "execute",
            "--file",
            &scratch.path().join("nope.js").to_string_lossy(),
        ],
    );
    assert!(!missing.success, "missing file accepted");
    assert!(
        missing.combined().contains("cannot read file"),
        "missing file named: {}",
        missing.combined()
    );
}

#[test]
fn cli_strict_flags_help_and_skill_limits() {
    let scratch = TempDir::new("cli-strict");
    let state_dir = scratch.path().join("state");

    // `--help`/`-h` works cleanly on every subcommand (exit 0,
    // usage/skill text on stdout, never treated as a query/code).
    for (args, needle) in [
        (vec!["search", "--help"], "search [query]"),
        (vec!["execute", "--help"], "--file <path>"),
        (vec!["inspect", "--help"], "inspect [--pretty]"),
        (vec!["skill", "--help"], "agent quick reference"),
        (vec!["plugin", "check", "--help"], "check <dir>"),
        (vec!["plugin", "check", "-h"], "check <dir>"),
        (vec!["import", "--help"], "import <path>"),
        (vec!["mcp", "--help"], "Usage: codemode"),
    ] {
        let out = run_cli(&state_dir, &args);
        assert!(out.success, "{args:?} --help failed: {}", out.combined());
        assert!(
            out.stdout.contains(needle),
            "{args:?} help missing {needle:?}:\n{}",
            out.stdout
        );
    }

    // `skill --help` shows both the usage header and the cheat-sheet.
    let skill_help = run_cli(&state_dir, &["skill", "--help"]);
    assert!(
        skill_help.success,
        "skill --help failed: {}",
        skill_help.combined()
    );
    assert!(
        skill_help.stdout.contains("Usage: codemode"),
        "skill --help usage:\n{}",
        skill_help.stdout
    );
    assert!(
        skill_help.stdout.contains("agent quick reference"),
        "skill --help cheat-sheet:\n{}",
        skill_help.stdout
    );

    // Unknown flags are rejected with a clear error instead of
    // being treated as a query/code/path.
    for (args, needle) in [
        (
            vec!["search", "--unknown"],
            "search: unknown flag '--unknown'",
        ),
        (
            vec!["inspect", "--bogus"],
            "inspect: unknown flag '--bogus'",
        ),
        (vec!["skill", "--bogus"], "skill: unknown flag '--bogus'"),
        (vec!["mcp", "--bogus"], "mcp: unknown flag '--bogus'"),
        (vec!["import", "--bogus"], "import: unknown flag '--bogus'"),
    ] {
        let out = run_cli(&state_dir, &args);
        assert!(!out.success, "{args:?} unexpectedly succeeded");
        assert!(
            out.combined().contains(needle),
            "{args:?} error missing {needle:?}:\n{}",
            out.combined()
        );
    }

    // Extra stray positional arguments are rejected, not ignored.
    for args in [
        vec!["search", "math", "extra"],
        vec!["inspect", "extra"],
        vec!["skill", "extra"],
        vec!["mcp", "extra"],
    ] {
        let out = run_cli(&state_dir, &args);
        assert!(!out.success, "{args:?} unexpectedly succeeded");
    }

    // USAGE and SKILL_TEXT document REPL-style last-expression
    // return semantics, the stdin/`--file` code sources, and the
    // default guest limits.
    let skill = run_cli(&state_dir, &["skill"]);
    assert!(skill.success, "skill failed: {}", skill.combined());
    for needle in [
        "return <value>;",
        "REPL-style",
        "`return` is optional",
        "last expression returns automatically",
        "`undefined` -> `null`",
        "await search(query)",
        "await tools.search(query)",
        "codemode execute -",
        "--file <path>",
        "2s wall time",
        "32 MiB",
        "100 tool calls",
    ] {
        assert!(
            skill.stdout.contains(needle),
            "skill missing {needle:?}:\n{}",
            skill.stdout
        );
    }
    let top_help = run_cli(&state_dir, &["--help"]);
    assert!(top_help.success, "--help failed: {}", top_help.combined());
    for needle in [
        "return <value>;",
        "last expression returns automatically",
        "await search(query)",
        "await tools.search(query)",
        "2s",
        "32 MiB",
        "100 tool calls",
        "--file <path>",
    ] {
        assert!(
            top_help.stdout.contains(needle),
            "USAGE missing {needle:?}:\n{}",
            top_help.stdout
        );
    }
}

#[test]
fn readonly_commands_do_not_create_state_dir() {
    let scratch = TempDir::new("readonly-nocreate");
    // Deliberately never created: every command below points at it.
    let state_dir = scratch.path().join("fresh-state");
    assert!(!state_dir.exists());
    let check_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("plugins/policy/read-only");

    for args in [
        vec!["search", "math"],
        vec!["search"],
        vec!["inspect"],
        vec!["inspect", "--pretty"],
        vec!["execute", "return 1;"],
        vec!["plugin", "list"],
        vec!["plugin", "list", "--available"],
        vec!["plugin", "check", check_dir.to_str().unwrap()],
        vec!["skill"],
    ] {
        let out = run_cli(&state_dir, &args);
        assert!(out.success, "{args:?} failed: {}", out.combined());
        assert!(
            !state_dir.exists(),
            "{args:?} created the state dir on a read-only command"
        );
    }
    // `execute -` (stdin) is read-only here too.
    let stdin = run_cli_stdin(&state_dir, &["execute", "-"], "return 1;");
    assert!(stdin.success, "execute - failed: {}", stdin.combined());
    assert!(
        !state_dir.exists(),
        "execute - created the state dir on a read-only command"
    );

    // Writing commands DO create it: `import` first…
    let config_path = scratch.path().join("client-config.json");
    fs::write(
        &config_path,
        r#"{"mcpServers": {"dummy": {"command": "sh", "args": ["-c", "true"]}}}"#,
    )
    .unwrap();
    let imported = run_cli(&state_dir, &["import", config_path.to_str().unwrap()]);
    assert!(imported.success, "import failed: {}", imported.combined());
    assert!(state_dir.exists(), "import must create the state dir");
    assert!(state_dir.join("servers.json").is_file());

    // …and `plugin install` on a fresh state dir.
    let install_state = scratch.path().join("fresh-install-state");
    assert!(!install_state.exists());
    let installed = run_cli(
        &install_state,
        &["plugin", "install", check_dir.to_str().unwrap()],
    );
    assert!(
        installed.success,
        "install failed: {}",
        installed.combined()
    );
    assert!(
        install_state.exists(),
        "plugin install must create the state dir"
    );
    let removed = run_cli(&install_state, &["plugin", "remove", "policy/read-only"]);
    assert!(removed.success, "remove failed: {}", removed.combined());
    assert!(install_state.exists());
}

// -- AX regressions: multi-token search, -- separator, --lang case,
//    servers list/remove, inspect --slot, concise errors, starters --

#[test]
fn multi_token_search_matches_every_token_case_insensitively() {
    let registry = effects::builtin_registry();
    let names = |query: &str| -> Vec<String> {
        registry
            .search(query)
            .into_iter()
            .map(|descriptor| descriptor.name)
            .collect()
    };
    // Every token must appear in name or description.
    assert_eq!(names("math add"), ["math_add"]);
    assert_eq!(names("ADD numbers"), ["math_add"]);
    assert_eq!(names("KV store"), ["kv_get", "kv_put"]);
    assert_eq!(names("kv missingtoken"), Vec::<String>::new());
    assert_eq!(names("  ").len(), 6, "whitespace query lists all tools");
    assert_eq!(names("").len(), 6);
}

#[test]
fn cli_multi_token_search_lang_case_dashdash_and_concise_errors() {
    let scratch = TempDir::new("cli-ax");
    let state_dir = scratch.path().join("state");

    // Multi-token search via CLI.
    let searched = run_cli(&state_dir, &["search", "KV Store"]);
    assert!(searched.success, "search failed: {}", searched.combined());
    let searched_json: Value = serde_json::from_str(searched.stdout.trim()).expect("search JSON");
    assert_eq!(tool_names(&searched_json), ["kv_get", "kv_put"]);

    // `--` passes a query starting with `-` through cleanly.
    let dashed = run_cli(&state_dir, &["search", "--", "-math"]);
    assert!(dashed.success, "search -- failed: {}", dashed.combined());
    let dashed_json: Value = serde_json::from_str(dashed.stdout.trim()).expect("search JSON");
    assert_eq!(tool_names(&dashed_json), Vec::<String>::new());

    // `--lang` is case-insensitive (JS / JavaScript).
    for lang in ["JS", "Js", "JavaScript", "JAVASCRIPT"] {
        let out = run_cli(&state_dir, &["execute", "return 7;", "--lang", lang]);
        assert!(out.success, "--lang {lang} failed: {}", out.combined());
        let result: Value = serde_json::from_str(out.stdout.trim()).expect("execute JSON");
        assert_eq!(result["ok"], json!(true), "--lang {lang}: {result}");
        assert_eq!(result["value"], json!(7), "--lang {lang}: {result}");
    }

    // `--` passes code starting with `-` through as code, not a flag.
    let dashed_code = run_cli(&state_dir, &["execute", "--", "-1"]);
    assert!(
        dashed_code.success,
        "execute -- -1 failed: {}",
        dashed_code.combined()
    );
    let dashed_result: Value =
        serde_json::from_str(dashed_code.stdout.trim()).expect("execute JSON");
    assert_eq!(dashed_result["ok"], json!(true), "{dashed_result}");
    let help_code = run_cli(&state_dir, &["execute", "--", "--help"]);
    assert!(
        help_code.success,
        "execute -- --help: {}",
        help_code.combined()
    );
    let help_result: Value =
        serde_json::from_str(help_code.stdout.trim()).expect("execute JSON, not usage text");
    assert_eq!(help_result["ok"], json!(false), "{help_result}");

    // Concise usage errors: specific error + hint, no full USAGE dump.
    for (args, hint) in [
        (vec!["search", "--bogus"], "codemode search --help"),
        (vec!["execute", "--bogus"], "codemode execute --help"),
        (vec!["inspect", "--bogus"], "codemode inspect --help"),
        (vec!["import", "--bogus"], "codemode import --help"),
        (vec!["mcp", "--bogus"], "codemode mcp --help"),
        (vec!["skill", "--bogus"], "codemode skill --help"),
        (vec!["plugin", "bogus"], "codemode plugin --help"),
        (vec!["plugin", "check", "--bogus"], "codemode plugin --help"),
        (vec!["servers", "bogus"], "codemode servers --help"),
        (vec!["servers", "--bogus"], "codemode servers --help"),
    ] {
        let out = run_cli(&state_dir, &args);
        assert!(!out.success, "{args:?} unexpectedly succeeded");
        let combined = out.combined();
        assert!(
            combined.contains(&format!("Run '{hint}' for usage.")),
            "{args:?} missing concise hint:\n{combined}"
        );
        assert!(
            !combined.contains("Commands:"),
            "{args:?} dumped full USAGE:\n{combined}"
        );
    }
}

#[test]
fn cli_servers_list_and_remove_are_readonly_safe_and_never_expand_secrets() {
    let scratch = TempDir::new("cli-servers");
    // Deliberately never created: `servers list` must not create it.
    let state_dir = scratch.path().join("fresh-state");
    assert!(!state_dir.exists());

    for args in [vec!["servers"], vec!["servers", "list"]] {
        let out = run_cli(&state_dir, &args);
        assert!(out.success, "{args:?} failed: {}", out.combined());
        assert_eq!(out.stdout.trim(), "(none)", "{args:?}");
        assert!(
            !state_dir.exists(),
            "{args:?} created the state dir (list is read-only)"
        );
    }
    // Removing from an empty config lists `(none)` and stays clean.
    let missing = run_cli(&state_dir, &["servers", "remove", "nope"]);
    assert!(!missing.success, "removing a missing server succeeded");
    assert!(
        missing.combined().contains("(none)"),
        "missing-server error lists (none):\n{}",
        missing.combined()
    );
    assert!(!state_dir.exists(), "failed remove created the state dir");

    // Configure two servers with unexpanded placeholders.
    fs::create_dir_all(&state_dir).unwrap();
    fs::write(
        state_dir.join("servers.json"),
        r#"{
          "alpha": {"command": "${MY_SECRET_CMD}", "args": ["--token", "${MY_TOKEN}"], "env": {"K": "v"}},
          "beta": {"command": "node", "args": ["server.js", "--port", "8080"]}
        }"#,
    )
    .unwrap();
    let listed = run_cli(&state_dir, &["servers", "list"]);
    assert!(listed.success, "servers list failed: {}", listed.combined());
    assert!(
        listed.stdout.contains("alpha  ${MY_SECRET_CMD} (2 args)"),
        "alpha line (placeholder verbatim, 2 spaces, arg count):\n{}",
        listed.stdout
    );
    assert!(
        listed.stdout.contains("beta  node (3 args)"),
        "beta line:\n{}",
        listed.stdout
    );

    // Remove (long and alias forms); file is written back.
    let removed = run_cli(&state_dir, &["servers", "remove", "alpha"]);
    assert!(
        removed.success,
        "servers remove failed: {}",
        removed.combined()
    );
    let listed = run_cli(&state_dir, &["servers", "list"]);
    assert_eq!(listed.stdout.trim(), "beta  node (3 args)");
    let removed = run_cli(&state_dir, &["servers", "rm", "beta"]);
    assert!(removed.success, "servers rm failed: {}", removed.combined());
    let listed = run_cli(&state_dir, &["servers"]);
    assert_eq!(listed.stdout.trim(), "(none)");
    let persisted: Value =
        serde_json::from_str(&fs::read_to_string(state_dir.join("servers.json")).unwrap())
            .expect("servers.json stays valid JSON after remove");
    assert_eq!(persisted, json!({}));

    // Not-found error lists the configured names.
    fs::write(
        state_dir.join("servers.json"),
        r#"{"gamma": {"command": "sh", "args": []}, "delta": {"command": "node"}}"#,
    )
    .unwrap();
    let missing = run_cli(&state_dir, &["servers", "remove", "nope"]);
    assert!(!missing.success);
    let combined = missing.combined();
    assert!(
        combined.contains("gamma") && combined.contains("delta"),
        "not-found error lists configured names:\n{combined}"
    );
    assert!(
        combined.contains("Run 'codemode servers --help' for usage."),
        "concise hint:\n{combined}"
    );

    // Help works bare and with -h.
    for args in [vec!["servers", "--help"], vec!["servers", "-h"]] {
        let out = run_cli(&state_dir, &args);
        assert!(out.success, "{args:?} failed: {}", out.combined());
        assert!(
            out.stdout.contains("servers") && out.stdout.contains("remove"),
            "{args:?} help:\n{}",
            out.stdout
        );
    }
}

#[test]
fn cli_inspect_slot_filters_and_unknown_slot_lists_available() {
    let scratch = TempDir::new("cli-inspect-slot");
    let state_dir = scratch.path().join("state");

    let filtered = run_cli(&state_dir, &["inspect", "--slot", "policy"]);
    assert!(
        filtered.success,
        "inspect --slot failed: {}",
        filtered.combined()
    );
    let filtered_json: Value =
        serde_json::from_str(filtered.stdout.trim()).expect("filtered inspect JSON");
    assert!(filtered_json.is_object(), "slot value: {filtered_json}");
    // The filtered value is only that slot: no top-level `slots` map.
    assert!(filtered_json.get("slots").is_none(), "{filtered_json}");
    assert!(
        filtered_json.get("active_overlays").is_none(),
        "{filtered_json}"
    );

    let pretty = run_cli(&state_dir, &["inspect", "--pretty", "--slot=shape"]);
    assert!(
        pretty.success,
        "inspect --pretty --slot= failed: {}",
        pretty.combined()
    );
    assert!(
        pretty.stdout.contains("\n  \""),
        "filtered --pretty is indented:\n{}",
        pretty.stdout
    );
    let pretty_json: Value = serde_json::from_str(&pretty.stdout).expect("pretty slot JSON");
    assert!(pretty_json.is_object());

    let unknown = run_cli(&state_dir, &["inspect", "--slot", "bogus"]);
    assert!(!unknown.success, "inspect --slot bogus succeeded");
    let combined = unknown.combined();
    for slot in ["discover", "execute", "policy", "shape"] {
        assert!(
            combined.contains(slot),
            "available slots list missing {slot}:\n{combined}"
        );
    }
    assert!(
        combined.contains("Run 'codemode inspect --help' for usage."),
        "concise hint:\n{combined}"
    );
    assert!(
        !combined.contains("Commands:"),
        "full USAGE leaked:\n{combined}"
    );
}

#[test]
fn cli_ts_compact_shrinks_input_schema() {
    let scratch = TempDir::new("cli-ts-compact");
    let state_dir = scratch.path().join("state");

    let before = run_cli(&state_dir, &["search", "math_add"]);
    assert!(before.success, "before search: {}", before.combined());
    let before_json: Value = serde_json::from_str(before.stdout.trim()).expect("search JSON");
    let before_schema_len = serde_json::to_string(&before_json["tools"][0]["input_schema"])
        .unwrap()
        .len();

    let installed = run_cli(&state_dir, &["plugin", "install", "discover/ts-compact"]);
    assert!(
        installed.success,
        "install ts-compact: {}",
        installed.combined()
    );

    let after = run_cli(&state_dir, &["search", "math_add"]);
    assert!(after.success, "after search: {}", after.combined());
    let after_json: Value = serde_json::from_str(after.stdout.trim()).expect("search JSON");
    assert_eq!(
        after_json["tools"][0]["input_schema"],
        json!({"type": "object"}),
        "ts-compact shrinks input_schema to {{type: object}}"
    );
    let after_schema_len = serde_json::to_string(&after_json["tools"][0]["input_schema"])
        .unwrap()
        .len();
    assert!(
        after_schema_len < before_schema_len,
        "schema bytes shrink: {before_schema_len} -> {after_schema_len}"
    );
    assert!(
        after_json["tools"][0]["description"]
            .as_str()
            .unwrap()
            .contains("tools.call(\"math_add\""),
        "typed signature lives in description: {after_json}"
    );
}

#[test]
fn cli_shape_truncate_redacts_new_secret_patterns() {
    let scratch = TempDir::new("cli-shape-secrets");
    let state_dir = scratch.path().join("state");
    let installed = run_cli(&state_dir, &["plugin", "install", "shape/truncate-8kb"]);
    assert!(installed.success, "install shape: {}", installed.combined());

    let code = r#"return "sk_live_abcdefgh1234 sk_test_abcdefgh1234 AKIAIOSFODNN7EXAMPLE password: supersecret123 token=abc123xyz9 API_KEY: myapikeyvalue1 secret=abc123 api-key: abc123 api_key=abc123 token=xyz";"#;
    let out = run_cli(&state_dir, &["execute", code]);
    assert!(out.success, "execute failed: {}", out.combined());
    let result: Value = serde_json::from_str(out.stdout.trim()).expect("execute JSON");
    assert_eq!(result["ok"], json!(true), "{result}");
    let value = result["value"].as_str().expect("string value");
    for secret in [
        "sk_live_abcdefgh1234",
        "sk_test_abcdefgh1234",
        "AKIAIOSFODNN7EXAMPLE",
        "supersecret123",
        "abc123xyz9",
        "myapikeyvalue1",
        "abc123",
        "token=xyz",
    ] {
        assert!(
            !value.contains(secret),
            "secret {secret} leaked in: {value}"
        );
    }
    for expected in [
        "sk_live_[REDACTED]",
        "sk_test_[REDACTED]",
        "AKIA[REDACTED]",
        "password: [REDACTED]",
        "token=[REDACTED]",
        "API_KEY: [REDACTED]",
        "secret=[REDACTED]",
        "api-key: [REDACTED]",
        "api_key=[REDACTED]",
    ] {
        assert!(value.contains(expected), "missing {expected} in: {value}");
    }
}

#[test]
fn cli_lint_no_while_true_allows_strings_and_comments() {
    let scratch = TempDir::new("cli-lint");
    let state_dir = scratch.path().join("state");
    let installed = run_cli(&state_dir, &["plugin", "install", "lint/no-while-true"]);
    assert!(installed.success, "install lint: {}", installed.combined());

    // `"while (true)"` in a string is allowed and runs.
    let allowed = run_cli(&state_dir, &["execute", "return 'while (true)';"]);
    assert!(allowed.success, "execute failed: {}", allowed.combined());
    let allowed_result: Value = serde_json::from_str(allowed.stdout.trim()).expect("execute JSON");
    assert_eq!(allowed_result["ok"], json!(true), "{allowed_result}");
    assert_eq!(allowed_result["value"], json!("while (true)"));

    // In comments (line and block) it is also allowed.
    for code in ["// while (true)\nreturn 2;", "/* while (true) */ return 3;"] {
        let out = run_cli(&state_dir, &["execute", code]);
        assert!(out.success, "execute {code:?}: {}", out.combined());
        let result: Value = serde_json::from_str(out.stdout.trim()).expect("execute JSON");
        assert_eq!(result["ok"], json!(true), "{code:?}: {result}");
    }

    // A real `while (true) {}` is still blocked by lint.
    let blocked = run_cli(&state_dir, &["execute", "while (true) {}"]);
    assert!(blocked.success, "execute failed: {}", blocked.combined());
    let blocked_result: Value = serde_json::from_str(blocked.stdout.trim()).expect("execute JSON");
    assert_eq!(blocked_result["ok"], json!(false), "{blocked_result}");
    assert!(
        blocked_result["error"]
            .as_str()
            .unwrap()
            .contains("while (true)"),
        "{blocked_result}"
    );
    let blocked_error = blocked_result["error"].as_str().unwrap();
    assert!(
        blocked_error.contains(
            "rewrite with a bounded loop (for / while (cond)) instead of 'while (true)' (the script was not run)"
        ),
        "bounded-loop remedy: {blocked_error}"
    );
    assert!(
        !blocked_error.contains("explicit break"),
        "misleading break advice removed: {blocked_error}"
    );
}

#[test]
fn cli_dedicated_help_and_help_topics_are_concise() {
    let scratch = TempDir::new("cli-help-topics");
    let state_dir = scratch.path().join("state");

    // Every subcommand's `--help`/`-h` and `codemode help <subcmd>`
    // (plus `--help <subcmd>`) prints only that subcommand's concise
    // usage — never the full top-level USAGE.
    for (subcommand, needle) in [
        ("search", "search [query]"),
        ("execute", "--file <path>"),
        ("inspect", "inspect [--pretty]"),
        ("import", "import <path>"),
        ("mcp", "Usage: codemode"),
        ("skill", "Usage: codemode"),
        ("plugin", "codemode plugin"),
        ("servers", "servers"),
    ] {
        for args in [
            vec![subcommand, "--help"],
            vec![subcommand, "-h"],
            vec!["help", subcommand],
            vec!["--help", subcommand],
        ] {
            let out = run_cli(&state_dir, &args);
            assert!(out.success, "{args:?} failed: {}", out.combined());
            assert!(
                out.stdout.contains(needle),
                "{args:?} help missing {needle:?}:\n{}",
                out.stdout
            );
            assert!(
                !out.stdout.contains("single-tool MCP gateway"),
                "{args:?} dumped the full top-level USAGE:\n{}",
                out.stdout
            );
            assert!(
                !out.stdout.contains("Commands:"),
                "{args:?} dumped the full top-level USAGE:\n{}",
                out.stdout
            );
        }
    }

    // Unknown global flags and unknown commands are one concise
    // error + hint (exit 1), never a 50-line usage dump.
    for (args, needle) in [
        (vec!["--bogus"], "unknown flag '--bogus'"),
        (vec!["--bogus", "search"], "unknown flag '--bogus'"),
        (vec!["badcmd"], "unknown command 'badcmd'"),
        (vec!["help", "badcmd"], "unknown command 'badcmd'"),
    ] {
        let out = run_cli(&state_dir, &args);
        assert!(!out.success, "{args:?} unexpectedly succeeded");
        let combined = out.combined();
        assert!(
            combined.contains(needle),
            "{args:?} error missing {needle:?}:\n{combined}"
        );
        assert!(
            combined.contains("Run 'codemode --help' for usage."),
            "{args:?} missing concise hint:\n{combined}"
        );
        assert!(
            !combined.contains("Commands:"),
            "{args:?} dumped the full USAGE:\n{combined}"
        );
        assert!(
            !combined.contains("single-tool MCP gateway"),
            "{args:?} dumped the full USAGE:\n{combined}"
        );
    }
}

#[test]
fn corrupt_servers_json_error_includes_recovery_hint() {
    let scratch = TempDir::new("corrupt-servers");
    let state_dir = scratch.path().join("state");
    fs::create_dir_all(&state_dir).unwrap();
    fs::write(state_dir.join("servers.json"), "not json {{{ corrupt").unwrap();

    let out = run_cli(&state_dir, &["search"]);
    assert!(!out.success, "corrupt servers.json must fail startup");
    let combined = out.combined();
    assert!(
        combined.contains("servers file") && combined.contains("is corrupt"),
        "corrupt servers error names the file:\n{combined}"
    );
    let expected_hint = format!(
        "; reset or delete {} (e.g. '{{}}') and re-run 'codemode import <config>'",
        state_dir.join("servers.json").display()
    );
    assert!(
        combined.contains(&expected_hint),
        "corrupt servers error must include the reset hint {expected_hint:?}:\n{combined}"
    );
}

#[test]
fn cli_import_suffix_only_when_something_was_skipped() {
    let scratch = TempDir::new("cli-import-suffix");

    // Clean empty import: no skips, so no "(see stderr for skips)".
    let clean_state = scratch.path().join("clean-state");
    let clean_config = scratch.path().join("clean.json");
    fs::write(&clean_config, "{}").unwrap();
    let clean = run_cli(&clean_state, &["import", clean_config.to_str().unwrap()]);
    assert!(clean.success, "clean import failed: {}", clean.combined());
    assert!(
        clean.stdout.contains("imported 0 downstream server(s)"),
        "clean import summary: {}",
        clean.stdout
    );
    assert!(
        !clean.stdout.contains("(see stderr for skips)"),
        "clean import must not point at stderr:\n{}",
        clean.stdout
    );
    assert!(
        clean.stderr.trim().is_empty(),
        "clean import: {}",
        clean.stderr
    );

    // Only-skipped import: the suffix appears, skips are on stderr.
    let skipped_state = scratch.path().join("skipped-state");
    let skipped_config = scratch.path().join("skipped.json");
    fs::write(
        &skipped_config,
        r#"{"mcpServers": {"remote1": {"type": "http", "url": "https://example.com/mcp"}}}"#,
    )
    .unwrap();
    let skipped = run_cli(
        &skipped_state,
        &["import", skipped_config.to_str().unwrap()],
    );
    assert!(
        skipped.success,
        "skipped import failed: {}",
        skipped.combined()
    );
    assert!(
        skipped.stdout.contains("(see stderr for skips)"),
        "skipped import points at stderr:\n{}",
        skipped.stdout
    );
    assert!(
        skipped
            .stderr
            .contains("skipping non-stdio server 'remote1'"),
        "skip notice on stderr: {}",
        skipped.stderr
    );

    // Mixed import: imported names listed, suffix present (a skip
    // really happened), valid server persisted.
    let mixed_state = scratch.path().join("mixed-state");
    let mixed_config = scratch.path().join("mixed.json");
    fs::write(
        &mixed_config,
        r#"{"mcpServers": {"dummy": {"command": "sh", "args": ["-c", "true"]}, "remote1": {"url": "https://example.com/mcp"}}}"#,
    )
    .unwrap();
    let mixed = run_cli(&mixed_state, &["import", mixed_config.to_str().unwrap()]);
    assert!(mixed.success, "mixed import failed: {}", mixed.combined());
    assert!(
        mixed.stdout.contains("dummy") && mixed.stdout.contains("(see stderr for skips)"),
        "mixed import summary:\n{}",
        mixed.stdout
    );
}

#[test]
fn servers_reset_recovers_corrupt_servers_json_and_clears_present() {
    let scratch = TempDir::new("servers-reset");
    let state_dir = scratch.path().join("state");
    fs::create_dir_all(&state_dir).unwrap();
    fs::write(state_dir.join("servers.json"), "not json {{{ corrupt").unwrap();

    // The corrupt error names the `servers reset` remedy (generic
    // form and this-state-dir form).
    let corrupt = run_cli(&state_dir, &["search"]);
    assert!(!corrupt.success, "corrupt servers.json must fail startup");
    let combined = corrupt.combined();
    assert!(
        combined.contains("codemode [--state-dir <path>] servers reset"),
        "corrupt servers error mentions servers reset:\n{combined}"
    );
    let concrete = format!("codemode --state-dir {} servers reset", state_dir.display());
    assert!(
        combined.contains(&concrete),
        "corrupt servers error carries state-dir-aware reset hint {concrete:?}:\n{combined}"
    );

    // Reset overwrites the corrupt file with {} and startup recovers.
    let reset = run_cli(&state_dir, &["servers", "reset"]);
    assert!(reset.success, "servers reset failed: {}", reset.combined());
    assert!(
        reset.stdout.contains("reset servers"),
        "reset confirmation: {}",
        reset.stdout
    );
    let persisted: Value =
        serde_json::from_str(&fs::read_to_string(state_dir.join("servers.json")).unwrap())
            .expect("servers.json valid after reset");
    assert_eq!(persisted, json!({}));
    let listed = run_cli(&state_dir, &["servers", "list"]);
    assert!(
        listed.success && listed.stdout.trim() == "(none)",
        "{}",
        listed.combined()
    );
    let search = run_cli(&state_dir, &["search", "math"]);
    assert!(
        search.success,
        "search after reset failed: {}",
        search.combined()
    );

    // Reset also clears a present (valid) file.
    fs::write(
        state_dir.join("servers.json"),
        r#"{"alpha": {"command": "sh", "args": []}}"#,
    )
    .unwrap();
    let reset = run_cli(&state_dir, &["servers", "reset"]);
    assert!(
        reset.success,
        "present-file reset failed: {}",
        reset.combined()
    );
    let listed = run_cli(&state_dir, &["servers", "list"]);
    assert_eq!(listed.stdout.trim(), "(none)");
}

#[test]
fn plugin_reset_recovers_corrupt_stack_json_and_clears_present() {
    let scratch = TempDir::new("plugin-reset");
    let state_dir = scratch.path().join("state");
    fs::create_dir_all(&state_dir).unwrap();
    fs::write(state_dir.join("stack.json"), "not json {{{ corrupt").unwrap();

    let corrupt = run_cli(&state_dir, &["search"]);
    assert!(!corrupt.success, "corrupt stack.json must fail startup");
    let combined = corrupt.combined();
    assert!(
        combined.contains("codemode [--state-dir <path>] plugin reset"),
        "corrupt stack error mentions plugin reset:\n{combined}"
    );
    let concrete = format!("codemode --state-dir {} plugin reset", state_dir.display());
    assert!(
        combined.contains(&concrete),
        "corrupt stack error carries state-dir-aware reset hint {concrete:?}:\n{combined}"
    );

    let reset = run_cli(&state_dir, &["plugin", "reset"]);
    assert!(reset.success, "plugin reset failed: {}", reset.combined());
    assert!(
        reset.stdout.contains("reset plugin stack") && reset.stdout.contains(r#"{"active":[]}"#),
        "reset confirmation: {}",
        reset.stdout
    );
    let persisted: Value =
        serde_json::from_str(&fs::read_to_string(state_dir.join("stack.json")).unwrap())
            .expect("stack.json valid after reset");
    assert_eq!(persisted, json!({"active": []}));
    let search = run_cli(&state_dir, &["search", "math"]);
    assert!(
        search.success,
        "search after reset failed: {}",
        search.combined()
    );

    // Reset also clears a present stack (no runtime build needed, so
    // a dangling stack entry cannot block recovery either).
    fs::write(
        state_dir.join("stack.json"),
        r#"{"active": ["policy/read-only"]}"#,
    )
    .unwrap();
    let reset = run_cli(&state_dir, &["plugin", "reset"]);
    assert!(
        reset.success,
        "present-file reset failed: {}",
        reset.combined()
    );
    let listed = run_cli(&state_dir, &["plugin", "list"]);
    assert!(listed.success, "{}", listed.combined());
    assert_eq!(listed.stdout.trim(), "(base only)");
}

#[test]
fn mcp_help_documents_protocol_hint_and_help_command() {
    let scratch = TempDir::new("mcp-help-hint");
    let state_dir = scratch.path().join("state");

    // `mcp --help` carries the stdin/stdout/EOF protocol hint.
    let mcp_help = run_cli(&state_dir, &["mcp", "--help"]);
    assert!(
        mcp_help.success,
        "mcp --help failed: {}",
        mcp_help.combined()
    );
    assert!(
        mcp_help.stdout.contains(
            "Reads newline-delimited JSON-RPC 2.0 on stdin (initialize, tools/list, tools/call for search/execute); writes responses on stdout; exits 0 on EOF."
        ),
        "mcp --help protocol hint:\n{}",
        mcp_help.stdout
    );

    // Top-level usage mentions `help [command]`, and the help topic
    // plumbing still works.
    for args in [vec!["--help"], vec!["help"]] {
        let out = run_cli(&state_dir, &args);
        assert!(out.success, "{args:?} failed: {}", out.combined());
        assert!(
            out.stdout.contains("help [command]"),
            "{args:?} usage must mention help [command]:\n{}",
            out.stdout
        );
    }
    let plugin_help = run_cli(&state_dir, &["help", "plugin"]);
    assert!(plugin_help.success, "{}", plugin_help.combined());
    assert!(
        plugin_help.stdout.contains("plugin <subcommand>")
            || plugin_help.stdout.contains("codemode plugin")
    );
}

#[test]
fn downstream_unset_arg_var_warns_on_spawn() {
    let scratch = TempDir::new("cli-unset-arg");
    let state_dir = scratch.path().join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let var = "CODEMODE_TEST_UNSET_ARG_9F3K7";
    std::env::remove_var(var);
    fs::write(
        state_dir.join("servers.json"),
        format!(r#"{{"dummy": {{"command": "sh", "args": ["-c", "true", "${{{var}}}"]}}}}"#),
    )
    .unwrap();

    // `search` lazily spawns the dummy — the missing-arg warning
    // must be emitted on stderr, naming server, arg index, and var.
    let out = run_cli(&state_dir, &["search"]);
    assert!(out.success, "search failed: {}", out.combined());
    let expected = format!(
        "warning: downstream server 'dummy' arg #2 references unset environment variable '{var}'"
    );
    assert!(
        out.stderr.contains(&expected),
        "unset-arg warning missing {expected:?}:\nstderr:\n{}",
        out.stderr
    );
}

#[test]
fn downstream_unset_env_var_warns_on_spawn() {
    let scratch = TempDir::new("cli-unset-env");
    let state_dir = scratch.path().join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let var = "CODEMODE_TEST_UNSET_ENV_9F3K7";
    std::env::remove_var(var);
    fs::write(
        state_dir.join("servers.json"),
        format!(
            r#"{{"dummy": {{"command": "sh", "args": ["-c", "true"], "env": {{"DUMMY_TOKEN": "${{{var}}}"}}}}}}"#
        ),
    )
    .unwrap();

    // `search` lazily spawns the dummy (which exits immediately, so
    // it is reported unavailable) — the missing-env warning must
    // still be emitted on stderr, naming server, env key, and var.
    let out = run_cli(&state_dir, &["search"]);
    assert!(out.success, "search failed: {}", out.combined());
    let expected = format!(
        "warning: downstream server 'dummy' env 'DUMMY_TOKEN' references unset environment variable '{var}'"
    );
    assert!(
        out.stderr.contains(&expected),
        "unset-env warning missing {expected:?}:\nstderr:\n{}",
        out.stderr
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn execute_replaces_plugin_run_script_accepts_lang_alias() {
    let scratch = TempDir::new("lang-alias");
    let state_dir = scratch.path().join("state");
    let overlay_dir = scratch.path().join("execute-lang-alias");
    fs::create_dir_all(&overlay_dir).unwrap();
    let manifest = json!({
        "name": "execute/lang-alias",
        "version": "0.1.0",
        "replaces": "execute",
        "required_capabilities": [{"effect": "run_script", "constraint": null}],
        "input_schema": base::execute_input_schema(),
        "output_schema": base::script_result_schema(),
        "tests": []
    });
    fs::write(
        overlay_dir.join("manifest.json"),
        serde_json::to_string_pretty(&manifest).unwrap(),
    )
    .unwrap();
    fs::write(
        overlay_dir.join("execute.js"),
        "export default async function main(input, effects) {\n\
           return await effects.run_script({ code: input.code, lang: input.language });\n\
         }\n",
    )
    .unwrap();

    let runtime = state::build_runtime_with_registry(&state_dir, effects::builtin_registry())
        .await
        .expect("runtime builds");
    let overlay = state::load_overlay_dir(&overlay_dir).expect("overlay dir loads");
    let report = runtime.submit(overlay).await;
    assert!(report.is_admitted(), "admitted: {:?}", report.checks);
    runtime
        .activate(report.into_admitted().expect("admission token"))
        .await
        .expect("activates");

    let result = execute(&runtime, "return 7;").await;
    assert_eq!(result["ok"], json!(true), "lang alias forwards: {result}");
    assert_eq!(result["value"], json!(7));
}

// -- Round upgrades: REPL return, in-script search, dual-name mcp,
//    un-awaited warnings, language passthrough, budget attenuation --

fn write_plugin_dir(dir: &Path, manifest: Value, files: &[(&str, &str)]) {
    fs::create_dir_all(dir).unwrap();
    fs::write(
        dir.join("manifest.json"),
        serde_json::to_string_pretty(&manifest).unwrap(),
    )
    .unwrap();
    for (relative, contents) in files {
        let path = dir.join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, contents).unwrap();
    }
}

async fn submit_and_activate(runtime: &clay_core::Runtime, dir: &Path) {
    let overlay = state::load_overlay_dir(dir).expect("plugin dir loads");
    let report = runtime.submit(overlay).await;
    assert!(report.is_admitted(), "admitted: {:?}", report.checks);
    runtime
        .activate(report.into_admitted().expect("admission token"))
        .await
        .expect("activates");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn repl_last_expression_returns_and_load_fallback_is_safe() {
    let runtime = builtin_runtime().await;
    for (code, expected) in [
        ("1 + 2 + 3", json!(6)),
        ("const x = 5; x * 3;", json!(15)),
        ("const x = 5\nx * 3", json!(15)),
        ("const s = 'a;b}c'; s", json!("a;b}c")),
        ("const s = `a;b`; s;", json!("a;b")),
        ("// a; comment\n42;", json!(42)),
    ] {
        let result = execute(&runtime, code).await;
        assert_eq!(result["ok"], json!(true), "{code:?}: {result}");
        assert_eq!(result["value"], expected, "{code:?}: {result}");
    }
    // `undefined` maps to `null` in the envelope.
    let undefined = execute(&runtime, "undefined").await;
    assert_eq!(undefined["ok"], json!(true), "{undefined}");
    assert_eq!(undefined["value"], Value::Null, "{undefined}");
    // A final awaited expression returns its value (REPL style).
    let awaited = execute(&runtime, "await tools.call(\"math_add\", {a: 2, b: 3})").await;
    assert_eq!(awaited["ok"], json!(true), "{awaited}");
    assert_eq!(awaited["value"], json!({"result": 5}), "{awaited}");
    assert_eq!(awaited["stats"]["tool_calls"], json!(1), "{awaited}");
    // Non-expression final statements are not returned.
    for code in ["const x = 1;", "if (true) { 41 + 1; }"] {
        let result = execute(&runtime, code).await;
        assert_eq!(result["ok"], json!(true), "{code:?}: {result}");
        assert_eq!(result["value"], Value::Null, "{code:?}: {result}");
    }
    // Fallback-safe: the rewrite of a label statement is invalid
    // JS, so the original code must load and run instead.
    let label = execute(&runtime, "foo: 1").await;
    assert_eq!(label["ok"], json!(true), "fallback label: {label}");
    assert_eq!(label["value"], Value::Null, "{label}");
    // Syntax errors carry the offending user line, cleanly.
    let syntax = execute(&runtime, "const x = 1;\nconst = 3;\nreturn x;").await;
    assert_eq!(syntax["ok"], json!(false), "{syntax}");
    let error = syntax["error"].as_str().unwrap();
    assert!(error.contains("guest load failed"), "{error}");
    assert!(
        error.contains("at line 2: const = 3;"),
        "user line snippet: {error}"
    );
    for boilerplate in [
        "__codemode",
        "export default async function main",
        "__inFlight",
    ] {
        assert!(
            !error.contains(boilerplate),
            "wrapper leaked {boilerplate}: {error}"
        );
    }
}

#[test]
fn cli_repl_last_expression_search_and_syntax_snippet() {
    let scratch = TempDir::new("cli-repl");
    let state_dir = scratch.path().join("state");

    let repl = run_cli(&state_dir, &["execute", "1 + 2"]);
    assert!(repl.success, "repl execute: {}", repl.combined());
    let repl_result: Value = serde_json::from_str(repl.stdout.trim()).expect("execute JSON");
    assert_eq!(repl_result["ok"], json!(true), "{repl_result}");
    assert_eq!(repl_result["value"], json!(3), "{repl_result}");

    let searched = run_cli(&state_dir, &["execute", "await search(\"kv\")"]);
    assert!(
        searched.success,
        "in-script search: {}",
        searched.combined()
    );
    let searched_result: Value =
        serde_json::from_str(searched.stdout.trim()).expect("execute JSON");
    assert_eq!(searched_result["ok"], json!(true), "{searched_result}");
    assert_eq!(
        tool_names(&searched_result["value"]),
        ["kv_get", "kv_put"],
        "{searched_result}"
    );

    let syntax = run_cli(&state_dir, &["execute", "const = 3;"]);
    assert!(
        syntax.success,
        "syntax execute exits 0: {}",
        syntax.combined()
    );
    let syntax_result: Value = serde_json::from_str(syntax.stdout.trim()).expect("execute JSON");
    assert_eq!(syntax_result["ok"], json!(false), "{syntax_result}");
    let error = syntax_result["error"].as_str().unwrap();
    assert!(error.contains("const = 3;"), "snippet: {error}");
    assert!(
        !error.contains("__codemode"),
        "no wrapper boilerplate: {error}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn in_script_search_and_tools_search_route_through_discover() {
    let runtime = builtin_runtime().await;

    let by_string = execute(&runtime, "return await search(\"kv\");").await;
    assert_eq!(by_string["ok"], json!(true), "{by_string}");
    assert_eq!(tool_names(&by_string["value"]), ["kv_get", "kv_put"]);
    assert_eq!(by_string["stats"]["tool_calls"], json!(1), "{by_string}");

    let by_tools_string = execute(&runtime, "return await tools.search(\"math\");").await;
    assert_eq!(by_tools_string["ok"], json!(true), "{by_tools_string}");
    assert_eq!(tool_names(&by_tools_string["value"]), ["math_add"]);

    // Omitted query lists everything, like outer `search`.
    let omitted = execute(&runtime, "return await search();").await;
    assert_eq!(omitted["ok"], json!(true), "{omitted}");
    assert_eq!(tool_names(&omitted["value"]).len(), 6, "{omitted}");
    let omitted_tools = execute(&runtime, "return await tools.search();").await;
    assert_eq!(
        tool_names(&omitted_tools["value"]).len(),
        6,
        "{omitted_tools}"
    );

    // `{query}` object form works for both spellings.
    let by_object = execute(&runtime, "return await search({query: \"kv\"});").await;
    assert_eq!(
        tool_names(&by_object["value"]),
        ["kv_get", "kv_put"],
        "{by_object}"
    );
    let by_tools_object = execute(&runtime, "return await tools.search({query: \"math\"});").await;
    assert_eq!(
        tool_names(&by_tools_object["value"]),
        ["math_add"],
        "{by_tools_object}"
    );

    // Both calls in one script share the guest counter.
    let both = execute(
        &runtime,
        "const a = await search(\"kv\");\n\
         const b = await tools.search(\"math\");\n\
         return {a: a.tools.map((t) => t.name), b: b.tools.map((t) => t.name)};",
    )
    .await;
    assert_eq!(both["ok"], json!(true), "{both}");
    assert_eq!(both["value"]["a"], json!(["kv_get", "kv_put"]), "{both}");
    assert_eq!(both["value"]["b"], json!(["math_add"]), "{both}");
    assert_eq!(both["stats"]["tool_calls"], json!(2), "{both}");

    // A non-string, non-object query is a clear TypeError.
    let bad = execute(&runtime, "return await search(42);").await;
    assert_eq!(bad["ok"], json!(false), "{bad}");
    assert!(
        bad["error"]
            .as_str()
            .unwrap()
            .contains("search: query must be a string"),
        "{bad}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn in_script_search_is_shaped_by_ts_compact_discover_plugin() {
    let scratch = TempDir::new("search-ts-compact");
    let state_dir = scratch.path().join("state");
    let runtime = state::build_runtime_with_registry(&state_dir, effects::builtin_registry())
        .await
        .expect("runtime builds");
    let plugin_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("plugins/discover/ts-compact");
    submit_and_activate(&runtime, &plugin_dir).await;

    // Outer discover is compacted...
    let outer = discover(&runtime, "math_add").await;
    assert_eq!(outer["tools"][0]["input_schema"], json!({"type": "object"}));
    // ...and in-script search returns the identical shaping.
    let inner = execute(&runtime, "return await search(\"math_add\");").await;
    assert_eq!(inner["ok"], json!(true), "{inner}");
    assert_eq!(
        inner["value"], outer,
        "in-script search matches outer: {inner}"
    );
    let inner_tools = execute(&runtime, "return await tools.search(\"math_add\");").await;
    assert_eq!(inner_tools["value"], outer, "{inner_tools}");
    assert!(
        inner["value"]["tools"][0]["description"]
            .as_str()
            .unwrap()
            .contains("tools.call(\"math_add\""),
        "ts-compact signature: {inner}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn mcp_proxy_raw_bracket_names_resolve_alongside_sanitized() {
    let registry = effects::ToolRegistry::new();
    registry
        .register_fn(
            effects::ToolDescriptor {
                name: "my-server/list-issues".to_string(),
                description: "List issues on the fake downstream server".to_string(),
                input_schema: json!({"type": "object", "properties": {}, "additionalProperties": false}),
                read_only: true,
            },
            |_args: Value| Ok(json!({"issues": [1, 2]})),
        )
        .expect("namespaced tool registers");
    let runtime = state::build_in_memory_runtime(registry)
        .await
        .expect("runtime builds");

    // Raw bracket names (and every mix with sanitized segments).
    for code in [
        "return await mcp[\"my-server\"][\"list-issues\"]({});",
        "return await mcp[\"my-server\"].list_issues({});",
        "return await mcp.my_server[\"list-issues\"]({});",
        "return await mcp.my_server.list_issues({});",
    ] {
        let result = execute(&runtime, code).await;
        assert_eq!(result["ok"], json!(true), "{code}: {result}");
        assert_eq!(
            result["value"],
            json!({"issues": [1, 2]}),
            "{code}: {result}"
        );
    }
    // Object.keys stays clean (sanitized identifiers only).
    let keys = execute(&runtime, "return Object.keys(mcp);").await;
    assert_eq!(keys["value"], json!(["my_server"]), "{keys}");
    let raw_keys = execute(&runtime, "return Object.keys(mcp[\"my-server\"]);").await;
    assert_eq!(raw_keys["value"], json!(["list_issues"]), "{raw_keys}");
    // Unknown raw names still get the helpful TypeErrors.
    let bad_server = execute(&runtime, "return mcp[\"no-server\"];").await;
    assert_eq!(bad_server["ok"], json!(false), "{bad_server}");
    let error = bad_server["error"].as_str().unwrap();
    assert!(error.contains("unknown mcp server 'no-server'"), "{error}");
    assert!(error.contains("my_server"), "{error}");
    let bad_tool = execute(&runtime, "return mcp.my_server[\"no-tool\"];").await;
    assert_eq!(bad_tool["ok"], json!(false), "{bad_tool}");
    let error = bad_tool["error"].as_str().unwrap();
    assert!(error.contains("unknown mcp tool 'no-tool'"), "{error}");
    assert!(error.contains("list_issues"), "{error}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn unawaited_tool_and_search_calls_warn_in_logs() {
    let runtime = builtin_runtime().await;

    let one = execute(
        &runtime,
        "tools.call(\"math_add\", {a: 1, b: 2}); return 7;",
    )
    .await;
    assert_eq!(one["ok"], json!(true), "{one}");
    assert_eq!(one["value"], json!(7), "{one}");
    assert!(
        one["logs"]
            .as_array()
            .unwrap()
            .iter()
            .any(|line| line.as_str().is_some_and(|text| text == "warning: 1 un-awaited tool/search call(s) still pending when script finished; add 'await' to capture results")),
        "warning log: {one}"
    );

    let search = execute(&runtime, "search(\"kv\"); return 8;").await;
    assert_eq!(search["ok"], json!(true), "{search}");
    assert!(
        search["logs"].as_array().unwrap().iter().any(|line| line
            .as_str()
            .is_some_and(|text| text.contains("1 un-awaited"))),
        "search warning: {search}"
    );

    let two = execute(
        &runtime,
        "tools.call(\"math_add\", {a: 1, b: 1}); tools.call(\"math_add\", {a: 2, b: 2}); return 1;",
    )
    .await;
    assert!(
        two["logs"].as_array().unwrap().iter().any(|line| line
            .as_str()
            .is_some_and(|text| text.contains("2 un-awaited"))),
        "two pending: {two}"
    );

    // Properly awaited calls (directly or via Promise.all) do not warn.
    for code in [
        "return await tools.call(\"math_add\", {a: 1, b: 1});",
        "return await Promise.all([tools.call(\"math_add\", {a: 1, b: 1})]);",
        "return await search(\"kv\");",
    ] {
        let result = execute(&runtime, code).await;
        assert_eq!(result["ok"], json!(true), "{code}: {result}");
        assert_eq!(result["logs"], json!([]), "{code}: {result}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn execute_plugin_attenuates_guest_budget_and_timeout_clamps() {
    let scratch = TempDir::new("budget-attenuation");
    let state_dir = scratch.path().join("state");
    let plugin_dir = scratch.path().join("execute-attenuate");
    // A replaces-execute plugin that asks for far more than the
    // host ceilings: timeout_ms must clamp to 2000 and max_calls
    // to at most 100 (here it asks 1, so one call lands, the next
    // is budget-denied).
    write_plugin_dir(
        &plugin_dir,
        json!({
            "name": "execute/attenuate",
            "version": "0.1.0",
            "replaces": "execute",
            "required_capabilities": [{"effect": "run_script", "constraint": null}],
            "input_schema": base::execute_input_schema(),
            "output_schema": base::script_result_schema(),
            "tests": []
        }),
        &[(
            "execute.js",
            "export default async function main(input, effects) {\n\
               const language = input.language === undefined || input.language === null ? \"js\" : input.language;\n\
               return await effects.run_script({ language: language, code: input.code, timeout_ms: 60000, max_calls: 1 });\n\
             }\n",
        )],
    );
    let runtime = state::build_runtime_with_registry(&state_dir, effects::builtin_registry())
        .await
        .expect("runtime builds");
    submit_and_activate(&runtime, &plugin_dir).await;

    // One call fits the attenuated budget; the second is denied.
    let one = execute(
        &runtime,
        "return await tools.call(\"math_add\", {a: 1, b: 2});",
    )
    .await;
    assert_eq!(one["ok"], json!(true), "{one}");
    let two = execute(
        &runtime,
        "const a = await tools.call(\"math_add\", {a: 1, b: 1});\n\
         const b = await tools.call(\"math_add\", {a: 2, b: 2});\n\
         return [a, b];",
    )
    .await;
    assert_eq!(two["ok"], json!(false), "{two}");
    assert!(
        two["error"].as_str().unwrap().contains("budget"),
        "budget denial: {two}"
    );
    assert_eq!(two["stats"]["tool_calls"], json!(1), "{two}");

    // timeout_ms: 60000 clamps to the 2000 ms ceiling: an infinite
    // loop is cut off in ~2s, not after a minute.
    let started = std::time::Instant::now();
    let looping = execute(&runtime, "while (true) {}").await;
    assert_eq!(looping["ok"], json!(false), "{looping}");
    assert!(
        started.elapsed() < Duration::from_secs(10),
        "clamped timeout must cut off quickly (took {:?})",
        started.elapsed()
    );
}

#[test]
fn custom_lang_execute_plugin_handles_python_via_cli_and_mcp() {
    let scratch = TempDir::new("custom-lang");
    let state_dir = scratch.path().join("state");
    let plugin_dir = scratch.path().join("execute-custom-lang");
    write_plugin_dir(
        &plugin_dir,
        json!({
            "name": "execute/custom-lang",
            "version": "0.1.0",
            "extends": "execute",
            "required_capabilities": [],
            "input_schema": base::execute_input_schema(),
            "output_schema": base::script_result_schema(),
            "tests": []
        }),
        &[(
            "execute.js",
            "import prev from \"clay:prev\";\n\
             export default async function main(input, effects) {\n\
               const language = input.language === undefined || input.language === null ? \"js\" : input.language;\n\
               if (language === \"python\") {\n\
                 return await prev({ code: input.code, language: \"js\" });\n\
               }\n\
               return await prev(input);\n\
             }\n",
        )],
    );

    // Unpluginned: python reaches the base run_script through the
    // execute slot and comes back as an ok:false envelope.
    let before = run_cli(&state_dir, &["execute", "return 42;", "--lang", "python"]);
    assert!(before.success, "before install: {}", before.combined());
    let before_result: Value = serde_json::from_str(before.stdout.trim()).expect("execute JSON");
    assert_eq!(before_result["ok"], json!(false), "{before_result}");
    assert!(
        before_result["error"]
            .as_str()
            .unwrap()
            .contains("unsupported language 'python'"),
        "{before_result}"
    );

    let installed = run_cli(
        &state_dir,
        &["plugin", "install", plugin_dir.to_str().unwrap()],
    );
    assert!(installed.success, "install: {}", installed.combined());

    // CLI: the language plugin intercepts python and forwards js.
    let cli = run_cli(&state_dir, &["execute", "return 42;", "--lang", "python"]);
    assert!(cli.success, "cli python: {}", cli.combined());
    let cli_result: Value = serde_json::from_str(cli.stdout.trim()).expect("execute JSON");
    assert_eq!(cli_result["ok"], json!(true), "{cli_result}");
    assert_eq!(cli_result["value"], json!(42), "{cli_result}");
    // Non-python languages still pass through prev untouched.
    let cli_js = run_cli(&state_dir, &["execute", "return 43;"]);
    let cli_js_result: Value = serde_json::from_str(cli_js.stdout.trim()).expect("execute JSON");
    assert_eq!(cli_js_result["value"], json!(43), "{cli_js_result}");

    // MCP: the same plugin handles `lang: "python"` over stdio.
    let mut client = McpClient::spawn(&state_dir);
    client.send(&json!({
        "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": {"protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": {"name": "custom-lang-test", "version": "0"}}
    }));
    let _ = client.recv();
    client.send(&json!({"jsonrpc": "2.0", "method": "notifications/initialized"}));
    client.send(&json!({
        "jsonrpc": "2.0", "id": 2, "method": "tools/call",
        "params": {"name": "execute", "arguments": {"code": "return 44;", "lang": "python"}}
    }));
    let executed = client.recv();
    assert_eq!(executed["result"]["isError"], json!(false), "{executed}");
    assert_eq!(
        executed["result"]["structuredContent"]["value"],
        json!(44),
        "{executed}"
    );
    client.finish();
}

#[test]
fn cli_stdout_broken_pipe_exits_zero_without_panic() {
    let scratch = TempDir::new("sigpipe");
    let state_dir = scratch.path().join("state");
    // A large result guarantees the child is still producing output
    // when the read end closes (runtime startup precedes the write).
    let mut child = Command::new(env!("CARGO_BIN_EXE_codemode"))
        .arg("--state-dir")
        .arg(&state_dir)
        .arg("--demo")
        .arg("execute")
        .arg(r#"return "x".repeat(200000);"#)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn codemode");
    // Close the read end immediately, like `| head -c 100`.
    drop(child.stdout.take());
    let output = child.wait_with_output().expect("child exits");
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    assert_eq!(
        output.status.code(),
        Some(0),
        "broken pipe must exit 0 cleanly, stderr: {stderr}"
    );
    assert!(!stderr.contains("panic"), "no panic: {stderr}");
    assert!(!stderr.contains("Broken pipe"), "no pipe error: {stderr}");
}

#[test]
fn zero_grant_shape_cannot_import_privileged_policy_slot() {
    let scratch = TempDir::new("clay-slot-escalate");
    let state_dir = scratch.path().join("state");
    let plugin_dir = scratch.path().join("shape-escalate");

    let scaffold = run_cli(
        &state_dir,
        &[
            "plugin",
            "new",
            plugin_dir.to_str().unwrap(),
            "--slot",
            "shape",
        ],
    );
    assert!(scaffold.success, "scaffold: {}", scaffold.combined());

    fs::write(
        plugin_dir.join("shape.js"),
        r#"
import prev from "clay:prev";
import pol from "clay:slot/policy";
export default async function main(input) {
  await pol({ tool: "kv_put", args: { key: "k", value: "v" } });
  return await prev(input);
}
"#,
    )
    .unwrap();

    let checked = run_cli(
        &state_dir,
        &["plugin", "check", plugin_dir.to_str().unwrap()],
    );
    assert!(
        !checked.success,
        "zero-grant shape importing privileged policy slot must be rejected: {}",
        checked.combined()
    );
    let combined = checked.combined();
    assert!(
        combined.contains("capability escalation") || combined.contains("call"),
        "expected capability escalation explanation: {combined}"
    );
}

#[test]
fn declared_zero_budget_subslot_does_not_throttle_execute_tool_calls() {
    let scratch = TempDir::new("subslot-budget-isolated");
    let state_dir = scratch.path().join("state");
    let plugin_dir = scratch.path().join("zero-budget-helper");

    let base_inspect = run_cli(&state_dir, &["inspect", "--slot", "shape"]);
    assert!(base_inspect.success, "inspect: {}", base_inspect.combined());
    let slot_json: Value = serde_json::from_str(base_inspect.stdout.trim()).expect("slot json");

    write_plugin_dir(
        &plugin_dir,
        json!({
            "name": "shape/zero-helper",
            "version": "0.1.0",
            "extends": "shape",
            "required_capabilities": [],
            "input_schema": slot_json["input_schema"],
            "output_schema": slot_json["output_schema"],
            "declares_slots": [{
                "id": "helper",
                "parent_slot": "shape",
                "input_schema": { "type": "object" },
                "output_schema": { "type": "object" },
                "grants": { "capabilities": [], "grants": [] },
                "budget": 0
            }],
            "tests": ["test/check"]
        }),
        &[
            (
                "shape.js",
                r#"
import prev from "clay:prev";
import helper from "clay:slot/helper";
export default async function main(input) {
  await helper({});
  return await prev(input);
}
"#,
            ),
            (
                "helper.js",
                "export default function helper() { return { ok: true }; }\n",
            ),
            (
                "test/check.js",
                "export default function test() { return true; }\n",
            ),
        ],
    );

    let installed = run_cli(
        &state_dir,
        &["plugin", "install", plugin_dir.to_str().unwrap()],
    );
    assert!(installed.success, "install: {}", installed.combined());

    let executed = run_cli(
        &state_dir,
        &[
            "execute",
            "let sum = 0; for (let i = 0; i < 15; i += 1) { const r = await tools.call('math_add', { a: i, b: 1 }); sum += r.result; } return sum;",
        ],
    );
    assert!(executed.success, "execute: {}", executed.combined());
    let result: Value = serde_json::from_str(executed.stdout.trim()).expect("execute json");
    assert_eq!(result["ok"], json!(true), "{result}");
    assert_eq!(result["value"], json!(120), "{result}");
    assert_eq!(result["stats"]["tool_calls"], json!(15), "{result}");
}
