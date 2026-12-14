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
/// The table holds a clone of this slot. Keep only a weak reference
/// back to its owner so a retired runtime and its VM pool can drop.
#[derive(Clone, Default)]
pub struct RuntimeSlot {
    cell: Arc<Mutex<std::sync::Weak<Runtime>>>,
}

impl RuntimeSlot {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set(&self, runtime: Arc<Runtime>) {
        *self.cell.lock().unwrap_or_else(|p| p.into_inner()) = Arc::downgrade(&runtime);
    }

    pub fn get(&self) -> Option<Arc<Runtime>> {
        self.cell
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .upgrade()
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
/// defaults an absent language to `js`). `timeout_ms` / `max_calls`
/// are optional guest-budget attenuations an `execute` plugin may
/// pass: the handler clamps them to the host ceilings (2000 ms /
/// 100 calls) and never raises the limits above those ceilings. The
/// `execute` slot's own input schema is deliberately unchanged.
fn run_script_input_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "language": {"type": "string"},
            "lang": {"type": "string"},
            "code": {"type": "string"},
            "timeout_ms": {"type": "integer"},
            "max_calls": {"type": "integer"}
        },
        "required": ["code"],
        "additionalProperties": false
    })
}

/// Host ceiling for a guest script's wall time, in milliseconds:
/// `guest_limits` defaults to this and a `run_script` caller may
/// only attenuate it downward (never above).
pub(crate) const HOST_TIMEOUT_CEILING_MS: u64 = 2000;

/// Host ceiling for guest effect calls per script (`tools.call` +
/// in-script `search` share it): a `run_script` caller may only
/// attenuate it downward (never above).
pub(crate) const HOST_MAX_CALLS_CEILING: usize = 100;

fn integer_input(input: &Value, field: &str) -> Option<i64> {
    match input.get(field) {
        Some(Value::Number(number)) => number
            .as_i64()
            .or_else(|| number.as_u64().and_then(|value| i64::try_from(value).ok()))
            .or_else(|| number.as_f64().map(|value| value.trunc() as i64)),
        _ => None,
    }
}

/// Effective guest wall time for one `run_script` input: the
/// caller's `timeout_ms` clamped to `1..=2000`, defaulting to the
/// 2000 ms host ceiling when absent (or not an integer).
pub(crate) fn clamped_timeout_ms(input: &Value) -> u64 {
    integer_input(input, "timeout_ms")
        .map(|value| value.clamp(1, HOST_TIMEOUT_CEILING_MS as i64) as u64)
        .unwrap_or(HOST_TIMEOUT_CEILING_MS)
}

/// Effective guest effect-call budget for one `run_script` input:
/// the caller's `max_calls` clamped to `0..=100`, defaulting to the
/// 100-call host ceiling when absent (or not an integer).
pub(crate) fn clamped_max_calls(input: &Value) -> usize {
    integer_input(input, "max_calls")
        .map(|value| value.clamp(0, HOST_MAX_CALLS_CEILING as i64) as usize)
        .unwrap_or(HOST_MAX_CALLS_CEILING)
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
        max_effect_calls: HOST_MAX_CALLS_CEILING,
    }
}

/// Statements that are not expressions: a final statement starting
/// with one of these keywords is never rewritten into a `return`.
const NON_EXPRESSION_KEYWORDS: &[&str] = &[
    "return", "const", "let", "var", "function", "class", "if", "for", "while", "do", "switch",
    "try", "throw", "break", "continue", "debugger", "import", "export",
];

#[derive(Clone, Copy, PartialEq, Eq)]
enum ScanMode {
    Normal,
    SingleQuoted,
    DoubleQuoted,
    Template,
    LineComment,
    BlockComment,
}

/// Whether the significant token at/after `from` continues the
/// statement whose top-level `}` just closed (`else` / `catch` /
/// `finally` / `while`, a member/call/index continuation, an
/// operator, …), as opposed to starting a new statement.
fn next_is_continuation(chars: &[(usize, char)], mut from: usize) -> bool {
    while from < chars.len() {
        let ch = chars[from].1;
        let next = chars.get(from + 1).map(|(_, next)| *next);
        if ch == '/' && next == Some('/') {
            from += 2;
            while from < chars.len() && chars[from].1 != '\n' {
                from += 1;
            }
            continue;
        }
        if ch == '/' && next == Some('*') {
            from += 2;
            while from < chars.len()
                && !(chars[from].1 == '*' && chars.get(from + 1).map(|(_, c)| *c) == Some('/'))
            {
                from += 1;
            }
            from = (from + 2).min(chars.len());
            continue;
        }
        if ch.is_whitespace() {
            from += 1;
            continue;
        }
        if ch.is_alphabetic() || ch == '_' || ch == '$' {
            let mut end = from;
            while end < chars.len() {
                let current = chars[end].1;
                if current.is_alphanumeric() || current == '_' || current == '$' {
                    end += 1;
                } else {
                    break;
                }
            }
            let word: String = chars[from..end]
                .iter()
                .map(|(_, current)| *current)
                .collect();
            return matches!(
                word.as_str(),
                "else" | "catch" | "finally" | "while" | "instanceof" | "in"
            );
        }
        return matches!(
            ch,
            '.' | '('
                | '['
                | '`'
                | ';'
                | ','
                | ':'
                | '?'
                | '+'
                | '-'
                | '*'
                | '/'
                | '%'
                | '<'
                | '>'
                | '='
                | '!'
                | '&'
                | '|'
                | '^'
        );
    }
    false
}

/// REPL-style last-expression return, as a pure rewrite.
///
/// Scans top-level JS statements (respecting `{}`, `()`, `[]`,
/// `'...'`, `"..."`, `` `...` `` including `${...}`, `//...`, and
/// `/*...*/`) to locate the final non-empty top-level statement.
/// When that statement does not start with a non-expression keyword
/// ([`NON_EXPRESSION_KEYWORDS`] plus `async function`) and is not a
/// `{ ... }` block, returns the code with the final statement
/// (trailing `;` stripped) wrapped as `return (<stmt>);`, so
/// expression-final scripts (REPL style) produce that expression as
/// their value while `return` stays optional. Otherwise returns
/// `None`. Callers must fall back to the original code when the
/// rewritten form fails to load, which makes the rewrite safe for
/// the odd shapes a lightweight scanner cannot classify.
pub fn rewrite_implicit_return(code: &str) -> Option<String> {
    if code.trim().is_empty() {
        return None;
    }
    let chars: Vec<(usize, char)> = code.char_indices().collect();
    let mut stack: Vec<ScanMode> = vec![ScanMode::Normal];
    // One brace counter per open `${...}` template interpolation.
    let mut interp_braces: Vec<usize> = Vec::new();
    let (mut brace_depth, mut paren_depth, mut bracket_depth) = (0usize, 0usize, 0usize);
    let mut stmt_start: Option<usize> = None;
    let mut last_stmt: Option<(usize, usize)> = None;
    // Byte end of the last significant (non-whitespace, non-comment)
    // character seen so far: excludes trailing whitespace/comments
    // and a terminating top-level `;` from a statement's core text.
    let mut sig_end = 0usize;
    let mut i = 0usize;
    while i < chars.len() {
        let (idx, ch) = chars[i];
        let next = chars.get(i + 1).map(|(_, current)| *current);
        let ch_len = ch.len_utf8();
        match stack.last().copied().unwrap_or(ScanMode::Normal) {
            ScanMode::LineComment => {
                if ch == '\n' {
                    stack.pop();
                }
                i += 1;
            }
            ScanMode::BlockComment => {
                if ch == '*' && next == Some('/') {
                    stack.pop();
                    i += 2;
                } else {
                    i += 1;
                }
            }
            ScanMode::SingleQuoted | ScanMode::DoubleQuoted => {
                let quote = if stack.last() == Some(&ScanMode::SingleQuoted) {
                    '\''
                } else {
                    '"'
                };
                sig_end = idx + ch_len;
                if ch == '\\' {
                    if let Some(&(next_idx, next_ch)) = chars.get(i + 1) {
                        sig_end = next_idx + next_ch.len_utf8();
                        i += 2;
                    } else {
                        i += 1;
                    }
                    continue;
                }
                if ch == quote {
                    stack.pop();
                }
                i += 1;
            }
            ScanMode::Template => {
                sig_end = idx + ch_len;
                if ch == '\\' {
                    if let Some(&(next_idx, next_ch)) = chars.get(i + 1) {
                        sig_end = next_idx + next_ch.len_utf8();
                        i += 2;
                    } else {
                        i += 1;
                    }
                    continue;
                }
                if ch == '`' {
                    stack.pop();
                    i += 1;
                    continue;
                }
                if ch == '$' && next == Some('{') {
                    if let Some(&(brace_idx, brace_ch)) = chars.get(i + 1) {
                        sig_end = brace_idx + brace_ch.len_utf8();
                    }
                    stack.push(ScanMode::Normal);
                    interp_braces.push(0);
                    i += 2;
                    continue;
                }
                i += 1;
            }
            ScanMode::Normal => {
                if ch == '/' && next == Some('/') {
                    stack.push(ScanMode::LineComment);
                    i += 2;
                    continue;
                }
                if ch == '/' && next == Some('*') {
                    stack.push(ScanMode::BlockComment);
                    i += 2;
                    continue;
                }
                if ch.is_whitespace() {
                    // ASI heuristic: a newline at top level ends the
                    // current statement when the previous significant
                    // token can end one and the next token cannot
                    // continue it (`const x = 5\nx`, `foo()\nbar()`).
                    // Continuations (member/call/index/operator/
                    // else/catch/…) and incomplete lines (prev token
                    // is an operator or opener) never split.
                    if ch == '\n'
                        && stack.len() == 1
                        && brace_depth == 0
                        && paren_depth == 0
                        && bracket_depth == 0
                    {
                        if let Some(start) = stmt_start {
                            let prev = code[..sig_end].chars().next_back();
                            let can_end = prev.is_some_and(|prev| {
                                prev.is_alphanumeric()
                                    || matches!(prev, '_' | '$' | ')' | ']' | '\'' | '"' | '`')
                            });
                            if can_end && sig_end > start && !next_is_continuation(&chars, i + 1) {
                                last_stmt = Some((start, sig_end));
                                stmt_start = None;
                            }
                        }
                    }
                    i += 1;
                    continue;
                }
                let top_level = stack.len() == 1;
                if top_level && stmt_start.is_none() {
                    stmt_start = Some(idx);
                }
                // Inside a `${...}` interpolation: track only the
                // interpolation's own braces; outer depths (and the
                // statement being built) are untouched.
                if !interp_braces.is_empty() && !top_level {
                    sig_end = idx + ch_len;
                    match ch {
                        '{' => {
                            if let Some(counter) = interp_braces.last_mut() {
                                *counter += 1;
                            }
                        }
                        '}' => {
                            let counter = interp_braces.last().copied().unwrap_or(0);
                            if counter == 0 {
                                interp_braces.pop();
                                stack.pop();
                            } else if let Some(counter) = interp_braces.last_mut() {
                                *counter -= 1;
                            }
                        }
                        '\'' => stack.push(ScanMode::SingleQuoted),
                        '"' => stack.push(ScanMode::DoubleQuoted),
                        '`' => stack.push(ScanMode::Template),
                        _ => {}
                    }
                    i += 1;
                    continue;
                }
                match ch {
                    '\'' => {
                        sig_end = idx + ch_len;
                        stack.push(ScanMode::SingleQuoted);
                    }
                    '"' => {
                        sig_end = idx + ch_len;
                        stack.push(ScanMode::DoubleQuoted);
                    }
                    '`' => {
                        sig_end = idx + ch_len;
                        stack.push(ScanMode::Template);
                    }
                    '{' => {
                        brace_depth += 1;
                        sig_end = idx + ch_len;
                    }
                    '}' => {
                        brace_depth = brace_depth.saturating_sub(1);
                        sig_end = idx + ch_len;
                        if top_level
                            && brace_depth == 0
                            && paren_depth == 0
                            && bracket_depth == 0
                            && !next_is_continuation(&chars, i + 1)
                        {
                            if let Some(start) = stmt_start.take() {
                                last_stmt = Some((start, sig_end));
                            }
                        }
                    }
                    '(' => {
                        paren_depth += 1;
                        sig_end = idx + ch_len;
                    }
                    ')' => {
                        paren_depth = paren_depth.saturating_sub(1);
                        sig_end = idx + ch_len;
                    }
                    '[' => {
                        bracket_depth += 1;
                        sig_end = idx + ch_len;
                    }
                    ']' => {
                        bracket_depth = bracket_depth.saturating_sub(1);
                        sig_end = idx + ch_len;
                    }
                    ';' if top_level
                        && brace_depth == 0
                        && paren_depth == 0
                        && bracket_depth == 0 =>
                    {
                        if let Some(start) = stmt_start.take() {
                            if sig_end > start {
                                last_stmt = Some((start, sig_end));
                            }
                        }
                    }
                    _ => {
                        sig_end = idx + ch_len;
                    }
                }
                i += 1;
            }
        }
    }
    let (start, end) = match stmt_start {
        Some(start) if sig_end > start => (start, sig_end),
        _ => last_stmt?,
    };
    if start >= end || end > code.len() {
        return None;
    }
    let mut core = code[start..end].trim_end();
    while let Some(stripped) = core.strip_suffix(';') {
        core = stripped.trim_end();
    }
    if core.is_empty() || core.starts_with('{') {
        return None;
    }
    let mut words = core.split_whitespace();
    let first = words.next().unwrap_or_default();
    let first_word: String = first
        .chars()
        .take_while(|ch| ch.is_alphanumeric() || *ch == '_' || *ch == '$')
        .collect();
    if NON_EXPRESSION_KEYWORDS.contains(&first_word.as_str()) {
        return None;
    }
    if first_word == "async" {
        // `async function ...` is a declaration; a bare `async`
        // (arrow) expression is still an expression.
        if let Some(second) = words.next() {
            let second_word: String = second
                .chars()
                .take_while(|ch| ch.is_alphanumeric() || *ch == '_' || *ch == '$')
                .collect();
            if second_word == "function" {
                return None;
            }
        }
    }
    Some(format!("{}return ({});", &code[..start], core))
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

/// Find the user-code line a load error most likely refers to, if
/// one can be identified. QuickJS load errors reaching us carry no
/// line number, so this is a heuristic over the *user* code only:
/// a single non-empty line is unambiguous; otherwise a quoted token
/// in the error message (`unexpected token ...: ';'`) or a
/// `variable name expected` shape (`const = ...`) pinpoints a line.
/// Internal wrapper lines are never consulted, so wrapper
/// boilerplate can never leak into a guest-facing message.
fn guest_error_user_line(error: &str, user_code: &str) -> Option<(usize, String)> {
    let lines: Vec<(usize, &str)> = user_code
        .lines()
        .enumerate()
        .map(|(index, line)| (index + 1, line))
        .filter(|(_, line)| !line.trim().is_empty())
        .collect();
    if lines.len() == 1 {
        let (number, line) = lines[0];
        return Some((number, line.trim().to_string()));
    }
    if lines.is_empty() {
        return None;
    }
    // Quoted tokens in the error, longest first (a multi-character
    // token is far more specific than `';'`).
    let mut tokens: Vec<String> = Vec::new();
    let mut rest = error;
    while let Some(open) = rest.find('\'') {
        match rest[open + 1..].find('\'') {
            Some(close_rel) => {
                let token = &rest[open + 1..open + 1 + close_rel];
                if !token.is_empty() && !tokens.iter().any(|seen| seen == token) {
                    tokens.push(token.to_string());
                }
                rest = &rest[open + 1 + close_rel + 1..];
            }
            None => break,
        }
    }
    tokens.sort_by_key(|token| std::cmp::Reverse(token.len()));
    for token in &tokens {
        if token.chars().count() > 1 {
            if let Some(&(number, line)) =
                lines.iter().find(|(_, line)| line.contains(token.as_str()))
            {
                return Some((number, line.trim().to_string()));
            }
        }
    }
    if error.contains("variable name expected") {
        for &(number, line) in &lines {
            let trimmed = line.trim_start();
            for keyword in ["const", "let", "var"] {
                if let Some(after) = trimmed.strip_prefix(keyword) {
                    let after = after.trim_start();
                    if !after.is_empty()
                        && after
                            .chars()
                            .next()
                            .is_some_and(|ch| !(ch.is_alphabetic() || ch == '_' || ch == '$'))
                    {
                        return Some((number, line.trim().to_string()));
                    }
                }
            }
        }
    }
    for token in &tokens {
        if let Some(&(number, line)) = lines
            .iter()
            .rev()
            .find(|(_, line)| line.contains(token.as_str()))
        {
            return Some((number, line.trim().to_string()));
        }
    }
    None
}

/// Format a guest module-load failure cleanly:
/// `run_script: guest load failed: <cause>` with the offending
/// user-code line appended when one can be identified (`at line
/// <n>: <snippet>`). The `load failed: module '…':` chain Clay
/// wraps around the QuickJS message is stripped, and internal
/// wrapper boilerplate lines are never included (the snippet comes
/// from the user code alone).
fn format_guest_load_error(raw: &str, user_code: &str) -> String {
    let mut message = raw.trim();
    loop {
        if let Some(rest) = message.strip_prefix("load failed:") {
            message = rest.trim_start();
            continue;
        }
        if let Some(rest) = message.strip_prefix("module '") {
            match rest.find("':") {
                Some(end) => {
                    message = rest[end + 2..].trim_start();
                    continue;
                }
                None => break,
            }
        }
        break;
    }
    let message = if message.is_empty() {
        raw.trim()
    } else {
        message
    };
    match guest_error_user_line(message, user_code) {
        Some((number, snippet)) => {
            let snippet: String = snippet.chars().take(200).collect();
            format!("run_script: guest load failed: {message} at line {number}: {snippet}")
        }
        None => format!("run_script: guest load failed: {message}"),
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
///
/// Both names work for every segment: the sanitized JS identifier
/// (`mcp.my_server.list_issues`) and the exact raw name via bracket
/// access (`mcp["my-server"]["list-issues"]`, in any mix). The proxy
/// targets only carry the sanitized keys, so `Object.keys(mcp)`
/// stays clean; raw names resolve through alias maps in the `get`
/// trap before the helpful unknown-name `TypeError`.
fn mcp_namespace_js(tool_names: &[String]) -> String {
    // sanitized server -> sanitized tool -> exact namespaced name
    let mut servers: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    // raw server -> sanitized server
    let mut server_aliases: BTreeMap<String, String> = BTreeMap::new();
    // sanitized server -> (raw tool -> sanitized tool)
    let mut tool_aliases: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    for name in tool_names {
        let Some((server, tool)) = name.split_once('/') else {
            continue;
        };
        let sanitized_server = sanitize_ident(server);
        let sanitized_tool = sanitize_ident(tool);
        server_aliases
            .entry(server.to_string())
            .or_insert_with(|| sanitized_server.clone());
        tool_aliases
            .entry(sanitized_server.clone())
            .or_default()
            .entry(tool.to_string())
            .or_insert_with(|| sanitized_tool.clone());
        servers
            .entry(sanitized_server)
            .or_default()
            .insert(sanitized_tool, name.clone());
    }
    let server_names: Vec<&str> = servers.keys().map(String::as_str).collect();
    let server_names_literal =
        serde_json::to_string(&server_names).expect("server names serialize as JSON");
    let server_aliases_literal =
        serde_json::to_string(&server_aliases).expect("server aliases serialize as JSON");
    // The targets stay frozen (so every server/tool object is
    // read-only and `Object.isFrozen` holds through the proxy), but
    // `mcp` itself is a Proxy around the frozen target: reading an
    // unknown server (or tool) throws a helpful `TypeError` listing
    // what is available instead of silently yielding `undefined`,
    // while write/delete traps stay read-only. No `ownKeys` trap:
    // the default forwards to the target, so `Object.keys(mcp)`
    // still lists exactly the available (sanitized) servers, even
    // though raw names also resolve through the alias map.
    let mut js = String::from(
        "const __codemode_mcp_wrap = (target, kind, names, aliases) => new Proxy(target, {\n\
         get(t, prop) {\n\
         if (typeof prop === \"symbol\") { return Reflect.get(t, prop); }\n\
         if (Object.prototype.hasOwnProperty.call(t, prop)) { return Reflect.get(t, prop); }\n\
         if (aliases && Object.prototype.hasOwnProperty.call(aliases, prop)) { const aliased = aliases[prop]; if (Object.prototype.hasOwnProperty.call(t, aliased)) { return Reflect.get(t, aliased); } }\n\
         if (prop === \"then\" || prop === \"toJSON\") { return undefined; }\n\
         if (prop in t) { return Reflect.get(t, prop); }\n\
         const available = names.length ? names.join(\", \") : \"(none)\";\n\
         throw new TypeError(\"unknown mcp \" + kind + \" '\" + String(prop) + \"': available \" + kind + \"s are \" + available + \"; names sanitize '-' -> '_' (e.g. my-server/list-issues is mcp.my_server.list_issues, or mcp[\\\"my-server\\\"][\\\"list-issues\\\"])\");\n\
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
    for server in &server_names {
        let aliases = tool_aliases.get(*server).cloned().unwrap_or_default();
        let aliases_literal =
            serde_json::to_string(&aliases).expect("tool aliases serialize as JSON");
        js.push_str(&format!(
            "__codemode_mcp_target[{server_json}] = __codemode_mcp_wrap(__codemode_mcp_target[{server_json}], \"tool\", Object.keys(__codemode_mcp_target[{server_json}]), {aliases_literal});\n",
            server_json =
                serde_json::to_string(server).expect("server name serializes as JSON"),
            aliases_literal = aliases_literal,
        ));
    }
    js.push_str(&format!(
        "Object.freeze(__codemode_mcp_target);\n\
         const mcp = __codemode_mcp_wrap(__codemode_mcp_target, \"server\", {server_names_literal}, {server_aliases_literal});\n"
    ));
    js
}

/// Wrap guest code as the default export of a throwaway module. The
/// guest body runs inside an async arrow function so it may use
/// `await`, `return <json>;`, `tools.call(name, args)`,
/// `search(query)` / `tools.search(query)` (routed through the
/// parent's `discover` slot via the internal `tool_search` effect),
/// the frozen `mcp.<server>.<tool>(args)` proxy, and a local
/// `console` whose `log`/`warn`/`error` append to `logs`. Guest
/// errors are caught here and reported in the internal envelope
/// (`{value, logs, error}`) so the host can build the ScriptResult.
///
/// `tools.call` and `tools.search` track `__inFlight`: when the
/// guest IIFE resolves with calls still pending (the script forgot
/// an `await`), a warning line is pushed into `logs`.
fn wrap_guest_code(code: &str, tool_names: &[String]) -> String {
    let mut source = String::with_capacity(code.len() + 2048);
    source.push_str(
        "export default async function main(input, effects) {\n\
         const logs = [];\n\
         let __inFlight = 0;\n\
         const __fmt = (a) => { if (typeof a === \"string\") { return a; } \
           try { const s = JSON.stringify(a); return s === undefined ? String(a) : s; } \
           catch (e) { return String(a); } };\n\
         const __clean_msg = (e) => {\n\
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
           return msg;\n\
         };\n\
         const __search_query = (q) => {\n\
           if (q === undefined || q === null) { return \"\"; }\n\
           if (typeof q === \"string\") { return q; }\n\
           if (typeof q === \"object\") {\n\
             if (q.query === undefined || q.query === null) { return \"\"; }\n\
             if (typeof q.query === \"string\") { return q.query; }\n\
           }\n\
           throw new TypeError(\"search: query must be a string or { query: string }\");\n\
         };\n\
         const console = {\n\
           log: (...args) => { logs.push(args.map(__fmt).join(\" \")); },\n\
           warn: (...args) => { logs.push(args.map(__fmt).join(\" \")); },\n\
           error: (...args) => { logs.push(args.map(__fmt).join(\" \")); }\n\
         };\n\
         const tools = Object.freeze({\n\
           call: (name, args) => {\n\
             __inFlight += 1;\n\
             const __pending = (async () => {\n\
               try {\n\
                 return await effects.tool_call({ tool: name, args: args === undefined ? null : args });\n\
               } catch (e) {\n\
                 throw new Error(__clean_msg(e));\n\
               }\n\
             })();\n\
             return __pending.finally(() => { __inFlight -= 1; });\n\
           },\n\
           search: (query) => {\n\
             __inFlight += 1;\n\
             const __pending = (async () => {\n\
               try {\n\
                 return await effects.tool_search({ query: __search_query(query) });\n\
               } catch (e) {\n\
                 if (e instanceof TypeError) { throw e; }\n\
                 throw new Error(__clean_msg(e));\n\
               }\n\
             })();\n\
             return __pending.finally(() => { __inFlight -= 1; });\n\
           }\n\
         });\n\
         const search = (query) => tools.search(query);\n",
    );
    source.push_str(&mcp_namespace_js(tool_names));
    source.push_str(
        "         try {\n\
           const __value = await (async () => {\n",
    );
    source.push_str(code);
    source.push_str(
        "\n         })();\n\
           if (__inFlight > 0) { logs.push(\"warning: \" + __inFlight + \" un-awaited tool/search call(s) still pending when script finished; add 'await' to capture results\"); }\n\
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

    // Guest budget attenuation: an `execute` plugin may pass
    // `timeout_ms` / `max_calls` to narrow (never widen) this
    // script's limits. Both clamp to the host ceilings here and are
    // applied to the guest EffectTable, the guest slot budget, and
    // the isolate ResourceLimits below.
    let timeout_ms = clamped_timeout_ms(&input);
    let max_calls = clamped_max_calls(&input);

    let main_id = match ModuleId::new("main") {
        Ok(id) => id,
        Err(error) => return Ok(fail(format!("run_script: {error}"))),
    };

    // REPL-style return candidates: try the rewritten form first
    // (when the final statement is an expression); if QuickJS
    // rejects it at load, automatically fall back to the original
    // code. The original is the last candidate, so a load failure
    // there is the failure reported (with a user-line snippet).
    let candidates: Vec<String> = match rewrite_implicit_return(&code) {
        Some(rewritten) => vec![rewritten, code.clone()],
        None => vec![code.clone()],
    };
    let mut generation = None;
    let mut load_error: Option<String> = None;
    for candidate in &candidates {
        let guest_table = EffectTable::new(max_calls);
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
        {
            // In-script search: a second internal guest effect on
            // the same table (same budget) and the same tool_calls
            // counter, routed through the parent's `discover` slot
            // so active discover plugins shape it identically to an
            // outer `codemode search`.
            let parent_slot = parent.clone();
            let counter = Arc::clone(&tool_calls);
            let tool_search_effect = match effect_name("tool_search") {
                Ok(name) => name,
                Err(error) => return Ok(fail(format!("run_script: {error}"))),
            };
            let tool_search_capability = match capability_id("tool-search") {
                Ok(id) => id,
                Err(error) => return Ok(fail(format!("run_script: {error}"))),
            };
            if let Err(error) = guest_table.register(
                EffectSpec::new(
                    tool_search_effect,
                    tool_search_capability,
                    json!({
                        "type": "object",
                        "properties": {"query": {"type": "string"}},
                        "required": ["query"],
                        "additionalProperties": false
                    }),
                    json!({}),
                    RollbackClass::Idempotent,
                ),
                async_effect_handler(move |search_input: Value| {
                    let parent_slot = parent_slot.clone();
                    let counter = Arc::clone(&counter);
                    async move {
                        counter.fetch_add(1, Ordering::SeqCst);
                        let query = search_input
                            .get("query")
                            .and_then(Value::as_str)
                            .ok_or_else(|| {
                                Error::InvokeFailed(
                                    "tool_search: input.query must be a string".to_string(),
                                )
                            })?
                            .to_string();
                        let runtime = parent_slot.get().ok_or_else(|| {
                            Error::InvokeFailed(
                                "run_script: parent runtime is not wired (RuntimeSlot empty)"
                                    .to_string(),
                            )
                        })?;
                        runtime
                            .invoke(&base::discover_id(), json!({"query": query}))
                            .await
                            .map_err(|error| {
                                Error::InvokeFailed(clean_guest_error(&error.to_string()))
                            })
                    }
                }),
            ) {
                return Ok(fail(format!(
                    "run_script: guest effect registration failed: {error}"
                )));
            }
        }

        let tool_call_grant_effect = match effect_name("tool_call") {
            Ok(name) => name,
            Err(error) => return Ok(fail(format!("run_script: {error}"))),
        };
        let tool_search_grant_effect = match effect_name("tool_search") {
            Ok(name) => name,
            Err(error) => return Ok(fail(format!("run_script: {error}"))),
        };
        let guest_slot = match Slot::new(
            main_id.clone(),
            Module::js(main_id.clone(), wrap_guest_code(candidate, &tool_names)),
            json!({}),
            json!({}),
            vec![
                CapabilityGrant::new(tool_call_grant_effect, json!(null)),
                CapabilityGrant::new(tool_search_grant_effect, json!(null)),
            ],
            max_calls,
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

        let limits = ResourceLimits {
            memory_bytes: 32 * 1024 * 1024,
            wall_time: Duration::from_millis(timeout_ms),
            max_effect_calls: max_calls,
        };
        let isolate = QuickJsIsolate::new();
        match isolate.load(stack, guest_table, limits).await {
            Ok(loaded) => {
                generation = Some(loaded);
                break;
            }
            Err(error) => {
                load_error = Some(format_guest_load_error(&error.to_string(), &code));
                continue;
            }
        }
    }
    let generation =
        match generation {
            Some(generation) => generation,
            None => {
                return Ok(script_envelope(
                    false,
                    Value::Null,
                    Vec::new(),
                    Some(load_error.unwrap_or_else(|| {
                        "run_script: guest load failed: unknown error".to_string()
                    })),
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
        // Guest-budget attenuation fields (handler-clamped).
        assert_eq!(schema["properties"]["timeout_ms"]["type"], json!("integer"));
        assert_eq!(schema["properties"]["max_calls"]["type"], json!("integer"));
    }

    #[test]
    fn repl_rewrite_wraps_final_expression_statement() {
        let some = |code: &str| rewrite_implicit_return(code);
        assert_eq!(some("1+2"), Some("return (1+2);".to_string()));
        assert_eq!(some("1+2;"), Some("return (1+2);".to_string()));
        assert_eq!(
            some("const x = 1; x + 1;"),
            Some("const x = 1; return (x + 1);".to_string())
        );
        assert_eq!(some("undefined"), Some("return (undefined);".to_string()));
        assert_eq!(
            some("await tools.call(\"math_add\", {a: 1, b: 2})"),
            Some("return (await tools.call(\"math_add\", {a: 1, b: 2}));".to_string())
        );
        // Strings, templates, and comments must not split statements:
        // `;`/`}` inside them are not top-level terminators.
        assert_eq!(
            some("const s = \"a;b}\"; s"),
            Some("const s = \"a;b}\"; return (s);".to_string())
        );
        assert_eq!(
            some("const s = `a;b`; s;"),
            Some("const s = `a;b`; return (s);".to_string())
        );
        assert_eq!(
            some("// a; comment\n42;"),
            Some("// a; comment\nreturn (42);".to_string())
        );
        assert_eq!(some("/* ; */ 42"), Some("/* ; */ return (42);".to_string()));
        // An object literal inside a call is not a block statement.
        assert_eq!(
            some("foo({a: 1});"),
            Some("return (foo({a: 1}));".to_string())
        );
        assert_eq!(some("x = {a: 1}"), Some("return (x = {a: 1});".to_string()));
        // Trailing empty statements are skipped.
        assert_eq!(some("1+1;;"), Some("return (1+1);".to_string()));
        // Semicolon-less (ASI) statements split at top-level newlines.
        assert_eq!(
            some("const x = 5\nx"),
            Some("const x = 5\nreturn (x);".to_string())
        );
        assert_eq!(
            some("foo()\nbar()"),
            Some("foo()\nreturn (bar());".to_string())
        );
        // Incomplete lines and member continuations do not split.
        assert_eq!(some("const x =\n1"), None);
        assert_eq!(some("const y = foo\n  .bar();"), None);
    }

    #[test]
    fn repl_rewrite_skips_non_expression_final_statements() {
        for code in [
            "",
            "   \n\t ",
            "return 1;",
            "const x = 1;",
            "let x = 1;",
            "var x = 1;",
            "function f() { return 1; }",
            "async function f() {}",
            "class A {}",
            "if (x) { 1; }",
            "if (x) { 1; } else { 2; }",
            "for (;;) { break; }",
            "while (x) { 1; }",
            "do { 1; } while (x);",
            "switch (x) { case 1: break; }",
            "try { 1; } catch (e) { 2; }",
            "throw new Error(\"boom\");",
            "break;",
            "continue;",
            "debugger;",
            "import \"fs\";",
            "export default 1;",
            "{ console.log(1); }",
            "{a: 1}",
            "// only a comment",
        ] {
            assert_eq!(
                rewrite_implicit_return(code),
                None,
                "should not rewrite {code:?}"
            );
        }
        // But an expression after a declaration still rewrites.
        assert_eq!(
            rewrite_implicit_return("function f() { return 1; } f();"),
            Some("function f() { return 1; } return (f());".to_string())
        );
    }

    #[test]
    fn guest_budget_attenuation_clamps_to_host_ceilings() {
        assert_eq!(clamped_timeout_ms(&json!({})), 2000);
        assert_eq!(clamped_timeout_ms(&json!({"timeout_ms": 250})), 250);
        assert_eq!(clamped_timeout_ms(&json!({"timeout_ms": 1})), 1);
        assert_eq!(clamped_timeout_ms(&json!({"timeout_ms": 2000})), 2000);
        // Above the ceiling clamps down; below the floor clamps up.
        assert_eq!(clamped_timeout_ms(&json!({"timeout_ms": 99999})), 2000);
        assert_eq!(clamped_timeout_ms(&json!({"timeout_ms": 0})), 1);
        assert_eq!(clamped_timeout_ms(&json!({"timeout_ms": -5})), 1);
        assert_eq!(clamped_max_calls(&json!({})), 100);
        assert_eq!(clamped_max_calls(&json!({"max_calls": 3})), 3);
        assert_eq!(clamped_max_calls(&json!({"max_calls": 0})), 0);
        assert_eq!(clamped_max_calls(&json!({"max_calls": 100})), 100);
        assert_eq!(clamped_max_calls(&json!({"max_calls": 9999})), 100);
        assert_eq!(clamped_max_calls(&json!({"max_calls": -1})), 0);
        // The defaults are exactly the host ceilings.
        let limits = guest_limits();
        assert_eq!(limits.wall_time, Duration::from_millis(2000));
        assert_eq!(limits.max_effect_calls, HOST_MAX_CALLS_CEILING);
    }

    #[test]
    fn guest_load_error_is_clean_with_user_line_snippet() {
        let message = format_guest_load_error(
            "load failed: module 'clay:base/main': variable name expected",
            "const = 3;",
        );
        assert_eq!(
            message,
            "run_script: guest load failed: variable name expected at line 1: const = 3;"
        );
        // Internal wrapper boilerplate never leaks into the message.
        for boilerplate in [
            "__codemode",
            "export default",
            "__inFlight",
            "Object.freeze",
        ] {
            assert!(!message.contains(boilerplate), "{boilerplate}: {message}");
        }
        // Multi-line: the offending user line is pinpointed.
        let message = format_guest_load_error(
            "load failed: module 'clay:base/main': variable name expected",
            "const x = 1;\nconst = 3;\nreturn x;",
        );
        assert!(message.contains("at line 2: const = 3;"), "{message}");
        // No identifiable user line: clean message, no snippet.
        let message =
            format_guest_load_error("load failed: module 'clay:base/main': something broke", "");
        assert_eq!(message, "run_script: guest load failed: something broke");
    }

    #[test]
    fn mcp_namespace_supports_raw_and_sanitized_names() {
        let js = mcp_namespace_js(&["my-server/list-issues".to_string()]);
        // Raw-name alias maps for servers and for tools.
        assert!(
            js.contains("\"my-server\":\"my_server\""),
            "server alias: {js}"
        );
        assert!(
            js.contains("\"list-issues\":\"list_issues\""),
            "tool alias: {js}"
        );
        // Targets still carry only the sanitized keys, so
        // Object.keys(mcp) lists exactly the sanitized identifiers.
        assert!(js.contains("my_server: Object.freeze({"), "{js}");
        assert!(!js.contains("\"my-server\": Object.freeze"), "{js}");
        // The helpful unknown-name error is preserved.
        assert!(js.contains("unknown mcp "), "{js}");
        assert!(js.contains("'-' -> '_'"), "{js}");
    }

    #[test]
    fn guest_wrapper_exposes_search_and_tracks_inflight_calls() {
        let wrapped = wrap_guest_code("return 1;", &[]);
        assert!(wrapped.contains("let __inFlight = 0;"), "{wrapped}");
        assert!(wrapped.contains("__inFlight += 1;"), "{wrapped}");
        assert!(
            wrapped.contains(".finally(() => { __inFlight -= 1; })"),
            "{wrapped}"
        );
        assert!(wrapped.contains("search: (query)"), "{wrapped}");
        assert!(
            wrapped.contains("const search = (query) => tools.search(query);"),
            "{wrapped}"
        );
        assert!(wrapped.contains("effects.tool_search"), "{wrapped}");
        assert!(
            wrapped.contains("un-awaited tool/search call(s) still pending"),
            "{wrapped}"
        );
    }
}
