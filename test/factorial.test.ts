// Factorial specifics, against a mocked Factorial: paging, the person a call is made for, the team, the checks right
// before a change, and the personal data that never leaves the server.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFactorialGateway } from '../src/gateway.js';
import { API, texts } from './helpers.js';

const KEY = 'Zq7pX2vK9mWb4TnR8yLc3HdJ6fGs1QeU'; // gitleaks:allow (a test value, not a key)
const ME = 'mette.hansen@demobyg.factorial';
const PREFIX = '/api/2026-10-01/resources/';

const originalEnv = { ...process.env };
beforeEach(() => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('FACTORIAL_')) delete process.env[name];
  }
});
afterEach(() => {
  process.env = { ...originalEnv };
});

type Handler = (path: string, url: URL, init: RequestInit | undefined) => unknown;

const page = (data: unknown[], next?: string) => ({
  data,
  meta: { has_next_page: next !== undefined, end_cursor: next, limit: 100, total: data.length },
});

/** A gateway on a fake Factorial: `handler` answers by path (after the resources prefix); a Response is sent as it is. */
function factorial(handler: Handler) {
  const calls: Array<{ method: string; path: string; url: URL; body: unknown }> = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.slice(PREFIX.length);
    const method = init?.method ?? 'GET';
    calls.push({ method, path, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const answer = handler(path, url, init) ?? (path === 'api_public/credentials' ? page([{ company_id: 7 }]) : undefined);
    if (answer instanceof Response) return answer;
    if (answer === undefined) return Response.json({ message: 'no stub' }, { status: 404 });
    return Response.json(answer);
  });
  const gw = createFactorialGateway({
    accessToken: KEY,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    maxAttempts: 1,
    policy: { enableWrites: true },
  });
  const writes = () => calls.filter(call => call.method !== 'GET');
  return { gw, calls, writes };
}

const EMPLOYEES = [
  { id: 1, email: ME, login_email: ME, active: true },
  { id: 2, email: 'anna@demobyg.factorial', login_email: null, manager_id: 1, timeoff_manager_id: null, active: true },
  { id: 3, email: 'bo@demobyg.factorial', login_email: null, timeoff_manager_id: 1, active: true },
  { id: 4, email: 'carl@demobyg.factorial', login_email: null, timeoff_manager_id: null, active: true },
  { id: 5, email: 'dina@demobyg.factorial', login_email: null, manager_id: 9, timeoff_manager_id: null, active: true },
  { id: 6, email: 'eva@demobyg.factorial', login_email: null, manager_id: 1, timeoff_manager_id: null, active: false },
];
const TEAMS = [{ id: 't1', name: 'Shop', lead_ids: [1], employee_ids: [1, 4] }];

/** The standard company: employee 1 is the person; 2, 3 and 4 are in their team; 5 is not; 6 has left. */
function company(extra: Handler = () => undefined): Handler {
  return (path, url, init) => {
    const answer = extra(path, url, init);
    if (answer !== undefined) return answer;
    if (path === 'api_public/credentials') return page([{ company_id: 7, name: 'Demobyg' }]);
    if (path === 'employees/employees') {
      const emails = url.searchParams.getAll('emails[]');
      return page(emails.length ? EMPLOYEES.filter(e => emails.includes(e.email)) : EMPLOYEES);
    }
    if (path === 'teams/teams') return page(TEAMS);
    const one = /^employees\/employees\/([^/]+)$/.exec(path);
    if (one) return EMPLOYEES.find(e => String(e.id) === one[1]);
    return undefined;
  };
}

const future = '2099-03-01';

describe('paging', () => {
  it('follows end_cursor while has_next_page, and says when it stopped early', async () => {
    const { gw, calls } = factorial((path, url) => {
      if (path !== 'timeoff/leave_types') return undefined;
      const after = url.searchParams.get('after_id');
      const n = after === null ? 0 : Number(after);
      return page([{ id: `lt${n}`, name: `Type ${n}` }], `${n + 1}`);
    });
    const result = await gw.callTool('list_leave_types', {});
    expect(result.isError).toBeUndefined();
    const data = result.structuredContent as { leaveTypes: unknown[]; truncated: boolean };
    expect(data.leaveTypes).toHaveLength(20);
    expect(data.truncated).toBe(true);
    expect(calls.map(call => call.url.searchParams.get('limit'))).toEqual(Array(20).fill('100'));
    expect(calls[1]?.url.searchParams.get('after_id')).toBe('1');
  });

  it('stops at the last page without truncation', async () => {
    const { gw, calls } = factorial(path =>
      path === 'timeoff/leave_types' ? page([{ id: 'lt1', name: 'Holiday', active: true }]) : undefined,
    );
    const result = await gw.callTool('list_leave_types', {});
    expect(result.structuredContent).toMatchObject({ leaveTypes: [{ id: 'lt1', name: 'Holiday', active: true }], truncated: false });
    expect(calls).toHaveLength(1);
  });
});

describe('the person a call is made for', () => {
  it('is the one active employee with that work or login email, case-insensitively', async () => {
    const { gw, calls } = factorial(
      company(path => (path === 'timeoff/leaves' ? page([{ id: 'l1', employee_id: 1, start_on: future, approved: true }]) : undefined)),
    );
    const result = await gw.callTool('list_my_leaves', {}, { actAs: { email: ME.toUpperCase() } });
    expect(result.isError).toBeUndefined();
    expect(calls[0]?.url.searchParams.getAll('emails[]')).toEqual([ME]);
    const leaves = calls.find(call => call.path === 'timeoff/leaves');
    expect(leaves?.url.searchParams.getAll('employee_ids[]')).toEqual(['1']);
  });

  it('never matches on the login email, which can be private (Codex review)', async () => {
    const { gw } = factorial(
      company(path => {
        if (path === 'employees/employees') return page([{ id: 8, email: 'other@demobyg.factorial', login_email: ME, active: true }]);
        if (path === 'employees/employees/8') return { id: 8, full_name: 'Mette Hansen' };
        return undefined;
      }),
    );
    const result = await gw.callTool('get_my_profile', {}, { actAs: { email: ME } });
    expect(result).toMatchObject({ isError: true, actAsRefused: 'no_user' });
  });

  it('refuses with no_user when there is no employee or more than one, and never falls back', async () => {
    for (const found of [[], [{ id: 1, email: ME, active: true }, { id: 2, email: ME, active: true }], [{ id: 1, email: `x${ME}`, active: true }]]) {
      const { gw, writes, calls } = factorial(company(path => (path === 'employees/employees' ? page(found) : undefined)));
      const result = await gw.callTool('request_my_leave', { leaveTypeId: 'lt1', startOn: future, finishOn: future }, { actAs: { email: ME } });
      expect(result).toMatchObject({ isError: true, actAsRefused: 'no_user' });
      expect(writes()).toEqual([]);
      expect(calls.some(call => call.path === 'api_public/credentials')).toBe(false);
      expect(JSON.stringify(result)).not.toContain(ME);
    }
  });

  it('is the token\'s own employee without actAs, and refused for a company token', async () => {
    const own = factorial(path => {
      if (path === 'api_public/credentials') return page([{ company_id: 7, employee_id: 4 }]);
      if (path === 'timeoff/leaves') return page([]);
      return undefined;
    });
    expect((await own.gw.callTool('list_my_leaves', {})).isError).toBeUndefined();
    expect(own.calls.find(call => call.path === 'timeoff/leaves')?.url.searchParams.getAll('employee_ids[]')).toEqual(['4']);

    const companyToken = factorial(path => (path === 'api_public/credentials' ? page([{ company_id: 7 }]) : undefined));
    expect(await companyToken.gw.callTool('list_my_leaves', {})).toMatchObject({ isError: true, actAsRefused: 'no_user' });
  });

  it('binds my requests and records to the person', async () => {
    const { gw, writes } = factorial(company((path, _url, init) => (init?.method === 'POST' ? { id: 'n1', employee_id: 1 } : undefined)));
    await gw.callTool('request_my_leave', { leaveTypeId: 'lt1', startOn: future, finishOn: future }, { actAs: { email: ME } });
    await gw.callTool('clock_in', { locationType: 'office' }, { actAs: { email: ME } });
    await gw.callTool('create_my_task', { name: 'Read the handbook' }, { actAs: { email: ME } });
    expect(writes().map(call => [call.path, (call.body as Record<string, unknown>).employee_id ?? (call.body as Record<string, unknown>).assignee_ids])).toEqual([
      ['timeoff/leaves', '1'],
      ['attendance/shifts/clock_in', '1'],
      ['tasks/tasks', ['1']],
    ]);
  });
});

describe('the team', () => {
  const leave = (id: string, employee: number, approved: boolean | null = null, start = future) => ({ id, employee_id: employee, approved, start_on: start });

  it('is direct and time-off reports and members of teams the person leads, active only, never the person', async () => {
    const { gw } = factorial(company());
    const result = await gw.callTool('list_my_team', {}, { actAs: { email: ME } });
    const ids = (result.structuredContent as { members: Array<{ id: string }> }).members.map(member => member.id).sort();
    expect(ids).toEqual(['2', '3', '4']);
  });

  it('refuses an employee outside the team before anything is sent', async () => {
    const { gw, writes, calls } = factorial(company(path => (path === 'timeoff/leaves/l5' ? leave('l5', 5) : undefined)));
    const decided = await gw.callTool('approve_team_leave', { leaveId: 'l5' }, { actAs: { email: ME } });
    expect(decided.isError).toBe(true);
    expect(texts(decided).join(' ')).toContain('not in your team');
    const listed = await gw.callTool('list_team_leaves', { employeeId: '5' }, { actAs: { email: ME } });
    expect(listed.isError).toBe(true);
    const shift = await gw.callTool(
      'create_team_planned_shift',
      { employeeId: '5', startAt: '2099-03-01T08:00:00+01:00', endAt: '2099-03-01T16:00:00+01:00' },
      { actAs: { email: ME } },
    );
    expect(shift.isError).toBe(true);
    expect(writes()).toEqual([]);
    expect(calls.some(call => call.path === 'timeoff/leaves')).toBe(false);
  });

  it("refuses deciding on the person's own leave", async () => {
    const { gw, writes } = factorial(company(path => (path === 'timeoff/leaves/l1' ? leave('l1', 1) : undefined)));
    const result = await gw.callTool('approve_team_leave', { leaveId: 'l1' }, { actAs: { email: ME } });
    expect(result.isError).toBe(true);
    expect(texts(result).join(' ')).toContain('your own leave');
    expect(writes()).toEqual([]);
  });

  it('approves a pending leave of a team member', async () => {
    const { gw, writes } = factorial(
      company((path, _url, init) => {
        if (path === 'timeoff/leaves/l2') return leave('l2', 2);
        if (path === 'timeoff/leaves/approve' && init?.method === 'POST') return leave('l2', 2, true);
        return undefined;
      }),
    );
    const result = await gw.callTool('approve_team_leave', { leaveId: 'l2' }, { actAs: { email: ME } });
    expect(result.structuredContent).toMatchObject({ id: 'l2', status: 'approved' });
    expect(writes().map(call => [call.path, call.body])).toEqual([['timeoff/leaves/approve', { id: 'l2' }]]);
  });

  it('keeps only team members in a team list, whatever Factorial answers', async () => {
    const { gw, calls } = factorial(
      company(path => (path === 'timeoff/leaves' ? page([leave('l2', 2), leave('l5', 5)]) : undefined)),
    );
    const result = await gw.callTool('list_team_leaves', {}, { actAs: { email: ME } });
    expect((result.structuredContent as { leaves: Array<{ id: string }> }).leaves.map(l => l.id)).toEqual(['l2']);
    expect(calls.find(call => call.path === 'timeoff/leaves')?.url.searchParams.getAll('employee_ids[]').sort()).toEqual(['2', '3', '4']);
  });
});

describe('checks right before a change', () => {
  const leave = (approved: boolean | null, start: string, employee = 1) => ({ id: 'l1', employee_id: employee, approved, start_on: start });

  it('refuses to approve or reject a leave that has been decided, before the POST', async () => {
    for (const approved of [true, false]) {
      const { gw, writes } = factorial(path => (path === 'timeoff/leaves/l1' ? leave(approved, future) : undefined));
      for (const tool of ['approve_leave', 'reject_leave']) {
        const result = await gw.callTool(tool, { leaveId: 'l1' });
        expect(result.isError, tool).toBe(true);
        expect(texts(result).join(' ')).toContain('already been');
      }
      expect(writes()).toEqual([]);
    }
  });

  it('deletes only a pending leave that starts after today', async () => {
    for (const [approved, start, allowed] of [
      [null, future, true],
      [true, future, false],
      [false, future, false],
      [null, '2020-01-01', false],
      [null, new Date().toISOString().slice(0, 10), false],
    ] as const) {
      const { gw, writes } = factorial((path, _url, init) => {
        if (path === 'timeoff/leaves/l1' && init?.method === 'DELETE') return leave(approved, start);
        if (path === 'timeoff/leaves/l1') return leave(approved, start);
        return undefined;
      });
      const result = await gw.callTool('delete_leave', { leaveId: 'l1' });
      expect(result.isError === true, `${approved} ${start}`).toBe(!allowed);
      expect(writes().length).toBe(allowed ? 1 : 0);
    }
  });

  it('cancels only my own pending future leave', async () => {
    const mine = factorial(company((path, _url, init) => (path === 'timeoff/leaves/l1' ? leave(null, future, init?.method === 'DELETE' ? 1 : 1) : undefined)));
    expect((await mine.gw.callTool('cancel_my_leave', { leaveId: 'l1' }, { actAs: { email: ME } })).isError).toBeUndefined();
    expect(mine.writes().map(call => call.method)).toEqual(['DELETE']);

    const theirs = factorial(company(path => (path === 'timeoff/leaves/l1' ? leave(null, future, 2) : undefined)));
    const result = await theirs.gw.callTool('cancel_my_leave', { leaveId: 'l1' }, { actAs: { email: ME } });
    expect(result.isError).toBe(true);
    expect(texts(result).join(' ')).toContain('not yours');
    expect(theirs.writes()).toEqual([]);
  });

  it('removes only a planned shift that is a draft and has not begun', async () => {
    for (const [start, state, allowed] of [
      ['2099-03-01T08:00:00Z', 'draft', true],
      ['2020-03-01T08:00:00Z', 'draft', false],
      ['2099-03-01T08:00:00Z', 'published', false],
      ['2099-03-01T08:00:00Z', undefined, false],
      ['2099-03-01T08:00:00Z', 'something else', false],
    ] as const) {
      const { gw, writes } = factorial(path => (path === 'shift_management/shifts/s1' ? { id: 's1', employee_id: 2, start_at: start, ...(state === undefined ? {} : { state }) } : undefined));
      const result = await gw.callTool('delete_planned_shift', { shiftId: 's1' });
      expect(result.isError === true, `${start} ${state}`).toBe(!allowed);
      expect(writes().length).toBe(allowed ? 1 : 0);
    }
  });

  it('asks to correct only my own clock record', async () => {
    const { gw, writes } = factorial(company(path => (path === 'attendance/shifts/r1' ? { id: 'r1', employee_id: 2 } : undefined)));
    const result = await gw.callTool('request_my_clock_correction', { recordId: 'r1', clockOut: '2099-03-01T17:00:00+01:00' }, { actAs: { email: ME } });
    expect(result.isError).toBe(true);
    expect(writes()).toEqual([]);
  });
});

describe('employee changes', () => {
  it('sends only the work fields it was given, never bank, identity or contact fields', async () => {
    const { gw, writes } = factorial((path, _url, init) => (init?.method === 'PUT' ? { id: 'e1', phone_number: '600000000' } : undefined));
    const result = await gw.callTool('update_employee', { employeeId: 'e1', locationId: 'l2', employeeNumber: 'A7' });
    expect(result.isError).toBeUndefined();
    expect(writes().map(call => call.body)).toEqual([{ id: 'e1', location_id: 'l2', company_identifier: 'A7' }]);
    expect(result.structuredContent).not.toHaveProperty('phoneNumber');
    for (const field of ['bankNumber', 'identifier', 'socialSecurityNumber', 'addressLine1', 'personalEmail', 'phoneNumber', 'contactNumber']) {
      const refused = await gw.callTool('update_employee', { employeeId: 'e1', [field]: 'x' });
      expect(refused.isError, field).toBe(true);
    }
    expect(writes()).toHaveLength(1);
  });

  it('refuses an empty change', async () => {
    const { gw, writes } = factorial(() => undefined);
    expect((await gw.callTool('update_employee', { employeeId: 'e1' })).isError).toBe(true);
    expect(writes()).toEqual([]);
  });

  it('never changes a manager or time-off approver: they decide who sees and approves whose data', async () => {
    const { gw, writes } = factorial((path, _url, init) => (init?.method === 'PUT' ? { id: 'e1' } : undefined));
    for (const input of [{ employeeId: 'e1', managerId: 'e2' }, { employeeId: 'e1', timeoffManagerId: 'e2' }, { employeeId: 'e1', employeeNumber: 'A7', managerId: 'e2' }]) {
      const result = await gw.callTool('update_employee', input as never);
      expect(result.isError, JSON.stringify(input)).toBe(true);
    }
    expect(writes()).toEqual([]);
  });
});

describe('personal data that never leaves the server', () => {
  const FORBIDDEN = [
    'identifier',
    'social_security_number',
    'bank_number',
    'swift_bic',
    'address_line_1',
    'birthday_on',
    'personal_email',
    'contact_number',
    'termination_reason',
    'disability_percentage_cents',
  ];
  const SECRET_VALUES = ['QKG587532Y', '150126298420', 'ES6220809324750000000000', 'Calle Adaro 10', '1990-06-06', 'ana.private@mail.test', 'Family reasons'];

  it('is left out of employees and leaves, and clock records lose their location', async () => {
    const employee = {
      id: 2,
      full_name: 'Ana Blanco',
      email: 'ana@demobyg.factorial',
      identifier: 'QKG587532Y',
      social_security_number: '150126298420',
      bank_number: 'ES6220809324750000000000',
      address_line_1: 'Calle Adaro 10',
      birthday_on: '1990-06-06',
      personal_email: 'ana.private@mail.test',
      termination_reason: 'Family reasons',
      active: true,
    };
    const { gw } = factorial(path => {
      if (path === 'employees/employees') return page([employee]);
      if (path === 'employees/employees/2') return employee;
      if (path === 'timeoff/leaves') {
        return page([{ id: 'l1', employee_id: 2, start_on: future, description: 'Calle Adaro 10', reason: 'Family reasons', medical_leave_type: 4, leave_type_id: 'lt-sick', leave_type_name: 'Sick leave', approved: null }]);
      }
      if (path === 'attendance/shifts') {
        return page([{ id: 'r1', employee_id: 2, date: future, in_location_latitude: 41.39, in_location_longitude: 2.17, out_location_latitude: 41.39, minutes: 480 }]);
      }
      return undefined;
    });
    const answers = [
      await gw.callTool('list_employees', {}),
      await gw.callTool('get_employee', { employeeId: '2' }),
      await gw.callTool('list_leaves', {}),
      await gw.callTool('list_clock_records', { from: future, to: future }),
    ];
    for (const answer of answers) {
      expect(answer.isError, texts(answer)[0]).toBeUndefined();
      const serialised = JSON.stringify(answer);
      for (const value of SECRET_VALUES) expect(serialised, value).not.toContain(value);
      for (const field of FORBIDDEN) expect(serialised, field).not.toContain(`"${field}"`);
      expect(serialised).not.toMatch(/latitude|longitude|41\.39|medical|"reason"|"description"|Sick leave|lt-sick|leaveType/);
    }
    expect(answers[3]?.structuredContent).toMatchObject({ records: [{ id: 'r1', minutes: 480 }] });
  });
});

describe('expenses', () => {
  it('gives amounts from cents as decimal strings with the currency, never a float (Fable review)', async () => {
    const { gw } = factorial(path =>
      path === 'expenses/expenses' ? page([{ id: 1, amount: 1250, currency: 'eur', category: { id: 'c1', name: 'Taxi' } }, { id: 2, amount: '700', currency: 'EUR' }, { id: 3, amount: 1.005 }]) : undefined,
    );
    const result = await gw.callTool('list_expenses', { from: '2026-11-01', to: '2026-11-30' });
    const amounts = (result.structuredContent as { expenses: Array<{ amount: string | null; currency: string | null }> }).expenses;
    expect(amounts.map(e => [e.amount, e.currency])).toEqual([
      ['12.50', 'EUR'],
      ['7.00', 'EUR'],
      [null, null],
    ]);
    expect((result.structuredContent as { expenses: Array<{ category: string | null }> }).expenses[0]?.category).toBe('Taxi');
  });

  it('has no tool that approves, pays or reimburses', async () => {
    const { factorialToolCatalog } = await import('../src/gateway.js');
    for (const entry of factorialToolCatalog) {
      if (entry.riskLevel !== 'read') expect(entry.name).not.toMatch(/expense|pay|reimburse/i);
      for (const op of entry.upstream) {
        if (op.access === 'write') expect(op.path, entry.name).not.toMatch(/expenses|payroll|compensations|banking|finance/);
      }
      expect(entry.functions, entry.name).toEqual([]);
    }
  });
});

describe('the base address', () => {
  it('is the production API by default, with the API version in every path', async () => {
    const { gw, calls } = factorial(path => (path === 'api_public/credentials' ? page([{ company_id: 7, name: 'Demobyg' }]) : undefined));
    const result = await gw.callTool('check_connection', {});
    expect(result.structuredContent).toEqual({ connected: true, companyId: '7', companyName: 'Demobyg', tokenKind: 'company' });
    expect(calls[0]?.url.origin).toBe('https://api.factorialhr.com');
    expect(calls[0]?.url.pathname).toBe('/api/2026-10-01/resources/api_public/credentials');
    expect(API).toBe('https://api.factorialhr.com/api/2026-10-01/resources');
  });
});

describe('the review of PR #5 (Codex and the value review)', () => {
  const leave = (over: Record<string, unknown>) => ({ id: 'l1', employee_id: 2, start_on: future, approved: null, ...over });

  it('refuses the person when the lookup of their email was cut short, or Factorial does not say they are active', async () => {
    const truncated = factorial(company(path => (path === 'employees/employees' ? page([{ id: 1, email: ME, active: true }], 'next') : undefined)));
    const cut = await truncated.gw.callTool('request_my_leave', { leaveTypeId: 'lt1', startOn: future, finishOn: future }, { actAs: { email: ME } });
    expect(cut).toMatchObject({ isError: true, actAsRefused: 'no_user' });
    expect(truncated.writes()).toEqual([]);
    const unknown = factorial(company(path => (path === 'employees/employees' ? page([{ id: 1, email: ME }]) : undefined)));
    const noActive = await unknown.gw.callTool('request_my_leave', { leaveTypeId: 'lt1', startOn: future, finishOn: future }, { actAs: { email: ME } });
    expect(noActive).toMatchObject({ isError: true, actAsRefused: 'no_user' });
    expect(unknown.writes()).toEqual([]);
  });

  it('decides or deletes a leave only when Factorial says it is waiting (approved present and null)', async () => {
    const shapes: Array<Record<string, unknown>> = [{}, { approved: 'yes' }, { approved: 0 }];
    for (const shape of shapes) {
      const body: Record<string, unknown> = { id: 'l1', employee_id: 2, start_on: future, ...shape };
      const { gw, writes } = factorial(company(path => (path === 'timeoff/leaves/l1' ? body : undefined)));
      for (const tool of ['approve_leave', 'reject_leave', 'delete_leave']) {
        const result = await gw.callTool(tool, { leaveId: 'l1' });
        expect(result.isError, `${tool} ${JSON.stringify(shape)}`).toBe(true);
      }
      expect(writes()).toEqual([]);
    }
  });

  it('refuses a start that cannot be read before a delete', async () => {
    for (const startOn of ['not-a-date', '2099-02-30', null]) {
      const { gw, writes } = factorial(company(path => (path === 'timeoff/leaves/l1' ? leave({ start_on: startOn }) : undefined)));
      expect((await gw.callTool('delete_leave', { leaveId: 'l1' })).isError).toBe(true);
      expect(writes()).toEqual([]);
    }
    for (const startAt of ['not-a-time', '', null]) {
      const { gw, writes } = factorial(company(path => (path === 'shift_management/shifts/s1' ? { id: 's1', employee_id: 2, start_at: startAt } : undefined)));
      expect((await gw.callTool('delete_planned_shift', { shiftId: 's1' })).isError).toBe(true);
      expect(writes()).toEqual([]);
    }
  });

  it("never lets the person decide or delete their own leave or change their own record through HR's tools", async () => {
    const { gw, writes } = factorial(
      company((path, _url, init) => {
        if (init?.method === 'POST') return leave({ employee_id: 1, approved: true });
        if (path === 'timeoff/leaves/l1') return leave({ employee_id: 1 });
        if (path === 'attendance/overtime_requests/o1') return { id: 'o1', employee_id: 1, status: 'pending' };
        return undefined;
      }),
    );
    const calls: Array<[string, Record<string, unknown>]> = [
      ['approve_leave', { leaveId: 'l1' }],
      ['reject_leave', { leaveId: 'l1' }],
      ['delete_leave', { leaveId: 'l1' }],
      ['approve_overtime_request', { requestId: 'o1' }],
      ['reject_overtime_request', { requestId: 'o1', reason: 'no' }],
      ['update_employee', { employeeId: '1', employeeNumber: 'A7' }],
    ];
    for (const [tool, input] of calls) {
      const result = await gw.callTool(tool, input as never, { actAs: { email: ME } });
      expect(result.isError, tool).toBe(true);
    }
    expect(writes()).toEqual([]);
    // An HR person who is no employee may decide anyone's.
    const outside = await gw.callTool('approve_leave', { leaveId: 'l1' }, { actAs: { email: 'hr@outside.test' } });
    expect(outside.isError).toBeUndefined();
    expect(writes().map(call => call.path)).toEqual(['timeoff/leaves/approve']);
  });

  it('gives the work email only, never the login email', async () => {
    const { gw } = factorial(path => (path === 'employees/employees/9' ? { id: 9, login_email: 'private@mail.test', personal_email: 'private@mail.test' } : undefined));
    const result = await gw.callTool('get_employee', { employeeId: '9' });
    expect((result.structuredContent as { workEmail: unknown }).workEmail).toBeNull();
    expect(JSON.stringify(result)).not.toContain('private@mail.test');
  });

  it("sends the token through the gateway to Factorial's own hosts only", () => {
    for (const baseUrl of [
      'http://127.0.0.1:9',
      'http://localhost',
      'https://evil.api.factorialhr.com',
      'https://api.factorialhr.com.evil.test',
      'https://api.factorialhr.com:8443',
      'https://example.test',
    ]) {
      expect(() => createFactorialGateway({ accessToken: KEY, baseUrl }), baseUrl).toThrow();
      const sneaked = { accessToken: KEY, baseUrl, allowCustomBaseUrl: true } as unknown as Parameters<typeof createFactorialGateway>[0];
      expect(() => createFactorialGateway(sneaked), baseUrl).toThrow();
    }
    expect(() => createFactorialGateway({ accessToken: KEY, baseUrl: 'https://api.eu2.demo.factorial.dev' })).not.toThrow();
  });

  it('asks to add or correct my own clock records as requests, never writing the register', async () => {
    const { gw, writes } = factorial(
      company((path, _url, init) => {
        if (path === 'attendance/shifts/r1') return { id: 'r1', employee_id: 1 };
        if (init?.method === 'POST') return { id: 'q1', employee_id: 1, approved: null, request_type: 'create_shift' };
        return undefined;
      }),
    );
    const add = await gw.callTool(
      'request_my_clock_record',
      { date: '2099-03-01', clockIn: '2099-03-01T08:00:00+01:00', clockOut: '2099-03-01T16:00:00+01:00' },
      { actAs: { email: ME } },
    );
    expect(add.isError).toBeUndefined();
    expect((add.structuredContent as { status: string }).status).toBe('pending');
    const fix = await gw.callTool('request_my_clock_correction', { recordId: 'r1', clockIn: '2099-03-01T08:00:00+01:00', clockOut: '2099-03-01T17:00:00+01:00' }, { actAs: { email: ME } });
    expect(fix.isError).toBeUndefined();
    const body = (call: { body: unknown }) => call.body as Record<string, unknown>;
    expect(writes().map(call => [call.path, body(call).request_type, body(call).employee_id])).toEqual([
      ['attendance/edit_timesheet_requests', 'create_shift', '1'],
      ['attendance/edit_timesheet_requests', 'update_shift', '1'],
    ]);
  });

  it("decides only pending overtime of the team, never the lead's own, and asks for my overtime in my name", async () => {
    const requests: Record<string, unknown> = {
      o2: { id: 'o2', employee_id: 2, status: 'pending' },
      o5: { id: 'o5', employee_id: 5, status: 'pending' },
      o3: { id: 'o3', employee_id: 3, status: 'approved' },
      o1: { id: 'o1', employee_id: 1, status: 'pending' },
    };
    const { gw, writes } = factorial(
      company((path, _url, init) => {
        const id = path.split('/')[2];
        if (path.startsWith('attendance/overtime_requests/') && id && requests[id]) return requests[id];
        if (init?.method === 'POST') return { id: 'x', employee_id: 1, status: 'pending', hours_amount_in_cents: 150 };
        return undefined;
      }),
    );
    for (const requestId of ['o5', 'o3', 'o1']) {
      expect((await gw.callTool('approve_team_overtime_request', { requestId }, { actAs: { email: ME } })).isError, requestId).toBe(true);
    }
    expect(writes()).toEqual([]);
    expect((await gw.callTool('approve_team_overtime_request', { requestId: 'o2' }, { actAs: { email: ME } })).isError).toBeUndefined();
    const mine = await gw.callTool('request_my_overtime', { date: '2099-03-01', hours: '1.5' }, { actAs: { email: ME } });
    expect((mine.structuredContent as { hours: string }).hours).toBe('1.50');
    expect(writes().map(call => [call.path, call.body])).toEqual([
      ['attendance/overtime_requests/approve', { id: 'o2' }],
      ['attendance/overtime_requests', { employee_id: '1', author_id: '1', date: '2099-03-01', hours_amount: 1.5 }],
    ]);
  });

  it('counts absence of non-worked leave types in working days less holidays, a half day as 0.5, and hides small groups', async () => {
    const leaves = [
      { id: 'a', employee_id: 2, start_on: '2099-03-02', finish_on: '2099-03-06', approved: true },
      { id: 'b', employee_id: 3, start_on: '2099-03-02', finish_on: '2099-03-02', half_day: 'beginning_of_day', approved: true },
      { id: 'c', employee_id: 4, start_on: '2099-03-09', finish_on: '2099-03-09', approved: true },
      { id: 'd', employee_id: 5, start_on: '2099-03-09', finish_on: '2099-03-09', approved: null },
    ];
    const people = [
      { id: 2, location_id: 'madrid' },
      { id: 3, location_id: 'madrid' },
      { id: 4, location_id: 'lisboa' },
      { id: 5, location_id: 'lisboa' },
    ];
    const { gw, calls } = factorial(path => {
      if (path === 'timeoff/leaves') return page(leaves);
      if (path === 'employees/employees') return page(people);
      // A holiday everywhere on the 4th, and one in Lisbon only on the 9th: it is no working day for employee 4 only.
      if (path === 'holidays/company_holidays') return page([{ id: 'h', date: '2099-03-04' }, { id: 'l', date: '2099-03-09', location_id: 'lisboa' }]);
      return undefined;
    });
    const result = await gw.callTool('absence_summary', { from: '2099-03-01', to: '2099-03-31' });
    // 2-6 March is five weekdays less the holiday on the 4th: 4; the half day: 0.5; the 9th is Lisbon's holiday: 0.
    // One person waits for an answer: fewer than three, so that count is hidden too.
    expect(result.structuredContent).toEqual({
      from: '2099-03-01',
      to: '2099-03-31',
      approvedLeaves: 3,
      pendingLeaves: null,
      peopleWithLeave: 3,
      workingDaysAbsent: 4.5,
      holidaysSubtracted: 2,
      truncated: false,
    });
    expect(calls.find(call => call.path === 'timeoff/leaves')?.url.searchParams.get('type_is_workable')).toBe('false');
    const small = factorial(path =>
      path === 'timeoff/leaves' ? page(leaves.slice(0, 2)) : path === 'holidays/company_holidays' ? page([]) : path === 'employees/employees' ? page(people) : undefined,
    );
    const hidden = (await small.gw.callTool('absence_summary', { from: '2099-03-01', to: '2099-03-31' })).structuredContent as Record<string, unknown>;
    expect([hidden.approvedLeaves, hidden.peopleWithLeave, hidden.workingDaysAbsent]).toEqual([null, null, null]);
  });

  it('names the employees in lists, and gives balances with unit, period and carry-over', async () => {
    const { gw } = factorial(path => {
      if (path === 'employees/employees') return page([{ id: 2, access_id: 'acc2', full_name: 'Ana Blanco' }]);
      if (path === 'timeoff/allowances') return page([{ id: 10, name: 'Vacaciones', allowance_type: 'days', leave_type_ids: [5] }]);
      if (path === 'timeoff/leave_types') return page([{ id: 5, name: 'Vacaciones', identifier: 'holiday' }]);
      if (path === 'timeoff/allowance_stats') {
        return page([
          {
            employee_id: 2,
            allowance_id: 10,
            available_days: '12.5',
            used_days: '10.0',
            total: '22.5',
            accumulated_carry_over: '3.0',
            outstanding_units: '2.0',
            cycles: [{ start_at: '2000-01-01', end_at: '2999-12-31' }],
            cycle_carry_overs: [{ from_cycle_ending_on: '2098-12-31', expire_in_months: 3, non_expire: false, total: '3.0', taken: '1.0', expired: '0.0' }],
          },
        ]);
      }
      if (path === 'documents/documents') {
        return page([
          { id: 'd1', employee_id: 2, filename: 'Contrato.pdf', signature_status: 'pending', signees: ['acc2'] },
          { id: 'd2', signature_status: 'completed' },
        ]);
      }
      if (path === 'shift_management/shifts') return page([{ id: 's', employee_id: 2 }]);
      return undefined;
    });
    const balances = (await gw.callTool('list_balances', {})).structuredContent as { balances: Array<Record<string, unknown>> };
    expect(balances.balances[0]).toMatchObject({
      employeeName: 'Ana Blanco',
      allowance: 'Vacaciones',
      unit: 'days',
      cycleStart: '2000-01-01',
      available: 12.5,
      carriedOver: 3,
      carryOverExpiresOn: '2099-03-31',
      scheduled: 2,
    });
    const documents = (await gw.callTool('list_documents', { signatureStatus: 'pending' })).structuredContent as { documents: Array<Record<string, unknown>> };
    expect(documents.documents).toEqual([expect.objectContaining({ id: 'd1', employeeName: 'Ana Blanco', signees: [{ accessId: 'acc2', name: 'Ana Blanco' }] })]);
    const shifts = (await gw.callTool('list_planned_shifts', { from: '2099-03-07', to: '2099-03-07' })).structuredContent as { shifts: Array<Record<string, unknown>> };
    expect(shifts.shifts[0]?.employeeName).toBe('Ana Blanco');
  });

  it("never gives someone else's sick leave balance: only holiday and time off in lieu, and the person's own in full", async () => {
    const stat = (employee: number, allowance: number) => ({ employee_id: employee, allowance_id: allowance, available_days: '1.0', used_days: '4.0', cycles: [] });
    const { gw } = factorial(
      company((path, url) => {
        if (path === 'timeoff/allowances') {
          return page([
            { id: 10, name: 'Vacaciones', allowance_type: 'days', leave_type_ids: [50] },
            { id: 11, name: 'Bolsa de horas', allowance_type: 'hours', source_units: 'overtime_units', leave_type_ids: [51] },
            { id: 12, name: 'Baja por enfermedad', allowance_type: 'days', leave_type_ids: [52] },
            { id: 13, name: 'Vacaciones y médico', allowance_type: 'days', leave_type_ids: [50, 52] },
            { id: 14, name: 'Sin tipos', allowance_type: 'days' },
          ]);
        }
        if (path === 'timeoff/leave_types') {
          return page([
            { id: 50, name: 'Vacaciones', identifier: 'holiday' },
            { id: 51, name: 'Compensación', identifier: 'custom' },
            { id: 52, name: 'Enfermedad', identifier: 'sick_leave' },
          ]);
        }
        if (path === 'timeoff/allowance_stats') {
          const wanted = url.searchParams.getAll('employee_ids[]');
          const people = wanted.length ? wanted.map(Number) : [1, 2, 4];
          return page(people.flatMap(employee => [10, 11, 12, 13, 14].map(allowance => stat(employee, allowance))));
        }
        return undefined;
      }),
    );
    const allowancesOf = async (tool: string) => {
      const result = await gw.callTool(tool, {}, { actAs: { email: ME } });
      expect(result.isError, tool).toBeUndefined();
      return [...new Set((result.structuredContent as { balances: Array<{ allowance: string | null }> }).balances.map(row => row.allowance))].sort();
    };
    expect(await allowancesOf('list_balances')).toEqual(['Bolsa de horas', 'Vacaciones']);
    expect(await allowancesOf('list_team_balances')).toEqual(['Bolsa de horas', 'Vacaciones']);
    expect(await allowancesOf('list_my_balances')).toEqual(['Baja por enfermedad', 'Bolsa de horas', 'Sin tipos', 'Vacaciones', 'Vacaciones y médico']);
    const all = await gw.callTool('list_balances', {}, { actAs: { email: ME } });
    expect(JSON.stringify(all)).not.toMatch(/enfermedad|médico|"12"|"13"/i);
  });

  it('says the balances are cut short when the leave types or allowances could not be read in full', async () => {
    const { gw } = factorial(
      company((path, url) => {
        if (path === 'timeoff/allowances') return page([{ id: 10, name: 'Vacaciones', allowance_type: 'days', leave_type_ids: [50] }]);
        if (path === 'timeoff/leave_types') {
          const n = Number(url.searchParams.get('after_id') ?? '0');
          return page([{ id: 100 + n, name: `Type ${n}`, identifier: 'custom' }], `${n + 1}`);
        }
        if (path === 'timeoff/allowance_stats') return page([{ employee_id: 2, allowance_id: 10, cycles: [] }]);
        return undefined;
      }),
    );
    const result = (await gw.callTool('list_balances', {}, { actAs: { email: ME } })).structuredContent as { balances: unknown[]; truncated: boolean };
    expect(result).toEqual({ balances: [], truncated: true });
  });

  it('asks for the planned shifts up to the end of the last day, and expenses including the last day', async () => {
    const { gw, calls } = factorial(() => undefined);
    await gw.callTool('list_planned_shifts', { from: '2099-03-07', to: '2099-03-07' });
    const shifts = calls.find(call => call.path === 'shift_management/shifts');
    expect([shifts?.url.searchParams.get('start_at'), shifts?.url.searchParams.get('end_at')]).toEqual(['2099-03-07', '2099-03-08']);
    await gw.callTool('list_expenses', { from: '2099-03-01', to: '2099-03-31', status: 'pending' });
    expect(calls.find(call => call.path === 'expenses/expenses')?.url.searchParams.get('to')).toBe('2099-04-01');
  });

  it('lists holidays, mine at my own workplace', async () => {
    const { gw, calls } = factorial(
      company(path => {
        if (path === 'holidays/company_holidays') return page([{ id: 'h1', summary: 'Sant Joan', date: '2099-06-24', location_id: 3 }]);
        if (path === 'locations/locations') return page([{ id: 3, name: 'Barcelona' }]);
        return undefined;
      }),
    );
    const result = await gw.callTool('list_my_holidays', { from: '2099-01-01', to: '2099-12-31' }, { actAs: { email: ME } });
    expect(result.structuredContent).toEqual({
      holidays: [{ id: 'h1', name: 'Sant Joan', date: '2099-06-24', halfDay: null, locationId: '3', locationName: 'Barcelona' }],
      truncated: false,
    });
    expect(calls.find(call => call.path === 'holidays/company_holidays')?.url.searchParams.getAll('employee_ids[]')).toEqual(['1']);
  });

  it('counts applications per job posting from its phases', async () => {
    const { gw } = factorial(path => {
      if (path === 'ats/job_postings') return page([{ id: 'j1', title: 'Dependiente' }]);
      if (path === 'ats/application_phases') {
        return page([
          { id: 'p1', ats_job_posting_id: 'j1', applications_count: 4, active_applications_count: 3 },
          { id: 'p2', ats_job_posting_id: 'j1', applications_count: 2, active_applications_count: 2 },
        ]);
      }
      return undefined;
    });
    const result = (await gw.callTool('list_job_postings', {})).structuredContent as { jobPostings: Array<Record<string, unknown>> };
    expect(result.jobPostings[0]).toMatchObject({ applications: 6, activeApplications: 5 });
  });
});

describe('the standalone MCP server', () => {
  it('redacts the token from a successful answer, and withholds what still holds it (Codex review)', async () => {
    const { connect } = await import('./helpers.js');
    const { mcpClient } = await connect({
      [`GET ${API}/employees/employees/e1`]: { body: { id: 'e1', full_name: 'test-api-key', email: 'x@ejemplo.test' } },
    });
    const result = await mcpClient.callTool({ name: 'factorial_get_employee', arguments: { employeeId: 'e1' } });
    expect(JSON.stringify(result)).not.toContain('test-api-key');
  });
});

describe('the second review of PR #5', () => {
  it('never lets the person change their own record', async () => {
    const { gw, writes } = factorial(company());
    const inputs: Array<Record<string, string>> = [{ employeeId: '1', employeeNumber: 'A7' }];
    for (const input of inputs) {
      const result = await gw.callTool('update_employee', input, { actAs: { email: ME } });
      expect(result.isError, JSON.stringify(input)).toBe(true);
    }
    expect(writes()).toEqual([]);
  });

  it("knows the token's own employee without a person from the host, and refuses deciding their own leave", async () => {
    const { gw, writes } = factorial(path =>
      path === 'api_public/credentials'
        ? page([{ company_id: 7, employee_id: 1 }])
        : path === 'timeoff/leaves/l1'
          ? { id: 'l1', employee_id: 1, approved: null, start_on: future }
          : undefined,
    );
    expect((await gw.callTool('approve_leave', { leaveId: 'l1' })).isError).toBe(true);
    expect(writes()).toEqual([]);
  });

  it('checks a correction together with the end it does not change', async () => {
    const shift = { id: 's1', employee_id: 1, date: '2099-03-02', clock_in: '08:00', clock_out: '16:00' };
    const { gw, writes } = factorial(company(path => (path === 'attendance/shifts/s1' ? shift : undefined)));
    const own = await gw.callTool('request_my_clock_correction', { recordId: 's1', clockIn: '2099-03-02T08:00:00+01:00', clockOut: '2099-03-02T07:00:00+01:00' }, { actAs: { email: ME } });
    expect(own.isError).toBe(true);
    const hr = await gw.callTool('update_clock_record', { recordId: 's1', clockIn: '2099-03-02T17:00:00+01:00', clockOut: '2099-03-02T16:00:00+01:00' });
    expect(hr.isError).toBe(true);
    expect(writes()).toEqual([]);
  });

  it('says unknown, not pending, for a leave whose status Factorial did not give', async () => {
    const { gw } = factorial(path => (path === 'timeoff/leaves' ? page([{ id: 'x', employee_id: 2, start_on: future }]) : undefined));
    const result = await gw.callTool('list_leaves', {});
    expect((result.structuredContent as { leaves: Array<{ status: string }> }).leaves[0]?.status).toBe('unknown');
  });
});

describe('the third review of PR #5', () => {
  it('asks for both ends when the times of a clock record change, and lets a note change alone', async () => {
    const shift = { id: 's2', employee_id: 1, date: '2099-12-14', clock_in: '22:00', clock_out: '06:00' };
    const { gw, writes } = factorial(company(path => (path === 'attendance/shifts/s2' ? shift : undefined)));
    expect((await gw.callTool('update_clock_record', { recordId: 's2', clockIn: '2099-12-14T15:30:00Z' })).isError).toBe(true);
    expect((await gw.callTool('request_my_clock_correction', { recordId: 's2', clockOut: '2099-12-15T07:00:00+01:00' }, { actAs: { email: ME } })).isError).toBe(true);
    expect(writes()).toEqual([]);
    expect((await gw.callTool('update_clock_record', { recordId: 's2', observations: 'Night shift' })).isError).toBeUndefined();
    expect(
      (await gw.callTool('update_clock_record', { recordId: 's2', clockIn: '2099-12-14T21:30:00+01:00', clockOut: '2099-12-15T06:00:00+01:00' })).isError,
    ).toBeUndefined();
    expect(writes().length).toBe(2);
  });
});

describe('own clock-record restrictions', () => {
  it("never lets HR's tools add or correct the person's own clock records", async () => {
    const shift = { id: 's9', employee_id: 1, date: '2099-03-02', clock_in: '08:00', clock_out: '16:00' };
    const { gw, writes } = factorial(company(path => (path === 'attendance/shifts/s9' ? shift : undefined)));
    const own = { actAs: { email: ME } };
    expect((await gw.callTool('create_clock_record', { employeeId: '1', date: '2099-03-02', clockIn: '2099-03-02T08:00:00+01:00', clockOut: '2099-03-02T16:00:00+01:00' }, own)).isError).toBe(true);
    expect((await gw.callTool('update_clock_record', { recordId: 's9', observations: 'x' }, own)).isError).toBe(true);
    const unknown = factorial(company(path => (path === 'attendance/shifts/s8' ? { id: 's8', date: '2099-03-02' } : undefined)));
    expect((await unknown.gw.callTool('update_clock_record', { recordId: 's8', observations: 'x' }, own)).isError).toBe(true);
    expect(unknown.writes()).toEqual([]);
    expect(writes()).toEqual([]);
  });
});

describe('the own case, after the value and security review of 0.1.1 (#11)', () => {
  const leaveOf = (employee: number) => ({ id: 'l9', employee_id: employee, approved: null, start_on: future });

  it("lets only the time-off approver (or the manager when none is set) decide a team member's leave", async () => {
    const { gw, writes } = factorial(company(path => (path === 'timeoff/leaves/l9' ? leaveOf(4) : undefined)));
    // Employee 4 is in a team the person leads, but the person is neither their manager nor their time-off approver.
    const result = await gw.callTool('approve_team_leave', { leaveId: 'l9' }, { actAs: { email: ME } });
    expect(result.isError).toBe(true);
    expect(texts(result).join(' ')).toContain('time-off approver');
    expect(writes()).toEqual([]);
  });

  it('refuses HR registering their own leave or planning, or removing, their own shift', async () => {
    const startAt = '2099-03-01T08:00:00+01:00';
    const { gw, writes } = factorial(
      company(path => (path === 'shift_management/shifts/s1' ? { id: 's1', employee_id: 1, start_at: startAt } : undefined)),
    );
    const own = { actAs: { email: ME } };
    const leave = await gw.callTool('create_leave', { employeeId: '1', leaveTypeId: 'lt1', startOn: future, finishOn: future }, own);
    expect(leave.isError).toBe(true);
    const shift = await gw.callTool('create_planned_shift', { employeeId: '1', startAt, endAt: '2099-03-01T16:00:00+01:00' }, own);
    expect(shift.isError).toBe(true);
    const removed = await gw.callTool('delete_planned_shift', { shiftId: 's1' }, own);
    expect(removed.isError).toBe(true);
    expect(writes()).toEqual([]);
  });

  it('holds the person to their own case by the login email when the work email in Factorial is another', async () => {
    const private_ = 'hr.person@example.test';
    const people = [...EMPLOYEES, { id: 7, email: 'hr@demobyg.factorial', login_email: private_, timeoff_manager_id: null, active: true }];
    const { gw, writes } = factorial((path, url) => {
      if (path === 'employees/employees') {
        const emails = url.searchParams.getAll('emails[]');
        return page(emails.length ? people.filter(e => emails.includes(e.email)) : people);
      }
      if (path === 'employees/employees/7') return people[6];
      if (path === 'timeoff/leaves/l9') return leaveOf(7);
      return undefined;
    });
    const result = await gw.callTool('approve_leave', { leaveId: 'l9' }, { actAs: { email: private_ } });
    expect(result.isError).toBe(true);
    expect(texts(result).join(' ')).toContain('your own leave');
    expect(writes()).toEqual([]);
  });

  it('never lets the person change their own record, also by the login email', async () => {
    const private_ = 'hr.person@example.test';
    const people = [...EMPLOYEES, { id: 7, email: 'hr@demobyg.factorial', login_email: private_, timeoff_manager_id: null, active: true }];
    const { gw, writes } = factorial((path, url) => {
      if (path === 'employees/employees') {
        const emails = url.searchParams.getAll('emails[]');
        return page(emails.length ? people.filter(e => emails.includes(e.email)) : people);
      }
      const one = /^employees\/employees\/([^/]+)$/.exec(path);
      if (one) return people.find(e => String(e.id) === one[1]);
      return undefined;
    });
    for (const input of [{ employeeId: '7', employeeNumber: 'A7' }]) {
      const result = await gw.callTool('update_employee', input as never, { actAs: { email: private_ } });
      expect(result.isError, JSON.stringify(input)).toBe(true);
    }
    expect(writes()).toEqual([]);
  });

  it('refuses a change when Factorial does not say whose leave, overtime or shift it is', async () => {
    const startAt = '2099-03-01T08:00:00+01:00';
    const { gw, writes } = factorial(
      company(path => {
        if (path === 'timeoff/leaves/l9') return { id: 'l9', approved: null, start_on: future };
        if (path === 'attendance/overtime_requests/o9') return { id: 'o9', employee_id: 'not an id ', status: 'pending' };
        if (path === 'shift_management/shifts/s9') return { id: 's9', start_at: startAt };
        return undefined;
      }),
    );
    for (const [tool, input] of [
      ['approve_leave', { leaveId: 'l9' }],
      ['delete_leave', { leaveId: 'l9' }],
      ['approve_overtime_request', { requestId: 'o9' }],
      ['delete_planned_shift', { shiftId: 's9' }],
    ] as const) {
      const result = await gw.callTool(tool, input as never, { actAs: { email: 'hr@outside.test' } });
      expect(result.isError, tool).toBe(true);
    }
    expect(writes()).toEqual([]);
  });

  it("gives a batch row for the person's own shift, or one whose employee cannot be read, as failed and never sent", async () => {
    const shift = (employeeId: string) => ({ employeeId, startAt: '2099-03-01T08:00:00+01:00', endAt: '2099-03-01T16:00:00+01:00' });
    const { gw, writes } = factorial(
      company((path, _url, init) => {
        if (path === 'shift_management/shifts' && init?.method === 'POST') return { id: 'new', employee_id: 2, start_at: '2099-03-01T08:00:00+01:00' };
        return undefined;
      }),
    );
    const result = await gw.callTool('create_planned_shifts', { items: [shift('1'), shift('2'), shift('99')] }, { actAs: { email: ME } });
    expect(result.structuredContent).toMatchObject({ total: 3, ok: 1, failed: 2, unknown: 0 });
    expect(writes()).toHaveLength(1);
  });

  it('refuses when the employee is read without both addresses to compare, alone and in a batch', async () => {
    const shift = { employeeId: '7', startAt: '2099-03-01T08:00:00+01:00', endAt: '2099-03-01T16:00:00+01:00' };
    for (const answer of [{ id: 7 }, { id: 7, email: 'work@demobyg.factorial' }, { id: 7, login_email: null }, { id: 7, email: 5, login_email: null }]) {
      const { gw, writes } = factorial(company(path => (path === 'employees/employees/7' ? answer : undefined)));
      const own = { actAs: { email: 'hr@outside.test' } };
      expect((await gw.callTool('create_planned_shift', shift, own)).isError, JSON.stringify(answer)).toBe(true);
      const batch = await gw.callTool('create_planned_shifts', { items: [shift] }, own);
      expect(batch.structuredContent).toMatchObject({ total: 1, ok: 0, failed: 1, unknown: 0 });
      expect(writes()).toEqual([]);
    }
  });

  it("falls back to the manager only when Factorial gives the time-off approver as empty", async () => {
    for (const [approver, allowed] of [[null, true], [1, true], [9, false], [undefined, false], [false, false], [{}, false]] as const) {
      const people = EMPLOYEES.map(e => {
        if (e.id !== 2) return e;
        const { timeoff_manager_id: _gone, ...rest } = e;
        return approver === undefined ? rest : { ...rest, timeoff_manager_id: approver };
      });
      const { gw, writes } = factorial((path, url, init) => {
        if (path === 'employees/employees') {
          const emails = url.searchParams.getAll('emails[]');
          return page(emails.length ? people.filter(e => emails.includes(e.email)) : people);
        }
        if (path === 'teams/teams') return page(TEAMS);
        if (path === 'timeoff/leaves/l9') return leaveOf(2);
        if (path === 'timeoff/leaves/approve' && init?.method === 'POST') return { ...leaveOf(2), approved: true };
        return undefined;
      });
      const result = await gw.callTool('approve_team_leave', { leaveId: 'l9' }, { actAs: { email: ME } });
      expect(result.isError === true, JSON.stringify(approver)).toBe(!allowed);
      expect(writes().length, JSON.stringify(approver)).toBe(allowed ? 1 : 0);
    }
  });

  it('stops a batch on a 429 from the lookup before the write, as on the write', async () => {
    let lookups = 0;
    const shift = { employeeId: '2', startAt: '2099-03-01T08:00:00+01:00', endAt: '2099-03-01T16:00:00+01:00' };
    const { gw, writes } = factorial(
      company((path, _url, init) => {
        if (path === 'employees/employees/2') {
          lookups += 1;
          return lookups <= 4 ? Response.json({ message: 'slow down' }, { status: 429 }) : EMPLOYEES[1];
        }
        if (path === 'shift_management/shifts' && init?.method === 'POST') return { id: 'new', employee_id: 2 };
        return undefined;
      }),
    );
    const result = await gw.callTool('create_planned_shifts', { items: Array.from({ length: 12 }, () => shift) }, { actAs: { email: 'hr@outside.test' } });
    expect(result.structuredContent).toMatchObject({ total: 12, ok: 0, unknown: 0 });
    expect(writes()).toEqual([]);
  });
});
