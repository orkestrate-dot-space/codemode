// Declared admission test for policy/retry-idempotent. Under
// admission's mock effects the `call` effect returns null without
// failing, so the retry layer must transparently return that null
// for idempotent tools (alone or stacked over policy/read-only).
import policy from "policy";

export default async function test(input, effects) {
  const ping = await policy({ tool: "flaky_ping", args: {} }, effects);
  const get = await policy({ tool: "kv_get", args: { key: "v" } }, effects);
  return ping === null && get === null;
}
