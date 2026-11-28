import { sha256 } from "@noble/hashes/sha256";

/** Additive public identity contract, independent of the package release. */
export const PUBLIC_API_META = {
  apiVersion: "v1",
  notPermission: "A valid passport is not permission; the receiving service decides.",
} as const;

/** Strong validator over the exact public bytes, including signed timestamps. */
export function publicDocumentEtag(body: string): string {
  return `"${Array.from(sha256(new TextEncoder().encode(body)), (b) => b.toString(16).padStart(2, "0")).join("")}"`;
}
