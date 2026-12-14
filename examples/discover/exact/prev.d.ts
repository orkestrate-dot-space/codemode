declare module "clay:prev" {
  const search: (input: { query: string }) => Promise<{ tools: { name: string }[] }>;
  export default search;
}
