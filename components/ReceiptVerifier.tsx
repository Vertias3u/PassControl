"use client";
// The public receipt verifier — sdk/verify.ts, with a face.
//
// ── Everything here runs in the browser, and that is the product ─────────────
//
// The pasted receipt never leaves this browser. The only network call this makes is
// to the issuer's own /.well-known/jwks.json for its public keys. That is not a
// privacy nicety bolted on afterwards; it is the claim the page is making. A
// verifier you have to trust is not a verifier, so this page runs the *same*
// exported function a third party runs on their own machine, and anyone can
// open devtools and watch it do so.
//
// ── The reveal floor, and why it is not a lie ────────────────────────────────
//
// Every row below is a check that actually ran, and every duration shown is the
// real one. The one thing the UI adds is a FLOOR on how fast rows appear
// (REVEAL_FLOOR_MS), so that eight checks resolving in nine milliseconds are
// still legible. The checks are never slowed down — results that already
// happened are revealed on a paced timeline, and a step that genuinely takes
// longer (the key fetch will) simply waits for the real thing and reports it.
//
// The distinction matters more here than on most pages. On a product whose
// entire pitch is "do not take our word for it", a progress bar that invents
// duration to look busy is precisely the wrong lie to tell.
import { issuerReach } from "@/lib/verify/issuer-reach";
import { ChevronDown } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPassportSigil } from "@/lib/passport-art";
import {
  applyStep,
  describeCall,
  describeTokenUse,
  describeReceiptAuthentication,
  describeFailure,
  describeOwner,
  describeLineage,
  describeInjection,
  describeFailover,
  describeVerdict,
  formatCost,
  formatSignedAt,
  initialStepRows,
  peekArtifact,
  preflight,
  rowsFailingAt,
  STEP_ORDER,
  type FailureKind,
  type FailurePresentation,
  type PeekResult,
  type RowState,
  type StepRow,
} from "@/lib/verify/receipt-view";
import { verifyReceipt, type ReceiptClaims, type ReceiptFinality, type VerifyStep, type VerifyStepName } from "@/sdk/verify";

function receiptVerifierIntro(): string {
  return "Paste a signed receipt. It is checked here and never leaves this browser. The only requests made are to the issuer’s own address, for the public keys they publish and the checkpoint proof of this receipt’s ID.";
}

const REVEAL_FLOOR_MS = 180;

const STEP_LABELS: Record<VerifyStepName, string> = {
  parse: "Reads as a signed artifact",
  algorithm: "Uses the signature algorithm for this version",
  type: "Typed as a call receipt",
  issuer: "Names an issuer we can look up",
  version: "A version this page understands",
  jwks: "Fetched the issuer's public keys",
  key: "Signed with a key that issuer publishes",
  signature: "Signature matches the contents",
};

/** Screen readers get the state as a word; the glyph is decoration. */
const stepLabel = (name: VerifyStepName, reason?: string) =>
  reason === "claims" ? "Signed claims are consistent" : STEP_LABELS[name];

const STATE_WORDS: Record<RowState, string> = {
  waiting: "not started",
  active: "checking",
  pass: "passed",
  fail: "failed",
  "not-reached": "not reached",
};

/**
 * Reduced motion is not only about CSS. Pacing the reveal is itself animation,
 * so someone who has asked for less of it gets every result at once.
 */
const revealFloorMs = (): number =>
  typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    ? 0
    : REVEAL_FLOOR_MS;

type Outcome =
  | { kind: "ok"; claims: ReceiptClaims; finality?: ReceiptFinality; totalMs: number }
  | { kind: "failed"; presentation: FailurePresentation; totalMs: number };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function Sigil({ passportId, label }: { passportId: string; label?: string }) {
  const sigil = createPassportSigil(passportId);
  return (
    <svg
      className="pcv-sigil h-14 w-14 shrink-0 rounded-lg border border-border"
      viewBox="0 0 112 112"
      role="img"
      aria-label={label ?? "Mark derived from this passport's public key"}
      xmlns="http://www.w3.org/2000/svg"
    >
      <rect width="112" height="112" rx="12" fill={sigil.background} />
      {sigil.cells.map((cell, index) => (
        <rect
          key={`${cell.x}-${cell.y}-${index}`}
          style={{ ["--i" as string]: index }}
          x={10 + cell.x * 13}
          y={10 + cell.y * 13}
          width="11"
          height="11"
          rx={(cell.x + cell.y + index) % 3 === 0 ? 5.5 : 2.5}
          fill={(cell.x + cell.y) % 3 === 0 ? sigil.accent : sigil.foreground}
        />
      ))}
    </svg>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1.5 py-3.5 first:pt-0 last:pb-0 sm:grid-cols-[150px_minmax(0,1fr)] sm:gap-4">
      <dt className="m-0 text-xs font-medium leading-6 text-muted-foreground">{label}</dt>
      <dd className="m-0 min-w-0 text-sm text-foreground">{children}</dd>
    </div>
  );
}

export function ReceiptVerifier({ localIssuer, localRootThumbprint }: { localIssuer?: string; localRootThumbprint?: string } = {}) {
  const [input, setInput] = useState("");
  const [rootPin, setRootPin] = useState("");
  const [peek, setPeek] = useState<PeekResult | null>(null);
  const [rows, setRows] = useState<StepRow[]>(initialStepRows);
  const [running, setRunning] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [copied, setCopied] = useState(false);
  /** Announced to screen readers; the glyphs and colours carry nothing for them. */
  const [said, setSaid] = useState("");
  const runId = useRef(0);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (copyTimer.current) clearTimeout(copyTimer.current);
  }, []);

  const onInput = (value: string) => {
    setInput(value);
    setOutcome(null);
    setRows(initialStepRows());
    setPeek(value.trim() ? peekArtifact(value) : null);
  };

  const run = useCallback(async (jws: string, pin = "") => {
    const id = ++runId.current;
    const stale = () => runId.current !== id;

    setOutcome(null);
    setRows(initialStepRows());
    setRunning(true);
    setSaid("Checking receipt.");

    const trimmed = jws.trim();

    // Settled locally, and therefore settled without a network call at all —
    // including the issuer check, because `iss` comes from an unverified payload
    // and is a string the receipt's author chose until a signature says
    // otherwise. preflight() mirrors the verifier's gate order exactly, and a
    // test cross-checks it against the real verifier rather than against a
    // second copy of the same assumptions.
    const local = preflight(trimmed);
    if (local) {
      const presentation = describeFailure(local.reason, local.step);
      setRows(rowsFailingAt(local.step));
      setOutcome({ kind: "failed", presentation, totalMs: 0 });
      setSaid(presentation.title);
      setRunning(false);
      return;
    }

    const issuer = peekArtifact(trimmed).issuer!;
    const origin = new URL(issuer).origin;
    const root = pin || (origin === localIssuer ? localRootThumbprint : undefined);
    const queue: VerifyStep[] = [];
    let settled = false;
    const floor = revealFloorMs();

    const finished = verifyReceipt(trimmed, {
      trustedIssuers: [issuer],
      pinnedRoots: root ? { [origin]: root } : undefined,
      onStep: (step) => queue.push(step),
    }).finally(() => {
      settled = true;
    });

    // Presenter: drains real results onto a paced timeline. It never invents a
    // result and never outruns one — if the queue is empty it waits for the
    // verifier, however long that takes.
    let shown = 0;
    while (shown < STEP_ORDER.length) {
      if (shown >= queue.length) {
        if (settled) break;
        await sleep(16);
        continue;
      }
      const step = queue[shown]!;
      // `at` is bound HERE, not read inside the updater. React invokes updaters
      // during a later render, by which point `shown` has moved on — reading it
      // in there put every result on the following row, so a forged receipt
      // rendered "Signature matches the contents ✓". See tests/receipt-steps.
      const at = shown;
      if (stale()) return;
      setRows((prev) => applyStep(prev, at, step));
      setSaid(
        `Check ${shown + 1} of ${STEP_ORDER.length}, ${stepLabel(step.step, step.reason)}: ${
          step.ok ? "passed" : "failed"
        }.`
      );
      shown++;
      if (!step.ok) break;
      if (floor) await sleep(floor);
    }

    // verifyReceipt is written never to reject, so this should be unreachable.
    // Unreachable is not the same as impossible, and the cost of being wrong is
    // a page stuck on "Checking…" with no way back — so it is handled.
    let result: Awaited<typeof finished>;
    try {
      result = await finished;
    } catch {
      if (stale()) return;
      setRows(rowsFailingAt(STEP_ORDER[Math.min(shown, STEP_ORDER.length - 1)]!));
      setOutcome({
        kind: "failed",
        presentation: describeFailure("unexpected_error" as never),
        totalMs: queue.reduce((sum, step) => sum + step.ms, 0),
      });
      setSaid("The receipt could not be checked.");
      setRunning(false);
      return;
    }

    if (stale()) return;

    // The sum of the real check durations, NOT wall clock. Wall clock includes
    // the paced reveal (and, in a background tab, Chrome's 1s timer clamp), so
    // it reported seconds for milliseconds of work — inventing duration on the
    // one page that promises it never will. This total is addable: a reader can
    // sum the rows on screen and land on it.
    const totalMs = queue.reduce((sum, step) => sum + step.ms, 0);
    // The gate that actually failed, so the copy can distinguish "nothing was
    // compared" from "the comparison failed".
    const failedAt = queue.at(-1)?.step;
    const presentation = result.ok ? null : describeFailure(result.reason, failedAt);
    setOutcome(
      result.ok
        ? { kind: "ok", claims: result.claims, finality: result.finality, totalMs }
        : { kind: "failed", presentation: presentation!, totalMs }
    );
    setSaid(result.ok ? "The signature is genuine." : presentation!.title);
    setRunning(false);
  }, [localIssuer, localRootThumbprint]);

  // A receipt in the URL fragment verifies on arrival. Fragments are never sent
  // to the server, so a shared link carries the receipt to its reader without it
  // ever passing through this deployment — the page's privacy claim, made usable.
  useEffect(() => {
    const fragment = window.location.hash.replace(/^#/, "");
    if (!fragment) return;
    const decoded = decodeURIComponent(fragment);
    setInput(decoded);
    setPeek(peekArtifact(decoded));
    void run(decoded);
  }, [run]);

  const copyLink = async () => {
    const url = `${window.location.origin}${window.location.pathname}#${encodeURIComponent(input.trim())}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard permission denied. The link is not lost — the receipt is still
      // in the box — so there is nothing worth interrupting the reader over.
    }
  };

  const disabled = running || !input.trim();

  return (
    <div className="pcv grid min-w-0 gap-6">
      <section className="rounded-xl border border-border bg-card p-5 sm:p-6">
        <form
          className="grid min-w-0 gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void run(input, rootPin.trim());
          }}
        >
          <label htmlFor="receipt" className="text-sm font-semibold text-foreground">
            Signed receipt
          </label>
          <textarea
            id="receipt"
            rows={5}
            spellCheck={false}
            autoComplete="off"
            value={input}
            onChange={(e) => onInput(e.target.value)}
            placeholder="eyJhbGciOiJFZERTQSIs… (one long line, two dots in it)"
            className="w-full min-w-0 resize-y rounded-lg border border-border bg-background px-3 py-2 font-mono text-xs leading-5 text-foreground outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          />

          <label className="grid gap-1 text-sm text-foreground">
            Post-quantum root thumbprint
            <input
              value={rootPin}
              onChange={(e) => setRootPin(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              placeholder="Only for another issuer: paste the root thumbprint it publishes"
              className="w-full min-w-0 rounded-lg border border-border bg-background px-3 py-2 font-mono text-xs"
            />
          </label>

          {peek ? <PeekHint peek={peek} /> : null}

          <div className="flex flex-wrap items-center gap-3 pt-1">
            <button
              type="submit"
              disabled={disabled}
              className="inline-flex min-h-10 w-fit items-center justify-center rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              {running ? "Checking…" : "Verify receipt"}
            </button>
            {outcome ? (
              <button
                type="button"
                onClick={() => void copyLink()}
                className="inline-flex min-h-10 w-fit items-center justify-center rounded-lg border border-border bg-transparent px-4 py-2 text-sm font-semibold text-foreground transition-colors hover:border-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                {copied ? "Link copied" : "Copy shareable link"}
              </button>
            ) : null}
          </div>
        </form>

        <div className="mt-4 border-t border-border">
          <details className="pc-disclosure pc-disclosure--inline">
            <summary className="pc-disclosure__summary">
              <span className="pc-disclosure__text">
                <strong>Where this check runs</strong>
              </span>
              <ChevronDown className="pc-disclosure__chevron" aria-hidden="true" />
            </summary>
            <p className="m-0 max-w-prose pb-1 text-xs leading-5 text-muted-foreground">
              {receiptVerifierIntro()}
            </p>
          </details>
        </div>
      </section>

      {!running && !outcome && !peek ? (
        <p className="m-0 max-w-prose text-sm text-muted-foreground" data-empty-state="receipt">
          Nothing checked yet. Paste a signed receipt above to verify it.
        </p>
      ) : null}

      <p className="sr-only" role="status" aria-live="polite">
        {said}
      </p>

      {outcome?.kind === "ok" ? <ReceiptDocument claims={outcome.claims} finality={outcome.finality} /> : null}
      {outcome?.kind === "failed" ? <Failure presentation={outcome.presentation} /> : null}
      {running || outcome ? (
        <Inspection
          rows={rows}
          totalMs={outcome && !running ? outcome.totalMs : null}
          kind={outcome?.kind === "failed" && !running ? outcome.presentation.kind : null}
        />
      ) : null}
    </div>
  );
}

function PeekHint({ peek }: { peek: PeekResult }) {
  // Read locally, before any network call, so the most likely mistake — pasting
  // an agent token — is named up front instead of arriving as "wrong type"
  // after a round trip, which reads like the receipt itself is broken.
  const message =
    peek.kind === "receipt"
      ? peek.issuer
        ? `A receipt claiming to come from ${peek.issuer}. Nothing is proven yet.`
        : "A receipt, but it names no issuer — there is nowhere to fetch a key from."
      : peek.kind === "agent_token"
        ? "This is an agent-to-agent token, not a call receipt. This page checks receipts."
        : peek.kind === "other_jws"
          ? "This is a signed token, but not one PassControl issues."
          : "This does not look like a receipt. A receipt is one long line with exactly two dots in it.";

  return (
    <p
      className={`m-0 max-w-prose break-words text-xs leading-5 ${peek.kind === "receipt" ? "text-muted-foreground" : "text-warning"}`}
    >
      {message}
    </p>
  );
}

function Inspection({
  rows,
  totalMs,
  kind,
}: {
  rows: StepRow[];
  totalMs: number | null;
  kind: FailureKind | null;
}) {
  const passed = rows.filter((r) => r.state === "pass").length;
  // The rail follows the KIND of failure, not merely the fact that a row failed.
  // An unreachable key list is our outage, not the receipt's fault, and a red bar
  // above a card that says "this says nothing about the receipt itself" reads as
  // an accusation anyway — undoing the forged/unchecked split one element above
  // where it was carefully made.
  const rail =
    kind === "forged"
      ? "bg-destructive"
      : kind === "unchecked"
        ? "bg-muted-foreground"
        : totalMs === null
          ? "bg-border"
          : "bg-emerald-500/80";
  return (
    <section
      data-kind={kind ?? undefined}
      className="pcv-sequence overflow-hidden rounded-xl border border-border bg-card"
    >
      <div className={`h-1 w-full ${rail}`} aria-hidden="true" />
      <div className="p-5 sm:p-6">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <h2 className="m-0 text-sm font-semibold text-foreground">Checks</h2>
          {/* The sequence needs an ending, but the list stays open: collapsing it
              would hide the evidence, which is the one thing this page is for. */}
          {totalMs === null ? null : (
            <p className="m-0 font-mono text-xs tabular-nums text-muted-foreground">
              {passed} of {rows.length} checks passed · {totalMs.toFixed(1)} ms
            </p>
          )}
        </div>
        {/* The list itself is not a live region: it rewrites on every step, and
            a screen reader would re-read all eight rows each time. One status
            line announcing just what changed is the readable equivalent of
            watching a row tick over. */}
        <ol
          className="mt-3 mb-0 grid list-none divide-y divide-border p-0"
          aria-label="Verification checks"
        >
          {rows.map((row, i) => (
            <li
              key={row.name}
              data-state={row.state}
              style={{ ["--i" as string]: i }}
              className="pcv-step grid grid-cols-[1.25rem_minmax(0,1fr)_auto] items-center gap-3 py-2.5 text-sm first:pt-1 last:pb-0"
            >
              <span className="pcv-mark" aria-hidden="true" />
              <span className="pcv-label min-w-0 break-words">
                {stepLabel(row.name, row.reason)}
                <span className="sr-only"> — {STATE_WORDS[row.state]}</span>
              </span>
              <span className="pcv-ms font-mono text-xs tabular-nums text-muted-foreground">
                {row.state === "not-reached"
                  ? "not reached"
                  : row.ms === null
                    ? ""
                    : `${row.ms.toFixed(1)} ms`}
              </span>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

const finalityLabels = {
  pq_final: { state: "pq-final", text: "Post-quantum final" },
  pending: { state: "pending", text: "Sealing within the hour" },
  unverified: { state: "unverified", text: "Checkpoint finality unverified" },
};

export function ReceiptDocument({ claims, finality }: { claims: ReceiptClaims; finality?: ReceiptFinality }) {
  const verdict = describeVerdict(claims.res.status, claims.res.http);
  const authentication = describeReceiptAuthentication(claims);
  const owner = describeOwner(claims.own ?? null);
  const cost = formatCost(claims.cost, claims.unp);
  const failover = describeFailover(claims.why);
  const lineage = describeLineage(claims.ctx);
  const injection = describeInjection(claims.inj);
  const tone =
    verdict.tone === "clear"
      ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-400"
      : verdict.tone === "denied"
        ? "border-destructive/50 bg-destructive/15 text-red-400"
        : "border-amber-500/40 bg-amber-500/10 text-amber-400";

  return (
    <section className="pcv-document overflow-hidden rounded-xl border border-border bg-card">
      {/* The rail answers "is this receipt real", so it stays green even when the
          verdict inside is a refusal — a genuine receipt recording a blocked
          call is a good outcome, not a broken one. The verdict badge below
          carries the other question. Do not couple them. */}
      <div className="h-1 w-full bg-emerald-500/80" aria-hidden="true" />

      <div className="border-b border-border p-5 sm:p-6">
        <div className="flex flex-wrap items-start gap-4">
          <Sigil
            passportId={authentication.keyId ?? authentication.subject}
            label={
              claims.auth?.kind === "gateway_ending"
                ? "Mark for the gateway ending"
                : authentication.keyId
                  ? "Mark derived from this Direct Agent Key identity"
                  : undefined
            }
          />
          <div className="min-w-0 flex-1">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-0.5 text-xs font-semibold text-emerald-400">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" aria-hidden="true" />
              Signature matches
            </span>
            {finality && (
              <span data-state={finalityLabels[finality].state} className="ml-2 inline-flex rounded-full border border-border px-2.5 py-0.5 text-xs font-semibold text-foreground">
                {finalityLabels[finality].text}
              </span>
            )}
            <h2 className="mt-2.5 mb-0 text-xl font-semibold leading-7 text-foreground">
              The signature is genuine.
            </h2>
            {/* Two claims, never one badge. We can vouch for the mathematics; we
                cannot vouch for the party, and pretending otherwise would launder
                an unknown issuer's word through the verifier's own domain. */}
            <p className="mt-2 mb-0 max-w-prose text-sm leading-6 text-muted-foreground">
              This receipt was signed by{" "}
              <strong className="break-all font-semibold text-foreground">{claims.iss}</strong>{" "}
              using a key they publish, and nothing in it has been altered since. Whether you
              trust that issuer is your own judgement — this page does not vouch for them.
            </p>
            {/* T3-1: a local issuer verified here because this browser can reach
                it. That is real, and it is also the whole audience. */}
            {issuerReach(String(claims.iss)) === "local" ? (
              <p
                className="mt-2 mb-0 max-w-prose text-sm leading-6 text-muted-foreground"
                data-receipt-issuer-reach="local"
              >
                That issuer is a local address. The receipt verified in this browser because this machine can
                reach it; someone on another machine cannot fetch its keys to check the same receipt.
              </p>
            ) : null}
            <p className="mt-2.5 mb-0 max-w-prose text-sm leading-6 text-muted-foreground">
              {claims.auth?.kind !== "gateway_ending" ? (
                <><strong className="font-semibold text-foreground">{authentication.label}.</strong>{" "}</>
              ) : null}
              {authentication.detail}
            </p>
          </div>
        </div>
      </div>

      <div className="grid gap-5 p-5 sm:p-6">
        <dl className="m-0 divide-y divide-border text-sm">
          <Fact label="Verdict recorded">
            <span
              className={`inline-flex rounded-full border px-2.5 py-0.5 text-xs font-semibold ${tone}`}
            >
              {verdict.label}
            </span>
            <span className="mt-1.5 block max-w-prose text-xs leading-5 text-muted-foreground">
              {verdict.detail}
            </span>
          </Fact>

          <Fact label="Call">
            <span className="break-all font-mono text-[0.8rem] leading-5">{describeCall(claims)}</span>
          </Fact>

          <Fact label="Cost recorded">
            <span className="font-semibold">{cost.primary}</span>
            <span className="mt-1 block max-w-prose text-xs leading-5 text-muted-foreground">
              {describeTokenUse(claims.use)}
              {cost.exact ? ` · ${cost.exact}` : ""}
            </span>
          </Fact>

          <Fact label={authentication.subjectLabel}>
            <span className="break-all font-mono text-[0.8rem] leading-5 text-foreground">
              {authentication.subject}
            </span>
            {authentication.keyId ? (
              <span className="mt-1 block break-all font-mono text-xs text-muted-foreground">
                {authentication.keyIdLabel} {authentication.keyId}
              </span>
            ) : null}
          </Fact>

          <Fact label="Signed">{formatSignedAt(claims.iat)}</Fact>

          <Fact label="Total time">
            <span className="font-semibold">{claims.lat.toLocaleString("en-GB")} ms</span>
            <span className="mt-1 block max-w-prose text-xs leading-5 text-muted-foreground">
              measured by the gateway · provider time included
            </span>
          </Fact>

          <Fact label="Owner">
            {owner ? (
              <>
                <span className="break-words font-semibold text-foreground">{owner.subject}</span>
                <span className="mt-1 block max-w-prose text-xs leading-5 text-muted-foreground">
                  {owner.note}
                </span>
              </>
            ) : (
              <span className="max-w-prose text-sm text-muted-foreground">
                The issuer publishes no owner for this agent.
              </span>
            )}
          </Fact>

          {lineage ? (
            <div
              className="grid gap-1.5 py-3.5 sm:grid-cols-[150px_minmax(0,1fr)] sm:gap-4"
              data-lineage="declared"
            >
              <dt className="m-0 text-xs font-medium leading-6 text-muted-foreground">Session</dt>
              <dd className="m-0 min-w-0">
                <span className="break-all font-mono text-[0.8rem] leading-5 text-foreground">
                  {lineage.session}
                </span>
                <span className="text-sm text-foreground"> · {lineage.who}</span>
                <span className="mt-1 block max-w-prose text-xs leading-5 text-muted-foreground">
                  {lineage.note[0]!.toUpperCase() + lineage.note.slice(1)}. Any program on the same machine could send
                  different values; they group calls, and the identity above still says which agent made this one.
                </span>
              </dd>
            </div>
          ) : null}

          {injection ? (
            <div
              className="grid gap-1.5 py-3.5 sm:grid-cols-[150px_minmax(0,1fr)] sm:gap-4"
              data-injection="found"
            >
              <dt className="m-0 text-xs font-medium leading-6 text-muted-foreground">
                Injection guard
              </dt>
              <dd className="m-0 min-w-0">
                <span className="text-sm text-foreground">{injection.summary}</span>
                <ul className="m-0 mt-1 list-none p-0 text-sm text-foreground">
                  {injection.kinds.map((kind, i) => (
                    <li key={i}>{kind}</li>
                  ))}
                </ul>
                <span className="mt-1 block max-w-prose text-xs leading-5 text-muted-foreground">
                  Flagged by the issuer&apos;s detector ({injection.detector}). A tell is a hint, not proof, and the
                  receipt names kinds only, never the text.
                </span>
              </dd>
            </div>
          ) : null}

          {claims.req ? (
            <Fact label="Request fingerprint">
              <span className="break-all font-mono text-[0.8rem] leading-5 text-foreground">
                {claims.req.alg} {claims.req.dig}
                <span className="text-muted-foreground"> ({claims.req.len} bytes)</span>
              </span>
            </Fact>
          ) : null}
        </dl>

        {/* Only on a receipt that followed a failed attempt. It is placed
            outside the fact list because it is not a fact about THIS call — it
            is a pointer at another one, and on two of the four reasons it is a
            prompt to go and check a second invoice. */}
        {failover ? (
          <div
            className="rounded-lg border border-amber-500/45 bg-amber-500/10 p-4"
            data-state={failover.mayHaveBeenCharged ? "chain-billable" : "chain"}
          >
            <p className="m-0 text-xs font-semibold text-amber-400">This was a second attempt</p>
            <p className="mt-1.5 mb-0 max-w-prose text-sm font-semibold leading-6 text-foreground">
              {failover.label}
            </p>
            <p className="mt-1 mb-0 max-w-prose text-sm leading-6 text-muted-foreground">
              {failover.detail}
            </p>
            {typeof claims.prev === "string" && claims.prev ? (
              <>
                <p className="mt-3 mb-0 text-xs font-medium text-muted-foreground">
                  Receipt for the attempt this replaced
                </p>
                {/* Plain text, never a link: `prev` comes out of a payload
                    signed by whoever the reader chose to trust, and building an
                    href from it would hand an untrusted string to the browser.
                    Paste it above to check it on its own. */}
                <p className="mt-1 mb-0 break-all font-mono text-[0.8rem] leading-5 text-foreground">
                  {claims.prev}
                </p>
              </>
            ) : null}
          </div>
        ) : null}

        <p className="m-0 max-w-prose border-t border-border pt-4 text-xs leading-5 text-muted-foreground">
          A receipt records the request and the gateway&rsquo;s decision about it. It does not
          record what the provider replied, and the absence of a receipt proves nothing — it
          is not a complete ledger of everything an agent did.
        </p>
      </div>
    </section>
  );
}

function Failure({ presentation }: { presentation: FailurePresentation }) {
  const forged = presentation.kind === "forged";
  return (
    <section
      className={`pcv-document overflow-hidden rounded-xl border bg-card ${
        forged ? "border-destructive/65" : "border-border"
      }`}
    >
      <div
        className={`w-full ${forged ? "h-2 bg-destructive" : "h-1.5 bg-muted-foreground"}`}
        aria-hidden="true"
      />
      <div className={`p-5 sm:p-6 ${forged ? "bg-destructive/15" : "bg-secondary"}`}>
        <span
          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-semibold ${
            forged
              ? "border-destructive/50 bg-destructive/15 text-red-400"
              : "border-border bg-background text-muted-foreground"
          }`}
        >
          <span
            className={`h-1.5 w-1.5 rounded-full ${forged ? "bg-red-400" : "bg-muted-foreground"}`}
            aria-hidden="true"
          />
          {forged ? "Do not rely on this" : "Could not check"}
        </span>
        <h2 className="mt-2.5 mb-0 text-xl font-semibold leading-7 text-foreground">
          {presentation.title}
        </h2>
        <p className="mt-2 mb-0 max-w-prose text-sm leading-6 text-muted-foreground">
          {presentation.body}
          {presentation.docs && <> <a href={presentation.docs} className="underline">Upgrade documentation</a></>}
        </p>
      </div>
    </section>
  );
}
