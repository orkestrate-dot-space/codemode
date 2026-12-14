// If the caller already knows the exact ID, avoid sending unrelated
// descriptors that happen to contain it. Preserve ordinary partial search.
export default function narrow<T extends { name: string }>(query: string, tools: T[]): T[] {
  if (!Array.isArray(tools)) return [];
  const exact = tools.filter(tool => tool.name === query.trim());
  return exact.length ? exact : tools;
}
