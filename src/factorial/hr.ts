import { ActAsRefusedError } from '../act-as.js';
import { BatchRowNotSentError, errorStatus, rowWrite, runBatch, type BatchOutcome } from '../batch.js';
import { formatUnknownError } from '../errors.js';
import { encodePathParam } from '../path-params.js';
import { API_PREFIX, type UpstreamClient } from './client.js';
import {
  callerEmployeeId,
  credentials,
  fullName,
  idOf,
  isCallersOwn,
  isoDate,
  listAll,
  myEmployeeId,
  myTeam,
  NotInTeamError,
  OwnCaseError,
  record,
  RefusedChangeError,
  text,
  type Row,
} from './people.js';
import { redactInScope } from './policy.js';
import {
  balanceView,
  clockRecordView,
  clockRequestView,
  decisionOf,
  documentView,
  employeeView,
  expenseView,
  holidayView,
  leaveTypeView,
  leaveView,
  memberView,
  overtimeView,
  plannedShiftView,
  taskView,
  type AllowanceInfo,
  type Names,
} from './views.js';

/**
 * The handlers behind the tools in src/tools/factorial.ts. Every caller-supplied path segment goes through
 * encodePathParam; every answer is mapped into its fixed form (src/factorial/views.ts).
 *
 * Three kinds of tools:
 * - company-wide (HR): any employee, chosen by the input. A change that is about the person themselves (deciding or
 *   deleting their own leave or overtime, changing their own record) is refused when the host says who the person is;
 * - "my" tools: bound to the person the host makes the call for (src/factorial/people.ts, myEmployeeId); they never
 *   take an employee id. A person's own changes to the time register go as requests their approver decides on;
 * - "team" tools: bound to the person's team (myTeam); an employee outside the team is refused before anything is sent,
 *   and a team lead never decides on their own requests.
 */

const P = API_PREFIX;
const DAY_MS = 86_400_000;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function ids(values: Iterable<string>): string[] {
  return [...values];
}

/** A calendar date as Factorial writes it, and a real one ("2026-02-30" is not). */
export function isValidDay(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DAY.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** A moment Factorial gave, as milliseconds; undefined when it is not a time that can be read. */
function momentOf(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function nextDay(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
}

// ------------------------------------------------------------------------------------------------------- names

/** Names of employees by id and by access id (document signees name an access id), read once per call. */
async function employeeNames(client: UpstreamClient, wanted: Iterable<string | null>): Promise<{ byId: Map<string, string>; byAccess: Map<string, string> }> {
  try {
    return await readEmployeeNames(client, wanted);
  } catch {
    // Names are a help, not the answer: an answer without them is better than none.
    return { byId: new Map(), byAccess: new Map() };
  }
}

async function readEmployeeNames(client: UpstreamClient, wanted: Iterable<string | null>): Promise<{ byId: Map<string, string>; byAccess: Map<string, string> }> {
  const unique = [...new Set([...wanted].filter((id): id is string => id !== null))];
  const byId = new Map<string, string>();
  const byAccess = new Map<string, string>();
  for (let start = 0; start < unique.length; start += 100) {
    const { rows } = await listAll(client, 'employees/employees', { 'ids[]': unique.slice(start, start + 100) }, 2);
    for (const row of rows) {
      const name = fullName(row);
      const id = idOf(row.id);
      const access = idOf(row.access_id);
      if (name && id) byId.set(id, name);
      if (name && access) byAccess.set(access, name);
    }
  }
  return { byId, byAccess };
}

/** Every employee's name, for the signees of documents, which Factorial names by access id. */
async function allEmployeeNames(client: UpstreamClient): Promise<Map<string, string>> {
  const rows = await listAll(client, 'employees/employees').then(answer => answer.rows, () => [] as Row[]);
  const byAccess = new Map<string, string>();
  for (const row of rows) {
    const name = fullName(row);
    const access = idOf(row.access_id);
    if (name && access) byAccess.set(access, name);
  }
  return byAccess;
}

async function locationNames(client: UpstreamClient): Promise<Map<string, string>> {
  // Names are a help, not the answer: without them the workplace is given by id only.
  const rows = await listAll(client, 'locations/locations', {}, 5).then(answer => answer.rows, () => [] as Row[]);
  const names = new Map<string, string>();
  for (const row of rows) {
    const id = idOf(row.id);
    const name = text(row.name);
    if (id && name) names.set(id, name);
  }
  return names;
}

async function namesFor(client: UpstreamClient, rows: Row[], field = 'employee_id'): Promise<Names> {
  if (rows.length === 0) return {};
  return { employees: (await employeeNames(client, rows.map(row => idOf(row[field])))).byId };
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
    })),
    truncated: locations.truncated || entities.truncated || teams.truncated,
  };
}

export async function listLeaveTypes(client: UpstreamClient, input: { activeOnly?: boolean }) {
  const { rows, truncated } = await listAll(client, 'timeoff/leave_types', { active: input.activeOnly ?? true });
  return { leaveTypes: rows.map(row => leaveTypeView(row)), truncated };
}

// ------------------------------------------------------------------------------------------------------ holidays

async function holidays(client: UpstreamClient, input: { from: string; to: string }, filter: Record<string, readonly string[] | undefined>) {
  checkPeriod(input, 400);
  const [{ rows, truncated }, locations] = await Promise.all([
    listAll(client, 'holidays/company_holidays', { start_at: input.from, end_at: input.to, ...filter }),
    locationNames(client),
  ]);
  return { holidays: rows.map(row => holidayView(row, { locations })), truncated };
}

export async function listHolidays(client: UpstreamClient, input: { from: string; to: string; locationId?: string }) {
  return holidays(client, input, { 'location_ids[]': input.locationId ? [input.locationId] : undefined });
}

export async function listMyHolidays(client: UpstreamClient, input: { from: string; to: string }) {
  const me = await myEmployeeId(client);
  return holidays(client, input, { 'employee_ids[]': [me] });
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
  const locationName = names(locations.rows, 'name');
  const entityName = names(entities.rows, 'legal_name');
  return {
    activeEmployees: active.length,
    joinedLast30Days: active.filter(row => {
      const start = text(row.seniority_calculation_date) ?? text(row.created_at);
      return start !== null && start.slice(0, 10) >= new Date(Date.now() - 30 * DAY_MS).toISOString().slice(0, 10);
    }).length,
    leaving: active.filter(row => row.is_terminating === true).length,
    byLocation: [...byLocation].map(([id, n]) => ({ id: id || null, name: locationName.get(id) ?? null, count: n })),
    byLegalEntity: [...byEntity].map(([id, n]) => ({ id: id || null, name: entityName.get(id) ?? null, count: n })),
    byTeam: teams.rows.map(row => ({
      id: idOf(row.id) ?? '',
      name: text(row.name),
      count: (Array.isArray(row.employee_ids) ? row.employee_ids.map(idOf) : []).filter(id => id !== null && activeIds.has(id)).length,
    })),
    truncated: employees.truncated || locations.truncated || entities.truncated || teams.truncated,
  };
}

/** Fewer people than this are never counted out loud: a small number can point at one person. */
export const MIN_GROUP = 3;

/**
 * Absence without names or types: leaves of types that are not worked time (Factorial's `type_is_workable=false`),
 * how many people were away, and the working days the approved leaves cover within the period: Monday to Friday, less
 * the company's full-day holidays in Factorial for each person's own workplace, a half day as 0.5. Not the company's own work calendar.
 */
export async function absenceSummary(client: UpstreamClient, input: { from: string; to: string }) {
  checkPeriod(input, 400);
  const [leaves, holidayRows, employees] = await Promise.all([
    listAll(client, 'timeoff/leaves', { from: input.from, to: input.to, include_pending: true, type_is_workable: false }, 50),
    listAll(client, 'holidays/company_holidays', { start_at: input.from, end_at: input.to }, 10),
    listAll(client, 'employees/employees', {}, 50),
  ]);
  // A full-day holiday belongs to one workplace (or, without one, to all): it is not a working day for the people there.
  const everywhere = new Set<string>();
  const byLocation = new Map<string, Set<string>>();
  for (const row of holidayRows.rows) {
    const day = text(row.date)?.slice(0, 10);
    if (!day || text(row.half_day)) continue;
    const location = idOf(row.location_id);
    if (location === null) everywhere.add(day);
    else byLocation.set(location, (byLocation.get(location) ?? new Set<string>()).add(day));
  }
  const locationOf = new Map(employees.rows.map(row => [idOf(row.id) ?? '', idOf(row.location_id)]));
  const isHoliday = (employee: string | null, day: string) => {
    if (everywhere.has(day)) return true;
    const location = employee === null ? null : (locationOf.get(employee) ?? null);
    return location !== null && (byLocation.get(location)?.has(day) ?? false);
  };
  const holidayCount = everywhere.size + [...byLocation.values()].reduce((n, days) => n + days.size, 0);
  let approved = 0;
  let pending = 0;
  let days = 0;
  const people = new Set<string>();
  const waiting = new Set<string>();
  for (const row of leaves.rows) {
    const status = decisionOf(row);
    if (status === 'pending') {
      pending += 1;
      const employee = idOf(row.employee_id);
      if (employee) waiting.add(employee);
    }
    if (status !== 'approved') continue;
    const start = text(row.start_on)?.slice(0, 10);
    if (!isValidDay(start)) continue;
    approved += 1;
    const employee = idOf(row.employee_id);
    if (employee) people.add(employee);
    const finishText = text(row.finish_on)?.slice(0, 10);
    const finish = isValidDay(finishText) ? finishText : input.to;
    const from = start > input.from ? start : input.from;
    const to = finish < input.to ? finish : input.to;
    if (from > to) continue;
    const half = text(row.half_day) !== null && start === finish;
    for (let day = from; day <= to; day = nextDay(day)) {
      const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
      if (weekday === 0 || weekday === 6 || isHoliday(employee, day)) continue;
      days += half ? 0.5 : 1;
    }
  }
  const small = people.size > 0 && people.size < MIN_GROUP;
  // The waiting requests are a group of their own: fewer than MIN_GROUP people are not counted either.
  const fewWaiting = waiting.size > 0 && waiting.size < MIN_GROUP;
  return {
    from: input.from,
    to: input.to,
    approvedLeaves: small ? null : approved,
    pendingLeaves: fewWaiting ? null : pending,
    peopleWithLeave: small ? null : people.size,
    workingDaysAbsent: small ? null : days,
    holidaysSubtracted: holidayCount,
    truncated: leaves.truncated || holidayRows.truncated || employees.truncated,
  };
}

// ----------------------------------------------------------------------------------------------------- employees

export async function listEmployees(
  client: UpstreamClient,
  input: { name?: string; locationId?: string; teamId?: string; includeTerminated?: boolean },
) {
  const [{ rows, truncated }, locations] = await Promise.all([
    listAll(client, 'employees/employees', {
      full_text_name: input.name,
      'location_ids[]': input.locationId ? [input.locationId] : undefined,
      'team_ids[]': input.teamId ? [input.teamId] : undefined,
      only_active: input.includeTerminated ? undefined : true,
    }),
    locationNames(client),
  ]);
  const listed = new Map<string, string>();
  for (const row of rows) {
    const id = idOf(row.id);
    const name = fullName(row);
    if (id && name) listed.set(id, name);
  }
  // Managers not on the list (another workplace or team) are looked up once.
  const missing = rows.map(row => idOf(row.manager_id)).filter((id): id is string => id !== null && !listed.has(id));
  const more = missing.length ? (await employeeNames(client, missing)).byId : new Map<string, string>();
  const employees = new Map([...listed, ...more]);
  return { employees: rows.map(row => employeeView(row, { employees, locations })), truncated };
}

async function oneEmployee(client: UpstreamClient, employeeId: string) {
  const row = record(await client.get(`${P}/employees/employees/${encodePathParam(employeeId, 'employeeId')}`));
  const [managers, locations] = await Promise.all([employeeNames(client, [idOf(row.manager_id)]), locationNames(client)]);
  return employeeView(row, { employees: managers.byId, locations });
}

export async function getEmployee(client: UpstreamClient, input: { employeeId: string }) {
  return oneEmployee(client, input.employeeId);
}

export async function getMyProfile(client: UpstreamClient) {
  return oneEmployee(client, await myEmployeeId(client));
}

export interface EmployeeUpdate {
  employeeId: string;
  firstName?: string;
  lastName?: string;
  preferredName?: string;
  locationId?: string;
  employeeNumber?: string;
}

/**
 * Change an employee's work details. Only these fields: identity documents, social security number, bank account,
 * home address, phone number, personal email and contact are never sent from here. Factorial has one phone number per
 * employee and does not say whether it is a work or a private number, so it is neither read nor written. The manager
 * and time-off manager are never sent either: they decide who is in a team lead's team and who approves whose leave, so they are permissions, and
 * permissions are never changed through this server. A person can never change their own record here.
 */
export async function updateEmployee(client: UpstreamClient, input: EmployeeUpdate) {
  const body: Row = { id: input.employeeId };
  if (input.firstName !== undefined) body.first_name = input.firstName;
  if (input.lastName !== undefined) body.last_name = input.lastName;
  if (input.preferredName !== undefined) body.preferred_name = input.preferredName;
  if (input.locationId !== undefined) body.location_id = input.locationId;
  if (input.employeeNumber !== undefined) body.company_identifier = input.employeeNumber;
  if (Object.keys(body).length === 1) throw new RefusedChangeError('no field to change was given');
  if (await isCallersOwn(client, input.employeeId)) {
    throw new OwnCaseError('you cannot change your own employee record here');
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
  const views = rows.map(row => leaveView(row));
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
  if (!isValidDay(input.startOn) || !isValidDay(input.finishOn)) throw new RefusedChangeError('a date is not a real calendar date');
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
  const body = leaveBody(input.employeeId, input);
  if (await isCallersOwn(client, input.employeeId)) {
    throw new OwnCaseError('your own leave is asked for with request_my_leave and decided by your approver');
  }
  return leaveView(record(await client.post(`${P}/timeoff/leaves`, body)));
}

export async function requestMyLeave(client: UpstreamClient, input: NewLeave) {
  const me = await myEmployeeId(client);
  return leaveView(record(await client.post(`${P}/timeoff/leaves`, leaveBody(me, input))));
}

async function readLeave(client: UpstreamClient, leaveId: string): Promise<Row> {
  return record(await client.get(`${P}/timeoff/leaves/${encodePathParam(leaveId, 'leaveId')}`));
}

/** Only a leave Factorial says is waiting (`approved` present and null) is decided or deleted. */
function assertPending(leave: Row): void {
  const status = decisionOf(leave);
  if (status === 'approved' || status === 'rejected') throw new RefusedChangeError(`the leave has already been ${status}`);
  if (status !== 'pending') throw new RefusedChangeError('Factorial did not say the leave is waiting for a decision');
}

async function decide(client: UpstreamClient, leaveId: string, decision: 'approve' | 'reject', leave: Row) {
  assertPending(leave);
  const answer = record(await client.post(`${P}/timeoff/leaves/${decision}`, { id: leaveId }));
  return leaveView(Object.keys(answer).length > 0 ? answer : { ...leave, approved: decision === 'approve' });
}

export async function decideLeave(client: UpstreamClient, input: { leaveId: string }, decision: 'approve' | 'reject') {
  const leave = await readLeave(client, input.leaveId);
  if (await isCallersOwn(client, idOf(leave.employee_id))) throw new OwnCaseError('you cannot decide on your own leave');
  return decide(client, input.leaveId, decision, leave);
}

export async function decideTeamLeave(client: UpstreamClient, input: { leaveId: string }, decision: 'approve' | 'reject') {
  const team = await myTeam(client);
  const leave = await readLeave(client, input.leaveId);
  const employee = idOf(leave.employee_id);
  if (employee === team.me) throw new RefusedChangeError('you cannot decide on your own leave');
  if (employee === null || !team.members.has(employee)) throw new NotInTeamError();
  // A leave is decided by the employee's time-off approver in Factorial (their manager when none is set), not by
  // everyone who leads them: a team lead sees the team's leave but decides only where Factorial makes them approver.
  // Only an approver Factorial gives as empty (null) falls back to the manager; one left out or not an id is unknown.
  const row = team.employees.get(employee);
  const given = row !== undefined && 'timeoff_manager_id' in row ? row.timeoff_manager_id : undefined;
  const approver = given === null ? idOf(row?.manager_id) : idOf(given);
  if (approver === null || approver !== team.me) {
    throw new RefusedChangeError('only the time-off approver in Factorial decides this leave');
  }
  return decide(client, input.leaveId, decision, leave);
}

/** Delete a leave that is still waiting for a decision and has not begun; checked right before the delete. */
async function deletePendingLeave(client: UpstreamClient, leave: Row, leaveId: string) {
  const status = decisionOf(leave);
  if (status !== 'pending') {
    throw new RefusedChangeError('only a leave still waiting for a decision can be deleted; ask in Factorial to cancel a decided leave');
  }
  const start = text(leave.start_on)?.slice(0, 10);
  if (!isValidDay(start)) throw new RefusedChangeError('Factorial did not give a start date that can be checked');
  if (start <= today()) throw new RefusedChangeError('the leave has already begun');
  await client.delete(`${P}/timeoff/leaves/${encodePathParam(leaveId, 'leaveId')}`);
  return { deleted: true, leave: leaveView(leave) };
}

export async function deleteLeave(client: UpstreamClient, input: { leaveId: string }) {
  const leave = await readLeave(client, input.leaveId);
  if (await isCallersOwn(client, idOf(leave.employee_id))) {
    throw new OwnCaseError('your own leave is withdrawn with cancel_my_leave');
  }
  return deletePendingLeave(client, leave, input.leaveId);
}

export async function cancelMyLeave(client: UpstreamClient, input: { leaveId: string }) {
  const me = await myEmployeeId(client);
  const leave = await readLeave(client, input.leaveId);
  if (idOf(leave.employee_id) !== me) throw new RefusedChangeError('that leave is not yours');
  return deletePendingLeave(client, leave, input.leaveId);
}

// ----------------------------------------------------------------------------------------------------- balances

async function allowances(client: UpstreamClient): Promise<{ info: Map<string, AllowanceInfo>; truncated: boolean }> {
  const { rows, truncated } = await listAll(client, 'timeoff/allowances', {}, 5);
  const info = new Map<string, AllowanceInfo>();
  for (const row of rows) {
    const id = idOf(row.id);
    if (id === null) continue;
    const unit = row.allowance_type === 'days' || row.allowance_type === 'hours' ? row.allowance_type : null;
    const leaveTypeIds = Array.isArray(row.leave_type_ids) ? row.leave_type_ids.map(idOf) : [];
    info.set(id, {
      name: text(row.name),
      unit,
      overtime: row.source_units === 'overtime_units',
      leaveTypeIds: leaveTypeIds.every(typeId => typeId !== null) ? (leaveTypeIds as string[]) : [],
    });
  }
  return { info, truncated };
}

/** Factorial's identifiers of a holiday leave type: the only kind whose balance is shown for someone else. */
const HOLIDAY_IDENTIFIERS = new Set(['holiday', 'holidays', 'vacation', 'vacations']);

/**
 * The allowances whose balances may be shown for someone else: holiday (every leave type drawing on it is a holiday
 * type) or time off in lieu (funded by overtime). Any other, e.g. sick leave, or one that cannot be told, is left out:
 * a balance by its name and use can be health data.
 */
async function shareableAllowances(client: UpstreamClient, info: ReadonlyMap<string, AllowanceInfo>): Promise<{ shareable: Set<string>; truncated: boolean }> {
  const { rows, truncated } = await listAll(client, 'timeoff/leave_types', {}, 5);
  const holidayTypes = new Set<string>();
  for (const row of rows) {
    const id = idOf(row.id);
    if (id !== null && typeof row.identifier === 'string' && HOLIDAY_IDENTIFIERS.has(row.identifier.trim().toLowerCase())) holidayTypes.add(id);
  }
  const shareable = new Set<string>();
  for (const [id, allowance] of info) {
    const types = allowance.leaveTypeIds ?? [];
    if (allowance.overtime === true || (types.length > 0 && types.every(type => holidayTypes.has(type)))) shareable.add(id);
  }
  return { shareable, truncated };
}

/** Factorial reads at most 25 employees' balances per request. */
const BALANCE_CHUNK = 25;

/** Balances of the employees (all when undefined). Others' balances (`own` false) only of shareable allowances. */
async function balancesFor(client: UpstreamClient, employees: string[] | undefined, referenceDate?: string, withNames = true, own = false) {
  if (employees !== undefined && employees.length === 0) return { balances: [], truncated: false };
  const rows: Row[] = [];
  const chunks = employees === undefined ? [undefined] : Array.from({ length: Math.ceil(employees.length / BALANCE_CHUNK) }, (_, i) => employees.slice(i * BALANCE_CHUNK, (i + 1) * BALANCE_CHUNK));
  // A list of allowances or leave types cut short can leave a balance out (or unnamed), so the answer says it is cut short.
  const { info, truncated: allowancesCut } = await allowances(client);
  const types = own ? undefined : await shareableAllowances(client, info);
  const shareable = types?.shareable;
  let truncated = allowancesCut || types?.truncated === true;
  for (const chunk of chunks) {
    const stats = await listAll(client, 'timeoff/allowance_stats', { 'employee_ids[]': chunk, reference_date: referenceDate });
    rows.push(...(shareable === undefined ? stats.rows : stats.rows.filter(row => shareable.has(idOf(row.allowance_id) ?? ''))));
    truncated ||= stats.truncated;
  }
  const names = withNames ? await namesFor(client, rows) : {};
  return { balances: rows.map(row => balanceView(row, info, names, referenceDate)), truncated };
}

export async function listBalances(client: UpstreamClient, input: { employeeId?: string; referenceDate?: string }) {
  return balancesFor(client, input.employeeId === undefined ? undefined : [input.employeeId], input.referenceDate);
}

export async function listMyBalances(client: UpstreamClient, input: { referenceDate?: string }) {
  const me = await myEmployeeId(client);
  const answer = await balancesFor(client, [me], input.referenceDate, false, true);
  return { ...answer, balances: answer.balances.filter(row => row.employeeId === me) };
}

export async function listTeamBalances(client: UpstreamClient, input: { referenceDate?: string }) {
  const team = await myTeam(client);
  const answer = await balancesFor(client, ids(team.members), input.referenceDate, false);
  return {
    balances: answer.balances
      .filter(row => row.employeeId !== null && team.members.has(row.employeeId))
      .map(row => ({ ...row, employeeName: fullName(team.employees.get(row.employeeId ?? '')) })),
    truncated: answer.truncated || team.truncated,
  };
}

// --------------------------------------------------------------------------------------- clock records (attendance)

interface Period {
  from: string;
  to: string;
}

function checkPeriod(period: Period, maxDays: number) {
  if (!isValidDay(period.from) || !isValidDay(period.to)) throw new RefusedChangeError('a date is not a real calendar date');
  if (period.to < period.from) throw new RefusedChangeError('the period ends before it begins');
  const days = (Date.parse(`${period.to}T00:00:00Z`) - Date.parse(`${period.from}T00:00:00Z`)) / DAY_MS;
  if (days > maxDays) throw new Error(`The period may be at most ${maxDays} days; split it into shorter periods.`);
}

async function clockRecords(client: UpstreamClient, employees: string[] | undefined, period: Period, names?: Map<string, Row>) {
  checkPeriod(period, 93);
  const { rows, truncated } = await listAll(client, 'attendance/shifts', {
    start_on: period.from,
    end_on: period.to,
    'employee_ids[]': employees,
  });
  const known: Names = names
    ? { employees: new Map([...names].map(([id, row]) => [id, fullName(row) ?? ''])) }
    : await namesFor(client, rows);
  return { records: rows.map(row => clockRecordView(row, known)), truncated };
}

export async function listClockRecords(client: UpstreamClient, input: Period & { employeeId?: string }) {
  return clockRecords(client, input.employeeId ? [input.employeeId] : undefined, input);
}

export async function listMyClockRecords(client: UpstreamClient, input: Period) {
  const me = await myEmployeeId(client);
  const answer = await clockRecords(client, [me], input, new Map());
  return { ...answer, records: answer.records.filter(row => row.employeeId === me) };
}

export async function listTeamClockRecords(client: UpstreamClient, input: Period & { employeeId?: string }) {
  const team = await myTeam(client);
  if (input.employeeId !== undefined && !team.members.has(input.employeeId)) throw new NotInTeamError();
  const wanted = input.employeeId !== undefined ? [input.employeeId] : ids(team.members);
  if (wanted.length === 0) return { records: [], truncated: false };
  const answer = await clockRecords(client, wanted, input, team.employees);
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
  const known = names
    ? new Map([...names].map(([id, row]) => [id, fullName(row) ?? '']))
    : totals.size
      ? (await employeeNames(client, totals.keys())).byId
      : new Map<string, string>();
  return {
    from: period.from,
    to: period.to,
    employees: [...totals].map(([employeeId, total]) => ({
      employeeId,
      employeeName: known.get(employeeId) || null,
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
  const open = rows.filter(row => idOf(row.employee_id) === me).map(row => clockRecordView(row));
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

function checkTimes(clockIn: string | undefined, clockOut: string | undefined) {
  const start = clockIn === undefined ? undefined : momentOf(clockIn);
  const end = clockOut === undefined ? undefined : momentOf(clockOut);
  if ((clockIn !== undefined && start === undefined) || (clockOut !== undefined && end === undefined)) {
    throw new RefusedChangeError('a time is not a time that can be read');
  }
  if (start !== undefined && end !== undefined && end <= start) throw new RefusedChangeError('the clock-out time is not after the clock-in time');
}

function clockBody(employeeId: string, input: NewClockRecord): Row {
  if (!isValidDay(input.date)) throw new RefusedChangeError('a date is not a real calendar date');
  checkTimes(input.clockIn, input.clockOut);
  return {
    employee_id: employeeId,
    date: input.date,
    clock_in: input.clockIn,
    clock_out: input.clockOut,
    ...(input.observations ? { observations: input.observations } : {}),
    ...(input.locationType ? { location_type: input.locationType } : {}),
  };
}

/** The person's own time register is changed by request (request_my_clock_*), never directly through HR's tools. */
async function refuseOwnRecord(client: UpstreamClient, employeeId: string | null): Promise<void> {
  if (await isCallersOwn(client, employeeId)) {
    throw new OwnCaseError('your own time register is changed by a request to your approver');
  }
}

export async function createClockRecord(client: UpstreamClient, input: NewClockRecord & { employeeId: string }) {
  await refuseOwnRecord(client, input.employeeId);
  return clockRecordView(record(await client.post(`${P}/attendance/shifts`, clockBody(input.employeeId, input))));
}

export interface ClockRecordChange {
  recordId: string;
  clockIn?: string;
  clockOut?: string;
  observations?: string;
}

/**
 * A change to the times of a clock record gives both ends. Factorial gives a record's times as a local time of day
 * without its offset, so one new end cannot be checked against the other one safely (time zones, records past
 * midnight). With both ends the clock-out is checked to come after the clock-in (checkTimes). A note alone is fine.
 */
function checkBothEnds(clockIn?: string, clockOut?: string): void {
  if ((clockIn === undefined) !== (clockOut === undefined)) {
    throw new RefusedChangeError('give both the clock-in and the clock-out time');
  }
}

export async function updateClockRecord(client: UpstreamClient, input: ClockRecordChange) {
  const body: Row = { id: input.recordId };
  if (input.clockIn !== undefined) body.clock_in = input.clockIn;
  if (input.clockOut !== undefined) body.clock_out = input.clockOut;
  if (input.observations !== undefined) body.observations = input.observations;
  if (Object.keys(body).length === 1) throw new RefusedChangeError('no field to change was given');
  checkBothEnds(input.clockIn, input.clockOut);
  checkTimes(input.clockIn, input.clockOut);
  const current = record(await client.get(`${P}/attendance/shifts/${encodePathParam(input.recordId, 'recordId')}`));
  const owner = idOf(current.employee_id);
  // Whose record it is must be known before it is changed: otherwise it could be the person's own.
  if (owner === null) throw new RefusedChangeError('Factorial did not say whose clock record it is');
  await refuseOwnRecord(client, owner);
  return clockRecordView(record(await client.put(`${P}/attendance/shifts/${encodePathParam(input.recordId, 'recordId')}`, body)));
}

// --------------------------------------------------------------- requests to change the time register (self, team)

/**
 * The person's own change to the time register goes as a request (attendance/edit_timesheet_requests), which their
 * approver decides on in Factorial, as when the person asks in the app. It never writes the register directly.
 */
export async function requestMyClockRecord(client: UpstreamClient, input: NewClockRecord & { reason?: string }) {
  const me = await myEmployeeId(client);
  if (!isValidDay(input.date)) throw new RefusedChangeError('a date is not a real calendar date');
  checkTimes(input.clockIn, input.clockOut);
  const body: Row = {
    employee_id: me,
    request_type: 'create_shift',
    date: input.date,
    clock_in: input.clockIn,
    clock_out: input.clockOut,
    workable: true,
    ...(input.locationType ? { location_type: input.locationType } : {}),
    ...(input.observations ? { observations: input.observations } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
  };
  return clockRequestView(record(await client.post(`${P}/attendance/edit_timesheet_requests`, body)));
}

export async function requestMyClockCorrection(client: UpstreamClient, input: ClockRecordChange & { reason?: string }) {
  if (input.clockIn === undefined && input.clockOut === undefined && input.observations === undefined) {
    throw new RefusedChangeError('no field to change was given');
  }
  checkBothEnds(input.clockIn, input.clockOut);
  checkTimes(input.clockIn, input.clockOut);
  const me = await myEmployeeId(client);
  const current = record(await client.get(`${P}/attendance/shifts/${encodePathParam(input.recordId, 'recordId')}`));
  if (idOf(current.employee_id) !== me) throw new RefusedChangeError('that clock record is not yours');
  const body: Row = {
    employee_id: me,
    request_type: 'update_shift',
    attendance_shift_id: input.recordId,
    ...(input.clockIn !== undefined ? { clock_in: input.clockIn } : {}),
    ...(input.clockOut !== undefined ? { clock_out: input.clockOut } : {}),
    ...(input.observations !== undefined ? { observations: input.observations } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
  };
  return clockRequestView(record(await client.post(`${P}/attendance/edit_timesheet_requests`, body)));
}

async function clockRequests(client: UpstreamClient, employees: string[], input: { from?: string; to?: string; pendingOnly?: boolean }) {
  if (input.from !== undefined && !isValidDay(input.from)) throw new RefusedChangeError('a date is not a real calendar date');
  if (input.to !== undefined && !isValidDay(input.to)) throw new RefusedChangeError('a date is not a real calendar date');
  return listAll(client, 'attendance/edit_timesheet_requests', {
    'employee_ids[]': employees,
    start_on: input.from,
    end_on: input.to,
    pending: input.pendingOnly ? true : undefined,
  });
}

export async function listMyClockRequests(client: UpstreamClient, input: { from?: string; to?: string; pendingOnly?: boolean }) {
  const me = await myEmployeeId(client);
  const { rows, truncated } = await clockRequests(client, [me], input);
  return { requests: rows.filter(row => idOf(row.employee_id) === me).map(row => clockRequestView(row)), truncated };
}

export async function listTeamClockRequests(client: UpstreamClient, input: { from?: string; to?: string; pendingOnly?: boolean }) {
  const team = await myTeam(client);
  const wanted = ids(team.members);
  if (wanted.length === 0) return { requests: [], truncated: false };
  const { rows, truncated } = await clockRequests(client, wanted, input);
  const names = new Map([...team.employees].map(([id, row]) => [id, fullName(row) ?? '']));
  return {
    requests: rows
      .filter(row => {
        const id = idOf(row.employee_id);
        return id !== null && team.members.has(id);
      })
      .map(row => clockRequestView(row, { employees: names })),
    truncated: truncated || team.truncated,
  };
}

// ----------------------------------------------------------------------------------------------------- overtime

interface OvertimeQuery {
  from?: string;
  to?: string;
  status?: 'pending' | 'approved' | 'rejected';
}

async function overtime(client: UpstreamClient, employees: string[] | undefined, input: OvertimeQuery) {
  if (input.from !== undefined && !isValidDay(input.from)) throw new RefusedChangeError('a date is not a real calendar date');
  if (input.to !== undefined && !isValidDay(input.to)) throw new RefusedChangeError('a date is not a real calendar date');
  return listAll(client, 'attendance/overtime_requests', {
    'employee_ids[]': employees,
    start_on: input.from,
    end_on: input.to,
    status: input.status,
  });
}

export async function listOvertimeRequests(client: UpstreamClient, input: OvertimeQuery & { employeeId?: string }) {
  const { rows, truncated } = await overtime(client, input.employeeId ? [input.employeeId] : undefined, input);
  const names = await namesFor(client, rows);
  return { requests: rows.map(row => overtimeView(row, names)), truncated };
}

export async function listTeamOvertimeRequests(client: UpstreamClient, input: OvertimeQuery) {
  const team = await myTeam(client);
  const wanted = ids(team.members);
  if (wanted.length === 0) return { requests: [], truncated: false };
  const { rows, truncated } = await overtime(client, wanted, input);
  const names = new Map([...team.employees].map(([id, row]) => [id, fullName(row) ?? '']));
  return {
    requests: rows
      .filter(row => {
        const id = idOf(row.employee_id);
        return id !== null && team.members.has(id);
      })
      .map(row => overtimeView(row, { employees: names })),
    truncated: truncated || team.truncated,
  };
}

async function readOvertime(client: UpstreamClient, requestId: string): Promise<Row> {
  return record(await client.get(`${P}/attendance/overtime_requests/${encodePathParam(requestId, 'requestId')}`));
}

async function decideOvertimeRow(client: UpstreamClient, requestId: string, request: Row, decision: 'approve' | 'reject', reason?: string) {
  const status = text(request.status);
  if (status === 'approved' || status === 'rejected') throw new RefusedChangeError(`the overtime request has already been ${status}`);
  if (status !== 'pending') throw new RefusedChangeError('Factorial did not say the overtime request is waiting for a decision');
  const body: Row = { id: requestId, ...(reason ? { reason } : {}) };
  const answer = record(await client.post(`${P}/attendance/overtime_requests/${decision}`, body));
  return overtimeView(Object.keys(answer).length > 0 ? answer : { ...request, status: decision === 'approve' ? 'approved' : 'rejected' });
}

export async function decideOvertime(client: UpstreamClient, input: { requestId: string; reason?: string }, decision: 'approve' | 'reject') {
  const request = await readOvertime(client, input.requestId);
  if (await isCallersOwn(client, idOf(request.employee_id))) throw new OwnCaseError('you cannot decide on your own overtime');
  return decideOvertimeRow(client, input.requestId, request, decision, input.reason);
}

export async function decideTeamOvertime(client: UpstreamClient, input: { requestId: string; reason?: string }, decision: 'approve' | 'reject') {
  const team = await myTeam(client);
  const request = await readOvertime(client, input.requestId);
  const employee = idOf(request.employee_id);
  if (employee === team.me) throw new RefusedChangeError('you cannot decide on your own overtime');
  if (employee === null || !team.members.has(employee)) throw new NotInTeamError();
  return decideOvertimeRow(client, input.requestId, request, decision, input.reason);
}

export async function requestMyOvertime(client: UpstreamClient, input: { date: string; hours: string; description?: string }) {
  if (!isValidDay(input.date)) throw new RefusedChangeError('a date is not a real calendar date');
  const hours = Number(input.hours);
  if (!Number.isFinite(hours) || hours <= 0 || hours > 24) throw new RefusedChangeError('the hours must be more than 0 and at most 24');
  const me = await myEmployeeId(client);
  const body: Row = { employee_id: me, author_id: me, date: input.date, hours_amount: hours, ...(input.description ? { description: input.description } : {}) };
  return overtimeView(record(await client.post(`${P}/attendance/overtime_requests`, body)));
}

// --------------------------------------------------------------------------------------- planned shifts (rota)

async function plannedShifts(client: UpstreamClient, employees: string[] | undefined, period: Period, locationId?: string, names?: Map<string, Row>) {
  checkPeriod(period, 93);
  // Factorial reads both as calendar days: start_at keeps shifts that end on or after it, end_at those that start before
  // it, so the day after `to` takes in the shifts of the last day.
  const { rows, truncated } = await listAll(client, 'shift_management/shifts', {
    start_at: period.from,
    end_at: nextDay(period.to),
    'employee_ids[]': employees,
    'location_ids[]': locationId ? [locationId] : undefined,
  });
  const known: Names = names
    ? { employees: new Map([...names].map(([id, row]) => [id, fullName(row) ?? ''])) }
    : await namesFor(client, rows);
  return { shifts: rows.map(row => plannedShiftView(row, known)), truncated };
}

export async function listPlannedShifts(client: UpstreamClient, input: Period & { employeeId?: string; locationId?: string }) {
  return plannedShifts(client, input.employeeId ? [input.employeeId] : undefined, input, input.locationId);
}

export async function listMyPlannedShifts(client: UpstreamClient, input: Period) {
  const me = await myEmployeeId(client);
  const answer = await plannedShifts(client, [me], input, undefined, new Map());
  return { ...answer, shifts: answer.shifts.filter(row => row.employeeId === me) };
}

export async function listTeamPlannedShifts(client: UpstreamClient, input: Period) {
  const team = await myTeam(client);
  const wanted = ids(team.members);
  if (wanted.length === 0) return { shifts: [], truncated: false };
  const answer = await plannedShifts(client, wanted, input, undefined, team.employees);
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

function shiftTimesProblem(input: { startAt: string; endAt: string }): string | undefined {
  const start = momentOf(input.startAt);
  const end = momentOf(input.endAt);
  if (start === undefined || end === undefined) return 'a time is not a time that can be read';
  if (end <= start) return 'the shift does not end after it starts';
  return undefined;
}

function plannedShiftBody(companyId: string, input: NewPlannedShift): Row {
  const problem = shiftTimesProblem(input);
  if (problem) throw new RefusedChangeError(problem);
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

/** HR plans and removes other people's shifts; the person's own rota is planned by their manager. */
async function refuseOwnShift(client: UpstreamClient, employeeId: string | null): Promise<void> {
  if (await isCallersOwn(client, employeeId)) throw new OwnCaseError('your own shifts are planned by your manager');
}

export async function createPlannedShift(client: UpstreamClient, input: NewPlannedShift) {
  await refuseOwnShift(client, input.employeeId);
  const company = await companyId(client);
  return plannedShiftView(record(await client.post(`${P}/shift_management/shifts`, plannedShiftBody(company, input))));
}

const describeError = (error: unknown): string => redactInScope(formatUnknownError(error));
const refusedPerson = (error: unknown): boolean => error instanceof ActAsRefusedError;

/** A row of a batch refused before its write (the own case, or the lookup behind it): never sent; keeps the status. */
class ShiftRowNotSentError extends BatchRowNotSentError {
  readonly original: unknown;
  readonly status?: number;
  constructor(error: unknown) {
    super(describeError(error));
    this.original = error;
    const status = errorStatus(error);
    if (status !== undefined) this.status = status;
  }
}

export async function createPlannedShifts(client: UpstreamClient, input: { items: NewPlannedShift[] }): Promise<BatchOutcome> {
  const company = await companyId(client);
  return runBatch(input.items, {
    check: item => shiftTimesProblem(item),
    sendOne: async item => {
      // Anything before the write (the own case, or the lookup behind it failing) means the row was never sent.
      try {
        await refuseOwnShift(client, item.employeeId);
      } catch (error) {
        throw new ShiftRowNotSentError(error);
      }
      return rowWrite(client.post(`${P}/shift_management/shifts`, plannedShiftBody(company, item))).then(answer => plannedShiftView(record(answer)));
    },
    describeError,
    notSent: refusedPerson,
    // A refusal of the person, or a 401, 403 or 429 on the lookup before the write, stops the batch as on the write.
    stopOn: error => refusedPerson(error instanceof ShiftRowNotSentError ? error.original : error),
  });
}

export async function createTeamPlannedShift(client: UpstreamClient, input: NewPlannedShift) {
  const team = await myTeam(client);
  if (!team.members.has(input.employeeId)) throw new NotInTeamError();
  const company = await companyId(client);
  return plannedShiftView(record(await client.post(`${P}/shift_management/shifts`, plannedShiftBody(company, input))));
}

async function deleteFuturePlannedShift(client: UpstreamClient, shiftId: string, allowed?: Set<string>) {
  const shift = record(await client.get(`${P}/shift_management/shifts/${encodePathParam(shiftId, 'shiftId')}`));
  const employee = idOf(shift.employee_id);
  if (allowed) {
    if (employee === null || !allowed.has(employee)) throw new NotInTeamError();
  } else {
    await refuseOwnShift(client, employee);
  }
  const start = momentOf(shift.start_at);
  if (start === undefined) throw new RefusedChangeError('Factorial did not give a start time that can be checked');
  if (start <= Date.now()) throw new RefusedChangeError('the shift has already begun');
  // A published shift has been shown to the employee, so it has had an effect outside the plan: only a draft is
  // removed here. A state Factorial does not give, or one that is not known, refuses the delete.
  if (text(shift.state) !== 'draft') {
    throw new RefusedChangeError('only a shift that is still a draft can be removed; a published shift is changed in Factorial');
  }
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

type SignatureStatus = 'pending' | 'partially_signed' | 'declined' | 'completed' | 'bounced_email' | 'cancelled' | 'error' | 'expired';

export async function listDocuments(client: UpstreamClient, input: { employeeId?: string; folderId?: string; signatureStatus?: SignatureStatus }) {
  const { rows, truncated } = await listAll(client, 'documents/documents', {
    'employee_ids[]': input.employeeId ? [input.employeeId] : undefined,
    folder_id: input.folderId,
  });
  const kept = input.signatureStatus ? rows.filter(row => row.signature_status === input.signatureStatus) : rows;
  if (kept.length === 0) return { documents: [], truncated };
  const needSignees = kept.some(row => Array.isArray(row.signees) && row.signees.length > 0);
  const [owners, signees] = await Promise.all([
    employeeNames(client, kept.map(row => idOf(row.employee_id))),
    needSignees ? allEmployeeNames(client) : Promise.resolve(new Map<string, string>()),
  ]);
  return { documents: kept.map(row => documentView(row, { employees: owners.byId }, signees)), truncated };
}

export async function listMyDocuments(client: UpstreamClient) {
  const me = await myEmployeeId(client);
  const { rows, truncated } = await listAll(client, 'documents/documents', { 'employee_ids[]': [me] });
  // The person's own documents: no names of others are looked up (signees stay by access id only).
  return { documents: rows.map(row => documentView(row)).filter(row => row.employeeId === me), truncated };
}

export async function listMyTasks(client: UpstreamClient, input: { status?: 'todo' | 'in_progress' | 'done' | 'discarded' }) {
  const me = await myEmployeeId(client);
  const { rows, truncated } = await listAll(client, 'tasks/tasks', { assignee_id: me, task_status: input.status });
  return { tasks: rows.map(row => taskView(row)).filter(task => task.assigneeIds.includes(me)), truncated };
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

type ExpenseStatus = 'pending' | 'changes_requested' | 'approved' | 'paid' | 'rejected' | 'reversed' | 'draft' | 'in_payroll' | 'sent_to_pay';

export async function listExpenses(client: UpstreamClient, input: Period & { employeeId?: string; status?: ExpenseStatus }) {
  checkPeriod(input, 370);
  // Factorial's `to` is exclusive; the day after takes in the last day.
  const { rows, truncated } = await listAll(client, 'expenses/expenses', {
    from: input.from,
    to: nextDay(input.to),
    'employee_ids[]': input.employeeId ? [input.employeeId] : undefined,
  });
  const kept = input.status ? rows.filter(row => row.status === input.status) : rows;
  const names = await namesFor(client, kept);
  return { expenses: kept.map(row => expenseView(row, names)), truncated };
}

// --------------------------------------------------------------------------------------------------- recruiting

export async function listJobPostings(client: UpstreamClient, input: { status?: string }) {
  const [{ rows, truncated }, phases] = await Promise.all([
    listAll(client, 'ats/job_postings', { status: input.status }),
    listAll(client, 'ats/application_phases'),
  ]);
  const counts = new Map<string, { all: number; active: number }>();
  for (const phase of phases.rows) {
    const posting = idOf(phase.ats_job_posting_id);
    if (posting === null) continue;
    const count = counts.get(posting) ?? { all: 0, active: 0 };
    count.all += typeof phase.applications_count === 'number' ? phase.applications_count : 0;
    count.active += typeof phase.active_applications_count === 'number' ? phase.active_applications_count : 0;
    counts.set(posting, count);
  }
  return {
    jobPostings: rows.map(row => {
      const id = idOf(row.id) ?? '';
      const count = phases.truncated ? undefined : counts.get(id);
      return {
        id,
        title: text(row.title),
        status: text(row.status),
        teamId: idOf(row.team_id),
        locationId: idOf(row.location_id),
        contractType: text(row.contract_type),
        remote: typeof row.remote === 'boolean' ? row.remote : null,
        publishedAt: text(row.published_at),
        url: text(row.url),
        applications: count ? count.all : null,
        activeApplications: count ? count.active : null,
      };
    }),
    truncated: truncated || phases.truncated,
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
