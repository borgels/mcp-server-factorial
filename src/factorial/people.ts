import { ActAsRefusedError } from '../act-as.js';
import { nestedFailuresAsStatus } from '../errors.js';
import { encodePathParam } from '../path-params.js';
import { API_PREFIX, type QueryValue, type UpstreamClient } from './client.js';
import { currentActAs } from './policy.js';

/**
 * Lists, people and the person a call is made for.
 *
 * Factorial lists are cursor-paged, at most 100 records a page (`limit`, `after_id` with `meta.end_cursor`). A tool
 * that needs the whole list reads at most MAX_PAGES pages and says so in its answer when there was more.
 *
 * The person (src/act-as.ts): the host gives the verified email of the person it makes the call for. Their employee is
 * the one active employee whose company communications email is that address, compared case-insensitively, found by a
 * complete lookup. No employee, more than one, or a lookup that was cut short refuses the call (ActAsRefusedError('no_user')): a tool for "my" or "my team's" data never falls back
 * to the whole company. Without actAs (the standalone server with a user token) the token's own employee is used, as
 * GET api_public/credentials gives it, and a company token without an employee refuses the call the same way.
 */

export const MAX_PAGES = 20;
export const PAGE_SIZE = 100;

export type Row = Record<string, unknown>;

export interface Paged {
  rows: Row[];
  /** True when there were more records than MAX_PAGES pages. */
  truncated: boolean;
}

function asObject(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
}

/** One record as the API returned it (an object at the root), with failures inside it as status only. */
export function record(value: unknown): Row {
  return asObject(nestedFailuresAsStatus(value));
}

/** Read every page of a list (at most MAX_PAGES). */
export async function listAll(
  client: UpstreamClient,
  resource: string,
  query: Record<string, QueryValue> = {},
  maxPages: number = MAX_PAGES,
): Promise<Paged> {
  const rows: Row[] = [];
  let after: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const answer = asObject(
      nestedFailuresAsStatus(await client.get(`${API_PREFIX}/${resource}`, { ...query, limit: PAGE_SIZE, after_id: after })),
    );
    const data = Array.isArray(answer.data) ? answer.data : [];
    for (const entry of data) rows.push(asObject(entry));
    const meta = asObject(answer.meta);
    const next = typeof meta.end_cursor === 'string' && meta.end_cursor !== '' ? meta.end_cursor : undefined;
    if (meta.has_next_page !== true) return { rows, truncated: false };
    // Factorial says there is more but gives no new cursor: the list cannot be read in full, and is said to be cut.
    if (next === undefined || next === after) return { rows, truncated: true };
    after = next;
  }
  return { rows, truncated: true };
}

/** An id as a string, whether the API gave a string or a number; null otherwise. */
export function idOf(value: unknown): string | null {
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return null;
}

export function text(value: unknown): string | null {
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

export function bool(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

export function num(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim())) return Number(value.trim());
  return null;
}

/** The date part of an ISO 8601 date or timestamp; null for anything else. */
export function isoDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4}-\d{2}-\d{2})(?:$|T|\s)/.exec(value.trim());
  return match?.[1] ?? null;
}

function sameEmail(value: unknown, email: string): boolean {
  return typeof value === 'string' && value.trim().toLowerCase() === email;
}

/** The company the token belongs to, and the token's own employee if it is a user token. */
export async function credentials(client: UpstreamClient): Promise<Row> {
  const answer = asObject(nestedFailuresAsStatus(await client.get(`${API_PREFIX}/api_public/credentials`)));
  const data = Array.isArray(answer.data) ? answer.data : [answer];
  return asObject(data[0]);
}

/**
 * The active employees whose company communications email is the person's address. The lookup must be complete: a
 * truncated answer refuses (ActAsRefusedError('no_user')) rather than miss a second match on a later page. Only an
 * employee Factorial says is active (`active === true`) counts. The login email is not used: it can be private.
 */
async function employeesWithEmail(client: UpstreamClient, email: string): Promise<string[]> {
  const { rows, truncated } = await listAll(client, 'employees/employees', { 'emails[]': [email], only_active: true });
  if (truncated) throw new ActAsRefusedError('no_user');
  const matches = rows.filter(row => row.active === true && sameEmail(row.email, email));
  return [...new Set(matches.map(row => idOf(row.id)).filter((id): id is string => id !== null))];
}

/** The employee id of the person the call is made for. Refuses (ActAsRefusedError) rather than guess. */
export async function myEmployeeId(client: UpstreamClient): Promise<string> {
  const actAs = currentActAs();
  if (actAs === undefined) {
    const own = idOf((await credentials(client)).employee_id);
    if (own === null) throw new ActAsRefusedError('no_user');
    return own;
  }
  const ids = await employeesWithEmail(client, actAs.email);
  if (ids.length !== 1) throw new ActAsRefusedError('no_user');
  return ids[0] as string;
}

/**
 * For a company-wide change that must never be about the person themselves (deciding or deleting their own leave,
 * changing their own manager): the person's employee id when the host gave actAs and the person is an employee,
 * undefined when the host gave none or the person is no employee (an HR person outside Factorial). More than one match,
 * or a lookup that could not be completed, refuses: then it cannot be shown that the change is not about the person.
 */
export async function callerEmployeeId(client: UpstreamClient): Promise<string | undefined> {
  const actAs = currentActAs();
  // Without a person from the host: the token's own employee, if it is a user token (a company token has none).
  if (actAs === undefined) return idOf((await credentials(client)).employee_id) ?? undefined;
  const ids = await employeesWithEmail(client, actAs.email);
  if (ids.length > 1) throw new ActAsRefusedError('no_user');
  return ids[0];
}

/**
 * Whether a company-wide change is about the person themselves. True when the person's employee (callerEmployeeId) is
 * the one given, and also when the host gave a person and the employee's work or login email is that person's address:
 * so the check never depends on the email lookup finding the person (an HR person whose work email in Factorial differs
 * from the address they sign in with is still held to their own case). An owner that is not known, or an employee that
 * cannot be read, refuses the call.
 */
export async function isCallersOwn(client: UpstreamClient, employeeId: string | null): Promise<boolean> {
  // Whose case it is must be known: an owner Factorial did not give could be the person.
  if (employeeId === null) throw new RefusedChangeError('Factorial did not say whose it is');
  const caller = await callerEmployeeId(client);
  if (caller !== undefined && caller === employeeId) return true;
  const actAs = currentActAs();
  if (actAs === undefined) return false;
  const row = record(await client.get(`${API_PREFIX}/employees/employees/${encodePathParam(employeeId, 'employeeId')}`));
  if (idOf(row.id) !== employeeId) throw new RefusedChangeError('Factorial did not say whose employee record it is');
  // The addresses must be there to compare: an answer that leaves both out, or gives one that is not a text, proves
  // nothing about whose it is. An address that is given as empty (null) is no address.
  const given = (value: unknown) => value === null || typeof value === 'string';
  if (!('email' in row) && !('login_email' in row)) throw new RefusedChangeError('Factorial did not say whose it is');
  if (('email' in row && !given(row.email)) || ('login_email' in row && !given(row.login_email))) {
    throw new RefusedChangeError('Factorial did not say whose it is');
  }
  const email = actAs.email.trim().toLowerCase();
  return sameEmail(row.email, email) || sameEmail(row.login_email, email);
}

/** Refuses a change about the person's own case (our own text); a row with this error in a batch was never sent. */
export class OwnCaseError extends Error {
  constructor(reason: string) {
    super(`Refused: ${reason}; nothing was changed.`);
    this.name = 'OwnCaseError';
  }
}

export interface Team {
  me: string;
  /** Active employees the person leads: direct reports, time-off reports and members of teams they lead. Never the person. */
  members: Set<string>;
  /** The active employees as read, for names. */
  employees: Map<string, Row>;
  truncated: boolean;
}

/**
 * The person's team: every active employee whose manager or time-off manager the person is, and every member of a team
 * in Factorial that the person leads. Read fresh on every call.
 */
export async function myTeam(client: UpstreamClient): Promise<Team> {
  const me = await myEmployeeId(client);
  const [employees, teams] = await Promise.all([
    listAll(client, 'employees/employees', { only_active: true }),
    listAll(client, 'teams/teams'),
  ]);
  // A team read only in part could leave out who leads whom; refuse rather than act on part of it.
  if (employees.truncated || teams.truncated) throw new RefusedChangeError('the team could not be read in full');
  const active = new Map<string, Row>();
  for (const row of employees.rows) {
    const id = idOf(row.id);
    if (id !== null && row.active === true) active.set(id, row);
  }
  const members = new Set<string>();
  for (const [id, row] of active) {
    if (idOf(row.manager_id) === me || idOf(row.timeoff_manager_id) === me) members.add(id);
  }
  for (const team of teams.rows) {
    const leads = Array.isArray(team.lead_ids) ? team.lead_ids.map(idOf) : [];
    if (!leads.includes(me)) continue;
    for (const member of Array.isArray(team.employee_ids) ? team.employee_ids : []) {
      const id = idOf(member);
      if (id !== null && active.has(id)) members.add(id);
    }
  }
  members.delete(me);
  return { me, members, employees: active, truncated: employees.truncated || teams.truncated };
}

/** Refuses a team call for an employee outside the person's team. Our own text; no name, no email. */
export class NotInTeamError extends Error {
  constructor() {
    super('Refused: that employee is not in your team in Factorial (you are not their manager, time-off manager or team lead); nothing was sent.');
    this.name = 'NotInTeamError';
  }
}

/** Refuses a change the rules of this server do not allow (our own text). */
export class RefusedChangeError extends Error {
  constructor(reason: string) {
    super(`Refused: ${reason}; nothing was changed.`);
    this.name = 'RefusedChangeError';
  }
}

export function fullName(row: Row | undefined): string | null {
  if (!row) return null;
  return text(row.full_name) ?? ([text(row.first_name), text(row.last_name)].filter(Boolean).join(' ') || null);
}
