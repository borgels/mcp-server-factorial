// Factorial specifics, against a mocked Factorial: paging, the person a call is made for, the team, the checks right
// before a change, and the personal data that never leaves the server.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFactorialGateway } from '../src/gateway.js';
import { API, texts } from './helpers.js';

const KEY = 'Zq7pX2vK9mWb4TnR8yLc3HdJ6fGs1QeU';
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
    const answer = handler(path, url, init);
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
  { id: 2, email: 'anna@demobyg.factorial', manager_id: 1, active: true },
  { id: 3, email: 'bo@demobyg.factorial', timeoff_manager_id: 1, active: true },
  { id: 4, email: 'carl@demobyg.factorial', active: true },
  { id: 5, email: 'dina@demobyg.factorial', manager_id: 9, active: true },
  { id: 6, email: 'eva@demobyg.factorial', manager_id: 1, active: false },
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

  it('matches on the login email too', async () => {
    const { gw } = factorial(
      company(path => {
        if (path === 'employees/employees') return page([{ id: 8, email: 'other@demobyg.factorial', login_email: ME, active: true }]);
        if (path === 'employees/employees/8') return { id: 8, full_name: 'Mette Hansen' };
        return undefined;
      }),
    );
    const result = await gw.callTool('get_my_profile', {}, { actAs: { email: ME } });
    expect(result.structuredContent).toMatchObject({ id: '8', fullName: 'Mette Hansen' });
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

  it('removes only a planned shift that has not begun', async () => {
    for (const [start, allowed] of [
      ['2099-03-01T08:00:00Z', true],
      ['2020-03-01T08:00:00Z', false],
    ] as const) {
      const { gw, writes } = factorial(path => (path === 'shift_management/shifts/s1' ? { id: 's1', employee_id: 2, start_at: start } : undefined));
      const result = await gw.callTool('delete_planned_shift', { shiftId: 's1' });
      expect(result.isError === true, start).toBe(!allowed);
      expect(writes().length).toBe(allowed ? 1 : 0);
    }
  });

  it('corrects only my own clock record', async () => {
    const { gw, writes } = factorial(company(path => (path === 'attendance/shifts/r1' ? { id: 'r1', employee_id: 2 } : undefined)));
    const result = await gw.callTool('update_my_clock_record', { recordId: 'r1', clockOut: '2099-03-01T17:00:00+01:00' }, { actAs: { email: ME } });
    expect(result.isError).toBe(true);
    expect(writes()).toEqual([]);
  });
});

describe('employee changes', () => {
  it('sends only the work fields it was given, never bank or identity fields', async () => {
    const { gw, writes } = factorial((path, _url, init) => (init?.method === 'PUT' ? { id: 'e1', manager_id: 'e2' } : undefined));
    const result = await gw.callTool('update_employee', { employeeId: 'e1', managerId: 'e2', phoneNumber: '600000000' });
    expect(result.isError).toBeUndefined();
    expect(writes().map(call => call.body)).toEqual([{ id: 'e1', manager_id: 'e2', phone_number: '600000000' }]);
    for (const field of ['bankNumber', 'identifier', 'socialSecurityNumber', 'addressLine1', 'personalEmail']) {
      const refused = await gw.callTool('update_employee', { employeeId: 'e1', [field]: 'x' });
      expect(refused.isError, field).toBe(true);
    }
    expect(writes()).toHaveLength(1);
  });

  it('refuses an empty change and making someone their own manager', async () => {
    const { gw, writes } = factorial(() => undefined);
    expect((await gw.callTool('update_employee', { employeeId: 'e1' })).isError).toBe(true);
    expect((await gw.callTool('update_employee', { employeeId: 'e1', managerId: 'e1' })).isError).toBe(true);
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
        return page([{ id: 'l1', employee_id: 2, start_on: future, description: 'Calle Adaro 10', reason: 'Family reasons', medical_leave_type: 4, approved: null }]);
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
      expect(serialised).not.toMatch(/latitude|longitude|41\.39|medical|"reason"|"description"/);
    }
    expect(answers[3]?.structuredContent).toMatchObject({ records: [{ id: 'r1', minutes: 480 }] });
  });
});

describe('expenses', () => {
  it('gives amounts as decimal strings with the currency, never a float', async () => {
    const { gw } = factorial(path =>
      path === 'expenses/expenses' ? page([{ id: 1, amount: 12.5, currency: 'eur' }, { id: 2, amount: '7', currency: 'EUR' }, { id: 3, amount: 1.005 }]) : undefined,
    );
    const result = await gw.callTool('list_expenses', { from: '2026-11-01', to: '2026-11-30' });
    const amounts = (result.structuredContent as { expenses: Array<{ amount: string | null; currency: string | null }> }).expenses;
    expect(amounts.map(e => [e.amount, e.currency])).toEqual([
      ['12.50', 'EUR'],
      ['7.00', 'EUR'],
      [null, null],
    ]);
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
