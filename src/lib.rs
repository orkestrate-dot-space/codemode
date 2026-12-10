//! `codemode`: Codemode v0.3.1 core built on Clay v0.0.2.
//!
//! A single-tool-shaped component: agents discover tools with
//! `search`, then run a short JavaScript script with `execute`. The
//! script runs in a throwaway QuickJS isolate with zero ambient
//! authority; every `tools.call(name, args)` (and every frozen
//! `mcp.<server>.<tool>(args)` proxy call, which is exactly
//! `tools.call("<server>/<tool>", args)`) it makes routes back
//! through the parent Clay `Runtime`'s `policy` slot and the
//! capability-checked `call` effect into the host `ToolRegistry` —
//! including namespaced tools from imported downstream stdio MCP
//! servers (see [`downstream`]).
//! Nothing in a guest script can reach a tool except through that
//! path, and plugins reshape `discover` / `execute` / `policy` /
//! `shape` only through Clay admission (including re-admission of
//! persisted plugins on every startup — see [`state`]). Plugin
//! distribution (index, install source resolution, scaffolding) lives
//! in [`dist`].

pub mod base;
pub mod dist;
pub mod downstream;
pub mod effects;
pub mod mcp;
pub mod state;

pub use dist::{IndexEntry, ResolvedPlugin};
pub use downstream::{DownstreamPool, DownstreamServerDef};
pub use effects::{RuntimeSlot, ToolDescriptor, ToolProvider, ToolRegistry};
pub use state::{
    build_demo_runtime, build_in_memory_runtime, build_runtime, build_runtime_with_registry,
};
