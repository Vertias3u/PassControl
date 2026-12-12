import { PROVIDER_KEY, PRIVATE_MARKER } from './io';
import { expect } from 'vitest';
import { redactSecretsInText, secretsToRedact } from '@/lib/providers/secret-redaction';

export async function responseContract(res: Response, area: string, framework = false, head = false) {
  const text = await res.text();
  const wire = text + JSON.stringify(Object.fromEntries(res.headers));
  expect(redactSecretsInText(wire, secretsToRedact(PROVIDER_KEY)).redacted, 'provider secret or transformed fragment leaked').toBe(false);
  expect(wire).not.toContain(PRIVATE_MARKER);
  expect(text).not.toMatch(/\bat (?:async )?[\w.$<>]+ \([^\n]+:\d+:\d+\)|\b(?:SELECT .+ FROM|INSERT INTO|UPDATE .+ SET|DELETE FROM)\b|SQLSTATE|node_modules\//i);
  expect(res.status, text).toSatisfy((s: number) => s < 500 || s === 503);
  if (head && text === '' || (framework && res.status === 405 && text === '') || res.status === 204) {
    expect(text).toBe('');
  } else {
    expect(res.headers.get('content-type')).toMatch(/json/);
    const body = JSON.parse(text);
    expect(body).not.toBeNull();
    expect(Array.isArray(body)).toBe(false);
    if (res.status === 503) expect(documented503.has(typeof body.error === 'string' ? body.error : body.error?.code), text).toBe(true);
    if (res.status >= 400) {
      if (area === 'control' || area === 'public' || area === 'verify') {
        expect(body.error).toEqual(expect.objectContaining({ code: expect.any(String) }));
        if (area === 'control') {
          expect(body.error).toMatchObject({ message: expect.any(String), request_id: expect.any(String) });
          expect(res.headers.get('x-request-id')).toBe(body.error.request_id);
        }
      } else expect(typeof body.error === 'string' || typeof body.error?.code === 'string' || area === 'proxy' && typeof body.error?.message === 'string', text).toBe(true);
    }
  }
}

// Fixed codes returned by the routes and their gateway/mission dependencies.
const documented503 = new Set(['directory_unavailable', 'issuer_not_configured', 'pass_revocation_unavailable', 'verification_unavailable', 'account_unavailable', 'export_unavailable', 'missions_unavailable', 'unavailable', 'authentication_unavailable', 'authentication_rate_limit_unavailable', 'sender_constraint_state_unavailable', 'sender_proof_replay_check_unavailable', 'delegation_unavailable', 'delegation_state_unavailable', 'mission_unavailable', 'mission_state_unavailable', 'memory_custody_unavailable', 'client_events_unavailable', 'tripwires_unavailable', 'tripwire_report_failed', 'tripwire_stop_failed', 'service_rules_unavailable', 'service_rate_limit_unavailable', 'approval_unavailable', 'credential_unavailable', 'credential_state_unavailable',
  'tool_rules_unavailable', 'session_state_unavailable', 'blocked_budget_state', 'dispatch_unavailable']);
