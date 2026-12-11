// The factorial's batch tools through the gateway (src/batch.ts, src/factorial/hr.ts).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { factorialToolCatalog, MAX_BATCH_ITEMS } from '../src/gateway.js';
import { API, gateway, texts } from './helpers.js';

const originalEnv = { ...process.env };
beforeEach(() => {
  process.env.FACTORIAL_ENABLE_WRITES = 'true';
});
afterEach(() => {
  process.env = { ...originalEnv };
});

const CREDS = { [`GET ${API}/api_public/credentials`]: { body: { data: [{ company_id: 7 }], meta: { has_next_page: false } } } };
const row = (employeeId: string, startAt = '2030-01-07T08:00:00+01:00', endAt = '2030-01-07T16:00:00+01:00') => ({ employeeId, startAt, endAt });

describe('batch tools through the gateway', () => {
  it('exports the limit', () => {
    expect(MAX_BATCH_ITEMS).toBe(200);
  });

  it('publishes the batch in the catalog, with the fields a host may log per row', () => {
    const shifts = factorialToolCatalog.find(entry => entry.name === 'create_planned_shifts');
    expect(shifts?.batch).toEqual({ itemsField: 'items', maxItems: 200, itemLogFields: ['employeeId', 'startAt', 'endAt', 'locationId'] });
    expect(factorialToolCatalog.find(entry => entry.name === 'create_planned_shift')?.batch).toBeUndefined();
    for (const entry of factorialToolCatalog.filter(e => e.batch)) {
      for (const field of entry.batch!.itemLogFields) {
        const items = (entry.inputSchema.properties as Record<string, { items: { properties: Record<string, unknown> } }>).items;
        expect(items?.items.properties, `${entry.name}.${field}`).toHaveProperty(field);
      }
    }
  });

  it('refuses a bad row before anything is sent', async () => {
    const { gw, fetchImpl } = gateway({});
    const result = await gw.callTool('create_planned_shifts', { items: [row('1'), { ...row('2'), startAt: 'tomorrow' }] });
    expect(result.isError).toBe(true);
    expect(texts(result).join(' ')).toContain('items[1].startAt');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses a row that ends before it starts before anything is sent', async () => {
    const { gw, fetchImpl } = gateway(CREDS);
    const result = await gw.callTool('create_planned_shifts', {
      items: [row('1'), row('2', '2030-01-07T16:00:00+01:00', '2030-01-07T08:00:00+01:00')],
    });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toContain('Nothing was sent');
    expect(fetchImpl.mock.calls.filter(call => (call[1] as RequestInit | undefined)?.method === 'POST')).toHaveLength(0);
  });

  it('creates each row on its own with the company, and answers per row', async () => {
    const { gw, fetchImpl } = gateway({ ...CREDS, [`POST ${API}/shift_management/shifts`]: { status: 201, body: { id: 'n1', employee_id: '1' } } });
    const result = await gw.callTool('create_planned_shifts', { items: [row('1'), row('2'), row('3')] });
    expect(result.isError).toBeUndefined();
    const posts = fetchImpl.mock.calls.filter(call => (call[1] as RequestInit | undefined)?.method === 'POST');
    expect(posts).toHaveLength(3);
    expect(JSON.parse(String((posts[0]![1] as RequestInit).body))).toMatchObject({ company_id: '7', employee_id: '1' });
    expect(result.structuredContent).toMatchObject({ total: 3, ok: 3, failed: 0, unknown: 0 });
    expect(texts(result)[0]).toContain('All 3 rows were carried out.');
  });

  it('is an error, with the outcome per row, only when every row failed', async () => {
    const { gw } = gateway({ ...CREDS, [`POST ${API}/shift_management/shifts`]: { status: 422, body: { message: 'bad' } } });
    const result = await gw.callTool('create_planned_shifts', { items: [row('1'), row('2')] });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ ok: 0, failed: 2, unknown: 0 });
    expect(texts(result)[0]).toContain('changed nothing');
  });

  it('is not an error when the system answered with a 5xx: the rows may have been carried out', async () => {
    const { gw } = gateway({ ...CREDS, [`POST ${API}/shift_management/shifts`]: { status: 500, body: {} } });
    const result = await gw.callTool('create_planned_shifts', { items: [row('1')] });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ ok: 0, failed: 0, unknown: 1 });
    expect(texts(result)[0]).not.toContain('changed nothing');
  });
});
