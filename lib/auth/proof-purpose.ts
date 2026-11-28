// Which passport door a signed proof is for (cloud review 2026-11-03, CP5).
//
// /api/auth/challenge, /api/auth/delegated and /api/auth/agent-token all take the
// same signed {passport_id, ts, nonce}. Until this, a proof good at one was good at
// all three, so a relay that saw a body meant for one door could spend it at
// another: an agent-token body taken to the challenge mints a VISA, a credential
// with the agent's scope and budget, from a proof the agent signed to talk to a
// counterparty.
//
// The signature covers the payload bytes, so a field inside them cannot be
// stripped or changed in transit. Two rules, both read from the signed payload:
//   - `purpose`, when present, must name THIS door. Clients from this release on
//     sign it; a proof without one (every older client) is judged by the next rule.
//   - `aud` is the agent-token door's own field, which it requires. A payload
//     carrying it is an agent-token proof whatever else it says, so the visa doors
//     refuse it. That closes the relay above for every client, old or new.
// Older clients can still present a purpose-less proof at challenge or delegated.
// Both doors spend it in ONE shared legacy nonce namespace, using the canonical
// signing key (the leaf at delegated), so it can only mint once across them.
// Explicit purposes keep separate nonce namespaces. Agent-token retains its own
// namespace even for older clients: its required aud is refused at both visa doors.
export type ProofPurpose = "challenge" | "delegated" | "agent-token";

/** True when this signed payload was not made for `door`. */
export function wrongProofPurpose(payload: Record<string, unknown>, door: ProofPurpose): boolean {
  if ("purpose" in payload && payload.purpose !== door) return true;
  if (door !== "agent-token" && "aud" in payload) return true;
  return false;
}

export type ProofNoncePurpose = ProofPurpose | "legacy";

/** Call after wrongProofPurpose: legacy visa proofs share one replay claim. */
export function proofNoncePurpose(payload: Record<string, unknown>, door: ProofPurpose): ProofNoncePurpose {
  return door !== "agent-token" && !("purpose" in payload) ? "legacy" : door;
}
