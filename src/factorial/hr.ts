import { ActAsRefusedError } from '../act-as.js';
import { rowWrite, runBatch, type BatchOutcome } from '../batch.js';
import { formatUnknownError } from '../errors.js';
import { encodePathParam } from '../path-params.js';
import { API_PREFIX, type UpstreamClient } from './client.js';
import {
  credentials,
  fullName,
  idOf,
  listAll,
  myEmployeeId,
  myTeam,
  NotInTeamError,
  record,
  RefusedChangeError,
  text,
  type Row,
} from './people.js';
import { redactInScope } from './policy.js';
import {
  balanceView,
  clockRecordView,
  documentView,
  employeeView,
  expenseView,
  leaveTypeView,
  leaveView,
  memberView,
  plannedShiftView,
  taskView,
} from './views.js';

/**
 * The handlers behind the tools in src/tools/factorial.ts. Every caller-supplied path segment goes through
 * encodePathParam; every answer is mapped into its fixed form (src/factorial/views.ts).
 *
 * Three kinds of tools:
 * - company-wide (HR): any employee, chosen by the input;
 * - "my" tools: bound to the person the host makes the call for (src/factorial/people.ts, myEmployeeId); they never
 *   take an employee id;
 * - "team" tools: bound to the person's team (myTeam); an employee outside the team is refused before anything is sent.
 */

const P = API_PREFIX;

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function ids(values: Iterable<string>): string[] {
  return [...values];
}

// ---------------------------------------------------------------------------------------------- connection and org

export async function checkConnection(client: UpstreamClient) {
  const own = await credentials(client);
  return {
    connected: true,
    companyId: idOf(own.company_id),
    companyName: text(own.name) ?? text(own.legal_name),
    tokenKind: idOf(own.employee_id) === null ? ('company' as const) : ('user' as const),
  };
}

export async function listOrgUnits(client: UpstreamClient) {
  const [locations, entities, teams] = await Promise.all([
    listAll(client, 'locations/locations'),
    listAll(client, 'companies/legal_entities'),
    listAll(client, 'teams/teams'),
  ]);
  return {
    locations: locations.rows.map(row => ({
      id: idOf(row.id) ?? '',
      name: text(row.name),
      city: text(row.city),
      country: text(row.country),
      timezone: text(row.timezone),
      main: typeof row.main === 'boolean' ? row.main : null,
    })),
    legalEntities: entities.rows.map(row => ({
      id: idOf(row.id) ?? '',
      legalName: text(row.legal_name),
      country: text(row.country),
      currency: text(row.currency),
    })),
    teams: teams.rows.map(row => ({
      id: idOf(row.id) ?? '',
      name: text(row.name),
      parentTeamId: idOf(row.parent_team_id),
      memberCount: Array.isArray(row.employee_ids) ? row.employee_ids.length : 0,
      leadIds: (Array.isArray(row.lead_ids) ? row.lead_ids : []).map(idOf).filter((id): id is string => id !== null),
    })),
    truncated: locations.truncated || entities.truncated || teams.truncated,
  };
}

export async function listLeaveTypes(client: UpstreamClient, input: { activeOnly?: boolean }) {
  const { rows, truncated } = await listAll(client, 'timeoff/leave_types', { active: input.activeOnly ?? true });
  return { leaveTypes: rows.map(leaveTypeView), truncated };
}

// ------------------------------------------------------------------------------------------------------ overview

/** Head count without names: active employees in all, per location, legal entity and team. */
export async function headcount(client: UpstreamClient) {
  const [employees, locations, entities, teams] = await Promise.all([
    listAll(client, 'employees/employees', { only_active: true }, 50),
    listAll(client, 'locations/locations'),
    listAll(client, 'companies/legal_entities'),
    listAll(client, 'teams/teams'),
  ]);
  const active = employees.rows.filter(row => row.active !== false);
  const activeIds = new Set(active.map(row => idOf(row.id)).filter((id): id is string => id !== null));
  const count = (key: string) => {
    const counts = new Map<string, number>();
    for (const row of active) {
      const id = idOf(row[key]) ?? '';
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return counts;
  };
  const byLocation = count('location_id');
  const byEntity = count('legal_entity_id');
  const names = (rows: Row[], field: string) => new Map(rows.map(row => [idOf(row.id) ?? '', text(row[field])]));
  const locationNames = names(locations.rows, 'name');
  const entityNames = names(entities.rows, 'legal_name');
  return {
    activeEmployees: active.length,
    joinedLast30Days: active.filter(row => {
      const start = text(row.seniority_calculation_date) ?? text(row.created_at);
      return start !== null && start.slice(0, 10) >= new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
    }).length,
    leaving: active.filter(row => row.is_terminating === true).length,
    byLocation: [...byLocation].map(([id, n]) => ({ id: id || null, name: locationNames.get(id) ?? null, count: n })),
    byLegalEntity: [...byEntity].map(([id, n]) => ({ id: id || null, name: entityNames.get(id) ?? null, count: n })),
    byTeam: teams.rows.map(row => ({
      id: idOf(row.id) ?? '',
      name: text(row.name),
      count: (Array.isArray(row.employee_ids) ? row.employee_ids.map(idOf) : []).filter(id => id !== null && activeIds.has(id)).length,
    })),
    truncated: employees.truncated || locations.truncated || entities.truncated || teams.truncated,
  };
}

function weekdaysBetween(from: string, to: string): number {
  let n = 0;
  for (let day = new Date(`${from}T00:00:00Z`); day <= new Date(`${to}T00:00:00Z`); day = new Date(day.getTime() + 86_400_000)) {
    const weekday = day.getUTCDay();
    if (weekday !== 0 && weekday !== 6) n += 1;
  }
  return n;
}

/** Absence without names or types: how many leaves and people, and the weekdays they cover within the period. */
export async function absenceSummary(client: UpstreamClient, input: { from: string; to: string }) {
  const { rows, truncated } = await listAll(client, 'timeoff/leaves', {
    from: input.from,
    to: input.to,
    include_pending: true,
  }, 50);
  let approved = 0;
  let pending = 0;
  let weekdays = 0;
  const people = new Set<string>();
  for (const row of rows) {
    const status = row.approved === true ? 'approved' : row.approved === false ? 'rejected' : 'pending';
    if (status === 'rejected') continue;
    if (status === 'pending') {
      pending += 1;
      continue;
    }
    approved += 1;
    const employee = idOf(row.employee_id);
    if (employee) people.add(employee);
    const start = text(row.start_on)?.slice(0, 10) ?? input.from;
    const finish = text(row.finish_on)?.slice(0, 10) ?? input.to;
    const from = start > input.from ? start : input.from;
    const to = finish < input.to ? finish : input.to;
    if (from <= to) weekdays += weekdaysBetween(from, to);
  }
  return { from: input.from, to: input.to, approvedLeaves: approved, pendingLeaves: pending, peopleWithLeave: people.size, weekdaysAbsent: weekdays, truncated };
}

// ----------------------------------------------------------------------------------------------------- employees

export async function listEmployees(
  client: UpstreamClient,
  input: { name?: string; locationId?: string; teamId?: string; includeTerminated?: boolean },
) {
  const { rows, truncated } = await listAll(client, 'employees/employees', {
    full_text_name: input.name,
    'location_ids[]': input.locationId ? [input.locationId] : undefined,
    'team_ids[]': input.teamId ? [input.teamId] : undefined,
    only_active: input.includeTerminated ? undefined : true,
  });
  return { employees: rows.map(employeeView), truncated };
}

export async function getEmployee(client: UpstreamClient, input: { employeeId: string }) {
  return employeeView(record(await client.get(`${P}/employees/employees/${encodePathParam(input.employeeId, 'employeeId')}`)));
}

export async function getMyProfile(client: UpstreamClient) {
  const me = await myEmployeeId(client);
  const own = record(await client.get(`${P}/employees/employees/${encodePathParam(me, 'employeeId')}`));
  const managerId = idOf(own.manager_id);
  const manager = managerId
    ? record(await client.get(`${P}/employees/employees/${encodePathParam(managerId, 'managerId')}`))
    : undefined;
  return { ...employeeView(own), managerName: fullName(manager) };
}

export interface EmployeeUpdate {
  employeeId: string;
  firstName?: string;
  lastName?: string;
  preferredName?: string;
  managerId?: string;
  timeoffManagerId?: string;
  locationId?: string;
  employeeNumber?: string;
  phoneNumber?: string;
}

/**
 * Change an employee's work details. Only these fields: identity documents, social security number, bank account,
 * home address, personal email and contact are never sent from here.
 */
export async function updateEmployee(client: UpstreamClient, input: EmployeeUpdate) {
  const body: Row = { id: input.employeeId };
  if (input.firstName !== undefined) body.first_name = input.firstName;
  if (input.lastName !== undefined) body.last_name = input.lastName;
  if (input.preferredName !== undefined) body.preferred_name = input.preferredName;
  if (input.managerId !== undefined) body.manager_id = input.managerId;
  if (input.timeoffManagerId !== undefined) body.timeoff_manager_id = input.timeoffManagerId;
  if (input.locationId !== undefined) body.location_id = input.locationId;
  if (input.employeeNumber !== undefined) body.company_identifier = input.employeeNumber;
  if (input.phoneNumber !== undefined) body.phone_number = input.phoneNumber;
  if (Object.keys(body).length === 1) throw new RefusedChangeError('no field to change was given');
  if (input.managerId === input.employeeId || input.timeoffManagerId === input.employeeId) {
    throw new RefusedChangeError('an employee cannot be their own manager');
  }
  const answer = record(await client.put(`${P}/employees/employees/${encodePathParam(input.employeeId, 'employeeId')}`, body));
  return employeeView(answer);
}

export async function listMyTeam(client: UpstreamClient) {
  const team = await myTeam(client);
  return {
    members: ids(team.members).map(id => memberView(team.employees.get(id) ?? { id })),
    truncated: team.truncated,
  };
}

// --------------------------------------------------------------------------------------------------------- leaves

interface LeaveQuery {
  from?: string;
  to?: string;
  status?: 'pending' | 'approved' | 'rejected' | 'all';
}

function leaveFilter(query: LeaveQuery) {
  const status = query.status ?? 'all';
  return {
    from: query.from,
    to: query.to,
    include_pending: status === 'all' || status === 'pending' ? true : undefined,
    approved: status === 'approved' ? true : status === 'rejected' ? false : undefined,
  };
}

function keepStatus(rows: Row[], status: LeaveQuery['status']) {
  const views = rows.map(leaveView);
  return status && status !== 'all' ? views.filter(view => view.status === status) : views;
}

export async function listLeaves(client: UpstreamClient, input: LeaveQuery & { employeeId?: string }) {
  const { rows, truncated } = await listAll(client, 'timeoff/leaves', {
    ...leaveFilter(input),
    'employee_ids[]': input.employeeId ? [input.employeeId] : undefined,
  });
  return { leaves: keepStatus(rows, input.status), truncated };
}

export async function listMyLeaves(client: UpstreamClient, input: LeaveQuery) {
  const me = await myEmployeeId(client);
  const { rows, truncated } = await listAll(client, 'timeoff/leaves', { ...leaveFilter(input), 'employee_ids[]': [me] });
  return { leaves: keepStatus(rows, input.status).filter(view => view.employeeId === me), truncated };
}

export async function listTeamLeaves(client: UpstreamClient, input: LeaveQuery & { employeeId?: string }) {
  const team = await myTeam(client);
  if (input.employeeId !== undefined && !team.members.has(input.employeeId)) throw new NotInTeamError();
  const wanted = input.employeeId !== undefined ? [input.employeeId] : ids(team.members);
  if (wanted.length === 0) return { leaves: [], truncated: false };
  const { rows, truncated } = await listAll(client, 'timeoff/leaves', { ...leaveFilter(input), 'employee_ids[]': wanted });
  return {
    leaves: keepStatus(rows, input.status).filter(view => view.employeeId !== null && team.members.has(view.employeeId)),
    truncated: truncated || team.truncated,
  };
}

export interface NewLeave {
  leaveTypeId: string;
  startOn: string;
  finishOn: string;
  halfDay?: 'beginning_of_day' | 'end_of_day';
  description?: string;
}

function leaveBody(employeeId: string, input: NewLeave): Row {
  if (input.finishOn < input.startOn) throw new RefusedChangeError('the last day is before the first day');
  return {
    employee_id: employeeId,
    leave_type_id: input.leaveTypeId,
    start_on: input.startOn,
    finish_on: input.finishOn,
    ...(input.halfDay ? { half_day: input.halfDay } : {}),
    ...(input.description ? { description: input.description } : {}),
  };
}

export async function createLeave(client: UpstreamClient, input: NewLeave & { employeeId: string }) {
  return leaveView(record(await client.post(`${P}/timeoff/leaves`, leaveBody(input.employeeId, input))));
}

export async function requestMyLeave(client: UpstreamClient, input: NewLeave) {
  const me = await myEmployeeId(client);
  return leaveView(record(await client.post(`${P}/timeoff/leaves`, leaveBody(me, input))));
}

async function readLeave(client: UpstreamClient, leaveId: string): Promise<Row> {
  return record(await client.get(`${P}/timeoff/leaves/${encodePathParam(leaveId, 'leaveId')}`));
}

async function decide(client: UpstreamClient, leaveId: string, decision: 'approve' | 'reject', leave: Row) {
  if (leave.approved === true || leave.approved === false) {
    throw new RefusedChangeError(`the leave has already been ${leave.approved ? 'approved' : 'rejected'}`);
  }
  const answer = record(await client.post(`${P}/timeoff/leaves/${decision}`, { id: leaveId }));
  return leaveView(Object.keys(answer).length > 0 ? answer : { ...leave, approved: decision === 'approve' });
}

export async function decideLeave(client: UpstreamClient, input: { leaveId: string }, decision: 'approve' | 'reject') {
  return decide(client, input.leaveId, decision, await readLeave(client, input.leaveId));
}

export async function decideTeamLeave(client: UpstreamClient, input: { leaveId: string }, decision: 'approve' | 'reject') {
  const team = await myTeam(client);
  const leave = await readLeave(client, input.leaveId);
  const employee = idOf(leave.employee_id);
  if (employee === team.me) throw new RefusedChangeError('you cannot decide on your own leave');
  if (employee === null || !team.members.has(employee)) throw new NotInTeamError();
  return decide(client, input.leaveId, decision, leave);
}

/** Delete a leave that is still waiting for a decision and has not begun; checked right before the delete. */
async function deletePendingLeave(client: UpstreamClient, leave: Row, leaveId: string) {
  if (leave.approved === true || leave.approved === false) {
    throw new RefusedChangeError('only a leave still waiting for a decision can be deleted; ask in Factorial to cancel a decided leave');
  }
  const start = text(leave.start_on)?.slice(0, 10);
  if (!start || start <= today()) throw new RefusedChangeError('the leave has already begun');
  await client.delete(`${P}/timeoff/leaves/${encodePathParam(leaveId, 'leaveId')}`);
  return { deleted: true, leave: leaveView(leave) };
}

export async function deleteLeave(client: UpstreamClient, input: { leaveId: string }) {
  return deletePendingLeave(client, await readLeave(client, input.leaveId), input.leaveId);
}

export async function cancelMyLeave(client: UpstreamClient, input: { leaveId: string }) {
  const me = await myEmployeeId(client);
  const leave = await readLeave(client, input.leaveId);
  if (idOf(leave.employee_id) !== me) throw new RefusedChangeError('that leave is not yours');
  return deletePendingLeave(client, leave, input.leaveId);
}

// ----------------------------------------------------------------------------------------------------- balances

async function allowanceNames(client: UpstreamClient): Promise<Map<string, string>> {
  const { rows } = await listAll(client, 'timeoff/allowances', {}, 5);
  return new Map(
    rows
      .map((row): [string, string] => [idOf(row.id) ?? '', text(row.name) ?? ''])
      .filter(([id, name]) => id !== '' && name !== ''),
  );
}

async function balancesFor(client: UpstreamClient, employees: string[], referenceDate?: string) {
  if (employees.length === 0) return { balances: [], truncated: false };
  const [stats, names] = await Promise.all([
    listAll(client, 'timeoff/allowance_stats', { 'employee_ids[]': employees, reference_date: referenceDate }),
    allowanceNames(client),
  ]);
  return { balances: stats.rows.map(row => balanceView(row, names)), truncated: stats.truncated };
}

export async function listBalances(client: UpstreamClient, input: { employeeId?: string; referenceDate?: string }) {
  if (input.employeeId === undefined) {
    const [stats, names] = await Promise.all([
      listAll(client, 'timeoff/allowance_stats', { reference_date: input.referenceDate }),
      allowanceNames(client),
    ]);
    return { balances: stats.rows.map(row => balanceView(row, names)), truncated: stats.truncated };
  }
  return balancesFor(client, [input.employeeId], input.referenceDate);
}

export async function listMyBalances(client: UpstreamClient, input: { referenceDate?: string }) {
  const me = await myEmployeeId(client);
  const answer = await balancesFor(client, [me], input.referenceDate);
  return { ...answer, balances: answer.balances.filter(row => row.employeeId === me) };
}

export async function listTeamBalances(client: UpstreamClient, input: { referenceDate?: string }) {
  const team = await myTeam(client);
  const answer = await balancesFor(client, ids(team.members), input.referenceDate);
  return {
    balances: answer.balances.filter(row => row.employeeId !== null && team.members.has(row.employeeId)),
    truncated: answer.truncated || team.truncated,
  };
}

// --------------------------------------------------------------------------------------- clock records (attendance)

interface Period {
  from: string;
  to: string;
}

function checkPeriod(period: Period, maxDays: number) {
  if (period.to < period.from) throw new RefusedChangeError('the period ends before it begins');
  const days = (Date.parse(`${period.to}T00:00:00Z`) - Date.parse(`${period.from}T00:00:00Z`)) / 86_400_000;
  if (days > maxDays) throw new Error(`The period may be at most ${maxDays} days; split it into shorter periods.`);
}

async function clockRecords(client: UpstreamClient, employees: string[] | undefined, period: Period) {
  checkPeriod(period, 93);
  const { rows, truncated } = await listAll(client, 'attendance/shifts', {
    start_on: period.from,
    end_on: period.to,
    'employee_ids[]': employees,
  });
  return { records: rows.map(clockRecordView), truncated };
}

export async function listClockRecords(client: UpstreamClient, input: Period & { employeeId?: string }) {
  return clockRecords(client, input.employeeId ? [input.employeeId] : undefined, input);
}

export async function listMyClockRecords(client: UpstreamClient, input: Period) {
  const me = await myEmployeeId(client);
  const answer = await clockRecords(client, [me], input);
  return { ...answer, records: answer.records.filter(row => row.employeeId === me) };
}

export async function listTeamClockRecords(client: UpstreamClient, input: Period & { employeeId?: string }) {
  const team = await myTeam(client);
  if (input.employeeId !== undefined && !team.members.has(input.employeeId)) throw new NotInTeamError();
  const wanted = input.employeeId !== undefined ? [input.employeeId] : ids(team.members);
  if (wanted.length === 0) return { records: [], truncated: false };
  const answer = await clockRecords(client, wanted, input);
  return {
    records: answer.records.filter(row => row.employeeId !== null && team.members.has(row.employeeId)),
    truncated: answer.truncated || team.truncated,
  };
}

/** Worked time per employee in a period, from Factorial's own count (worked_times): for payroll and the time register. */
async function workedTime(client: UpstreamClient, employees: string[] | undefined, period: Period, names?: Map<string, Row>) {
  checkPeriod(period, 93);
  const { rows, truncated } = await listAll(client, 'attendance/worked_times', {
    start_on: period.from,
    end_on: period.to,
    'employee_ids[]': employees,
  }, 50);
  const totals = new Map<string, { trackedMinutes: number; pendingMinutes: number; days: Set<string> }>();
  for (const row of rows) {
    const employee = idOf(row.employee_id);
    if (employee === null) continue;
    const total = totals.get(employee) ?? { trackedMinutes: 0, pendingMinutes: 0, days: new Set<string>() };
    const tracked = typeof row.tracked_minutes === 'number' && Number.isFinite(row.tracked_minutes) ? row.tracked_minutes : 0;
    const pending = typeof row.pending_minutes === 'number' && Number.isFinite(row.pending_minutes) ? row.pending_minutes : 0;
    total.trackedMinutes += tracked;
    total.pendingMinutes += pending;
    const day = text(row.date);
    if (day && tracked > 0) total.days.add(day.slice(0, 10));
    totals.set(employee, total);
  }
  return {
    from: period.from,
    to: period.to,
    employees: [...totals].map(([employeeId, total]) => ({
      employeeId,
      employeeName: names ? fullName(names.get(employeeId)) : null,
      trackedMinutes: total.trackedMinutes,
      pendingMinutes: total.pendingMinutes,
      daysWorked: total.days.size,
    })),
    truncated,
  };
}

export async function workedTimeSummary(client: UpstreamClient, input: Period & { employeeId?: string }) {
  return workedTime(client, input.employeeId ? [input.employeeId] : undefined, input);
}

export async function teamWorkedTime(client: UpstreamClient, input: Period) {
  const team = await myTeam(client);
  const wanted = ids(team.members);
  if (wanted.length === 0) return { from: input.from, to: input.to, employees: [], truncated: false };
  const answer = await workedTime(client, wanted, input, team.employees);
  return {
    ...answer,
    employees: answer.employees.filter(row => team.members.has(row.employeeId)),
    truncated: answer.truncated || team.truncated,
  };
}

export async function myClockStatus(client: UpstreamClient) {
  const me = await myEmployeeId(client);
  const { rows } = await listAll(client, 'attendance/open_shifts', { 'employee_ids[]': [me] }, 1);
  const open = rows.filter(row => idOf(row.employee_id) === me).map(clockRecordView);
  return { clockedIn: open.length > 0, openRecords: open };
}

type LocationType = 'office' | 'business_trip' | 'work_from_home';

export async function clockMe(
  client: UpstreamClient,
  input: { locationType?: LocationType; observations?: string },
  direction: 'in' | 'out',
) {
  const me = await myEmployeeId(client);
  const body: Row = { employee_id: me, now: new Date().toISOString() };
  if (input.observations) body.observations = input.observations;
  if (direction === 'in' && input.locationType) body.location_type = input.locationType;
  return clockRecordView(record(await client.post(`${P}/attendance/shifts/clock_${direction}`, body)));
}

export interface NewClockRecord {
  date: string;
  clockIn: string;
  clockOut: string;
  observations?: string;
  locationType?: LocationType;
}

function clockBody(employeeId: string, input: NewClockRecord): Row {
  if (Date.parse(input.clockOut) <= Date.parse(input.clockIn)) throw new RefusedChangeError('the clock-out time is not after the clock-in time');
  return {
    employee_id: employeeId,
    date: input.date,
    clock_in: input.clockIn,
    clock_out: input.clockOut,
    ...(input.observations ? { observations: input.observations } : {}),
    ...(input.locationType ? { location_type: input.locationType } : {}),
  };
}

export async function createClockRecord(client: UpstreamClient, input: NewClockRecord & { employeeId: string }) {
  return clockRecordView(record(await client.post(`${P}/attendance/shifts`, clockBody(input.employeeId, input))));
}

export async function createMyClockRecord(client: UpstreamClient, input: NewClockRecord) {
  const me = await myEmployeeId(client);
  return clockRecordView(record(await client.post(`${P}/attendance/shifts`, clockBody(me, input))));
}

export interface ClockRecordChange {
  recordId: string;
  clockIn?: string;
  clockOut?: string;
  observations?: string;
}

function clockChangeBody(input: ClockRecordChange): Row {
  const body: Row = { id: input.recordId };
  if (input.clockIn !== undefined) body.clock_in = input.clockIn;
  if (input.clockOut !== undefined) body.clock_out = input.clockOut;
  if (input.observations !== undefined) body.observations = input.observations;
  if (Object.keys(body).length === 1) throw new RefusedChangeError('no field to change was given');
  return body;
}

async function readClockRecord(client: UpstreamClient, recordId: string): Promise<Row> {
  return record(await client.get(`${P}/attendance/shifts/${encodePathParam(recordId, 'recordId')}`));
}

export async function updateClockRecord(client: UpstreamClient, input: ClockRecordChange) {
  const body = clockChangeBody(input);
  return clockRecordView(record(await client.put(`${P}/attendance/shifts/${encodePathParam(input.recordId, 'recordId')}`, body)));
}

export async function updateMyClockRecord(client: UpstreamClient, input: ClockRecordChange) {
  const body = clockChangeBody(input);
  const me = await myEmployeeId(client);
  if (idOf((await readClockRecord(client, input.recordId)).employee_id) !== me) {
    throw new RefusedChangeError('that clock record is not yours');
  }
  return clockRecordView(record(await client.put(`${P}/attendance/shifts/${encodePathParam(input.recordId, 'recordId')}`, body)));
}

// --------------------------------------------------------------------------------------- planned shifts (rota)

async function plannedShifts(client: UpstreamClient, employees: string[] | undefined, period: Period, locationId?: string) {
  checkPeriod(period, 93);
  const { rows, truncated } = await listAll(client, 'shift_management/shifts', {
    start_at: period.from,
    end_at: period.to,
    'employee_ids[]': employees,
    'location_ids[]': locationId ? [locationId] : undefined,
  });
  return { shifts: rows.map(plannedShiftView), truncated };
}

export async function listPlannedShifts(client: UpstreamClient, input: Period & { employeeId?: string; locationId?: string }) {
  return plannedShifts(client, input.employeeId ? [input.employeeId] : undefined, input, input.locationId);
}

export async function listMyPlannedShifts(client: UpstreamClient, input: Period) {
  const me = await myEmployeeId(client);
  const answer = await plannedShifts(client, [me], input);
  return { ...answer, shifts: answer.shifts.filter(row => row.employeeId === me) };
}

export async function listTeamPlannedShifts(client: UpstreamClient, input: Period) {
  const team = await myTeam(client);
  const wanted = ids(team.members);
  if (wanted.length === 0) return { shifts: [], truncated: false };
  const answer = await plannedShifts(client, wanted, input);
  return {
    shifts: answer.shifts.filter(row => row.employeeId !== null && team.members.has(row.employeeId)),
    truncated: answer.truncated || team.truncated,
  };
}

export interface NewPlannedShift {
  employeeId: string;
  startAt: string;
  endAt: string;
  name?: string;
  locationId?: string;
  workAreaId?: string;
  notes?: string;
}

function plannedShiftBody(companyId: string, input: NewPlannedShift): Row {
  if (Date.parse(input.endAt) <= Date.parse(input.startAt)) throw new RefusedChangeError('the shift does not end after it starts');
  return {
    company_id: companyId,
    employee_id: input.employeeId,
    start_at: input.startAt,
    end_at: input.endAt,
    ...(input.name ? { name: input.name } : {}),
    ...(input.locationId ? { location_id: input.locationId } : {}),
    ...(input.workAreaId ? { work_area_id: input.workAreaId } : {}),
    ...(input.notes ? { notes: input.notes } : {}),
  };
}

async function companyId(client: UpstreamClient): Promise<string> {
  const id = idOf((await credentials(client)).company_id);
  if (id === null) throw new Error('Factorial did not say which company the connection belongs to.');
  return id;
}

export async function createPlannedShift(client: UpstreamClient, input: NewPlannedShift) {
  const company = await companyId(client);
  return plannedShiftView(record(await client.post(`${P}/shift_management/shifts`, plannedShiftBody(company, input))));
}

const describeError = (error: unknown): string => redactInScope(formatUnknownError(error));
const refusedPerson = (error: unknown): boolean => error instanceof ActAsRefusedError;

export async function createPlannedShifts(client: UpstreamClient, input: { items: NewPlannedShift[] }): Promise<BatchOutcome> {
  const company = await companyId(client);
  return runBatch(input.items, {
    check: item => (Date.parse(item.endAt) <= Date.parse(item.startAt) ? 'the shift does not end after it starts' : undefined),
    sendOne: item => rowWrite(client.post(`${P}/shift_management/shifts`, plannedShiftBody(company, item))).then(answer => plannedShiftView(record(answer))),
    describeError,
    notSent: refusedPerson,
    stopOn: refusedPerson,
  });
}

export async function createTeamPlannedShift(client: UpstreamClient, input: NewPlannedShift) {
  const team = await myTeam(client);
  if (!team.members.has(input.employeeId)) throw new NotInTeamError();
  return createPlannedShift(client, input);
}

async function deleteFuturePlannedShift(client: UpstreamClient, shiftId: string, allowed?: Set<string>) {
  const shift = record(await client.get(`${P}/shift_management/shifts/${encodePathParam(shiftId, 'shiftId')}`));
  if (allowed) {
    const employee = idOf(shift.employee_id);
    if (employee === null || !allowed.has(employee)) throw new NotInTeamError();
  }
  const start = text(shift.start_at);
  if (!start || Date.parse(start) <= Date.now()) throw new RefusedChangeError('the shift has already begun');
  await client.delete(`${P}/shift_management/shifts/${encodePathParam(shiftId, 'shiftId')}`);
  return { deleted: true, shift: plannedShiftView(shift) };
}

export async function deletePlannedShift(client: UpstreamClient, input: { shiftId: string }) {
  return deleteFuturePlannedShift(client, input.shiftId);
}

export async function deleteTeamPlannedShift(client: UpstreamClient, input: { shiftId: string }) {
  const team = await myTeam(client);
  return deleteFuturePlannedShift(client, input.shiftId, team.members);
}

// ------------------------------------------------------------------------------------------------ documents, tasks

export async function listDocuments(client: UpstreamClient, input: { employeeId?: string; folderId?: string }) {
  const { rows, truncated } = await listAll(client, 'documents/documents', {
    'employee_ids[]': input.employeeId ? [input.employeeId] : undefined,
    folder_id: input.folderId,
  });
  return { documents: rows.map(documentView), truncated };
}

export async function listMyDocuments(client: UpstreamClient) {
  const me = await myEmployeeId(client);
  const { rows, truncated } = await listAll(client, 'documents/documents', { 'employee_ids[]': [me] });
  return { documents: rows.map(documentView).filter(row => row.employeeId === me), truncated };
}

export async function listMyTasks(client: UpstreamClient, input: { status?: 'todo' | 'in_progress' | 'done' | 'discarded' }) {
  const me = await myEmployeeId(client);
  const { rows, truncated } = await listAll(client, 'tasks/tasks', { assignee_id: me, task_status: input.status });
  return { tasks: rows.map(taskView).filter(task => task.assigneeIds.includes(me)), truncated };
}

export async function createMyTask(client: UpstreamClient, input: { name: string; content?: string; dueOn?: string }) {
  const me = await myEmployeeId(client);
  const body: Row = { name: input.name, status: 'todo', assignee_ids: [me], author_employee_id: me };
  if (input.content) body.content = input.content;
  if (input.dueOn) body.due_on = input.dueOn;
  return taskView(record(await client.post(`${P}/tasks/tasks`, body)));
}

export async function setMyTaskStatus(client: UpstreamClient, input: { taskId: string; status: 'todo' | 'in_progress' | 'done' }) {
  const me = await myEmployeeId(client);
  const task = taskView(record(await client.get(`${P}/tasks/tasks/${encodePathParam(input.taskId, 'taskId')}`)));
  if (!task.assigneeIds.includes(me)) throw new RefusedChangeError('that task is not assigned to you');
  return taskView(record(await client.put(`${P}/tasks/tasks/${encodePathParam(input.taskId, 'taskId')}`, { id: input.taskId, status: input.status })));
}

export async function createTask(
  client: UpstreamClient,
  input: { name: string; content?: string; dueOn?: string; assigneeIds: string[] },
) {
  const body: Row = { name: input.name, status: 'todo', assignee_ids: input.assigneeIds };
  if (input.content) body.content = input.content;
  if (input.dueOn) body.due_on = input.dueOn;
  return taskView(record(await client.post(`${P}/tasks/tasks`, body)));
}

// ----------------------------------------------------------------------------------------------------- expenses

export async function listExpenses(client: UpstreamClient, input: Period & { employeeId?: string }) {
  checkPeriod(input, 370);
  const { rows, truncated } = await listAll(client, 'expenses/expenses', {
    from: input.from,
    to: input.to,
    'employee_ids[]': input.employeeId ? [input.employeeId] : undefined,
  });
  return { expenses: rows.map(expenseView), truncated };
}

// --------------------------------------------------------------------------------------------------- recruiting

export async function listJobPostings(client: UpstreamClient, input: { status?: string }) {
  const { rows, truncated } = await listAll(client, 'ats/job_postings', { status: input.status });
  return {
    jobPostings: rows.map(row => ({
      id: idOf(row.id) ?? '',
      title: text(row.title),
      status: text(row.status),
      teamId: idOf(row.team_id),
      locationId: idOf(row.location_id),
      contractType: text(row.contract_type),
      remote: typeof row.remote === 'boolean' ? row.remote : null,
      publishedAt: text(row.published_at),
      url: text(row.url),
    })),
    truncated,
  };
}

/** Applications of one job posting with the candidate's name and the phase they are in. */
export async function listApplications(client: UpstreamClient, input: { jobPostingId: string; phaseId?: string }) {
  const [applications, phases] = await Promise.all([
    listAll(client, 'ats/applications', { ats_job_posting_id: input.jobPostingId, ats_application_phase_id: input.phaseId }),
    listAll(client, 'ats/application_phases', { 'ats_job_posting_ids[]': [input.jobPostingId] }),
  ]);
  const candidateIds = [...new Set(applications.rows.map(row => idOf(row.ats_candidate_id)).filter((id): id is string => id !== null))];
  const candidates = candidateIds.length
    ? await listAll(client, 'ats/candidates', { 'ids[]': candidateIds })
    : { rows: [], truncated: false };
  const names = new Map(candidates.rows.map(row => [idOf(row.id) ?? '', fullName(row)]));
  const phaseNames = new Map(phases.rows.map(row => [idOf(row.id) ?? '', text(row.name)]));
  return {
    phases: phases.rows.map(row => ({ id: idOf(row.id) ?? '', name: text(row.name), position: typeof row.position === 'number' ? row.position : null })),
    applications: applications.rows.map(row => {
      const candidate = idOf(row.ats_candidate_id);
      const phase = idOf(row.ats_application_phase_id);
      return {
        id: idOf(row.id) ?? '',
        candidateId: candidate,
        candidateName: candidate ? (names.get(candidate) ?? null) : null,
        phaseId: phase,
        phase: phase ? (phaseNames.get(phase) ?? null) : null,
        qualified: typeof row.qualified === 'boolean' ? row.qualified : null,
        rating: typeof row.rating_average === 'number' ? row.rating_average : null,
        appliedAt: text(row.created_at),
      };
    }),
    truncated: applications.truncated || phases.truncated || candidates.truncated,
  };
}

export async function moveApplication(client: UpstreamClient, input: { applicationId: string; phaseId: string }) {
  const answer = record(
    await client.post(`${P}/ats/applications/move_to_phase`, { id: input.applicationId, ats_application_phase_id: input.phaseId }),
  );
  return { applicationId: idOf(answer.id) ?? input.applicationId, phaseId: idOf(answer.ats_application_phase_id) ?? input.phaseId };
}
