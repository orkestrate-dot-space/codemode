// Declared admission test for policy/read-only. The blocked cases
// throw before `clay:prev`, so they do not depend on mock effects;
// the allowed case reaches the base policy -> mock `call` effect,
// which returns null.
import policy from "policy";

export default async function test(input, effects) {
  let deleteMessage = "";
  try {
    await policy({ tool: "delete_item", args: { key: "v" } }, effects);
  } catch (e) {
    deleteMessage = e && e.message ? String(e.message) : String(e);
  }
  let putMessage = "";
  try {
    await policy({ tool: "kv_put", args: { key: "v", value: 1 } }, effects);
  } catch (e) {
    putMessage = e && e.message ? String(e.message) : String(e);
  }
  const allowed = await policy({ tool: "kv_get", args: { key: "v" } }, effects);
  return (
    deleteMessage.indexOf("read-only") >= 0 &&
    deleteMessage.indexOf("delete_item") >= 0 &&
    putMessage.indexOf("read-only") >= 0 &&
    allowed === null
  );
}
