// Answers in a fixed form (outputSchema): every Factorial tool maps the vendor's response into its form, lists it on
// the MCP server and in the gateway catalog, and returns its data as structuredContent in that form. An answer that
// does not fit is never refused: it goes on as text only.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { factorialGatewayTools, factorialToolCatalog } from '../src/gateway.js';
import { isoDate } from '../src/factorial/people.js';
import { centsToDecimal } from '../src/factorial/views.js';
import { FACTORIAL_TOOLS, mcpToolResult, OUTPUT_NOT_IN_FORM_NOTE } from '../src/tools/factorial.js';
import { API, connect, gateway, texts } from './helpers.js';

const originalEnv = { ...process.env };

beforeEach(() => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('FACTORIAL_')) delete process.env[name];
  }
});

afterEach(() => {
  process.env = { ...originalEnv };
});

const EXPENSE = {
  id: 9001,
  employee_id: 4,
  merchant_name: 'Café Sol',
  category: { id: '3', name: 'meals' },
  amount: 2450,
  reimbursable_amount: 2450,
  reimbursable_currency: 'eur',
  currency: 'eur',
  status: 'approved',
  effective_on: '2026-11-27T00:00:00Z',
  description: 'Lunch with a customer',
  paid_at: null,
  access_token: 'not part of the form',
  card: { last4: '1234' },
};
const IN_FORM = {
  id: '9001',
  employeeId: '4',
  employeeName: null,
  merchant: 'Café Sol',
  category: 'meals',
  amount: '24.50',
  currency: 'EUR',
  reimbursableAmount: '24.50',
  reimbursableCurrency: 'EUR',
  status: 'approved',
  effectiveOn: '2026-11-27',
  description: 'Lunch with a customer',
  paidAt: null,
};
const page = (data: unknown[]) => ({ body: { data, meta: { has_next_page: false } } });
const ROUTES = { [`GET ${API}/expenses/expenses`]: page([EXPENSE]) };
const PERIOD = { from: '2026-11-01', to: '2026-11-30' };

describe('the form', () => {
  it('is declared as a strict object schema on every tool, without format or $schema', () => {
    for (const tool of factorialGatewayTools) {
      expect(tool.outputSchema?.type, tool.name).toBe('object');
      expect(tool.outputSchema?.additionalProperties, tool.name).toBe(false);
      expect(JSON.stringify(tool.outputSchema), tool.name).not.toMatch(/"format"|\$schema/);
      expect(factorialToolCatalog.find(t => t.name === tool.name)?.outputSchema).toEqual(tool.outputSchema);
    }
  });

  it('writes amounts as decimal strings without a float, and dates as ISO dates', () => {
    // Factorial gives amounts and hours in hundredths (cents): written out as text, never through a float.
    expect(centsToDecimal(1240050)).toBe('12400.50');
    expect(centsToDecimal(-300)).toBe('-3.00');
    expect(centsToDecimal(5)).toBe('0.05');
    expect(centsToDecimal('1990')).toBe('19.90');
    expect(centsToDecimal(19.9)).toBeNull();
    expect(centsToDecimal('12.400,50')).toBeNull();
    expect(centsToDecimal(null)).toBeNull();
    expect(isoDate('2026-11-27T10:00:00+01:00')).toBe('2026-11-27');
    expect(isoDate('27.11.2026')).toBeNull();
  });
});

describe('the gateway', () => {
  it('returns the data in the form as structuredContent and as text', async () => {
    const { gw } = gateway(ROUTES);
    const result = await gw.callTool('list_expenses', PERIOD);
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ expenses: [IN_FORM], truncated: false });
    const tool = FACTORIAL_TOOLS.find(t => t.name === 'factorial_list_expenses')!;
    expect(tool.outputSchema!.safeParse(result.structuredContent).success).toBe(true);
    expect(texts(result)[0]).toContain(JSON.stringify(IN_FORM));
    expect(JSON.stringify(result)).not.toContain('not part of the form');
  });

  it('keeps the form for a field the vendor did not give: null, never left out', async () => {
    const { gw } = gateway({ [`GET ${API}/expenses/expenses`]: page([{ id: 9002 }]) });
    const result = await gw.callTool('list_expenses', PERIOD);
    expect(result.structuredContent).toEqual({
      expenses: [
        {
          id: '9002',
          employeeId: null,
          employeeName: null,
          merchant: null,
          category: null,
          amount: null,
          currency: null,
          reimbursableAmount: null,
          reimbursableCurrency: null,
          status: null,
          effectiveOn: null,
          description: null,
          paidAt: null,
        },
      ],
      truncated: false,
    });
  });
});

describe('the MCP server', () => {
  it('lists the form and returns structuredContent the SDK client checks against it', async () => {
    const { mcpClient } = await connect(ROUTES);
    const { tools } = await mcpClient.listTools();
    for (const tool of tools) expect(tool.outputSchema?.type, tool.name).toBe('object');
    const result = await mcpClient.callTool({ name: 'factorial_list_expenses', arguments: PERIOD });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ expenses: [IN_FORM], truncated: false });
    expect(texts(result)[0]).toBe(JSON.stringify({ expenses: [IN_FORM], truncated: false }));
  });

  it('passes an answer that does not fit on as text only, never refused', () => {
    const tool = FACTORIAL_TOOLS.find(t => t.name === 'factorial_list_expenses')!;
    const wrong = { expenses: [{ ...IN_FORM, amount: 24.5 }], truncated: false };
    const result = mcpToolResult(tool, wrong);
    expect(result).not.toHaveProperty('structuredContent');
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toBe(OUTPUT_NOT_IN_FORM_NOTE);
    expect(texts(result)[1]).toBe(JSON.stringify(wrong));
  });
});
