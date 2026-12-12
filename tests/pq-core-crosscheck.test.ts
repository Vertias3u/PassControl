import { createPublicKey, generateKeyPairSync, sign as opensslSign, verify as opensslVerify } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { expect, it } from "vitest";
import { ALGS, decodeSpki, deriveKeyPair, encodeSpki, sign, verifySignature } from "@/lib/crypto/pq";

it.skipIf(Number(process.versions.node.split(".")[0]) < 26 || process.env.PQ_CROSSCHECK === "off")("cross-checks both PQ algorithms and SPKI with OpenSSL", () => {
  const message = Buffer.from("PassControl PQ interoperability");
  for (const [alg, nodeAlg] of [["ML-DSA-44", "ml-dsa-44"], ["SLH-DSA-SHA2-128s", "slh-dsa-sha2-128s"]] as const) {
    const ours = deriveKeyPair(alg, new Uint8Array(ALGS[alg].seedBytes).fill(17));
    const der = Buffer.from(encodeSpki(ours));
    const imported = createPublicKey({ key: der, format: "der", type: "spki" });
    expect(imported.asymmetricKeyType).toBe(nodeAlg);
    expect(imported.export({ format: "der", type: "spki" })).toEqual(der);
    expect(decodeSpki(der)).toEqual({ alg, publicKey: ours.publicKey });
    expect(opensslVerify(null, message, imported, sign(alg, ours, message))).toBe(true);

    // The repo's Node types predate the Node 26 SLH-DSA overload.
    const generatePqKeyPair = generateKeyPairSync as (type: string) => {
      publicKey: KeyObject;
      privateKey: KeyObject;
    };
    const { publicKey, privateKey } = generatePqKeyPair(nodeAlg);
    const exported = publicKey.export({ format: "der", type: "spki" });
    const decoded = decodeSpki(exported)!;
    expect(decoded.alg).toBe(alg);
    expect(Buffer.from(encodeSpki(decoded))).toEqual(exported);
    expect(verifySignature(alg, decoded, message, opensslSign(null, message, privateKey))).toBe(true);
  }
}, 30_000);
