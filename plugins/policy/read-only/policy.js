// policy/read-only: an `extends` layer on the `policy` slot.
//
// Mutating tools (delete_*, write_*, put_*, and kv_put) are
// rejected before they can reach the `call` effect. The error is
// self-correcting: it names the blocked tool, the read-only
// alternatives, and the exact command that removes this plugin.
// Allowed calls forward through `clay:prev`, which runs the
// previous policy layer under that layer's own grants.
//
// Downstream namespaced tools ("<server>/<tool>") are classified by
// their final segment, so mcp.<server>.delete_item(...) is blocked
// exactly like a built-in delete_* tool.

import prev from "clay:prev";

function toolSegment(tool) {
  const slash = tool.lastIndexOf("/");
  return slash >= 0 ? tool.slice(slash + 1) : tool;
}

function isMutatingTool(tool) {
  const segment = toolSegment(tool);
  return (
    segment === "kv_put" ||
    segment.indexOf("delete_") === 0 ||
    segment.indexOf("write_") === 0 ||
    segment.indexOf("put_") === 0
  );
}

export default async function main(input, effects) {
  if (!input || typeof input.tool !== "string" || input.tool.length === 0) {
    throw new Error("policy: input.tool must be a non-empty string");
  }
  if (isMutatingTool(input.tool)) {
    throw new Error(
      "policy/read-only: tool '" + input.tool + "' is mutating and blocked " +
      "in read-only mode (delete_*, write_*, put_*, kv_put are forbidden). " +
      "Use a read-only tool instead (kv_get, math_add, flaky_ping, echo_secret), " +
      "or remove this plugin with: codemode plugin remove policy/read-only"
    );
  }
  return await prev(input);
}
