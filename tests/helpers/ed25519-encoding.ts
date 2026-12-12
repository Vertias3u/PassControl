const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export function withNonzeroTrailingBits(segment: string): string {
  if (segment.length % 4 !== 2 && segment.length % 4 !== 3) {
    throw new Error("Fixture must have unused base64url bits");
  }
  const last = alphabet.indexOf(segment.slice(-1));
  return segment.slice(0, -1) + alphabet[last | 1];
}

export const signatureSpellings = [
  ["padding", (s: string) => s + "=="],
  ["whitespace", (s: string) => "    " + s],
  ["nonzero trailing bits", withNonzeroTrailingBits],
  ["wrong byte length", (s: string) => s.slice(0, -2)],
] as const;

type AgentWireFields = { payload: string; signature: string };

export function agentWireFixture(
  claims: Record<string, unknown>,
  sign: (payload: Uint8Array) => Uint8Array,
): AgentWireFields {
  // The repeated ASCII characters produce both "/" and "+" at any byte alignment.
  const json = JSON.stringify({ ...claims, fixture: "??????>>>>>>" });
  let bytes = Buffer.from(json);
  bytes = Buffer.concat([bytes, Buffer.alloc((4 - bytes.length % 3) % 3, 32)]);
  // Keep the payload at one byte past a block, with unused trailing bits.
  const spaces = Buffer.from("   ");
  for (let attempt = 0; attempt < 32; attempt++) {
    const signature = Buffer.from(sign(bytes)).toString("base64url");
    if (/[-_].*[-_]/.test(signature)) return { payload: bytes.toString("base64url"), signature };
    bytes = Buffer.concat([bytes, spaces]);
  }
  throw new Error("Could not produce a fixture signature with two URL-safe characters");
}

const toStandard = (value: string) => value.replace(/-/g, "+").replace(/_/g, "/");
const pad = (value: string) => value + "=".repeat((4 - value.length % 4) % 4);

export const agentWireSpellings = [
  ["URL-safe unpadded", (value: string) => value],
  ["URL-safe padded", pad],
  ["standard unpadded", toStandard],
  ["standard padded", (value: string) => pad(toStandard(value))],
] as const;

export function spellAgentWire(body: AgentWireFields, encode: (value: string) => string): AgentWireFields {
  return { payload: encode(body.payload), signature: encode(body.signature) };
}

export const malformedAgentWireSpellings = [
  ["nonzero trailing bits", withNonzeroTrailingBits],
  ["a space", (value: string) => value.slice(0, 1) + " " + value.slice(1)],
  ["partial padding", (value: string) => value + "="],
  ["excess padding", (value: string) => value + "==="],
  ["mixed alphabets", (value: string) => value.replace(/[-_]/, toStandard)],
  ["empty input", () => ""],
] as const;

export const malformedAgentWireSignatures = [
  ...malformedAgentWireSpellings,
  ["63 bytes", (value: string) => value.slice(0, -2)],
] as const;


// ML-DSA-44 signatures need one padding character, so a misplaced pad is
// the malformed analogue of a partially padded Ed25519 signature.
export const malformedMlDsaWireSignatures = malformedAgentWireSignatures.map(([label, encode]) =>
  label === "partial padding" ? ["misplaced padding", (value: string) => value + "=A"] as const :
  label === "63 bytes" ? ["wrong byte length", encode] as const : [label, encode] as const
);
