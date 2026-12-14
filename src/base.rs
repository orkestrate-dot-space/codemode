//! The immutable codemode base: four slots — `discover`, `execute`,
//! `policy`, `shape` (I4 — plugins replace slot modules; nothing
//! mutates the base).
//!
//! - `discover` is granted `catalog` only. It queries the catalog
//!   effect and returns the matching tool descriptors.
//! - `execute` is granted `run_script` only. It runs the guest
//!   script through that effect, then passes the `ScriptResult`
//!   envelope through the `shape` slot via `clay:slot/shape`
//!   (cross-slot call A3: `shape` runs under its own grants — none).
//! - `policy` is granted `call` only. It takes `{tool, args}` and
//!   forwards to the `call` effect. This is the sole path from any
//!   guest script to a registered tool: plugins replacing `policy`
//!   can allowlist/blocklist tools, and no guest code can skip it.
//! - `shape` is granted **nothing** (empty capability set). It only
//!   normalizes/passes through the `ScriptResult` envelope, so it
//!   can never call `call` or `run_script` itself.
//!
//! Slot schemas here are authoritative: a plugin manifest must
//! declare schemas exactly equal to its target slot's (2.1).

use clay_core::{Base, CapabilityGrant, EffectName, Module, ModuleId, Slot, Version};
use serde_json::{json, Value};

/// Each Slot has its own call budget. The host also applies an overall
/// per-invocation limit. A lower Plugin budget affects its own calls.
pub const SLOT_BUDGET: usize = 100;

/// `discover` slot source: query the catalog, return descriptors.
pub const DISCOVER_JS: &str = r##"
export default async function main(input, effects) {
  if (!input || typeof input.query !== "string") {
    throw new Error("discover: input.query must be a string");
  }
  const tools = await effects.catalog({ query: input.query });
  return { tools: tools };
}
"##;

/// `execute` slot source: run the script, shape the result.
pub const EXECUTE_JS: &str = r##"
import shape from "clay:slot/shape";
export default async function main(input, effects) {
  if (!input || typeof input.code !== "string") {
    throw new Error("execute: input.code must be a string");
  }
  const language = (input.language === undefined || input.language === null) ? "js" : input.language;
  if (typeof language !== "string") {
    throw new Error("execute: input.language must be a string");
  }
  const result = await effects.run_script({ language: language, code: input.code });
  return await shape(result);
}
"##;

/// `policy` slot source: forward `{tool, args}` to the `call` effect.
pub const POLICY_JS: &str = r##"
export default async function main(input, effects) {
  if (!input || typeof input.tool !== "string" || input.tool.length === 0) {
    throw new Error("policy: input.tool must be a non-empty string");
  }
  const args = input.args === undefined ? null : input.args;
  return await effects.call({ tool: input.tool, args: args });
}
"##;

/// `shape` slot source: pass the ScriptResult envelope through,
/// filling defaults. Receives an empty frozen `effects` object and
/// intentionally never touches it.
pub const SHAPE_JS: &str = r##"
export default function main(input, effects) {
  const result = (input && typeof input === "object") ? input : {};
  const stats = (result.stats && typeof result.stats === "object") ? result.stats : {};
  return {
    ok: Boolean(result.ok),
    value: result.value === undefined ? null : result.value,
    logs: Array.isArray(result.logs) ? result.logs : [],
    error: result.error === undefined ? null : result.error,
    stats: {
      duration_ms: typeof stats.duration_ms === "number" ? stats.duration_ms : 0,
      tool_calls: typeof stats.tool_calls === "number" ? stats.tool_calls : 0
    }
  };
}
"##;

pub fn discover_id() -> ModuleId {
    ModuleId::new("discover").expect("static module id is valid")
}

pub fn execute_id() -> ModuleId {
    ModuleId::new("execute").expect("static module id is valid")
}

pub fn policy_id() -> ModuleId {
    ModuleId::new("policy").expect("static module id is valid")
}

pub fn shape_id() -> ModuleId {
    ModuleId::new("shape").expect("static module id is valid")
}

/// Schema of one tool descriptor (`{name, description, input_schema, read_only}`).
pub fn tool_descriptor_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "name": {"type": "string"},
            "description": {"type": "string"},
            "input_schema": {"type": "object"},
            "read_only": {"type": "boolean"}
        },
        "required": ["name", "description", "input_schema", "read_only"],
        "additionalProperties": false
    })
}

/// `discover` input: `{query}`.
pub fn discover_input_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "query": {"type": "string"}
        },
        "required": ["query"],
        "additionalProperties": false
    })
}

/// `discover` output: `{tools: ToolDescriptor[]}`.
pub fn discover_output_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "tools": {"type": "array", "items": tool_descriptor_schema()}
        },
        "required": ["tools"],
        "additionalProperties": false
    })
}

/// The `ScriptResult` envelope returned by `run_script`, shaped by
/// `shape`, and returned by `execute`:
/// `{ok, value, logs, error, stats: {duration_ms, tool_calls}}`.
pub fn script_result_schema() -> Value {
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

/// `execute` input: `{code, language?}`.
pub fn execute_input_schema() -> Value {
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

/// `policy` input: `{tool, args?}` (`args` is arbitrary JSON).
pub fn policy_input_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "tool": {"type": "string"},
            "args": {}
        },
        "required": ["tool"],
        "additionalProperties": false
    })
}

/// `policy` output: the tool result — arbitrary JSON, so the open schema.
pub fn policy_output_schema() -> Value {
    json!({})
}

fn grant(effect: &str) -> Result<CapabilityGrant, String> {
    let name = EffectName::new(effect).map_err(|error| error.to_string())?;
    Ok(CapabilityGrant::new(name, json!(null)))
}

/// Build the fixed four-slot base. The `shape` slot deliberately
/// grants no effects.
pub fn build_base() -> Result<Base, String> {
    let discover_slot = Slot::new(
        discover_id(),
        Module::js(discover_id(), DISCOVER_JS),
        discover_input_schema(),
        discover_output_schema(),
        vec![grant("catalog")?],
        SLOT_BUDGET,
    )
    .map_err(|error| error.to_string())?
    .with_contract_version(Version::new(1, 0, 0));

    let execute_slot = Slot::new(
        execute_id(),
        Module::js(execute_id(), EXECUTE_JS),
        execute_input_schema(),
        script_result_schema(),
        vec![grant("run_script")?],
        SLOT_BUDGET,
    )
    .map_err(|error| error.to_string())?
    .with_contract_version(Version::new(1, 0, 0));

    let policy_slot = Slot::new(
        policy_id(),
        Module::js(policy_id(), POLICY_JS),
        policy_input_schema(),
        policy_output_schema(),
        vec![grant("call")?],
        SLOT_BUDGET,
    )
    .map_err(|error| error.to_string())?
    .with_contract_version(Version::new(1, 0, 0));

    let shape_slot = Slot::new(
        shape_id(),
        Module::js(shape_id(), SHAPE_JS),
        script_result_schema(),
        script_result_schema(),
        vec![],
        SLOT_BUDGET,
    )
    .map_err(|error| error.to_string())?
    .with_contract_version(Version::new(1, 0, 0));

    Base::new_named(
        "codemode",
        Version::parse(env!("CARGO_PKG_VERSION")).map_err(|error| error.to_string())?,
        vec![discover_slot, execute_slot, policy_slot, shape_slot],
    )
    .map_err(|error| error.to_string())
}
