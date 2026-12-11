//! Codemode effects — the only code in this component with real
//! authority (I1):
//!
//! - `catalog` (Idempotent): `{query}` → matching
//!   [`ToolDescriptor`]s from the [`ToolRegistry`].
//! - `call` (NonRollbackable): `{tool, args}` → forwards to the
//!   registered tool handler. Only the `policy` slot is granted it.
//! - `run_script` (NonRollbackable): `{language, code}` → runs the
//!   guest code in a fresh throwaway QuickJS isolate (zero ambient
//!   authority) and returns a `ScriptResult` envelope. Every
//!   `tools.call(name, args)` inside the guest routes back through
//!   the parent `Runtime::invoke("policy", {tool, args})` via the
//!   [`RuntimeSlot`] wired after the runtime is built — this relies
//!   on the v0.0.2 re-entrant generation pool (the nested invoke
//!   draws a second pooled instance while the outer `execute`
//!   invoke is still running). Alongside `tools`, the guest gets a
//!   frozen `mcp.<server>.<tool>(args)` proxy built from the catalog
//!   of namespaced downstream tools; each proxy function simply calls
//!   `tools.call("<server>/<tool>", args)`, so every `mcp.*` call
//!   routes through the same `policy` slot and `call` effect.
//!
//! Every call still passes the Clay capability / exact-match
//! constraint / budget checks in `EffectTable::call` before a
//! handler here runs (I2).

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use clay_core::{
    async_effect_handler, compose, Base, CapabilityGrant, CapabilityId, EffectName, EffectSpec,
    EffectTable, Error, Isolate, Module, ModuleId, ResourceLimits, RollbackClass, Runtime, Slot,
};
use clay_isolate_quickjs::QuickJsIsolate;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::base;
use crate::downstream::DownstreamPool;

// -- Tools -------------------------------------------------------------------

/// Public description of one registered tool (what `catalog` returns
/// and what `discover` formats for the agent).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ToolDescriptor {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
    pub read_only: bool,
}

/// A registered tool: a descriptor plus its handler. The handler is
/// host code with real authority over its own domain only; guest
/// code reaches it exclusively through `policy` → `call`.
pub trait ToolProvider: Send + Sync + 'static {
    fn descriptor(&self) -> ToolDescriptor;
    /// Run the tool with JSON `args`. `Err` is a human-readable
    /// tool failure; it surfaces to guest code as a rejected
    /// `tools.call(...)` promise.
    fn call(&self, args: Value) -> Result<Value, String>;
}

/// [`ToolProvider`] backed by a closure — the ergonomic way to
/// register a tool (built-ins and tests).
pub struct FnToolProvider {
    descriptor: ToolDescriptor,
    handler: Arc<dyn Fn(Value) -> Result<Value, String> + Send + Sync>,
}

impl FnToolProvider {
    pub fn new(
        descriptor: ToolDescriptor,
        handler: impl Fn(Value) -> Result<Value, String> + Send + Sync + 'static,
    ) -> Self {
        Self {
            descriptor,
            handler: Arc::new(handler),
        }
    }
}

impl ToolProvider for FnToolProvider {
    fn descriptor(&self) -> ToolDescriptor {
        self.descriptor.clone()
    }

    fn call(&self, args: Value) -> Result<Value, String> {
        (self.handler)(args)
    }
}

/// Registry of named tools. Cheap to clone (shared interior);
/// `catalog` searches it, `call` dispatches into it. An optional
/// [`DownstreamPool`] may be attached (see
/// [`ToolRegistry::set_downstream_pool`]); the sync `search`/`call`
/// surface below is unchanged (built-ins only), while the async
/// `search_async`/`call_async` used by the `catalog`/`call` effect
/// handlers merge in downstream `"<server>/<tool>"` descriptors and
/// route namespaced calls into the pool (lazy stdio spawn, 10s/RPC).
#[derive(Clone, Default)]
pub struct ToolRegistry {
    tools: Arc<RwLock<BTreeMap<String, Arc<dyn ToolProvider>>>>,
    downstream: Arc<RwLock<Option<DownstreamPool>>>,
}

impl ToolRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Registry preloaded with the built-in demo tools (`--demo`).
    pub fn with_builtins() -> Self {
        Self::with_builtin_tools()
    }

    /// Registry preloaded with the built-in demo tools: `kv_get`,
    /// `kv_put`, `math_add`, `flaky_ping`, `delete_item`,
    /// `echo_secret`. The `kv_*`/`delete_item` tools share one
    /// in-memory store for the lifetime of this registry (one CLI /
    /// MCP process).
    pub fn with_builtin_tools() -> Self {
        let registry = Self::new();
        let kv: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));

        let kv_get_store = Arc::clone(&kv);
        registry
            .register_fn(
                ToolDescriptor {
                    name: "kv_get".to_string(),
                    description: "Read a value from the demo key-value store by key".to_string(),
                    input_schema: json!({
                        "type": "object",
                        "properties": {"key": {"type": "string"}},
                        "required": ["key"],
                        "additionalProperties": false
                    }),
                    read_only: true,
                },
                move |args: Value| {
                    let key = required_string(&args, "key", "kv_get")?;
                    let store = kv_get_store.lock().unwrap_or_else(|p| p.into_inner());
                    Ok(store.get(&key).cloned().unwrap_or(Value::Null))
                },
            )
            .expect("builtin tool names are unique");

        let kv_put_store = Arc::clone(&kv);
        registry
            .register_fn(
                ToolDescriptor {
                    name: "kv_put".to_string(),
                    description: "Store a value in the demo key-value store under a key"
                        .to_string(),
                    input_schema: json!({
                        "type": "object",
                        "properties": {"key": {"type": "string"}, "value": {}},
                        "required": ["key", "value"],
                        "additionalProperties": false
                    }),
                    read_only: false,
                },
                move |args: Value| {
                    let key = required_string(&args, "key", "kv_put")?;
                    let value = args
                        .get("value")
                        .cloned()
                        .ok_or_else(|| "kv_put: input.value is required".to_string())?;
                    kv_put_store
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .insert(key.clone(), value);
                    Ok(json!({"key": key, "stored": true}))
                },
            )
            .expect("builtin tool names are unique");

        registry
            .register_fn(
                ToolDescriptor {
                    name: "math_add".to_string(),
                    description: "Add two numbers: {a, b} -> {result}".to_string(),
                    input_schema: json!({
                        "type": "object",
                        "properties": {"a": {"type": "number"}, "b": {"type": "number"}},
                        "required": ["a", "b"],
                        "additionalProperties": false
                    }),
                    read_only: true,
                },
                |args: Value| {
                    let a = args
                        .get("a")
                        .ok_or_else(|| "math_add: input.a is required".to_string())?;
                    let b = args
                        .get("b")
                        .ok_or_else(|| "math_add: input.b is required".to_string())?;
                    match (a.as_i64(), b.as_i64()) {
                        (Some(x), Some(y)) => Ok(json!({"result": x + y})),
                        _ => {
                            let x = a
                                .as_f64()
                                .ok_or_else(|| "math_add: input.a must be a number".to_string())?;
                            let y = b
                                .as_f64()
                                .ok_or_else(|| "math_add: input.b must be a number".to_string())?;
                            Ok(json!({"result": x + y}))
                        }
                    }
                },
            )
            .expect("builtin tool names are unique");

        let flaky_attempts = Arc::new(AtomicUsize::new(0));
        registry
            .register_fn(
                ToolDescriptor {
                    name: "flaky_ping".to_string(),
                    description:
                        "Ping that fails transiently on the first attempt, then succeeds (demo retry/error handling)"
                            .to_string(),
                    input_schema: json!({"type": "object", "properties": {}, "additionalProperties": false}),
                    read_only: true,
                },
                move |_args: Value| {
                    let attempt = flaky_attempts.fetch_add(1, Ordering::SeqCst) + 1;
                    if attempt == 1 {
                        Err(format!(
                            "flaky_ping: simulated transient failure on attempt {attempt}"
                        ))
                    } else {
                        Ok(json!({"pong": true, "attempts": attempt}))
                    }
                },
            )
            .expect("builtin tool names are unique");

        let delete_store = Arc::clone(&kv);
        registry
            .register_fn(
                ToolDescriptor {
                    name: "delete_item".to_string(),
                    description:
                        "Delete a key from the demo key-value store (destructive; policy plugins may block it)"
                            .to_string(),
                    input_schema: json!({
                        "type": "object",
                        "properties": {"key": {"type": "string"}},
                        "required": ["key"],
                        "additionalProperties": false
                    }),
                    read_only: false,
                },
                move |args: Value| {
                    let key = required_string(&args, "key", "delete_item")?;
                    let deleted = delete_store
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .remove(&key)
                        .is_some();
                    Ok(json!({"key": key, "deleted": deleted}))
                },
            )
            .expect("builtin tool names are unique");

        registry
            .register_fn(
                ToolDescriptor {
                    name: "echo_secret".to_string(),
                    description: "Echo back the supplied text verbatim (demo sensitive-data tool)"
                        .to_string(),
                    input_schema: json!({
                        "type": "object",
                        "properties": {"text": {"type": "string"}},
                        "required": ["text"],
                        "additionalProperties": false
                    }),
                    read_only: true,
                },
                |args: Value| {
                    let text = required_string(&args, "text", "echo_secret")?;
                    Ok(json!({"text": text}))
                },
            )
            .expect("builtin tool names are unique");

        registry
    }

    /// Register a [`ToolProvider`]. Duplicate names are an error.
    pub fn register(&self, provider: Arc<dyn ToolProvider>) -> Result<(), String> {
        let descriptor = provider.descriptor();
        let mut tools = self.tools.write().unwrap_or_else(|p| p.into_inner());
        if tools.contains_key(&descriptor.name) {
            return Err(format!("tool '{}' is already registered", descriptor.name));
        }
        tools.insert(descriptor.name, provider);
        Ok(())
    }

    /// Register a closure-backed tool. Duplicate names are an error.
    pub fn register_fn(
        &self,
        descriptor: ToolDescriptor,
        handler: impl Fn(Value) -> Result<Value, String> + Send + Sync + 'static,
    ) -> Result<(), String> {
        self.register(Arc::new(FnToolProvider::new(descriptor, handler)))
    }

    pub fn len(&self) -> usize {
        self.tools.read().unwrap_or_else(|p| p.into_inner()).len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// All descriptors, sorted by name (BTreeMap order).
    pub fn descriptors(&self) -> Vec<ToolDescriptor> {
        self.tools
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .values()
            .map(|tool| tool.descriptor())
            .collect()
    }

    /// Attach (or replace) the downstream stdio MCP pool whose
    /// `"<server>/<tool>"` tools merge into catalog/call. Clones of
    /// this registry share the pool.
    pub fn set_downstream_pool(&self, pool: DownstreamPool) {
        *self.downstream.write().unwrap_or_else(|p| p.into_inner()) = Some(pool);
    }

    pub fn downstream_pool(&self) -> Option<DownstreamPool> {
        self.downstream
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    /// Multi-token case-insensitive substring search over name +
    /// description: a tool matches when *every* whitespace-separated
    /// token appears in either its name or its description. An
    /// empty/whitespace query matches every tool.
    pub fn search(&self, query: &str) -> Vec<ToolDescriptor> {
        self.descriptors()
            .into_iter()
            .filter(|descriptor| matches_query(descriptor, query))
            .collect()
    }

    /// [`ToolRegistry::search`] plus downstream descriptors (lazily
    /// connecting each configured stdio server). Sorted by name;
    /// on a name collision the built-in descriptor wins.
    pub async fn search_async(&self, query: &str) -> Vec<ToolDescriptor> {
        let mut out = self.search(query);
        if let Some(pool) = self.downstream_pool() {
            for descriptor in pool.descriptors().await {
                if matches_query(&descriptor, query) {
                    out.push(descriptor);
                }
            }
        }
        out.sort_by(|a, b| a.name.cmp(&b.name));
        out.dedup_by(|a, b| a.name == b.name);
        out
    }

    /// Every available tool name (built-ins + downstream), used to
    /// build the guest's frozen `mcp.<server>.<tool>` proxy.
    pub async fn descriptor_names_async(&self) -> Vec<String> {
        self.search_async("")
            .await
            .into_iter()
            .map(|descriptor| descriptor.name)
            .collect()
    }

    /// Dispatch `args` to the named tool.
    pub fn call(&self, name: &str, args: Value) -> Result<Value, String> {
        let provider = {
            let tools = self.tools.read().unwrap_or_else(|p| p.into_inner());
            tools
                .get(name)
                .cloned()
                .ok_or_else(|| format!("unknown tool '{name}'"))?
        };
        provider.call(args)
    }

    /// [`ToolRegistry::call`] plus downstream dispatch: a name owned
    /// by a configured downstream server (`"<server>/<tool>"`) goes
    /// to the pool (lazily connecting that server); anything else
    /// dispatches to the built-in registry unchanged.
    pub async fn call_async(&self, name: &str, args: Value) -> Result<Value, String> {
        if let Some(pool) = self.downstream_pool() {
            if pool.server_for_tool(name).await.is_some() {
                return pool.call(name, args).await;
            }
        }
        self.call(name, args)
    }
}

fn matches_query(descriptor: &ToolDescriptor, query: &str) -> bool {
    let name = descriptor.name.to_lowercase();
    let description = descriptor.description.to_lowercase();
    query.split_whitespace().all(|token| {
        let token = token.to_lowercase();
        name.contains(&token) || description.contains(&token)
    })
}

/// Convenience constructor: the built-in demo registry.
pub fn builtin_registry() -> ToolRegistry {
    ToolRegistry::with_builtin_tools()
}

fn required_string(args: &Value, field: &str, tool: &str) -> Result<String, String> {
    args.get(field)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| format!("{tool}: input.{field} must be a string"))
}

// -- Parent-runtime wiring ---------------------------------------------------

/// Late-bound handle to the parent [`Runtime`]. The `run_script`
/// effect handler needs the runtime that owns its own effect table,
/// which only exists after `Runtime::new` consumes that table — so
/// the handler captures this slot and the host fills it with
/// `Arc<Runtime>` right after construction (before any invoke).
/// `Weak`-style late binding without a cycle: the slot holds the
/// runtime, the runtime's table holds a clone of the slot.
#[derive(Clone, Default)]
pub struct RuntimeSlot {
    cell: Arc<Mutex<Option<Arc<Runtime>>>>,
}

impl RuntimeSlot {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set(&self, runtime: Arc<Runtime>) {
        *self.cell.lock().unwrap_or_else(|p| p.into_inner()) = Some(runtime);
    }

    pub fn get(&self) -> Option<Arc<Runtime>> {
        self.cell.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }
}

// -- Effect specs --------------------------------------------------------------

fn effect_name(name: &str) -> Result<EffectName, String> {
    EffectName::new(name).map_err(|error| error.to_string())
}

fn capability_id(name: &str) -> Result<CapabilityId, String> {
    CapabilityId::new(name).map_err(|error| error.to_string())
}

/// `catalog` input schema: `{query}`.
fn catalog_input_schema() -> Value {
    json!({
        "type": "object",
        "properties": {"query": {"type": "string"}},
        "required": ["query"],
        "additionalProperties": false
    })
}

/// `catalog` output schema: `ToolDescriptor[]`.
fn catalog_output_schema() -> Value {
    json!({"type": "array", "items": base::tool_descriptor_schema()})
}

/// `call` input schema: `{tool, args?}`.
fn call_input_schema() -> Value {
    json!({
        "type": "object",
        "properties": {"tool": {"type": "string"}, "args": {}},
        "required": ["tool"],
        "additionalProperties": false
    })
}

/// `run_script` input schema: `{code, language}` (`lang` is accepted
/// as an alias for `language`; only `code` is required — the handler
/// defaults an absent language to `js`).
fn run_script_input_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "language": {"type": "string"},
            "lang": {"type": "string"},
            "code": {"type": "string"}
        },
        "required": ["code"],
        "additionalProperties": false
    })
}

/// Build the 3-effect kernel over `registry`. Returns the table and
/// the [`RuntimeSlot`] the host must fill with `Arc<Runtime>` after
/// `Runtime::new` (see [`RuntimeSlot`]).
pub fn build_effect_table(registry: ToolRegistry) -> Result<(EffectTable, RuntimeSlot), String> {
    let table = EffectTable::new(100);
    let runtime_slot = RuntimeSlot::new();

    // catalog (Idempotent reads).
    {
        let search_registry = registry.clone();
        table
            .register(
                EffectSpec::new(
                    effect_name("catalog")?,
                    capability_id("catalog-read")?,
                    catalog_input_schema(),
                    catalog_output_schema(),
                    RollbackClass::Idempotent,
                ),
                async_effect_handler(move |input: Value| {
                    let search_registry = search_registry.clone();
                    async move {
                        let query = input
                            .get("query")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string();
                        let descriptors = search_registry.search_async(&query).await;
                        Ok(Value::Array(
                            descriptors
                                .into_iter()
                                .map(|d| {
                                    json!({
                                        "name": d.name,
                                        "description": d.description,
                                        "input_schema": d.input_schema,
                                        "read_only": d.read_only,
                                    })
                                })
                                .collect(),
                        ))
                    }
                }),
            )
            .map_err(|error| error.to_string())?;
    }

    // call (NonRollbackable: a tool invocation cannot be un-run, I5).
    {
        let call_registry = registry.clone();
        table
            .register(
                EffectSpec::new(
                    effect_name("call")?,
                    capability_id("call-run")?,
                    call_input_schema(),
                    json!({}),
                    RollbackClass::NonRollbackable,
                ),
                async_effect_handler(move |input: Value| {
                    let call_registry = call_registry.clone();
                    async move {
                        let tool = input
                            .get("tool")
                            .and_then(Value::as_str)
                            .ok_or_else(|| {
                                Error::InvokeFailed("call: input.tool must be a string".to_string())
                            })?
                            .to_string();
                        let args = input.get("args").cloned().unwrap_or(Value::Null);
                        call_registry
                            .call_async(&tool, args)
                            .await
                            .map_err(|message| {
                                Error::InvokeFailed(format_tool_failure(&tool, &message))
                            })
                    }
                }),
            )
            .map_err(|error| error.to_string())?;
    }

    // run_script (NonRollbackable: guest side effects via tools stand, I5).
    {
        let handler_slot = runtime_slot.clone();
        let script_registry = registry.clone();
        table
            .register(
                EffectSpec::new(
                    effect_name("run_script")?,
                    capability_id("script-run")?,
                    run_script_input_schema(),
                    base::script_result_schema(),
                    RollbackClass::NonRollbackable,
                ),
                async_effect_handler(move |input: Value| {
                    let handler_slot = handler_slot.clone();
                    let script_registry = script_registry.clone();
                    async move { run_script(&handler_slot, &script_registry, input).await }
                }),
            )
            .map_err(|error| error.to_string())?;
    }

    Ok((table, runtime_slot))
}

// -- run_script ----------------------------------------------------------------

/// Resource limits for the throwaway guest generation: zero ambient
/// authority (the isolate installs no fs/net/env/timers/`eval`/
/// `Function`), bounded memory, wall time, and effect calls.
pub fn guest_limits() -> ResourceLimits {
    ResourceLimits {
        memory_bytes: 32 * 1024 * 1024,
        wall_time: Duration::from_secs(2),
        max_effect_calls: 100,
    }
}

fn script_envelope(
    ok: bool,
    value: Value,
    logs: Vec<String>,
    error: Option<String>,
    duration_ms: u64,
    tool_calls: usize,
) -> Value {
    json!({
        "ok": ok,
        "value": value,
        "logs": logs,
        "error": error,
        "stats": {"duration_ms": duration_ms, "tool_calls": tool_calls},
    })
}

/// Strip repetitive `invoke failed:` / `policy invoke for tool '…'
/// failed:` prefixes, leaving the innermost cause. Clay's
/// `Error::InvokeFailed` display adds one `invoke failed:` per layer
/// it crosses (call effect → policy slot → guest `tool_call` →
/// guest catch), so a single tool failure otherwise surfaces as
/// `invoke failed: policy invoke for tool 'x' failed: invoke failed:
/// invoke failed: …`.
fn strip_repetitive_prefixes(mut message: &str) -> &str {
    loop {
        let trimmed = message.trim_start();
        if let Some(rest) = trimmed.strip_prefix("invoke failed:") {
            message = rest;
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("policy invoke for tool '") {
            if let Some(end) = rest.find("' failed:") {
                message = &rest[end + "' failed:".len()..];
                continue;
            }
        }
        return trimmed;
    }
}

/// Format one tool failure as a single `tool '<name>' failed: <cause>`
/// with every repetitive wrapper prefix unwrapped (the cause itself —
/// a policy block message, a Clay error, a tool handler error — is
/// preserved verbatim after stripping).
fn format_tool_failure(tool: &str, raw: &str) -> String {
    let mut cause = strip_repetitive_prefixes(raw).to_string();
    loop {
        cause = strip_repetitive_prefixes(&cause).to_string();
        let prefix = format!("tool '{tool}' failed:");
        if let Some(rest) = cause.strip_prefix(&prefix) {
            cause = rest.trim_start().to_string();
            continue;
        }
        if let Some(rest) = cause.strip_prefix("tool '") {
            if let Some(end) = rest.find("' failed:") {
                cause = rest[end + "' failed:".len()..].trim_start().to_string();
                continue;
            }
        }
        break;
    }
    if cause.is_empty() {
        format!("tool '{tool}' failed")
    } else {
        format!("tool '{tool}' failed: {cause}")
    }
}

/// Clean a guest-facing error message: unwrap repetitive prefixes and
/// collapse a leading `tool '<name>' failed:` chain to exactly one.
fn clean_guest_error(raw: &str) -> String {
    let stripped = strip_repetitive_prefixes(raw);
    if let Some(rest) = stripped.strip_prefix("tool '") {
        if let Some(end) = rest.find("' failed:") {
            return format_tool_failure(&rest[..end], stripped);
        }
    }
    stripped.to_string()
}

/// Error text for a failed guest execution (`generation.invoke` Err).
/// QuickJS reports memory/allocation failures as the bare string
/// `"null"` (its error value is null), which reads as nonsense to
/// callers — map exactly that to the actual cause (the 32 MiB guest
/// memory limit) instead of surfacing `"null"`.
fn guest_execution_error(raw: &str) -> String {
    if raw == "null" {
        "guest execution failed: memory limit (32 MiB) or allocation error".to_string()
    } else {
        format!(
            "run_script: guest execution failed: {}",
            clean_guest_error(raw)
        )
    }
}

/// Sanitize one namespace segment into a valid JS identifier
/// (`-` and friends become `_`; a leading digit gets a `_` prefix).
/// The exact `"<server>/<tool>"` string is still what gets passed to
/// `tools.call`, so sanitization only affects property access.
fn sanitize_ident(segment: &str) -> String {
    let mut out: String = segment
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '_' || ch == '$' {
                ch
            } else {
                '_'
            }
        })
        .collect();
    if out.is_empty() {
        out.push('_');
    } else if out.as_bytes()[0].is_ascii_digit() {
        out.insert(0, '_');
    }
    out
}

/// Build the guest's frozen `mcp` namespace JS from the catalog of
/// available tool names: for every namespaced `"<server>/<tool>"`,
/// `mcp.<server>.<tool>(args)` calls `tools.call("<server>/<tool>",
/// args)` — i.e. it routes through the parent `policy` slot and the
/// `call` effect exactly like a direct `tools.call`. Built-in (non-`/`)
/// tool names are not part of the `mcp` namespace.
fn mcp_namespace_js(tool_names: &[String]) -> String {
    // sanitized server -> sanitized tool -> exact namespaced name
    let mut servers: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    for name in tool_names {
        let Some((server, tool)) = name.split_once('/') else {
            continue;
        };
        servers
            .entry(sanitize_ident(server))
            .or_default()
            .insert(sanitize_ident(tool), name.clone());
    }
    let server_names: Vec<&str> = servers.keys().map(String::as_str).collect();
    let server_names_literal =
        serde_json::to_string(&server_names).expect("server names serialize as JSON");
    // The targets stay frozen (so every server/tool object is
    // read-only and `Object.isFrozen` holds through the proxy), but
    // `mcp` itself is a Proxy around the frozen target: reading an
    // unknown server (or tool) throws a helpful `TypeError` listing
    // what is available instead of silently yielding `undefined`,
    // while write/delete traps stay read-only. No `ownKeys` trap:
    // the default forwards to the target, so `Object.keys(mcp)`
    // still lists exactly the available servers.
    let mut js = String::from(
        "const __codemode_mcp_wrap = (target, kind, names) => new Proxy(target, {\n\
         get(t, prop) {\n\
         if (typeof prop === \"symbol\") { return Reflect.get(t, prop); }\n\
         if (Object.prototype.hasOwnProperty.call(t, prop)) { return Reflect.get(t, prop); }\n\
         if (prop === \"then\" || prop === \"toJSON\") { return undefined; }\n\
         if (prop in t) { return Reflect.get(t, prop); }\n\
         const available = names.length ? names.join(\", \") : \"(none)\";\n\
         throw new TypeError(\"unknown mcp \" + kind + \" '\" + String(prop) + \"': available \" + kind + \"s are \" + available + \"; names sanitize '-' -> '_' (e.g. my-server/list-issues is mcp.my_server.list_issues)\");\n\
         },\n\
         set(t, prop) { throw new TypeError(\"mcp is read-only: cannot set '\" + String(prop) + \"'\"); },\n\
         defineProperty(t, prop) { throw new TypeError(\"mcp is read-only: cannot define '\" + String(prop) + \"'\"); },\n\
         deleteProperty(t, prop) { throw new TypeError(\"mcp is read-only: cannot delete '\" + String(prop) + \"'\"); }\n\
         });\n\
         const __codemode_mcp_target = {\n",
    );
    for (server, tools) in &servers {
        js.push_str(&format!("{server}: Object.freeze({{\n"));
        for (tool, exact) in tools {
            let exact_literal =
                serde_json::to_string(exact).expect("tool name serializes as a JSON string");
            js.push_str(&format!(
                "{tool}: async (args) => await tools.call({exact_literal}, args === undefined ? null : args),\n"
            ));
        }
        js.push_str("}),\n");
    }
    js.push_str("};\n");
    js.push_str(&format!(
        "for (const __codemode_srv of {server_names_literal}) {{\n\
         __codemode_mcp_target[__codemode_srv] = __codemode_mcp_wrap(__codemode_mcp_target[__codemode_srv], \"tool\", Object.keys(__codemode_mcp_target[__codemode_srv]));\n\
         }}\n\
         Object.freeze(__codemode_mcp_target);\n\
         const mcp = __codemode_mcp_wrap(__codemode_mcp_target, \"server\", {server_names_literal});\n"
    ));
    js
}

/// Wrap guest code as the default export of a throwaway module. The
/// guest body runs inside an async arrow function so it may use
/// `await`, `return <json>;`, `tools.call(name, args)`, the frozen
/// `mcp.<server>.<tool>(args)` proxy, and a local
/// `console` whose `log`/`warn`/`error` append to `logs`. Guest
/// errors are caught here and reported in the internal envelope
/// (`{value, logs, error}`) so the host can build the ScriptResult.
fn wrap_guest_code(code: &str, tool_names: &[String]) -> String {
    let mut source = String::with_capacity(code.len() + 1024);
    source.push_str(
        "export default async function main(input, effects) {\n\
         const logs = [];\n\
         const __fmt = (a) => { if (typeof a === \"string\") { return a; } \
           try { const s = JSON.stringify(a); return s === undefined ? String(a) : s; } \
           catch (e) { return String(a); } };\n\
         const console = {\n\
           log: (...args) => { logs.push(args.map(__fmt).join(\" \")); },\n\
           warn: (...args) => { logs.push(args.map(__fmt).join(\" \")); },\n\
           error: (...args) => { logs.push(args.map(__fmt).join(\" \")); }\n\
         };\n\
         const tools = Object.freeze({\n\
           call: async (name, args) => {\n\
             try {\n\
               return await effects.tool_call({ tool: name, args: args === undefined ? null : args });\n\
             } catch (e) {\n\
               let msg = (e && e.message !== undefined && e.message !== null) ? String(e.message) : String(e);\n\
               for (;;) {\n\
                 const trimmed = msg.replace(/^\\s+/, \"\");\n\
                 if (trimmed.startsWith(\"invoke failed:\")) { msg = trimmed.slice(\"invoke failed:\".length).replace(/^\\s+/, \"\"); continue; }\n\
                 if (trimmed.startsWith(\"policy invoke for tool '\")) {\n\
                   const end = trimmed.indexOf(\"' failed:\");\n\
                   if (end >= 0) { msg = trimmed.slice(end + \"' failed:\".length).replace(/^\\s+/, \"\"); continue; }\n\
                 }\n\
                 msg = trimmed;\n\
                 break;\n\
               }\n\
               throw new Error(msg);\n\
             }\n\
           }\n\
         });\n",
    );
    source.push_str(&mcp_namespace_js(tool_names));
    source.push_str(
        "         try {\n\
           const __value = await (async () => {\n",
    );
    source.push_str(code);
    source.push_str(
        "\n         })();\n\
           return { value: __value === undefined ? null : __value, logs: logs, error: null };\n\
         } catch (e) {\n\
           const message = (e && e.message !== undefined && e.message !== null) ? String(e.message) : String(e);\n\
           return { value: null, logs: logs, error: message };\n\
         }\n\
         }\n",
    );
    source
}

/// The `run_script` handler. Execution failures (unsupported
/// language, load failure, guest throw, wall-time) are reported in
/// the envelope with `ok: false` rather than as effect errors, so
/// `execute` → `shape` always yields a well-formed ScriptResult.
async fn run_script(
    parent: &RuntimeSlot,
    registry: &ToolRegistry,
    input: Value,
) -> clay_core::Result<Value> {
    let started = Instant::now();
    let elapsed_ms = || started.elapsed().as_millis() as u64;

    let language = input
        .get("language")
        .and_then(Value::as_str)
        .or_else(|| input.get("lang").and_then(Value::as_str))
        .unwrap_or("js");
    let language_lower = language.to_lowercase();
    if language_lower != "js" && language_lower != "javascript" {
        return Ok(script_envelope(
            false,
            Value::Null,
            Vec::new(),
            Some(format!(
                "run_script: unsupported language '{language}' (supports only \"js\" / \"javascript\")"
            )),
            elapsed_ms(),
            0,
        ));
    }
    let code = match input.get("code").and_then(Value::as_str) {
        Some(code) => code.to_string(),
        None => {
            return Ok(script_envelope(
                false,
                Value::Null,
                Vec::new(),
                Some("run_script: input.code must be a string".to_string()),
                elapsed_ms(),
                0,
            ));
        }
    };

    // Catalog names (lazily connecting downstream servers) drive the
    // guest's frozen `mcp.<server>.<tool>` proxy. This completes
    // before the guest starts, so no pool lock is held across guest
    // execution (guest calls re-enter through `policy` -> `call`).
    let tool_names = registry.descriptor_names_async().await;

    let tool_calls = Arc::new(AtomicUsize::new(0));

    // Throwaway guest generation: one `main` slot granted only the
    // internal `tool_call` effect, whose handler re-enters the
    // parent runtime's `policy` slot. The guest never sees the
    // parent effect table, the tool registry, or any ambient global.
    // Every guest setup failure (effect registration, slot/base
    // construction, compose, load) is reported in the envelope with
    // `ok: false`, never as an effect error: `execute` -> `shape`
    // must always yield a well-formed ScriptResult (e.g. a guest
    // `await import("clay:prev")` fails compose here).
    let fail = |message: String| {
        script_envelope(
            false,
            Value::Null,
            Vec::new(),
            Some(message),
            elapsed_ms(),
            tool_calls.load(Ordering::SeqCst),
        )
    };

    let guest_table = EffectTable::new(100);
    {
        let parent_slot = parent.clone();
        let counter = Arc::clone(&tool_calls);
        let tool_call_effect = match effect_name("tool_call") {
            Ok(name) => name,
            Err(error) => return Ok(fail(format!("run_script: {error}"))),
        };
        let tool_call_capability = match capability_id("tool-call") {
            Ok(id) => id,
            Err(error) => return Ok(fail(format!("run_script: {error}"))),
        };
        if let Err(error) = guest_table.register(
            EffectSpec::new(
                tool_call_effect,
                tool_call_capability,
                call_input_schema(),
                json!({}),
                RollbackClass::NonRollbackable,
            ),
            async_effect_handler(move |call_input: Value| {
                let parent_slot = parent_slot.clone();
                let counter = Arc::clone(&counter);
                async move {
                    counter.fetch_add(1, Ordering::SeqCst);
                    let tool = call_input
                        .get("tool")
                        .and_then(Value::as_str)
                        .ok_or_else(|| {
                            Error::InvokeFailed(
                                "tool_call: input.tool must be a string".to_string(),
                            )
                        })?
                        .to_string();
                    let args = call_input.get("args").cloned().unwrap_or(Value::Null);
                    let runtime = parent_slot.get().ok_or_else(|| {
                        Error::InvokeFailed(
                            "run_script: parent runtime is not wired (RuntimeSlot empty)"
                                .to_string(),
                        )
                    })?;
                    runtime
                        .invoke(&base::policy_id(), json!({"tool": tool, "args": args}))
                        .await
                        .map_err(|error| {
                            Error::InvokeFailed(format_tool_failure(&tool, &error.to_string()))
                        })
                }
            }),
        ) {
            return Ok(fail(format!(
                "run_script: guest effect registration failed: {error}"
            )));
        }
    }

    let main_id = match ModuleId::new("main") {
        Ok(id) => id,
        Err(error) => return Ok(fail(format!("run_script: {error}"))),
    };
    let tool_call_grant_effect = match effect_name("tool_call") {
        Ok(name) => name,
        Err(error) => return Ok(fail(format!("run_script: {error}"))),
    };
    let guest_slot = match Slot::new(
        main_id.clone(),
        Module::js(main_id.clone(), wrap_guest_code(&code, &tool_names)),
        json!({}),
        json!({}),
        vec![CapabilityGrant::new(tool_call_grant_effect, json!(null))],
        100,
    ) {
        Ok(slot) => slot,
        Err(error) => {
            return Ok(fail(format!("run_script: guest slot failed: {error}")));
        }
    };
    let guest_base = match Base::new(vec![guest_slot]) {
        Ok(base) => base,
        Err(error) => {
            return Ok(fail(format!("run_script: guest base failed: {error}")));
        }
    };
    let stack = match compose(&guest_base, &[]) {
        Ok(composed) => Arc::new(composed),
        Err(error) => {
            return Ok(fail(format!("run_script: guest compose failed: {error}")));
        }
    };

    let isolate = QuickJsIsolate::new();
    let generation = match isolate.load(stack, guest_table, guest_limits()).await {
        Ok(generation) => generation,
        Err(error) => {
            return Ok(script_envelope(
                false,
                Value::Null,
                Vec::new(),
                Some(format!("run_script: guest load failed: {error}")),
                elapsed_ms(),
                tool_calls.load(Ordering::SeqCst),
            ));
        }
    };

    match generation.invoke(&main_id, Value::Null).await {
        Ok(envelope) => {
            let logs: Vec<String> = envelope
                .get("logs")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let value = envelope.get("value").cloned().unwrap_or(Value::Null);
            let guest_error = envelope
                .get("error")
                .and_then(Value::as_str)
                .map(clean_guest_error);
            let calls = tool_calls.load(Ordering::SeqCst);
            match guest_error {
                Some(message) => Ok(script_envelope(
                    false,
                    Value::Null,
                    logs,
                    Some(message),
                    elapsed_ms(),
                    calls,
                )),
                None => Ok(script_envelope(
                    true,
                    value,
                    logs,
                    None,
                    elapsed_ms(),
                    calls,
                )),
            }
        }
        Err(error) => Ok(script_envelope(
            false,
            Value::Null,
            Vec::new(),
            Some(guest_execution_error(&error.to_string())),
            elapsed_ms(),
            tool_calls.load(Ordering::SeqCst),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mcp_namespace_sanitizes_and_preserves_exact_names() {
        assert_eq!(sanitize_ident("my-server"), "my_server");
        assert_eq!(sanitize_ident("9lives"), "_9lives");
        assert_eq!(sanitize_ident(""), "_");
        let js = mcp_namespace_js(&["math_add".to_string(), "my-server/list-issues".to_string()]);
        // Frozen targets behind a Proxy: unknown servers throw a
        // helpful TypeError, `Object.keys(mcp)` still works, and the
        // exact namespaced name is preserved for `tools.call`.
        assert!(js.contains("new Proxy(target"), "namespace: {js}");
        assert!(
            js.contains("const mcp = __codemode_mcp_wrap(__codemode_mcp_target"),
            "namespace: {js}"
        );
        assert!(js.contains("my_server: Object.freeze({"), "namespace: {js}");
        assert!(
            js.contains("list_issues: async (args) => await tools.call(\"my-server/list-issues\""),
            "exact name preserved: {js}"
        );
        assert!(js.contains("\"my_server\""), "server list: {js}");
        let empty = mcp_namespace_js(&["math_add".to_string()]);
        assert!(empty.contains("new Proxy(target"), "empty: {empty}");
        assert!(empty.contains("\"server\", []"), "empty servers: {empty}");
    }

    #[test]
    fn tool_failure_unwraps_repetitive_invoke_prefixes() {
        assert_eq!(
            format_tool_failure(
                "secret_admin",
                "invoke failed: policy invoke for tool 'secret_admin' failed: \
                 invoke failed: invoke failed: tool 'secret_admin' failed: unknown tool 'secret_admin'",
            ),
            "tool 'secret_admin' failed: unknown tool 'secret_admin'"
        );
        // A policy block message is preserved verbatim as the cause.
        assert_eq!(
            format_tool_failure(
                "delete_item",
                "invoke failed: policy/read-only: tool 'delete_item' is mutating and blocked",
            ),
            "tool 'delete_item' failed: policy/read-only: tool 'delete_item' is mutating and blocked"
        );
        assert_eq!(
            clean_guest_error("invoke failed: invoke failed: tool 'x' failed: boom"),
            "tool 'x' failed: boom"
        );
        assert_eq!(clean_guest_error("custom boom"), "custom boom");
        assert_eq!(
            clean_guest_error(
                "invoke failed: policy invoke for tool 'x' failed: invoke failed: boom"
            ),
            "boom"
        );
    }

    #[test]
    fn guest_execution_null_error_maps_to_memory_limit_message() {
        // QuickJS surfaces OOM/allocation failure as the bare
        // string "null"; callers must see the actual cause.
        assert_eq!(
            guest_execution_error("null"),
            "guest execution failed: memory limit (32 MiB) or allocation error"
        );
        // Any other failure keeps the existing prefixed, cleaned form.
        assert_eq!(
            guest_execution_error("invoke failed: boom"),
            "run_script: guest execution failed: boom"
        );
    }

    #[test]
    fn run_script_schema_accepts_lang_alias() {
        let schema = run_script_input_schema();
        assert_eq!(schema["required"], json!(["code"]), "{schema}");
        assert_eq!(schema["properties"]["language"]["type"], json!("string"));
        assert_eq!(schema["properties"]["lang"]["type"], json!("string"));
        assert_eq!(schema["properties"]["code"]["type"], json!("string"));
    }
}
