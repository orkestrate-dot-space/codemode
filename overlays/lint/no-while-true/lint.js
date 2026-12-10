// Initial module of the declared `lint` sub-slot (grants: none).
// Pure verdict function: {code} -> {allowed, reason}. It imports
// nothing and calls no effects, matching its empty capability set.

export default function lint(input, effects) {
  const code = input && typeof input.code === "string" ? input.code : "";
  if (/\bwhile\s*\(\s*true\s*\)/.test(code)) {
    return {
      allowed: false,
      reason:
        "lint/no-while-true: infinite loop 'while (true)' is not allowed; " +
        "rewrite with a bounded loop or an explicit break condition " +
        "(the script was not run)",
    };
  }
  return { allowed: true, reason: null };
}
