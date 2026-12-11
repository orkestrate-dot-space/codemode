// discover/ts-compact: replace the base `discover` module.
//
// The slot output schema is pinned to {tools: ToolDescriptor[]}, so
// the TypeScript-style rendering lives in each descriptor's
// `description`: one compact `declare function ...` line derived
// from the tool's input_schema, followed by the original
// description and a read-only/mutating marker. `name` and
// `read_only` pass through unchanged, while `input_schema` shrinks
// to `{ type: "object" }` (the full typed signature is already in
// `description`), so the compact form actually reduces payload
// bytes instead of repeating the schema.

function tsType(schema) {
  if (!schema || typeof schema !== "object") {
    return "unknown";
  }
  let type = schema.type;
  if (Array.isArray(type)) {
    type = type.filter(function (t) { return t !== "null"; })[0];
  }
  if (type === "string") return "string";
  if (type === "number" || type === "integer") return "number";
  if (type === "boolean") return "boolean";
  if (type === "array") {
    return tsType(schema.items) + "[]";
  }
  if (type === "object" || schema.properties) {
    const properties = schema.properties || {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    const names = Object.keys(properties);
    if (names.length === 0) {
      return "Record<string, unknown>";
    }
    const parts = names.map(function (name) {
      const optional = required.indexOf(name) >= 0 ? "" : "?";
      return name + optional + ": " + tsType(properties[name]);
    });
    return "{ " + parts.join("; ") + " }";
  }
  return "unknown";
}

function sanitizeIdent(raw) {
  let out = String(raw || "_").replace(/[^A-Za-z0-9_$]/g, "_");
  if (/^[0-9]/.test(out)) {
    out = "_" + out;
  }
  return out || "_";
}

function signature(tool) {
  const name = String(tool.name || "tool");
  const args = tsType(tool.input_schema || { type: "object" });
  const slash = name.indexOf("/");
  if (slash > 0 && slash < name.length - 1) {
    const server = sanitizeIdent(name.slice(0, slash));
    const method = sanitizeIdent(name.slice(slash + 1));
    return "mcp." + server + "." + method + "(args: " + args + "): Promise<unknown>;";
  }
  return 'tools.call("' + name + '", args: ' + args + "): Promise<unknown>;";
}

export default async function main(input, effects) {
  if (!input || typeof input.query !== "string") {
    throw new Error("discover: input.query must be a string");
  }
  const tools = await effects.catalog({ query: input.query });
  const list = Array.isArray(tools) ? tools : [];
  return {
    tools: list.map(function (tool) {
      const marker = tool.read_only ? "(read-only)" : "(mutating)";
      return {
        name: tool.name,
        description: signature(tool) + " // " + tool.description + " " + marker,
        input_schema: { type: "object" },
        read_only: Boolean(tool.read_only),
      };
    }),
  };
}
