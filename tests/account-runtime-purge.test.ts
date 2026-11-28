import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { purgeAccountRuntimeState } from "@/lib/account-lifecycle";

const uid = "22222222-2222-4222-8222-222222222222";
const agid = "11111111-1111-4111-8111-111111111111";
const kid = "33333333-3333-4333-8333-333333333333";
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(join(dir,e.name)) : /\.[tm]sx?$/.test(e.name) ? [join(dir,e.name)] : []);
}
// Pin actual namespace writers, rather than a second handwritten purge list.
function writtenKeys() {
  return [...files("lib"), ...files("app")].flatMap(file => {
    if (file === "lib/account-lifecycle.ts") return [];
    let s = readFileSync(file, "utf8");
    for (const [, name, prefix] of s.matchAll(/const ([A-Z_]+) = "([a-z_:]+:)"/g)) {
      s = s.replaceAll("${" + name + "}", prefix!);
    }
    return [...s.matchAll(/`([a-z][a-z0-9_:-]*:[^`\n]+)`/g)].flatMap(m => {
      if (m[1]!.includes("\\n") || !/\$\{(?:uid|userId|agid|agentId|user\.id|acting\.userId|input\.userId|input\.agentId)\}/.test(m[1]!)) return [];
      return [m[1]!.replace(/\$\{([^}]+)\}/g, (_, v) => /^(uid|userId|user\.id|acting\.userId|input\.userId)$/.test(v) ? uid : /^(agid|agentId|input\.agentId)$/.test(v) ? agid : "sample")];
    });
  });
}
function memory(keys: string[]) {
  const data = new Map<string, unknown>(keys.map(k => [k, "cached"]));
  const pipe = { del: (...ks: string[]) => { ks.forEach(k => data.delete(k)); return pipe; }, srem: (k: string, member: string) => { const v=data.get(k); if (v instanceof Set) v.delete(member); return pipe; }, hdel: (k: string, field: string) => { const v=data.get(k); if (v && typeof v === "object") delete (v as Record<string,unknown>)[field]; return pipe; }, exec: async () => [] };
  return { data, get: async (k: string) => data.get(k) ?? null, hgetall: async (k: string) => data.get(k) ?? null, pipeline: () => pipe, scan: async (_c: string, opts: {match: string}) => {
    const re = new RegExp("^" + opts.match.split("*").map(v => v.replace(/[.*+?^${}()|[\]\\]/g,"\\$&")).join(".*") + "$");
    return ["0", [...data.keys()].filter(k => re.test(k))];
  }};
}
describe("account runtime erasure", () => {
  it("purges every account/agent namespace actually declared by writers, including future families", async () => {
    const keys = [...writtenKeys().filter(k => k !== `killswitch:tenant:${uid}`), `new_family:${agid}:anything`, `idem:${kid}:request`];
    const r = memory([...keys, `key:other:openai`, `key:${agid}suffix:openai`]);
    await purgeAccountRuntimeState(r as never, uid, [agid], [kid]);
    expect([...r.data.keys()].filter(k => keys.includes(k))).toEqual([]);
    expect([...r.data.keys()]).toEqual([`key:other:openai`, `key:${agid}suffix:openai`]);
  });
  it("does not lift successful erasure's revocation barrier while old visas/readers exist", () => {
    const s = readFileSync("app/dashboard/settings/account-actions.ts", "utf8");
    const success = s.slice(s.indexOf("await purgeAccountRuntimeState("));
    expect(success).not.toContain("armTenantKill(user.id, false)");
  });
});


it("does not delete another tenant's stop when a declared session embeds this account's id", async () => {
  const foreign="99999999-9999-4999-8999-999999999999";
  const keys=[`session_stop:${foreign}:${uid}`,`sl:${foreign}:session:${agid}`,`ratelimit:svc-cap:${foreign}:${agid}`];
  const r=memory(keys);await purgeAccountRuntimeState(r as never,uid,[agid],[kid]);
  expect([...r.data.keys()]).toEqual(keys);
});
