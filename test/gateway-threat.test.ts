// The rest of the threat model (README, "Threat model"), through callTool: a key that is a number and pieces of it in
// numbers, an error while reading a successful body, failures reported inside a successful body, and a result too
// deep to serialise naively. Every result must still be valid JSON.
import { describe, expect, it, vi } from 'vitest';
import { nestedFailuresAsStatus } from '../src/errors.js';
import { createFactorialGateway } from '../src/gateway.js';
import { API, BASE } from './helpers.js';

const KEY = `tenant"a\\kEy-${'Q7'.repeat(10)}-ZZtop-0123456789`;
const DEEP = 20_000;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const failingBody = (message: string) =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"partial":'));
        controller.error(new Error(message));
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );

function stub(key: string): typeof fetch {
  return async input => {
    const path = `/items${(String(input).split('?')[0] ?? '').slice(`${API}/employees/employees`.length)}`;
    switch (path) {
      case '/items/numbers':
        return json({ id: 'numbers', full_name: Number(key), preferred_name: Number(key.slice(1, 7)), company_identifier: Number(`${key}9`), active: true });
      case '/items/body-fails':
        // The vendor's text and a piece of the key shorter than six characters.
        return failingBody(`Vendor diagnostic ${key.slice(0, 5)}`);
      case '/items/nested':
        return json({
          metadata: { status: 401, error: `Vendor diagnostic ${key}` },
          failures: [{ status: 403, error: 'Vendor detail' }, { error: 'Vendor text' }],
        });
      case '/items/nested/history':
        return json({ entries: [], failures: [{ status: 500, error: 'Vendor history detail' }] });
      case '/items/deep':
        return new Response(`${'['.repeat(DEEP)}1${']'.repeat(DEEP)}`, { status: 200, headers: { 'content-type': 'application/json' } });
      default:
        return json({ message: 'no stub' }, 404);
    }
  };
}

describe('the threat model, through callTool', () => {
  it('redacts a numeric key in numbers (a piece of it only in records), and the result stays valid JSON', async () => {
    const key = '1234567890123456'; // gitleaks:allow (a test value, not a key)
    const records: unknown[] = [];
    const gw = createFactorialGateway({ accessToken: key, baseUrl: BASE, fetchImpl: stub(key), maxAttempts: 1, policy: { audit: r => void records.push(r) } });
    const result = await gw.callTool('get_employee', { employeeId: 'numbers' });
    expect(result.isError).toBeUndefined();
    // The number that is only a piece of the key is passed on as it came (as text in the fixed form).
    expect(result.structuredContent).toMatchObject({ fullName: '‹redacted›', preferredName: '234567', employeeNumber: expect.stringMatching(/^‹redacted›/), active: true });
    const serialised = JSON.stringify(result);
    expect(JSON.parse(serialised)).toEqual(result);
    expect(serialised).not.toContain(key);
    expect(JSON.stringify(records)).not.toMatch(/234567|12345678/);
  });

  it('turns an error while reading a successful body into a fixed text, for the host and the audit', async () => {
    const records: unknown[] = [];
    const gw = createFactorialGateway({ accessToken: KEY, baseUrl: BASE, fetchImpl: stub(KEY), maxAttempts: 1, policy: { audit: r => void records.push(r) } });
    const result = await gw.callTool('get_employee', { employeeId: 'body-fails' });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe('The Factorial API response could not be read.');
    for (const value of [result, records]) {
      expect(JSON.stringify(value)).not.toContain('Vendor');
      expect(JSON.stringify(value)).not.toContain(JSON.stringify(KEY.slice(0, 5)).slice(1, -1));
    }
  });

  it('reduces failures reported inside a successful body to status-only text', async () => {
    const gw = createFactorialGateway({ accessToken: KEY, baseUrl: BASE, fetchImpl: stub(KEY), maxAttempts: 1 });
    const result = await gw.callTool('get_employee', { employeeId: 'nested' });
    // The answer is in its fixed form, so the failures never reach the host; they are reduced before mapping.
    expect(result.isError).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('Vendor');
    expect(
      nestedFailuresAsStatus({
        metadata: { status: 401, error: `Vendor diagnostic ${KEY}` },
        failures: [{ status: 403, error: 'Vendor detail' }, { error: 'Vendor text' }],
      }),
    ).toEqual({
      metadata: { status: 401, error: 'Factorial API request failed with HTTP 401' },
      failures: [{ status: 403, message: 'Factorial API request failed with HTTP 403' }, { message: 'Factorial API request failed.' }],
    });
  });

  it('answers a very deep result without exhausting the stack', async () => {
    const gw = createFactorialGateway({ accessToken: KEY, baseUrl: BASE, fetchImpl: stub(KEY), maxAttempts: 1, maxResponseBytes: 1_000_000 });
    const result = await gw.callTool('get_employee', { employeeId: 'deep' });
    expect(result.isError).toBeUndefined();
    // Mapped into the fixed form: nothing of the deep value is kept, and the result is valid JSON.
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
    expect(nestedFailuresAsStatus(JSON.parse(`${'['.repeat(DEEP)}1${']'.repeat(DEEP)}`))).toBeDefined();
  });
});

describe('round 5 of the threat model, through callTool', () => {
  function pieces(value: string): string[] {
    const out: string[] = [];
    for (let i = 0; i + 6 <= value.length; i += 1) out.push(value.slice(i, i + 6));
    return out;
  }

  it('refuses a key that overlaps the redaction marker, and redacts one that looks like the old marker', async () => {
    for (const accessToken of ['‹redacted›-0123456789', 'my-redacted-value', 'xx-dacted›-yy']) {
      expect(() => createFactorialGateway({ accessToken, baseUrl: BASE }), accessToken).toThrow(/key was refused/);
    }
    const LOOKALIKE = '[REDACTED]-0123456789';
    const records: unknown[] = [];
    const gw = createFactorialGateway({
      accessToken: LOOKALIKE,
      baseUrl: BASE,
      maxAttempts: 1,
      fetchImpl: async () => json({ echo: LOOKALIKE, [LOOKALIKE]: 1 }),
      policy: { audit: r => void records.push(r) },
    });
    const result = await gw.callTool('get_employee', { employeeId: LOOKALIKE }, { caller: LOOKALIKE });
    const text = JSON.stringify([result, records]);
    for (const piece of pieces(LOOKALIKE)) expect(text, piece).not.toContain(piece);
  });

  it('keeps only the status of a failure object, on reads and on create_task', async () => {
    const body = {
      metadata: { status: 401, error: 'Vendor diagnostic', message: 'Vendor message', code: 'VENDOR_CODE', detail: { more: 'Vendor' } },
      failures: [{ error: 'Vendor text', hint: 'Vendor hint' }],
    };
    const gw = createFactorialGateway({
      accessToken: KEY,
      baseUrl: BASE,
      maxAttempts: 1,
      fetchImpl: async (_input, init) => json(body, init?.method === 'POST' ? 201 : 200),
      policy: { enableWrites: true },
    });
    for (const result of [await gw.callTool('get_employee', { employeeId: 'x' }), await gw.callTool('create_task', { name: 'n', assigneeIds: ['1'] })]) {
      expect(result.isError, JSON.stringify(result.content)).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain('Vendor');
      expect(JSON.stringify(result)).not.toContain('VENDOR_CODE');
    }
    expect(nestedFailuresAsStatus(body)).toEqual({
      metadata: { status: 401, error: 'Factorial API request failed with HTTP 401' },
      failures: [{ message: 'Factorial API request failed.' }],
    });
  });

  it('gives our own text when the body of a failed response cannot be read', async () => {
    const records: unknown[] = [];
    const gw = createFactorialGateway({
      accessToken: KEY,
      baseUrl: BASE,
      maxAttempts: 1,
      fetchImpl: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error(`Vendor diagnostic ${KEY.slice(0, 5)}`));
            },
          }),
          { status: 500, headers: { 'content-type': 'application/json' } },
        ),
      policy: { audit: r => void records.push(r) },
    });
    const result = await gw.callTool('get_employee', { employeeId: 'x' });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/^Factorial API request failed with HTTP 500/);
    expect(JSON.stringify([result, records])).not.toContain('Vendor');
  });

  it('redacts an audit sink failure before it reaches stderr', async () => {
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => {
      written.push(String(chunk));
      return true;
    });
    try {
      const gw = createFactorialGateway({
        accessToken: KEY,
        baseUrl: BASE,
        maxAttempts: 1,
        fetchImpl: async () => json({ name: 'ok' }),
        policy: {
          audit: () => {
            throw new Error(`sink failed for ${KEY}`);
          },
        },
      });
      const result = await gw.callTool('get_employee', { employeeId: 'x' });
      expect(result.isError).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    const text = written.join('');
    expect(text).toContain('audit log write failed');
    for (const piece of pieces(KEY)) expect(text, piece).not.toContain(piece);
  });
});

describe('round 6 of the threat model', () => {
  function pieces(value: string): string[] {
    const out: string[] = [];
    for (let i = 0; i + 6 <= value.length; i += 1) out.push(value.slice(i, i + 6));
    return out;
  }

  it('refuses keys that collide with our own texts, without repeating them', () => {
    for (const accessToken of ['[nested too deep]-0123456789', 'factorial-mcp-0123456789', 'FACTORIAL_BASE_URL-0123456789']) {
      let message = '';
      try {
        createFactorialGateway({ accessToken, baseUrl: BASE });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message, accessToken).toMatch(/key was refused/);
      for (const piece of pieces(accessToken)) expect(message, piece).not.toContain(piece);
    }
  });

  it('sends a construction error through the redactor, configuration values included', () => {
    const HOSTLIKE = 'qz7hn4vb8lw2jx6pz9';
    let message = '';
    try {
      createFactorialGateway({ accessToken: HOSTLIKE, baseUrl: `https://${HOSTLIKE}.vendor.invalid/x?y=${HOSTLIKE}`, policy: {} });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toBe('');
    for (const piece of pieces(HOSTLIKE)) expect(message, piece).not.toContain(piece);
  });

  it('reduces failures without an error field, by status or in a failure context', async () => {
    const gw = createFactorialGateway({
      accessToken: KEY,
      baseUrl: BASE,
      maxAttempts: 1,
      fetchImpl: async () =>
        json({
          failures: [{ status: 403, message: 'Vendor diagnostic' }],
          metadata: { status: 401, error: null, message: 'Vendor diagnostic' },
          errors: [{ message: 'Vendor diagnostic' }],
          rows: [{ status: 200, message: 'kept' }],
        }),
    });
    const result = await gw.callTool('get_employee', { employeeId: 'x' });
    expect(JSON.stringify(result)).not.toContain('Vendor');
    expect(
      nestedFailuresAsStatus({
        failures: [{ status: 403, message: 'Vendor diagnostic' }],
        metadata: { status: 401, error: null, message: 'Vendor diagnostic' },
        errors: [{ message: 'Vendor diagnostic' }],
        rows: [{ status: 200, message: 'kept' }],
      }),
    ).toEqual({
      failures: [{ status: 403, message: 'Factorial API request failed with HTTP 403' }],
      metadata: { status: 401, error: 'Factorial API request failed with HTTP 401' },
      errors: [{ message: 'Factorial API request failed.' }],
      rows: [{ status: 200, message: 'kept' }],
    });
  });

  it('names a network error code only from the fixed list', async () => {
    const gw = createFactorialGateway({
      accessToken: KEY,
      baseUrl: BASE,
      maxAttempts: 1,
      fetchImpl: async () => {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'VENDOR_DIAGNOSTIC' }) });
      },
    });
    const result = await gw.callTool('get_employee', { employeeId: 'x' });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).not.toContain('VENDOR_DIAGNOSTIC');
  });
});
