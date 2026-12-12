"use client";
// The public spend-statement verifier — sdk/verify.ts, with a face.
//
// Everything here runs in the browser, exactly as the receipt verifier does. The
// pasted statement never leaves this page; the only network call is to the
// issuer's own /.well-known/jwks.json for its public keys. That is the claim the
// page is making, so it runs the SAME exported function a third party would run
// on their own machine, and anyone can open devtools and watch it.
//
// THIS PAGE PUBLISHES NOTHING. The visitor supplies the artifact. It is not the
// (deliberately unbuilt) surface that would publish a workspace's statements at
// an address, and no copy here should imply that one exists.
//
// Every outcome carries a `data-state`, because on this product a green suite
// once coexisted with a forged receipt rendering "Signature matches ✓".
import { useCallback, useState } from "react";

import {
  STEP_ORDER,
  initialStepRows,
  rowsFailingAt,
  type FailurePresentation,
  type StepRow,
} from "@/lib/verify/receipt-view";
import {
  describeChain,
  describeCoverage,
  describeStatementFailure,
  formatStatementCost,
  formatWindow,
  peekStatement,
  statementPreflight,
} from "@/lib/verify/statement-view";
import { verifyStatement, type StatementClaims, type VerifyStep } from "@/sdk/verify";

type Outcome =
  | { kind: "valid"; claims: StatementClaims }
  | { kind: "invalid"; presentation: FailurePresentation };

const STEP_LABEL: Record<(typeof STEP_ORDER)[number], string> = {
  parse: "Reads as a signed document",
  algorithm: "Uses the signature algorithm we accept",
  type: "Is a spend statement, not something else",
  issuer: "Names an issuer we can go and ask",
  version: "Is a version this checker understands",
  jwks: "Issuer published its keys",
  key: "Signing key is one the issuer publishes",
  signature: "Signature matches the contents",
};

const STATE_WORD: Record<StepRow["state"], string> = {
  waiting: "not started",
  active: "checking",
  pass: "passed",
  fail: "failed",
  "not-reached": "not reached",
};

export function StatementVerifier() {
  const [input, setInput] = useState("");
  const [rootPin, setRootPin] = useState("");
  const [rows, setRows] = useState<StepRow[]>(initialStepRows);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [running, setRunning] = useState(false);

  const run = useCallback(async () => {
    const trimmed = input.trim();
    if (!trimmed || running) return;
    setRunning(true);
    setOutcome(null);

    // Settle locally first, so the page fails at the row that actually refused
    // it — and so a malformed paste never causes a network call.
    const early = statementPreflight(trimmed);
    if (early) {
      setRows(rowsFailingAt(early.step));
      setOutcome({ kind: "invalid", presentation: describeStatementFailure(early.reason, early.step) });
      setRunning(false);
      return;
    }

    // The issuer the statement NAMES, read by the same decoder the preflight
    // used rather than by an inline base64 expression — padding rules and
    // url-alphabet swaps are exactly where a hand-rolled decode goes wrong, and
    // this one decides which origin we are about to fetch keys from.
    //
    // Trusting the named issuer is the design: this page verifies statements
    // from deployments we have never heard of. `statementPreflight` has already
    // refused anything that is not a fetchable https origin, which is the check
    // that keeps "trust what it claims" from meaning "fetch anything it says".
    const issuer = peekStatement(trimmed).issuer!;
    const seen: VerifyStep[] = [];
    setRows(initialStepRows());
    const result = await verifyStatement(trimmed, {
      trustedIssuers: [issuer],
      pinnedRoots: rootPin.trim() ? { [new URL(issuer).origin]: rootPin.trim() } : undefined,
      onStep: (step) => seen.push(step),
    });

    const failedAt = seen.find((s) => !s.ok);
    setRows(
      failedAt
        ? rowsFailingAt(failedAt.step, failedAt.ms)
        : STEP_ORDER.map((name) => ({
            name,
            state: "pass" as const,
            ms: seen.find((s) => s.step === name)?.ms ?? 0,
          }))
    );
    setOutcome(
      result.ok
        ? { kind: "valid", claims: result.claims }
        : { kind: "invalid", presentation: describeStatementFailure(result.reason, failedAt?.step) }
    );
    setRunning(false);
  }, [input, rootPin, running]);

  return (
    <div className="grid min-w-0 gap-6">
      <section className="grid min-w-0 gap-3 rounded-xl border border-border bg-card p-5 sm:p-6">
        <label htmlFor="statement" className="text-sm font-semibold text-foreground">
          Signed spend statement
        </label>
        {/*
          The placeholder is truncated on purpose, exactly as ReceiptVerifier's
          is: a longer sample matches curate-public.sh's `eyJ[A-Za-z0-9_-]{20,}`
          secret scanner, and a placeholder that looks like a token cannot be
          told from a leaked one at the mirror boundary.
        */}
        <textarea
          id="statement"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          rows={5}
          spellCheck={false}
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

        <div className="pt-1">
          <button
            type="button"
            onClick={run}
            disabled={running || !input.trim()}
            className="inline-flex min-h-10 w-fit items-center justify-center rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            {running ? "Checking…" : "Check statement"}
          </button>
        </div>
      </section>

      {!running && !outcome && !input.trim() ? (
        <p className="m-0 max-w-prose text-sm text-muted-foreground" data-empty-state="statement">
          Nothing checked yet. Paste a signed spend statement above to verify it.
        </p>
      ) : null}

      {outcome?.kind === "valid" ? <ValidStatement claims={outcome.claims} /> : null}
      {outcome?.kind === "invalid" ? <InvalidStatement presentation={outcome.presentation} /> : null}

      {outcome ? (
        <StatementChecks
          rows={rows}
          kind={outcome.kind === "invalid" ? outcome.presentation.kind : null}
        />
      ) : null}
    </div>
  );
}

function StatementChecks({
  rows,
  kind,
}: {
  rows: StepRow[];
  kind: FailurePresentation["kind"] | null;
}) {
  const rail =
    kind === "forged"
      ? "bg-destructive"
      : kind === "unchecked"
        ? "bg-muted-foreground"
        : "bg-emerald-500/80";

  return (
    <section className="overflow-hidden rounded-xl border border-border bg-card">
      <div className={`h-1 w-full ${rail}`} aria-hidden="true" />
      <div className="p-5 sm:p-6">
        <h2 className="m-0 text-sm font-semibold text-foreground">Checks</h2>
        <ol
          className="mt-3 mb-0 grid list-none divide-y divide-border p-0 text-sm"
          data-state="steps"
          aria-label="Verification checks"
        >
          {rows.map((row) => {
            const uncheckedFail = kind === "unchecked" && row.state === "fail";
            return (
              <li
                key={row.name}
                data-step={row.name}
                data-state={row.state}
                className="grid grid-cols-[1.25rem_minmax(0,1fr)_auto] items-center gap-3 py-2.5 first:pt-1 last:pb-0"
              >
                <span
                  aria-hidden="true"
                  className={
                    row.state === "pass"
                      ? "text-center text-emerald-400"
                      : uncheckedFail
                        ? "text-center text-muted-foreground"
                        : row.state === "fail"
                          ? "text-center text-destructive"
                          : "text-center text-muted-foreground"
                  }
                >
                  {row.state === "pass"
                    ? "✓"
                    : uncheckedFail
                      ? "!"
                      : row.state === "fail"
                        ? "✗"
                        : "·"}
                </span>
                <span
                  className={
                    row.state === "not-reached"
                      ? "min-w-0 break-words text-muted-foreground"
                      : row.state === "fail" && !uncheckedFail
                        ? "min-w-0 break-words font-semibold text-destructive"
                        : "min-w-0 break-words text-foreground"
                  }
                >
                  {STEP_LABEL[row.name]}
                  <span className="sr-only"> — {STATE_WORD[row.state]}</span>
                </span>
                <span className="font-mono text-xs tabular-nums text-muted-foreground">
                  {row.state === "not-reached"
                    ? "not reached"
                    : row.ms !== null
                      ? `${row.ms} ms`
                      : ""}
                </span>
              </li>
            );
          })}
        </ol>
      </div>
    </section>
  );
}

function InvalidStatement({ presentation }: { presentation: FailurePresentation }) {
  const forged = presentation.kind === "forged";
  return (
    <section
      className={`overflow-hidden rounded-xl border bg-card text-sm ${
        forged ? "border-destructive/65" : "border-border"
      }`}
      data-state="invalid"
      data-failure={presentation.kind}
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

function ValidStatement({ claims }: { claims: StatementClaims }) {
  const coverage = describeCoverage(claims);
  const chain = describeChain(claims);

  return (
    <section
      className="overflow-hidden rounded-xl border border-border bg-card text-sm"
      data-state="valid"
    >
      <div className="h-1 w-full bg-emerald-500/80" aria-hidden="true" />
      <div className="border-b border-border p-5 sm:p-6">
        <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-0.5 text-xs font-semibold text-emerald-400">
          <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" aria-hidden="true" />
          Signature matches
        </span>
        <h2 className="mt-2.5 mb-0 text-xl font-semibold leading-7 text-foreground">
          Signed by <span className="break-all">{claims.iss}</span>, and unchanged since.
        </h2>
        <p className="mt-2 mb-0 max-w-prose text-sm leading-6 text-muted-foreground">
          Whether you trust that issuer is your own judgement — this confirms the signature and
          commitment, not that the totals add up.
        </p>
      </div>

      <dl className="m-0 divide-y divide-border p-5 text-sm sm:p-6">
        <div className="grid gap-1.5 pb-3.5 sm:grid-cols-[150px_minmax(0,1fr)] sm:gap-4">
          <dt className="m-0 text-xs font-medium leading-6 text-muted-foreground">Window</dt>
          <dd className="m-0 min-w-0 text-foreground" data-field="window">
            {formatWindow(claims.per)}
          </dd>
        </div>
        <div className="grid gap-1.5 py-3.5 sm:grid-cols-[150px_minmax(0,1fr)] sm:gap-4">
          <dt className="m-0 text-xs font-medium leading-6 text-muted-foreground">Workspace</dt>
          <dd className="m-0 min-w-0 break-all font-mono text-xs text-foreground" data-field="sub">
            {claims.sub}
          </dd>
        </div>
        <div className="grid gap-1.5 py-3.5 sm:grid-cols-[150px_minmax(0,1fr)] sm:gap-4">
          <dt className="m-0 text-xs font-medium leading-6 text-muted-foreground">Total</dt>
          <dd className="m-0 min-w-0 font-semibold text-foreground" data-field="cost">
            {formatStatementCost(claims.cost)}
          </dd>
        </div>
        <div className="grid gap-1.5 py-3.5 sm:grid-cols-[150px_minmax(0,1fr)] sm:gap-4">
          <dt className="m-0 text-xs font-medium leading-6 text-muted-foreground">Commitment</dt>
          <dd className="m-0 min-w-0 break-all font-mono text-xs text-foreground" data-field="root">
            {claims.root ?? "none — this window covered no receipts"}
          </dd>
        </div>
        <div className="grid gap-1.5 py-3.5 sm:grid-cols-[150px_minmax(0,1fr)] sm:gap-4">
          <dt className="m-0 text-xs font-medium leading-6 text-muted-foreground">Coverage</dt>
          <dd className="m-0 min-w-0" data-state={`coverage-${coverage.state}`}>
            <p className="m-0 max-w-prose text-foreground">{coverage.headline}</p>
            {coverage.notes.length > 0 ? (
              <ul className="mt-2 mb-0 grid max-w-prose list-disc gap-1 pl-5 text-xs leading-5 text-amber-400">
                {coverage.notes.map((note) => (
                  <li key={note}>{note}</li>
                ))}
              </ul>
            ) : null}
          </dd>
        </div>
        <div className="grid gap-1.5 pt-3.5 sm:grid-cols-[150px_minmax(0,1fr)] sm:gap-4">
          <dt className="m-0 text-xs font-medium leading-6 text-muted-foreground">Chain</dt>
          <dd
            className="m-0 min-w-0 max-w-prose text-muted-foreground"
            data-state={`chain-${chain.state}`}
          >
            {chain.text}
          </dd>
        </div>
      </dl>
    </section>
  );
}
