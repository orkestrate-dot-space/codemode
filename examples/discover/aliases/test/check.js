import fallback from "alias-fallback";

export default async function check() {
  const search = async ({ query }) => ({
    tools: ["kv_put", "sum"].includes(query) ? [{ name: query }] : [],
  });
  const save = await fallback({ query: " SAVE " }, search);
  const sum = await fallback({ query: "sum" }, search);
  const missing = await fallback({ query: "unknown" }, search);
  return save.tools[0].name === "kv_put" && sum.tools[0].name === "sum"
    && missing.tools.length === 0;
}
