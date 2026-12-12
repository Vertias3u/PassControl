import { createAnchor } from "../../cli/pq-root.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  ALGS, ROOT_ALG, INSTANCE_ALG, b64url, decodeCanonical, deriveKeyPair,
  formatPassportId, jwkToPublicKey, verifyPassPop, verifySignature, sign, encodeJson,
  certifyInstanceKey, instanceKeyFromSeed, rootJwk, rootThumbprint,
} from "../../cli/pq-core.mjs";

export function pqPassport(seed = new Uint8Array(48).fill(23)) {
  const root = deriveKeyPair(ROOT_ALG, seed);
  return {
    passportId: formatPassportId(ROOT_ALG, root.publicKey),
    passportSecret: b64url(seed),
  };
}

/** Give each fake gateway's clients a cache of their own. */
export function memoryPassStore() {
  const entries = new Map();
  return {
    async load(key) { return entries.get(key) ?? null; },
    async save(key, entry) { entries.set(key, entry); },
  };
}

export function fakeGateway({ passportId, upstream, onChallenge, liveClock = true, visa: defaultVisa, door } = {}) {
  let instance;
  const passes = new Map(), revokedPasses = new Map(), visas = new Map(), nonces = new Set(), proofs = new Set();
  const state = {
    now: Date.now(), registrations: [], logins: [], calls: [], delegations: [],
    registrationFailure: null, loginFailure: null, requestFailure: null,
    revokePass(pid) { revokedPasses.set(pid, new Date().toISOString()); },
  };
  state.transport = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const now = liveClock ? Date.now() : state.now;
    const seconds = Math.floor(now / 1000);
    if (url.pathname === "/api/auth/passes") {
      const { certificate, pop } = await req.json();
      const verified = verifyPassPop(certificate, pop, { iss: url.origin, now: seconds });
      assert.equal(verified.ok, true);
      const claims = verified.claims;
      if (passportId) assert.equal(claims.sub, passportId);
      assert.equal(claims.exp - claims.nbf, 86400);
      assert.notEqual(req.redirect, "follow");
      state.registrations.push(claims);
      if (state.registrationFailure) return state.registrationFailure();
      passes.set(claims.pid, { ...claims, certificate });
      return Response.json({ pid: claims.pid }, { status: 201 });
    }
    if (["/api/auth/challenge", "/api/auth/delegated", "/api/auth/agent-token"].includes(url.pathname)) {
      const { payload, signature, chain } = await req.json();
      const bytes = decodeCanonical(payload);
      const claims = JSON.parse(new TextDecoder().decode(bytes));
      const { passport_id, purpose, ts, nonce } = claims;
      const pass_id = url.pathname.endsWith("/agent-token") ? claims.pid : claims.pass_id;
      assert.equal(purpose, url.pathname.split("/").at(-1));
      assert.ok(Math.abs(now - ts) < 90_000);
      const pass = passes.get(pass_id);
      if (!pass || pass.sub !== passport_id) return Response.json({ error: "pass_unknown" }, { status: 401 });
      if (revokedPasses.has(pass_id)) return Response.json({ error: "pass_revoked" }, { status: 401 });
      if (pass.nbf > seconds || pass.exp <= seconds) return Response.json({ error: "pass_expired" }, { status: 401 });
      assert.equal(pass.iss, url.origin);
      const publicKey = jwkToPublicKey(pass.key);
      assert.equal(verifySignature(INSTANCE_ALG, publicKey, bytes, decodeCanonical(signature, ALGS[INSTANCE_ALG].signatureBytes)), true);
      assert.equal(nonces.has(nonce), false);
      nonces.add(nonce);
      if (purpose === "agent-token") {
        assert.ok(door);
        const jti = crypto.randomUUID();
        const ttl = Math.min(300, pass.exp - seconds);
        const token = signDocument(url.origin, seconds, "passcontrol-agent+jwt", {
          iss: url.origin, sub: passport_id, pid: pass_id, aud: claims.aud, ver: 2, iat: seconds, exp: seconds + ttl,
          jti, agid: "agent-1", own: null, mnd: { id: door.id, hash: door.hash ?? "a".repeat(64) },
        });
        return Response.json({ token, expires_in: ttl });
      }
      if (purpose === "delegated") {
        const { checkDelegationChain, delegationPassHints } = await import("../../cli/delegation.mjs");
        const hints = delegationPassHints(chain);
        assert.ok(hints);
        const verdict = checkDelegationChain({
          chain, rootPassportId: hints[0].iss, audience: url.origin, nowSeconds: seconds,
          passes: new Map(hints.map(({ pid }) => [pid, {
            certificate: passes.get(pid)?.certificate,
            revokedAt: revokedPasses.has(pid) ? Date.parse(revokedPasses.get(pid)) / 1000 : null,
          }])),
        });
        assert.ok(verdict.ok && verdict.leaf.sub === passport_id);
        assert.ok(hints.every(({ pid }) => !revokedPasses.has(pid)));
        state.delegations.push(pass_id);
      } else {
        state.logins.push(pass_id);
      }
      const override = await onChallenge?.(req, claims, { payload, signature });
      if (override && !override.ok) return override;
      if (state.loginFailure) {
        const refusal = state.loginFailure();
        if (refusal) return refusal;
      }
      const visa = override ? (await override.clone().json()).visa : defaultVisa ?? ("visa-" + crypto.randomUUID());
      visas.set(visa, { publicKey, pid: pass_id });
      return override ?? Response.json({ visa, expires_in: Math.min(300, pass.exp - seconds) });
    }
    if (door) {
      if (url.pathname === "/.well-known/passcontrol-pq-root.json") {
        return Response.json(instanceFor(url.origin, seconds).anchor);
      }
      if (url.pathname === "/.well-known/jwks.json") {
        const { keys } = instanceFor(url.origin, seconds);
        return Response.json({ keys });
      }
      if (url.pathname === "/.well-known/passport-revocations") {
        return new Response(signDocument(url.origin, seconds, "passcontrol-crl+jws", {
          fmt: "passcontrol.revocations", v: 2, iss: url.origin, iat: seconds,
          passRevocations: url.origin + "/agents/{passport}/revocations", entries: [],
        }));
      }
      const parts = url.pathname.split("/");
      if (parts[1] === "agents" && parts[3] === "passes") {
        const pass = passes.get(parts[4]);
        if (pass?.sub !== parts[2]) return new Response(null, { status: 404 });
        return Response.json({ certificate: pass.certificate, revoked_at: revokedPasses.get(pass.pid) ?? null });
      }
      if (parts[1] === "agents" && parts[3] === "revocations") {
        return new Response(signDocument(url.origin, seconds, "passcontrol-pass-revocations+jws", {
          fmt: "passcontrol.pass-revocations", v: 1, iss: url.origin, iat: seconds, sub: parts[2],
          passes: [...revokedPasses].filter(([pid]) => passes.get(pid)?.sub === parts[2]).map(([pid, revokedAt]) => ({
            pid, revokedAt, notValidAfter: new Date(passes.get(pid).exp * 1000).toISOString(),
          })),
        }));
      }
      if (url.pathname === `/api/public/v1/mandates/${door.id}/check`) {
        const { verifyAgentRequest, mandateIntentValue } = await import("../../sdk/agent-request.js");
        const { verifyAgentToken } = await import("../../sdk/verify.js");
        const { request, act, amount, commit } = await req.json();
        const proof = await verifyAgentRequest(new Request(request.targetUri, {
          method: request.method, headers: request.headers,
        }), { trustedIssuers: [url.origin], trustOnFirstUse: true, fetch: state.transport });
        assert.equal(proof.ok, true, JSON.stringify(proof));
        const identity = await verifyAgentToken(request.headers["agent-token"], {
          audience: new URL(request.targetUri).origin, trustedIssuers: [url.origin],
          trustOnFirstUse: true, fetch: state.transport,
        });
        assert.ok(identity.ok && identity.claims.pid === proof.keyid, "Door token must be bound to the signing pass");
        assert.equal(commit, false);
        assert.equal(request.headers["passcontrol-act"], mandateIntentValue({ id: door.id, act, amount, commit }));
        return Response.json({ decision: "inside", kind: "special" });
      }
    }
    assert.equal(url.pathname.startsWith("/api/v1/"), true);
    const visa = req.headers.get("authorization")?.slice(7);
    const pass = visas.get(visa);
    assert.ok(pass, "Expected a visa minted by this gateway");
    const [payload, signature] = (req.headers.get("x-passcontrol-proof") ?? "").split(".");
    const bytes = decodeCanonical(payload);
    const proof = JSON.parse(new TextDecoder().decode(bytes));
    assert.equal(proof.htm, req.method);
    assert.equal(proof.htu, url.origin + url.pathname);
    assert.ok(Math.abs(proof.iat - seconds) <= 90);
    assert.equal(proof.vh, createHash("sha256").update(visa).digest("base64url"));
    assert.ok(verifySignature(INSTANCE_ALG, pass.publicKey, bytes, decodeCanonical(signature)));
    assert.equal(proofs.has(proof.jti), false);
    proofs.add(proof.jti);
    state.calls.push({ method: req.method, pid: pass.pid });
    const refusal = state.requestFailure?.();
    return refusal ?? (await upstream?.(req)) ?? Response.json({ choices: [{ message: { content: "proof accepted" } }] });
  };
  function instanceFor(issuer, now) {
    if (instance) return instance;
    const rootSeed = new Uint8Array(48).fill(81);
    const root = deriveKeyPair(ROOT_ALG, rootSeed);
    const rootKid = rootThumbprint(b64url(root.publicKey));
    root.secretKey.fill(0);
    const seed = new Uint8Array(32).fill(82);
    const { key, thumbprint } = instanceKeyFromSeed("instance", b64url(seed));
    const anchor = createAnchor({ issuer, rootSeed: b64url(rootSeed),
      ed25519Seed: b64url(new Uint8Array(32).fill(83)), iat: now - 60 });
    const anchorClaims = JSON.parse(new TextDecoder().decode(decodeCanonical(anchor.payload)));
    instance = {
      anchor,
      key: deriveKeyPair(INSTANCE_ALG, seed), kid: thumbprint,
      keys: [
        { ...anchorClaims.ed25519, kid: anchorClaims.ed25519_kid },
        { ...rootJwk(root.publicKey), kid: rootKid, pc_use: "root" },
        { ...key, kid: thumbprint, pc_cert: certifyInstanceKey({ issuer, rootSeed: b64url(rootSeed), key, use: "instance", nbf: now - 60 }) },
      ],
    };
    return instance;
  }

  function signDocument(issuer, now, typ, claims) {
    const { key, kid } = instanceFor(issuer, now);
    const input = `${encodeJson({ alg: INSTANCE_ALG, typ, kid })}.${encodeJson(claims)}`;
    return `${input}.${b64url(sign(INSTANCE_ALG, key, new TextEncoder().encode(input)))}`;
  }

  return state;
}

export function isPqAuthRequest(input) {
  const target = typeof input === "string" ? input : input.url;
  const pathname = target?.split("?", 1)[0];
  return pathname?.endsWith("/api/auth/passes") || pathname?.endsWith("/api/auth/challenge");
}

/** Serve the same verified exchange from Node HTTP fixtures. Returns true when it owns the response. */
export function nodePqAuth(options, { transport } = fakeGateway(options)) {
  return (req, res, body) => {
    if (!isPqAuthRequest(req)) return false;
    void (async () => {
      if (body === undefined) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        body = Buffer.concat(chunks).toString();
      }
      const response = await transport(`http://${req.headers.host}${req.url}`, {
        method: req.method, headers: req.headers, body, redirect: "manual",
      });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(await response.text());
    })().catch(() => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_pq_test_exchange" }));
    });
    return true;
  };
}
