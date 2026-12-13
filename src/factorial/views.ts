import { z } from 'zod/v4';
import { bool, fullName, idOf, isoDate, num, text, type Row } from './people.js';

/**
 * The fixed answer forms (outputSchema) and the mapping from Factorial's records into them. Conventions: ids as
 * strings, dates ISO 8601, `null` for a value Factorial did not give, an object at the root.
 *
 * Personal data is left out on purpose, whatever the token may read: national identifier, social security number,
 * bank account, home address, birthday, age, gender, nationality, personal email, emergency contact, disability and
 * the reason or notes of a termination are never part of an employee here. A leave is given without the employee's
 * description and reason and without any medical field, since those can be health data. Clock records are given
 * without their geolocation.
 */

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const DECIMAL = /^-?\d+\.\d{2}$/;
const date = () => z.string().regex(ISO_DATE).nullable();

export const employeeShape = z.strictObject({
  id: z.string(),
  fullName: z.string().nullable(),
  preferredName: z.string().nullable(),
  workEmail: z.string().nullable().describe('Work email (company communications email).'),
  active: z.boolean().nullable(),
  managerId: z.string().nullable(),
  timeoffManagerId: z.string().nullable(),
  locationId: z.string().nullable(),
  legalEntityId: z.string().nullable(),
  employeeNumber: z.string().nullable().describe("The company's own identifier for the employee."),
  phoneNumber: z.string().nullable(),
  seniorityDate: date(),
  terminatedOn: date(),
  isTerminating: z.boolean().nullable(),
  managerName: z.string().nullable(),
  locationName: z.string().nullable(),
});

/** Names looked up once per call: employees by id (and by access id, for document signees), workplaces by id. */
export interface Names {
  readonly employees?: ReadonlyMap<string, string>;
  readonly locations?: ReadonlyMap<string, string>;
}

function nameOf(map: ReadonlyMap<string, string> | undefined, id: string | null): string | null {
  return id === null ? null : (map?.get(id) ?? null);
}

export function employeeView(row: Row, names: Names = {}): z.infer<typeof employeeShape> {
  return {
    id: idOf(row.id) ?? '',
    fullName: fullName(row),
    preferredName: text(row.preferred_name),
    workEmail: text(row.email),
    active: bool(row.active),
    managerId: idOf(row.manager_id),
    timeoffManagerId: idOf(row.timeoff_manager_id),
    locationId: idOf(row.location_id),
    legalEntityId: idOf(row.legal_entity_id),
    employeeNumber: text(row.company_identifier),
    phoneNumber: text(row.phone_number),
    seniorityDate: isoDate(row.seniority_calculation_date),
    terminatedOn: isoDate(row.terminated_on),
    isTerminating: bool(row.is_terminating),
    managerName: nameOf(names.employees, idOf(row.manager_id)),
    locationName: nameOf(names.locations, idOf(row.location_id)),
  };
}

/** A colleague as a team lead sees them: who they are and where they work. */
export const memberShape = z.strictObject({
  id: z.string(),
  fullName: z.string().nullable(),
  workEmail: z.string().nullable(),
  managerId: z.string().nullable(),
  locationId: z.string().nullable(),
});

export function memberView(row: Row): z.infer<typeof memberShape> {
  return {
    id: idOf(row.id) ?? '',
    fullName: fullName(row),
    workEmail: text(row.email),
    managerId: idOf(row.manager_id),
    locationId: idOf(row.location_id),
  };
}

export const leaveStatus = z.enum(['approved', 'rejected', 'pending', 'unknown']);

/**
 * A leave in a person's answer. The leave type is never part of it: its name (and its id, which list_leave_types turns
 * into the name) tells sick leave from holiday, and that is health data. Only that it is a leave, its days and status.
 */
export const leaveShape = z.strictObject({
  id: z.string(),
  employeeId: z.string().nullable(),
  employeeName: z.string().nullable(),
  startOn: date(),
  finishOn: date().describe('Last day (inclusive); null for an open-ended leave.'),
  halfDay: z.string().nullable(),
  status: leaveStatus,
  daysTaken: z.number().nullable(),
  hours: z.string().regex(DECIMAL).nullable().describe('Hours the leave uses, as a decimal string, when Factorial counts it in hours.'),
  createdAt: z.string().nullable().describe('When the leave was asked for or registered.'),
});

/** The leave's status, as the checks before a change read it too (decisionOf): `unknown` when Factorial did not say. */
export function leaveStatusOf(row: Row): z.infer<typeof leaveStatus> {
  return decisionOf(row);
}

export function centsToDecimal(value: unknown): string | null {
  const cents = num(value);
  if (cents === null || !Number.isInteger(cents)) return null;
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

export function leaveView(row: Row): z.infer<typeof leaveShape> {
  return {
    id: idOf(row.id) ?? '',
    employeeId: idOf(row.employee_id),
    employeeName: text(row.employee_full_name),
    startOn: isoDate(row.start_on),
    finishOn: isoDate(row.finish_on),
    halfDay: text(row.half_day),
    status: leaveStatusOf(row),
    daysTaken: num(row.days_taken),
    hours: centsToDecimal(row.hours_amount_in_cents),
    createdAt: text(row.created_at),
  };
}

export const clockRecordShape = z.strictObject({
  id: z.string(),
  employeeId: z.string().nullable(),
  employeeName: z.string().nullable(),
  date: date(),
  referenceDate: date(),
  clockIn: z.string().nullable(),
  clockOut: z.string().nullable(),
  minutes: z.number().nullable(),
  workable: z.boolean().nullable(),
  locationType: z.string().nullable(),
  observations: z.string().nullable(),
});

export function clockRecordView(row: Row, names: Names = {}): z.infer<typeof clockRecordShape> {
  return {
    id: idOf(row.id) ?? '',
    employeeId: idOf(row.employee_id),
    employeeName: nameOf(names.employees, idOf(row.employee_id)),
    date: isoDate(row.date),
    referenceDate: isoDate(row.reference_date),
    clockIn: text(row.clock_in),
    clockOut: text(row.clock_out),
    minutes: num(row.minutes),
    workable: bool(row.workable),
    locationType: text(row.location_type),
    observations: text(row.observations),
  };
}

export const plannedShiftShape = z.strictObject({
  id: z.string(),
  employeeId: z.string().nullable(),
  employeeName: z.string().nullable(),
  name: z.string().nullable(),
  state: z.string().nullable(),
  startAt: z.string().nullable(),
  endAt: z.string().nullable(),
  localStartAt: z.string().nullable(),
  localEndAt: z.string().nullable(),
  timezone: z.string().nullable(),
  locationId: z.string().nullable(),
  workAreaId: z.string().nullable(),
  notes: z.string().nullable(),
});

export function plannedShiftView(row: Row, names: Names = {}): z.infer<typeof plannedShiftShape> {
  return {
    id: idOf(row.id) ?? '',
    employeeId: idOf(row.employee_id),
    employeeName: nameOf(names.employees, idOf(row.employee_id)),
    name: text(row.name) ?? text(row.default_shift_title),
    state: text(row.state),
    startAt: text(row.start_at),
    endAt: text(row.end_at),
    localStartAt: text(row.local_start_at),
    localEndAt: text(row.local_end_at),
    timezone: text(row.timezone),
    locationId: idOf(row.location_id),
    workAreaId: idOf(row.locations_work_area_id),
    notes: text(row.notes),
  };
}

export const balanceShape = z.strictObject({
  employeeId: z.string().nullable(),
  employeeName: z.string().nullable(),
  allowanceId: z.string().nullable(),
  allowance: z.string().nullable(),
  unit: z.enum(['days', 'hours']).nullable().describe('What the figures count: days or hours, as the allowance is set up.'),
  cycleStart: date().describe('First day of the period the balance belongs to (it need not be the calendar year).'),
  cycleEnd: date().describe('Last day of that period.'),
  total: z.number().nullable().describe('Entitlement for the period, carry-over included.'),
  used: z.number().nullable(),
  available: z.number().nullable(),
  carriedOver: z.number().nullable().describe('Carried over from earlier periods.'),
  carryOverExpiresOn: date().describe('When the oldest unused carry-over expires, when Factorial gives what it takes to say.'),
  scheduled: z.number().nullable().describe('Approved for later dates, not yet counted as used.'),
});

/** What the balances need from the allowances: name and unit, and what tells whether others may see it. */
export interface AllowanceInfo {
  readonly name: string | null;
  readonly unit: 'days' | 'hours' | null;
  /** Funded by overtime hours (time off in lieu). */
  readonly overtime?: boolean;
  /** The leave types that draw on it, as Factorial gives them. */
  readonly leaveTypeIds?: readonly string[];
}

function cycleAt(row: Row, referenceDate?: string): { start: string | null; end: string | null } {
  const cycles = Array.isArray(row.cycles) ? (row.cycles as unknown[]) : [];
  const today = referenceDate ?? new Date().toISOString().slice(0, 10);
  const valid: Array<{ start: string; end: string }> = [];
  for (const entry of cycles) {
    const c = (entry && typeof entry === 'object' ? entry : {}) as Row;
    const start = isoDate(c.start_at);
    const end = isoDate(c.end_at);
    if (start !== null && end !== null) valid.push({ start, end });
  }
  const current = valid.find(c => c.start <= today && today <= c.end) ?? valid[valid.length - 1];
  return current ?? { start: null, end: null };
}

function carryOverExpiry(row: Row): string | null {
  const entries = Array.isArray(row.cycle_carry_overs) ? (row.cycle_carry_overs as unknown[]) : [];
  let earliest: string | null = null;
  for (const entry of entries) {
    const e = (entry && typeof entry === 'object' ? entry : {}) as Row;
    const ended = isoDate(e.from_cycle_ending_on);
    const months = num(e.expire_in_months);
    if (ended === null || months === null || !Number.isInteger(months) || e.non_expire === true) continue;
    const left = (num(e.total) ?? 0) - (num(e.taken) ?? 0) - (num(e.expired) ?? 0);
    if (left <= 0) continue;
    const day = new Date(`${ended}T00:00:00Z`);
    day.setUTCMonth(day.getUTCMonth() + months);
    const expires = day.toISOString().slice(0, 10);
    if (earliest === null || expires < earliest) earliest = expires;
  }
  return earliest;
}

export function balanceView(row: Row, allowances: ReadonlyMap<string, AllowanceInfo>, names: Names = {}, referenceDate?: string): z.infer<typeof balanceShape> {
  const allowanceId = idOf(row.allowance_id);
  const info = allowanceId === null ? undefined : allowances.get(allowanceId);
  const cycle = cycleAt(row, referenceDate);
  return {
    employeeId: idOf(row.employee_id),
    employeeName: nameOf(names.employees, idOf(row.employee_id)),
    allowanceId,
    allowance: info?.name ?? null,
    unit: info?.unit ?? null,
    cycleStart: cycle.start,
    cycleEnd: cycle.end,
    total: num(row.total_in_decimal) ?? num(row.total),
    used: num(row.used_days),
    available: num(row.available_days),
    carriedOver: num(row.accumulated_carry_over),
    carryOverExpiresOn: carryOverExpiry(row),
    scheduled: num(row.outstanding_units),
  };
}

export const leaveTypeShape = z.strictObject({
  id: z.string(),
  name: z.string().nullable(),
  active: z.boolean().nullable(),
  approvalRequired: z.boolean().nullable(),
  payable: z.boolean().nullable(),
  workable: z.boolean().nullable(),
  visibleToEmployees: z.boolean().nullable(),
});

export function leaveTypeView(row: Row): z.infer<typeof leaveTypeShape> {
  return {
    id: idOf(row.id) ?? '',
    name: text(row.translated_name) ?? text(row.name),
    active: bool(row.active),
    approvalRequired: bool(row.approval_required),
    payable: bool(row.payable),
    workable: bool(row.workable),
    visibleToEmployees: bool(row.visibility),
  };
}

export const documentShape = z.strictObject({
  id: z.string(),
  filename: z.string().nullable(),
  employeeId: z.string().nullable(),
  employeeName: z.string().nullable(),
  folderId: z.string().nullable(),
  createdAt: z.string().nullable(),
  signatureStatus: z.string().nullable(),
  isCompanyDocument: z.boolean().nullable(),
  signees: z.array(z.strictObject({ accessId: z.string(), name: z.string().nullable() })).describe('Who is asked to sign it.'),
});

export function documentView(row: Row, names: Names = {}, signeeNames?: ReadonlyMap<string, string>): z.infer<typeof documentShape> {
  return {
    id: idOf(row.id) ?? '',
    filename: text(row.filename),
    employeeId: idOf(row.employee_id),
    employeeName: nameOf(names.employees, idOf(row.employee_id)),
    folderId: idOf(row.folder_id),
    createdAt: text(row.created_at),
    signatureStatus: text(row.signature_status),
    isCompanyDocument: bool(row.is_company_document),
    signees: (Array.isArray(row.signees) ? row.signees : [])
      .map(idOf)
      .filter((id): id is string => id !== null)
      .map(accessId => ({ accessId, name: signeeNames?.get(accessId) ?? null })),
  };
}

export const taskShape = z.strictObject({
  id: z.string(),
  name: z.string().nullable(),
  content: z.string().nullable(),
  status: z.string().nullable(),
  dueOn: date(),
  assigneeIds: z.array(z.string()),
  authorId: z.string().nullable(),
  completedAt: z.string().nullable(),
});

export function taskView(row: Row): z.infer<typeof taskShape> {
  return {
    id: idOf(row.id) ?? '',
    name: text(row.name),
    content: text(row.content),
    status: text(row.status),
    dueOn: isoDate(row.due_on),
    assigneeIds: (Array.isArray(row.assignee_ids) ? row.assignee_ids : []).map(idOf).filter((id): id is string => id !== null),
    authorId: idOf(row.author_employee_id),
    completedAt: text(row.completed_at),
  };
}

export const expenseShape = z.strictObject({
  id: z.string(),
  employeeId: z.string().nullable(),
  employeeName: z.string().nullable(),
  merchant: z.string().nullable(),
  category: z.string().nullable(),
  amount: z.string().regex(DECIMAL).nullable().describe('Total, as a decimal string (Factorial counts it in cents).'),
  currency: z.string().nullable(),
  reimbursableAmount: z.string().regex(DECIMAL).nullable().describe('What is to be paid back to the employee, when any.'),
  reimbursableCurrency: z.string().nullable(),
  status: z.string().nullable(),
  effectiveOn: date(),
  description: z.string().nullable(),
  paidAt: z.string().nullable(),
});

function currencyCode(value: unknown): string | null {
  const code = text(value);
  return code && /^[A-Za-z]{3}$/.test(code) ? code.toUpperCase() : null;
}

export function expenseView(row: Row, names: Names = {}): z.infer<typeof expenseShape> {
  const category = row.category && typeof row.category === 'object' && !Array.isArray(row.category) ? (row.category as Row) : {};
  return {
    id: idOf(row.id) ?? '',
    employeeId: idOf(row.employee_id),
    employeeName: nameOf(names.employees, idOf(row.employee_id)),
    merchant: text(row.merchant_name) ?? text(row.user_merchant),
    category: text(category.name),
    // Factorial gives amounts as whole cents (OpenAPI 2026-10-01: "The total amount in cents").
    amount: centsToDecimal(row.amount),
    currency: currencyCode(row.currency),
    reimbursableAmount: centsToDecimal(row.reimbursable_amount),
    reimbursableCurrency: currencyCode(row.reimbursable_currency),
    status: text(row.status),
    effectiveOn: isoDate(row.effective_on),
    description: text(row.description),
    paidAt: text(row.paid_at),
  };
}

/** A list answer: the records and whether there were more than one call reads. */
export function listShape<T extends z.ZodType>(key: string, item: T) {
  return {
    [key]: z.array(item),
    truncated: z.boolean().describe('True when Factorial had more records than one call reads; narrow the filters.'),
  } as Record<string, z.ZodType>;
}

/** The tri-state decision Factorial gives as `approved` (true, false, null), in words; anything else is unknown. */
export function decisionOf(row: Row): 'approved' | 'rejected' | 'pending' | 'unknown' {
  if (!Object.prototype.hasOwnProperty.call(row, 'approved')) return 'unknown';
  return row.approved === true ? 'approved' : row.approved === false ? 'rejected' : row.approved === null ? 'pending' : 'unknown';
}

export const clockRequestShape = z.strictObject({
  id: z.string(),
  employeeId: z.string().nullable(),
  employeeName: z.string().nullable(),
  requestType: z.string().nullable().describe('create_shift (add a worked period), update_shift (correct one) or delete_shift.'),
  status: z.enum(['approved', 'rejected', 'pending', 'unknown']),
  date: date(),
  clockIn: z.string().nullable(),
  clockOut: z.string().nullable(),
  recordId: z.string().nullable().describe('The clock record the request is about, for a correction.'),
  observations: z.string().nullable(),
  decisionReason: z.string().nullable().describe("The approver's reason, once decided."),
});

export function clockRequestView(row: Row, names: Names = {}): z.infer<typeof clockRequestShape> {
  return {
    id: idOf(row.id) ?? '',
    employeeId: idOf(row.employee_id),
    employeeName: nameOf(names.employees, idOf(row.employee_id)),
    requestType: text(row.request_type),
    status: decisionOf(row),
    date: isoDate(row.date) ?? isoDate(row.reference_date),
    clockIn: text(row.clock_in),
    clockOut: text(row.clock_out),
    recordId: idOf(row.attendance_shift_id),
    observations: text(row.observations),
    decisionReason: text(row.reason),
  };
}

export const overtimeShape = z.strictObject({
  id: z.string(),
  employeeId: z.string().nullable(),
  employeeName: z.string().nullable(),
  date: date(),
  hours: z.string().regex(DECIMAL).nullable().describe('Overtime asked for, in hours as a decimal string.'),
  status: z.string().nullable().describe('pending, approved or rejected, as Factorial gives it.'),
  description: z.string().nullable(),
  approverName: z.string().nullable(),
  createdAt: z.string().nullable(),
});

export function overtimeView(row: Row, names: Names = {}): z.infer<typeof overtimeShape> {
  return {
    id: idOf(row.id) ?? '',
    employeeId: idOf(row.employee_id),
    employeeName: nameOf(names.employees, idOf(row.employee_id)),
    date: isoDate(row.date),
    hours: centsToDecimal(row.hours_amount_in_cents),
    status: text(row.status),
    description: text(row.description),
    approverName: text(row.approver_full_name),
    createdAt: text(row.created_at),
  };
}

export const holidayShape = z.strictObject({
  id: z.string(),
  name: z.string().nullable(),
  date: date(),
  halfDay: z.string().nullable(),
  locationId: z.string().nullable(),
  locationName: z.string().nullable(),
});

export function holidayView(row: Row, names: Names = {}): z.infer<typeof holidayShape> {
  return {
    id: idOf(row.id) ?? '',
    name: text(row.summary) ?? text(row.description),
    date: isoDate(row.date),
    halfDay: text(row.half_day),
    locationId: idOf(row.location_id),
    locationName: nameOf(names.locations, idOf(row.location_id)),
  };
}
