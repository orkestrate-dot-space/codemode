// Declared admission test for discover/ts-compact. Invoked with null
// input and mock effects at submit time; passes its own fake
// `catalog` effect so it does not depend on mock handler results.
import discover from "discover";

export default async function test(input, effects) {
  const fakeEffects = {
    catalog: async function (request) {
      return [
        {
          name: "github/list_issues",
          description: "List repo issues",
          input_schema: {
            type: "object",
            properties: {
              repo: { type: "string" },
            },
            required: ["repo"],
          },
          read_only: true,
        },
        {
          name: "math_add",
          description: "Add two numbers",
          input_schema: {
            type: "object",
            properties: {
              a: { type: "number" },
              b: { type: "number" },
            },
            required: ["a", "b"],
          },
          read_only: true,
        },
      ];
    },
  };
  const out = await discover({ query: "" }, fakeEffects);
  return (
    out.tools.length === 2 &&
    out.tools[0].name === "github/list_issues" &&
    out.tools[0].description.indexOf(
      "mcp.github.list_issues(args: { repo: string }): Promise<unknown>;"
    ) === 0 &&
    out.tools[1].name === "math_add" &&
    out.tools[1].read_only === true &&
    out.tools[1].description.indexOf(
      'tools.call("math_add", args: { a: number; b: number }): Promise<unknown>;'
    ) === 0 &&
    out.tools[1].description.indexOf("Add two numbers") >= 0
  );
}
