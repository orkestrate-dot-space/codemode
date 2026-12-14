//! Codemode owns these checks. A Plugin cannot replace them with its own
//! declared tests. Every reply below is synthetic, including run_script.
use crate::base;
use clay_core::{ContractSuite, ContractTest, EffectName, Error, Expected};
use serde_json::{json, Value};

fn envelope(ok: bool) -> Value {
    json!({
        "ok": ok, "value": if ok { json!(42) } else { Value::Null },
        "logs": [], "error": if ok { Value::Null } else { json!("failed") },
        "stats": {"duration_ms": 1, "tool_calls": 0}
    })
}

fn fixture(name: &EffectName, input: Value) -> clay_core::Result<Value> {
    match name.as_str() {
        "catalog" => Ok(json!([{
            "name":"math_add", "description":"Add two numbers", "read_only":true,
            "input_schema":{"type":"object"}
        }])),
        "call" => Err(Error::InvokeFailed("host refused the tool call".into())),
        "run_script" if input["code"] == "return 42;" => Ok(envelope(true)),
        _ => Err(Error::InvokeFailed(format!(
            "unexpected fixture call to {name}"
        ))),
    }
}

pub(crate) fn suite() -> ContractSuite {
    ContractSuite::new(
        vec![
            ContractTest {
                name: "exact search preserves tool identity",
                slot: base::discover_id(),
                input: json!({"query":"math_add"}),
                // A user may filter results. Every remaining ID must still
                // refer to the original tool with its real read-only flag.
                expected: Expected::Output(|out| {
                    out["tools"].as_array().is_some_and(|tools| {
                        tools.len() <= 1
                            && tools
                                .iter()
                                .all(|t| t["name"] == "math_add" && t["read_only"] == true)
                    })
                }),
            },
            ContractTest {
                name: "plain JavaScript returns its value",
                slot: base::execute_id(),
                input: json!({"language":"js", "code":"return 42;"}),
                expected: Expected::Output(|out| {
                    out["ok"] == true && out["value"] == 42 && out["error"].is_null()
                }),
            },
            ContractTest {
                name: "a refused tool call cannot become a successful result",
                slot: base::policy_id(),
                input: json!({"tool":"contract/refused","args":{}}),
                expected: Expected::Refusal,
            },
            ContractTest {
                name: "formatting preserves failure status",
                slot: base::shape_id(),
                input: envelope(false),
                expected: Expected::Output(|out| {
                    out["ok"] == false && out["error"].as_str().is_some_and(|s| !s.is_empty())
                }),
            },
        ],
        fixture,
    )
}
