export const passCases = [
  { artifact: "both", name: "valid", ok: true },
  { artifact: "both", name: "expired pass", ok: false },
  { artifact: "both", name: "revoked before creation", ok: false },
  { artifact: "both", name: "revoked after creation", ok: true },
  { artifact: "both", name: "pass from another passport", ok: false },
  { artifact: "both", name: "wrong pass ID", ok: false },
  { artifact: "request", name: "missing padding", ok: false },
  { artifact: "both", name: "excess padding", ok: false },
  { artifact: "both", name: "oversized artifact", ok: false },
  { artifact: "chain", name: "link outlives signing pass", ok: false },
  { artifact: "chain", name: "mixed legacy and PQ links", ok: false },
  { artifact: "chain", name: "expired link", ok: false },
  { artifact: "request", name: "oversized pass directory response", ok: false },
  { artifact: "request", name: "revocation document unavailable", ok: false },
  { artifact: "request", name: "signed pass revocation", ok: false },
  { artifact: "request", name: "signed passport revocation", ok: false },
  { artifact: "request", name: "stale signed revocations", ok: false },
] as const;

export function caseRevocation(name: string, created: number): number | null {
  if (name === "revoked before creation") return created - 1;
  if (name === "revoked after creation") return created + 1;
  return null;
}
