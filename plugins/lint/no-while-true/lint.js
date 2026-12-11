// Initial module of the declared `lint` sub-slot (grants: none).
// Pure verdict function: {code} -> {allowed, reason}. It imports
// nothing and calls no effects, matching its empty capability set.
//
// Comments (`//...`, `/*...*/`) and string literals ('...', "...",
// `...`) are stripped before testing, so `"while (true)"` inside a
// string or comment does not false-positive.

function stripCommentsAndStrings(code) {
  let out = "";
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    const next = code[i + 1];
    if (ch === "/" && next === "/") {
      out += " ";
      i += 2;
      while (i < code.length && code[i] !== "\n") {
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += " ";
      i += 2;
      while (i < code.length && !(code[i] === "*" && code[i + 1] === "/")) {
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += " ";
      i += 1;
      while (i < code.length) {
        if (code[i] === "\\") {
          i += 2;
          continue;
        }
        if (code[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export default function lint(input, effects) {
  const code = input && typeof input.code === "string" ? input.code : "";
  const stripped = stripCommentsAndStrings(code);
  if (/\bwhile\s*\(\s*true\s*\)/.test(stripped)) {
    return {
      allowed: false,
      reason:
        "lint/no-while-true: infinite loop 'while (true)' is not allowed; " +
        "rewrite with a bounded loop (for / while (cond)) instead of 'while (true)' " +
        "(the script was not run)",
    };
  }
  return { allowed: true, reason: null };
}
