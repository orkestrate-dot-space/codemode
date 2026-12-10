// policy/retry-idempotent: an `extends` layer on the `policy`
// slot, designed to stack on top of policy/read-only:
//
//   base policy -> policy/read-only -> policy/retry-idempotent
//
// Transient failures (the flaky_ping demo error, timeouts,
// temporary unavailability, resets) on idempotent tools are
// retried through `clay:prev` up to 3 total attempts. Everything
// else — non-idempotent tools, non-transient errors, and blocks
// raised by layers below (read-only's self-correcting error does
// not match the transient pattern and mutating tools are not in
// the idempotent set) — propagates immediately.

import prev from "clay:prev";

const MAX_ATTEMPTS = 3;
const IDEMPOTENT_TOOLS = {
  flaky_ping: true,
  kv_get: true,
  math_add: true,
  echo_secret: true,
};

function isIdempotentTool(tool) {
  return (
    IDEMPOTENT_TOOLS[tool] === true ||
    tool.slice(-4) === "_get" ||
    tool.slice(-5) === "_ping"
  );
}

function isTransientError(error) {
  const text = (error && error.message ? String(error.message) : String(error)).toLowerCase();
  return (
    text.indexOf("transient") >= 0 ||
    text.indexOf("timed out") >= 0 ||
    text.indexOf("timeout") >= 0 ||
    text.indexOf("wall-time") >= 0 ||
    text.indexOf("temporar") >= 0 ||
    text.indexOf("unavailable") >= 0 ||
    text.indexOf("try again") >= 0 ||
    text.indexOf("econnreset") >= 0 ||
    text.indexOf("reset") >= 0 ||
    text.indexOf("overloaded") >= 0 ||
    text.indexOf("rate limit") >= 0
  );
}

export default async function main(input, effects) {
  const tool = input && typeof input.tool === "string" ? input.tool : "";
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      return await prev(input);
    } catch (e) {
      if (
        attempt >= MAX_ATTEMPTS ||
        !isIdempotentTool(tool) ||
        !isTransientError(e)
      ) {
        throw e;
      }
    }
  }
  // Unreachable: the loop either returns or throws.
  throw new Error("policy/retry-idempotent: retry loop exited without a result");
}
