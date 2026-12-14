//! Downstream stdio MCP client pool (zero new crates: `tokio` process
//! + newline-delimited JSON-RPC 2.0 over stdio pipes).
//!
//! - Lazy: a server process is spawned on first catalog/call for that
//!   server, speaks `initialize` -> `notifications/initialized` ->
//!   `tools/list` / `tools/call`, and is reused for the life of this
//!   process. Every RPC is bounded by [`CALL_TIMEOUT`].
//! - `${VAR}` / `{env:VAR}` placeholders in a server's command, args,
//!   and env values are expanded from the host environment **only**
//!   in host memory at spawn time. Expanded values are never written
//!   to `servers.json` (the unexpanded definitions are persisted),
//!   never returned in `catalog`, and never exposed to QuickJS or
//!   `inspect()`.
//! - Discovered tools are namespaced `"<server>/<tool>"` and plugged
//!   behind the existing `catalog` / `call` effects (see
//!   `effects::ToolRegistry::search_async` / `call_async`), so every
//!   downstream call still routes through the `policy` slot.
//!   `annotations.readOnlyHint` (when present) is preserved as the
//!   descriptor's `read_only`; absent means mutating (`false`).

use std::collections::BTreeMap;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;
use tokio::time::timeout;

use crate::effects::ToolDescriptor;

/// Per-RPC timeout for downstream calls (spawn handshake included).
pub const CALL_TIMEOUT: Duration = Duration::from_secs(10);

const PROTOCOL_VERSION: &str = "2024-11-05";

/// One downstream stdio server definition, exactly as persisted in
/// `<state-dir>/servers.json`. Placeholders stay unexpanded on disk.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DownstreamServerDef {
    pub command: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
}

/// Outcome of parsing an imported MCP client config.
#[derive(Clone, Debug, Default)]
pub struct ImportedServers {
    /// Stdio servers accepted from the config, keyed by server name.
    pub servers: BTreeMap<String, DownstreamServerDef>,
    /// Human-readable skip notices (the CLI prints these to stderr).
    pub notices: Vec<String>,
}

// -- Placeholder expansion (host memory only, at spawn time) -----------

/// Expand `${VAR}` and `{env:VAR}` from the host environment. A
/// missing variable expands to the empty string. The shell-style
/// default form `${VAR:-default}` (also `{env:VAR:-default}`) uses
/// `default` when `VAR` is unset *or empty*, without any
/// unset-variable warning. Only valid env-var names
/// (`[A-Za-z_][A-Za-z0-9_]*`) expand — shell parameter expansions
/// like `${line#pat}` in a script arg pass through untouched, as do
/// unmatched braces. The result must never be persisted or returned
/// to guest/catalog/inspect surfaces.
pub fn expand_placeholders(value: &str) -> String {
    expand_placeholders_reporting_missing(value, &mut |_| {})
}

/// Like [`expand_placeholders`], but invokes `on_missing` with the
/// variable name for every plain placeholder whose variable is
/// unset in the host environment (the placeholder still expands to
/// empty). `${VAR:-default}` expansions never report missing: an
/// unset or empty variable simply yields `default`.
fn expand_placeholders_reporting_missing<F: FnMut(&str)>(
    value: &str,
    on_missing: &mut F,
) -> String {
    fn expand_at<F: FnMut(&str)>(
        out: &mut String,
        after: &str,
        on_missing: &mut F,
    ) -> Option<usize> {
        let end = after.find('}')?;
        let inner = &after[..end];
        // Split an optional `:-default` suffix off the variable
        // name; the default is everything up to the closing brace.
        let (name, default) = match inner.split_once(":-") {
            Some((name, default)) => (name, Some(default)),
            None => (inner, None),
        };
        let valid = !name.is_empty()
            && name
                .chars()
                .next()
                .is_some_and(|ch| ch.is_ascii_alphabetic() || ch == '_')
            && name
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == '_');
        if !valid {
            return None;
        }
        match (std::env::var(name), default) {
            (Ok(expanded), Some(default)) => {
                if expanded.is_empty() {
                    out.push_str(default);
                } else {
                    out.push_str(&expanded);
                }
            }
            (Ok(expanded), None) => out.push_str(&expanded),
            (Err(_), Some(default)) => out.push_str(default),
            (Err(_), None) => on_missing(name),
        }
        Some(end + 1)
    }
    let mut out = String::with_capacity(value.len());
    let mut rest = value;
    while !rest.is_empty() {
        let expanded = rest
            .strip_prefix("${")
            .and_then(|after| expand_at(&mut out, after, on_missing))
            .or_else(|| {
                rest.strip_prefix("{env:")
                    .and_then(|after| expand_at(&mut out, after, on_missing))
            });
        if let Some(consumed) = expanded {
            // `consumed` counts from just after the "${" / "{env:"
            // prefix; recompute the remaining slice from that.
            let prefix_len = if rest.starts_with("${") { 2 } else { 5 };
            rest = &rest[prefix_len + consumed..];
            continue;
        }
        let ch = rest.chars().next().expect("rest is non-empty");
        out.push(ch);
        rest = &rest[ch.len_utf8()..];
    }
    out
}

// -- Import parsing ------------------------------------------------------

fn json_scalar_to_string(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        Value::Bool(flag) => Some(flag.to_string()),
        _ => None,
    }
}

fn string_array(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(json_scalar_to_string).collect())
        .unwrap_or_default()
}

fn string_map(value: Option<&Value>) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    if let Some(map) = value.and_then(Value::as_object) {
        for (key, item) in map {
            if let Some(text) = json_scalar_to_string(item) {
                out.insert(key.clone(), text);
            }
        }
    }
    out
}

/// True when a command/arg token names this binary: the basename
/// (after splitting on path separators / whitespace) is exactly
/// `codemode` (or `codemode.exe`). Token-exact, so a legitimate
/// server whose name merely contains the substring (e.g.
/// `codemode-tools`) is not mistaken for a self-reference.
fn invokes_codemode(command_text: &str) -> bool {
    command_text
        .split(|ch: char| ch.is_whitespace() || ch == '/' || ch == '\\')
        .any(|part| {
            let part = part.trim_matches(|ch| ch == '"' || ch == '\'' || ch == ',' || ch == ';');
            part == "codemode" || part == "codemode.exe"
        })
}

/// Extract `(command, args)` from an entry's `command` field: a plain
/// string (args from the sibling `args` array), or an array whose
/// first element is the command (OpenCode `local` form).
fn entry_command(entry: &Value) -> Option<(String, Vec<String>)> {
    match entry.get("command") {
        Some(Value::String(command)) => Some((command.clone(), string_array(entry.get("args")))),
        Some(Value::Array(parts)) => {
            let first = parts.first().and_then(Value::as_str)?;
            let mut args: Vec<String> = parts[1..]
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect();
            args.extend(string_array(entry.get("args")));
            Some((first.to_string(), args))
        }
        _ => None,
    }
}

/// Parse a standard MCP client config: `mcpServers` (Claude Code /
/// Cursor) and/or `mcp` (OpenCode) top-level objects, including
/// OpenCode V2's nested `mcp.servers` container. Entries named
/// `codemode`, or whose command invokes the `codemode` binary, are
/// skipped (self-wrap guard); non-stdio
/// entries (`url`, or `type` http/sse/remote, or no command) are
/// skipped with a `skipping non-stdio server ...` notice.
/// Placeholders in command/args/env are preserved verbatim.
pub fn parse_import_config(text: &str) -> Result<ImportedServers, String> {
    let root: Value = serde_json::from_str(text)
        .map_err(|error| format!("import config is not valid JSON: {error}"))?;
    let root = root
        .as_object()
        .ok_or_else(|| "import config must be a JSON object".to_string())?;

    let mut containers: Vec<&serde_json::Map<String, Value>> = Vec::new();
    for key in ["mcpServers", "mcp"] {
        if let Some(map) = root.get(key).and_then(Value::as_object) {
            containers.push(map);
        }
    }
    // OpenCode V2 nests servers under `mcp.servers`; treat that map
    // as an additional container (after the flat `mcp` entries, so a
    // nested entry wins on a name collision).
    if let Some(nested) = root
        .get("mcp")
        .and_then(Value::as_object)
        .and_then(|mcp| mcp.get("servers"))
        .and_then(Value::as_object)
    {
        containers.push(nested);
    }
    if containers.is_empty() {
        // Tolerate a bare `{ "<server>": {command, ...} }` map.
        containers.push(root);
    }

    let mut imported = ImportedServers::default();
    for container in containers {
        for (name, entry) in container {
            if !entry.is_object() {
                let bare_map_entry = root.contains_key("mcpServers") || root.contains_key("mcp");
                if !bare_map_entry {
                    continue;
                }
                imported
                    .notices
                    .push(format!("skipping server '{name}': invalid entry"));
                continue;
            }
            if name == "codemode" {
                imported.notices.push(format!(
                    "skipping codemode server '{name}' (self-reference)"
                ));
                continue;
            }
            // The OpenCode V2 `mcp.servers` container itself is not a
            // server; its entries are picked up via the nested
            // container added above, so skip it silently here.
            let is_nested_container = name == "servers"
                && entry.get("command").is_none()
                && entry.get("url").is_none()
                && entry.get("type").is_none()
                && entry
                    .as_object()
                    .is_some_and(|map| map.values().all(Value::is_object));
            if is_nested_container {
                continue;
            }
            let command = entry_command(entry);
            if let Some((command_text, command_args)) = &command {
                if invokes_codemode(command_text)
                    || command_args.iter().any(|arg| invokes_codemode(arg))
                {
                    imported.notices.push(format!(
                        "skipping codemode server '{name}' (self-reference)"
                    ));
                    continue;
                }
            }
            let declared_type = entry.get("type").and_then(Value::as_str).unwrap_or("");
            let non_stdio =
                entry.get("url").is_some() || matches!(declared_type, "http" | "sse" | "remote");
            let Some((command_text, args)) = command else {
                // No command: a remote (http/sse) entry we cannot run.
                imported
                    .notices
                    .push(format!("skipping non-stdio server '{name}' (stdio only)"));
                continue;
            };
            if non_stdio {
                imported
                    .notices
                    .push(format!("skipping non-stdio server '{name}' (stdio only)"));
                continue;
            }
            if name.is_empty()
                || name.contains('/')
                || name.chars().any(|ch| ch.is_whitespace() || ch.is_control())
            {
                imported
                    .notices
                    .push(format!("skipping server '{name}': invalid server name"));
                continue;
            }
            let env = string_map(entry.get("env").or_else(|| entry.get("environment")));
            imported.servers.insert(
                name.clone(),
                DownstreamServerDef {
                    command: command_text,
                    args,
                    env,
                },
            );
        }
    }
    Ok(imported)
}

// -- Connection ------------------------------------------------------------

struct Connection {
    child: Child,
    stdin: ChildStdin,
    stdout: tokio::io::Lines<BufReader<ChildStdout>>,
    next_id: u64,
    descriptors: Vec<ToolDescriptor>,
}

impl Connection {
    fn kill(&mut self) {
        let _ = self.child.start_kill();
    }
}

#[derive(Default)]
struct PoolInner {
    defs: BTreeMap<String, DownstreamServerDef>,
    conns: BTreeMap<String, Connection>,
}

/// Lazy pool of downstream stdio MCP servers. Cheap to clone (shared
/// interior); spawned processes live until this process exits or a
/// connection fails (then it is killed and respawned on next use).
#[derive(Clone, Default)]
pub struct DownstreamPool {
    inner: Arc<Mutex<PoolInner>>,
}

impl DownstreamPool {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn from_defs(defs: BTreeMap<String, DownstreamServerDef>) -> Self {
        Self {
            inner: Arc::new(Mutex::new(PoolInner {
                defs,
                conns: BTreeMap::new(),
            })),
        }
    }

    /// Snapshot of configured (unexpanded) server definitions.
    pub async fn defs(&self) -> BTreeMap<String, DownstreamServerDef> {
        self.inner.lock().await.defs.clone()
    }

    pub async fn is_empty(&self) -> bool {
        self.inner.lock().await.defs.is_empty()
    }

    /// The server owning a namespaced tool name `"<server>/<tool>"`
    /// (longest configured prefix wins), if any.
    pub async fn server_for_tool(&self, namespaced: &str) -> Option<String> {
        let defs = self.inner.lock().await.defs.clone();
        server_for_tool(&defs, namespaced).map(str::to_string)
    }

    /// All downstream descriptors, lazily connecting every configured
    /// server. A server that fails to start/handshake is skipped
    /// with a stderr warning naming only the server (never expanded
    /// command/args/env) so one dead server cannot hide the rest.
    pub async fn descriptors(&self) -> Vec<ToolDescriptor> {
        let names: Vec<String> = self.inner.lock().await.defs.keys().cloned().collect();
        let mut inner = self.inner.lock().await;
        let mut out = Vec::new();
        for name in names {
            match connect(&mut inner, &name).await {
                Ok(descriptors) => out.extend(descriptors),
                Err(error) => {
                    eprintln!("warning: downstream server '{name}' unavailable: {error}");
                }
            }
        }
        out
    }

    /// Call a namespaced downstream tool `"<server>/<tool>"` with
    /// JSON `args`. Returns `structuredContent` when the server
    /// provides it, else the parsed text content, else the raw MCP
    /// result. `isError` results become `Err`.
    pub async fn call(&self, namespaced: &str, args: Value) -> Result<Value, String> {
        let mut inner = self.inner.lock().await;
        let server = server_for_tool(&inner.defs, namespaced)
            .ok_or_else(|| format!("unknown downstream tool '{namespaced}'"))?
            .to_string();
        let raw_tool = namespaced[server.len() + 1..].to_string();
        connect(&mut inner, &server).await?;
        let result = {
            let conn = inner
                .conns
                .get_mut(&server)
                .expect("connection just established");
            let arguments = if args.is_null() { json!({}) } else { args };
            rpc(
                conn,
                &server,
                "tools/call",
                json!({"name": raw_tool, "arguments": arguments}),
            )
            .await
        };
        match result {
            Ok(result) => unwrap_tool_result(&result),
            Err(error) => {
                if let Some(conn) = inner.conns.get_mut(&server) {
                    conn.kill();
                }
                inner.conns.remove(&server);
                Err(error)
            }
        }
    }
}

fn server_for_tool<'a>(
    defs: &'a BTreeMap<String, DownstreamServerDef>,
    namespaced: &str,
) -> Option<&'a str> {
    defs.keys()
        .filter(|server| {
            namespaced
                .strip_prefix(server.as_str())
                .is_some_and(|rest| rest.starts_with('/'))
        })
        .max_by_key(|server| server.len())
        .map(String::as_str)
}

/// Return the (possibly newly spawned) connection's descriptors.
async fn connect(inner: &mut PoolInner, server: &str) -> Result<Vec<ToolDescriptor>, String> {
    if let Some(conn) = inner.conns.get(server) {
        return Ok(conn.descriptors.clone());
    }
    let def = inner
        .defs
        .get(server)
        .ok_or_else(|| format!("unknown downstream server '{server}'"))?
        .clone();
    let conn = spawn_connected(server, &def).await?;
    let descriptors = conn.descriptors.clone();
    inner.conns.insert(server.to_string(), conn);
    Ok(descriptors)
}

/// Expand `${VAR}` / `{env:VAR}` placeholders in a server's `args`
/// (host memory only, at spawn time), warning on stderr for every
/// placeholder that references an unset environment variable — the
/// same never-silent treatment `env` values get below, so a missing
/// variable in an arg (e.g. a token flag) cannot look like an
/// empty-but-valid value downstream.
fn expand_args_with_missing_warnings(server: &str, args: &[String]) -> Vec<String> {
    args.iter()
        .enumerate()
        .map(|(index, arg)| {
            expand_placeholders_reporting_missing(arg, &mut |var| {
                eprintln!(
                    "warning: downstream server '{server}' arg #{index} references unset environment variable '{var}'"
                );
            })
        })
        .collect()
}

async fn spawn_connected(server: &str, def: &DownstreamServerDef) -> Result<Connection, String> {
    // Expansion happens here, in host memory, at spawn time only.
    let command = expand_placeholders(&def.command);
    let args = expand_args_with_missing_warnings(server, &def.args);
    let env: Vec<(String, String)> = def
        .env
        .iter()
        .map(|(key, value)| {
            // Warn (never silently) when an env placeholder references
            // an unset host variable: missing auth config must not
            // look like an empty-but-valid secret downstream.
            let expanded_key = expand_placeholders_reporting_missing(key, &mut |var| {
                eprintln!(
                    "warning: downstream server '{server}' env '{key}' references unset environment variable '{var}'"
                );
            });
            let expanded_value = expand_placeholders_reporting_missing(value, &mut |var| {
                eprintln!(
                    "warning: downstream server '{server}' env '{key}' references unset environment variable '{var}'"
                );
            });
            (expanded_key, expanded_value)
        })
        .collect();
    let mut process = Command::new(&command)
        .args(&args)
        .envs(env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|error| format!("failed to start downstream server '{server}': {error}"))?;
    let stdin = process
        .stdin
        .take()
        .ok_or_else(|| format!("downstream server '{server}' has no stdin pipe"))?;
    let stdout = process
        .stdout
        .take()
        .ok_or_else(|| format!("downstream server '{server}' has no stdout pipe"))?;
    let mut conn = Connection {
        child: process,
        stdin,
        stdout: BufReader::new(stdout).lines(),
        next_id: 1,
        descriptors: Vec::new(),
    };
    let handshake = async {
        rpc(
            &mut conn,
            server,
            "initialize",
            json!({
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {"name": "codemode", "version": env!("CARGO_PKG_VERSION")},
            }),
        )
        .await?;
        notify(&mut conn, server, "notifications/initialized").await?;
        let listed = rpc(&mut conn, server, "tools/list", json!({})).await?;
        Ok::<Value, String>(listed)
    };
    match timeout(CALL_TIMEOUT, handshake).await {
        Ok(Ok(listed)) => {
            conn.descriptors = parse_tool_list(server, &listed);
            Ok(conn)
        }
        Ok(Err(error)) => {
            conn.kill();
            Err(error)
        }
        Err(_) => {
            conn.kill();
            Err(format!(
                "downstream server '{server}' handshake timed out after {}s",
                CALL_TIMEOUT.as_secs()
            ))
        }
    }
}

fn parse_tool_list(server: &str, listed: &Value) -> Vec<ToolDescriptor> {
    let Some(tools) = listed.get("tools").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(tools.len());
    for tool in tools {
        let Some(raw_name) = tool.get("name").and_then(Value::as_str) else {
            continue;
        };
        let description = tool
            .get("description")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("Downstream MCP tool '{server}/{raw_name}'"));
        let input_schema = tool
            .get("inputSchema")
            .cloned()
            .filter(Value::is_object)
            .unwrap_or_else(|| json!({"type": "object"}));
        let read_only = tool
            .pointer("/annotations/readOnlyHint")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        out.push(ToolDescriptor {
            name: format!("{server}/{raw_name}"),
            description,
            input_schema,
            read_only,
        });
    }
    out
}

fn unwrap_tool_result(result: &Value) -> Result<Value, String> {
    if result.get("isError").and_then(Value::as_bool) == Some(true) {
        let text = result
            .get("content")
            .and_then(Value::as_array)
            .and_then(|items| {
                items
                    .iter()
                    .filter_map(|item| item.get("text").and_then(Value::as_str))
                    .next()
            })
            .map(str::to_string)
            .unwrap_or_else(|| "downstream tool reported an error".to_string());
        return Err(text);
    }
    if let Some(structured) = result.get("structuredContent") {
        return Ok(structured.clone());
    }
    if let Some(items) = result.get("content").and_then(Value::as_array) {
        let texts: Vec<&str> = items
            .iter()
            .filter_map(|item| item.get("text").and_then(Value::as_str))
            .collect();
        if texts.len() == 1 {
            if let Ok(parsed) = serde_json::from_str::<Value>(texts[0]) {
                return Ok(parsed);
            }
            return Ok(json!(texts[0]));
        }
    }
    Ok(result.clone())
}

async fn write_message(conn: &mut Connection, server: &str, message: &Value) -> Result<(), String> {
    let mut line = serde_json::to_string(message).map_err(|error| {
        format!("failed to serialize downstream request for '{server}': {error}")
    })?;
    line.push('\n');
    conn.stdin
        .write_all(line.as_bytes())
        .await
        .map_err(|error| format!("failed to write to downstream server '{server}': {error}"))?;
    conn.stdin
        .flush()
        .await
        .map_err(|error| format!("failed to flush to downstream server '{server}': {error}"))
}

async fn notify(conn: &mut Connection, server: &str, method: &str) -> Result<(), String> {
    let message = json!({"jsonrpc": "2.0", "method": method});
    timeout(CALL_TIMEOUT, write_message(conn, server, &message))
        .await
        .map_err(|_| {
            format!(
                "downstream server '{server}' notification '{method}' timed out after {}s",
                CALL_TIMEOUT.as_secs()
            )
        })?
}

/// One request/response exchange: skips notifications and unrelated
/// ids, surfaces JSON-RPC `error` objects as `Err`.
async fn rpc(
    conn: &mut Connection,
    server: &str,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    let id = conn.next_id;
    conn.next_id += 1;
    let request = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
    let exchange = async {
        write_message(conn, server, &request).await?;
        loop {
            let line = conn
                .stdout
                .next_line()
                .await
                .map_err(|error| {
                    format!("failed to read from downstream server '{server}': {error}")
                })?
                .ok_or_else(|| {
                    format!("downstream server '{server}' closed stdout during '{method}'")
                })?;
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let response: Value = match serde_json::from_str(trimmed) {
                Ok(response) => response,
                Err(_) => continue,
            };
            if response.get("id").and_then(Value::as_u64) != Some(id) {
                continue;
            }
            if let Some(error) = response.get("error") {
                let message = error
                    .get("message")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| error.to_string());
                return Err(format!(
                    "downstream server '{server}' method '{method}' failed: {message}"
                ));
            }
            return Ok(response.get("result").cloned().unwrap_or(Value::Null));
        }
    };
    timeout(CALL_TIMEOUT, exchange).await.map_err(|_| {
        format!(
            "downstream server '{server}' method '{method}' timed out after {}s",
            CALL_TIMEOUT.as_secs()
        )
    })?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expands_both_placeholder_forms_and_missing_vars() {
        // SAFETY: this test process only; vars are removed/overwritten
        // within this single test (no parallelism across the two keys).
        std::env::set_var("CODEMODE_TEST_EXPAND_A", "alpha");
        std::env::set_var("CODEMODE_TEST_EXPAND_B", "beta");
        std::env::remove_var("CODEMODE_TEST_EXPAND_MISSING_XYZ");
        assert_eq!(
            expand_placeholders("${CODEMODE_TEST_EXPAND_A}/{env:CODEMODE_TEST_EXPAND_B}"),
            "alpha/beta"
        );
        assert_eq!(
            expand_placeholders("x-${CODEMODE_TEST_EXPAND_MISSING_XYZ}-y"),
            "x--y"
        );
        assert_eq!(
            expand_placeholders("no placeholders $ {env:}"),
            "no placeholders $ {env:}"
        );
        // Shell parameter expansions are not env placeholders.
        assert_eq!(
            expand_placeholders("${line#*'\"id\":'} ${rest%%[^0-9]*}"),
            "${line#*'\"id\":'} ${rest%%[^0-9]*}"
        );
        std::env::remove_var("CODEMODE_TEST_EXPAND_A");
        std::env::remove_var("CODEMODE_TEST_EXPAND_B");
    }

    #[test]
    fn reporting_missing_env_expansion_reports_unset_vars() {
        std::env::set_var("CODEMODE_TEST_REPORT_A", "alpha");
        std::env::remove_var("CODEMODE_TEST_REPORT_MISSING_XYZ");
        let mut missing: Vec<String> = Vec::new();
        let expanded = expand_placeholders_reporting_missing(
            "${CODEMODE_TEST_REPORT_A}-${CODEMODE_TEST_REPORT_MISSING_XYZ}-{env:CODEMODE_TEST_REPORT_MISSING_XYZ}",
            &mut |var| missing.push(var.to_string()),
        );
        assert_eq!(expanded, "alpha--");
        assert_eq!(
            missing,
            [
                "CODEMODE_TEST_REPORT_MISSING_XYZ".to_string(),
                "CODEMODE_TEST_REPORT_MISSING_XYZ".to_string()
            ]
        );
        std::env::remove_var("CODEMODE_TEST_REPORT_A");
    }

    #[test]
    fn import_parses_skips_and_preserves_placeholders() {
        let text = r##"{
          "mcpServers": {
            "dummy": {"command": "sh", "args": ["-c", "true"], "env": {"K": "${SOME_SECRET}"}},
            "codemode": {"command": "/bin/codemode", "args": ["mcp"]},
            "selfwrap": {"command": "codemode", "args": ["mcp"]},
            "remote1": {"url": "https://example.com/mcp"},
            "remote2": {"type": "sse", "url": "https://example.com/sse"}
          },
          "mcp": {
            "second": {"type": "local", "command": ["sh", "-c", "true"], "environment": {"A": "1"}},
            "selfwrap2": {"type": "local", "command": ["npx", "codemode"]},
            "servers": {
              "third": {"type": "local", "command": ["sh", "-c", "true"], "environment": {"B": "2"}},
              "remote3": {"type": "remote", "url": "https://example.com/mcp"}
            }
          }
        }"##;
        let imported = parse_import_config(text).expect("import config parses");
        assert!(imported.servers.contains_key("dummy"));
        assert!(imported.servers.contains_key("second"));
        assert!(imported.servers.contains_key("third"));
        assert_eq!(imported.servers["third"].env["B"], "2");
        assert!(!imported.servers.contains_key("remote3"));
        assert!(!imported
            .notices
            .iter()
            .any(|n| n.contains("skipping non-stdio server 'servers'")));
        assert!(!imported.servers.contains_key("codemode"));
        assert!(!imported.servers.contains_key("selfwrap"));
        assert!(!imported.servers.contains_key("selfwrap2"));
        assert!(!imported.servers.contains_key("remote1"));
        assert!(!imported.servers.contains_key("remote2"));
        assert_eq!(
            imported.servers["dummy"].env["K"], "${SOME_SECRET}",
            "placeholder preserved verbatim"
        );
        assert_eq!(imported.servers["second"].command, "sh");
        assert_eq!(imported.servers["second"].args, ["-c", "true"]);
        assert!(imported
            .notices
            .iter()
            .any(|n| n == "skipping non-stdio server 'remote1' (stdio only)"));
        assert!(imported
            .notices
            .iter()
            .any(|n| n.contains("skipping codemode server 'codemode'")));
    }

    #[test]
    fn arg_expansion_reports_missing_vars_like_env_expansion() {
        // Args expand through the same reporting helper as `env`:
        // set vars expand, unset vars expand to empty (and the spawn
        // path that calls this helper prints the
        // `arg #<i> references unset environment variable` warning —
        // asserted end-to-end on stderr in tests/core.rs).
        std::env::set_var("CODEMODE_TEST_ARG_EXPAND_A", "alpha");
        std::env::remove_var("CODEMODE_TEST_EXPAND_MISSING_XYZ");
        let expanded = expand_args_with_missing_warnings(
            "dummy",
            &[
                "--token=${CODEMODE_TEST_ARG_EXPAND_A}".to_string(),
                "${CODEMODE_TEST_EXPAND_MISSING_XYZ}".to_string(),
                "plain".to_string(),
            ],
        );
        assert_eq!(expanded, ["--token=alpha", "", "plain"]);
        std::env::remove_var("CODEMODE_TEST_ARG_EXPAND_A");
    }

    #[test]
    fn expands_var_default_placeholders_without_missing_warning() {
        // SAFETY: same single-test env discipline as the other
        // expansion tests (distinct variable names).
        std::env::set_var("CODEMODE_TEST_DEFAULT_SET", "alpha");
        std::env::set_var("CODEMODE_TEST_DEFAULT_EMPTY", "");
        std::env::remove_var("CODEMODE_TEST_DEFAULT_MISSING");
        assert_eq!(
            expand_placeholders("${CODEMODE_TEST_DEFAULT_SET:-fallback}"),
            "alpha",
            "set var wins over the default"
        );
        assert_eq!(
            expand_placeholders("${CODEMODE_TEST_DEFAULT_EMPTY:-fallback}"),
            "fallback",
            "empty var uses the default (shell :- semantics)"
        );
        assert_eq!(
            expand_placeholders("${CODEMODE_TEST_DEFAULT_MISSING:-fallback}"),
            "fallback"
        );
        assert_eq!(
            expand_placeholders("${CODEMODE_TEST_DEFAULT_MISSING:-}"),
            ""
        );
        assert_eq!(
            expand_placeholders("{env:CODEMODE_TEST_DEFAULT_MISSING:-fallback}"),
            "fallback"
        );
        assert_eq!(
            expand_placeholders("x-${CODEMODE_TEST_DEFAULT_MISSING:-a/b:c}-y"),
            "x-a/b:c-y",
            "the default may contain punctuation"
        );
        // Plain ${VAR} keeps its exact existing behavior.
        assert_eq!(expand_placeholders("${CODEMODE_TEST_DEFAULT_SET}"), "alpha");
        assert_eq!(expand_placeholders("${CODEMODE_TEST_DEFAULT_EMPTY}"), "");
        assert_eq!(
            expand_placeholders("x-${CODEMODE_TEST_DEFAULT_MISSING}-y"),
            "x--y"
        );
        // Invalid names with a default still pass through untouched.
        assert_eq!(
            expand_placeholders("${1BAD:-fallback}"),
            "${1BAD:-fallback}"
        );

        // The reporting variant must NOT warn for `:-default` forms
        // (set, empty, or unset), but plain unset placeholders still
        // report exactly once each.
        let mut missing: Vec<String> = Vec::new();
        let expanded = expand_placeholders_reporting_missing(
            "${CODEMODE_TEST_DEFAULT_SET:-d1}-${CODEMODE_TEST_DEFAULT_EMPTY:-d2}-${CODEMODE_TEST_DEFAULT_MISSING:-d3}-${CODEMODE_TEST_DEFAULT_MISSING}",
            &mut |var| missing.push(var.to_string()),
        );
        assert_eq!(expanded, "alpha-d2-d3-");
        assert_eq!(missing, ["CODEMODE_TEST_DEFAULT_MISSING".to_string()]);
        std::env::remove_var("CODEMODE_TEST_DEFAULT_SET");
        std::env::remove_var("CODEMODE_TEST_DEFAULT_EMPTY");
    }

    #[test]
    fn self_wrap_guard_matches_codemode_token_exactly() {
        assert!(invokes_codemode("codemode"));
        assert!(invokes_codemode("/opt/codemode"));
        assert!(invokes_codemode(r"C:\bin\codemode.exe"));
        assert!(invokes_codemode("npx codemode"));
        assert!(!invokes_codemode("codemode-tools"));
        assert!(!invokes_codemode("/opt/codemode-tools/server"));
        assert!(!invokes_codemode("sh"));
    }
}
