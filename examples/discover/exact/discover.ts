import type { Handler } from "@orkestrate/clay/guest";
import previous from "clay:prev";
import narrow from "narrow";

type Search = Handler<{ query: string }, { tools: { name: string }[] }>;
const discover: Search = async input => {
  const result = await previous(input);
  return { tools: narrow(input.query, result.tools) };
};
export default discover;
