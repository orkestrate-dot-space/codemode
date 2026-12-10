// Declared admission test for lint/no-while-true. Exercises the
// declared `lint` sub-slot directly and through the extended
// `execute` layer: `while (true)` (either spacing) must be
// rejected by lint with zeroed stats — proof `run_script` never
// ran (the base path reports wall-time after ~2s instead).
import execute from "execute";
import lint from "lint";

export default async function test(input, effects) {
  const spaced = await lint({ code: "while (true) {}" });
  const tight = await lint({ code: "while(true){}" });
  const good = await lint({ code: "return 1;" });
  if (spaced.allowed !== false || tight.allowed !== false || good.allowed !== true) {
    return false;
  }
  const result = await execute({ code: "while (true) {}" }, effects);
  return (
    result.ok === false &&
    typeof result.error === "string" &&
    result.error.indexOf("while (true)") >= 0 &&
    result.error.indexOf("not run") >= 0 &&
    result.stats.tool_calls === 0 &&
    result.stats.duration_ms === 0
  );
}
