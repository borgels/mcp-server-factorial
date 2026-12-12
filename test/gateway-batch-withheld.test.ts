// A batch result withheld by the key check (src/gateway.ts) never reads as if nothing happened. The check itself is
// replaced here so that it finds a key in every batch answer; test/gateway-threat.test.ts tests the real check.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/key-admission.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/key-admission.js')>();
  return {
    ...actual,
    // Any result whose data has a `total` (a batch outcome), or a read's `approvedLeaves` (the read below).
    leaksSecret: (value: unknown, guard: unknown) =>
      (typeof value === 'object' &&
        value !== null &&
        (typeof (value as { structuredContent?: { total?: unknown } }).structuredContent?.total === 'number' ||
          typeof (value as { structuredContent?: { approvedLeaves?: unknown } }).structuredContent?.approvedLeaves === 'number')) ||
      actual.leaksSecret(value, guard as never),
  };
});

const { API, gateway, texts } = await import('./helpers.js');

const originalEnv = { ...process.env };
beforeEach(() => {
  process.env.FACTORIAL_ENABLE_WRITES = 'true';
});
afterEach(() => {
  process.env = { ...originalEnv };
});

describe('a withheld batch', () => {
  it('says that its rows may have been carried out', async () => {
    const { gw } = gateway({
      [`GET ${API}/api_public/credentials`]: { body: { data: [{ company_id: 7 }], meta: { has_next_page: false } } },
      [`POST ${API}/shift_management/shifts`]: { status: 201, body: { id: 'n1' } },
    });
    const result = await gw.callTool('create_planned_shifts', {
      items: [{ employeeId: '1', startAt: '2030-01-07T08:00:00+01:00', endAt: '2030-01-07T16:00:00+01:00' }],
    });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toContain('rows may have been carried out');
    expect(texts(result)[0]).not.toContain('changed nothing');
    expect(result.structuredContent).toBeUndefined();
  });

  it('keeps the plain text for any other tool', async () => {
    const { gw } = gateway({
      [`GET ${API}/timeoff/leaves`]: { body: { data: [], meta: { has_next_page: false } } },
      [`GET ${API}/holidays/company_holidays`]: { body: { data: [], meta: { has_next_page: false } } },
      [`GET ${API}/employees/employees`]: { body: { data: [], meta: { has_next_page: false } } },
    });
    const result = await gw.callTool('absence_summary', { from: '2030-01-01', to: '2030-01-31' });
    expect(texts(result)[0]).toContain('Withheld');
    expect(texts(result)[0]).not.toContain('batch');
  });
});
