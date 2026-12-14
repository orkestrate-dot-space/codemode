//! Binary-driven closed-loop test for the five codemode starter
//! overlays: drives the compiled `codemode` CLI through
//! separate OS processes with a temp `--state-dir`, so persistence
//! across processes and zero-trusted re-admission on every startup
//! are exercised for real.
//!
//! Steps: base behavior (search, flaky failure, `delete_item`
//! allowed, `while (true)` hits the guest wall-time limit) →
//! `codemode plugin install discover/ts-compact` → stacked
//! `policy/read-only` + `policy/retry-idempotent` →
//! `shape/truncate-8kb` → `lint/no-while-true` (declared `lint`
//! sub-slot) → negative admission attempts via `plugin install`
//! (escalated grants) → `plugin remove` everything and verify
//! base behavior returns.
//!
//! Step 6c (rejected submissions in `inspect` admissions) has two
//! halves, because each CLI process rebuilds its runtime from the
//! persisted *active* stack only: the CLI records rejected installs
//! in `<state-dir>/history.jsonl` (asserted in the binary flow),
//! and a second test below submits the same rejected overlays to a
//! live runtime and asserts they appear in `Runtime::inspect()`
//! admissions — the same snapshot the `inspect` command prints.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

use clay_core::{AdmissionOutcome, CheckKind};
use codemode::{effects, state};
use serde_json::{json, Value};

// -- Harness -------------------------------------------------------------------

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

/// Unique temp directory under the OS temp dir, removed on drop.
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

fn run_cli(state_dir: &Path, args: &[&str]) -> Outcome {
    let output = Command::new(env!("CARGO_BIN_EXE_codemode"))
        .arg("--state-dir")
        .arg(state_dir)
        .arg("--demo")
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

fn search(state_dir: &Path, query: &str) -> Value {
    let out = run_cli(state_dir, &["search", query]);
    parse_stdout(&out, "search")
}

fn execute(state_dir: &Path, code: &str) -> Value {
    let out = run_cli(state_dir, &["execute", code]);
    parse_stdout(&out, "execute")
}

fn inspect(state_dir: &Path) -> Value {
    let out = run_cli(state_dir, &["inspect"]);
    parse_stdout(&out, "inspect")
}

fn plugin_list_text(state_dir: &Path) -> String {
    let out = run_cli(state_dir, &["plugin", "list"]);
    assert!(out.success, "plugin list failed: {}", out.combined());
    out.stdout
}

fn shipped(relative: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join(relative)
}

fn install_overlay(state_dir: &Path, relative_dir: &str, name: &str) {
    let dir = shipped(relative_dir);
    let installed = run_cli(state_dir, &["plugin", "install", dir.to_str().unwrap()]);
    assert!(
        installed.success,
        "plugin install {name} failed: {}",
        installed.combined()
    );
    assert!(
        installed.stdout.contains("installed and activated"),
        "plugin install {name} output: {}",
        installed.stdout
    );
}

fn remove_overlay(state_dir: &Path, name: &str) {
    let removed = run_cli(state_dir, &["plugin", "remove", name]);
    assert!(
        removed.success,
        "plugin remove {name} failed: {}",
        removed.combined()
    );
}

fn error_text(result: &Value) -> &str {
    result["error"].as_str().expect("error is a string")
}

// -- Ad-hoc negative overlays ----------------------------------------------------

/// The `ScriptResult` envelope schema (mirrors `src/base.rs`).
fn script_result_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "ok": {"type": "boolean"},
            "value": {},
            "logs": {"type": "array", "items": {"type": "string"}},
            "error": {"type": ["string", "null"]},
            "stats": {
                "type": "object",
                "properties": {
                    "duration_ms": {"type": "integer"},
                    "tool_calls": {"type": "integer"}
                },
                "required": ["duration_ms", "tool_calls"],
                "additionalProperties": false
            }
        },
        "required": ["ok", "value", "logs", "error", "stats"],
        "additionalProperties": false
    })
}

fn execute_input_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "code": {"type": "string"},
            "language": {"type": "string"}
        },
        "required": ["code"],
        "additionalProperties": false
    })
}

fn write_overlay(dir: &Path, manifest: &Value, files: &[(&str, &str)]) {
    fs::create_dir_all(dir).unwrap();
    fs::write(
        dir.join("manifest.json"),
        serde_json::to_string_pretty(manifest).unwrap(),
    )
    .unwrap();
    for (file, source) in files {
        fs::write(dir.join(file), source).unwrap();
    }
}

/// (a) A `shape` overlay requesting the `call` effect: `shape` is
/// granted nothing, so admission must reject it at the capability
/// check. (b) An `execute` overlay declaring a new `audit2`
/// sub-slot with a `call` grant but `parent_slot: null`:
/// escalation (a granted sub-slot must attenuate from a parent).
/// Returns the two overlay directories.
fn write_negative_overlays(root: &Path) -> (PathBuf, PathBuf) {
    let shape_dir = root.join("shape-needs-call");
    let shape_manifest = json!({
        "name": "shape/needs-call",
        "version": "0.1.0",
        "replaces": "shape",
        "required_capabilities": [{"effect": "call", "constraint": null}],
        "input_schema": script_result_schema(),
        "output_schema": script_result_schema(),
        "tests": []
    });
    write_overlay(
        &shape_dir,
        &shape_manifest,
        &[(
            "shape.js",
            "export default function main(input, effects) { return input; }\n",
        )],
    );

    let escalated_dir = root.join("escalated-lint");
    let escalated_manifest = json!({
        "name": "lint/escalated-grants",
        "version": "0.1.0",
        "extends": "execute",
        "required_capabilities": [],
        "input_schema": execute_input_schema(),
        "output_schema": script_result_schema(),
        "declares_slots": [{
            "id": "audit2",
            "parent_slot": null,
            "input_schema": {
                "type": "object",
                "properties": {"code": {"type": "string"}},
                "required": ["code"],
                "additionalProperties": false
            },
            "output_schema": {
                "type": "object",
                "properties": {
                    "allowed": {"type": "boolean"},
                    "reason": {"type": ["string", "null"]}
                },
                "required": ["allowed", "reason"],
                "additionalProperties": false
            },
            "grants": {
                "capabilities": [],
                "grants": [{"effect": "call", "constraint": null}]
            },
            "budget": 10
        }],
        "tests": []
    });
    write_overlay(
        &escalated_dir,
        &escalated_manifest,
        &[
            (
                "execute.js",
                "import prev from \"clay:prev\";\n\
                 export default async function main(input, effects) {\n\
                   return await prev(input);\n\
                 }\n",
            ),
            (
                "audit2.js",
                "export default function audit2(input, effects) {\n\
                   return { allowed: true, reason: null };\n\
                 }\n",
            ),
        ],
    );

    (shape_dir, escalated_dir)
}

// -- Binary-driven closed loop ---------------------------------------------------

#[test]
fn closed_loop_all_five_starter_overlays() {
    let scratch = TempDir::new("closed-loop");
    let state = scratch.path().join("state");

    // 1. Base behavior. Each CLI invocation is a fresh process (and
    //    fresh demo registry), so counters/stores reset per call;
    //    multi-call scripts stay within one process.
    let base_search = search(&state, "math");
    assert_eq!(base_search["tools"][0]["name"], json!("math_add"));
    assert!(
        base_search["tools"][0]["description"]
            .as_str()
            .unwrap()
            .starts_with("Add two numbers"),
        "base description: {base_search}"
    );
    assert_eq!(plugin_list_text(&state).trim(), "(base only)");

    // flaky_ping fails transiently on its first attempt in-process.
    let flaky = execute(&state, r#"return await tools.call("flaky_ping", {});"#);
    assert_eq!(flaky["ok"], json!(false), "base flaky: {flaky}");
    assert!(
        error_text(&flaky).contains("transient"),
        "base flaky error: {flaky}"
    );

    // delete_item is allowed by the base policy.
    let deleted = execute(
        &state,
        r#"await tools.call("kv_put", {key: "victim", value: 1});
           return await tools.call("delete_item", {key: "victim"});"#,
    );
    assert_eq!(deleted["ok"], json!(true), "base delete: {deleted}");
    assert_eq!(deleted["value"]["deleted"], json!(true));

    // while (true) runs until the guest wall-time limit (~2s).
    let spun = execute(&state, "while (true) {}");
    assert_eq!(spun["ok"], json!(false), "base spin: {spun}");
    assert!(
        error_text(&spun).contains("wall-time"),
        "base spin error: {spun}"
    );
    assert!(
        spun["stats"]["duration_ms"].as_u64().unwrap_or(0) >= 1000,
        "base spin duration proves the guest ran: {spun}"
    );

    // 2. discover/ts-compact: search now renders .d.ts signatures
    //    (embedded in `description`; the output schema is pinned).
    install_overlay(&state, "plugins/discover/ts-compact", "discover/ts-compact");
    let compact = search(&state, "math");
    let description = compact["tools"][0]["description"].as_str().unwrap();
    assert!(
        description.starts_with(
            r#"tools.call("math_add", args: { a: number; b: number }): Promise<unknown>;"#
        ),
        "ts-compact signature: {description}"
    );
    assert!(
        description.contains("Add two numbers"),
        "signature: {description}"
    );
    assert_eq!(compact["tools"][0]["read_only"], json!(true));

    // 3. policy stacking: read-only activates first, retry on top.
    install_overlay(&state, "plugins/policy/read-only", "policy/read-only");
    install_overlay(
        &state,
        "plugins/policy/retry-idempotent",
        "policy/retry-idempotent",
    );
    let stack = plugin_list_text(&state);
    assert!(
        stack.lines().any(|line| line == "policy/read-only")
            && stack.lines().any(|line| line == "policy/retry-idempotent"),
        "policy stack: {stack}"
    );

    let blocked_delete = execute(
        &state,
        r#"return await tools.call("delete_item", {key: "victim"});"#,
    );
    assert_eq!(
        blocked_delete["ok"],
        json!(false),
        "blocked: {blocked_delete}"
    );
    let block_error = error_text(&blocked_delete);
    assert!(
        block_error.contains("policy/read-only")
            && block_error.contains("delete_item")
            && block_error.contains("blocked")
            && block_error.contains("codemode plugin remove policy/read-only"),
        "read-only error is self-correcting: {block_error}"
    );

    let blocked_put = execute(
        &state,
        r#"return await tools.call("kv_put", {key: "k", value: 1});"#,
    );
    assert_eq!(
        blocked_put["ok"],
        json!(false),
        "blocked put: {blocked_put}"
    );
    assert!(
        error_text(&blocked_put).contains("kv_put"),
        "kv_put block: {blocked_put}"
    );

    // flaky_ping now succeeds transparently via the retry layer
    // (first attempt fails transiently, the retry succeeds).
    let retried = execute(&state, r#"return await tools.call("flaky_ping", {});"#);
    assert_eq!(retried["ok"], json!(true), "retried flaky: {retried}");
    assert_eq!(retried["value"]["pong"], json!(true));
    assert_eq!(retried["value"]["attempts"], json!(2));

    // Read-only tools still flow through both policy layers.
    let allowed = execute(
        &state,
        r#"return await tools.call("math_add", {a: 40, b: 2});"#,
    );
    assert_eq!(allowed["ok"], json!(true), "allowed call: {allowed}");
    assert_eq!(allowed["value"]["result"], json!(42));

    // 4. shape/truncate-8kb: secrets scrubbed, huge strings cut.
    install_overlay(&state, "plugins/shape/truncate-8kb", "shape/truncate-8kb");
    let shaped = execute(
        &state,
        r#"console.log("x".repeat(9000));
           return await tools.call("echo_secret", {text: "sk-abcdefghijklmnop Bearer abcdefghij.klm gho_abcdefghijklmnop"});"#,
    );
    assert_eq!(shaped["ok"], json!(true), "shaped: {shaped}");
    assert_eq!(
        shaped["value"]["text"],
        json!("sk-[REDACTED] Bearer [REDACTED] gho_[REDACTED]"),
        "secrets scrubbed: {shaped}"
    );
    let long_log = shaped["logs"][0].as_str().unwrap();
    assert!(long_log.len() < 9000, "log truncated to {}", long_log.len());
    assert!(
        long_log.contains("[truncated by shape/truncate-8kb"),
        "truncation marker: {}",
        &long_log[long_log.len().saturating_sub(80)..]
    );
    assert!(long_log.starts_with("xxxx"), "log prefix kept");

    let huge_value = execute(&state, r#"return "y".repeat(9000);"#);
    assert_eq!(huge_value["ok"], json!(true), "huge value: {huge_value}");
    let value_text = huge_value["value"].as_str().unwrap();
    assert!(
        value_text.len() < 9000,
        "value truncated to {}",
        value_text.len()
    );
    assert!(value_text.contains("[truncated by shape/truncate-8kb"));

    // 5. lint/no-while-true: the declared `lint` sub-slot rejects
    //    the script BEFORE run_script (zeroed stats, lint error —
    //    contrast the base wall-time envelope from step 1).
    install_overlay(&state, "plugins/lint/no-while-true", "lint/no-while-true");
    for code in ["while (true) {}", "while(true){}"] {
        let linted = execute(&state, code);
        assert_eq!(linted["ok"], json!(false), "linted {code}: {linted}");
        let lint_error = error_text(&linted);
        assert!(
            lint_error.contains("lint/no-while-true")
                && lint_error.contains("while (true)")
                && lint_error.contains("not run"),
            "lint error for {code}: {lint_error}"
        );
        assert_eq!(linted["stats"]["duration_ms"], json!(0), "linted: {linted}");
        assert_eq!(linted["stats"]["tool_calls"], json!(0), "linted: {linted}");
        assert_eq!(linted["value"], Value::Null);
    }

    // Normal scripts still run (through prev -> run_script -> shape).
    let normal = execute(
        &state,
        r#"return await tools.call("math_add", {a: 1, b: 2});"#,
    );
    assert_eq!(normal["ok"], json!(true), "normal after lint: {normal}");
    assert_eq!(normal["value"]["result"], json!(3));

    // inspect shows the declared lint sub-slot with empty grants.
    let snapshot = inspect(&state);
    let active_names: Vec<&str> = snapshot["active_overlays"]
        .as_array()
        .expect("active_overlays array")
        .iter()
        .map(|overlay| overlay["name"].as_str().expect("overlay name"))
        .collect();
    assert_eq!(
        active_names,
        [
            "discover/ts-compact",
            "policy/read-only",
            "policy/retry-idempotent",
            "shape/truncate-8kb",
            "lint/no-while-true",
        ],
        "activation order: {snapshot}"
    );
    let lint_slot = &snapshot["slots"]["lint"];
    assert!(
        lint_slot.is_object(),
        "lint slot present in inspect: {snapshot}"
    );
    assert_eq!(lint_slot["declared_by"], json!("lint/no-while-true"));
    assert_eq!(lint_slot["grants"], json!([]), "lint grants: {lint_slot}");
    assert_eq!(
        lint_slot["effective_grants"],
        json!([]),
        "lint effective grants: {lint_slot}"
    );
    assert_eq!(lint_slot["budget_ceiling"], json!(100));
    assert_eq!(lint_slot["layers"][0]["kind"], json!("declared"));

    // 6. Negative admission (binary half): escalated overlays are
    //    rejected by `plugin install` with the capability reason; the
    //    active list is unchanged; the CLI records both rejected
    //    installs in history.jsonl. The
    //    inspect-admissions half is the live-runtime test below.
    let before = plugin_list_text(&state);
    let adhoc = scratch.path().join("adhoc");
    let (shape_negative, escalated_negative) = write_negative_overlays(&adhoc);

    let shape_rejected = run_cli(
        &state,
        &["plugin", "install", shape_negative.to_str().unwrap()],
    );
    assert!(!shape_rejected.success, "shape/needs-call admitted");
    let combined = shape_rejected.combined();
    assert!(combined.contains("capability"), "reason: {combined}");
    assert!(
        combined.contains("requires effect 'call'") && combined.contains("not granted"),
        "reason: {combined}"
    );

    let escalated_rejected = run_cli(
        &state,
        &["plugin", "install", escalated_negative.to_str().unwrap()],
    );
    assert!(!escalated_rejected.success, "escalated sub-slot admitted");
    let combined = escalated_rejected.combined();
    assert!(combined.contains("capability"), "reason: {combined}");
    assert!(
        combined.contains("parent_slot is None") && combined.contains("audit2"),
        "reason: {combined}"
    );
    assert!(
        combined.contains("\"call\""),
        "escalation names the effect: {combined}"
    );
    assert_eq!(
        plugin_list_text(&state),
        before,
        "active plugins changed after rejections"
    );
    assert_eq!(
        inspect(&state)["slots"]["lint"]["declared_by"],
        json!("lint/no-while-true"),
        "serving plugins survived rejected installs"
    );

    let history = fs::read_to_string(state.join("history.jsonl")).expect("history.jsonl");
    for name in ["shape/needs-call", "lint/escalated-grants"] {
        let recorded = history.lines().any(|line| {
            serde_json::from_str::<Value>(line).is_ok_and(|record| {
                record["event"] == json!("install")
                    && record["outcome"] == json!("rejected")
                    && record["plugin"] == json!(name)
            })
        });
        assert!(
            recorded,
            "history.jsonl records rejected install of {name}:\n{history}"
        );
    }

    // 7. Remove everything (only the declarer uses `lint`);
    //    base returns.
    for name in [
        "lint/no-while-true",
        "shape/truncate-8kb",
        "policy/retry-idempotent",
        "policy/read-only",
        "discover/ts-compact",
    ] {
        remove_overlay(&state, name);
    }
    assert_eq!(plugin_list_text(&state).trim(), "(base only)");
    assert_eq!(
        inspect(&state)["slots"]["lint"],
        Value::Null,
        "lint slot removed with its declarer"
    );

    let restored_search = search(&state, "math");
    assert!(
        restored_search["tools"][0]["description"]
            .as_str()
            .unwrap()
            .starts_with("Add two numbers"),
        "base discover again: {restored_search}"
    );

    let restored_flaky = execute(&state, r#"return await tools.call("flaky_ping", {});"#);
    assert_eq!(
        restored_flaky["ok"],
        json!(false),
        "base flaky again: {restored_flaky}"
    );
    assert!(error_text(&restored_flaky).contains("transient"));

    let restored_delete = execute(
        &state,
        r#"await tools.call("kv_put", {key: "victim", value: 1});
           return await tools.call("delete_item", {key: "victim"});"#,
    );
    assert_eq!(
        restored_delete["ok"],
        json!(true),
        "base delete again: {restored_delete}"
    );
    assert_eq!(restored_delete["value"]["deleted"], json!(true));

    // With lint dropped, while (true) spins to the wall-time limit
    // again — the sub-slot only existed while its declarer lived.
    let restored_spin = execute(&state, "while (true) {}");
    assert_eq!(
        restored_spin["ok"],
        json!(false),
        "base spin again: {restored_spin}"
    );
    assert!(
        error_text(&restored_spin).contains("wall-time"),
        "base spin again: {restored_spin}"
    );
}

// -- Step 6c: rejected submissions in inspect() admissions -------------------------
//
// The CLI `inspect` command prints `Runtime::inspect_json()` for a
// runtime rebuilt from the persisted active stack, so cross-process
// rejected installs are only visible in history.jsonl (asserted
// above). Within one live runtime, however, inspect() must record
// rejected submits alongside admitted ones (tokens stripped) —
// submit the same two negative overlays here and check.

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rejected_submissions_appear_in_inspect_admissions() {
    let scratch = TempDir::new("inspect-admissions");
    let adhoc = scratch.path().join("adhoc");
    let (shape_negative, escalated_negative) = write_negative_overlays(&adhoc);

    let runtime = state::build_in_memory_runtime(effects::builtin_registry())
        .await
        .expect("runtime builds");

    for (dir, expected_in_reason) in [
        (shape_negative.as_path(), "call"),
        (escalated_negative.as_path(), "parent_slot is None"),
    ] {
        let overlay = state::load_overlay_dir(dir).expect("negative overlay loads");
        let report = runtime.submit(overlay).await;
        assert!(!report.is_admitted(), "negative overlay admitted: {dir:?}");
        let capability = report
            .check(CheckKind::Capability)
            .expect("capability check ran");
        let reason = capability.reason.as_deref().expect("failure reason");
        assert!(
            reason.contains(expected_in_reason),
            "rejection reason {reason:?} should contain {expected_in_reason:?}"
        );
    }

    let snapshot = runtime.inspect();
    assert_eq!(
        snapshot.admissions.len(),
        2,
        "admissions: {:?}",
        snapshot.admissions
    );
    for (entry, name) in snapshot
        .admissions
        .iter()
        .zip(["shape/needs-call", "lint/escalated-grants"])
    {
        assert_eq!(entry.overlay.manifest.name.as_str(), name);
        assert_eq!(entry.outcome, AdmissionOutcome::Rejected);
        assert!(entry.admitted.is_none(), "inspect must not leak tokens");
        let capability = entry
            .check(CheckKind::Capability)
            .expect("capability check recorded");
        assert!(
            capability.reason.is_some(),
            "rejected admission {name} carries its reason"
        );
    }
    assert!(snapshot.active_overlays.is_empty(), "nothing activated");
}

#[test]
fn running_mcp_reloads_complete_stacks_and_preserves_tool_state() {
    use std::io::{BufRead, BufReader, Write};
    use std::process::Stdio;
    let dir = TempDir::new("live");
    let state = dir.path();
    let mut child = Command::new(env!("CARGO_BIN_EXE_codemode"))
        .arg("--state-dir")
        .arg(state)
        .args(["--demo", "mcp"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap());
    let mut id = 0;
    let mut rpc = |method: &str, params: Value| {
        id += 1;
        writeln!(
            input,
            "{}",
            json!({"jsonrpc":"2.0", "id":id, "method":method, "params":params})
        )
        .unwrap();
        let mut line = String::new();
        output.read_line(&mut line).unwrap();
        let response: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(response["id"], id, "{response}");
        assert!(response.get("error").is_none(), "{response}");
        response["result"].clone()
    };
    assert_eq!(
        rpc("initialize", json!({}))["serverInfo"]["version"],
        env!("CARGO_PKG_VERSION")
    );
    let save = json!({"name":"search", "arguments":{"query":"save"}});
    let put = json!({"name":"execute", "arguments":{"code":"return await tools.call('kv_put', {key:'state', value:42})"}});
    let get = json!({"name":"execute", "arguments":{"code":"return await tools.call('kv_get', {key:'state'})"}});
    assert_eq!(
        rpc("tools/call", save.clone())["structuredContent"]["tools"],
        json!([])
    );
    assert_eq!(rpc("tools/call", put.clone())["isError"], false);
    for name in ["discover/ts-compact", "policy/read-only"] {
        let result = run_cli(state, &["plugin", "install", name]);
        assert!(result.success, "{}", result.combined());
    }
    install_overlay(state, "examples/discover/aliases", "discover/aliases");
    let found = rpc("tools/call", save.clone());
    let first = &found["structuredContent"]["tools"][0];
    assert_eq!(first["name"], "kv_put");
    assert!(first["description"]
        .as_str()
        .unwrap()
        .contains("Promise<unknown>"));
    assert_eq!(rpc("tools/call", put.clone())["isError"], true);
    assert_eq!(
        rpc("tools/call", get.clone())["structuredContent"]["value"],
        42
    );

    // A candidate that would remove the policy but fails later in the
    // stack must never publish even a prefix of that candidate.
    let path = state.join("plugins/discover/aliases.json");
    let good = fs::read_to_string(&path).unwrap();
    let mut invalid: Value = serde_json::from_str(&good).unwrap();
    invalid["manifest"]["tests"] = json!([]);
    let modules = invalid["modules"].as_array_mut().unwrap();
    let entry = modules.iter_mut().find(|m| m["id"] == "discover").unwrap();
    entry["source"] = json!("export default () => ({tools:[{name:'ghost',description:'',read_only:true,input_schema:{}}]})");
    remove_overlay(state, "policy/read-only");
    let stack = fs::read(state.join("stack.json")).unwrap();
    fs::write(&path, invalid.to_string()).unwrap();
    // Model a legacy names-only restore, so the host test is what rejects it.
    fs::write(
        state.join("stack.json"),
        json!({"active":["discover/ts-compact","discover/aliases"]}).to_string(),
    )
    .unwrap();
    assert_eq!(rpc("tools/call", put.clone())["isError"], true);
    fs::write(&path, &good).unwrap();
    fs::write(state.join("stack.json"), stack).unwrap();
    assert_eq!(rpc("tools/call", put)["isError"], false);
    // An in-place edit is not an approved installation.
    fs::write(&path, good.replace("kv_put", "kv_get")).unwrap();
    assert_eq!(
        rpc("tools/call", save.clone())["structuredContent"]["tools"][0]["name"],
        "kv_put"
    );
    let mismatch = run_cli(state, &["inspect"]);
    assert!(!mismatch.success && mismatch.stderr.contains("package digest mismatch"));
    // Explicitly remove the bad package and install a reviewed revision
    // under the same name, without giving the server an intervening call.
    remove_overlay(state, "discover/aliases");
    let updated = state.join("reviewed");
    let source = shipped("examples/discover/aliases");
    fs::create_dir_all(updated.join("test")).unwrap();
    for file in [
        "discover.js",
        "manifest.json",
        "alias-fallback.js",
        "test/check.js",
    ] {
        fs::write(
            updated.join(file),
            fs::read_to_string(source.join(file))
                .unwrap()
                .replace("kv_put", "kv_get"),
        )
        .unwrap();
    }
    let install = run_cli(state, &["plugin", "install", updated.to_str().unwrap()]);
    assert!(install.success, "{}", install.combined());
    assert_eq!(
        rpc("tools/call", save.clone())["structuredContent"]["tools"][0]["name"],
        "kv_get"
    );
    remove_overlay(state, "discover/aliases");
    assert_eq!(
        rpc("tools/call", save)["structuredContent"]["tools"],
        json!([])
    );
    assert!(run_cli(state, &["plugin", "reset"]).success);
    let plain = rpc(
        "tools/call",
        json!({"name":"search","arguments":{"query":"math_add"}}),
    );
    assert!(!plain.to_string().contains("Promise<unknown>"));
    assert_eq!(rpc("tools/call", get)["structuredContent"]["value"], 42);
    drop(input);
    let exit = child.wait_with_output().unwrap();
    assert!(exit.status.success());
    let stderr = String::from_utf8_lossy(&exit.stderr);
    assert!(stderr.contains("keeping last working stack"), "{stderr}");
    assert!(
        stderr.contains("host contract 'exact search preserves tool identity'"),
        "{stderr}"
    );
    assert!(stderr.contains("package digest mismatch"), "{stderr}");
}

#[tokio::test]
async fn retired_runtime_can_be_reclaimed() {
    let owner = state::build_in_memory_runtime(effects::ToolRegistry::new())
        .await
        .unwrap();
    let weak = std::sync::Arc::downgrade(&owner);
    drop(owner);
    assert!(weak.upgrade().is_none());
}

#[test]
fn bundled_starters_install_offline_outside_the_checkout() {
    let dir = TempDir::new("bundled");
    let state = dir.path().join("state");
    for entry in serde_json::from_str::<Vec<Value>>(include_str!("../index.json")).unwrap() {
        let name = entry["name"].as_str().unwrap();
        let out = Command::new(env!("CARGO_BIN_EXE_codemode"))
            .current_dir(dir.path())
            .env("CODEMODE_GITHUB_BASE", "file:///missing")
            .arg("--state-dir")
            .arg(&state)
            .args(["plugin", "install", name])
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{name}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let plugin = state::load_plugin_dir(&shipped(entry["source"].as_str().unwrap())).unwrap();
        assert_eq!(
            state::load_persisted_overlay(&state, plugin.name()).unwrap(),
            plugin
        );
    }
}

#[test]
fn contracts_enforced_before_persistence_and_on_legacy_restore() {
    let scratch = TempDir::new("contracts");
    let state = &scratch.path().join("state");
    let dir = scratch.path().join("format");
    let package = dir.to_str().unwrap();
    let new = run_cli(
        state,
        &["plugin", "new", package, "--slot", "shape", "--replaces"],
    );
    assert!(new.success, "{}", new.combined());
    let mut manifest: Value =
        serde_json::from_slice(&fs::read(dir.join("manifest.json")).unwrap()).unwrap();
    assert_eq!(manifest["compatibility"]["slots"]["shape"], "=1.0.0");
    manifest["tests"] = json!([]);
    manifest["compatibility"]["slots"]["shape"] = json!("^2.0.0");
    fs::write(dir.join("manifest.json"), manifest.to_string()).unwrap();
    let rejected = run_cli(state, &["plugin", "check", package]);
    assert!(
        !rejected.success && rejected.combined().contains("requires contract"),
        "{}",
        rejected.combined()
    );
    assert!(!state.exists());
    manifest["compatibility"]["slots"]["shape"] = json!("^1.0.0");
    fs::write(dir.join("manifest.json"), manifest.to_string()).unwrap();
    // Valid output shape, but changes a failure into a success.
    fs::write(
        dir.join("shape.js"),
        "export default function shape(input){ return {...input,ok:true,error:null}; }",
    )
    .unwrap();
    for op in ["check", "install"] {
        let rejected = run_cli(state, &["plugin", op, package]);
        assert!(
            !rejected.success
                && rejected
                    .combined()
                    .contains("formatting preserves failure status"),
            "{}",
            rejected.combined()
        );
        assert!(!state.join("stack.json").exists());
    }
    let mut bad = state::load_plugin_dir(&dir).unwrap();
    bad.manifest.compatibility = None;
    state::persist_overlay(state, &bad).unwrap();
    let old = json!({"active":[bad.name()]}).to_string();
    fs::write(state.join("stack.json"), &old).unwrap();
    let rejected = run_cli(state, &["inspect"]);
    assert!(
        !rejected.success && rejected.combined().contains("host contract"),
        "{}",
        rejected.combined()
    );
    fs::write(
        dir.join("shape.js"),
        "export default function shape(input){return input}",
    )
    .unwrap();
    let mut good = state::load_plugin_dir(&dir).unwrap();
    good.manifest.compatibility = None;
    state::persist_overlay(state, &good).unwrap();
    let before = inspect(state);
    assert!(before["active_overlays"][0]["compatibility"].is_null());
    assert_eq!(fs::read_to_string(state.join("stack.json")).unwrap(), old);
    let result = run_cli(state, &["plugin", "install", "discover/ts-compact"]);
    assert!(
        result.success && result.stdout.contains("host contracts: pass"),
        "{}",
        result.combined()
    );
    let snapshot = inspect(state);
    let stack: Value =
        serde_json::from_slice(&fs::read(state.join("stack.json")).unwrap()).unwrap();
    assert_eq!(
        stack["packages"][0]["package_digest"],
        good.package_digest()
    );
    assert_eq!(stack["packages"][1]["version"], "0.2.0");
    assert_eq!(
        stack["packages"][1]["package_digest"],
        snapshot["active_overlays"][1]["package_digest"]
    );
    assert_eq!(snapshot["slots"]["discover"]["contract_version"], "1.0.0");
    let slot = parse_stdout(&run_cli(state, &["inspect", "--slot", "shape"]), "shape");
    assert_eq!(slot["contract_version"], "1.0.0");
}

#[tokio::test]
async fn compatibility_predicts_real_candidate_admission_without_mutating_stack() {
    use clay_core::{Base, Runtime, Version};
    use codemode::base;
    use std::sync::Arc;
    let temp = TempDir::new("compat");
    let state = temp.path();
    install_overlay(state, "plugins/discover/ts-compact", "discover/ts-compact");
    install_overlay(state, "examples/discover/aliases", "discover/aliases");
    install_overlay(state, "plugins/policy/read-only", "policy/read-only");
    let stack = fs::read(state.join("stack.json")).unwrap();
    let current = parse_stdout(&run_cli(state, &["compatibility", "export"]), "export");
    let path = state.join("candidate.json");
    let compare = |target: &Value| {
        fs::write(&path, serde_json::to_vec(target).unwrap()).unwrap();
        run_cli(
            state,
            &["compatibility", "report", path.to_str().unwrap(), "--json"],
        )
    };
    let unchanged = parse_stdout(&compare(&current), "unchanged");
    assert_eq!(unchanged["status"], "compatible");
    assert_eq!(unchanged["changes"], json!([]));
    let mut candidate = current.clone();
    candidate["version"] = json!("0.4.0");
    candidate["slots"]["discover"]["input_schema"]["properties"]["server"] =
        json!({"type":"string"});
    let schema_only = parse_stdout(&compare(&candidate), "schema only");
    assert_eq!(
        schema_only["plugins"][0]["reasons"][0]["code"],
        "input_schema_mismatch"
    );
    candidate["slots"]["discover"]["contract_version"] = json!("2.0.0");
    let report = parse_stdout(&compare(&candidate), "breaking");
    assert_eq!(report["status"], "blocked");
    assert_eq!(
        report["changes"][1],
        json!({"op":"add","path":"/slots/discover/input_schema/properties/server","after":{"type":"string"}})
    );
    assert_eq!(
        report["plugins"][1]["reasons"][2]["code"],
        "upstream_plugin"
    );
    let human = run_cli(state, &["compatibility", "report", path.to_str().unwrap()]);
    assert!(
        human.success
            && human.stdout.contains("discover/aliases")
            && human.stdout.contains("policy/read-only")
    );

    // Build a separate QuickJS host with precisely the proposed Slot change.
    let old = base::build_base().unwrap();
    let mut slots: Vec<_> = old.slots().values().cloned().collect();
    let discover = slots
        .iter_mut()
        .find(|s| s.id == base::discover_id())
        .unwrap();
    discover.contract_version = Some(Version::new(2, 0, 0));
    discover.input_schema = candidate["slots"]["discover"]["input_schema"].clone();
    let host = Base::new_named("codemode", Version::new(0, 4, 0), slots).unwrap();
    let (table, _) = effects::build_effect_table(effects::ToolRegistry::with_builtins()).unwrap();
    let runtime = Runtime::new(
        host,
        Arc::new(clay_isolate_quickjs::QuickJsIsolate::new()),
        table,
        state::runtime_limits(),
    )
    .await
    .unwrap();
    let packages = state::read_plugins(state).unwrap();
    assert_eq!(packages.len(), 3);
    for (i, plugin) in packages.into_iter().enumerate() {
        let admission = runtime.submit(plugin).await;
        assert_eq!(admission.is_admitted(), i == 2);
        assert_eq!(
            report["plugins"][i]["status"],
            if admission.is_admitted() {
                "compatible"
            } else {
                "blocked"
            }
        );
    }
    assert_eq!(fs::read(state.join("stack.json")).unwrap(), stack);
    let mut other = current.clone();
    other["product"] = json!("another-host");
    assert!(!compare(&other).success);
    other = current.clone();
    other["format"] = json!(2);
    assert!(!compare(&other).success);
    other = current.clone();
    other["slots"]["discover"]["grants"] = json!([]);
    let denied = parse_stdout(&compare(&other), "removed grant");
    assert_eq!(denied["plugins"][0]["reasons"][0]["code"], "grant_missing");
    other = current.clone();
    other["effects"]["catalog"]["rollback"] = json!("non_rollbackable");
    let review = parse_stdout(&compare(&other), "changed effect");
    assert_eq!(review["status"], "review");
    assert_eq!(review["plugins"][0]["reasons"][0]["code"], "effect_changed");
}
