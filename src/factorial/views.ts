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
});

export function employeeView(row: Row): z.infer<typeof employeeShape> {
  return {
    id: idOf(row.id) ?? '',
    fullName: fullName(row),
    preferredName: text(row.preferred_name),
    workEmail: text(row.email) ?? text(row.login_email),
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
    workEmail: text(row.email) ?? text(row.login_email),
    managerId: idOf(row.manager_id),
    locationId: idOf(row.location_id),
  };
}

export const leaveStatus = z.enum(['approved', 'rejected', 'pending']);

export const leaveShape = z.strictObject({
  id: z.string(),
  employeeId: z.string().nullable(),
  employeeName: z.string().nullable(),
  leaveTypeId: z.string().nullable(),
  leaveType: z.string().nullable(),
  startOn: date(),
  finishOn: date().describe('Last day (inclusive); null for an open-ended leave.'),
  halfDay: z.string().nullable(),
  status: leaveStatus,
  daysTaken: z.number().nullable(),
  hours: z.string().regex(DECIMAL).nullable().describe('Hours the leave uses, as a decimal string, when Factorial counts it in hours.'),
});

export function leaveStatusOf(row: Row): z.infer<typeof leaveStatus> {
  return row.approved === true ? 'approved' : row.approved === false ? 'rejected' : 'pending';
}

function centsToDecimal(value: unknown): string | null {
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
    leaveTypeId: idOf(row.leave_type_id),
    leaveType: text(row.leave_type_name),
    startOn: isoDate(row.start_on),
    finishOn: isoDate(row.finish_on),
    halfDay: text(row.half_day),
    status: leaveStatusOf(row),
    daysTaken: num(row.days_taken),
    hours: centsToDecimal(row.hours_amount_in_cents),
  };
}

export const clockRecordShape = z.strictObject({
  id: z.string(),
  employeeId: z.string().nullable(),
  date: date(),
  referenceDate: date(),
  clockIn: z.string().nullable(),
  clockOut: z.string().nullable(),
  minutes: z.number().nullable(),
  workable: z.boolean().nullable(),
  locationType: z.string().nullable(),
  observations: z.string().nullable(),
});

export function clockRecordView(row: Row): z.infer<typeof clockRecordShape> {
  return {
    id: idOf(row.id) ?? '',
    employeeId: idOf(row.employee_id),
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

export function plannedShiftView(row: Row): z.infer<typeof plannedShiftShape> {
  return {
    id: idOf(row.id) ?? '',
    employeeId: idOf(row.employee_id),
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
  allowanceId: z.string().nullable(),
  allowance: z.string().nullable(),
  year: z.number().nullable(),
  totalDays: z.number().nullable(),
  usedDays: z.number().nullable(),
  availableDays: z.number().nullable(),
});

export function balanceView(row: Row, allowanceNames: Map<string, string>): z.infer<typeof balanceShape> {
  const allowanceId = idOf(row.allowance_id);
  return {
    employeeId: idOf(row.employee_id),
    allowanceId,
    allowance: allowanceId === null ? null : (allowanceNames.get(allowanceId) ?? null),
    year: num(row.year),
    totalDays: num(row.total_in_decimal) ?? num(row.total),
    usedDays: num(row.used_days),
    availableDays: num(row.available_days),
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
  folderId: z.string().nullable(),
  createdAt: z.string().nullable(),
  signatureStatus: z.string().nullable(),
  isCompanyDocument: z.boolean().nullable(),
});

export function documentView(row: Row): z.infer<typeof documentShape> {
  return {
    id: idOf(row.id) ?? '',
    filename: text(row.filename),
    employeeId: idOf(row.employee_id),
    folderId: idOf(row.folder_id),
    createdAt: text(row.created_at),
    signatureStatus: text(row.signature_status),
    isCompanyDocument: bool(row.is_company_document),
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

/** An amount as a decimal string with two decimals, never rounded: anything with more decimals is null. */
export function decimalString(value: unknown): string | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Math.abs(value) >= 1e15) return null;
    const hundredths = Math.round(value * 100);
    return Math.abs(value * 100 - hundredths) < 1e-6 ? (hundredths / 100).toFixed(2) : null;
  }
  if (typeof value !== 'string') return null;
  const match = /^(-?\d+)(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!match) return null;
  return `${match[1]}.${(match[2] ?? '').padEnd(2, '0')}`;
}

export const expenseShape = z.strictObject({
  id: z.string(),
  employeeId: z.string().nullable(),
  merchant: z.string().nullable(),
  category: z.string().nullable(),
  amount: z.string().regex(DECIMAL).nullable(),
  currency: z.string().nullable(),
  status: z.string().nullable(),
  effectiveOn: date(),
  description: z.string().nullable(),
  paidAt: z.string().nullable(),
});

export function expenseView(row: Row): z.infer<typeof expenseShape> {
  const currency = text(row.currency);
  return {
    id: idOf(row.id) ?? '',
    employeeId: idOf(row.employee_id),
    merchant: text(row.merchant_name) ?? text(row.user_merchant),
    category: text(row.category),
    amount: decimalString(row.amount),
    currency: currency && /^[A-Za-z]{3}$/.test(currency) ? currency.toUpperCase() : null,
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
