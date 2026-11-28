"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { BudgetEditor, type BudgetEditorAgent } from "@/components/AgentFleetTable";
import { Dialog } from "@/components/ui/dialog";

/** The fleet's editor and write checks, opened from the agent's spend summary. */
export function AgentBudgetEdit({ agent }: { agent: BudgetEditorAgent }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [session, setSession] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="ghost inline-flex min-h-6 items-center text-sm"
        aria-label={`Edit budgets for ${agent.name}`}
        aria-haspopup="dialog"
        onClick={() => { setSession((value) => value + 1); setOpen(true); }}
      >Edit</button>
      <Dialog open={open} onOpenChange={(next) => { if (!next) close(); }} title={`Edit budgets for ${agent.name}`}>
        <div className="p-3">
          <BudgetEditor key={session} agent={agent} onClose={() => { close(); router.refresh(); }} />
        </div>
      </Dialog>
    </>
  );
}
