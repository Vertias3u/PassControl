import type { Redis } from "@upstash/redis";
import type { SupabaseClient, User } from "@supabase/supabase-js";
import { scanKeys } from "@/lib/reconcile";

// 3: the operator profile (0033). Bumped rather than added silently, because a
// consumer that parsed version 2 has no idea `profile` exists and the whole
// point of the number is that it can tell.
// 4: `data.reportedCalls`, the calls a client reported (0084, subscription mode).
// 5: `data.injectionFindings`, injection guard findings held for the tenant (0089, 0090).
export const ACCOUNT_EXPORT_SCHEMA_VERSION = 5;
const PAGE_SIZE = 1_000;

export const ACCOUNT_EXPORT_TABLES = [
  {
    key: "agents",
    table: "agents",
    // `budget_period` + `budget_period_cents` (0073): the agent's daily or
    // monthly spending limit. `service_rules` (0074): its access to non-LLM
    // APIs, no secret. `tool_rules` (0085): which Claude Code tools it may run on a
    // Pro/Max login, no secret.
    columns: "id,user_id,name,passport_pubkey,status,budget_tokens,budget_cents,spent_tokens,spent_microcents,allowed_scopes,created_at,last_seen_at,policy,fallbacks,policy_shadow,expires_at,previous_passport_pubkey,previous_valid_until,published,public_label,budget_period,budget_period_cents,service_rules,tool_rules",
    // A database missing a migration refuses the select (42703) and has nothing
    // in that column to export, so it steps down ONE migration at a time, the
    // workspace export's ladder: a database with 0073 but not 0074 keeps the
    // periodic limit.
    fallbackColumns: [
      "id,user_id,name,passport_pubkey,status,budget_tokens,budget_cents,spent_tokens,spent_microcents,allowed_scopes,created_at,last_seen_at,policy,fallbacks,policy_shadow,expires_at,previous_passport_pubkey,previous_valid_until,published,public_label,budget_period,budget_period_cents,service_rules",
      "id,user_id,name,passport_pubkey,status,budget_tokens,budget_cents,spent_tokens,spent_microcents,allowed_scopes,created_at,last_seen_at,policy,fallbacks,policy_shadow,expires_at,previous_passport_pubkey,previous_valid_until,published,public_label,budget_period,budget_period_cents",
      "id,user_id,name,passport_pubkey,status,budget_tokens,budget_cents,spent_tokens,spent_microcents,allowed_scopes,created_at,last_seen_at,policy,fallbacks,policy_shadow,expires_at,previous_passport_pubkey,previous_valid_until,published,public_label",
    ],
  },
  {
    key: "agentLogs",
    table: "agent_logs",
    // `call_kind` and `endpoint` (0074): what a service call was, and the rule
    // that admitted it. Same fallback, same reason.
    columns: "id,agent_id,user_id,passport_id,jti,provider,model,input_tokens,output_tokens,cost_microcents,status,latency_ms,created_at,receipt,policy_shadow_would,auth_method,agent_access_key_id,credential_use_id,call_kind,endpoint",
    fallbackColumns: [
      "id,agent_id,user_id,passport_id,jti,provider,model,input_tokens,output_tokens,cost_microcents,status,latency_ms,created_at,receipt,policy_shadow_would,auth_method,agent_access_key_id,credential_use_id",
    ],
  },
  {
    key: "providerCredentials",
    table: "provider_credentials",
    columns: "id,user_id,provider,label,created_at",
  },
  {
    key: "controlApiKeys",
    table: "api_keys",
    columns: "id,user_id,name,key_prefix,scope,last_used_at,revoked_at,created_at",
  },
  {
    key: "adminAudit",
    table: "admin_audit",
    columns: "id,user_id,action,target_type,target_id,metadata,created_at",
  },
  {
    key: "ownerBinding",
    table: "agent_owners",
    // Includes the company line. Same rule as the workspace export: this is the
    // operator's own assertion about themselves, and a data export that silently
    // omits part of what they entered is not the thing it claims to be.
    columns:
      "user_id,kind,subject,tier,published,verified_at,last_checked_at,failure_count,created_at,company_id,company_source,company_name,company_jurisdiction,company_active,company_checked_at",
  },
  {
    key: "breakGlassGrants",
    table: "break_glass_grants",
    columns: "id,user_id,agent_id,scopes,reason,expires_at,created_at,revoked_at",
  },
  {
    key: "directAgentKeys",
    table: "agent_access_keys",
    columns: "id,user_id,agent_id,name,key_suffix,expires_at,revoked_at,created_at",
  },
] as const;

type ExportRows = Record<(typeof ACCOUNT_EXPORT_TABLES)[number]["key"], unknown[]>;

async function readAllRows(
  db: SupabaseClient,
  user: User,
  spec: (typeof ACCOUNT_EXPORT_TABLES)[number]
): Promise<unknown[]> {
  const rows: unknown[] = [];
  for (let start = 0; ; start += PAGE_SIZE) {
    // Typed by hand: the column list is chosen at run time (a fallback may
    // replace it), which the generated select-string inference cannot follow.
    // Runtime names and columns remain the explicit constants above.
    const page_ = (columns: string) =>
      db
        .from(spec.table)
        .select(columns)
        .eq("user_id", user.id)
        .order("created_at", { ascending: true })
        .range(start, start + PAGE_SIZE - 1) as unknown as Promise<{ data: unknown[] | null; error: { code?: string } | null }>;
    let { data, error } = await page_(spec.columns);
    for (const fallback of "fallbackColumns" in spec ? spec.fallbackColumns : []) {
      if (error?.code !== "42703") break;
      ({ data, error } = await page_(fallback));
    }
    if (error) throw new Error(`account_export_${spec.key}_unavailable`);
    const page = data ?? [];
    rows.push(...page);
    if (page.length < PAGE_SIZE) return rows;
  }
}

// Calls a client reported (0084): kept apart from `agent_logs`, and with
// `received_at` where every table above has `created_at`, so read on their own. A
// database before 0084 has no such table and nothing to export; any other failure
// refuses the export, as above, rather than hand over a silent gap.
const REPORTED_CALL_COLUMNS =
  "id,agent_id,user_id,event_key,source,kind,auth_method,client_session,client_agent,model,occurred_at,received_at,input_tokens,output_tokens,cache_read_tokens,cache_creation_tokens,reported_cost_usd_micros,duration_ms,status_code,tool_name,decision,rule_index";

async function loadReportedCalls(db: SupabaseClient, userId: string): Promise<unknown[]> {
  const rows: unknown[] = [];
  for (let start = 0; ; start += PAGE_SIZE) {
    const { data, error } = (await db
      .from("client_reported_calls")
      .select(REPORTED_CALL_COLUMNS)
      .eq("user_id", userId)
      .order("received_at", { ascending: true })
      .order("id", { ascending: true })
      .range(start, start + PAGE_SIZE - 1)) as unknown as { data: unknown[] | null; error: { code?: string } | null };
    if (error) {
      if (["42P01", "PGRST205"].includes(error.code ?? "")) return [];
      throw new Error("account_export_reportedCalls_unavailable");
    }
    const page = data ?? [];
    rows.push(...page);
    if (page.length < PAGE_SIZE) return rows;
  }
}

// What the injection guard found (0089), the tool a sidecar finding names (0090), and
// why output was not fully checked (0091). Scoped by user_id by hand: the export client
// may be the service role, which bypasses RLS. A database before 0089 has nothing to
// export; an older one is read without the columns it lacks, a column at a time, as the
// tables above fall back.
const INJECTION_FINDING_COLUMNS_0089 =
  "id,user_id,agent_id,created_at,surface,source,path,families,severity,detector,normalization_version,content_hmac,provider,model";
const INJECTION_FINDING_COLUMNS_BY_AGE = [`${INJECTION_FINDING_COLUMNS_0089},tool_name,gap`, `${INJECTION_FINDING_COLUMNS_0089},tool_name`, INJECTION_FINDING_COLUMNS_0089];

async function loadInjectionFindings(db: SupabaseClient, userId: string): Promise<unknown[]> {
  const rows: unknown[] = [];
  let age = 0;
  let columns = INJECTION_FINDING_COLUMNS_BY_AGE[age]!;
  for (let start = 0; ; start += PAGE_SIZE) {
    const page_ = (select: string) =>
      db
        .from("injection_findings")
        .select(select)
        .eq("user_id", userId)
        .order("created_at", { ascending: true })
        .order("id", { ascending: true })
        .range(start, start + PAGE_SIZE - 1) as unknown as Promise<{ data: unknown[] | null; error: { code?: string } | null }>;
    let { data, error } = await page_(columns);
    while (["42703", "PGRST204"].includes(error?.code ?? "") && age < INJECTION_FINDING_COLUMNS_BY_AGE.length - 1) {
      columns = INJECTION_FINDING_COLUMNS_BY_AGE[++age]!;
      ({ data, error } = await page_(columns));
    }
    if (error) {
      if (["42P01", "PGRST205"].includes(error.code ?? "")) return [];
      throw new Error("account_export_injectionFindings_unavailable");
    }
    const page = data ?? [];
    rows.push(...page);
    if (page.length < PAGE_SIZE) return rows;
  }
}

async function loadBetaExport(admin: SupabaseClient | undefined, userId: string) {
  if (!admin) return { application: null, invitations: [], feedback: null };
  const { data: application, error: applicationError } = await admin
    .from("beta_applications")
    .select("id,email_normalized,integration,provider,monthly_call_bucket,use_case,status,contact_consent_at,created_at,updated_at")
    .eq("user_id", userId)
    .maybeSingle();
  if (applicationError) {
    if (["42P01", "PGRST205"].includes(applicationError.code ?? "")) {
      return { application: null, invitations: [], feedback: null };
    }
    throw new Error("account_export_beta_unavailable");
  }
  if (!application) return { application: null, invitations: [], feedback: null };
  const [{ data: invitations, error: inviteError }, { data: feedback, error: feedbackError }] =
    await Promise.all([
      admin.from("beta_invites").select("id,application_id,expires_at,sent_at,claimed_at,redeemed_at,revoked_at,created_at").eq("application_id", application.id).order("created_at", { ascending: true }),
      admin.from("beta_feedback").select("id,application_id,setup_rating,feedback,contact_permitted,created_at,updated_at").eq("user_id", userId).maybeSingle(),
    ]);
  if (inviteError || feedbackError) throw new Error("account_export_beta_unavailable");
  return { application, invitations: invitations ?? [], feedback: feedback ?? null };
}

export async function loadAccountExport(db: SupabaseClient, user: User, admin: SupabaseClient) {
  // The recovery-code count is the one figure here that no browser role may read
  // for itself: 0031 revoked SELECT on `mfa_recovery_codes` from `authenticated`
  // because the grant handed out `code_hash` — the offline verifier — to anyone
  // who asked PostgREST for that column instead of the count. So it comes from
  // the service role, scoped by the verified `user.id` rather than by RLS. The
  // export ships the COUNT and never the hashes; see the `exclusions` list below.
  // `admin` is REQUIRED for that reason — it used to be optional, and a defaulted
  // `admin ?? db` here would fall back to the user client and 503 the whole export
  // with `account_export_profile_unavailable`, which says nothing about the cause.
  const [{ data: profile, error: profileError }, { count: recoveryCodeCount, error: mfaError }] =
    await Promise.all([
      db
        .from("users")
        .select(
          "id,email,plan,created_at,username,display_name,bio,website_url,company,timezone,profile_public,avatar_path,updated_at"
        )
        .eq("id", user.id)
        .maybeSingle(),
      admin.from("mfa_recovery_codes").select("id", { count: "exact", head: true }).eq("user_id", user.id),
    ]);
  if (profileError || mfaError) throw new Error("account_export_profile_unavailable");

  const [entries, beta, reportedCalls, injectionFindings] = await Promise.all([
    Promise.all(ACCOUNT_EXPORT_TABLES.map(async (spec) => [spec.key, await readAllRows(db, user, spec)] as const)),
    loadBetaExport(admin, user.id),
    loadReportedCalls(db, user.id),
    loadInjectionFindings(db, user.id),
  ]);
  const data = Object.fromEntries(entries) as ExportRows;
  return {
    schemaVersion: ACCOUNT_EXPORT_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    account: {
      id: user.id,
      email: user.email ?? profile?.email ?? null,
      plan: profile?.plan ?? null,
      createdAt: profile?.created_at ?? user.created_at ?? null,
      mfaRecoveryCodeCount: recoveryCodeCount ?? 0,
    },
    // Everything the operator typed about themselves, including which of it was
    // public. `avatar_key` is deliberately absent: it is a live capability
    // token for /avatars/<key>, so putting it in a file people email around
    // would hand out a working URL. Whether an avatar EXISTS is the useful
    // fact, and that is what `avatar` reports.
    profile: {
      handle: profile?.username ?? null,
      displayName: profile?.display_name ?? null,
      bio: profile?.bio ?? null,
      websiteUrl: profile?.website_url ?? null,
      company: profile?.company ?? null,
      timezone: profile?.timezone ?? null,
      isPublic: profile?.profile_public === true,
      avatar: profile?.avatar_path ? "stored" : null,
      updatedAt: profile?.updated_at ?? null,
    },
    data: { ...data, reportedCalls, injectionFindings, beta },
    exclusions: [
      "Provider credential plaintext and Vault references",
      "Direct Agent Key and control API key hashes",
      "MFA recovery-code hashes and owner-verification tokens",
      "Raw and hashed beta invitation tokens",
      "Ephemeral Redis counters, nonces and caches",
      "Avatar image bytes and the avatar capability token",
    ],
  };
}

export async function purgeAccountRuntimeState(
  r: Redis,
  userId: string,
  agentIds: string[],
  controlApiKeyIds: string[],
  missionIds: string[] = []
): Promise<void> {
  // Ownership is a complete colon-delimited UUID, regardless of namespace.
  // A handwritten family list drifted from gateway writers (policy4/cred/endpoint).
  // Scan both positions so adding a new owned namespace cannot silently escape.
  const exact = new Set<string>();
  const ids = [userId, ...agentIds, ...controlApiKeyIds, ...missionIds];
  const owned = new Set(ids);
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  for (const id of ids) {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("invalid_cleanup_id");
    for (const pattern of [`*:${id}`, `*:${id}:*`]) {
      for (const key of await scanKeys(r, pattern)) {
        // Keep the deletion barrier: even a late cache fill must stay refused.
        // The first identity UUID is the owner; later fields can contain client-
        // declared session/subagent ids, including another tenant's UUID. Never
        // erase another agent's stop just because its session embeds this id.
        const owner = key.split(":").find(part => uuid.test(part) || owned.has(part));
        if (owner && owned.has(owner) && key !== `killswitch:tenant:${userId}`) exact.add(key);
      }
    }
  }


  const pipe = r.pipeline();
  const keys = [...exact];
  if (keys.length) pipe.del(...keys);
  for (const agentId of agentIds) pipe.srem("killswitch:denylist", agentId);
  await pipe.exec();
}
