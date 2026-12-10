// lint/no-while-true: an `extends` layer on `execute` that also
// declares a brand-new grants-empty `lint` sub-slot (see
// lint.js). The linter runs BEFORE `clay:prev` (the base execute
// layer, which owns the run_script effect): a rejected script
// returns a shaped ScriptResult with zeroed stats without ever
// spinning up the guest isolate.

import lint from "clay:slot/lint";
import prev from "clay:prev";

export default async function main(input, effects) {
  const code = input && typeof input.code === "string" ? input.code : "";
  const verdict = await lint({ code: code });
  if (!verdict.allowed) {
    return {
      ok: false,
      value: null,
      logs: [],
      error: verdict.reason || "lint/no-while-true: script rejected by lint (not run)",
      stats: { duration_ms: 0, tool_calls: 0 },
    };
  }
  return await prev(input);
}
