"use client";

// The approval form for `passcontrol login`.
//
// It reads the code from ONE place: a field the operator types or pastes into.
// Not from location.hash, not from location.search, not from searchParams. That
// restriction is the security property of the whole flow, not a styling choice —
// see app/dashboard/cli/page.tsx for the takeover it prevents, and
// tests/cli-login-shape.test.ts for the guard that keeps it true.
//
// `data-state` on each panel is deliberate: CLAUDE.md records a receipt page
// that displayed "Signature matches ✓" for a FORGED receipt while the whole
// suite was green, because nothing asserted on what actually rendered. A stage
// that is readable from the DOM is a stage that can be checked.
import { useState, useTransition } from "react";
import { ChevronDown, KeyRound } from "lucide-react";
import { approveCliDevice, denyCliDevice, inspectCliDevice } from "@/app/dashboard/actions-client";
import { DeviceApprovalNotice } from "@/components/DeviceApprovalNotice";

type Stage =
  | { kind: "entry" }
  | { kind: "confirm"; code: string; clientName: string; ip: string; requestedAt: string; oneCommand: boolean; oneCommandMinutes?: number }
  | { kind: "done"; clientName: string }
  | { kind: "denied" };

function CliHowItWorks() {
  return (
    <details className="pc-section pc-disclosure pc-disclosure--inline pc-disclosure--help" data-cli-help>
      <summary className="pc-disclosure__summary">
        <span className="pc-disclosure__text">
          <strong>How it works</strong>
        </span>
        <ChevronDown aria-hidden="true" className="pc-disclosure__chevron" />
      </summary>
      <div className="pc-section__body grid gap-3 text-sm leading-6 text-muted-foreground">
        <p className="max-w-prose">
          Codes last 10 minutes. We will never send you a link with the code already filled in — if
          you received one, do not use it.
        </p>
        <p className="max-w-prose">
          Approving a machine login creates a write-scoped control-plane key listed in{" "}
          <a href="/dashboard/settings" className="pc-service-row__link">
            Settings
          </a>
          . You can revoke it there at any time.
        </p>
      </div>
    </details>
  );
}

export function CliDeviceApproval() {
  const [code, setCode] = useState("");
  const [stage, setStage] = useState<Stage>({ kind: "entry" });
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function run(work: () => Promise<void>) {
    setError(null);
    startTransition(async () => {
      try {
        await work();
      } catch (e) {
        setError(e instanceof Error ? e.message : "Something went wrong. Try again.");
      }
    });
  }

  if (stage.kind === "done") {
    return (
      <div className="grid gap-7" data-state="approved">
        <section className="pc-agent-group" aria-label="Device approved">
          <p className="pc-page-lead max-w-prose" data-page-lead>
            Approved. {stage.clientName} now holds a control-plane key.
          </p>
          <dl className="pc-summary-list">
            <div className="pc-summary-list__row">
              <dt className="pc-summary-list__label">Status</dt>
              <dd className="pc-summary-list__value" data-signal="ok">
                Approved · your terminal should have continued on its own
              </dd>
            </div>
            <div className="pc-summary-list__row">
              <dt className="pc-summary-list__label">Device</dt>
              <dd className="pc-summary-list__value">{stage.clientName}</dd>
            </div>
            <div className="pc-summary-list__row">
              <dt className="pc-summary-list__label">Revocation</dt>
              <dd className="pc-summary-list__value">
                Listed in{" "}
                <a href="/dashboard/settings" className="pc-service-row__link">
                  Settings
                </a>{" "}
                as <span className="mono">CLI on {stage.clientName}</span>. Revoke it there at any
                time — revocation is immediate, and it is the only stop a control-plane key has.
              </dd>
            </div>
          </dl>
        </section>
        <CliHowItWorks />
      </div>
    );
  }

  if (stage.kind === "denied") {
    return (
      <div className="grid gap-7" data-state="denied">
        <section className="pc-agent-group" aria-label="Device refused">
          <p className="pc-page-lead max-w-prose" data-page-lead>
            Refused. Nothing was created and the terminal that asked has been told to stop.
          </p>
          <dl className="pc-summary-list">
            <div className="pc-summary-list__row">
              <dt className="pc-summary-list__label">Status</dt>
              <dd className="pc-summary-list__value">Refused · no key was created</dd>
            </div>
          </dl>
        </section>
        <CliHowItWorks />
      </div>
    );
  }

  if (stage.kind === "confirm") {
    return (
      <div className="grid gap-7" data-state="confirm">
        <section className="pc-agent-group" aria-labelledby="cli-confirm-title">
          <p className="pc-page-lead max-w-prose" data-page-lead>
            {stage.oneCommand
              ? "One command is asking to sign in. Check the code and device before approving."
              : "A terminal is asking to sign in. Check the code and device before approving."}
          </p>

          <div className="grid gap-5">
            <h2 id="cli-confirm-title" className="pc-small-heading">
              {stage.oneCommand ? "Approve one command?" : "Approve a new machine login?"}
            </h2>

            <dl className="pc-summary-list">
              <div className="pc-summary-list__row">
                <dt className="pc-summary-list__label">Code</dt>
                <dd className="pc-summary-list__value">
                  <span className="mono pc-cli-code-value" data-field="code">
                    {stage.code}
                  </span>
                </dd>
              </div>
              <div className="pc-summary-list__row">
                <dt className="pc-summary-list__label">Device</dt>
                <dd className="pc-summary-list__value" data-field="clientName">
                  {stage.clientName}
                </dd>
              </div>
              <div className="pc-summary-list__row">
                <dt className="pc-summary-list__label">Requested from</dt>
                <dd className="pc-summary-list__value">
                  <span className="mono" data-field="ip">
                    {stage.ip}
                  </span>
                </dd>
              </div>
            </dl>

            {/* Said plainly, and the kind is the server's, not the device name. */}
            <DeviceApprovalNotice oneCommand={stage.oneCommand} oneCommandMinutes={stage.oneCommandMinutes} />

            {error ? (
              <p className="pc-form-error max-w-prose" role="alert">
                {error}
              </p>
            ) : null}

            <div className="pc-small-actions">
              <button
                type="button"
                className="ghost"
                disabled={pending}
                onClick={() =>
                  run(async () => {
                    await denyCliDevice(stage.code);
                    setStage({ kind: "denied" });
                  })
                }
              >
                Refuse
              </button>
              <button
                type="button"
                disabled={pending}
                onClick={() =>
                  run(async () => {
                    const result = await approveCliDevice(stage.code);
                    setStage({ kind: "done", clientName: result.clientName });
                  })
                }
              >
                <KeyRound className="h-4 w-4" aria-hidden />
                {pending ? "Approving…" : "Approve"}
              </button>
            </div>
          </div>
        </section>
        <CliHowItWorks />
      </div>
    );
  }

  return (
    <div className="grid gap-7" data-state="entry">
      <section className="pc-agent-group" aria-label="Enter device code">
        <p className="pc-page-lead max-w-prose" data-page-lead>
          Enter the code shown by <span className="mono">passcontrol login</span> in your terminal. Nothing is approved until you confirm on the next step.
        </p>

        <form
          className="pc-small-form"
          onSubmit={(event) => {
            event.preventDefault();
            run(async () => {
              const found = await inspectCliDevice(code);
              if (!found) {
                setError("That code is not valid, or it has expired. Run passcontrol login again.");
                return;
              }
              setStage({ kind: "confirm", code, ...found });
            });
          }}
        >
          <label className="pc-field" htmlFor="cli-code">
            <span>Code from your terminal</span>
            <input
              id="cli-code"
              name="code"
              className="pc-code-input"
              value={code}
              onChange={(event) => setCode(event.target.value)}
              placeholder="FKDR-8T2W"
              autoComplete="off"
              spellCheck={false}
              maxLength={12}
              required
            />
          </label>

          {error ? (
            <p className="pc-form-error max-w-prose" role="alert">
              {error}
            </p>
          ) : null}

          <div className="pc-small-actions">
            <button type="submit" disabled={pending || code.trim().length === 0}>
              {pending ? "Checking…" : "Continue"}
            </button>
          </div>
        </form>
      </section>

      <CliHowItWorks />
    </div>
  );
}
