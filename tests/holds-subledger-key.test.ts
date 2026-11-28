import { describe, expect, it } from 'vitest';
import { subLedgerKey } from '@/lib/state/holds';

const agent = '11111111-1111-4111-8111-111111111111';


describe('sub-ledger key components', () => {
  it('separates the previously colliding session/sub-agent pairs', () => {
    const first = subLedgerKey(agent, 'a', 'b:c');
    const second = subLedgerKey(agent, 'a:b', 'c');
    expect(first).not.toBe(second);
    expect(first).toBe(`sl:${agent}:a:b%3Ac`);
    expect(second).toBe(`sl:${agent}:a%3Ab:c`);
  });

  it('preserves the exact old key for colon-free declared ids', () => {
    expect(subLedgerKey(agent, 'session-1.a_b', 'worker_2.b-c')).toBe(
      `sl:${agent}:session-1.a_b:worker_2.b-c`,
    );
  });

  it('encodes every colon while keeping the declared-id alphabet and length limits', () => {
    expect(subLedgerKey(agent, ':a::', 'b:c:')).toBe(`sl:${agent}:%3Aa%3A%3A:b%3Ac%3A`);
    expect(subLedgerKey(agent, ':'.repeat(128), 'x')).toBe(`sl:${agent}:${'%3A'.repeat(128)}:x`);
    for (const invalid of ['', '%3A', 'a/b', ':'.repeat(129)]) {
      expect(() => subLedgerKey(agent, invalid, 'x')).toThrow('invalid_declared_id');
      expect(() => subLedgerKey(agent, 'x', invalid)).toThrow('invalid_declared_id');
    }
  });
});

