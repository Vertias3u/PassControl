import { latticeSignaturesRefused } from "@/lib/crypto/registry";
// Service-side reader for the deployment's root-certified public key set.
import { waitUntil } from "@vercel/functions";
import { dispatchSecurityAlert } from "@/lib/alert";
import { logSecurityEvent } from "@/lib/seclog";
import { serviceClient } from "@/lib/supabase";
import { instanceIssuer } from "./instanceKey";
import {
  ROOT_ALG, acceptInstanceKey, decodeCanonical, instanceKeyFromSeed, jwkThumbprint, jwkToPublicKey,
  type InstanceJwk, type InstanceKeyUse, type RootJwk,
} from "./pq";

type KeyRow = {
  kid: string;
  alg: string;
  pub: string;
  use: "root" | InstanceKeyUse;
  certificate: string | null;
  nbf: number;
  exp: number;
  retired_at: string | null;
};
type CertifiedEntry = InstanceJwk & { kid: string; use: "sig"; pc_cert: string; pc_use?: "checkpoint" };
type RootEntry = RootJwk & { kid: string; pc_use: "root" };
type VerifiedRow = {
  entry: CertifiedEntry;
  use: InstanceKeyUse;
  retiredAt?: number;
  nbf: number;
  exp: number;
};
type Registry = { root: RootEntry | null; rows: VerifiedRow[] };
type KeySet = {
  entries: (CertifiedEntry | RootEntry)[];
  operational: CertifiedEntry | null;
  root?: RootEntry;
  certified?: (CertifiedEntry & { retiredAt?: number })[];
  emergencyOperational?: CertifiedEntry | null;
  emergencyOperationalWindow?: { nbf: number; exp: number };
  operationalWindow?: { nbf: number; exp: number };
  checkpoint: CertifiedEntry | null;
  checkpointWindow?: { nbf: number; exp: number };
  health: { state: "disabled" | "ready" | "degraded"; summary: string };
};

const CACHE_MS = 60_000;
const ROW_REJECTED = "instance_key.row_rejected";

// The registry is re-read every 60 seconds, so a bad row would otherwise page the
// security webhook every minute from every warm process. Report each distinct
// (row, reason) once per process; a changed row is a new report.
const reported = new Set<string>();
const REPORTED_CAP = 1_000;

function reportRejectedRow(reason: string, identity: string) {
  const key = `${reason}\u0000${identity}`;
  if (reported.has(key)) return;
  if (reported.size >= REPORTED_CAP) reported.clear();
  reported.add(key);
  // A malformed row could contain pasted configuration. Log the rejection only.
  const fields = { reason };
  logSecurityEvent(ROW_REJECTED, fields);
  waitUntil(dispatchSecurityAlert(ROW_REJECTED, fields).catch(() => undefined));
}

function pinnedRoot(row: KeyRow, pin: string): RootEntry | null {
  if (row.alg !== ROOT_ALG || row.certificate !== null || row.kid !== pin) return null;
  const key: RootJwk = { kty: "AKP", alg: ROOT_ALG, pub: row.pub };
  if (!jwkToPublicKey(key) || jwkThumbprint(key) !== pin) return null;
  return { ...key, kid: pin, pc_use: "root" };
}

async function readRegistry(issuer: string, pin: string): Promise<Registry | null> {
  let rows: KeyRow[];
  try {
    const { data, error } = await serviceClient().from("instance_keys")
      .select("kid,alg,use,pub,certificate,nbf,exp,retired_at").order("kid").abortSignal(AbortSignal.timeout(3000));
    if (error || !data) return null;
    rows = data as KeyRow[];
  } catch {
    return null;
  }

  let root: RootEntry | null = null;
  for (const row of rows.filter((entry) => entry.use === "root")) {
    const match = pinnedRoot(row, pin);
    if (match) root = match;
    else reportRejectedRow("Root row does not match the configured thumbprint.", [row.kid, row.alg, row.use, row.pub, row.certificate, row.nbf, row.exp, row.retired_at].join("\u0000"));
  }
  const verified: VerifiedRow[] = [];
  for (const row of rows) {
    if (row.use === "root") continue;
    if (!root || !row.certificate) {
      reportRejectedRow(!root ? "Pinned root row is unavailable." : "Instance key row has no certificate.", [row.kid, row.alg, row.use, row.pub, row.certificate, row.nbf, row.exp, row.retired_at].join("\u0000"));
      continue;
    }
    const entry = {
      kty: "AKP", alg: row.alg, pub: row.pub, kid: row.kid, use: "sig",
      ...(row.use === "checkpoint" ? { pc_use: "checkpoint" as const } : {}),
      pc_cert: row.certificate,
    } as const;
    // Verify once at the signed window's start, then apply the live time check
    // on every load. Retired entries remain available for historical artifacts.
    const result = acceptInstanceKey(entry, { rootKey: root, rootThumbprint: pin, issuer,
      use: row.use, at: row.nbf });
    if (!result.ok) {
      reportRejectedRow(result.reason, [row.kid, row.alg, row.use, row.pub, row.certificate, row.nbf, row.exp, row.retired_at].join("\u0000"));
      continue;
    }
    const { key, nbf, exp, use } = result.claims;
    if (row.nbf !== nbf || row.exp !== exp) {
      reportRejectedRow("Row validity does not match its signed certificate.", [row.kid, row.alg, row.use, row.pub, row.certificate, row.nbf, row.exp, row.retired_at].join("\u0000"));
      continue;
    }
    const retiredAt = row.retired_at === null ? undefined : Math.floor(Date.parse(row.retired_at) / 1000);
    if (retiredAt !== undefined && !Number.isSafeInteger(retiredAt)) {
      reportRejectedRow("Row retirement time is invalid.", [row.kid, row.certificate, row.retired_at].join("\u0000"));
      continue;
    }
    verified.push({ entry: { ...entry, ...key }, use, retiredAt, nbf, exp });
  }
  return { root, rows: verified };
}

// The process-local read cache is keyed on the configured trust inputs. The
// TTL allows database rotations to take effect without restarting the process.
let cache: { issuer: string; pin: string; expires: number; read: Promise<Registry | null> } | undefined;

function registry(issuer: string, pin: string): Promise<Registry | null> {
  const now = Date.now();
  if (cache?.issuer === issuer && cache.pin === pin && now < cache.expires) return cache.read;
  const read = readRegistry(issuer, pin);
  cache = { issuer, pin, expires: now + CACHE_MS, read };
  return read;
}

const seedCache: Partial<Record<InstanceKeyUse | "emergency", { raw: string; kid: string | null }>> = {};

function seedKid(use: InstanceKeyUse, raw: string, emergency: boolean): string | null {
  const slot = emergency ? "emergency" : use;
  const cached = seedCache[slot];
  if (cached?.raw === raw) return cached.kid;
  let kid = null;
  try { kid = instanceKeyFromSeed(use, raw, { emergency }).thumbprint; } catch { /* malformed seed */ }
  seedCache[slot] = { raw, kid };
  return kid;
}

function currentKey(use: InstanceKeyUse, raw: string | undefined, rows: VerifiedRow[], emergency = false) {
  const name = emergency ? "INSTANCE_PQ_EMERGENCY_SIGNING_KEY"
    : use === "instance" ? "INSTANCE_PQ_SIGNING_KEY" : "CHECKPOINT_SIGNING_KEY";
  if (!raw) return { entry: null, issue: `${name} is missing.` };
  const kid = seedKid(use, raw, emergency);
  if (!kid) return { entry: null, issue: `${name} is malformed.` };
  const row = rows.find((row) => row.use === use && row.entry.kid === kid);
  return { entry: row?.entry ?? null, window: row && { nbf: row.nbf, exp: row.exp }, issue: row ? null : `${name} has no matching currently valid certified row.` };
}

export function instancePqConfigured(): boolean {
  return !!(process.env.INSTANCE_PQ_SIGNING_KEY || process.env.CHECKPOINT_SIGNING_KEY ||
    process.env.INSTANCE_ROOT_THUMBPRINT);
}

export async function loadInstancePqKeys(): Promise<KeySet> {
  const operationalSeed = process.env.INSTANCE_PQ_SIGNING_KEY;
  const checkpointSeed = process.env.CHECKPOINT_SIGNING_KEY;
  const pin = process.env.INSTANCE_ROOT_THUMBPRINT;
  const empty = { entries: [], operational: null, checkpoint: null };
  if (!instancePqConfigured()) {
    return { ...empty, health: { state: "disabled", summary: "Post-quantum instance keys are unconfigured." } };
  }
  if (!pin || !decodeCanonical(pin, 32)) {
    return { ...empty, health: { state: "degraded", summary: "INSTANCE_ROOT_THUMBPRINT is missing or malformed." } };
  }
  const issuer = instanceIssuer();
  if (!issuer) {
    return { ...empty, health: { state: "degraded", summary: "PASSCONTROL_ISSUER must be an HTTPS or HTTP loopback origin for PQ instance certificates." } };
  }

  const loaded = await registry(issuer, pin);
  if (!loaded || !loaded.root) {
    return { ...empty, health: { state: "degraded", summary: loaded
      ? "No root row matches INSTANCE_ROOT_THUMBPRINT."
      : "The instance_keys table could not be read." } };
  }
  const now = Math.floor(Date.now() / 1000);
  const current: VerifiedRow[] = [];
  const retired: CertifiedEntry[] = [];
  for (const row of loaded.rows) {
    if (row.retiredAt !== undefined) retired.push(row.entry);
    else if (row.nbf <= now && now < row.exp) current.push(row);
    else reportRejectedRow(now < row.nbf ? "Instance key is not yet valid." : "Instance key has expired.",
      [row.entry.kid, row.entry.pc_cert, row.nbf, row.exp].join("\u0000"));
  }

  const operational = currentKey("instance", operationalSeed, current);
  const emergency = currentKey("instance", process.env.INSTANCE_PQ_EMERGENCY_SIGNING_KEY,
    current.filter(row => row.entry.alg === ROOT_ALG && row.entry.pub !== loaded.root?.pub), true);
  const checkpoint = currentKey("checkpoint", checkpointSeed, current);
  const issues = [latticeSignaturesRefused() ? emergency.issue : operational.issue, checkpoint.issue].filter(Boolean);
  return {
    entries: [...(operational.entry ? [operational.entry] : []), ...(emergency.entry ? [emergency.entry] : []), ...(checkpoint.entry ? [checkpoint.entry] : []),
      loaded.root, ...retired],
    root: loaded.root,
    certified: loaded.rows.map(({ entry, retiredAt }) =>
      retiredAt === undefined ? entry : { ...entry, retiredAt }),
    operationalWindow: operational.window,
    operational: operational.entry,
    emergencyOperational: emergency.entry,
    emergencyOperationalWindow: emergency.window,
    checkpoint: checkpoint.entry,
    checkpointWindow: checkpoint.window,
    health: issues.length
      ? { state: "degraded", summary: issues.join(" ") }
      : { state: "ready", summary: "The operational and checkpoint seeds match their root-certified keys." },
  };
}
