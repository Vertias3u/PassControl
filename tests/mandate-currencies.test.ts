// Stamp v1 pins its currency set (owner, 2026-11-24): every implementation checks
// the same list, never its runtime's changing Intl registry.
import { it, expect, vi, afterEach } from 'vitest';
import { MANDATE_CURRENCIES } from '@/cli/mandate-currencies.mjs';

afterEach(() => { vi.restoreAllMocks(); });

it('the pinned set is sorted, unique and ISO-shaped', () => {
  expect(MANDATE_CURRENCIES.length).toBe(162);
  expect([...MANDATE_CURRENCIES].sort()).toEqual([...MANDATE_CURRENCIES]);
  expect(new Set(MANDATE_CURRENCIES).size).toBe(MANDATE_CURRENCIES.length);
  for (const c of MANDATE_CURRENCIES) expect(c).toMatch(/^[A-Z]{3}$/);
  expect(Object.isFrozen(MANDATE_CURRENCIES)).toBe(true);
});

