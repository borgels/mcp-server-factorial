import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import {
  READ_TOOL_ANNOTATIONS,
  UNTRUSTED_CONTENT_NOTE,
  UNTRUSTED_RESULT_NOTE,
  WRITE_TOOL_ANNOTATIONS,
} from '../factorial/annotations.js';
import { assertAuditLogWritable, auditTarget, newRequestId, writeAuditEvent } from '../factorial/audit.js';
import { readOnlyClient, type UpstreamClient } from '../factorial/client.js';
import type { ActAs } from '../act-as.js';
import { formatUnknownError, redactDeep, type SecretRedactor } from '../errors.js';
import { withheldBatchResult, withheldResult } from '../fallbacks.js';
import { leaksSecret } from '../key-admission.js';
import type { FunctionId } from '../functions.js';
import { batchChangedNothing, batchItems, batchOutputShape, batchSummary, type BatchOutcome } from '../batch.js';
import { API_PREFIX } from '../factorial/client.js';
import {
  absenceSummary, cancelMyLeave, checkConnection, clockMe, createClockRecord, createLeave,
  createMyTask, decideOvertime, decideTeamOvertime, listHolidays, listMyClockRequests, listMyHolidays,
  listOvertimeRequests, listTeamClockRequests, listTeamOvertimeRequests, requestMyClockCorrection, requestMyClockRecord,
  requestMyOvertime, createPlannedShift, createPlannedShifts, createTask, createTeamPlannedShift, decideLeave,
  decideTeamLeave, deleteLeave, deletePlannedShift, deleteTeamPlannedShift, getEmployee, getMyProfile, headcount,
  listApplications, listBalances, listClockRecords, listDocuments, listEmployees, listExpenses, listJobPostings,
  listLeaves, listLeaveTypes, listMyBalances, listMyClockRecords, listMyDocuments, listMyLeaves, listMyPlannedShifts,
  listMyTasks, listMyTeam, listOrgUnits, listPlannedShifts, listTeamBalances, listTeamClockRecords, listTeamLeaves,
  listTeamPlannedShifts, moveApplication, myClockStatus, requestMyLeave, setMyTaskStatus, teamWorkedTime,
  updateClockRecord, updateEmployee, workedTimeSummary,
} from '../factorial/hr.js';
import {
  balanceShape, clockRecordShape, clockRequestShape, documentShape, employeeShape, expenseShape, holidayShape, leaveShape,
  leaveTypeShape, memberShape, overtimeShape, plannedShiftShape, taskShape,
} from '../factorial/views.js';
import { checkInputPolicy, checkToolPolicy, isToolDisabled, redactInScope, runInCallScope, validatePolicyConfig } from '../factorial/policy.js';

type ToolAnnotations = typeof READ_TOOL_ANNOTATIONS | typeof WRITE_TOOL_ANNOTATIONS;

/**
 * One upstream request a tool may make: `read` or `write`, the HTTP method
 * and the path template relative to the base URL (`{name}` marks a
 * caller-supplied segment). Published in the gateway tool catalog so a host
 * can see what each tool touches; keep it in step with the handler.
 */
export interface UpstreamOperation {
  access: 'read' | 'write';
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  path: string;
}

/** A client that carries the redactor of its instance (FactorialClient does). */
export interface RedactingClient extends UpstreamClient {
  readonly redactor: SecretRedactor;
}

/**
 * One definition per tool, shared by the MCP server and the gateway entry
 * point: same input schema, same handler, same policy and audit path.
 */
export interface ToolDefinition<S extends z.ZodRawShape = z.ZodRawShape> {
  /** MCP tool name (`factorial_*`). The gateway exposes it without the prefix. */
  name: string;
  title: string;
  description: string;
  inputShape: S;
  /** Strict object built from inputShape: unknown arguments are rejected. */
  inputSchema: z.ZodObject;
  /**
   * The fixed form of the tool's answer (MCP outputSchema), when it has one: the handler maps the vendor's response
   * into exactly this shape (src/factorial/invoices.ts has the conventions for amounts and dates). Declared on the MCP
   * server's tool and in the gateway catalog; an answer that does not fit is never refused, it goes on as text only
   * (mcpToolResult). Leave it out for a tool that passes the vendor's data on as it is.
   */
  outputShape?: z.ZodRawShape;
  /** Strict object built from outputShape. */
  outputSchema?: z.ZodObject;
  annotations: ToolAnnotations;
  /** Whether the result carries upstream content (vs. server metadata). */
  returnsUpstreamContent: boolean;
  /** Short human-readable summary used by the gateway result text. */
  summary: string;
  /** Every upstream request the handler may make. */
  upstream: readonly UpstreamOperation[];
  /**
   * True when the tool can read more than its name says: anything in the
   * system, chosen by the input (a generic get-by-path, a raw query).
   * Published as `broad` in the gateway catalog, so a host that grants tools
   * per role gives it only to roles that may read everything. Default false.
   */
  broad?: boolean;
  /**
   * True for a tool bound to the person the host makes the call for (actAs): it reads or changes only that person's
   * own data in Factorial and takes no employee id. Published as `self` in the gateway catalog. Default false.
   */
  self?: boolean;
  /**
   * True for a tool bound to the person's team (their direct and time-off reports and the members of teams they lead
   * in Factorial): an employee outside it is refused before anything is sent. Published as `team` in the gateway
   * catalog. Default false.
   */
  team?: boolean;
  /**
   * A batch tool (src/batch.ts): its input has `items` with 1 to `maxItems` rows, and its answer one outcome per row.
   * `itemLogFields` names the fields of a row that a host may log per row before the call (ids and numbers, never
   * free text). Published as `batch` in the gateway catalog.
   */
  batch?: { maxItems: number; itemLogFields: readonly string[] };
  /**
   * The business functions the tool carries out against the vendor's API (src/functions.ts), published as `functions`
   * in the gateway catalog so a host can warn about segregation of duties. A read tool has `[]`. A write tool that
   * carries out none of them also has `[]`, with a comment saying so. A tool that does two (creates a supplier and sets
   * its bank details) names both.
   */
  functions: readonly FunctionId[];
  /**
   * Read-only tools (readOnlyHint) receive a client view that refuses
   * non-GET requests, so a mis-annotated tool cannot write.
   */
  handler: (client: UpstreamClient, input: z.infer<z.ZodObject<S>>) => Promise<unknown>;
}

function defineTool<S extends z.ZodRawShape>(definition: Omit<ToolDefinition<S>, 'inputSchema' | 'outputSchema'>): ToolDefinition {
  const description = definition.returnsUpstreamContent
    ? `${definition.description} ${UNTRUSTED_CONTENT_NOTE}`
    : definition.description;
  return {
    ...definition,
    description,
    inputSchema: z.strictObject(definition.inputShape),
    ...(definition.outputShape ? { outputSchema: z.strictObject(definition.outputShape) } : {}),
  } as unknown as ToolDefinition;
}

const MAX_ID_LENGTH = 200;
const idSchema = z.string().trim().min(1).max(MAX_ID_LENGTH);
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'a date as YYYY-MM-DD');
const timestampSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/, 'a time as ISO 8601 with its offset, e.g. 2026-12-14T08:00:00+01:00')
  .refine(value => !Number.isNaN(Date.parse(value)), 'a valid time');
const freeText = (max: number) => z.string().trim().min(1).max(max);
const leaveStatusInput = z.enum(['pending', 'approved', 'rejected', 'all']).optional().describe('Which leaves: waiting for a decision, approved, rejected, or all (default).');
const periodShape = {
  from: dateSchema.describe('First day of the period (YYYY-MM-DD).'),
  to: dateSchema.describe('Last day of the period (YYYY-MM-DD), at most 93 days after the first.'),
};
const locationType = z.enum(['office', 'business_trip', 'work_from_home']);
const truncated = z.boolean().describe('True when Factorial had more records than one call reads; narrow the filters.');

const newLeaveShape = {
  leaveTypeId: idSchema.describe('Leave type id (list_leave_types).'),
  startOn: dateSchema.describe('First day of the leave.'),
  finishOn: dateSchema.describe('Last day of the leave (inclusive).'),
  halfDay: z.enum(['beginning_of_day', 'end_of_day']).optional().describe('For a half day: which half.'),
  description: freeText(500).optional().describe('A short note for the approver. Never health details.'),
};

const clockRecordInput = {
  date: dateSchema.describe('The day the record belongs to.'),
  clockIn: timestampSchema.describe('Clock-in time, ISO 8601 with offset.'),
  clockOut: timestampSchema.describe('Clock-out time, ISO 8601 with offset.'),
  observations: freeText(500).optional().describe('Note on the record, e.g. why it is entered afterwards.'),
  locationType: locationType.optional(),
};

const clockChangeShape = {
  recordId: idSchema.describe('Clock record id.'),
  clockIn: timestampSchema.optional().describe('New clock-in time, ISO 8601 with offset. Give it together with clockOut: both ends change together.'),
  clockOut: timestampSchema.optional().describe('New clock-out time, ISO 8601 with offset. Give it together with clockIn.'),
  observations: freeText(500).optional().describe('Note on the correction.'),
};

const clockRequestQuery = {
  from: dateSchema.optional().describe('Requests about days from this one.'),
  to: dateSchema.optional().describe('Requests about days up to this one.'),
  pendingOnly: z.boolean().optional().describe('Only requests still waiting for a decision.'),
};

const overtimeQuery = {
  from: dateSchema.optional().describe('Overtime days from this one.'),
  to: dateSchema.optional().describe('Overtime days up to this one.'),
  status: z.enum(['pending', 'approved', 'rejected']).optional(),
};

const holidayPeriod = {
  from: dateSchema.describe('First day (YYYY-MM-DD).'),
  to: dateSchema.describe('Last day (YYYY-MM-DD).'),
};

const plannedShiftRow = z.strictObject({
  employeeId: idSchema.describe('Employee id.'),
  startAt: timestampSchema.describe('Start, ISO 8601 with offset.'),
  endAt: timestampSchema.describe('End, ISO 8601 with offset.'),
  name: freeText(120).optional().describe('Shift title, e.g. "Morning".'),
  locationId: idSchema.optional().describe('Workplace id (list_org_units).'),
  workAreaId: idSchema.optional().describe('Work area id at the workplace.'),
  notes: freeText(500).optional(),
});

const leaveList = { leaves: z.array(leaveShape), truncated };
const clockList = { records: z.array(clockRecordShape), truncated };
const plannedList = { shifts: z.array(plannedShiftShape), truncated };
const balanceList = { balances: z.array(balanceShape), truncated };
const deletedLeave = { deleted: z.literal(true), leave: leaveShape };
const deletedShift = { deleted: z.literal(true), shift: plannedShiftShape };
const workedShape = {
  from: z.string(),
  to: z.string(),
  employees: z.array(
    z.strictObject({
      employeeId: z.string(),
      employeeName: z.string().nullable(),
      trackedMinutes: z.number(),
      pendingMinutes: z.number().describe('Minutes registered but not yet approved.'),
      daysWorked: z.number(),
    }),
  ),
  truncated,
};
const teamNote =
  "The team is the person's own: employees whose manager or time-off manager they are in Factorial, and members of teams they lead. Factorial decides it; an employee outside it is refused.";
const myNote = 'Bound to the person the call is made for; it never takes an employee id.';

export const FACTORIAL_TOOLS: ToolDefinition[] = [
  // ------------------------------------------------------------------------------------------------ connection, org
  defineTool({
    name: 'factorial_check_connection',
    title: 'Check connection (Factorial)',
    description: 'Check that the connection to Factorial works and which company it belongs to.',
    inputShape: {},
    outputShape: {
      connected: z.literal(true),
      companyId: z.string().nullable(),
      companyName: z.string().nullable(),
      tokenKind: z.enum(['company', 'user']),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Checked the connection.',
    upstream: [{ access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` }],
    functions: [],
    handler: async client => checkConnection(client),
  }),
  defineTool({
    name: 'factorial_list_org_units',
    title: 'List workplaces, legal entities and teams (Factorial)',
    description: "The company's structure: workplaces, legal entities and teams with member counts. No person is named in it.",
    inputShape: {},
    outputShape: {
      locations: z.array(z.strictObject({ id: z.string(), name: z.string().nullable(), city: z.string().nullable(), country: z.string().nullable(), timezone: z.string().nullable(), main: z.boolean().nullable() })),
      legalEntities: z.array(z.strictObject({ id: z.string(), legalName: z.string().nullable(), country: z.string().nullable(), currency: z.string().nullable() })),
      teams: z.array(z.strictObject({ id: z.string(), name: z.string().nullable(), parentTeamId: z.string().nullable(), memberCount: z.number() })),
      truncated,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed the organisation.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/locations/locations` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/companies/legal_entities` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/teams/teams` },
    ],
    functions: [],
    handler: async client => listOrgUnits(client),
  }),
  defineTool({
    name: 'factorial_list_leave_types',
    title: 'List leave types (Factorial)',
    description: 'The leave types of the company (holiday, sick leave and others) with their ids, for requesting or registering leave.',
    inputShape: { activeOnly: z.boolean().optional().describe('Only leave types in use (default true).') },
    outputShape: { leaveTypes: z.array(leaveTypeShape), truncated },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed leave types.',
    upstream: [{ access: 'read', method: 'GET', path: `${API_PREFIX}/timeoff/leave_types` }],
    functions: [],
    handler: async (client, input) => listLeaveTypes(client, input),
  }),
  // ------------------------------------------------------------------------------------------------------ overview
  defineTool({
    name: 'factorial_headcount',
    title: 'Head count (Factorial)',
    description: 'How many active employees the company has, joined in the last 30 days and leaving, per workplace, legal entity and team. Counts only, no names.',
    inputShape: {},
    outputShape: {
      activeEmployees: z.number(),
      joinedLast30Days: z.number(),
      leaving: z.number(),
      byLocation: z.array(z.strictObject({ id: z.string().nullable(), name: z.string().nullable(), count: z.number() })),
      byLegalEntity: z.array(z.strictObject({ id: z.string().nullable(), name: z.string().nullable(), count: z.number() })),
      byTeam: z.array(z.strictObject({ id: z.string(), name: z.string().nullable(), count: z.number() })),
      truncated,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Counted employees.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/locations/locations` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/companies/legal_entities` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/teams/teams` },
    ],
    functions: [],
    handler: async client => headcount(client),
  }),
  defineTool({
    name: 'factorial_absence_summary',
    title: 'Absence summary (Factorial)',
    description:
      'Absence in a period without names or leave types, of the leave types that are not worked time: approved and pending leaves, how many people were away, and the working days the approved leaves cover within the period (Monday to Friday less the company holidays in Factorial, a half day as 0.5; not each employee\'s own work calendar). When fewer than 3 people were away, the counts are null so no one can be singled out. At most 400 days.',
    inputShape: {
      from: dateSchema.describe('First day of the period (YYYY-MM-DD).'),
      to: dateSchema.describe('Last day of the period (YYYY-MM-DD), at most 400 days after the first.'),
    },
    outputShape: {
      from: z.string(),
      to: z.string(),
      approvedLeaves: z.number().nullable(),
      pendingLeaves: z.number().nullable(),
      peopleWithLeave: z.number().nullable(),
      workingDaysAbsent: z.number().nullable(),
      holidaysSubtracted: z.number().describe('Company holidays in the period that were not counted.'),
      truncated,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Summarised absence.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/timeoff/leaves` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/holidays/company_holidays` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
    ],
    functions: [],
    handler: async (client, input) => absenceSummary(client, input),
  }),
  // ----------------------------------------------------------------------------------------------------- employees
  defineTool({
    name: 'factorial_list_employees',
    title: 'List employees (Factorial)',
    description:
      'Employees with work email, manager, workplace, legal entity, employee number and dates. Never identity documents, social security number, bank account, home address, birthday or personal contacts.',
    inputShape: {
      name: freeText(100).optional().describe('Part of the name.'),
      locationId: idSchema.optional().describe('Only this workplace.'),
      teamId: idSchema.optional().describe('Only this team.'),
      includeTerminated: z.boolean().optional().describe('Also employees who have left (default false).'),
    },
    outputShape: { employees: z.array(employeeShape), truncated },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed employees.',
    upstream: [{ access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` }, { access: 'read', method: 'GET', path: `${API_PREFIX}/locations/locations` }],
    functions: [],
    handler: async (client, input) => listEmployees(client, input),
  }),
  defineTool({
    name: 'factorial_get_employee',
    title: 'Get employee (Factorial)',
    description: 'One employee with work details, as in list_employees.',
    inputShape: { employeeId: idSchema.describe('Employee id.') },
    outputShape: employeeShape.shape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched employee.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees/{employeeId}` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/locations/locations` },
    ],
    functions: [],
    handler: async (client, input) => getEmployee(client, input),
  }),
  defineTool({
    name: 'factorial_update_employee',
    title: 'Update employee work details (Factorial)',
    description:
      "Change an employee's name, preferred name, workplace, employee number or phone number. The manager and time-off approver decide who sees and approves whose data, so they are permissions and cannot be changed here. Bank account, identity documents, social security number, address and personal details cannot be changed here either.",
    inputShape: {
      employeeId: idSchema.describe('Employee id.'),
      firstName: freeText(100).optional(),
      lastName: freeText(100).optional(),
      preferredName: freeText(100).optional(),
      locationId: idSchema.optional().describe('Workplace id (list_org_units).'),
      employeeNumber: freeText(100).optional().describe("The company's own identifier for the employee."),
      phoneNumber: freeText(40).optional(),
    },
    outputShape: employeeShape.shape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated employee.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees/{employeeId}` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'write', method: 'PUT', path: `${API_PREFIX}/employees/employees/{employeeId}` },
    ],
    // Work details only: none of the business functions (no pay, bank details or roles).
    functions: [],
    handler: async (client, input) => updateEmployee(client, input),
  }),
  defineTool({
    name: 'factorial_get_my_profile',
    self: true,
    title: 'My profile (Factorial)',
    description: `The person's own employee record and manager. ${myNote}`,
    inputShape: {},
    outputShape: { ...employeeShape.shape, managerName: z.string().nullable() },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched my profile.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/locations/locations` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees/{employeeId}` },
    ],
    functions: [],
    handler: async client => getMyProfile(client),
  }),
  defineTool({
    name: 'factorial_list_my_team',
    team: true,
    title: 'My team (Factorial)',
    description: `The people in the person's team, with work email and workplace. ${teamNote}`,
    inputShape: {},
    outputShape: { members: z.array(memberShape), truncated },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed my team.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/teams/teams` },
    ],
    functions: [],
    handler: async client => listMyTeam(client),
  }),
  // --------------------------------------------------------------------------------------------------------- leaves
  defineTool({
    name: 'factorial_list_leaves',
    title: 'List leaves (Factorial)',
    description:
      'Leaves (time off) of all employees or one, in a period, with type, days and status. Without the employee\'s description or reason, which can be health data.',
    inputShape: {
      employeeId: idSchema.optional().describe('Only this employee.'),
      from: dateSchema.optional().describe('Leaves not finished before this day.'),
      to: dateSchema.optional().describe('Leaves begun by this day.'),
      status: leaveStatusInput,
    },
    outputShape: leaveList,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed leaves.',
    upstream: [{ access: 'read', method: 'GET', path: `${API_PREFIX}/timeoff/leaves` }],
    functions: [],
    handler: async (client, input) => listLeaves(client, input),
  }),
  defineTool({
    name: 'factorial_list_my_leaves',
    self: true,
    title: 'My leaves (Factorial)',
    description: `The person's own leaves with status. ${myNote}`,
    inputShape: {
      from: dateSchema.optional().describe('Leaves not finished before this day.'),
      to: dateSchema.optional().describe('Leaves begun by this day.'),
      status: leaveStatusInput,
    },
    outputShape: leaveList,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed my leaves.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/timeoff/leaves` },
    ],
    functions: [],
    handler: async (client, input) => listMyLeaves(client, input),
  }),
  defineTool({
    name: 'factorial_list_team_leaves',
    team: true,
    title: "My team's leaves (Factorial)",
    description: `Leaves of the person's team, e.g. those waiting for a decision. ${teamNote}`,
    inputShape: {
      employeeId: idSchema.optional().describe('Only this team member.'),
      from: dateSchema.optional(),
      to: dateSchema.optional(),
      status: leaveStatusInput,
    },
    outputShape: leaveList,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: "Listed my team's leaves.",
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/teams/teams` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/timeoff/leaves` },
    ],
    functions: [],
    handler: async (client, input) => listTeamLeaves(client, input),
  }),
  defineTool({
    name: 'factorial_create_leave',
    title: 'Register leave for an employee (Factorial)',
    description: "Register a leave for an employee. Factorial's own time-off rules apply, as when it is entered there.",
    inputShape: { employeeId: idSchema.describe('Employee id.'), ...newLeaveShape },
    outputShape: leaveShape.shape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Registered leave.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees/{employeeId}` },
      { access: 'write', method: 'POST', path: `${API_PREFIX}/timeoff/leaves` },
    ],
    // Time off: none of the business functions.
    functions: [],
    handler: async (client, input) => createLeave(client, input),
  }),
  defineTool({
    name: 'factorial_request_my_leave',
    self: true,
    title: 'Request my leave (Factorial)',
    description: `Request time off for the person, which their approver decides on in Factorial. ${myNote}`,
    inputShape: newLeaveShape,
    outputShape: leaveShape.shape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Requested leave.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'write', method: 'POST', path: `${API_PREFIX}/timeoff/leaves` },
    ],
    // Time off: none of the business functions.
    functions: [],
    handler: async (client, input) => requestMyLeave(client, input),
  }),
  defineTool({
    name: 'factorial_cancel_my_leave',
    self: true,
    title: 'Cancel my leave request (Factorial)',
    description: `Delete one of the person's own leave requests that is still waiting for a decision and has not begun; checked right before. ${myNote}`,
    inputShape: { leaveId: idSchema.describe('Leave id.') },
    outputShape: deletedLeave,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Cancelled my leave request.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/timeoff/leaves/{leaveId}` },
      { access: 'write', method: 'DELETE', path: `${API_PREFIX}/timeoff/leaves/{leaveId}` },
    ],
    // Deletes a request that has had no effect: none of the business functions.
    functions: [],
    handler: async (client, input) => cancelMyLeave(client, input),
  }),
  defineTool({
    name: 'factorial_delete_leave',
    title: 'Delete a pending leave (Factorial)',
    description: 'Delete a leave that is still waiting for a decision and has not begun; checked right before. A decided leave is cancelled in Factorial.',
    inputShape: { leaveId: idSchema.describe('Leave id.') },
    outputShape: deletedLeave,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Deleted leave.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees/{employeeId}` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/timeoff/leaves/{leaveId}` },
      { access: 'write', method: 'DELETE', path: `${API_PREFIX}/timeoff/leaves/{leaveId}` },
    ],
    // Deletes a request that has had no effect: none of the business functions.
    functions: [],
    handler: async (client, input) => deleteLeave(client, input),
  }),
  ...(['approve', 'reject'] as const).flatMap(decision => {
    const verb = decision === 'approve' ? 'Approve' : 'Reject';
    return [
      defineTool({
        name: `factorial_${decision}_leave`,
        title: `${verb} a leave (Factorial)`,
        description: `${verb} a leave that is waiting for a decision, for any employee but the person the call is made for.`,
        inputShape: { leaveId: idSchema.describe('Leave id.') },
        outputShape: leaveShape.shape,
        annotations: WRITE_TOOL_ANNOTATIONS,
        returnsUpstreamContent: true,
        summary: `${verb === 'Approve' ? 'Approved' : 'Rejected'} leave.`,
        upstream: [
          { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
          { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
          { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees/{employeeId}` },
          { access: 'read', method: 'GET', path: `${API_PREFIX}/timeoff/leaves/{leaveId}` },
          { access: 'write', method: 'POST', path: `${API_PREFIX}/timeoff/leaves/${decision}` },
        ],
        // Time off: none of the business functions.
        functions: [],
        handler: async (client, input) => decideLeave(client, input as { leaveId: string }, decision),
      }),
      defineTool({
        name: `factorial_${decision}_team_leave`,
        team: true,
        title: `${verb} a team member's leave (Factorial)`,
        description: `${verb} a leave of someone in the person's team that is waiting for a decision. Never the person's own. ${teamNote}`,
        inputShape: { leaveId: idSchema.describe('Leave id.') },
        outputShape: leaveShape.shape,
        annotations: WRITE_TOOL_ANNOTATIONS,
        returnsUpstreamContent: true,
        summary: `${verb === 'Approve' ? 'Approved' : 'Rejected'} team leave.`,
        upstream: [
          { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
          { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
          { access: 'read', method: 'GET', path: `${API_PREFIX}/teams/teams` },
          { access: 'read', method: 'GET', path: `${API_PREFIX}/timeoff/leaves/{leaveId}` },
          { access: 'write', method: 'POST', path: `${API_PREFIX}/timeoff/leaves/${decision}` },
        ],
        // Time off: none of the business functions.
        functions: [],
        handler: async (client, input) => decideTeamLeave(client, input as { leaveId: string }, decision),
      }),
    ];
  }),
  // ----------------------------------------------------------------------------------------------------- balances
  defineTool({
    name: 'factorial_list_balances',
    title: 'Time-off balances (Factorial)',
    description: 'Holiday and time off in lieu balances for all employees or one: unit (days or hours), the period they belong to, total, used, available, carried over and when it expires, and what is approved for later. Other balances, such as sick leave, can be health data and are left out.',
    inputShape: {
      employeeId: idSchema.optional().describe('Only this employee.'),
      referenceDate: dateSchema.optional().describe('Balance as of this day (default today).'),
    },
    outputShape: balanceList,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed balances.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/timeoff/allowance_stats` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/timeoff/allowances` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/timeoff/leave_types` },
    ],
    functions: [],
    handler: async (client, input) => listBalances(client, input),
  }),
  defineTool({
    name: 'factorial_list_my_balances',
    self: true,
    title: 'My time-off balance (Factorial)',
    description: `The person's own holiday and time-off balances. ${myNote}`,
    inputShape: { referenceDate: dateSchema.optional().describe('Balance as of this day (default today).') },
    outputShape: balanceList,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed my balances.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/timeoff/allowance_stats` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/timeoff/allowances` },
    ],
    functions: [],
    handler: async (client, input) => listMyBalances(client, input),
  }),
  defineTool({
    name: 'factorial_list_team_balances',
    team: true,
    title: "My team's time-off balances (Factorial)",
    description: `Holiday and time off in lieu balances of the person's team; other balances, such as sick leave, can be health data and are left out. ${teamNote}`,
    inputShape: { referenceDate: dateSchema.optional().describe('Balance as of this day (default today).') },
    outputShape: balanceList,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: "Listed my team's balances.",
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/teams/teams` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/timeoff/allowance_stats` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/timeoff/allowances` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/timeoff/leave_types` },
    ],
    functions: [],
    handler: async (client, input) => listTeamBalances(client, input),
  }),
  // ------------------------------------------------------------------------------------- clock records (attendance)
  defineTool({
    name: 'factorial_list_clock_records',
    title: 'Clock records (Factorial)',
    description: "Clock-in and clock-out records (the time register) of all employees or one in a period, without location data.",
    inputShape: { ...periodShape, employeeId: idSchema.optional().describe('Only this employee.') },
    outputShape: clockList,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed clock records.',
    upstream: [{ access: 'read', method: 'GET', path: `${API_PREFIX}/attendance/shifts` }, { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` }],
    functions: [],
    handler: async (client, input) => listClockRecords(client, input),
  }),
  defineTool({
    name: 'factorial_list_my_clock_records',
    self: true,
    title: 'My clock records (Factorial)',
    description: `The person's own clock-in and clock-out records in a period. ${myNote}`,
    inputShape: periodShape,
    outputShape: clockList,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed my clock records.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/attendance/shifts` },
    ],
    functions: [],
    handler: async (client, input) => listMyClockRecords(client, input),
  }),
  defineTool({
    name: 'factorial_list_team_clock_records',
    team: true,
    title: "My team's clock records (Factorial)",
    description: `Clock records of the person's team in a period. ${teamNote}`,
    inputShape: { ...periodShape, employeeId: idSchema.optional().describe('Only this team member.') },
    outputShape: clockList,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: "Listed my team's clock records.",
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/teams/teams` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/attendance/shifts` },
    ],
    functions: [],
    handler: async (client, input) => listTeamClockRecords(client, input),
  }),
  defineTool({
    name: 'factorial_worked_time_summary',
    title: 'Worked time per employee (Factorial)',
    description: "Worked minutes per employee in a period, from Factorial's own count: approved and pending minutes and days worked. For payroll and the time register.",
    inputShape: { ...periodShape, employeeId: idSchema.optional().describe('Only this employee.') },
    outputShape: workedShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Summarised worked time.',
    upstream: [{ access: 'read', method: 'GET', path: `${API_PREFIX}/attendance/worked_times` }, { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` }],
    functions: [],
    handler: async (client, input) => workedTimeSummary(client, input),
  }),
  defineTool({
    name: 'factorial_team_worked_time',
    team: true,
    title: "My team's worked time (Factorial)",
    description: `Worked minutes per person in the team in a period. ${teamNote}`,
    inputShape: periodShape,
    outputShape: workedShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: "Summarised my team's worked time.",
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/teams/teams` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/attendance/worked_times` },
    ],
    functions: [],
    handler: async (client, input) => teamWorkedTime(client, input),
  }),
  defineTool({
    name: 'factorial_my_clock_status',
    self: true,
    title: 'Am I clocked in? (Factorial)',
    description: `Whether the person is clocked in right now. ${myNote}`,
    inputShape: {},
    outputShape: { clockedIn: z.boolean(), openRecords: z.array(clockRecordShape) },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Checked my clock status.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/attendance/open_shifts` },
    ],
    functions: [],
    handler: async client => myClockStatus(client),
  }),
  ...(['in', 'out'] as const).map(direction =>
    defineTool({
      name: `factorial_clock_${direction}`,
      self: true,
      title: `Clock me ${direction} (Factorial)`,
      description: `Clock the person ${direction} now, as in the Factorial app. ${myNote}`,
      inputShape:
        direction === 'in'
          ? { locationType: locationType.optional().describe('Where the person works today.'), observations: freeText(500).optional() }
          : { observations: freeText(500).optional() },
      outputShape: clockRecordShape.shape,
      annotations: WRITE_TOOL_ANNOTATIONS,
      returnsUpstreamContent: true,
      summary: `Clocked ${direction}.`,
      upstream: [
        { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
        { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
        { access: 'write', method: 'POST', path: `${API_PREFIX}/attendance/shifts/clock_${direction}` },
      ],
      // The time register: none of the business functions.
      functions: [],
      handler: async (client, input) => clockMe(client, input as { locationType?: 'office' }, direction),
    }),
  ),
  defineTool({
    name: 'factorial_create_clock_record',
    title: 'Add a clock record for an employee (Factorial)',
    description: "Add a worked period to an employee's time register afterwards, e.g. a forgotten clock-in. Factorial's own rules for closed periods apply. Never the person's own: they ask with request_my_clock_record.",
    inputShape: { employeeId: idSchema.describe('Employee id.'), ...clockRecordInput },
    outputShape: clockRecordShape.shape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Added clock record.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees/{employeeId}` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'write', method: 'POST', path: `${API_PREFIX}/attendance/shifts` },
    ],
    // The time register: none of the business functions.
    functions: [],
    handler: async (client, input) => createClockRecord(client, input),
  }),
  defineTool({
    name: 'factorial_update_clock_record',
    title: 'Correct a clock record (Factorial)',
    description: "Correct the times or note of a clock record. Factorial keeps the record's history and its rules for closed periods apply. Never the person's own: they ask with request_my_clock_correction.",
    inputShape: clockChangeShape,
    outputShape: clockRecordShape.shape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Corrected clock record.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees/{employeeId}` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/attendance/shifts/{recordId}` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'write', method: 'PUT', path: `${API_PREFIX}/attendance/shifts/{recordId}` },
    ],
    // The time register: none of the business functions.
    functions: [],
    handler: async (client, input) => updateClockRecord(client, input),
  }),
  defineTool({
    name: 'factorial_request_my_clock_record',
    self: true,
    title: 'Ask to add my clock record (Factorial)',
    description: `Ask to add a worked period to the person's own time register afterwards, e.g. a forgotten clock-in. It goes as a request their approver decides on in Factorial; the register is not changed until then. ${myNote}`,
    inputShape: { ...clockRecordInput, reason: freeText(500).optional().describe('Why it is added afterwards.') },
    outputShape: clockRequestShape.shape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Asked to add my clock record.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'write', method: 'POST', path: `${API_PREFIX}/attendance/edit_timesheet_requests` },
    ],
    // A request about the time register: none of the business functions.
    functions: [],
    handler: async (client, input) => requestMyClockRecord(client, input),
  }),
  defineTool({
    name: 'factorial_request_my_clock_correction',
    self: true,
    title: 'Ask to correct my clock record (Factorial)',
    description: `Ask to correct the times or note of one of the person's own clock records; checked to be theirs first. It goes as a request their approver decides on in Factorial. ${myNote}`,
    inputShape: { ...clockChangeShape, reason: freeText(500).optional().describe('Why it is corrected.') },
    outputShape: clockRequestShape.shape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Asked to correct my clock record.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/attendance/shifts/{recordId}` },
      { access: 'write', method: 'POST', path: `${API_PREFIX}/attendance/edit_timesheet_requests` },
    ],
    // A request about the time register: none of the business functions.
    functions: [],
    handler: async (client, input) => requestMyClockCorrection(client, input),
  }),
  defineTool({
    name: 'factorial_list_my_clock_requests',
    self: true,
    title: 'My requests to change my clock records (Factorial)',
    description: `The person's own requests to add or correct clock records, with their status. ${myNote}`,
    inputShape: clockRequestQuery,
    outputShape: { requests: z.array(clockRequestShape), truncated },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed my clock requests.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/attendance/edit_timesheet_requests` },
    ],
    functions: [],
    handler: async (client, input) => listMyClockRequests(client, input),
  }),
  defineTool({
    name: 'factorial_list_team_clock_requests',
    team: true,
    title: "My team's requests to change clock records (Factorial)",
    description: `Requests from the person's team to add or correct clock records, e.g. those waiting for a decision. They are decided in Factorial. ${teamNote}`,
    inputShape: clockRequestQuery,
    outputShape: { requests: z.array(clockRequestShape), truncated },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: "Listed my team's clock requests.",
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/teams/teams` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/attendance/edit_timesheet_requests` },
    ],
    functions: [],
    handler: async (client, input) => listTeamClockRequests(client, input),
  }),
  // ----------------------------------------------------------------------------------------------------- overtime
  defineTool({
    name: 'factorial_list_overtime_requests',
    title: 'Overtime requests (Factorial)',
    description: 'Overtime requests of all employees or one, with day, hours and status.',
    inputShape: { ...overtimeQuery, employeeId: idSchema.optional().describe('Only this employee.') },
    outputShape: { requests: z.array(overtimeShape), truncated },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed overtime requests.',
    upstream: [{ access: 'read', method: 'GET', path: `${API_PREFIX}/attendance/overtime_requests` }, { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` }],
    functions: [],
    handler: async (client, input) => listOvertimeRequests(client, input),
  }),
  defineTool({
    name: 'factorial_list_team_overtime_requests',
    team: true,
    title: "My team's overtime requests (Factorial)",
    description: `Overtime requests of the person's team, e.g. those waiting for a decision. ${teamNote}`,
    inputShape: overtimeQuery,
    outputShape: { requests: z.array(overtimeShape), truncated },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: "Listed my team's overtime requests.",
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/teams/teams` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/attendance/overtime_requests` },
    ],
    functions: [],
    handler: async (client, input) => listTeamOvertimeRequests(client, input),
  }),
  ...(['approve', 'reject'] as const).flatMap(decision => {
    const verb = decision === 'approve' ? 'Approve' : 'Reject';
    const done = decision === 'approve' ? 'Approved' : 'Rejected';
    const reason = decision === 'approve'
      ? { reason: freeText(500).optional().describe('A note for the employee.') }
      : { reason: freeText(500).describe('Why it is rejected; Factorial asks for it.') };
    return [
      defineTool({
        name: `factorial_${decision}_overtime_request`,
        title: `${verb} an overtime request (Factorial)`,
        description: `${verb} an overtime request that is waiting for a decision, for any employee but the person the call is made for.`,
        inputShape: { requestId: idSchema.describe('Overtime request id.'), ...reason },
        outputShape: overtimeShape.shape,
        annotations: WRITE_TOOL_ANNOTATIONS,
        returnsUpstreamContent: true,
        summary: `${done} overtime request.`,
        upstream: [
          { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
          { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
          { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees/{employeeId}` },
          { access: 'read', method: 'GET', path: `${API_PREFIX}/attendance/overtime_requests/{requestId}` },
          { access: 'write', method: 'POST', path: `${API_PREFIX}/attendance/overtime_requests/${decision}` },
        ],
        // Overtime is decided here, not paid: payroll is not touched (none of the business functions).
        functions: [],
        handler: async (client, input) => decideOvertime(client, input as { requestId: string; reason?: string }, decision),
      }),
      defineTool({
        name: `factorial_${decision}_team_overtime_request`,
        team: true,
        title: `${verb} a team member's overtime request (Factorial)`,
        description: `${verb} an overtime request of someone in the person's team that is waiting for a decision. Never the person's own. ${teamNote}`,
        inputShape: { requestId: idSchema.describe('Overtime request id.'), ...reason },
        outputShape: overtimeShape.shape,
        annotations: WRITE_TOOL_ANNOTATIONS,
        returnsUpstreamContent: true,
        summary: `${done} team overtime request.`,
        upstream: [
          { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
          { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
          { access: 'read', method: 'GET', path: `${API_PREFIX}/teams/teams` },
          { access: 'read', method: 'GET', path: `${API_PREFIX}/attendance/overtime_requests/{requestId}` },
          { access: 'write', method: 'POST', path: `${API_PREFIX}/attendance/overtime_requests/${decision}` },
        ],
        // Overtime is decided here, not paid: payroll is not touched (none of the business functions).
        functions: [],
        handler: async (client, input) => decideTeamOvertime(client, input as { requestId: string; reason?: string }, decision),
      }),
    ];
  }),
  defineTool({
    name: 'factorial_request_my_overtime',
    self: true,
    title: 'Ask for my overtime (Factorial)',
    description: `Register overtime the person worked or will work, as a request their approver decides on in Factorial. ${myNote}`,
    inputShape: {
      date: dateSchema.describe('The day of the overtime.'),
      hours: z.string().regex(/^\d{1,2}(\.\d{1,2})?$/, 'hours as a decimal, e.g. 1.5').describe('Hours of overtime, e.g. "1.5".'),
      description: freeText(500).optional(),
    },
    outputShape: overtimeShape.shape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Asked for my overtime.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'write', method: 'POST', path: `${API_PREFIX}/attendance/overtime_requests` },
    ],
    // A request about time worked: none of the business functions.
    functions: [],
    handler: async (client, input) => requestMyOvertime(client, input),
  }),
  // ----------------------------------------------------------------------------------------------------- holidays
  defineTool({
    name: 'factorial_list_holidays',
    title: 'Company holidays (Factorial)',
    description: 'The company holidays in Factorial in a period, for all workplaces or one (Spain and Portugal have regional and local holidays per workplace). At most 400 days.',
    inputShape: { ...holidayPeriod, locationId: idSchema.optional().describe('Only this workplace.') },
    outputShape: { holidays: z.array(holidayShape), truncated },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed holidays.',
    upstream: [{ access: 'read', method: 'GET', path: `${API_PREFIX}/holidays/company_holidays` }, { access: 'read', method: 'GET', path: `${API_PREFIX}/locations/locations` }],
    functions: [],
    handler: async (client, input) => listHolidays(client, input),
  }),
  defineTool({
    name: 'factorial_list_my_holidays',
    self: true,
    title: 'My holidays (Factorial)',
    description: `The company holidays at the person's own workplace in a period. At most 400 days. ${myNote}`,
    inputShape: holidayPeriod,
    outputShape: { holidays: z.array(holidayShape), truncated },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed my holidays.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/holidays/company_holidays` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/locations/locations` },
    ],
    functions: [],
    handler: async (client, input) => listMyHolidays(client, input),
  }),
  // --------------------------------------------------------------------------------------- planned shifts (rota)
  defineTool({
    name: 'factorial_list_planned_shifts',
    title: 'Planned shifts (Factorial)',
    description: 'The shift plan (rota) in a period, for all employees, one employee or one workplace.',
    inputShape: {
      ...periodShape,
      employeeId: idSchema.optional().describe('Only this employee.'),
      locationId: idSchema.optional().describe('Only this workplace.'),
    },
    outputShape: plannedList,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed planned shifts.',
    upstream: [{ access: 'read', method: 'GET', path: `${API_PREFIX}/shift_management/shifts` }, { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` }],
    functions: [],
    handler: async (client, input) => listPlannedShifts(client, input),
  }),
  defineTool({
    name: 'factorial_list_my_planned_shifts',
    self: true,
    title: 'My planned shifts (Factorial)',
    description: `The person's own planned shifts in a period. ${myNote}`,
    inputShape: periodShape,
    outputShape: plannedList,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed my planned shifts.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/shift_management/shifts` },
    ],
    functions: [],
    handler: async (client, input) => listMyPlannedShifts(client, input),
  }),
  defineTool({
    name: 'factorial_list_team_planned_shifts',
    team: true,
    title: "My team's planned shifts (Factorial)",
    description: `The shift plan of the person's team in a period. ${teamNote}`,
    inputShape: periodShape,
    outputShape: plannedList,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: "Listed my team's planned shifts.",
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/teams/teams` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/shift_management/shifts` },
    ],
    functions: [],
    handler: async (client, input) => listTeamPlannedShifts(client, input),
  }),
  defineTool({
    name: 'factorial_create_planned_shift',
    title: 'Plan a shift (Factorial)',
    description: 'Put a shift in the plan for an employee. It starts as a draft in Factorial until the plan is published there.',
    inputShape: plannedShiftRow.shape,
    outputShape: plannedShiftShape.shape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Planned shift.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees/{employeeId}` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'write', method: 'POST', path: `${API_PREFIX}/shift_management/shifts` },
    ],
    // The rota: none of the business functions.
    functions: [],
    handler: async (client, input) => createPlannedShift(client, input),
  }),
  defineTool({
    name: 'factorial_create_planned_shifts',
    title: 'Plan many shifts (Factorial)',
    description:
      'Put up to 200 shifts in the plan in one call, e.g. a week for a team. Every row is checked before anything is sent; the answer has one outcome per row (ok, failed with the reason, or unknown: may have been created). Repeat only rows that failed.',
    inputShape: { items: batchItems(plannedShiftRow) },
    outputShape: batchOutputShape(),
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Planned shifts.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees/{employeeId}` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'write', method: 'POST', path: `${API_PREFIX}/shift_management/shifts` },
    ],
    batch: { maxItems: 200, itemLogFields: ['employeeId', 'startAt', 'endAt', 'locationId'] },
    // The rota: none of the business functions.
    functions: [],
    handler: async (client, input) => createPlannedShifts(client, input),
  }),
  defineTool({
    name: 'factorial_create_team_planned_shift',
    team: true,
    title: 'Plan a shift for my team (Factorial)',
    description: `Put a shift in the plan for someone in the person's team. ${teamNote}`,
    inputShape: plannedShiftRow.shape,
    outputShape: plannedShiftShape.shape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Planned team shift.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/teams/teams` },
      { access: 'write', method: 'POST', path: `${API_PREFIX}/shift_management/shifts` },
    ],
    // The rota: none of the business functions.
    functions: [],
    handler: async (client, input) => createTeamPlannedShift(client, input),
  }),
  defineTool({
    name: 'factorial_delete_planned_shift',
    title: 'Remove a planned shift (Factorial)',
    description: 'Remove a planned shift that is still a draft and has not begun; checked right before. A published shift is changed in Factorial.',
    inputShape: { shiftId: idSchema.describe('Planned shift id.') },
    outputShape: deletedShift,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Removed planned shift.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees/{employeeId}` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/shift_management/shifts/{shiftId}` },
      { access: 'write', method: 'DELETE', path: `${API_PREFIX}/shift_management/shifts/{shiftId}` },
    ],
    // The rota: none of the business functions.
    functions: [],
    handler: async (client, input) => deletePlannedShift(client, input),
  }),
  defineTool({
    name: 'factorial_delete_team_planned_shift',
    team: true,
    title: "Remove a planned shift in my team (Factorial)",
    description: `Remove a planned shift of someone in the person's team that is still a draft and has not begun; checked right before. A published shift is changed in Factorial. ${teamNote}`,
    inputShape: { shiftId: idSchema.describe('Planned shift id.') },
    outputShape: deletedShift,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Removed team planned shift.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/teams/teams` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/shift_management/shifts/{shiftId}` },
      { access: 'write', method: 'DELETE', path: `${API_PREFIX}/shift_management/shifts/{shiftId}` },
    ],
    // The rota: none of the business functions.
    functions: [],
    handler: async (client, input) => deleteTeamPlannedShift(client, input),
  }),
  // ------------------------------------------------------------------------------------------- documents and tasks
  defineTool({
    name: 'factorial_list_documents',
    title: 'Documents (Factorial)',
    description: 'Documents in Factorial (contracts, payslips, certificates) by name, employee and folder, with signature status and who is asked to sign. The files themselves are opened in Factorial.',
    inputShape: {
      employeeId: idSchema.optional().describe("Only this employee's documents."),
      folderId: idSchema.optional().describe('Only this folder.'),
      signatureStatus: z
        .enum(['pending', 'partially_signed', 'declined', 'completed', 'bounced_email', 'cancelled', 'error', 'expired'])
        .optional()
        .describe('Only documents with this signature status, e.g. pending to find who has not signed yet.'),
    },
    outputShape: { documents: z.array(documentShape), truncated },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed documents.',
    upstream: [{ access: 'read', method: 'GET', path: `${API_PREFIX}/documents/documents` }, { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` }],
    functions: [],
    handler: async (client, input) => listDocuments(client, input),
  }),
  defineTool({
    name: 'factorial_list_my_documents',
    self: true,
    title: 'My documents (Factorial)',
    description: `The person's own documents (payslips, contract, certificates) by name and date. ${myNote}`,
    inputShape: {},
    outputShape: { documents: z.array(documentShape), truncated },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed my documents.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/documents/documents` },
    ],
    functions: [],
    handler: async client => listMyDocuments(client),
  }),
  defineTool({
    name: 'factorial_list_my_tasks',
    self: true,
    title: 'My tasks (Factorial)',
    description: `Tasks assigned to the person, e.g. onboarding steps. ${myNote}`,
    inputShape: { status: z.enum(['todo', 'in_progress', 'done', 'discarded']).optional() },
    outputShape: { tasks: z.array(taskShape), truncated },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed my tasks.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/tasks/tasks` },
    ],
    functions: [],
    handler: async (client, input) => listMyTasks(client, input),
  }),
  defineTool({
    name: 'factorial_create_my_task',
    self: true,
    title: 'Add a task for me (Factorial)',
    description: `Add a task assigned to the person. ${myNote}`,
    inputShape: { name: freeText(200), content: freeText(2000).optional(), dueOn: dateSchema.optional() },
    outputShape: taskShape.shape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Added my task.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'write', method: 'POST', path: `${API_PREFIX}/tasks/tasks` },
    ],
    // A task: none of the business functions.
    functions: [],
    handler: async (client, input) => createMyTask(client, input),
  }),
  defineTool({
    name: 'factorial_set_my_task_status',
    self: true,
    title: 'Mark my task (Factorial)',
    description: `Mark a task assigned to the person as to do, in progress or done; checked to be theirs first. ${myNote}`,
    inputShape: { taskId: idSchema.describe('Task id.'), status: z.enum(['todo', 'in_progress', 'done']) },
    outputShape: taskShape.shape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated my task.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/api_public/credentials` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/tasks/tasks/{taskId}` },
      { access: 'write', method: 'PUT', path: `${API_PREFIX}/tasks/tasks/{taskId}` },
    ],
    // A task: none of the business functions.
    functions: [],
    handler: async (client, input) => setMyTaskStatus(client, input),
  }),
  defineTool({
    name: 'factorial_create_task',
    title: 'Add a task (Factorial)',
    description: 'Add a task for one or more employees, e.g. an onboarding step.',
    inputShape: {
      name: freeText(200),
      content: freeText(2000).optional(),
      dueOn: dateSchema.optional(),
      assigneeIds: z.array(idSchema).min(1).max(50).describe('Employee ids to assign.'),
    },
    outputShape: taskShape.shape,
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Added task.',
    upstream: [{ access: 'write', method: 'POST', path: `${API_PREFIX}/tasks/tasks` }],
    // A task: none of the business functions.
    functions: [],
    handler: async (client, input) => createTask(client, input),
  }),
  // ----------------------------------------------------------------------------------------------------- expenses
  defineTool({
    name: 'factorial_list_expenses',
    title: 'Expenses (Factorial)',
    description: 'Expenses employees have registered in a period (by the day of the expense): merchant, category, amount, what is to be paid back, currency and status. Read only: approving or paying expenses is not possible here.',
    inputShape: {
      from: dateSchema.describe('First day (YYYY-MM-DD).'),
      to: dateSchema.describe('Last day (YYYY-MM-DD), at most 370 days after the first.'),
      employeeId: idSchema.optional().describe('Only this employee.'),
      status: z
        .enum(['pending', 'changes_requested', 'approved', 'paid', 'rejected', 'reversed', 'draft', 'in_payroll', 'sent_to_pay'])
        .optional()
        .describe('Only expenses in this status, e.g. pending for those waiting for review.'),
    },
    outputShape: { expenses: z.array(expenseShape), truncated },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed expenses.',
    upstream: [{ access: 'read', method: 'GET', path: `${API_PREFIX}/expenses/expenses` }, { access: 'read', method: 'GET', path: `${API_PREFIX}/employees/employees` }],
    functions: [],
    handler: async (client, input) => listExpenses(client, input),
  }),
  // --------------------------------------------------------------------------------------------------- recruiting
  defineTool({
    name: 'factorial_list_job_postings',
    title: 'Job postings (Factorial)',
    description: 'Job postings in recruitment with status, team, workplace and how many have applied.',
    inputShape: { status: freeText(40).optional().describe('Only postings with this status, e.g. published or draft.') },
    outputShape: {
      jobPostings: z.array(
        z.strictObject({
          id: z.string(),
          title: z.string().nullable(),
          status: z.string().nullable(),
          teamId: z.string().nullable(),
          locationId: z.string().nullable(),
          contractType: z.string().nullable(),
          remote: z.boolean().nullable(),
          publishedAt: z.string().nullable(),
          url: z.string().nullable(),
          applications: z.number().nullable().describe('Applications in all, summed over the posting\'s phases.'),
          activeApplications: z.number().nullable(),
        }),
      ),
      truncated,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed job postings.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/ats/job_postings` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/ats/application_phases` },
    ],
    functions: [],
    handler: async (client, input) => listJobPostings(client, input),
  }),
  defineTool({
    name: 'factorial_list_applications',
    title: 'Applications for a job (Factorial)',
    description: "Applications for one job posting with the candidate's name, the phase they are in, rating and date, and the posting's phases.",
    inputShape: {
      jobPostingId: idSchema.describe('Job posting id.'),
      phaseId: idSchema.optional().describe('Only applications in this phase.'),
    },
    outputShape: {
      phases: z.array(z.strictObject({ id: z.string(), name: z.string().nullable(), position: z.number().nullable() })),
      applications: z.array(
        z.strictObject({
          id: z.string(),
          candidateId: z.string().nullable(),
          candidateName: z.string().nullable(),
          phaseId: z.string().nullable(),
          phase: z.string().nullable(),
          qualified: z.boolean().nullable(),
          rating: z.number().nullable(),
          appliedAt: z.string().nullable(),
        }),
      ),
      truncated,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed applications.',
    upstream: [
      { access: 'read', method: 'GET', path: `${API_PREFIX}/ats/applications` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/ats/application_phases` },
      { access: 'read', method: 'GET', path: `${API_PREFIX}/ats/candidates` },
    ],
    functions: [],
    handler: async (client, input) => listApplications(client, input),
  }),
  defineTool({
    name: 'factorial_move_application',
    title: 'Move an application to a phase (Factorial)',
    description: 'Move an application to another phase of its job posting, e.g. to interview.',
    inputShape: { applicationId: idSchema.describe('Application id.'), phaseId: idSchema.describe('Phase id (list_applications).') },
    outputShape: { applicationId: z.string(), phaseId: z.string() },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Moved application.',
    upstream: [{ access: 'write', method: 'POST', path: `${API_PREFIX}/ats/applications/move_to_phase` }],
    // Recruitment: none of the business functions.
    functions: [],
    handler: async (client, input) => moveApplication(client, input),
  }),
];

/** The answer of a batch tool, as its handler returns it (src/batch.ts). */
export function asBatchOutcome(tool: ToolDefinition, data: unknown): BatchOutcome | undefined {
  if (!tool.batch || typeof data !== 'object' || data === null) return undefined;
  const outcome = data as Partial<BatchOutcome>;
  return Array.isArray(outcome.items) && typeof outcome.total === 'number' ? (outcome as BatchOutcome) : undefined;
}

export function findTool(name: string): ToolDefinition | undefined {
  return FACTORIAL_TOOLS.find(tool => tool.name === name);
}

/** Validate the tool policy environment. Cheap; runs for every server instance. */
export function validateToolConfig(): void {
  validatePolicyConfig(FACTORIAL_TOOLS.map(tool => tool.name));
}

/**
 * Startup checks for entry points (transports, gateway): tool policy plus a
 * writable audit log. The audit check is not repeated per HTTP request, so
 * read tools keep working if the log becomes unwritable later; write tools
 * then fail closed when their start record cannot be written.
 */
export function validateStartupConfig(): void {
  validateToolConfig();
  assertAuditLogWritable();
}

/** Tools enabled on this instance (FACTORIAL_DISABLED_TOOLS removes them entirely). */
export function enabledTools(): ToolDefinition[] {
  return FACTORIAL_TOOLS.filter(tool => !isToolDisabled(tool.name));
}

export function registerTools(server: McpServer, client: RedactingClient): void {
  validateToolConfig();
  for (const tool of enabledTools()) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
        annotations: tool.annotations,
      },
      async (input: Record<string, unknown>) => {
        try {
          // In a scope with this server's redactor, like a gateway call: audit records and context are redacted.
          const data = await runInCallScope({ redactor: client.redactor }, () => executeTool(tool, client, input));
          // Redacted as the gateway does (twice, as data, keys included), then copied as JSON, and the whole result
          // checked last: a result that still holds a piece of the token is withheld (Codex review, PR #5).
          const redacted = JSON.parse(JSON.stringify(redactDeep(redactDeep(data, client.redactor), client.redactor)) ?? 'null') as unknown;
          const result = mcpToolResult(tool, redacted);
          if (!leaksSecret(result, client.redactor)) return result;
          return tool.batch ? withheldBatchResult() : withheldResult();
        } catch (error) {
          // Central redaction with this instance's secrets: no error text reaches the client unredacted.
          return {
            isError: true,
            content: [{ type: 'text' as const, text: formatUnknownError(error, client.redactor) }],
          };
        }
      },
    );
  }
}

/** Optional call context supplied by an embedding host. */
export interface CallContext {
  /** Caller identity, recorded in audit events. */
  caller?: string;
  /** Request id to reuse in audit events, for correlation with the host's own log. */
  requestId?: string;
  /**
   * Gateway only: the person to act as, as the host verified them (src/act-as.ts). Never written to audit events.
   * Without it the call runs as the key's own user.
   */
  actAs?: ActAs;
}

function contextString(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  // Redacted before it is cut short: a cut key would no longer match the redactor.
  const trimmed = redactInScope(value).trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

/** Normalise a host-supplied context; malformed values are ignored. */
export function normaliseCallContext(context: unknown): { requestId: string; caller?: string } {
  const value = (context && typeof context === 'object' ? context : {}) as Record<string, unknown>;
  return {
    requestId: contextString(value.requestId, 200) ?? newRequestId(),
    caller: contextString(value.caller, 320),
  };
}

/**
 * Run one validated tool call through the instance policy and the audit
 * log. Used by both the MCP server and the gateway entry point.
 */
export async function executeTool(
  tool: ToolDefinition,
  client: RedactingClient,
  input: Record<string, unknown>,
  context?: CallContext,
): Promise<unknown> {
  const { requestId, caller } = normaliseCallContext(context);
  // A batch is audited as one call with its number of rows; the outcome per row goes in the finish record as counts.
  const rows = tool.batch && Array.isArray(input.items) ? input.items.length : undefined;
  const target = rows === undefined ? auditTarget(input) : { ...auditTarget(input), items: rows };
  const { redactor } = client;

  const policy = checkToolPolicy(tool.name, tool.annotations.readOnlyHint);
  const inputPolicy = policy.allowed ? checkInputPolicy(tool.name, input) : policy;
  if (!inputPolicy.allowed) {
    await writeAuditEvent(
      { requestId, tool: tool.name, caller, action: 'policy_denied', target, reason: inputPolicy.reason },
      { redactor },
    );
    throw new Error(inputPolicy.reason);
  }

  // Write tools fail closed: no write runs without its start record.
  await writeAuditEvent(
    { requestId, tool: tool.name, caller, action: 'start', target, reason: policy.reason },
    { required: !tool.annotations.readOnlyHint, redactor },
  );
  const startedAt = performance.now();

  try {
    const handlerClient = tool.annotations.readOnlyHint ? readOnlyClient(client, tool.name) : client;
    const result = await tool.handler(handlerClient, input as never);
    const batch = asBatchOutcome(tool, result);
    await writeAuditEvent({
      requestId,
      tool: tool.name,
      caller,
      action: 'finish',
      target: batch ? { ...target, ok: batch.ok, failed: batch.failed, unknown: batch.unknown } : target,
      status: batch && batchChangedNothing(batch) ? 'error' : 'ok',
      durationMs: Math.round(performance.now() - startedAt),
    }, { redactor });
    return result;
  } catch (error) {
    await writeAuditEvent({
      requestId,
      tool: tool.name,
      caller,
      action: 'error',
      target,
      status: 'error',
      durationMs: Math.round(performance.now() - startedAt),
      error,
    }, { redactor });
    throw error;
  }
}

const MAX_REJECTED_FIELDS = 20;
const MAX_REJECTED_FIELD_LENGTH = 64;

/** Audit a call rejected before execution (unknown tool or invalid input); field names only. */
export async function auditRejectedCall(
  toolName: string,
  input: unknown,
  reason: string,
  context?: unknown,
): Promise<void> {
  const { requestId, caller } = normaliseCallContext(context);
  const fields =
    input && typeof input === 'object' && !Array.isArray(input)
      ? Object.keys(input)
          .sort()
          .slice(0, MAX_REJECTED_FIELDS)
          .map(key => redactInScope(key).slice(0, MAX_REJECTED_FIELD_LENGTH))
      : [];
  await writeAuditEvent({
    requestId,
    tool: redactInScope(toolName).slice(0, 100),
    caller,
    action: 'rejected',
    target: { fields },
    reason: redactInScope(reason).slice(0, 200),
  });
}

/** Compact JSON (no pretty-printing): indentation only costs tokens. */
export function compactJson(data: unknown): string {
  return JSON.stringify(data ?? null);
}

/** In front of an answer that did not fit the tool's fixed form: the call went through, the data is below as text. */
export const OUTPUT_NOT_IN_FORM_NOTE =
  "The call succeeded, but the answer did not match the tool's declared output form, so it is given as text only below. Do not repeat the call.";

/**
 * The MCP result of a successful call. A tool with a fixed form returns its data as structuredContent too, after
 * checking it against the form; the JSON text stays first for clients that read only text. An answer that does not fit
 * is never refused: it goes on as text only, behind a note that the call succeeded, marked as an error for the protocol
 * only, because a client that has the form refuses a successful answer without structuredContent (and so does the
 * SDK's own server).
 */
export function mcpToolResult(tool: ToolDefinition, data: unknown) {
  const content: Array<{ type: 'text'; text: string }> = [{ type: 'text', text: compactJson(data) }];
  // A batch says first what happened to its rows (src/batch.ts). It is an error only when every row certainly failed.
  const batch = asBatchOutcome(tool, data);
  if (batch) {
    content.unshift({ type: 'text', text: batchSummary(batch) });
    if (batchChangedNothing(batch)) {
      if (tool.returnsUpstreamContent) content.push({ type: 'text', text: UNTRUSTED_RESULT_NOTE });
      return { isError: true, content };
    }
  }
  if (tool.returnsUpstreamContent) {
    content.push({ type: 'text', text: UNTRUSTED_RESULT_NOTE });
  }
  if (!tool.outputSchema) return { content };
  if (!tool.outputSchema.safeParse(data).success) {
    return { isError: true, content: [{ type: 'text' as const, text: OUTPUT_NOT_IN_FORM_NOTE }, ...content] };
  }
  return { content, structuredContent: data as Record<string, unknown> };
}
