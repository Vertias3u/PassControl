// Owner decision 2026-11-24 (round 4, Gemini 1): a passport proof names the gateway it was
// made for. Without that, a hostile gateway that collected a proof could replay it on
// another instance (Cloud) for its own account id.
import { afterEach, describe, expect, it, vi } from "vitest";
import { ed25519 } from "@noble/curves/ed25519";
import { pqPassport } from "./support/pq-fake-gateway.mjs";
import { passportProofMessage, passportProofProblem, verifyPassportProof } from "@/lib/auth/passport-proof";
import { signPassportProof } from "@/cli/passport-proof.mjs";

const priv = new Uint8Array(32).fill(5);
const { passportId: KEY, passportSecret } = pqPassport();
const USER = "00000000-0000-4000-8000-0000000000aa";
const CLOUD = "https://passcontrol.example";
const HOSTILE = "https://gateway.attacker.example";
afterEach(() => vi.unstubAllEnvs());

describe("a passport proof is bound to one gateway", () => {
  it("the message names the gateway", () => {
    expect(new TextDecoder().decode(passportProofMessage(USER, KEY, CLOUD))).toBe(`passcontrol:passport-proof:v2\n${CLOUD}\n${USER}\n${KEY}`);
  });
  it("a proof made for one gateway is refused by another", () => {
    const forHostile = signPassportProof(USER, KEY, passportSecret, HOSTILE);
    expect(verifyPassportProof(USER, KEY, forHostile, HOSTILE)).toBe(true);
    expect(verifyPassportProof(USER, KEY, forHostile, CLOUD)).toBe(false);
  });
  it("the server checks against its own configured address, never one the caller names", () => {
    vi.stubEnv("PASSCONTROL_ISSUER", CLOUD);
    expect(passportProofProblem(USER, KEY, signPassportProof(USER, KEY, passportSecret, CLOUD))).toBeNull();
    expect(passportProofProblem(USER, KEY, signPassportProof(USER, KEY, passportSecret, HOSTILE))).toBe("passport_proof_invalid");
  });
  it("an old unbound (v1) proof is refused", () => {
    vi.stubEnv("PASSCONTROL_ISSUER", CLOUD);
    const v1 = Buffer.from(ed25519.sign(new TextEncoder().encode(`passcontrol:passport-proof:v1\n${USER}\n${KEY}`), priv)).toString("base64url");
    expect(passportProofProblem(USER, KEY, v1)).toBe("passport_proof_invalid");
  });
  it("a server without a configured address accepts no proof", () => {
    vi.stubEnv("PASSCONTROL_ISSUER", "");
    expect(passportProofProblem(USER, KEY, signPassportProof(USER, KEY, passportSecret, CLOUD))).toBe("passport_audience_unset");
  });
  // Codex review: the setup problem is named first, even when no proof was sent.
  it("a server without a configured address says so before asking for a proof", () => {
    vi.stubEnv("PASSCONTROL_ISSUER", "");
    for (const missing of [undefined, null, ""]) expect(passportProofProblem(USER, KEY, missing)).toBe("passport_audience_unset");
  });
  it("the CLI refuses to sign without a gateway address", () => {
    expect(() => signPassportProof(USER, KEY, passportSecret, undefined as never)).toThrow();
    expect(() => signPassportProof(USER, KEY, passportSecret, "not a url")).toThrow();
  });
  it("the CLI binds the origin, not a path", () => {
    expect(verifyPassportProof(USER, KEY, signPassportProof(USER, KEY, passportSecret, `${CLOUD}/api/control/v1`), CLOUD)).toBe(true);
  });
});
