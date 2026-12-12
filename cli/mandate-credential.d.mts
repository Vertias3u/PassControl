import type { EvaluateMandateOptions, EvaluateMandateResult } from "../sdk/verify.js";
export const MANDATE_CREDENTIAL_TYP: "dc+sd-jwt";
export const MANDATE_CREDENTIAL_VCT: "eu.vertias.passcontrol.mandate.act.1";
export const MANDATE_SPECIAL_CONSTRAINT: "eu.vertias.passcontrol.constraints.special.1";
export const MANDATE_ACTS: readonly ["read", "create", "buy", "send_message", "sign_up"];
interface EvaluationContext { now: number; audience: string }
export function prepareMandateEvaluation(options: EvaluateMandateOptions): EvaluationContext | null;
export function evaluateMandateClaims(
  claims: Record<string, unknown>, options: EvaluateMandateOptions, context: EvaluationContext,
): EvaluateMandateResult;
