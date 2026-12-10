// Declared admission test for shape/truncate-8kb. Calls the head
// `shape` layer with a fabricated ScriptResult carrying secrets
// and an over-limit log line; the previous (base) layer normalizes
// the envelope, this layer scrubs and truncates it.
import shape from "shape";

export default async function test(input, effects) {
  const out = await shape(
    {
      ok: true,
      value: { text: "key sk-abcdefghijklmnop and Bearer abcdefghij.klm" },
      logs: ["x".repeat(9000), "short gho_abcdefghijklmnop"],
      error: null,
      stats: { duration_ms: 3, tool_calls: 2 },
    },
    effects
  );
  return (
    out.ok === true &&
    out.value.text.indexOf("sk-abcdefghijklmnop") < 0 &&
    out.value.text.indexOf("sk-[REDACTED]") >= 0 &&
    out.value.text.indexOf("Bearer abcdefghij") < 0 &&
    out.value.text.indexOf("Bearer [REDACTED]") >= 0 &&
    out.logs[0].length < 9000 &&
    out.logs[0].indexOf("[truncated by shape/truncate-8kb") >= 0 &&
    out.logs[1].indexOf("gho_abcdefghijklmnop") < 0 &&
    out.logs[1].indexOf("gho_[REDACTED]") >= 0 &&
    out.stats.duration_ms === 3 &&
    out.stats.tool_calls === 2
  );
}
