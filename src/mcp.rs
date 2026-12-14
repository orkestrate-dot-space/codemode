//! Clean JSON-RPC 2.0 stdio MCP server (newline-delimited JSON).
//!
//! Methods: `initialize`, `notifications/initialized`, `tools/list`,
//! `tools/call` (plus `ping`). Exposes two MCP tools:
//!
//! - `search(query)` — invokes the `discover` slot.
//! - `execute(code, language?)` (`lang` is accepted as a fallback
//!   alias for `language`) — invokes the `execute` slot.
//!
//! Tool-call results carry both the MCP `content` text form (the
//! JSON-encoded slot result) and `structuredContent` (the result
//! itself). A `ScriptResult` with `ok: false` is reported with
//! `isError: true` but keeps its envelope in `structuredContent`.
//! Stdout is the protocol channel: this module writes nothing else.

use std::sync::Arc;

use clay_core::Runtime;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt};

use crate::base;

const DEFAULT_PROTOCOL_VERSION: &str = "2024-11-05";

fn tools_list() -> Value {
    json!({
        "tools": [
            {
                "name": "search",
                "description": "Search the codemode tool catalog by name/description substring (empty query lists all tools). Returns {tools: [{name, description, input_schema, read_only}]}.",
                "inputSchema": {
                    "type": "object",
                    "properties": {"query": {"type": "string", "description": "Optional substring filter (omit or empty string lists all tools)"}},
                    "additionalProperties": false
                }
            },
            {
                "name": "execute",
                "description": "Run a JavaScript snippet in the codemode sandbox. The snippet may `await mcp.<server>.<tool>(args)` for downstream tools (hyphens in server/tool names sanitize `-` -> `_`, e.g. `mcp.my_server.list_issues(args)`), `await tools.call(name, args)` for any tool, `await Promise.all([...])` for parallel calls, and `console.log(...)` (also warn/error); it returns a ScriptResult {ok, value, logs, error, stats}.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "code": {"type": "string"},
                        "language": {"type": "string"},
                        "lang": {"type": "string"}
                    },
                    "required": ["code"],
                    "additionalProperties": false
                }
            }
        ]
    })
}

fn success(id: &Value, result: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "result": result})
}

fn error(id: &Value, code: i64, message: String) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {"code": code, "message": message}
    })
}

fn tool_result(value: &Value, is_error: bool) -> Value {
    let text = serde_json::to_string(value).unwrap_or_else(|_| "null".to_string());
    json!({
        "content": [{"type": "text", "text": text}],
        "structuredContent": value,
        "isError": is_error,
    })
}

/// Handle one JSON-RPC message. Returns `Some(response)` for
/// requests (messages with an `id`) and `None` for notifications.
pub async fn handle_message(runtime: &Runtime, message: &Value) -> Option<Value> {
    let method = message.get("method")?.as_str()?;
    let id = message.get("id").cloned();
    let params = message.get("params").cloned().unwrap_or(Value::Null);

    let response = match method {
        "initialize" => {
            let protocol_version = params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .unwrap_or(DEFAULT_PROTOCOL_VERSION)
                .to_string();
            json!({
                "protocolVersion": protocol_version,
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "codemode", "version": env!("CARGO_PKG_VERSION")},
            })
        }
        "ping" => json!({}),
        "tools/list" => tools_list(),
        "tools/call" => {
            let name = params
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let arguments = params.get("arguments").cloned().unwrap_or(json!({}));
            match call_tool(runtime, &name, &arguments).await {
                Ok(result) => result,
                Err(message) => {
                    return Some(error(&id.unwrap_or(Value::Null), -32602, message));
                }
            }
        }
        other => {
            // Unknown notifications are ignored; unknown requests get
            // a Method-not-found error below.
            let Some(id) = &id else {
                return None;
            };
            return Some(error(id, -32601, format!("method not found: {other}")));
        }
    };

    let id = id?;
    Some(success(&id, response))
}

async fn call_tool(runtime: &Runtime, name: &str, arguments: &Value) -> Result<Value, String> {
    match name {
        "search" => {
            // `query` is optional: omitted or null defaults to ""
            // (lists all tools); a present non-string is an error.
            let query = match arguments.get("query") {
                None | Some(Value::Null) => "",
                Some(Value::String(value)) => value.as_str(),
                Some(_) => {
                    return Err("search: arguments.query must be a string".to_string());
                }
            };
            let result = runtime
                .invoke(&base::discover_id(), json!({"query": query}))
                .await
                .map_err(|error| format!("search failed in discover slot: {error}"))?;
            Ok(tool_result(&result, false))
        }
        "execute" => {
            let code = arguments
                .get("code")
                .and_then(Value::as_str)
                .ok_or_else(|| "execute: arguments.code must be a string".to_string())?;
            let language = arguments
                .get("language")
                .and_then(Value::as_str)
                .or_else(|| arguments.get("lang").and_then(Value::as_str))
                .unwrap_or("js");
            let result = runtime
                .invoke(
                    &base::execute_id(),
                    json!({"language": language, "code": code}),
                )
                .await
                .map_err(|error| format!("execute failed in execute slot: {error}"))?;
            let is_error = result.get("ok").and_then(Value::as_bool) == Some(false);
            Ok(tool_result(&result, is_error))
        }
        other => Err(format!("unknown tool '{other}'")),
    }
}

/// Serve newline-delimited JSON-RPC on stdin/stdout until EOF.
/// Parse errors are answered with `-32700` and the loop continues.
pub async fn serve_stdio(runtime: Arc<Runtime>) -> Result<(), String> {
    serve(runtime, None).await
}

/// Serve the same transport, watching the on-disk Plugin stack at call boundaries.
pub async fn serve_live(
    state: &std::path::Path,
    registry: crate::ToolRegistry,
) -> Result<(), String> {
    let (live, runtime) = crate::state::LiveStack::open(state, registry).await?;
    serve(runtime, Some(live)).await
}

async fn serve(
    mut runtime: Arc<Runtime>,
    mut live: Option<crate::state::LiveStack>,
) -> Result<(), String> {
    let stdin = tokio::io::stdin();
    let mut reader = tokio::io::BufReader::new(stdin).lines();
    let mut stdout = tokio::io::stdout();

    while let Some(line) = reader
        .next_line()
        .await
        .map_err(|error| format!("failed to read MCP stdin: {error}"))?
    {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let message: Value = match serde_json::from_str(trimmed) {
            Ok(message) => message,
            Err(parse_error) => {
                let response = error(&Value::Null, -32700, format!("parse error: {parse_error}"));
                write_line(&mut stdout, &response).await?;
                continue;
            }
        };
        if message["method"] == "tools/call" {
            if let Some(stack) = &mut live {
                if let Err(error) = stack.refresh(&mut runtime).await {
                    eprintln!(
                        "codemode: Plugin reload failed; keeping last working stack: {error}"
                    );
                }
            }
        }
        if let Some(response) = handle_message(&runtime, &message).await {
            write_line(&mut stdout, &response).await?;
        }
    }
    Ok(())
}

async fn write_line(stdout: &mut tokio::io::Stdout, value: &Value) -> Result<(), String> {
    let mut line = serde_json::to_string(value)
        .map_err(|error| format!("failed to serialize MCP response: {error}"))?;
    line.push('\n');
    stdout
        .write_all(line.as_bytes())
        .await
        .map_err(|error| format!("failed to write MCP response: {error}"))?;
    stdout
        .flush()
        .await
        .map_err(|error| format!("failed to flush MCP response: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn test_runtime() -> Arc<Runtime> {
        crate::state::build_in_memory_runtime(crate::effects::ToolRegistry::with_builtins())
            .await
            .expect("runtime builds")
    }

    async fn call_execute(runtime: &Runtime, arguments: Value) -> Value {
        let response = handle_message(
            runtime,
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": "execute", "arguments": arguments}
            }),
        )
        .await
        .expect("tools/call gets a response");
        response["result"].clone()
    }

    #[test]
    fn execute_tool_schema_allows_lang_alongside_language() {
        let listed = tools_list();
        let execute = &listed["tools"][1];
        assert_eq!(execute["name"], json!("execute"));
        assert_eq!(
            execute["inputSchema"]["properties"]["code"]["type"],
            json!("string")
        );
        assert_eq!(
            execute["inputSchema"]["properties"]["language"]["type"],
            json!("string")
        );
        assert_eq!(
            execute["inputSchema"]["properties"]["lang"]["type"],
            json!("string"),
            "optional lang alias must be in the schema (additionalProperties is false): {execute}"
        );
        assert_eq!(execute["inputSchema"]["required"], json!(["code"]));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn execute_lang_python_is_unsupported_not_silently_js() {
        let runtime = test_runtime().await;
        // `{code, lang}` (no `language`) must reach the execute slot
        // as the requested language, so an unsupported one yields the
        // `isError: true` unsupported-language envelope instead of
        // silently running the code as JavaScript.
        let result = call_execute(&runtime, json!({"code": "return 1;", "lang": "python"})).await;
        assert_eq!(result["isError"], json!(true), "lang=python: {result}");
        assert_eq!(result["structuredContent"]["ok"], json!(false), "{result}");
        let error = result["structuredContent"]["error"]
            .as_str()
            .expect("unsupported-language error");
        assert!(
            error.contains("unsupported language") && error.contains("python"),
            "unsupported-language envelope: {error}"
        );

        // The long `language` spelling keeps working the same way.
        let result =
            call_execute(&runtime, json!({"code": "return 1;", "language": "python"})).await;
        assert_eq!(result["isError"], json!(true), "language=python: {result}");
        assert_eq!(result["structuredContent"]["ok"], json!(false), "{result}");

        // `lang` is only a fallback: a supported `lang` runs, and an
        // explicit `language` wins over a bogus `lang`.
        let result = call_execute(&runtime, json!({"code": "return 7;", "lang": "js"})).await;
        assert_eq!(result["isError"], json!(false), "lang=js: {result}");
        assert_eq!(result["structuredContent"]["value"], json!(7), "{result}");
        let result = call_execute(
            &runtime,
            json!({"code": "return 8;", "language": "js", "lang": "python"}),
        )
        .await;
        assert_eq!(result["isError"], json!(false), "language wins: {result}");
        assert_eq!(result["structuredContent"]["value"], json!(8), "{result}");
    }
}
