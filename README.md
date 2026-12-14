# mcp-server-factorial

A [Model Context Protocol](https://modelcontextprotocol.io) server for [Factorial](https://factorialhr.com)'s public HR API. It lets an MCP client (Claude or any other MCP-capable assistant) do everyday HR work in Factorial: time off and its approval, the time register (clock in and out, corrections, worked time), the shift plan, employees' work details, documents, tasks, expenses and recruitment.

> This is an independent, unofficial project. It is not developed, endorsed or supported by Factorial.

- Read-only by default; writes are opt-in per instance.
- One OAuth company token per server instance. Tools for "my" and "my team's" data are bound to the person the host makes the call for (see [People and teams](#people-and-teams)).
- Every answer has a fixed form, and sensitive personal data is never part of one (see [What is deliberately not exposed](#what-is-deliberately-not-exposed)).
- Two transports: stdio for local clients, stateless streamable HTTP for containers and gateways.
- Embeddable: the `./gateway` export exposes the same tools, validation, policy and audit to a host application.

## Authentication

Factorial's public API (version `2026-10-01`, `https://api.factorialhr.com/api/2026-10-01/resources/...`) takes an OAuth 2.0 access token as `Authorization: Bearer <token>`. API keys are being phased out for integrations, so this server only takes an OAuth token.

- **A company token.** A Factorial administrator authorizes an OAuth application with `resource_owner_type=company` at `https://id.factorialhr.com/oauth/authorize`; the code is exchanged at `https://id.factorialhr.com/api/oauth/token`. The company token gives company-wide access; this server narrows it per tool (see below).
- **One hour.** The access token lives one hour. Whoever holds the refresh token renews it at the token endpoint. This server never sees the refresh token or the application's secret: the standalone server takes `FACTORIAL_ACCESS_TOKEN`, and an embedding host renews the token and creates the instance with the access it holds.
- **Only Factorial's hosts.** The token is sent only to `api.factorialhr.com` (default) and the demo environment `api.eu2.demo.factorial.dev` (and loopback for local mocks). Redirects are never followed.
- **A user token works too** for the standalone server: then the "my" tools use the token's own employee (`GET api_public/credentials`).

## Factorial's official MCP server

Factorial hosts its own MCP server at `https://mcp.factorialhr.com` (streamable HTTP, OAuth per user with dynamic client registration). It acts as the signed-in user with that user's own permissions. Its direct tools cover a small, personal set of tasks: clock in and out and check whether you are clocked in, see and create your own tasks, see your own time off and request time off, and look up a colleague by name or email. Anything broader goes through a "Factorial One" tool, which hands the question to Factorial's own AI assistant and consumes Factorial One credits on the customer's plan.

It has no tools for the HR-wide and team work that fills most of an HR person's or a team lead's day: deciding on a team's leave requests, the shift plan, the time register and worked time for payroll, balances, documents, recruitment and expenses. It also gives a host no way to decide per role what the assistant may do. A host that needs role-based, everyday HR work across the company therefore needs this server.

What we learnt from it: people ask for task-shaped actions about themselves ("clock me in", "request Friday off", "what are my tasks?"), not for resources. This server mirrors that with its "my" tools (`clock_in`, `clock_out`, `my_clock_status`, `request_my_leave`, `list_my_tasks` and the rest), each bound to the person the host makes the call for rather than to an id the assistant chooses.

## Tools

The MCP tool names have the prefix `factorial_` (the gateway catalog has them without it). "Self" tools work only on the person the call is made for; "team" tools only on that person's team.

| Tool | Kind | Purpose |
|---|---|---|
| `check_connection` | read | That the connection works, and which company it belongs to. |
| `list_org_units` | read | Workplaces, legal entities and teams with member counts, without naming anyone. |
| `list_leave_types` | read | The company's leave types. |
| `headcount` | read | Active employees, joiners and leavers, per workplace, legal entity and team. Counts only. |
| `absence_summary` | read | Leaves of non-worked types, people away and working days absent (weekdays less company holidays, half days as 0.5) in a period, without names or types; counts are null below 3 people. |
| `list_employees` | read | Employees with work details, manager's name and workplace name. |
| `get_employee` | read | One employee with work details. |
| `update_employee` | write | Change name, preferred name, workplace or employee number. Never the manager or time-off manager, and never the phone number. |
| `get_my_profile` | read, self | The person's own employee record and manager. |
| `list_my_team` | read, team | The people in the person's team. |
| `list_leaves` | read | Leaves of all employees or one, with days, status and when they were asked for; never the leave type. |
| `list_my_leaves` | read, self | The person's own leaves. |
| `list_team_leaves` | read, team | The team's leaves, e.g. those waiting for a decision. |
| `create_leave` | write | Register a leave for an employee. |
| `request_my_leave` | write, self | Request time off for the person. |
| `cancel_my_leave` | write, self | Delete the person's own pending request that has not begun. |
| `delete_leave` | write | Delete a pending leave that has not begun. |
| `approve_leave`, `reject_leave` | write | Decide on a pending leave of any employee but the person the call is made for. |
| `approve_team_leave`, `reject_team_leave` | write, team | Decide on a pending leave in the team; never the person's own. |
| `list_balances` | read | Holiday and time off in lieu balances of all employees or one: unit, period, total, used, available, carry-over and its expiry, scheduled. Never other balances, such as sick leave. |
| `list_my_balances` | read, self | The person's own balances. |
| `list_team_balances` | read, team | The team's holiday and time off in lieu balances. Never other balances, such as sick leave. |
| `list_clock_records` | read | Clock-in and clock-out records in a period, without location. |
| `list_my_clock_records` | read, self | The person's own clock records. |
| `list_team_clock_records` | read, team | The team's clock records. |
| `worked_time_summary` | read | Worked minutes (approved and pending) and days per employee in a period. |
| `team_worked_time` | read, team | The same for the team. |
| `my_clock_status` | read, self | Whether the person is clocked in. |
| `clock_in`, `clock_out` | write, self | Clock the person in or out now. |
| `create_clock_record` | write | Add a worked period for an employee afterwards. |
| `update_clock_record` | write | Correct a clock record. |
| `request_my_clock_record` | write, self | Ask to add a worked period for the person afterwards (a timesheet edit request the approver decides on). |
| `request_my_clock_correction` | write, self | Ask to correct the person's own clock record (a timesheet edit request). |
| `list_my_clock_requests` | read, self | The person's own timesheet edit requests. |
| `list_team_clock_requests` | read, team | The team's timesheet edit requests (decided in Factorial). |
| `list_overtime_requests` | read | Overtime requests of all employees or one. |
| `approve_overtime_request`, `reject_overtime_request` | write | Decide on a pending overtime request of any employee but the person. |
| `list_team_overtime_requests` | read, team | The team's overtime requests. |
| `approve_team_overtime_request`, `reject_team_overtime_request` | write, team | Decide on a pending overtime request in the team; never the person's own. |
| `request_my_overtime` | write, self | Ask for overtime for the person. |
| `list_holidays` | read | Company holidays in a period, for all workplaces or one. |
| `list_my_holidays` | read, self | Company holidays at the person's own workplace. |
| `list_planned_shifts` | read | The shift plan in a period. |
| `list_my_planned_shifts` | read, self | The person's own planned shifts. |
| `list_team_planned_shifts` | read, team | The team's planned shifts. |
| `create_planned_shift` | write | Plan a shift for an employee. |
| `create_planned_shifts` | write, batch | Plan up to 200 shifts in one call. |
| `create_team_planned_shift` | write, team | Plan a shift for someone in the team. |
| `delete_planned_shift` | write | Remove a planned shift that is still a draft and has not begun. |
| `delete_team_planned_shift` | write, team | Remove a team member's planned shift that is still a draft and has not begun. |
| `list_documents` | read | Documents by name, employee and folder, with signature status and signees; filter on signature status. |
| `list_my_documents` | read, self | The person's own documents. |
| `list_my_tasks` | read, self | Tasks assigned to the person. |
| `create_my_task` | write, self | Add a task for the person. |
| `set_my_task_status` | write, self | Mark the person's own task. |
| `create_task` | write | Add a task for one or more employees. |
| `list_expenses` | read | Expenses in a period: merchant, category, amount and reimbursable amount (from cents), currency, status; filter on status. |
| `list_job_postings` | read | Job postings in recruitment, with the number of applications. |
| `list_applications` | read | Applications for a job posting, with candidate names and phases. |
| `move_application` | write | Move an application to another phase. |

## People and teams

- **The person.** A host that has verified the person a call is made for passes `actAs: { email }` in the call context (`src/act-as.ts`). The person's employee is the one active employee in Factorial whose company communications email (`email`) is that address, compared case-insensitively, and whom Factorial says is active (`active: true`). The login email is never used: it can be a private address. The lookup must be complete: an answer cut short, no such employee, or more than one, refuses the call with `actAsRefused: 'no_user'` before anything is changed; a "self" or "team" tool never falls back to the whole company. The email is only sent to Factorial to find the employee; it is never written to the audit or put in a text of ours.
- **The team.** The person's team is every active employee whose manager or time-off manager the person is in Factorial, and every member of a team in Factorial that the person leads. It is read fresh on every call, and a team that cannot be read in full refuses the call. The manager and time-off manager fields therefore decide a team lead's reach: they are permissions, and no tool changes them. A team tool refuses an employee outside it (and the person's own leave) before anything is sent, and drops anything outside it from an answer.
- **Reads and writes.** Every request goes with the company token. Company-wide tools take an employee id from the input; "self" and "team" tools are bound by `actAs` and take no id of another person (a team tool takes only an id inside the team). Factorial's own rules (time-off policies, closed periods, approval flows) apply to every change, as when it is made in Factorial.
- **Pass `actAs` on every call.** A host should give the person on every call, also to company-wide tools: then a company-wide change about the person themselves is refused (deciding or deleting their own leave, deciding their own overtime, changing their own employee record). A person who is no employee in Factorial (an HR person outside it) may still use the company-wide tools.
- **The person's own time register.** The person's own additions and corrections go as timesheet edit requests (`attendance/edit_timesheet_requests`) that their approver decides on in Factorial, as when they ask in the app; the register itself is written directly only by HR's `create_clock_record` and `update_clock_record`. Factorial's public API documents no way to decide a timesheet edit request, so team leads see them (`list_team_clock_requests`) and decide in Factorial.
- **Checks right before a change.** A leave or overtime request is decided only while Factorial says it is pending (`approved` present and `null`, or `status: pending`); a leave is deleted only while pending and when it has a real start date after today; a planned shift is removed only when its start can be read and lies ahead; a "my" record or task is changed only when it is the person's own. Dates are checked to be real calendar dates.

## What is deliberately not exposed

- **Personal data.** Whatever the token may read, an answer never holds an employee's national identifier or identity document, social security number, bank account or SWIFT code, home address, birthday, age, gender, nationality, personal email, emergency contact, disability, or the reason or notes of a termination. A leave is given without its type, the employee's description and reason and any medical field, since those can be health data (a type such as sick leave tells it). Someone else's balance is given only for holiday (every leave type drawing on it has Factorial's holiday identifier) and time off in lieu (funded by overtime); any other, or one that cannot be told, is left out, since a balance's name and use can tell the same. Clock records are given without their geolocation.
- **Not covered in 0.1.0.** Payroll, compensations and salaries, banking, finance and procurement, contracts and contract versions, performance reviews, trainings, IT management, custom fields, webhooks and Factorial's settings.
- **Never.** No tool approves, pays or reimburses an expense, runs payroll, changes bank or identity details, terminates an employee, changes roles or permissions, or deletes a clock record.

## Quick start

Requires Node.js 22 or later and an OAuth access token for the Factorial API (see [Authentication](#authentication)).

```bash
npx mcp-server-factorial
```

Or build from source:

```bash
git clone https://github.com/borgels/mcp-server-factorial.git
cd mcp-server-factorial
npm ci
npm run build
```

Claude Code:

```bash
claude mcp add factorial \
  --env FACTORIAL_ACCESS_TOKEN=<access token> \
  -- npx -y mcp-server-factorial
```

Claude Desktop (`claude_desktop_config.json`), or any client that launches stdio servers:

```json
{
  "mcpServers": {
    "factorial": {
      "command": "npx",
      "args": ["-y", "mcp-server-factorial"],
      "env": {
        "FACTORIAL_ACCESS_TOKEN": "<access token>"
      }
    }
  }
}
```

### Docker and HTTP

Images are published to `ghcr.io/borgels/mcp-server-factorial`: `latest` and the commit SHA from `main`, and `vX.Y.Z` for release tags. The container serves streamable HTTP at `/mcp` on port 3000, plus an unauthenticated `GET /healthz`.

```bash
TOKEN=$(openssl rand -hex 32); echo "$TOKEN"
docker run -d --name factorial-mcp -p 127.0.0.1:3000:3000 \
  -e FACTORIAL_ACCESS_TOKEN=<access token> \
  -e MCP_HTTP_TOKEN="$TOKEN" \
  ghcr.io/borgels/mcp-server-factorial:latest

claude mcp add --transport http factorial http://127.0.0.1:3000/mcp \
  --header "Authorization: Bearer $TOKEN"
```

To keep an audit log in the container, mount a writable directory and point `FACTORIAL_AUDIT_LOG` into it (e.g. `-v factorial-audit:/audit -e FACTORIAL_AUDIT_LOG=/audit/audit.jsonl`); the image runs as the `node` user and `/app` is not writable.

Clients send `Authorization: Bearer <MCP_HTTP_TOKEN>`. The server will not start on a non-loopback address without a token of at least 32 characters. It does not terminate TLS; run it behind a reverse proxy or gateway that does.

## Configuration

Configuration is read from the environment (see `.env.example`). Invalid numbers, booleans, URLs and unknown tool names stop the server at startup. Booleans accept `true`/`false`, `1`/`0`, `yes`/`no` and `on`/`off`.

### Upstream API

| Variable | Default | Description |
|---|---|---|
| `FACTORIAL_ACCESS_TOKEN` | – | **Required.** OAuth access token from Factorial ID (it lives one hour). |
| `FACTORIAL_BASE_URL` | `https://api.factorialhr.com` | Base URL of the API: production, or the demo environment `https://api.eu2.demo.factorial.dev`. Must be `https` (loopback `http` is allowed for local mocks). |
| `FACTORIAL_ALLOW_CUSTOM_BASE_URL` | `false` | Standalone server only: allow a base URL outside Factorial's own hosts (for a local mock). The gateway never does. |
| `FACTORIAL_TIMEOUT_MS` | `30000` | Timeout per request attempt. |
| `FACTORIAL_MAX_CONCURRENCY` | `4` | Maximum concurrent upstream requests. |
| `FACTORIAL_MAX_RESPONSE_BYTES` | `10485760` | Largest response body read (at most 100 MB). |

### Access control

| Variable | Default | Description |
|---|---|---|
| `FACTORIAL_ENABLE_WRITES` | `false` | Enable the write tools. |
| `FACTORIAL_DISABLED_TOOLS` | – | Comma-separated tool names to disable, with or without the `factorial_` prefix. |
| `FACTORIAL_AUDIT_LOG` | – | Path of a JSONL audit log: one record per tool call start, finish and error, with ids in clear text, free text hashed, duration, status and the caller passed by an embedding host. Write tools refuse to run if the log cannot be written. |

### HTTP transport

| Variable | Default | Description |
|---|---|---|
| `MCP_HTTP_TOKEN` | – | Bearer token, at least 32 printable ASCII characters (also on loopback). Required unless bound to loopback. |
| `MCP_HTTP_HOST` or `HOST` | `127.0.0.1` (`0.0.0.0` in the image) | Bind address; `MCP_HTTP_HOST` takes precedence. |
| `PORT` | `3000` | Listen port. |
| `MCP_ALLOWED_ORIGINS` | localhost origins | Comma-separated browser origins allowed to call the server. |
| `MCP_ALLOW_ANY_ORIGIN` | `false` | Allow any origin; requires a token. |
| `MCP_ALLOWED_HOSTS` | loopback names on a loopback bind | Comma-separated accepted `Host` header names. |
| `MCP_MAX_BODY_BYTES` | `10485760` | Maximum request body. |
| `MCP_AUTH_FAILURE_LIMIT`, `MCP_AUTH_FAILURE_WINDOW_MS` | `20`, `60000` | Failed-authentication limit per client address; `0` disables it. |
| `MCP_HTTP_ALLOW_UNAUTHENTICATED` | `false` | Permit a non-loopback bind without a token. Only for isolated networks. |

## Embedding (`./gateway`)

A host application can run the tools in-process instead of over MCP:

```ts
import { createFactorialGateway, factorialToolCatalog } from 'mcp-server-factorial/gateway';

const gateway = createFactorialGateway({ accessToken: company.accessToken, policy: { enableWrites: true } });
const result = await gateway.callTool('list_team_leaves', { status: 'pending' }, {
  caller: 'person-42',
  actAs: { email: 'team.lead@example.test' },
});
```

- **Explicit credentials.** `accessToken` is required, and a missing one throws when the gateway is created; `baseUrl` defaults to Factorial's production API. A gateway never reads `FACTORIAL_ACCESS_TOKEN` or `FACTORIAL_BASE_URL` from the environment, so one tenant cannot silently fall back to the process's credentials. The stdio and HTTP transports still read them from the environment. The host renews the one-hour access token with the refresh token it keeps, and creates a new instance with the new access.
- **Several tenants in one process.** Create one gateway per set of credentials. Each instance redacts error text, tool results and audit records with its own key only; no secret is kept in a process-wide registry, and a dropped instance releases its key.
- **Instance policy from the host.** Pass `policy` to `createFactorialGateway`: `enableWrites` (default false), `disabledTools` (must name known tools) and `audit`, a function that receives each audit record instead of `FACTORIAL_AUDIT_LOG` (without it the instance writes no audit; a write tool does not run if the sink throws on its start record). The token of a gateway instance goes only to `https://api.factorialhr.com` or `https://api.eu2.demo.factorial.dev`: exact host, https, default port, never loopback and never a custom host, whatever the options or the environment say. An instance with `policy` reads none of `FACTORIAL_ENABLE_WRITES`, `FACTORIAL_DISABLED_TOOLS` or `FACTORIAL_AUDIT_LOG`, so tenants in one process can have different settings. Without `policy` the instance uses the environment, like the MCP server. Each call runs in a scope of its own, so a call made from inside another instance's call never inherits its policy, sink or redactor, and every audit record is redacted as a whole with the instance's own key before the sink sees it. The limits (`FACTORIAL_TIMEOUT_MS`, ...) are still read from the environment and apply to every gateway in the process. Per-user and per-tenant authorization is the host's job.
- **Result format.** A successful `callTool` result has `structuredContent` and one text block: a short summary, a blank line, and the same data as compact JSON, as the MCP specification recommends (many clients read only the text). The JSON is built from the redacted result, so it holds exactly `structuredContent`. An error result has only its text (a batch in which every row failed also keeps its outcome per row in `structuredContent`), and, when the upstream API answered with an HTTP error, `failure: { httpStatus, requestId? }`: the status, and the vendor's request id from a response header (`REQUEST_ID_HEADERS` in `src/errors.ts`) only when it is a hex id of 8 to 64 characters (one run of hex digits, or groups of four or more joined by single hyphens, as in a UUID) and does not hold the shape of a personal number. A host can count failures from it without reading their text. Never the response body, the vendor's error code or message.
- **Answers in a fixed form.** A tool that declares an output form (`outputSchema` in the catalog and on `gateway.tools`, JSON Schema with an object root) returns its data as `structuredContent` in exactly that form: amounts as decimal strings with exactly two decimals and an ISO 4217 currency code (or integers in minor units, named so, also for a currency with 0 or 3 decimals), dates as ISO 8601, a value the vendor did not give as `null`. A host can list the form to its clients and check each answer against it. Over MCP the server checks the answer itself before it sends `structuredContent`; one that does not fit is never refused, it goes on as text only behind a note that the call succeeded, marked as an error for the protocol only (a client with the form refuses a successful answer without `structuredContent`). Every Factorial tool has a form.
- **Act as a person.** A host that has verified the person a call is made for passes `actAs: { email, name? }` in the call context (`src/act-as.ts`). A handler reads it with `currentActAs()` and makes the call's changes as the person's own user in the system, found by that email (a header or a user field, as the vendor documents it). When the person has no single active user there, or the key may not act for others, the handler throws `ActAsRefusedError` and the result is an error with `actAsRefused` (`no_user`, `not_permitted`) and a fixed text: a change is never made as the key's own user instead. A malformed `actAs` refuses the call (`invalid`) before anything is sent. In this server every request goes with the company token; the "self" and "team" tools use `actAs` to find the person's employee and bind the call to it (see [People and teams](#people-and-teams)). The server adds the email to no audit record, text or field of its own. Only an absent `actAs` means no person (`null` is refused). Without `actAs` a "self" or "team" tool uses the token's own employee, which only a user token has; with a company token it is refused (`no_user`).
- **Changes in batch.** A batch tool changes many independent rows in one call (`src/batch.ts`): its input is `items`, 1 to 200 rows (`MAX_BATCH_ITEMS`; a tool may set a lower limit for its API, never a higher one). Every row is checked before anything is sent (its schema, then the tool's own check, such as two rows for the same record); one bad row and nothing is sent, and the error names the row (`items[3].startAt`). Where the API has a batch endpoint the rows go through it, split into the vendor's own chunk size; otherwise each row is its own request, at most 4 at a time (`BATCH_CONCURRENCY`). After a 401, 403 or 429 the rows not yet sent are not sent. The answer's `structuredContent` has `total`, `ok`, `failed`, `unknown` and `items`, one outcome per row by its `index`: `ok`, `failed` (certainly not carried out, with the reason: never sent, or its write request itself was refused with a 4xx other than 408) or `unknown` (a timeout, a 3xx, a 408 or a 5xx on the write, or any error from a request after the write: it may have been carried out, so check it before repeating it). A server marks the one request that writes a row with `rowWrite`; an error from any other request leaves the row `unknown`. The person to act as is resolved once, before the rows are sent. A result withheld by the key check says that the rows may have been carried out. The text says first what happened to the rows; it says that the call changed nothing only when every row failed, and only then is the result an error. The catalog marks a batch tool with `batch: { itemsField: 'items', maxItems, itemLogFields }`: `itemLogFields` names the fields of a row a host may log (ids, numbers, amounts; never free text), so a host can write one log line per row before it calls the tool and one outcome per row after it. For the host's permission check a batch is one call to one tool.
- **Tool catalog.** `factorialToolCatalog` is a frozen list of every tool: `name` (without the `factorial_` prefix), `title`, `description`, `riskLevel` (`read`, `write` or `destructive`), `enabledByDefault`, `inputSchema` (JSON Schema), `outputSchema` (JSON Schema, only on a tool with a fixed answer form), `batch` (only on a batch tool, see above), `functions` (the business functions it carries out, see below), `broad` (true when a tool can read more than its name says, so a host gives it only to roles that may read everything; false for every Factorial tool), `self` (true for a tool bound to the person in `actAs`: it takes no employee id and works only on that person's own data), `team` (true for a tool bound to that person's team in Factorial, which refuses anyone outside it) and `upstream`, the API requests the tool may make (`access`, `method` and path template). It is generated from the same tool table as the MCP server, so it cannot drift from the registered tools. `factorialGatewayTools` holds the same definitions without `upstream`, `broad`, `self` and `team`; `gateway.tools` lists those enabled on the instance.
- **Business functions.** Every tool says which business functions it carries out against the vendor's API: `functions` on the tool definition, in the catalog and on `gateway.tools`, with ids from the shared, versioned list in `src/functions.ts` (`supplier.create`, `supplier.bank_details`, `payment.approve`, `payment.execute`, `payment.refund`, `payment.register`, `ledger.post`, `invoice.issue`, `credit_note.issue`, `payroll.change`, `user.create`, `user.assign_role`, `user.grant_admin`). A host uses them to warn about segregation of duties, for example that one person can both create a supplier and pay it. A read tool has `functions: []`. A write tool that carries out none of them also has `[]`, with a comment saying so (all the factorial tools do). A tool that does two names both: one that creates a supplier together with its bank details has `['supplier.create', 'supplier.bank_details']`, and one that sends an invoice and posts it has `['invoice.issue', 'ledger.post']`. An id never changes meaning: a changed function gets a new id and the old one is marked `deprecated`; the list only grows, and each change raises `FUNCTIONS_VERSION`. `factorialServerInfo` says which version of the list the tools are labelled against (`functionsVersion`) and, when it is known, the vendor's API version (`vendorApi`, `2026-10-01` here), so a host can see when either changes. The conformance test runs `functionLabelProblems` on the catalog: a tool without `functions`, an unknown or deprecated id, or a function on a read tool fails it.

## Threat model

What this server guarantees about the access token (the "key" below), and what it does not. It is
the yardstick for every change that touches errors, results or audit.

**Scope.** Guarantees (a), (b) and (c) apply to the embeddable gateway
(`./gateway`), the surface a multi-tenant host uses. The standalone MCP
server, configured from the environment for one key, keeps best-effort
redaction: its errors and audit records are redacted with its key, but it is
not held to these guarantees.

**Guaranteed:**

- **(a) The key never reaches anything persisted or shared:** audit sinks and
  the audit log file, logs, error texts, export hooks or files. Errors are
  our own texts; audit records and everything a gateway instance returns are
  redacted with the instance's own key before they leave it.
- **(b) No vendor-controlled free text in errors.** An error carries our own
  fixed text, the HTTP status, numbers we parse (Retry-After), and codes from
  a fixed list we wrote down; never a response body, a vendor message or
  code, a redirect's `Location`, a type or field name from the vendor, or
  the message of an error thrown while reading a response. A failure kept
  inside an otherwise returned result is the status or a fixed text as well.
  Errors never quote the key, the configured address or a refused configuration value (a timeout names its limit in milliseconds).
- **(c) Results go only to the tenant whose key it is.** One gateway
  instance per tenant; every call runs in a scope of its own; nothing about a
  tenant is kept in process-wide state. The MCP server serves one key.

**Not guaranteed (residual risk):** a vendor that deliberately echoes the
customer's own key back in data. Results are redacted on a best-effort
basis: the exact key and its URL- and JSON-encoded forms, in strings, object
keys and the string form of numbers and booleans, are replaced by
`"‹redacted›"` before anything is serialised. Only the whole key is matched
in a result or an error text: the system's data is passed on as it came, and
a text that only shares some characters with the key is ordinary data. A key
that comes back otherwise transformed (cut short, split into pieces,
reversed, re-encoded, hashed) is not recognised. Such data reaches only the
tenant whose key it is, which already holds the key. **What leaves a gateway does not hold the key.** This is checked at
the sink, not inferred from our texts: every output is checked in its final
form, and one that fails the check is replaced by a fixed fallback. A tool
result as a whole (outer fields such as `isError` included) must not hold
the whole key in any of its forms; the tool list, audit records, stderr
lines and construction errors must not hold a piece of 6 characters of the
key (or of one of its encoded forms). Pieces are looked for only there,
never in what goes back to the caller (`SecretRedactor.forRecords`), and a
value derived from a secret and something public (base64 of `id:secret`,
say) is added with `addDerived`, so it is only ever matched whole. A result becomes a fixed
"withheld" error, an audit record or line becomes a fixed one, and a
construction error becomes the fixed refusal. Every error a gateway throws is a fresh error in final form: no `cause`, a `stack` of only `name: message` (no frames, paths or function names), and name, message and stack masked against the secret. The fallbacks are a small,
closed set (`src/fallbacks.ts`), and a key that shares a piece with any of
them, or with the tool list, is refused when the gateway is created.

**Key admission.** Every key is a secret the vendor issues. A gateway
accepts only printable ASCII (0x21-0x7E) of at least 16 characters, checked
before anything is built from the key. As a cheap first filter it also
refuses a key that shares a piece of 6 characters with a string literal in
`src/` (`src/fixed-corpus.generated.ts`, kept up to date by a test). The
refusal is a fixed text that never repeats the key. The standalone MCP server applies the same redaction to errors,
audit records and successful results (as data, keys included), and withholds
a result that still holds the token, on a best-effort basis.

## Security model

- **One shared identity.** Every call goes with the company token, which can read and change everything in the company. Which tools a person may use is the host's decision; the "self" and "team" tools narrow a call to the person and their team, and the fixed answer forms leave sensitive personal data out. A Factorial administrator can revoke the application at any time.
- **Per-user authorization belongs in front of the server.** The server checks a single bearer token and does not know the end user. For multi-user use, run it behind an identity-aware gateway that decides which users may call which tools, holds the bearer token, and is the only network path to the server. Hosts can also embed the tools through the `./gateway` module export and pass the caller identity into the audit log.
- **Tool access is not data access.** A gateway controls who may call which tool; every permitted caller of a company-wide tool still sees everything that tool shows for every employee. To separate data, run several instances with different keys.
- **Writes are off by default.** Write tools are annotated as destructive so clients can ask for confirmation. Read-only tools get a client that refuses non-GET requests. When `FACTORIAL_AUDIT_LOG` is set, a write tool does not run unless its start record is written; without it there is no audit record.
- **No answers are kept.** What the API answers is passed on to the caller and never stored or cached, not even briefly in memory: every call asks the API again. Rate limits are handled by retrying within a budget, not by reusing an earlier answer. The conformance test (`test/conformance.test.ts`) flags a cache in `src/`.
- **Upstream content is untrusted input.** Data returned by the API may be written by anyone with access to it. Tool results label it as data; clients that combine this server with other tools should treat it accordingly.
- **The access token stays on Factorial's API.** Redirects are never followed, the base URL must be one of Factorial's hosts over `https`, and error messages and audit records are redacted (by each instance, with that instance's key) and size-capped. See the threat model above for what is and is not guaranteed.
- **The HTTP transport fails closed.** It refuses to start on a non-loopback address or with any origin allowed unless a token is set, compares tokens in constant time, throttles failed authentication per client address, checks `Origin` and `Host` (DNS rebinding), and caps request bodies.

Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Development

```bash
npm run dev          # stdio transport
npm run dev:http     # HTTP transport on 127.0.0.1:3000
npm run typecheck
npm test
npm run build
```

`test/conformance.test.ts` checks the baseline shared by all servers built from this template: license, Node versions, strict type checking, CI steps and pinned actions, Dependabot, README sections, changelog, no answer cache, and a title, risk level and input schema for every tool in the catalog. It is the same file in every server; change it in the template, never in a server.

Project layout:

| Path | Contents |
|---|---|
| `src/tools/factorial.ts` | Shared tool table (MCP and gateway), policy and audit wrapper. |
| `src/factorial/` | Upstream client, the person and the team (`people.ts`), handlers (`hr.ts`), answer forms (`views.ts`), policy, audit, tool annotations. |
| `src/transports/` | stdio and HTTP entry points; HTTP auth, origin and host checks. |
| `src/gateway.ts` | Embeddable entry point (`./gateway` export). |
| `src/config-env.ts` | Validated environment readers. |

## Releasing

1. Bump the version in `package.json`, `server.json` (`version` and the npm package `version`) and `src/version.ts`; tests and CI check that they agree. Update `CHANGELOG.md`. Merge.
2. Tag the merged commit and push the tag: `git tag vX.Y.Z && git push origin vX.Y.Z`. Every version gets its tag, also one that is only used embedded, so each published or vendored package can be traced to its commit.
3. `release.yml` tests, packs and publishes the tarball to npm through trusted publishing (no stored token; npm adds provenance when the repository is public), then publishes `server.json` to the MCP Registry. Versions already on npm or in the registry are skipped, so a failed run can be re-run. Pre-release tags (`vX.Y.Z-rc.1`) go to the npm dist-tag `next` and not to the registry. `publish.yml` pushes the `vX.Y.Z` image.

The first version of a new package is published by hand; see the header of `.github/workflows/release.yml` (and [docs/NEW-SERVER.md](docs/NEW-SERVER.md)).

## License

The code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2).

In plain words:

- **Allowed:** reading the code, running it, changing it, using it inside your own organisation (also commercially), using it for non-commercial education and research, and contributing changes back.
- **Not allowed:** making it, or something built from it, available to others as a commercial product or service that competes with it, for example a hosted service with the same functionality.
- **Becomes Apache-2.0:** each version is also licensed under the Apache License 2.0 from two years after it is released.

The terms in [LICENSE](LICENSE) are what apply; this summary does not replace them.
