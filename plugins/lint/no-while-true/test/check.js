// Declared admission test for lint/no-while-true. Exercises the
// declared `lint` sub-slot directly and through the extended
// `execute` layer: `while (true)` (either spacing) must be
// rejected by lint with zeroed stats — proof `run_script` never
// ran (the base path reports wall-time after ~2s instead).
// `while (true)` inside a string literal or a comment is allowed.
import execute from "execute";
import lint from "lint";

export default async function test(input, effects) {
  const spaced = await lint({ code: "while (true) {}" });
  const tight = await lint({ code: "while(true){}" });
  const good = await lint({ code: "return 1;" });
  if (spaced.allowed !== false || tight.allowed !== false || good.allowed !== true) {
    return false;
  }
  if (
    spaced.reason.indexOf(
      "rewrite with a bounded loop (for / while (cond)) instead of 'while (true)' (the script was not run)"
    ) < 0 ||
    spaced.reason.indexOf("explicit break") >= 0
  ) {
    return false;
  }
  // String/comment bypasses: these mention `while (true)` but must
  // not false-positive (stripCommentsAndStrings removes them).
  const inSingleQuotes = await lint({ code: "return 'while (true)';" });
  const inDoubleQuotes = await lint({ code: 'return "while (true)";' });
  const inTemplate = await lint({ code: "return `while (true)`;" });
  const inLineComment = await lint({ code: "// while (true)\nreturn 1;" });
  const inBlockComment = await lint({ code: "/* while (true) */ return 1;" });
  const realAfterString = await lint({
    code: "return 'while (true)'; while (true) {}",
  });
  if (
    inSingleQuotes.allowed !== true ||
    inDoubleQuotes.allowed !== true ||
    inTemplate.allowed !== true ||
    inLineComment.allowed !== true ||
    inBlockComment.allowed !== true ||
    realAfterString.allowed !== false
  ) {
    return false;
  }
  const result = await execute({ code: "while (true) {}" }, effects);
  return (
    result.ok === false &&
    typeof result.error === "string" &&
    result.error.indexOf("while (true)") >= 0 &&
    result.error.indexOf(
      "rewrite with a bounded loop (for / while (cond)) instead of 'while (true)' (the script was not run)"
    ) >= 0 &&
    result.error.indexOf("explicit break") < 0 &&
    result.error.indexOf("not run") >= 0 &&
    result.stats.tool_calls === 0 &&
    result.stats.duration_ms === 0
  );
}
