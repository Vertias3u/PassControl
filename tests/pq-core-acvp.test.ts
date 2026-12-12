import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as sha2 from "@noble/hashes/sha2";
import * as sha3 from "@noble/hashes/sha3";
import { deriveKeyPair, pqPrimitiveFor, verifySignature } from "../cli/pq-core.mjs";
import type { PqAlg } from "../cli/pq-core.mjs";

type Vector = {
  tcId: number;
  seed: string; skSeed: string; skPrf: string; pkSeed: string;
  sk: string; pk: string; message: string; mu: string; signature: string;
  context: string; hashAlg: keyof typeof hashes;
  rnd: string; additionalRandomness: string; testPassed: boolean;
};
type Group = {
  tgId: number; parameterSet: PqAlg; deterministic: boolean;
  signatureInterface: "internal" | "external"; preHash: "pure" | "preHash";
  externalMu?: boolean; tests: Vector[];
};

const hex = (value: string) => Buffer.from(value, "hex");
const hashes = {
  "SHA2-224": [sha2.sha224, 4], "SHA2-256": [sha2.sha256, 1],
  "SHA2-384": [sha2.sha384, 2], "SHA2-512": [sha2.sha512, 3],
  "SHA2-512/224": [sha2.sha512_224, 5], "SHA2-512/256": [sha2.sha512_256, 6],
  "SHA3-224": [sha3.sha3_224, 7], "SHA3-256": [sha3.sha3_256, 8],
  "SHA3-384": [sha3.sha3_384, 9], "SHA3-512": [sha3.sha3_512, 10],
  "SHAKE-128": [sha3.shake128, 11], "SHAKE-256": [sha3.shake256, 12],
} as const;

function prehashInput(name: keyof typeof hashes, message: Uint8Array, context: Uint8Array) {
  const [hash, arc] = hashes[name];
  // Format M' as specified in FIPS 204/205. The ACVP set also covers SHA-224
  // and SHA-512/224, which Noble's public prehash wrapper refuses at 128 bits.
  const hashOid = Buffer.of(0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, arc);
  const digest = name === "SHAKE-128" ? sha3.shake128(message, { dkLen: 32 })
    : name === "SHAKE-256" ? sha3.shake256(message, { dkLen: 64 })
    : hash(message);
  return Buffer.concat([Buffer.of(1, context.length), context, hashOid, digest]);
}

function signatureCase(group: Group, vector: Vector) {
  const primitive = pqPrimitiveFor(group.parameterSet);
  if (group.signatureInterface === "internal") {
    return {
      signer: primitive.internal,
      message: hex(group.externalMu ? vector.mu : vector.message),
      options: group.externalMu ? { externalMu: true } : {},
    };
  }
  const message = hex(vector.message);
  const context = hex(vector.context);
  if (group.preHash === "preHash") {
    return { signer: primitive.internal, message: prehashInput(vector.hashAlg, message, context), options: {} };
  }
  return { signer: primitive, message, options: { context } };
}

function load(directory: string, file: string): Group[] {
  return JSON.parse(readFileSync(new URL(`./fixtures/acvp/${directory}/${file}.json`, import.meta.url), "utf8")).testGroups;
}

describe("PQ core NIST ACVP", () => {
  for (const [family, fips] of [["ML-DSA", "FIPS204"], ["SLH-DSA", "FIPS205"]]) {
    for (const mode of ["keyGen", "sigGen", "sigVer"]) {
      const directory = `${family}-${mode}-${fips}`;
      const expected = new Map(load(directory, "expectedResults").flatMap(
        (group) => group.tests.map((vector) => [`${group.tgId}/${vector.tcId}`, vector]),
      ));
      const cases = load(directory, "prompt").flatMap((group) => group.tests.map((vector) => ({
        group, vector, id: `${group.tgId}/${vector.tcId}`,
      })));
      expect(cases.map(({ id }) => id).sort()).toEqual([...expected.keys()].sort());

      it.each(cases)(`${directory} $id`, ({ group, vector, id }) => {
        const answer = expected.get(id)!;
        if (mode === "keyGen") {
          const seed = vector.seed ? hex(vector.seed) : Buffer.concat([hex(vector.skSeed), hex(vector.skPrf), hex(vector.pkSeed)]);
          const pair = deriveKeyPair(group.parameterSet, seed);
          expect(Buffer.from(pair.publicKey)).toEqual(hex(answer.pk));
          expect(Buffer.from(pair.secretKey)).toEqual(hex(answer.sk));
        } else {
          const { signer, message, options } = signatureCase(group, vector);
          if (mode === "sigGen") {
            const extraEntropy = group.deterministic ? false : hex(vector.rnd ?? vector.additionalRandomness);
            expect(Buffer.from(signer.sign(message, hex(vector.sk), { ...options, extraEntropy }))).toEqual(hex(answer.signature));
          } else {
            const signature = hex(vector.signature);
            const publicKey = hex(vector.pk);
            expect(signer.verify(signature, message, publicKey, options)).toBe(answer.testPassed);
            if (group.signatureInterface === "external" && group.preHash === "pure" && vector.context === "") {
              const alg = group.parameterSet;
              expect(verifySignature(alg, { alg, publicKey }, message, signature)).toBe(answer.testPassed);
            }
          }
        }
      });
    }
  }
});
