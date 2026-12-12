import { sha256 } from "@noble/hashes/sha256";

const encoder = new TextEncoder();

/** RFC 7638 thumbprint of the required OKP members in lexicographic order. */
export function ed25519JwkThumbprint(x, { legacyUnescapedX = false } = {}) {
  // Both spellings agree for base64url. Preserve the server wrapper's historical
  // interpolation for callers that supply a string outside that alphabet.
  const jwk = legacyUnescapedX
    ? `{"crv":"Ed25519","kty":"OKP","x":"${x}"}`
    : JSON.stringify({ crv: "Ed25519", kty: "OKP", x });
  const bytes = sha256(encoder.encode(jwk));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
