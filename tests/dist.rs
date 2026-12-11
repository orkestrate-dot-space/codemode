//! Distribution tests: `codemode plugin list --available`, `plugin new`,
//! `plugin install`, `plugin check`, and `plugin remove` over the compiled
//! binary — the embedded/custom index, slot
//! scaffolding that passes admission on attempt #1, clean rejection
//! of a capability-escalating plugin, and a local-git install through
//! the `github:` clone path with no network.

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use codemode::base;
use serde_json::{json, Value};

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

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

struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let counter = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "clay-codemode-dist-{tag}-{}-{nanos}-{counter}",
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
    run_cli_env(state_dir, args, &[], None)
}

fn run_cli_env(
    state_dir: &Path,
    args: &[&str],
    envs: &[(&str, &str)],
    current_dir: Option<&Path>,
) -> Outcome {
    let mut command = Command::new(env!("CARGO_BIN_EXE_codemode"));
    command
        .arg("--state-dir")
        .arg(state_dir)
        .arg("--demo")
        .args(args);
    for (key, value) in envs {
        command.env(key, value);
    }
    if let Some(dir) = current_dir {
        command.current_dir(dir);
    }
    let output = command.output().unwrap();
    Outcome {
        success: output.status.success(),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    }
}

fn plugin_list_text(state_dir: &Path) -> String {
    let out = run_cli(state_dir, &["plugin", "list"]);
    assert!(out.success, "plugin list failed: {}", out.combined());
    out.stdout.trim().to_string()
}

fn manifest_at(dir: &Path) -> Value {
    let text = fs::read_to_string(dir.join("manifest.json"))
        .unwrap_or_else(|error| panic!("cannot read manifest in {}: {error}", dir.display()));
    serde_json::from_str(&text).expect("manifest is valid JSON")
}

/// `(input_schema, output_schema, required_capabilities)` a scaffold
/// for `slot` must carry, per `src/base.rs`.
fn expected_slot_pieces(slot: &str) -> (Value, Value, Value) {
    match slot {
        "discover" => (
            base::discover_input_schema(),
            base::discover_output_schema(),
            json!([{"effect": "catalog", "constraint": null}]),
        ),
        "execute" => (
            base::execute_input_schema(),
            base::script_result_schema(),
            json!([{"effect": "run_script", "constraint": null}]),
        ),
        "policy" => (
            base::policy_input_schema(),
            base::policy_output_schema(),
            json!([{"effect": "call", "constraint": null}]),
        ),
        "shape" => (
            base::script_result_schema(),
            base::script_result_schema(),
            json!([]),
        ),
        other => panic!("unexpected slot {other}"),
    }
}

const STARTERS: [(&str, &str, &str, &str); 5] = [
    ("discover/ts-compact", "discover", "replaces", "catalog"),
    ("policy/read-only", "policy", "extends", "call"),
    ("policy/retry-idempotent", "policy", "extends", "call"),
    ("shape/truncate-8kb", "shape", "extends", "none"),
    ("lint/no-while-true", "execute", "extends", "none"),
];

#[test]
fn index_lists_all_five_starter_plugins_with_capabilities() {
    let scratch = TempDir::new("index");
    let state = scratch.path().join("state");

    // Embedded index (no --index).
    let listed = run_cli(&state, &["plugin", "list", "--available"]);
    assert!(
        listed.success,
        "plugin list --available failed: {}",
        listed.combined()
    );
    for (name, slot, mode, badge) in STARTERS {
        assert!(
            listed.stdout.contains(name),
            "plugin list --available missing {name}:\n{}",
            listed.stdout
        );
        let line = listed
            .stdout
            .lines()
            .find(|line| line.contains(name))
            .unwrap_or_else(|| panic!("no index line for {name}"));
        assert!(line.contains(&format!("slot: {slot}")), "line: {line}");
        assert!(line.contains(&format!("mode: {mode}")), "line: {line}");
        assert!(
            line.contains(&format!("capabilities: {badge}")),
            "capabilities badge for {name}: {line}"
        );
    }
    assert!(
        !listed.stdout.to_lowercase().contains("overlay"),
        "public plugin list copy says Plugin, not the internal term:\n{}",
        listed.stdout
    );

    // The same listing via an explicit --index file.
    let index_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("index.json");
    let listed = run_cli(
        &state,
        &[
            "plugin",
            "list",
            "--available",
            "--index",
            index_path.to_str().unwrap(),
        ],
    );
    assert!(
        listed.success,
        "plugin list --available --index failed: {}",
        listed.combined()
    );
    for (name, _, _, _) in STARTERS {
        assert!(listed.stdout.contains(name), "missing {name}");
    }

    // index.json itself: five entries whose slot/mode/capabilities
    // agree with each starter plugin's manifest on disk.
    let index_text = fs::read_to_string(&index_path).unwrap();
    let index: Value = serde_json::from_str(&index_text).expect("index.json is valid JSON");
    let entries = index
        .as_array()
        .expect("index.json is a plugin list")
        .clone();
    assert_eq!(entries.len(), 5, "index entries: {entries:?}");
    for entry in &entries {
        let name = entry["name"].as_str().expect("entry name");
        let source = entry["source"].as_str().expect("entry source");
        assert!(
            source.starts_with("plugins/"),
            "{name} source is repo-relative: {source}"
        );
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join(source);
        let manifest = manifest_at(&dir);
        assert_eq!(manifest["name"], json!(name), "{name} manifest name");
        let (mode, slot) = if let Some(slot) = manifest["replaces"].as_str() {
            ("replaces", slot)
        } else {
            (
                "extends",
                manifest["extends"]
                    .as_str()
                    .expect("manifest extends a slot"),
            )
        };
        assert_eq!(entry["mode"], json!(mode), "{name} mode");
        assert_eq!(entry["slot"], json!(slot), "{name} slot");
        let manifest_caps: Vec<&str> = manifest["required_capabilities"]
            .as_array()
            .expect("required_capabilities array")
            .iter()
            .map(|cap| cap["effect"].as_str().expect("effect name"))
            .collect();
        let entry_caps: Vec<&str> = entry["capabilities"]
            .as_array()
            .expect("capabilities array")
            .iter()
            .map(|cap| cap.as_str().expect("capability name"))
            .collect();
        assert_eq!(entry_caps, manifest_caps, "{name} capabilities");
        assert_eq!(
            entry["version"], manifest["version"],
            "{name} version matches its manifest"
        );
        assert!(
            !entry["description"].as_str().unwrap_or("").is_empty(),
            "{name} description"
        );
    }
}

#[test]
fn new_policy_plugin_installs_activates_and_removes() {
    let scratch = TempDir::new("new-policy");
    let state = scratch.path().join("state");
    let dir = scratch.path().join("my-policy");

    let created = run_cli(
        &state,
        &["plugin", "new", dir.to_str().unwrap(), "--slot", "policy"],
    );
    assert!(created.success, "new failed: {}", created.combined());
    assert!(
        created.stdout.contains("policy/my-policy"),
        "new names the plugin <slot>/<dir>: {}",
        created.stdout
    );
    // With a custom `--state-dir`, the next-step remedy carries it
    // and chains check before install.
    let expected_next = format!(
        "next: codemode --state-dir {} plugin check {} && codemode --state-dir {} plugin install {}",
        state.display(),
        dir.display(),
        state.display(),
        dir.display()
    );
    assert!(
        created.stdout.contains(&expected_next),
        "`plugin new` next line must carry --state-dir {expected_next:?}:\n{}",
        created.stdout
    );
    assert!(dir.join("manifest.json").is_file());
    assert!(dir.join("policy.js").is_file());
    assert!(dir.join("test").join("check.js").is_file());
    let slot_js = fs::read_to_string(dir.join("policy.js")).unwrap();
    assert!(
        slot_js.contains("import prev from \"clay:prev\";"),
        "{slot_js}"
    );
    assert!(slot_js.contains("return await prev(input);"), "{slot_js}");

    let manifest = manifest_at(&dir);
    let (input_schema, output_schema, capabilities) = expected_slot_pieces("policy");
    assert_eq!(manifest["name"], json!("policy/my-policy"));
    assert_eq!(manifest["extends"], json!("policy"));
    assert_eq!(manifest["required_capabilities"], capabilities);
    assert_eq!(manifest["input_schema"], input_schema);
    assert_eq!(manifest["output_schema"], output_schema);
    assert_eq!(manifest["tests"], json!(["test/check"]));

    let installed = run_cli(&state, &["plugin", "install", dir.to_str().unwrap()]);
    assert!(
        installed.success,
        "install of scaffolded plugin failed on attempt #1: {}",
        installed.combined()
    );
    assert!(
        installed.stdout.contains("requested capabilities: call"),
        "install prints requested capabilities: {}",
        installed.stdout
    );
    for check in [
        "schema: pass",
        "capability: pass",
        "budget: pass",
        "tests: pass",
    ] {
        assert!(
            installed.stdout.contains(check),
            "admission report missing {check}:\n{}",
            installed.stdout
        );
    }
    assert!(
        installed.stdout.contains("installed and activated"),
        "install activates: {}",
        installed.stdout
    );
    assert_eq!(plugin_list_text(&state), "policy/my-policy");

    let removed = run_cli(&state, &["plugin", "remove", "policy/my-policy"]);
    assert!(
        removed.success,
        "plugin remove failed: {}",
        removed.combined()
    );
    assert_eq!(plugin_list_text(&state), "(base only)");
}

#[test]
fn new_scaffolds_install_for_every_slot() {
    for slot in ["discover", "execute", "policy", "shape"] {
        let scratch = TempDir::new(&format!("new-{slot}"));
        let state = scratch.path().join("state");
        let dir = scratch.path().join(format!("my-{slot}"));

        let created = run_cli(
            &state,
            &["plugin", "new", dir.to_str().unwrap(), "--slot", slot],
        );
        assert!(
            created.success,
            "new --slot {slot} failed: {}",
            created.combined()
        );
        let manifest = manifest_at(&dir);
        let (input_schema, output_schema, capabilities) = expected_slot_pieces(slot);
        assert_eq!(manifest["name"], json!(format!("{slot}/my-{slot}")));
        assert_eq!(manifest["extends"], json!(slot));
        assert_eq!(manifest["required_capabilities"], capabilities);
        assert_eq!(manifest["input_schema"], input_schema, "{slot} input");
        assert_eq!(manifest["output_schema"], output_schema, "{slot} output");
        assert_eq!(manifest["tests"], json!(["test/check"]));

        let installed = run_cli(&state, &["plugin", "install", dir.to_str().unwrap()]);
        assert!(
            installed.success,
            "install --slot {slot} scaffold failed on attempt #1: {}",
            installed.combined()
        );
        assert_eq!(plugin_list_text(&state), format!("{slot}/my-{slot}"));

        let removed = run_cli(&state, &["plugin", "remove", &format!("{slot}/my-{slot}")]);
        assert!(
            removed.success,
            "plugin remove {slot} failed: {}",
            removed.combined()
        );
        assert_eq!(plugin_list_text(&state), "(base only)");
    }
}

#[test]
fn install_shape_plugin_requesting_call_is_rejected_and_not_activated() {
    let scratch = TempDir::new("rejected-call");
    let state = scratch.path().join("state");
    let dir = scratch.path().join("shape-needs-call");
    fs::create_dir_all(&dir).unwrap();
    let manifest = json!({
        "name": "shape/needs-call",
        "version": "0.1.0",
        "replaces": "shape",
        "required_capabilities": [{"effect": "call", "constraint": null}],
        "input_schema": base::script_result_schema(),
        "output_schema": base::script_result_schema(),
        "tests": []
    });
    fs::write(
        dir.join("manifest.json"),
        serde_json::to_string_pretty(&manifest).unwrap(),
    )
    .unwrap();
    fs::write(
        dir.join("shape.js"),
        "export default function main(input, effects) { return input; }\n",
    )
    .unwrap();

    let rejected = run_cli(&state, &["plugin", "install", dir.to_str().unwrap()]);
    assert!(!rejected.success, "shape plugin demanding call admitted");
    let combined = rejected.combined();
    assert!(
        combined.contains("requested capabilities: call"),
        "install prints requested capabilities before refusing:\n{combined}"
    );
    assert!(combined.contains("capability"), "reason: {combined}");
    assert!(
        combined.contains("FAIL"),
        "capability check fails:\n{combined}"
    );
    assert!(
        combined.contains("requires effect 'call'") && combined.contains("not granted"),
        "reason names the ungranted effect: {combined}"
    );
    assert_eq!(plugin_list_text(&state), "(base only)", "nothing activated");
}

#[test]
fn install_by_index_name_offline_embedded_and_via_index_file() {
    let scratch = TempDir::new("install-index");
    // Run from an unrelated working directory: the embedded index
    // must still resolve its relative starter source locally.
    let state = scratch.path().join("state");
    let installed = run_cli_env(
        &state,
        &["plugin", "install", "policy/read-only"],
        &[],
        Some(scratch.path()),
    );
    assert!(
        installed.success,
        "embedded-index install from scratch cwd failed: {}",
        installed.combined()
    );
    assert_eq!(plugin_list_text(&state), "policy/read-only");
    let removed = run_cli(&state, &["plugin", "remove", "policy/read-only"]);
    assert!(removed.success, "{}", removed.combined());
    assert_eq!(plugin_list_text(&state), "(base only)");

    // Via --index <repo>/index.json: relative sources resolve
    // against the index file's directory.
    let state2 = scratch.path().join("state2");
    let index_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("index.json");
    let installed = run_cli_env(
        &state2,
        &[
            "plugin",
            "install",
            "shape/truncate-8kb",
            "--index",
            index_path.to_str().unwrap(),
        ],
        &[],
        Some(scratch.path()),
    );
    assert!(
        installed.success,
        "--index install from scratch cwd failed: {}",
        installed.combined()
    );
    assert_eq!(plugin_list_text(&state2), "shape/truncate-8kb");

    // An unknown short name is refused cleanly, activating nothing.
    let state3 = scratch.path().join("state3");
    let unknown = run_cli(&state3, &["plugin", "install", "no-such-plugin"]);
    assert!(!unknown.success, "unknown plugin installed");
    assert!(
        unknown.combined().contains("unknown plugin source"),
        "reason: {}",
        unknown.combined()
    );
    assert_eq!(plugin_list_text(&state3), "(base only)");
}

#[test]
fn persisted_plugin_in_legacy_state_dir_still_re_admits() {
    let scratch = TempDir::new("legacy-state");
    let state = scratch.path().join("state");
    let installed = run_cli(&state, &["plugin", "install", "policy/read-only"]);
    assert!(installed.success, "{}", installed.combined());
    // Simulate a pre-v0.3.1 state dir: the persisted submission lives
    // under overlays/ instead of plugins/.
    let current = state.join("plugins").join("policy").join("read-only.json");
    let legacy_dir = state.join("overlays").join("policy");
    fs::create_dir_all(&legacy_dir).unwrap();
    fs::rename(&current, legacy_dir.join("read-only.json")).unwrap();
    // A fresh process re-admits from the legacy location.
    assert_eq!(plugin_list_text(&state), "policy/read-only");
    let removed = run_cli(&state, &["plugin", "remove", "policy/read-only"]);
    assert!(removed.success, "{}", removed.combined());
    assert_eq!(plugin_list_text(&state), "(base only)");
}

fn run_git(args: &[&str], what: &str) {
    let output = Command::new("git").args(args).output().unwrap();
    assert!(
        output.status.success(),
        "{what} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

fn temp_install_dirs() -> BTreeSet<String> {
    let mut names = BTreeSet::new();
    if let Ok(entries) = fs::read_dir(std::env::temp_dir()) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with("codemode-install-") {
                names.insert(name);
            }
        }
    }
    names
}

#[test]
fn install_from_local_git_repo_via_github_clone_path_without_network() {
    let scratch = TempDir::new("git-install");
    // A local `remote`: remotes/<owner>/<repo>.git is a git repo whose
    // `gitplug/` subdirectory is a policy plugin. CODEMODE_GITHUB_BASE
    // points the github: clone URL at file:// remotes, so the real
    // `git clone --depth 1 [--branch <ref>]` path runs offline.
    let remotes = scratch.path().join("remotes");
    let repo = remotes.join("testowner").join("testrepo.git");
    fs::create_dir_all(&repo).unwrap();

    let name = codemode::dist::scaffold_plugin(&repo.join("gitplug"), "policy", None)
        .expect("scaffold git plugin");
    assert_eq!(name, "policy/gitplug");

    let repo_str = repo.to_str().unwrap();
    run_git(&["init", repo_str], "git init");
    run_git(&["-C", repo_str, "add", "-A"], "git add");
    run_git(
        &[
            "-C",
            repo_str,
            "-c",
            "user.email=dist-test@example.invalid",
            "-c",
            "user.name=Codemode Dist Test",
            "commit",
            "-m",
            "gitplug fixture",
        ],
        "git commit",
    );
    run_git(&["-C", repo_str, "tag", "vdist1"], "git tag");

    let before = temp_install_dirs();
    let state = scratch.path().join("state");
    let base_url = format!("file://{}", remotes.display());
    let installed = run_cli_env(
        &state,
        &[
            "plugin",
            "install",
            "github:testowner/testrepo/gitplug@vdist1",
        ],
        &[("CODEMODE_GITHUB_BASE", &base_url)],
        None,
    );
    assert!(
        installed.success,
        "install from local git repo failed: {}",
        installed.combined()
    );
    assert!(
        installed.stdout.contains("installed and activated"),
        "{}",
        installed.stdout
    );
    assert_eq!(plugin_list_text(&state), "policy/gitplug");

    let removed = run_cli(&state, &["plugin", "remove", "policy/gitplug"]);
    assert!(removed.success, "{}", removed.combined());
    assert_eq!(plugin_list_text(&state), "(base only)");

    let after = temp_install_dirs();
    let leaked: Vec<&String> = after.difference(&before).collect();
    assert!(leaked.is_empty(), "temp clone dirs leaked: {leaked:?}");
}

#[test]
fn plugin_check_is_a_dry_run_and_does_not_change_plugin_list() {
    let scratch = TempDir::new("plugin-check");
    let state = scratch.path().join("state");
    let dir = scratch.path().join("my-check-policy");

    let created = run_cli(
        &state,
        &["plugin", "new", dir.to_str().unwrap(), "--slot", "policy"],
    );
    assert!(created.success, "{}", created.combined());
    assert_eq!(plugin_list_text(&state), "(base only)");

    let checked = run_cli(&state, &["plugin", "check", dir.to_str().unwrap()]);
    assert!(
        checked.success,
        "plugin check failed: {}",
        checked.combined()
    );
    assert!(
        checked.stdout.contains("requested capabilities: call"),
        "check prints requested capabilities: {}",
        checked.stdout
    );
    for check in [
        "schema: pass",
        "capability: pass",
        "budget: pass",
        "tests: pass",
    ] {
        assert!(
            checked.stdout.contains(check),
            "check report missing {check}:\n{}",
            checked.stdout
        );
    }
    assert!(
        checked.stdout.contains("not installed"),
        "check says it did not install: {}",
        checked.stdout
    );
    // Success parity with install: `admitted` before the check lines.
    let admitted_at = checked
        .stdout
        .find("admitted")
        .expect("check success prints admitted");
    let schema_at = checked
        .stdout
        .find("schema: pass")
        .expect("check success prints schema: pass");
    assert!(
        admitted_at < schema_at,
        "check must print admitted before the pass lines:\n{}",
        checked.stdout
    );
    // Dry run: the active list is unchanged and nothing was persisted.
    assert_eq!(plugin_list_text(&state), "(base only)");
    assert!(
        !state
            .join("plugins")
            .join("policy")
            .join("my-check-policy.json")
            .exists(),
        "plugin check must not persist the plugin"
    );

    // A rejected plugin also fails check without changing the list.
    let bad_dir = scratch.path().join("shape-needs-call");
    fs::create_dir_all(&bad_dir).unwrap();
    let manifest = json!({
        "name": "shape/needs-call",
        "version": "0.1.0",
        "replaces": "shape",
        "required_capabilities": [{"effect": "call", "constraint": null}],
        "input_schema": base::script_result_schema(),
        "output_schema": base::script_result_schema(),
        "tests": []
    });
    fs::write(
        bad_dir.join("manifest.json"),
        serde_json::to_string_pretty(&manifest).unwrap(),
    )
    .unwrap();
    fs::write(
        bad_dir.join("shape.js"),
        "export default function main(input, effects) { return input; }\n",
    )
    .unwrap();
    let rejected = run_cli(&state, &["plugin", "check", bad_dir.to_str().unwrap()]);
    assert!(
        !rejected.success,
        "plugin check admitted a shape/call plugin"
    );
    assert!(
        rejected.combined().contains("capability: FAIL"),
        "check report names the failing check:\n{}",
        rejected.combined()
    );
    // Failure parity with install: header alone on stdout, the
    // multi-line rejection (with check breakdown) on stderr.
    assert!(
        rejected.stdout.contains("requested capabilities: call"),
        "check failure header on stdout:\n{}",
        rejected.stdout
    );
    assert!(
        !rejected.stdout.contains("capability: FAIL") && !rejected.stdout.contains("schema: pass"),
        "check failure breakdown must not be on stdout:\n{}",
        rejected.stdout
    );
    assert!(
        rejected
            .stderr
            .contains("rejected (requested capabilities: call):")
            && rejected.stderr.contains("capability: FAIL"),
        "check failure multi-line rejection on stderr:\n{}",
        rejected.stderr
    );
    assert_eq!(plugin_list_text(&state), "(base only)");

    // The checked plugin can still be installed afterwards: check
    // neither persisted nor activated it.
    let installed = run_cli(&state, &["plugin", "install", dir.to_str().unwrap()]);
    assert!(
        installed.success,
        "install after check failed: {}",
        installed.combined()
    );
    assert_eq!(plugin_list_text(&state), "policy/my-check-policy");
}

#[test]
fn plugin_rm_alias_removes_an_active_plugin() {
    let scratch = TempDir::new("plugin-rm");
    let state = scratch.path().join("state");

    let installed = run_cli(&state, &["plugin", "install", "policy/read-only"]);
    assert!(installed.success, "{}", installed.combined());
    assert_eq!(plugin_list_text(&state), "policy/read-only");

    let removed = run_cli(&state, &["plugin", "rm", "policy/read-only"]);
    assert!(removed.success, "plugin rm failed: {}", removed.combined());
    assert_eq!(plugin_list_text(&state), "(base only)");

    // The long form removes it too.
    let installed = run_cli(&state, &["plugin", "install", "policy/read-only"]);
    assert!(installed.success, "{}", installed.combined());
    assert_eq!(plugin_list_text(&state), "policy/read-only");
    let removed = run_cli(&state, &["plugin", "remove", "policy/read-only"]);
    assert!(removed.success, "{}", removed.combined());
    assert_eq!(plugin_list_text(&state), "(base only)");
}

#[test]
fn plugin_help_prints_plugin_usage_and_top_level_help_is_clean() {
    let scratch = TempDir::new("plugin-help");
    let state = scratch.path().join("state");

    for args in [&["plugin"][..], &["plugin", "--help"][..]] {
        let out = run_cli(&state, args);
        assert!(out.success, "plugin help failed: {}", out.combined());
        for subcommand in ["list", "install", "remove", "new", "check"] {
            assert!(
                out.stdout.contains(subcommand),
                "plugin usage missing {subcommand}:\n{}",
                out.stdout
            );
        }
    }

    // Top-level --help lists only the seven commands (no flat plugin verbs).
    let top = run_cli(&state, &["--help"]);
    assert!(top.success, "{}", top.combined());
    for flat in ["\n  index ", "\n  install ", "\n  stack ", "\n  submit "] {
        assert!(
            !top.stdout.contains(flat),
            "top-level help still lists flat command {flat:?}:\n{}",
            top.stdout
        );
    }
    assert!(top.stdout.contains("plugin <subcommand>"));
}

#[test]
fn plugin_check_rejects_syntax_error_with_no_tests_and_install_leaves_no_orphan() {
    fn count_json_files(dir: &Path) -> usize {
        if !dir.exists() {
            return 0;
        }
        let mut count = 0;
        for entry in fs::read_dir(dir).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                count += count_json_files(&path);
            } else if path.extension().is_some_and(|ext| ext == "json") {
                count += 1;
            }
        }
        count
    }

    let scratch = TempDir::new("syntax-check");
    let state = scratch.path().join("state");
    let dir = scratch.path().join("broken-shape");
    fs::create_dir_all(&dir).unwrap();
    let manifest = json!({
        "name": "shape/broken-syntax",
        "version": "0.1.0",
        "replaces": "shape",
        "required_capabilities": [],
        "input_schema": base::script_result_schema(),
        "output_schema": base::script_result_schema(),
        "tests": []
    });
    fs::write(
        dir.join("manifest.json"),
        serde_json::to_string_pretty(&manifest).unwrap(),
    )
    .unwrap();
    fs::write(
        dir.join("shape.js"),
        "this is {{{ not valid javascript !!!\n",
    )
    .unwrap();

    // With `tests: []`, admission (`submit`) passes vacuously; only
    // activation (load) catches the syntax error. `plugin check`
    // must therefore fail identically to `plugin install`.
    let checked = run_cli(&state, &["plugin", "check", dir.to_str().unwrap()]);
    assert!(
        !checked.success,
        "plugin check admitted a syntax-error plugin: {}",
        checked.combined()
    );
    assert!(
        checked.combined().contains("activating plugin"),
        "plugin check must dry-run activation:\n{}",
        checked.combined()
    );
    assert!(
        !checked.stdout.contains("admitted"),
        "plugin check must not claim 'admitted' on stdout before activation:\n{}",
        checked.stdout
    );
    assert_eq!(
        count_json_files(&state.join("plugins")),
        0,
        "plugin check persisted an orphan plugin file"
    );

    let installed = run_cli(&state, &["plugin", "install", dir.to_str().unwrap()]);
    assert!(
        !installed.success,
        "plugin install admitted a syntax-error plugin: {}",
        installed.combined()
    );
    assert!(
        installed.combined().contains("activating plugin"),
        "install activation failure:\n{}",
        installed.combined()
    );
    assert!(
        !installed.stdout.contains("admitted"),
        "plugin install must not claim 'admitted' on stdout before activation:\n{}",
        installed.stdout
    );
    assert_eq!(
        count_json_files(&state.join("plugins")),
        0,
        "plugin install left an orphan file in <state-dir>/plugins/"
    );
    assert!(
        !state
            .join("plugins")
            .join("shape")
            .join("broken-syntax.json")
            .exists(),
        "orphan persisted submission for the broken plugin"
    );
    assert_eq!(plugin_list_text(&state), "(base only)");
}

#[test]
fn plugin_remove_recovers_from_corrupt_persisted_plugin() {
    let scratch = TempDir::new("corrupt-remove");
    let state = scratch.path().join("state");

    let installed = run_cli(&state, &["plugin", "install", "policy/read-only"]);
    assert!(installed.success, "{}", installed.combined());
    assert_eq!(plugin_list_text(&state), "policy/read-only");

    // Corrupt the persisted submission: normal startup now fails
    // re-admission, which must not brick `plugin remove`.
    let persisted = state.join("plugins").join("policy").join("read-only.json");
    assert!(persisted.is_file(), "persisted plugin not found");
    fs::write(&persisted, "not json {{{ corrupt").unwrap();
    let bricked = run_cli(&state, &["plugin", "list"]);
    assert!(
        !bricked.success,
        "corrupt persisted plugin should fail startup:\n{}",
        bricked.combined()
    );
    let expected_remove = format!(
        "codemode --state-dir {} plugin remove policy/read-only",
        state.display()
    );
    assert!(
        bricked.combined().contains(&expected_remove),
        "startup error must carry the state-dir-aware recovery hint {expected_remove:?}:\n{}",
        bricked.combined()
    );
    assert!(
        bricked.combined().contains("stack.json"),
        "startup error must name stack.json:\n{}",
        bricked.combined()
    );

    let removed = run_cli(&state, &["plugin", "remove", "policy/read-only"]);
    assert!(
        removed.success,
        "plugin remove did not recover from a corrupt persisted plugin: {}",
        removed.combined()
    );
    assert!(
        removed.stdout.contains("removed 'policy/read-only'"),
        "remove prints the removed plugin: {}",
        removed.stdout
    );
    assert_eq!(plugin_list_text(&state), "(base only)");

    // Removing a plugin that is not active names the plugin, with no
    // internal "overlay" jargon.
    let again = run_cli(&state, &["plugin", "remove", "policy/read-only"]);
    assert!(!again.success, "removing an inactive plugin succeeded");
    assert!(
        again
            .combined()
            .contains("plugin 'policy/read-only' is not active"),
        "inactive-plugin message: {}",
        again.combined()
    );
    assert!(
        !again.combined().to_lowercase().contains("overlay"),
        "inactive-plugin message leaks internal jargon: {}",
        again.combined()
    );
}

// -- AX polish regressions: resilient scaffolds, plugin help, and
//    state-dir creation only on writing commands --------------------

#[test]
fn scaffold_discover_guards_tools_and_policy_test_warns_about_math_add() {
    let scratch = TempDir::new("scaffold-resilience");
    let state = scratch.path().join("state");

    // `plugin new --slot discover`: both the slot module and its
    // declared test guard `tools` against mock-`null` responses, so
    // a user-edited `.filter(...)` works out of the box.
    let discover_dir = scratch.path().join("my-discover");
    let created = run_cli(
        &state,
        &[
            "plugin",
            "new",
            discover_dir.to_str().unwrap(),
            "--slot",
            "discover",
        ],
    );
    assert!(
        created.success,
        "new discover failed: {}",
        created.combined()
    );
    let guard = "Array.isArray(out && out.tools) ? out.tools : []";
    let discover_js = fs::read_to_string(discover_dir.join("discover.js")).unwrap();
    assert!(
        discover_js.contains(guard),
        "discover.js must guard tools: {discover_js}"
    );
    assert!(
        discover_js.contains(".filter("),
        "discover.js: {discover_js}"
    );
    let discover_test = fs::read_to_string(discover_dir.join("test").join("check.js")).unwrap();
    assert!(
        discover_test.contains(guard),
        "discover test/check.js must guard tools: {discover_test}"
    );
    assert!(
        discover_test.contains(".filter("),
        "discover test/check.js: {discover_test}"
    );
    // The guarded scaffold still passes admission on attempt #1
    // (mock catalog returns null under admission).
    let installed = run_cli(
        &state,
        &["plugin", "install", discover_dir.to_str().unwrap()],
    );
    assert!(
        installed.success,
        "guarded discover scaffold failed admission: {}",
        installed.combined()
    );
    let removed = run_cli(&state, &["plugin", "remove", "discover/my-discover"]);
    assert!(removed.success, "{}", removed.combined());

    // `plugin new --slot policy`: the declared test notes to update
    // it if the user's policy blocks the tool it calls.
    let policy_dir = scratch.path().join("my-policy");
    let created = run_cli(
        &state,
        &[
            "plugin",
            "new",
            policy_dir.to_str().unwrap(),
            "--slot",
            "policy",
        ],
    );
    assert!(created.success, "new policy failed: {}", created.combined());
    let policy_test = fs::read_to_string(policy_dir.join("test").join("check.js")).unwrap();
    assert!(
        policy_test.contains("update this test if the policy blocks math_add"),
        "policy test must warn about math_add blocks: {policy_test}"
    );
    assert!(
        policy_test.contains("`math_add`"),
        "policy test names the blocked form too: {policy_test}"
    );
}

#[test]
fn plugin_subcommand_help_succeeds_for_every_subcommand() {
    let scratch = TempDir::new("plugin-subhelp");
    let state = scratch.path().join("state");
    for sub in ["list", "install", "remove", "rm", "new", "check"] {
        for help in ["--help", "-h"] {
            let out = run_cli(&state, &["plugin", sub, help]);
            assert!(
                out.success,
                "plugin {sub} {help} failed: {}",
                out.combined()
            );
            assert!(
                out.stdout.contains("codemode plugin"),
                "plugin {sub} {help} must print plugin usage:\n{}",
                out.stdout
            );
        }
    }
    // Unknown flags on subcommands are still rejected.
    let bogus = run_cli(&state, &["plugin", "check", "--bogus"]);
    assert!(!bogus.success, "plugin check --bogus accepted");
}

#[test]
fn rejected_install_on_fresh_state_dir_creates_it_and_records_history() {
    let scratch = TempDir::new("rejected-fresh-install");
    // Deliberately never created before the install attempt.
    let state = scratch.path().join("fresh-state");
    assert!(!state.exists());
    let dir = scratch.path().join("shape-needs-call");
    fs::create_dir_all(&dir).unwrap();
    let manifest = json!({
        "name": "shape/needs-call",
        "version": "0.1.0",
        "replaces": "shape",
        "required_capabilities": [{"effect": "call", "constraint": null}],
        "input_schema": base::script_result_schema(),
        "output_schema": base::script_result_schema(),
        "tests": []
    });
    fs::write(
        dir.join("manifest.json"),
        serde_json::to_string_pretty(&manifest).unwrap(),
    )
    .unwrap();
    fs::write(
        dir.join("shape.js"),
        "export default function main(input, effects) { return input; }\n",
    )
    .unwrap();

    let rejected = run_cli(&state, &["plugin", "install", dir.to_str().unwrap()]);
    assert!(!rejected.success, "shape/call plugin admitted");
    // `plugin install` is a writing command: even a rejection
    // creates the state dir and records the outcome in history.
    assert!(state.exists(), "rejected install must create the state dir");
    let history = fs::read_to_string(state.join("history.jsonl"))
        .expect("history.jsonl written by rejected install");
    assert!(
        history.contains("shape/needs-call") && history.contains("\"rejected\""),
        "history records the rejection:\n{history}"
    );
}

// -- AX regressions: `plugin new --name` / `--replaces` -----------------------

#[test]
fn plugin_new_replaces_scaffolds_without_clay_prev_and_installs() {
    let scratch = TempDir::new("new-replaces");
    let state = scratch.path().join("state");
    let dir = scratch.path().join("my-policy");

    // `plugin new <dir> --slot <slot> --name <name> --replaces` in one command.
    let created = run_cli(
        &state,
        &[
            "plugin",
            "new",
            dir.to_str().unwrap(),
            "--slot",
            "policy",
            "--name",
            "policy/custom-policy",
            "--replaces",
        ],
    );
    assert!(
        created.success,
        "new --replaces failed: {}",
        created.combined()
    );
    assert!(
        created.stdout.contains("policy/custom-policy"),
        "new names the plugin via --name: {}",
        created.stdout
    );
    let manifest = manifest_at(&dir);
    assert_eq!(manifest["name"], json!("policy/custom-policy"));
    assert_eq!(manifest["replaces"], json!("policy"));
    assert!(
        manifest.get("extends").is_none(),
        "replaces manifest: {manifest}"
    );
    let slot_js = fs::read_to_string(dir.join("policy.js")).unwrap();
    assert!(
        !slot_js.contains("clay:prev"),
        "replaces scaffold must not use clay:prev: {slot_js}"
    );
    let test_js = fs::read_to_string(dir.join("test").join("check.js")).unwrap();
    assert!(
        !test_js.contains("(through clay:prev)"),
        "replaces test comment must not claim clay:prev: {test_js}"
    );
    assert!(
        !test_js.contains("clay:prev"),
        "replaces test must not mention clay:prev at all: {test_js}"
    );
    assert!(
        slot_js.contains("effects.call({ tool: input.tool, args: args })"),
        "replaces scaffold calls effects directly: {slot_js}"
    );

    // It passes dry-run check and installs/activates on attempt #1,
    // and the replaced policy still forwards tool calls end-to-end.
    let checked = run_cli(&state, &["plugin", "check", dir.to_str().unwrap()]);
    assert!(
        checked.success,
        "check --replaces failed: {}",
        checked.combined()
    );
    assert_eq!(plugin_list_text(&state), "(base only)");

    let installed = run_cli(&state, &["plugin", "install", dir.to_str().unwrap()]);
    assert!(
        installed.success,
        "install --replaces failed on attempt #1: {}",
        installed.combined()
    );
    assert!(
        installed.stdout.contains("(replaces policy)"),
        "install prints replaces mode: {}",
        installed.stdout
    );
    assert_eq!(plugin_list_text(&state), "policy/custom-policy");

    let executed = run_cli(
        &state,
        &[
            "execute",
            r#"return await tools.call("math_add", {a: 2, b: 3});"#,
        ],
    );
    assert!(executed.success, "execute failed: {}", executed.combined());
    let result: Value = serde_json::from_str(executed.stdout.trim()).expect("execute JSON");
    assert_eq!(
        result["ok"],
        json!(true),
        "replaces policy forwards: {result}"
    );
    assert_eq!(result["value"]["result"], json!(5));
}

#[test]
fn plugin_new_replaces_shape_and_discover_scaffolds_install() {
    for slot in ["shape", "discover", "execute"] {
        let scratch = TempDir::new(&format!("new-replaces-{slot}"));
        let state = scratch.path().join("state");
        let dir = scratch.path().join(format!("my-{slot}"));
        let created = run_cli(
            &state,
            &[
                "plugin",
                "new",
                dir.to_str().unwrap(),
                "--slot",
                slot,
                "--replaces",
            ],
        );
        assert!(
            created.success,
            "new --replaces --slot {slot} failed: {}",
            created.combined()
        );
        let manifest = manifest_at(&dir);
        assert_eq!(manifest["replaces"], json!(slot), "{slot} manifest");
        assert!(manifest.get("extends").is_none(), "{slot}: {manifest}");
        let slot_js = fs::read_to_string(dir.join(format!("{slot}.js"))).unwrap();
        assert!(
            !slot_js.contains("clay:prev"),
            "{slot} replaces js must not use clay:prev: {slot_js}"
        );
        let installed = run_cli(&state, &["plugin", "install", dir.to_str().unwrap()]);
        assert!(
            installed.success,
            "install {slot} --replaces scaffold failed: {}",
            installed.combined()
        );
        assert_eq!(plugin_list_text(&state), format!("{slot}/my-{slot}"));
        let removed = run_cli(&state, &["plugin", "remove", &format!("{slot}/my-{slot}")]);
        assert!(removed.success, "{}", removed.combined());
    }
}

#[test]
fn plugin_help_documents_name_flag_on_new() {
    let scratch = TempDir::new("plugin-new-help");
    let state = scratch.path().join("state");
    let out = run_cli(&state, &["plugin", "--help"]);
    assert!(out.success, "{}", out.combined());
    assert!(
        out.stdout.contains("[--name <name>]"),
        "PLUGIN_USAGE documents --name on plugin new:\n{}",
        out.stdout
    );
    assert!(
        out.stdout.contains("[--replaces]"),
        "PLUGIN_USAGE documents --replaces on plugin new:\n{}",
        out.stdout
    );
    // A wrong plugin-new argument is concise (hint, not full usage).
    let bad = run_cli(&state, &["plugin", "new", "x"]);
    assert!(!bad.success, "plugin new without --slot succeeded");
    assert!(
        bad.combined()
            .contains("Run 'codemode plugin --help' for usage."),
        "concise plugin hint:\n{}",
        bad.combined()
    );
    assert!(
        !bad.combined().contains("Subcommands:"),
        "full PLUGIN_USAGE leaked:\n{}",
        bad.combined()
    );
}

#[test]
fn plugin_check_and_install_output_order_and_failure_streams_match() {
    fn admitted_before_pass_lines(stdout: &str, what: &str) {
        let admitted_at = stdout.find("admitted").expect("admitted printed");
        for check in [
            "schema: pass",
            "capability: pass",
            "budget: pass",
            "tests: pass",
        ] {
            let check_at = stdout
                .find(check)
                .unwrap_or_else(|| panic!("{what} missing {check}:\n{stdout}"));
            assert!(
                admitted_at < check_at,
                "{what}: admitted ({admitted_at}) must precede {check} ({check_at}):\n{stdout}"
            );
        }
    }

    let scratch = TempDir::new("check-install-parity");
    let state = scratch.path().join("state");
    let dir = scratch.path().join("parity-policy");
    let created = run_cli(
        &state,
        &["plugin", "new", dir.to_str().unwrap(), "--slot", "policy"],
    );
    assert!(created.success, "{}", created.combined());

    // Success: both print `admitted` before the four pass lines.
    let checked = run_cli(&state, &["plugin", "check", dir.to_str().unwrap()]);
    assert!(checked.success, "check: {}", checked.combined());
    admitted_before_pass_lines(&checked.stdout, "plugin check");

    let installed = run_cli(&state, &["plugin", "install", dir.to_str().unwrap()]);
    assert!(installed.success, "install: {}", installed.combined());
    admitted_before_pass_lines(&installed.stdout, "plugin install");
    let removed = run_cli(&state, &["plugin", "remove", "policy/parity-policy"]);
    assert!(removed.success, "{}", removed.combined());

    // Failure (admission rejection): both print only the header on
    // stdout and the multi-line rejection on stderr.
    let bad_dir = scratch.path().join("shape-needs-call");
    fs::create_dir_all(&bad_dir).unwrap();
    let manifest = json!({
        "name": "shape/needs-call",
        "version": "0.1.0",
        "replaces": "shape",
        "required_capabilities": [{"effect": "call", "constraint": null}],
        "input_schema": base::script_result_schema(),
        "output_schema": base::script_result_schema(),
        "tests": []
    });
    fs::write(
        bad_dir.join("manifest.json"),
        serde_json::to_string_pretty(&manifest).unwrap(),
    )
    .unwrap();
    fs::write(
        bad_dir.join("shape.js"),
        "export default function main(input, effects) { return input; }\n",
    )
    .unwrap();
    for args in [
        vec!["plugin", "check", bad_dir.to_str().unwrap()],
        vec!["plugin", "install", bad_dir.to_str().unwrap()],
    ] {
        let out = run_cli(&state, &args);
        assert!(!out.success, "{args:?} unexpectedly succeeded");
        assert!(
            out.stdout.contains("requested capabilities: call"),
            "{args:?} header on stdout:\n{}",
            out.stdout
        );
        assert!(
            !out.stdout.contains("FAIL") && !out.stdout.contains("schema:"),
            "{args:?} breakdown must not be on stdout:\n{}",
            out.stdout
        );
        assert!(
            out.stderr
                .contains("rejected (requested capabilities: call):")
                && out.stderr.contains("capability: FAIL")
                && out.stderr.contains("requires effect 'call'"),
            "{args:?} multi-line rejection on stderr:\n{}",
            out.stderr
        );
        assert!(
            !out.stdout.contains("admitted") && !out.stderr.contains("admitted"),
            "{args:?} must not claim admitted on failure:\n{}",
            out.combined()
        );
    }
    assert_eq!(plugin_list_text(&state), "(base only)");
}

#[test]
fn plugin_new_bad_slot_includes_usage_hint() {
    let scratch = TempDir::new("plugin-new-bad-slot");
    let state = scratch.path().join("state");
    let dir = scratch.path().join("bogus-plugin");

    let out = run_cli(
        &state,
        &["plugin", "new", dir.to_str().unwrap(), "--slot", "bogus"],
    );
    assert!(!out.success, "plugin new --slot bogus succeeded");
    let combined = out.combined();
    assert!(
        combined.contains("invalid slot 'bogus'"),
        "bad-slot error names the slot:\n{combined}"
    );
    assert!(
        combined.contains("\nRun 'codemode plugin --help' for usage."),
        "bad-slot error carries the concise usage hint:\n{combined}"
    );
    assert!(
        !combined.contains("Subcommands:"),
        "full PLUGIN_USAGE leaked:\n{combined}"
    );
}

#[test]
fn plugin_check_already_active_fails_with_state_dir_aware_hint() {
    let scratch = TempDir::new("plugin-check-active");
    let state = scratch.path().join("state");
    let dir = scratch.path().join("my-policy");

    let created = run_cli(
        &state,
        &["plugin", "new", dir.to_str().unwrap(), "--slot", "policy"],
    );
    assert!(created.success, "{}", created.combined());
    let installed = run_cli(&state, &["plugin", "install", dir.to_str().unwrap()]);
    assert!(installed.success, "{}", installed.combined());
    assert_eq!(plugin_list_text(&state), "policy/my-policy");

    // Re-checking an already-active plugin fails with the
    // state-dir-aware remove-first hint, before any admission run.
    let checked = run_cli(&state, &["plugin", "check", dir.to_str().unwrap()]);
    assert!(!checked.success, "check of an active plugin succeeded");
    let expected = format!(
        "plugin 'policy/my-policy' is already active; remove it first with 'codemode --state-dir {} plugin remove policy/my-policy' before re-checking",
        state.display()
    );
    assert!(
        checked.combined().contains(&expected),
        "already-active hint {expected:?}:\n{}",
        checked.combined()
    );
    assert!(
        !checked.stdout.contains("passed check"),
        "active-plugin check must not claim success:\n{}",
        checked.stdout
    );
    assert_eq!(plugin_list_text(&state), "policy/my-policy");
}

#[test]
fn plugin_remove_not_active_lists_active_plugins() {
    let scratch = TempDir::new("plugin-remove-active-list");
    let state = scratch.path().join("state");

    let installed = run_cli(&state, &["plugin", "install", "policy/read-only"]);
    assert!(installed.success, "{}", installed.combined());

    // Not active: the error lists the currently active plugins.
    let missing = run_cli(&state, &["plugin", "remove", "policy/missing"]);
    assert!(!missing.success, "removing an inactive plugin succeeded");
    let combined = missing.combined();
    assert!(
        combined.contains("plugin 'policy/missing' is not active (active: policy/read-only)"),
        "not-active error lists active plugins:\n{combined}"
    );
    assert!(
        !combined.to_lowercase().contains("overlay"),
        "not-active error leaks internal jargon:\n{combined}"
    );

    // With nothing active, the list is `(none)`.
    let removed = run_cli(&state, &["plugin", "remove", "policy/read-only"]);
    assert!(removed.success, "{}", removed.combined());
    let again = run_cli(&state, &["plugin", "remove", "policy/read-only"]);
    assert!(!again.success, "removing an inactive plugin succeeded");
    assert!(
        again
            .combined()
            .contains("plugin 'policy/read-only' is not active (active: (none))"),
        "not-active error lists (none):\n{}",
        again.combined()
    );
}

#[test]
fn plugin_reset_recovers_corrupt_stack_and_clears_active() {
    let scratch = TempDir::new("plugin-reset-dist");
    let state = scratch.path().join("state");

    let installed = run_cli(&state, &["plugin", "install", "policy/read-only"]);
    assert!(installed.success, "{}", installed.combined());
    assert_eq!(plugin_list_text(&state), "policy/read-only");

    // Present (valid) stack: reset clears the active list.
    let reset = run_cli(&state, &["plugin", "reset"]);
    assert!(reset.success, "plugin reset failed: {}", reset.combined());
    assert_eq!(plugin_list_text(&state), "(base only)");

    // Reinstall, then corrupt the stack: startup fails naming the
    // reset remedy, and reset recovers without a runtime build.
    let installed = run_cli(&state, &["plugin", "install", "policy/read-only"]);
    assert!(installed.success, "{}", installed.combined());
    fs::write(state.join("stack.json"), "not json {{{ corrupt").unwrap();
    let bricked = run_cli(&state, &["plugin", "list"]);
    assert!(!bricked.success, "corrupt stack should fail startup");
    let concrete = format!("codemode --state-dir {} plugin reset", state.display());
    assert!(
        bricked
            .combined()
            .contains("codemode [--state-dir <path>] plugin reset")
            && bricked.combined().contains(&concrete),
        "corrupt stack error mentions plugin reset:\n{}",
        bricked.combined()
    );
    let reset = run_cli(&state, &["plugin", "reset"]);
    assert!(
        reset.success,
        "plugin reset did not recover a corrupt stack: {}",
        reset.combined()
    );
    assert!(
        reset.stdout.contains("reset plugin stack") && reset.stdout.contains(r#"{"active":[]}"#),
        "reset confirmation: {}",
        reset.stdout
    );
    let persisted: Value =
        serde_json::from_str(&fs::read_to_string(state.join("stack.json")).unwrap())
            .expect("stack.json valid after reset");
    assert_eq!(persisted, json!({"active": []}));
    assert_eq!(plugin_list_text(&state), "(base only)");
}

#[test]
fn plugin_subcommand_help_is_concise_and_specific() {
    let scratch = TempDir::new("plugin-subcommand-help");
    let state = scratch.path().join("state");

    let full = run_cli(&state, &["plugin", "--help"]);
    assert!(full.success, "{}", full.combined());
    let full_lines = full.stdout.lines().count();

    for (subcommand, needle) in [
        ("list", "plugin list [--available]"),
        ("install", "plugin install <source>"),
        ("remove", "plugin remove <name>"),
        ("new", "plugin new <dir>"),
        ("check", "plugin check <dir>"),
        ("reset", "plugin reset"),
    ] {
        for help in ["--help", "-h"] {
            let out = run_cli(&state, &["plugin", subcommand, help]);
            assert!(
                out.success,
                "plugin {subcommand} {help} failed: {}",
                out.combined()
            );
            assert!(
                out.stdout.contains(needle),
                "plugin {subcommand} {help} missing {needle:?}:\n{}",
                out.stdout
            );
            assert!(
                out.stdout.lines().count() < full_lines,
                "plugin {subcommand} {help} must be concise vs full usage:\n{}",
                out.stdout
            );
            assert!(
                !out.stdout.to_lowercase().contains("overlay"),
                "plugin {subcommand} help leaks internal jargon:\n{}",
                out.stdout
            );
        }
        // `plugin help <subcommand>` reaches the same usage.
        let via_help = run_cli(&state, &["plugin", "help", subcommand]);
        assert!(
            via_help.success,
            "plugin help {subcommand}: {}",
            via_help.combined()
        );
        assert!(
            via_help.stdout.contains(needle),
            "plugin help {subcommand} missing {needle:?}:\n{}",
            via_help.combined()
        );
    }

    // Specific, not the full sheet: check help does not document install.
    let check = run_cli(&state, &["plugin", "check", "--help"]);
    assert!(check.success, "{}", check.combined());
    assert!(
        !check.stdout.contains("install <source>"),
        "check help must be per-subcommand, not full PLUGIN_USAGE:\n{}",
        check.stdout
    );
    let reset = run_cli(&state, &["plugin", "reset", "--help"]);
    assert!(reset.success, "{}", reset.combined());
    assert!(
        reset.stdout.contains(r#"{"active":[]}"#),
        "reset help documents the target stack:\n{}",
        reset.stdout
    );
}

// -- Micro-polish regressions: `--index` requires `--available` on
//    `plugin list`, and the already-active install hint carries the
//    custom `--state-dir` -------------------------------------------

#[test]
fn plugin_list_index_without_available_is_a_usage_error() {
    let scratch = TempDir::new("plugin-list-index");
    let state = scratch.path().join("state");
    let index_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("index.json");
    let index_arg = index_path.to_str().unwrap();

    // `--index` after the subcommand, in both spellings.
    for args in [
        vec!["plugin", "list", "--index", index_arg],
        vec!["plugin", "list", &format!("--index={index_arg}")],
    ] {
        let out = run_cli(&state, &args);
        assert!(!out.success, "{args:?} unexpectedly succeeded");
        let combined = out.combined();
        assert!(
            combined.contains("plugin list: --index requires --available"),
            "{args:?} error:\n{combined}"
        );
        assert!(
            combined.contains("Run 'codemode plugin --help' for usage."),
            "concise usage hint:\n{combined}"
        );
        assert!(
            !combined.contains("Subcommands:"),
            "full PLUGIN_USAGE leaked:\n{combined}"
        );
    }
    // A global `--index` before the subcommand is rejected too.
    let global_out = {
        let output = Command::new(env!("CARGO_BIN_EXE_codemode"))
            .arg("--state-dir")
            .arg(&state)
            .arg("--index")
            .arg(index_arg)
            .args(["plugin", "list"])
            .output()
            .unwrap();
        Outcome {
            success: output.status.success(),
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        }
    };
    assert!(
        !global_out.success,
        "global --index plugin list unexpectedly succeeded"
    );
    assert!(
        global_out
            .combined()
            .contains("plugin list: --index requires --available"),
        "global --index error:\n{}",
        global_out.combined()
    );

    // With `--available`, the same index is accepted.
    let listed = run_cli(
        &state,
        &["plugin", "list", "--available", "--index", index_arg],
    );
    assert!(
        listed.success,
        "list --available --index: {}",
        listed.combined()
    );
    assert!(
        listed.stdout.contains("policy/read-only"),
        "{}",
        listed.stdout
    );
    // And a plain `plugin list` (no index) is untouched.
    assert_eq!(plugin_list_text(&state), "(base only)");
}

#[test]
fn plugin_install_already_active_hint_includes_state_dir() {
    let scratch = TempDir::new("install-active-hint");
    let state = scratch.path().join("state");

    let installed = run_cli(&state, &["plugin", "install", "policy/read-only"]);
    assert!(installed.success, "{}", installed.combined());
    assert_eq!(plugin_list_text(&state), "policy/read-only");

    // Re-installing an already-active plugin fails with a
    // state-dir-aware remove-first hint.
    let again = run_cli(&state, &["plugin", "install", "policy/read-only"]);
    assert!(!again.success, "double install succeeded");
    let expected = format!(
        "plugin 'policy/read-only' is already active; remove it first with 'codemode --state-dir {} plugin remove policy/read-only'",
        state.display()
    );
    assert!(
        again.combined().contains(&expected),
        "already-active hint {expected:?}:\n{}",
        again.combined()
    );
    assert!(
        !again.combined().to_lowercase().contains("overlay"),
        "hint leaks internal jargon:\n{}",
        again.combined()
    );
    assert_eq!(plugin_list_text(&state), "policy/read-only");
}
