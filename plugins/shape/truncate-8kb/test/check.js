// Declared admission test for shape/truncate-8kb. Calls the head
// `shape` layer with a fabricated ScriptResult carrying secrets
// and an over-limit log line; the previous (base) layer normalizes
// the envelope, this layer scrubs and truncates it.
import shape from "shape";

export default async function test(input, effects) {
  const out = await shape(
    {
      ok: true,
      value: {
        text:
          "key sk-abcdefghijklmnop and Bearer abcdefghij.klm " +
          "live sk_live_abcdefgh1234 test sk_test_abcdefgh1234 " +
          "aws AKIAIOSFODNN7EXAMPLE password: supersecret123 " +
          "token=abc123xyz9 API_KEY: myapikeyvalue1 " +
          "secret=abc123 api-key: abc123 api_key=abc123 token=xyz",
      },
      logs: [
        "x".repeat(9000),
        "short gho_abcdefghijklmnop sk_live_12345678token",
      ],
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
    out.value.text.indexOf("sk_live_abcdefgh1234") < 0 &&
    out.value.text.indexOf("sk_live_[REDACTED]") >= 0 &&
    out.value.text.indexOf("sk_test_abcdefgh1234") < 0 &&
    out.value.text.indexOf("sk_test_[REDACTED]") >= 0 &&
    out.value.text.indexOf("AKIAIOSFODNN7EXAMPLE") < 0 &&
    out.value.text.indexOf("AKIA[REDACTED]") >= 0 &&
    out.value.text.indexOf("supersecret123") < 0 &&
    out.value.text.indexOf("password: [REDACTED]") >= 0 &&
    out.value.text.indexOf("abc123xyz9") < 0 &&
    out.value.text.indexOf("token=[REDACTED]") >= 0 &&
    out.value.text.indexOf("myapikeyvalue1") < 0 &&
    out.value.text.indexOf("API_KEY: [REDACTED]") >= 0 &&
    out.value.text.indexOf("abc123") < 0 &&
    out.value.text.indexOf("secret=[REDACTED]") >= 0 &&
    out.value.text.indexOf("api-key: [REDACTED]") >= 0 &&
    out.value.text.indexOf("api_key=[REDACTED]") >= 0 &&
    out.value.text.indexOf("token=[REDACTED]") >= 0 &&
    out.value.text.indexOf("token=xyz") < 0 &&
    out.logs[0].length < 9000 &&
    out.logs[0].indexOf("[truncated by shape/truncate-8kb") >= 0 &&
    out.logs[1].indexOf("gho_abcdefghijklmnop") < 0 &&
    out.logs[1].indexOf("gho_[REDACTED]") >= 0 &&
    out.logs[1].indexOf("sk_live_12345678token") < 0 &&
    out.logs[1].indexOf("sk_live_[REDACTED]") >= 0 &&
    out.stats.duration_ms === 3 &&
    out.stats.tool_calls === 2
  );
}
