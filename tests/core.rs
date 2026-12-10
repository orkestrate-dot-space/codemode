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

    let lang = run_cli(&state_dir, &["execute", "return 1;", "--lang", "python"]);
    assert!(lang.success, "execute --lang failed: {}", lang.stderr);
    let rejected: Value = serde_json::from_str(lang.stdout.trim()).expect("execute prints JSON");
    assert_eq!(rejected["ok"], json!(false));
    assert!(
        rejected["error"]
            .as_str()
            .unwrap()
            .contains("unsupported language"),
        "rejected: {rejected}"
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

    // The unsupported-language envelope carries no stale version wording.
    let lang = run_cli(&state_dir, &["execute", "return 1;", "--lang", "python"]);
    assert!(lang.success, "execute --lang failed: {}", lang.stderr);
    let rejected: Value = serde_json::from_str(lang.stdout.trim()).expect("execute prints JSON");
    let rejected_error = rejected["error"].as_str().expect("error message");
    assert!(
        rejected_error.contains("unsupported language"),
        "rejected: {rejected}"
    );
    assert!(
        !rejected_error.contains("v0.1"),
        "stale version wording in error: {rejected_error}"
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

    // USAGE and SKILL_TEXT document `return <value>;` semantics,
    // the stdin/`--file` code sources, and the default guest limits.
    let skill = run_cli(&state_dir, &["skill"]);
    assert!(skill.success, "skill failed: {}", skill.combined());
    for needle in [
        "return <value>;",
        "expression-only scripts",
        "return `null`",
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
