// shape/truncate-8kb: an `extends` layer on the grants-empty
// `shape` slot (grants: none — it cannot call any effect itself).
//
// Runs the previous layer (`clay:prev`, the base shape module)
// first, then post-processes the ScriptResult envelope:
//   - every string in `value` (recursively), every log line, and
//     the error string has secret-like tokens scrubbed
//     (sk-..., gho_.../ghp_..., Bearer ...), and
//   - strings longer than 8192 characters are truncated with an
//     explicit marker recording the original length.
// For ASCII text, characters and UTF-8 bytes coincide, which is
// the demo case this starter targets.

import prev from "clay:prev";

const LIMIT = 8192;

function scrubSecrets(text) {
  return String(text)
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "sk-[REDACTED]")
    .replace(/\bsk_live_[A-Za-z0-9_]{8,}/g, "sk_live_[REDACTED]")
    .replace(/\bsk_test_[A-Za-z0-9_]{8,}/g, "sk_test_[REDACTED]")
    .replace(/\bgho_[A-Za-z0-9_]{8,}/g, "gho_[REDACTED]")
    .replace(/\bghp_[A-Za-z0-9_]{8,}/g, "ghp_[REDACTED]")
    .replace(/\bAKIA[0-9A-Z]{16}/g, "AKIA[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=:-]{8,}/gi, "Bearer [REDACTED]")
    .replace(
      /\b(secret|password|api[-_]?key|token)(\s*[:=]\s*)[^\s,'";}{]{3,}/gi,
      "$1$2[REDACTED]"
    );
}

function truncateText(text) {
  const scrubbed = scrubSecrets(text);
  if (scrubbed.length <= LIMIT) {
    return scrubbed;
  }
  return (
    scrubbed.slice(0, LIMIT) +
    "\n[truncated by shape/truncate-8kb: " + scrubbed.length +
    " chars -> " + LIMIT + " chars]"
  );
}

function scrubValue(value) {
  if (typeof value === "string") {
    return truncateText(value);
  }
  if (Array.isArray(value)) {
    return value.map(scrubValue);
  }
  if (value && typeof value === "object") {
    const out = {};
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i += 1) {
      out[keys[i]] = scrubValue(value[keys[i]]);
    }
    return out;
  }
  return value;
}

export default async function main(input, effects) {
  const result = await prev(input);
  const safe = result && typeof result === "object" ? result : {};
  const stats = safe.stats && typeof safe.stats === "object" ? safe.stats : {};
  return {
    ok: Boolean(safe.ok),
    value: scrubValue(safe.value === undefined ? null : safe.value),
    logs: (Array.isArray(safe.logs) ? safe.logs : []).map(function (line) {
      return truncateText(String(line));
    }),
    error: safe.error === undefined || safe.error === null
      ? null
      : truncateText(String(safe.error)),
    stats: {
      duration_ms: typeof stats.duration_ms === "number" ? stats.duration_ms : 0,
      tool_calls: typeof stats.tool_calls === "number" ? stats.tool_calls : 0,
    },
  };
}
