"use client";

import { useState, type FormEvent } from "react";
import { ALGS, ROOT_ALG, decodeCanonical, deriveKeyPair, formatPassportId } from "@/cli/pq-core.mjs";
import { decodePassportRootSeed } from "@/cli/pass-manager.mjs";
import { buildPassportImportCommand } from "@/app/dashboard/key-import-snippet";
import { Dialog } from "@/components/ui/dialog";

type ImportResult =
  | { state: "retired" | "invalid"; message: string }
  | { state: "matched" | "mismatch"; id: string; message: string };

export function KeyImportOnramp({ passportId }: { passportId: string }) {
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);

  function close() {
    setOpen(false);
    setResult(null);
  }

  function check(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = event.currentTarget.querySelector("input");
    if (!input) return;
    const pasted = input.value.trim();
    const assignment = /^(?:export\s+)?PASSPORT_SECRET=(?:'([^']*)'|"([^"]*)"|(\S+))$/.exec(pasted);
    const value = assignment?.[1] ?? assignment?.[2] ?? assignment?.[3] ?? pasted;
    input.value = "";
    const legacy = decodeCanonical(value, ALGS.Ed25519.seedBytes);
    if (legacy) {
      legacy.fill(0);
      setResult({ state: "retired", message: "Ed25519 passports are retired. Issue a post-quantum passport to replace one." });
      return;
    }
    try {
      const seed = decodePassportRootSeed(value);
      try {
        const { publicKey, secretKey } = deriveKeyPair(ROOT_ALG, seed);
        secretKey.fill(0);
        const id = formatPassportId(ROOT_ALG, publicKey);
        setResult(id === passportId
          ? { state: "matched", id, message: "This root matches the agent’s passport." }
          : { state: "mismatch", id, message: "This root belongs to a different passport." });
      } finally {
        seed.fill(0);
      }
    } catch {
      setResult({ state: "invalid", message: "Enter a valid post-quantum root backup." });
    }
  }

  return (
    <>
      <button type="button" className="ghost" onClick={() => setOpen(true)}>Import a PQ root</button>
      <Dialog
        open={open}
        title="Import a PQ root"
        description="Check a saved root against this agent. The root stays in this browser and is cleared after the check."
        onOpenChange={(next) => { if (!next) close(); }}
      >
        {open ? (
          <form className="grid gap-3" data-state="pq-root-import" onSubmit={check}>
            <label className="grid gap-1">
              Passport root backup
              <input type="password" autoComplete="off" spellCheck={false} required autoFocus />
            </label>
            {result ? (
              <div role="status" data-state={result.state}>
                <p>{result.message}</p>
                {"id" in result ? <code className="break-all">{result.id}</code> : null}
                {result.state === "matched" ? (
                  <div className="grid gap-1">
                    <p>To restore it to the CLI, run this command and enter your backup at the hidden prompt.</p>
                    <code className="break-all">{buildPassportImportCommand({ gateway: window.location.origin, passportId })}</code>
                  </div>
                ) : null}
              </div>
            ) : null}
            <div className="flex justify-end gap-2">
              <button type="button" className="ghost" onClick={close}>Done</button>
              <button type="submit">Check passport</button>
            </div>
          </form>
        ) : null}
      </Dialog>
    </>
  );
}
