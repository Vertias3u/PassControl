import { redirect } from "next/navigation";
import { DashboardShell } from "@/components/dashboard/DashboardShell";
import { SystemHealthRefresh } from "@/components/dashboard/SystemHealthRefresh";
import { SystemHealthRestricted } from "@/components/dashboard/SystemHealthRestricted";
import { SystemHealthSnapshotView } from "@/components/dashboard/SystemHealthSnapshot";
import { getSystemHealthSnapshot } from "@/lib/system-health";
import { getCachedSystemHealthSnapshot } from "@/lib/system-health/cache";
import { systemOperatorGate } from "@/lib/system-health/operator";
import { operatorEmails } from "@/lib/operator-allowlist";

export const dynamic = "force-dynamic";
export const metadata = { title: "System health" };

export default async function SystemHealthPage({
  searchParams,
}: {
  searchParams: Promise<{ refresh?: string | string[] }>;
}) {
  const gate = await systemOperatorGate();

  // Redirect only where the destination can actually resolve the refusal:
  // /login for no session, /login/verify for a session that can still step up.
  // Every other refusal is explained in place. Bouncing them to /dashboard was
  // silent — an authorized-looking operator lost the page with no way to learn
  // whether they were unauthorized or the instance was never configured.
  if (!gate.ok) {
    if (gate.reason === "unauthenticated") redirect("/login");
    if (gate.reason === "step_up_required") redirect("/login/verify");
    if (!gate.user) redirect("/dashboard");
    return (
      <DashboardShell
        userId={gate.user.id}
        active="system"
        showBetaOperator={operatorEmails().has(gate.user.email?.trim().toLowerCase() ?? "")}
        eyebrow=""
        title="System health"
        description="This surface is limited to the operators a deployment names."
        contentClassName="pc-agent-content"
      >
        <SystemHealthRestricted reason={gate.reason} />
      </DashboardShell>
    );
  }

  const params = await searchParams;
  // Normal navigation reuses an instance-level snapshot for 45 seconds. The
  // existing operator control opts into the deeper uncached probes explicitly.
  const snapshot = typeof params.refresh === "string"
    ? await getSystemHealthSnapshot()
    : await getCachedSystemHealthSnapshot();
  return (
    <DashboardShell
      userId={gate.user.id}
      active="system"
      showBetaOperator={operatorEmails().has(gate.user.email?.trim().toLowerCase() ?? "")}
      eyebrow=""
      title="System health"
      description="Is everything working? A safe, point-in-time view of local wiring and dependencies."
      actions={<SystemHealthRefresh />}
      migrationHealth={snapshot.migrations}
      contentClassName="pc-agent-content"
    >
      <SystemHealthSnapshotView snapshot={snapshot} />
    </DashboardShell>
  );
}
