//! Compare the persisted stack against a contract export without starting MCP.
use crate::println_stdout;
use clay_core::compatibility::{ContractSnapshot, Status};
use codemode::{base, effects, state};
use std::path::Path;

pub const USAGE: &str = "codemode compatibility — read-only Plugin preflight

Usage: codemode compatibility export
       codemode [--state-dir <path>] compatibility report <target.json> [--json]

Export the candidate binary's contracts, then run report with the current binary.
A successful report exits zero even when blocked. Inspect status in JSON.
Static checks do not execute Plugins or replace activation tests.";

fn label(status: Status) -> &'static str {
    match status {
        Status::Compatible => "compatible",
        Status::Blocked => "blocked",
        Status::Review => "review",
    }
}

pub fn run(dir: &Path, args: &[String]) -> Result<(), String> {
    if crate::has_help(args) {
        return println_stdout(USAGE);
    }
    let (table, _) = effects::build_effect_table(effects::ToolRegistry::new())?;
    let current =
        ContractSnapshot::from_base(&base::build_base()?, &table).map_err(|e| e.to_string())?;
    let print_json = |value: serde_json::Value| {
        println_stdout(&serde_json::to_string_pretty(&value).map_err(|e| e.to_string())?)
    };
    let (path, json) = match args {
        [cmd] if cmd == "export" => return print_json(serde_json::json!(current)),
        [cmd, path] if cmd == "report" => (path, false),
        [cmd, path, flag] if cmd == "report" && flag == "--json" => (path, true),
        _ => return Err(USAGE.into()),
    };
    let bytes = std::fs::read(path).map_err(|e| format!("{path}: {e}"))?;
    let target = serde_json::from_slice(&bytes).map_err(|e| format!("{path}: {e}"))?;
    let report = current
        .compare(&target, &state::read_plugins(dir)?)
        .map_err(|e| e.to_string())?;
    if json {
        return print_json(serde_json::json!(report));
    }
    println_stdout(&format!(
        "{} {} → {}   {} (static preflight)",
        report.product,
        report.from_version,
        report.to_version,
        label(report.status)
    ))?;
    for change in report.changes {
        let value = |key: &str| {
            change
                .get(key)
                .map_or_else(|| "∅".to_owned(), ToString::to_string)
        };
        println_stdout(&format!(
            "  {}  {} → {}",
            change["path"].as_str().unwrap_or_default(),
            value("before"),
            value("after")
        ))?;
    }
    if report.plugins.is_empty() {
        println_stdout("No installed Plugins.")?;
    }
    for plugin in report.plugins {
        println_stdout(&format!(
            "{:11} {}@{} [{}]",
            label(plugin.status),
            plugin.name,
            plugin.version,
            plugin.slot
        ))?;
        for reason in plugin.reasons {
            let slot = reason["slot"].as_str().unwrap_or_default();
            let message = match reason["code"].as_str().unwrap_or_default() {
                "contract_mismatch" => format!(
                    "Requires {slot} {}, candidate provides {}.",
                    reason["expected"], reason["actual"]
                ),
                "input_schema_mismatch" => format!("Input schema differs from {slot}."),
                "output_schema_mismatch" => format!("Output schema differs from {slot}."),
                "upstream_plugin" => format!("Depends on {} in {slot}.", reason["plugin"]),
                "unversioned_plugin" => "Plugin has no compatibility declaration.".into(),
                "missing_slot" => format!("Candidate has no {slot} slot."),
                "grant_missing" => format!("Candidate lacks grant {}.", reason["grant"]),
                "grant_added" => format!(
                    "Slot gained grant {}. Review its authority.",
                    reason["grant"]
                ),
                "effect_changed" => format!("Effect {} changed.", reason["effect"]),
                "inherited_budget_changed" => format!(
                    "Inherited budget changes from {} to {}.",
                    reason["before"], reason["after"]
                ),
                "budget_exceeded" => format!(
                    "Requested budget {} exceeds {}.",
                    reason["requested"], reason["ceiling"]
                ),
                _ => reason.to_string(),
            };
            println_stdout(&format!("  {message}"))?;
        }
    }
    Ok(())
}
