import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_KEY_HEADER, FactorialClient } from '../src/factorial/client.js';
import { createFactorialGateway, factorialGatewayTools, factorialToolCatalog, type GatewayJsonObject } from '../src/gateway.js';
import { FACTORIAL_TOOLS } from '../src/tools/factorial.js';
import { API, BASE, auditLines, connect, stubFetch, texts } from './helpers.js';

const originalEnv = { ...process.env };
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'factorial-mcp-'));
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('FACTORIAL_')) {
      delete process.env[name];
    }
  }
});

afterEach(() => {
  process.env = { ...originalEnv };
  rmSync(dir, { recursive: true, force: true });
});

/** Placeholder credentials, built at runtime: long enough to be redacted by value. */
const fakeKey = (label: string) => `${label}-${'x'.repeat(12)}`;
// Keys with no piece of six characters in common: the redactor also removes any such piece of its own key.
const KEY_A = 'alpha-0123456789-kq'; // gitleaks:allow (a test value, not a key)
const KEY_B = 'bravo-zyxwvutsrq-MP'; // gitleaks:allow (a test value, not a key)
const ENV_KEY = 'envkey-ABCDEFGHIJ-77'; // gitleaks:allow (a test value, not a key)

/** Upstream that answers every request with an error body echoing `echo`. */
function echoingFetch(echo: string) {
  return vi.fn(
    async () =>
      new Response(`upstream rejected credentials ${echo}`, { status: 400, headers: { 'content-type': 'text/plain' } }),
  ) as unknown as typeof fetch;
}

function headersOf(init?: RequestInit): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>;
}

describe('explicit gateway credentials', () => {
  it('requires accessToken, defaults baseUrl to the production API and ignores the environment', async () => {
    process.env.FACTORIAL_ACCESS_TOKEN = ENV_KEY;
    process.env.FACTORIAL_BASE_URL = 'https://api.eu2.demo.factorial.dev';

    expect(() => createFactorialGateway({ baseUrl: BASE } as never)).toThrow(/requires options\.accessToken/);
    const fetchImpl = stubFetch({ [`GET https://api.factorialhr.com/api/2026-10-01/resources/employees/employees/i1`]: { body: { id: 'i1' } } });
    const gw = createFactorialGateway({ accessToken: KEY_A, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect((await gw.callTool('get_employee', { employeeId: 'i1' })).isError).toBeUndefined();
    expect(() => createFactorialGateway({ accessToken: KEY_A, baseUrl: 'https://api.vendor.test' })).toThrow(/Refusing/);
    expect(() => createFactorialGateway({ accessToken: '  ', baseUrl: BASE })).toThrow(/requires options\.accessToken/);
    expect(() => createFactorialGateway(undefined as never)).toThrow(/requires options\.accessToken/);
  });

  it('never reads credential variables from process.env, even when they are set', async () => {
    const reads = new Set<string>();
    const env = { ...process.env, FACTORIAL_ACCESS_TOKEN: ENV_KEY, FACTORIAL_BASE_URL: BASE };
    process.env = new Proxy(env, {
      get(target, property, receiver) {
        if (typeof property === 'string') {
          reads.add(property);
        }
        return Reflect.get(target, property, receiver);
      },
    });

    expect(() => createFactorialGateway({ baseUrl: BASE } as never)).toThrow(/requires options\.accessToken/);

    const fetchImpl = stubFetch({ [`GET ${API}/employees/employees/i1`]: { body: { id: 'i1' } } });
    const gw = createFactorialGateway({ accessToken: KEY_A, baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch });
    const result = await gw.callTool('get_employee', { employeeId: 'i1' });
    expect(result.isError).toBeUndefined();
    expect(headersOf(fetchImpl.mock.calls[0]?.[1])[API_KEY_HEADER]).toBe(`Bearer ${KEY_A}`);

    expect(reads.has('FACTORIAL_ACCESS_TOKEN')).toBe(false);
    expect(reads.has('FACTORIAL_BASE_URL')).toBe(false);
  });

  it('still reads credentials from the environment in the standalone client', async () => {
    process.env.FACTORIAL_ACCESS_TOKEN = ENV_KEY;
    process.env.FACTORIAL_BASE_URL = BASE;
    const fetchImpl = vi.fn(async () => Response.json({})) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
    await new FactorialClient({ fetchImpl }).get('/items/1');
    expect(headersOf(fetchImpl.mock.calls[0]?.[1] as RequestInit)[API_KEY_HEADER]).toBe(`Bearer ${ENV_KEY}`);
  });
});

describe('per-instance redaction', () => {
  it('redacts each instance’s own key in its tool results', async () => {
    const a = createFactorialGateway({ accessToken: KEY_A, baseUrl: BASE, fetchImpl: echoingFetch(KEY_A) });
    const b = createFactorialGateway({ accessToken: KEY_B, baseUrl: BASE, fetchImpl: echoingFetch(KEY_B) });

    const resultA = texts(await a.callTool('get_employee', { employeeId: 'i1' })).join(' ');
    const resultB = texts(await b.callTool('get_employee', { employeeId: 'i1' })).join(' ');
    // The echoing error body is never read into the result; the key is not there in any form.
    expect(resultA).not.toContain(KEY_A);
    expect(resultB).not.toContain(KEY_B);
  });

  it('keeps redactors separate: an instance holds only its own secrets', () => {
    const a = new FactorialClient({ accessToken: KEY_A, baseUrl: BASE, credentialEnv: {} });
    const b = new FactorialClient({ accessToken: KEY_B, baseUrl: BASE, credentialEnv: {} });
    expect(a.redactor.hasSecret(KEY_A)).toBe(true);
    expect(a.redactor.hasSecret(KEY_B)).toBe(false);
    expect(b.redactor.hasSecret(KEY_B)).toBe(true);
    expect(b.redactor.hasSecret(KEY_A)).toBe(false);
    // B neither knows nor needs A's key: its text is only redacted for its own.
    expect(b.redactor.redact(`a=${KEY_A} b ${KEY_B}`)).toBe(`a=${KEY_A} b ‹redacted›`);
  });

  it('does not accumulate keys of earlier instances', () => {
    for (let index = 0; index < 200; index += 1) {
      createFactorialGateway({ accessToken: `short-lived-key-${index}`, baseUrl: BASE }); // gitleaks:allow (a test value, not a key)
    }
    const fresh = new FactorialClient({ accessToken: KEY_A, baseUrl: BASE, credentialEnv: {} });
    expect(fresh.redactor.redact('short-lived-key-7')).toBe('short-lived-key-7');
  });

  it('redacts audit records with the key of the instance that ran the call', async () => {
    process.env.FACTORIAL_AUDIT_LOG = join(dir, 'audit.jsonl');
    const failing = (key: string) =>
      vi.fn(async () => {
        throw new TypeError(`connection refused while sending ${key}`);
      }) as unknown as typeof fetch;
    const a = createFactorialGateway({ accessToken: KEY_A, baseUrl: BASE, fetchImpl: failing(KEY_A), maxAttempts: 1 });
    const b = createFactorialGateway({ accessToken: KEY_B, baseUrl: BASE, fetchImpl: failing(KEY_B), maxAttempts: 1 });
    await a.callTool('get_employee', { employeeId: 'i1' }, { requestId: 'a' });
    await b.callTool('get_employee', { employeeId: 'i1' }, { requestId: 'b' });

    const errors = auditLines(process.env.FACTORIAL_AUDIT_LOG).filter(line => line.action === 'error');
    expect(errors.map(line => line.requestId)).toEqual(['a', 'b']);
    const log = JSON.stringify(errors);
    expect(log).not.toContain(KEY_A);
    expect(log).not.toContain(KEY_B);
  });

  it('redacts with the server client’s key on the MCP path', async () => {
    const tool = FACTORIAL_TOOLS.find(t => t.name === 'factorial_get_employee')!;
    const original = tool.handler;
    tool.handler = async () => {
      throw new Error('failed with test-api-key');
    };
    try {
      const { mcpClient } = await connect();
      const result = await mcpClient.callTool({ name: 'factorial_get_employee', arguments: { employeeId: 'i1' } });
      expect(texts(result).join(' ')).not.toContain('test-api-key');
    } finally {
      tool.handler = original;
    }
  });

  it('lets a dropped instance and its key be garbage collected', async () => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    let gateway: ReturnType<typeof createFactorialGateway> | undefined = createFactorialGateway({
      accessToken: fakeKey('collectable'),
      baseUrl: BASE,
    });
    const ref = new WeakRef(gateway);
    gateway = undefined;
    for (let attempt = 0; attempt < 10 && ref.deref(); attempt += 1) {
      await new Promise(resolve => setImmediate(resolve));
      gc();
    }
    expect(ref.deref()).toBeUndefined();
  });
});

/** Sample input per tool, used to check each tool's declared upstream requests. */
const SHIFT = { employeeId: '2', startAt: '2099-01-07T08:00:00+01:00', endAt: '2099-01-07T16:00:00+01:00' };
const PERIOD = { from: '2099-01-01', to: '2099-01-31' };
const CLOCK = { date: '2099-01-07', clockIn: '2099-01-07T08:00:00+01:00', clockOut: '2099-01-07T16:00:00+01:00' };

/** One input per tool that makes the tool succeed against fakeFactorial. */
const SAMPLE_INPUTS: Record<string, GatewayJsonObject> = {
  check_connection: {},
  list_org_units: {},
  list_leave_types: {},
  headcount: {},
  absence_summary: PERIOD,
  list_employees: { name: 'Ana' },
  get_employee: { employeeId: 'e1' },
  update_employee: { employeeId: 'e1', phoneNumber: '600000000' },
  get_my_profile: {},
  list_my_team: {},
  list_leaves: { employeeId: 'e1', status: 'pending' },
  list_my_leaves: {},
  list_team_leaves: {},
  create_leave: { employeeId: 'e1', leaveTypeId: 'lt1', startOn: '2099-01-01', finishOn: '2099-01-02' },
  request_my_leave: { leaveTypeId: 'lt1', startOn: '2099-01-01', finishOn: '2099-01-02' },
  cancel_my_leave: { leaveId: 'mine' },
  delete_leave: { leaveId: 'l2' },
  approve_leave: { leaveId: 'l2' },
  reject_leave: { leaveId: 'l2' },
  approve_team_leave: { leaveId: 'l2' },
  reject_team_leave: { leaveId: 'l2' },
  list_balances: {},
  list_my_balances: {},
  list_team_balances: {},
  list_clock_records: PERIOD,
  list_my_clock_records: PERIOD,
  list_team_clock_records: PERIOD,
  worked_time_summary: PERIOD,
  team_worked_time: PERIOD,
  my_clock_status: {},
  clock_in: { locationType: 'office' },
  clock_out: {},
  create_clock_record: { employeeId: 'e1', ...CLOCK },
  update_clock_record: { recordId: 'r2', clockIn: '2099-01-07T08:00:00+01:00', clockOut: '2099-01-07T17:00:00+01:00' },
  request_my_clock_record: { ...CLOCK, reason: 'Forgot to clock in' },
  request_my_clock_correction: { recordId: 'r1', clockIn: '2099-01-07T08:00:00+01:00', clockOut: '2099-01-07T17:00:00+01:00' },
  list_my_clock_requests: { pendingOnly: true },
  list_team_clock_requests: {},
  list_overtime_requests: { status: 'pending' },
  list_team_overtime_requests: {},
  approve_overtime_request: { requestId: 'o2' },
  reject_overtime_request: { requestId: 'o2', reason: 'Not agreed' },
  approve_team_overtime_request: { requestId: 'o2' },
  reject_team_overtime_request: { requestId: 'o2', reason: 'Not agreed' },
  request_my_overtime: { date: '2099-01-07', hours: '1.5' },
  list_holidays: PERIOD,
  list_my_holidays: PERIOD,
  list_planned_shifts: PERIOD,
  list_my_planned_shifts: PERIOD,
  list_team_planned_shifts: PERIOD,
  create_planned_shift: SHIFT,
  create_planned_shifts: { items: [SHIFT] },
  create_team_planned_shift: SHIFT,
  delete_planned_shift: { shiftId: 's1' },
  delete_team_planned_shift: { shiftId: 's1' },
  list_documents: {},
  list_my_documents: {},
  list_my_tasks: {},
  create_my_task: { name: 'Sign contract' },
  set_my_task_status: { taskId: 't1', status: 'done' },
  create_task: { name: 'Sign contract', assigneeIds: ['2'] },
  list_expenses: PERIOD,
  list_job_postings: {},
  list_applications: { jobPostingId: 'j1' },
  move_application: { applicationId: 'a1', phaseId: 'p2' },
};

const ME = 'me@demo.factorial';
const PREFIX = '/api/2026-10-01/resources/';
const page = (data: unknown[]) => Response.json({ data, meta: { has_next_page: false, limit: 100, total: data.length } });

/**
 * A Factorial that answers every request a tool may make with a plausible record: the person (employee 1, by ME), a
 * team member (employee 2, managed by 1), a leave of each, a pending future leave, a future planned shift.
 */
const fakeFactorial = async (input: string | URL | Request, init?: RequestInit) => {
  const path = new URL(String(input)).pathname.slice(PREFIX.length);
  const method = init?.method ?? 'GET';
  if (method !== 'GET') return Response.json({ id: 'x1', employee_id: '2' });
  if (path === 'api_public/credentials') return page([{ company_id: 7, name: 'Demo' }]);
  if (path === 'employees/employees') {
    return page([
      { id: 1, email: ME, active: true },
      { id: 2, email: 'b@demo.factorial', manager_id: 1, timeoff_manager_id: null, active: true },
    ]);
  }
  const id = path.split('/')[2];
  if (id !== undefined) {
    if (path.startsWith('timeoff/leaves/')) return Response.json({ id, employee_id: id === 'mine' ? '1' : '2', approved: null, start_on: '2099-01-01' });
    if (path.startsWith('attendance/shifts/')) return Response.json({ id, employee_id: id === 'r2' ? '2' : '1' });
    if (path.startsWith('shift_management/shifts/')) return Response.json({ id, employee_id: '2', start_at: '2099-01-07T08:00:00Z', state: 'draft' });
    if (path.startsWith('tasks/tasks/')) return Response.json({ id, assignee_ids: [1] });
    if (path.startsWith('attendance/overtime_requests/')) return Response.json({ id, employee_id: '2', status: 'pending' });
    if (path.startsWith('employees/employees/')) return Response.json({ id, full_name: 'Ana Blanco', email: 'ana@demo.factorial', login_email: null, manager_id: 2 });
  }
  return page([]);
};

describe('tool catalog', () => {
  it('marks exactly the tools bound to the person (self) and to their team (team)', () => {
    const self = factorialToolCatalog.filter(entry => entry.self).map(entry => entry.name).sort();
    const team = factorialToolCatalog.filter(entry => entry.team).map(entry => entry.name).sort();
    expect(self).toEqual(
      [
        'get_my_profile', 'list_my_leaves', 'request_my_leave', 'cancel_my_leave', 'list_my_balances',
        'list_my_clock_records', 'my_clock_status', 'clock_in', 'clock_out', 'request_my_clock_record',
        'request_my_clock_correction', 'list_my_clock_requests', 'request_my_overtime', 'list_my_holidays',
        'list_my_planned_shifts', 'list_my_documents', 'list_my_tasks', 'create_my_task', 'set_my_task_status',
      ].sort(),
    );
    expect(team).toEqual(
      [
        'list_my_team', 'list_team_leaves', 'approve_team_leave', 'reject_team_leave', 'list_team_balances',
        'list_team_clock_records', 'team_worked_time', 'list_team_planned_shifts', 'create_team_planned_shift',
        'delete_team_planned_shift', 'list_team_clock_requests', 'list_team_overtime_requests',
        'approve_team_overtime_request', 'reject_team_overtime_request',
      ].sort(),
    );
    for (const entry of factorialToolCatalog) {
      // A tool bound to the person never takes an employee id.
      const fields = Object.keys((entry.inputSchema.properties ?? {}) as object);
      if (entry.self) expect(fields, entry.name).not.toContain('employeeId');
      expect(entry.self && entry.team, entry.name).toBe(false);
    }
  });

  it('lists every registered tool, matching the gateway definitions', async () => {
    expect(factorialToolCatalog.map(entry => entry.name)).toEqual(factorialGatewayTools.map(tool => tool.name));
    for (const entry of factorialToolCatalog) {
      const { upstream, broad, self, team, ...definition } = entry;
      expect(broad, entry.name).toBe(false);
      expect(typeof self).toBe('boolean');
      expect(typeof team).toBe('boolean');
      expect(definition).toEqual(factorialGatewayTools.find(tool => tool.name === entry.name));
      expect(upstream.length).toBeGreaterThan(0);
      for (const operation of upstream) {
        expect(operation.access === 'read' ? operation.method === 'GET' : true).toBe(true);
        if (entry.riskLevel === 'read') {
          expect(operation.access).toBe('read');
        }
      }
    }

    const { mcpClient } = await connect();
    const { tools } = await mcpClient.listTools();
    expect(tools.map(tool => tool.name).sort()).toEqual(
      factorialToolCatalog.map(entry => `factorial_${entry.name}`).sort(),
    );
    for (const tool of tools) {
      const entry = factorialToolCatalog.find(e => `factorial_${e.name}` === tool.name)!;
      expect(entry.title).toBe(tool.title);
      expect(entry.description).toBe(tool.description);
      expect(Object.keys(entry.inputSchema.properties as object).sort()).toEqual(
        Object.keys(tool.inputSchema.properties ?? {}).sort(),
      );
    }
  });

  it('is deeply frozen', () => {
    expect(Object.isFrozen(factorialToolCatalog)).toBe(true);
    const visit = (value: unknown) => {
      if (typeof value === 'object' && value !== null) {
        expect(Object.isFrozen(value)).toBe(true);
        Object.values(value).forEach(visit);
      }
    };
    visit(factorialToolCatalog);
    expect(() => {
      (factorialToolCatalog[0] as { name: string }).name = 'changed';
    }).toThrow(TypeError);
  });

  it('declares exactly the upstream requests each tool makes', async () => {
    process.env.FACTORIAL_ENABLE_WRITES = 'true';
    for (const entry of factorialToolCatalog) {
      const input = SAMPLE_INPUTS[entry.name];
      expect(input, `sample input for ${entry.name}`).toBeDefined();
      const fetchImpl = vi.fn(fakeFactorial);
      const gw = createFactorialGateway({ accessToken: KEY_A, baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch });
      const result = await gw.callTool(entry.name, input!, { actAs: { email: ME } });
      expect(result.isError, `${entry.name}: ${texts(result).join(' ')}`).toBeUndefined();

      const declared = entry.upstream.map(op => ({
        method: op.method,
        path: new RegExp(`^${op.path.replace(/\{(\w+)\}/g, '[^/]+')}$`),
      }));
      const made = (fetchImpl.mock.calls as unknown as Array<[string, RequestInit | undefined]>).map(([url, init]) => ({
        method: init?.method ?? 'GET',
        path: new URL(url).pathname,
      }));
      expect(made.length, entry.name).toBeGreaterThan(0);
      for (const request of made) {
        expect(
          declared.some(op => op.method === request.method && op.path.test(request.path)),
          `${entry.name} made ${request.method} ${request.path}`,
        ).toBe(true);
      }
    }
  });
});
