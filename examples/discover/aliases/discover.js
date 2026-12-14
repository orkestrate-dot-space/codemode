import previous from "clay:prev";
import fallback from "alias-fallback";

export default function discover(input) {
  return fallback(input, previous);
}
