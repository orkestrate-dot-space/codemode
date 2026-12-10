// Declared admission test for discover/ts-compact. Invoked with null
// input and mock effects at submit time; passes its own fake
// `catalog` effect so it does not depend on mock handler results.
import discover from "discover";

export default async function test(input, effects) {
  const fakeEffects = {
    catalog: async function (request) {
      return [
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
  const out = await discover({ query: "math" }, fakeEffects);
  return (
    out.tools.length === 1 &&
    out.tools[0].name === "math_add" &&
    out.tools[0].read_only === true &&
    out.tools[0].description.indexOf(
      "declare function math_add(args: { a: number; b: number }): unknown;"
    ) === 0 &&
    out.tools[0].description.indexOf("Add two numbers") >= 0
  );
}
