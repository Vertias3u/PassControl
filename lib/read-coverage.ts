/** Exact PostgREST counts are computed before the response row cap/limit.
 * Missing counts cannot prove completeness. For an intentionally bounded list,
 * prove the requested suffix was read, not that the entire history was loaded.
 */
export function readCoverageComplete(rows: unknown, count: number | null | undefined, limit = Infinity): boolean {
  return Array.isArray(rows) && typeof count === "number" && Number.isSafeInteger(count) && count >= 0 &&
    rows.length === Math.min(count, limit);
}

export const INCOMPLETE_COVERAGE = {
  code: "incomplete_coverage",
  message: "The complete requested set could not be read.",
  details: "No coverage claim can be made over this response.",
  hint: "Check the API row cap or retry the read.",
};
