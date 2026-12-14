// Preserve real matches and the previous layer's output format.
const aliases = new Map([["save", "kv_put"], ["sum", "math_add"]]);

export default async function fallback(input, search) {
  const original = await search(input);
  const alias = aliases.get(input.query.trim().toLowerCase());
  return original.tools.length || !alias ? original : search({ query: alias });
}
