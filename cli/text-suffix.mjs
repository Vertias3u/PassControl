/** Index of the first trailing character from a fixed set of delimiters. */
export function suffixStart(value, delimiters) {
  let end = value.length;
  while (end > 0 && delimiters.includes(value[end - 1])) end--;
  return end;
}

export function stripTrailingSlashes(value) {
  return value.slice(0, suffixStart(value, "/"));
}
