import { createHash } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519";
import { beforeAll, describe, expect, it } from "vitest";
import {
  ALGS, budgetFor, acceptInstanceKey, certifyInstanceKey, createPassCertificate, decodeSpki, deriveKeyPair,
  encodeSpki, formatPassportId, jwkToPublicKey, jwkThumbprint, parsePassId, parsePassportId, passIdFor,
  passPop, publicKeyToJwk, sign, verifyInstanceCert, verifyPassCertificate, verifyPassPop, verifySignature,
} from "@/lib/crypto/pq";
import type { AkpJwk, OkpJwk, PassCertClaims } from "@/lib/crypto/pq";
import { createAnchor, verifyAnchor } from "../cli/pq-root.mjs";

const ML = "ML-DSA-44";
const SLH = "SLH-DSA-SHA2-128s";
const ED = "Ed25519";
const ISS = "https://gateway.example";
const NOW = 1_800_000_000;
const ROOT_SEED = new Uint8Array(48).fill(9);
const ROOT = deriveKeyPair(SLH, ROOT_SEED);
const PASS = deriveKeyPair(ML, new Uint8Array(32).fill(7));
const ED_SEED = new Uint8Array(32).fill(3);
const LEGACY = { alg: ED, publicKey: ed25519.getPublicKey(ED_SEED) } as const;
const MESSAGE = Buffer.from("dispatch");
const KEY = publicKeyToJwk(PASS) as AkpJwk<typeof ML>;
const SUB = formatPassportId(SLH, ROOT.publicKey);
const PID = passIdFor(KEY);
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const decode = (value: string) => JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const invalid = (reason: RegExp) => ({ ok: false, reason: expect.stringMatching(reason) });
const ROOT_JWK = publicKeyToJwk(ROOT) as AkpJwk<typeof SLH>;
const ROOT_PIN = jwkThumbprint(ROOT_JWK);
const OPTIONS = { iss: ISS, now: NOW };
const INSTANCE_OPTIONS = { rootThumbprint: ROOT_PIN, rootKey: ROOT_JWK, issuer: ISS, use: "instance", at: NOW } as const;
const INSTANCE_HEADER = { alg: SLH, typ: "passcontrol-instance-cert+jws", kid: ROOT_PIN };
const instanceClaims = (key: AkpJwk = KEY) => ({
  v: 1, iss: ISS, key, kid: jwkThumbprint(key), use: "instance", nbf: NOW, exp: NOW + 400 * 86400,
});
const encodeRaw = (json: string) => b64(Buffer.from(json));
const duplicateMember = (json: string, member: string, value: unknown) =>
  json.replace(/^\{/, `{${JSON.stringify(member)}:${JSON.stringify(value)},`);
const rootSignature = (input: string) => b64(sign(SLH, ROOT, Buffer.from(input)));
const signCompact = (h: string, p: string) => `${h}.${p}.${rootSignature(`${h}.${p}`)}`;

describe("PQ core dispatch and encodings", () => {
  it("pins public, signature and seed sizes", () => {
    expect(ALGS).toEqual({
      [ED]: { publicKeyBytes: 32, signatureBytes: 64, seedBytes: 32 },
      [ML]: { publicKeyBytes: 1312, signatureBytes: 2420, seedBytes: 32 },
      [SLH]: { publicKeyBytes: 32, signatureBytes: 7856, seedBytes: 48 },
    });
  });
  it("rejects unknown algorithms and legacy signing", () => {
    expect(() => sign("constructor", PASS, MESSAGE)).toThrow(/unknown signature algorithm/i);
    expect(() => verifySignature("EdDSA", LEGACY, MESSAGE, new Uint8Array(64))).toThrow(/unknown signature algorithm/i);
    expect(() => sign(ED, { alg: ED, secretKey: ED_SEED }, MESSAGE)).toThrow(/verify.only/i);
    expect(verifySignature(ED, LEGACY, MESSAGE, ed25519.sign(MESSAGE, ED_SEED))).toBe(true);
  });
  it("refuses wrong lengths and signing type mismatches", () => {
    expect(() => deriveKeyPair(SLH, new Uint8Array(32))).toThrow(/seed.*48 bytes/i);
    expect(() => sign(ML, { alg: ML, secretKey: new Uint8Array(32) }, MESSAGE)).toThrow(/secret key.*2560 bytes/i);
    expect(() => sign(ML, ROOT, MESSAGE)).toThrow(/secret key algorithm/i);
    const sig = sign(ML, PASS, MESSAGE);
    expect(verifySignature(ML, PASS, MESSAGE, sig.slice(1))).toBe(false);
    expect(verifySignature(ML, { alg: ML, publicKey: LEGACY.publicKey }, MESSAGE, sig)).toBe(false);
    expect(verifySignature(ML, ROOT, MESSAGE, sig)).toBe(false);
  });
  it("refuses an SLH signature with the signing key tagged as Ed25519", () => {
    expect(verifySignature(SLH, { alg: ED, publicKey: ROOT.publicKey }, MESSAGE, sign(SLH, ROOT, MESSAGE))).toBe(false);
  });
  it("refuses an Ed25519 signature with the signing key tagged as SLH", () => {
    expect(verifySignature(ED, { alg: SLH, publicKey: LEGACY.publicKey }, MESSAGE, ed25519.sign(MESSAGE, ED_SEED))).toBe(false);
  });
  it.each([
    ["identity", Uint8Array.of(1, ...new Uint8Array(31))],
    ["all zero", new Uint8Array(32)],
  ])("refuses the %s small-order Ed25519 key at all three boundaries", (_, publicKey) => {
    const key = { alg: ED, publicKey } as const;
    const signature = new Uint8Array(64);
    signature[0] = 1; // R is the identity and S is zero.
    expect.soft(verifySignature(ED, key, MESSAGE, signature)).toBe(false);
    expect.soft(parsePassportId(b64(publicKey))).toBeNull();
    expect.soft(jwkToPublicKey(publicKeyToJwk(key))).toBeNull();
  });
  it("refuses ZIP-215 aliases of small-order Ed25519 passport IDs", () => {
    const alias = new Uint8Array(32);
    alias[0] = 1;
    alias[31] = 0x80;
    expect(parsePassportId(b64(alias))).toBeNull();
  });
  it("refuses an Ed25519 JWK and passport ID that do not decode to a point", () => {
    const publicKey = new Uint8Array(32);
    publicKey[0] = 2;
    expect(() => ed25519.Point.fromHex(publicKey, false)).toThrow();
    expect(jwkToPublicKey({ kty: "OKP", crv: ED, x: b64(publicKey) })).toBeNull();
    expect(parsePassportId(b64(publicKey))).toBeNull();
  });
  it("binds the algorithm through canonical JWKs and RFC 7638 thumbprints", () => {
    for (const { alg, publicKey } of [LEGACY, ROOT, PASS]) {
      const key = publicKeyToJwk({ alg, publicKey });
      expect(jwkToPublicKey(key)).toEqual({ alg, publicKey });
      const json = key.kty === "AKP"
        ? JSON.stringify({ alg: key.alg, kty: key.kty, pub: key.pub })
        : JSON.stringify({ crv: key.crv, kty: key.kty, x: key.x });
      expect(jwkThumbprint({ ...key, kid: "ignored" })).toBe(createHash("sha256").update(json).digest("base64url"));
    }
    const okp = publicKeyToJwk(LEGACY) as OkpJwk;
    const malformed = [ROOT_JWK.pub + "=", ROOT_JWK.pub.slice(0, -1) + "B", ROOT_JWK.pub + "\n"];
    for (const pub of malformed) expect(jwkToPublicKey({ ...ROOT_JWK, pub })).toBeNull();
    expect(jwkToPublicKey({ ...okp, alg: SLH })).toBeNull();
    expect(jwkToPublicKey({ ...ROOT_JWK, alg: ED })).toBeNull();
    expect(jwkToPublicKey({ ...ROOT_JWK, alg: ML })).toBeNull();
  });
  it.each([ROOT, PASS])("decodes only canonical $alg SPKI with the prescribed OID and key length", ({ alg, publicKey }) => {
    const der = encodeSpki({ alg, publicKey });
    expect(decodeSpki(der)).toEqual({ alg, publicKey });
    const algorithmOffset = alg === SLH ? 2 : 4;
    const oidEnd = algorithmOffset + 13;
    const badOid = der.slice();
    badOid[oidEnd - 1] = 0xff;
    const badUnusedBits = der.slice();
    badUnusedBits[der.length - publicKey.length - 1] = 1;
    for (const bytes of [badOid, badUnusedBits, der.slice(0, -1), der.slice(1), Buffer.concat([der, Buffer.of(0)])]) {
      expect(decodeSpki(bytes)).toBeNull();
    }
  });
  it.each([ROOT, PASS])("refuses NULL parameters and overlong DER lengths in $alg SPKI", ({ alg, publicKey }) => {
    const der = encodeSpki({ alg, publicKey });
    const algorithmOffset = alg === SLH ? 2 : 4;
    const oidEnd = algorithmOffset + 13;
    const withNull = Buffer.concat([der.subarray(0, oidEnd), Buffer.of(0x05, 0x00), der.subarray(oidEnd)]);
    withNull[algorithmOffset - 1] = der[algorithmOffset - 1]! + 2;
    withNull[algorithmOffset + 1] = der[algorithmOffset + 1]! + 2;
    const overlong = alg === SLH
      ? Buffer.concat([Buffer.of(0x30, 0x81), der.subarray(1)])
      : Buffer.concat([Buffer.of(0x30, 0x83, 0), der.subarray(2)]);
    expect.soft(decodeSpki(withNull)).toBeNull();
    expect.soft(decodeSpki(overlong)).toBeNull();
  });
  it("parses disjoint, canonical passport and pass IDs", () => {
    const legacy = formatPassportId(ED, LEGACY.publicKey);
    expect(legacy).toHaveLength(43);
    expect(SUB).toHaveLength(48);
    expect(PID).toHaveLength(49);
    expect(parsePassportId(legacy)).toEqual(LEGACY);
    expect(parsePassportId(SUB)).toEqual({ alg: SLH, publicKey: ROOT.publicKey });
    expect(parsePassportId(PID)).toBeNull();
    expect(parsePassId(legacy)).toBeNull();
    expect(parsePassId(SUB)).toBeNull();
    expect(parsePassId(PID)).toBe(PID.slice(6));
    for (const id of [legacy, SUB, PID]) {
      const alias = id.slice(0, -1) + "B";
      expect(parsePassportId(alias)).toBeNull();
      expect(parsePassId(alias)).toBeNull();
      expect(parsePassportId(id + "\n")).toBeNull();
      expect(parsePassId(id + "\n")).toBeNull();
    }
    expect(() => formatPassportId(ML, PASS.publicKey)).toThrow(/passport algorithm/i);
  });
  it("keeps the approved size caps as inert data", () => {
    const caps = [
      ["challengeBody", 8192, 16384], ["agentTokenBody", 8192, 16384],
      ["delegatedBody", 24576, 49152], ["delegationLink", 8192, 16384],
      ["senderProof", 5120, null], ["requestSignatureHeader", 8192, null],
      ["passRegistrationBody", 32768, 32768], ["receiptReadback", 16384, 32768],
      ["endingReceipt", 32768, 32768], ["jwks", 262144, 262144],
      ["doorToken", 65536, 65536], ["sessionReceipts", 800, 300],
    ] as const;
    for (const [name, ml, slh] of caps) {
      expect(budgetFor(name, ML)).toBe(ml);
      expect(budgetFor(name, SLH)).toBe(slh);
    }
    expect(() => budgetFor("constructor", ML)).toThrow(/unknown size budget/i);
    expect(() => budgetFor("jwks", ED)).toThrow(/no PQ size budget/i);
  });
});

describe("PQ core certificates", () => {
  let certificate: string;
  let header: Record<string, unknown>;
  let claims: PassCertClaims;

  beforeAll(() => {
    certificate = createPassCertificate({ rootSeed: ROOT_SEED, iss: ISS, key: KEY, nbf: NOW, exp: NOW + 86400 });
    const [protectedHeader, payload] = certificate.split(".") as [string, string, string];
    header = decode(protectedHeader);
    claims = decode(payload);
  });

  function reframe(headerChange: object, claimChange: object, resign = false) {
    const h = encode({ ...header, ...headerChange });
    const p = encode({ ...claims, ...claimChange });
    return resign ? signCompact(h, p) : `${h}.${p}.${certificate.split(".")[2]}`;
  }

  it("creates the exact wire shape and independently checks the PoP signing input", () => {
    expect(header).toEqual({ alg: SLH, typ: "passcontrol-pass+jws", kid: SUB });
    expect(claims).toEqual({ v: 1, iss: ISS, sub: SUB, pid: PID, key: KEY, nbf: NOW, exp: NOW + 86400, purpose: "agent-pass" });
    expect(verifyPassCertificate(certificate, OPTIONS)).toEqual({ ok: true, claims });
    const pop = passPop(certificate, PASS);
    const input = Buffer.concat([Buffer.from("passcontrol-pass-pop\0"), createHash("sha256").update(certificate).digest()]);
    expect(verifySignature(ML, PASS, input, Buffer.from(pop, "base64url"))).toBe(true);
    expect.soft(verifyPassPop(certificate, pop, OPTIONS)).toEqual({ ok: true, claims });
    const malformed = certificate + ".";
    expect.soft(verifyPassPop(malformed, passPop(malformed, PASS), OPTIONS)).toEqual(invalid(/compact JWS/i));
    expect.soft(verifyPassPop(certificate, pop, { ...OPTIONS, now: claims.exp })).toEqual(invalid(/expired/i));
    expect.soft(verifyPassPop(certificate, pop + "=", OPTIONS)).toEqual(invalid(/proof of possession/i));
    const wrongKey = deriveKeyPair(ML, new Uint8Array(32).fill(8));
    expect.soft(verifyPassPop(certificate, passPop(certificate, wrongKey), OPTIONS)).toEqual(invalid(/proof of possession/i));
  });

  it("refuses PoP replay across valid certificates from different roots for the same pass key", () => {
    const other = createPassCertificate({ rootSeed: new Uint8Array(48).fill(12), iss: ISS, key: KEY, nbf: NOW });
    expect(verifyPassCertificate(other, OPTIONS)).toEqual({
      ok: true, claims: { ...claims, sub: expect.not.stringMatching(SUB) },
    });
    const pop = passPop(certificate, PASS);
    expect.soft(verifyPassPop(certificate, pop, OPTIONS)).toEqual({ ok: true, claims });
    expect.soft(verifyPassPop(other, pop, OPTIONS)).toEqual(invalid(/proof of possession/i));
  });

  it("refuses a non-loopback HTTP gateway on both pass creation and verification", () => {
    const iss = "http://gateway.example";
    expect.soft(() => createPassCertificate({ rootSeed: ROOT_SEED, iss, key: KEY, nbf: NOW }))
      .toThrow(/canonical gateway origin/i);
    expect.soft(verifyPassCertificate(reframe({}, { iss }, true), { iss, now: NOW }))
      .toEqual(invalid(/expected issuer/i));
  });

  it.each(["http://localhost:3000", "http://127.0.0.1", "http://[::1]"])(
    "accepts the loopback HTTP gateway %s",
    (iss) => {
      const local = createPassCertificate({ rootSeed: ROOT_SEED, iss, key: KEY, nbf: NOW });
      expect(verifyPassCertificate(local, { iss, now: NOW }).ok).toBe(true);
    },
  );

  it.each([
    [{ extra: true }, {}, /header.*exactly/i],
    [{ kid: undefined }, {}, /header.*exactly/i],
    [{ b64: false }, {}, /header.*exactly/i],
    [{ crit: [] }, {}, /header.*exactly/i],
    [{ jku: ISS }, {}, /header.*exactly/i],
    [{ x5u: ISS }, {}, /header.*exactly/i],
    [{}, { extra: true }, /payload.*exactly/i],
    [{}, { purpose: undefined }, /payload.*exactly/i],
    [{ typ: "passcontrol-instance-cert+jws" }, {}, /protected typ/i],
    [{ alg: ED }, {}, /protected algorithm/i],
    [{}, { v: 2 }, /version.*1/i],
    [{ kid: PID }, {}, /key ID.*passport/i],
    [{ kid: PID }, { sub: PID }, /SLH-DSA passport ID/i],
    [{}, { iss: "https://other.example" }, /expected issuer/i],
    [{}, { key: ROOT_JWK }, /ML-DSA-44.*JWK/i],
    [{}, { key: { ...KEY, kid: PID } }, /ML-DSA-44.*JWK/i],
    [{}, { pid: SUB }, /pass ID.*thumbprint/i],
    [{}, { nbf: NOW + 0.1 }, /integer Unix seconds/i],
    [{}, { exp: NOW }, /start.*before.*expiry/i],
    [{}, { exp: NOW + 25 * 3600 + 1 }, /25 hours/i],
    [{}, { nbf: NOW + 301 }, /300 seconds/i],
    [{}, { nbf: NOW - 1, exp: NOW }, /expired/i],
    [{}, { purpose: "checkpoint" }, /purpose.*agent-pass/i],
  ])("refuses each invalid header %j or claim %j", (headerChange, claimChange, reason) => {
    expect(verifyPassCertificate(reframe(headerChange, claimChange, true), OPTIONS)).toEqual(invalid(reason));
  }, 15_000);

  it("requires a valid signature and canonical compact encoding", () => {
    expect(verifyPassCertificate(reframe({}, { exp: NOW + 100 }), OPTIONS)).toEqual(invalid(/signature/i));
    const [h, p, s] = certificate.split(".");
    expect(verifyPassCertificate(`${h}=.${p}.${s}`, OPTIONS)).toEqual(invalid(/header/i));
    const duplicate = b64(Buffer.from(JSON.stringify(header).replace(/^\{/, '{"typ":"passcontrol-pass+jws",')));
    const input = `${duplicate}.${p}`;
    expect(verifyPassCertificate(`${input}.${b64(sign(SLH, ROOT, Buffer.from(input)))}`, OPTIONS)).toEqual(invalid(/header/i));
  });

  it("refuses a valid legacy Ed25519 passport ID as the pass certificate subject", () => {
    const legacy = formatPassportId(ED, LEGACY.publicKey);
    expect(parsePassportId(legacy)).toEqual(LEGACY);
    expect(verifyPassCertificate(reframe({ kid: legacy }, { sub: legacy }, true), OPTIONS))
      .toEqual(invalid(/SLH-DSA passport ID/i));
  });

  it.each(["non-canonical encoding", "duplicate member", "duplicate nested key member"])(
    "refuses %s in the signed pass payload",
    (kind) => {
      const json = JSON.stringify(claims);
      let payload = encodeRaw(json) + "=";
      if (kind === "duplicate member") payload = encodeRaw(duplicateMember(json, "iss", ISS));
      if (kind === "duplicate nested key member") {
        const keyJson = JSON.stringify(KEY);
        payload = encodeRaw(json.replace(keyJson, duplicateMember(keyJson, "alg", ML)));
      }
      expect(verifyPassCertificate(signCompact(encode(header), payload), OPTIONS)).toEqual(invalid(/payload/i));
    },
  );

  it("refuses non-zero base64url pad bits in a pass certificate signature", () => {
    const [h, p, signature] = certificate.split(".") as [string, string, string];
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const alias = signature.slice(0, -1) + alphabet[alphabet.indexOf(signature.at(-1)!) + 1];
    expect(alias).not.toBe(signature);
    expect(Buffer.from(alias, "base64url")).toEqual(Buffer.from(signature, "base64url"));
    expect(verifyPassCertificate(`${h}.${p}.${alias}`, OPTIONS)).toEqual(invalid(/signature/i));
  });

  it("enforces the inclusive start skew and duration limits", () => {
    const boundary = createPassCertificate({ rootSeed: ROOT_SEED, iss: ISS, key: KEY, nbf: NOW + 300, exp: NOW + 300 + 25 * 3600 });
    expect(verifyPassCertificate(boundary, OPTIONS).ok).toBe(true);
    expect(verifyPassCertificate(boundary, { iss: ISS, now: NaN })).toEqual(invalid(/now.*integer/i));
    expect(() => createPassCertificate({ rootSeed: ROOT_SEED, iss: ISS, key: KEY, nbf: NOW, exp: NOW }))
      .toThrow(/start.*before.*expiry/i);
  });

  it("accepts a separately certified fallback operational key only for instance use", () => {
    const fallback = deriveKeyPair(SLH, new Uint8Array(48).fill(13));
    const key = publicKeyToJwk(fallback);
    const kid = jwkThumbprint(key);
    const options = { rootThumbprint: ROOT_PIN, rootKey: ROOT_JWK, issuer: ISS, use: "instance", at: NOW } as const;
    const input = [
      encode({ alg: SLH, typ: "passcontrol-instance-cert+jws", kid: ROOT_PIN }),
      encode({ v: 1, iss: ISS, key, kid, use: "instance", nbf: NOW, exp: NOW + 400 * 86400 }),
    ].join(".");
    const pc_cert = `${input}.${b64(sign(SLH, ROOT, Buffer.from(input)))}`;
    const entry = { ...key, kid, pc_cert };
    expect(acceptInstanceKey(entry, options).ok).toBe(true);
    expect(acceptInstanceKey(entry, { ...options, use: "checkpoint" })).toEqual(invalid(/use/i));
    expect(acceptInstanceKey(entry, { ...options, at: NOW - 1 })).toEqual(invalid(/not yet valid/i));
    expect(acceptInstanceKey(entry, { ...options, issuer: "https://other.example" })).toEqual(invalid(/issuer/i));
    expect(acceptInstanceKey(entry, { ...options, rootKey: key })).toEqual(invalid(/pinned thumbprint/i));
    expect(verifyInstanceCert(pc_cert, options)).toEqual(invalid(/algorithm/i));

    const checkpoint = {
      ...entry,
      pc_use: "checkpoint",
      pc_cert: certifyInstanceKey({ rootSeed: b64(ROOT_SEED), issuer: ISS, key, use: "checkpoint", nbf: NOW }),
    };
    expect(acceptInstanceKey(checkpoint, { ...options, use: "checkpoint" }).ok).toBe(true);
    expect(acceptInstanceKey(checkpoint, options)).toEqual(invalid(/use/i));
  }, 15_000);

  it("enforces certificate type and keeps instance acceptance pinned to key, time and use", () => {
    const rootSeed = b64(ROOT_SEED);
    const instance = certifyInstanceKey({ rootSeed, issuer: ISS, key: KEY, use: "instance", nbf: NOW });
    const instanceOptions = { rootThumbprint: ROOT_PIN, rootKey: ROOT_JWK, issuer: ISS, use: "instance", at: NOW } as const;
    const entry = { ...KEY, kid: jwkThumbprint(KEY), pc_cert: instance, use: "sig" };
    expect(verifyInstanceCert(instance, instanceOptions).ok).toBe(true);
    expect(acceptInstanceKey(entry, instanceOptions).ok).toBe(true);
    expect(acceptInstanceKey({ ...entry, pub: ROOT_JWK.pub }, instanceOptions)).toEqual(invalid(/public JWK/i));
    expect(acceptInstanceKey({ ...entry, kid: ROOT_PIN }, instanceOptions)).toEqual(invalid(/key ID/i));
    expect(acceptInstanceKey({ ...entry, pc_use: "root" }, instanceOptions)).toEqual(invalid(/root key/i));
    expect(acceptInstanceKey(entry, { ...instanceOptions, at: NOW + 400 * 86400 })).toEqual(invalid(/expired/i));
    expect(acceptInstanceKey(entry, { ...instanceOptions, use: "checkpoint" })).toEqual(invalid(/use/i));

    expect(verifyPassCertificate(instance, OPTIONS)).toEqual(invalid(/protected typ/i));
    expect(verifyInstanceCert(certificate, instanceOptions)).toEqual(invalid(/protected typ/i));
    const anchor = createAnchor({ issuer: ISS, rootSeed, ed25519Seed: b64(ED_SEED), iat: NOW });
    const { protected: protectedHeader, signature } = anchor.signatures[1];
    const compactAnchor = `${protectedHeader}.${anchor.payload}.${signature}`;
    expect(verifyPassCertificate(compactAnchor, OPTIONS)).toEqual(invalid(/protected typ/i));
    expect(verifyInstanceCert(compactAnchor, instanceOptions)).toEqual(invalid(/protected typ/i));
    expect(verifyPassCertificate(anchor, OPTIONS)).toEqual(invalid(/compact JWS/i));
    expect(verifyInstanceCert(anchor, instanceOptions)).toEqual(invalid(/compact JWS/i));
  }, 25_000);
});

describe("PQ instance JWKS and duplicate members", () => {
  let instance: string;
  let checkpoint: string;
  const checkpointKey = publicKeyToJwk(deriveKeyPair(SLH, new Uint8Array(48).fill(13)));
  const checkpointOptions = { ...INSTANCE_OPTIONS, use: "checkpoint" } as const;

  beforeAll(() => {
    instance = certifyInstanceKey({ rootSeed: b64(ROOT_SEED), issuer: ISS, key: KEY, use: "instance", nbf: NOW });
    checkpoint = certifyInstanceKey({ rootSeed: b64(ROOT_SEED), issuer: ISS, key: checkpointKey, use: "checkpoint", nbf: NOW });
  });

  const entryFor = (key: AkpJwk, pc_cert: string) => ({ ...key, kid: jwkThumbprint(key), pc_cert });

  it.each([
    ["header", "kid", ROOT_PIN],
    ["payload", "iss", ISS],
    ["nested key", "alg", ML],
  ])("refuses duplicate instance JSON members in the %s", (where, member, value) => {
    const claims = instanceClaims();
    const header = JSON.stringify(INSTANCE_HEADER);
    const payload = JSON.stringify(claims);
    const key = JSON.stringify(claims.key);
    const h = encodeRaw(where === "header" ? duplicateMember(header, member, value) : header);
    const p = encodeRaw(where === "payload" ? duplicateMember(payload, member, value)
      : where === "nested key" ? payload.replace(key, duplicateMember(key, member, value)) : payload);
    const cert = signCompact(h, p);
    const reason = where === "header" ? /protected header/i : /certificate payload/i;
    expect.soft(verifyInstanceCert(cert, INSTANCE_OPTIONS)).toEqual(invalid(reason));
    expect.soft(acceptInstanceKey(entryFor(KEY, cert), INSTANCE_OPTIONS)).toEqual(invalid(reason));
  });

  it("accepts the spec root JWKS entry as well as a bare root JWK", () => {
    const result = verifyInstanceCert(instance, INSTANCE_OPTIONS);
    expect(result.ok).toBe(true);
    const rootKey = { ...ROOT_JWK, kid: ROOT_PIN, pc_use: "root" } as const;
    const options = { ...INSTANCE_OPTIONS, rootKey };
    expect.soft(verifyInstanceCert(instance, options)).toEqual(result);
    expect.soft(acceptInstanceKey(entryFor(KEY, instance), options)).toEqual(result);
  });

  it.each([
    [{ kid: jwkThumbprint(KEY) }],
    [{ pc_use: "checkpoint" as const }],
    [{ use: "sig" }],
  ])("refuses invalid root metadata %j", (metadata) => {
    const rootKey = { ...ROOT_JWK, kid: ROOT_PIN, pc_use: "root", ...metadata } as const;
    expect(verifyInstanceCert(instance, { ...INSTANCE_OPTIONS, rootKey: rootKey as typeof ROOT_JWK }))
      .toEqual(invalid(/root.*JWK/i));
  });

  it("still refuses metadata in the signed instance key", () => {
    const claims = { ...instanceClaims(), key: { ...KEY, kid: jwkThumbprint(KEY) } };
    const cert = signCompact(encode(INSTANCE_HEADER), encode(claims));
    expect(verifyInstanceCert(cert, INSTANCE_OPTIONS)).toEqual(invalid(/public AKP JWK/i));
  });

  it.each([
    ["a non-signing JWK use", { use: "enc" }],
    ["checkpoint pc_use on an instance key", { pc_use: "checkpoint" }],
    ["an unknown pc_use on an instance key", { pc_use: "future" }],
  ])("refuses %s", (_, metadata) => {
    expect(acceptInstanceKey({ ...entryFor(KEY, instance), ...metadata }, INSTANCE_OPTIONS)).toEqual(invalid(/use/i));
  });

  it.each([
    ["missing", {}],
    ["unknown", { pc_use: "future" }],
  ])("refuses %s pc_use on a checkpoint key", (_, metadata) => {
    expect(acceptInstanceKey({ ...entryFor(checkpointKey, checkpoint), ...metadata }, checkpointOptions))
      .toEqual(invalid(/use/i));
  });

  it("refuses the root when self-certified for instance use", () => {
    const cert = signCompact(encode(INSTANCE_HEADER), encode(instanceClaims(ROOT_JWK)));
    expect(acceptInstanceKey(entryFor(ROOT_JWK, cert), INSTANCE_OPTIONS)).toEqual({
      ok: false, reason: "The instance root key cannot be certified as an operational or checkpoint key.",
    });
  });
});

describe("PQ anchor duplicate members", () => {
  let original: ReturnType<typeof createAnchor>;
  beforeAll(() => {
    original = createAnchor({ issuer: ISS, rootSeed: b64(ROOT_SEED), ed25519Seed: b64(ED_SEED), iat: NOW });
    expect(verifyAnchor(original, { offline: true }).ok).toBe(true);
  });

  it.each([
    ["Ed25519 header", "alg", "EdDSA"],
    ["SLH header", "alg", SLH],
    ["payload", "iss", ISS],
    ["nested root key", "alg", SLH],
    ["nested Ed25519 key", "crv", ED],
  ])("refuses duplicate anchor JSON members in the %s", (where, member, value) => {
    const json = Buffer.from(original.payload, "base64url").toString();
    const claims = decode(original.payload);
    const keyName = where === "nested root key" ? "root" : "ed25519";
    const key = JSON.stringify(claims[keyName]);
    const payload = encodeRaw(where === "payload" ? duplicateMember(json, member, value)
      : where.startsWith("nested") ? json.replace(key, duplicateMember(key, member, value)) : json);
    const signatures = original.signatures.map((entry, index) => {
      const targetedHeader = where === (index === 0 ? "Ed25519 header" : "SLH header");
      const protectedHeader = targetedHeader
        ? encodeRaw(duplicateMember(Buffer.from(entry.protected, "base64url").toString(), member, value))
        : entry.protected;
      if (!targetedHeader && payload === original.payload) return entry;
      const input = `${protectedHeader}.${payload}`;
      const signature = index === 0 ? b64(ed25519.sign(Buffer.from(input), ED_SEED)) : rootSignature(input);
      return { protected: protectedHeader, signature };
    });
    const reason = where.endsWith("header") ? /protected header/i : /anchor claims/i;
    expect(verifyAnchor({ payload, signatures }, { offline: true })).toEqual(invalid(reason));
  });
});
