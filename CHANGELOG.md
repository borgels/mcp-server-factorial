# Changelog

## 0.1.7

- An employee's phone number is no longer read or changed (`phoneNumber` is gone from `get_employee`, `list_employees`, `get_my_profile` and `update_employee`): Factorial has one phone number per employee and does not say whether it is a work or a private number, so it is treated as a private contact detail. A call to `update_employee` with `phoneNumber` is refused before anything is sent.

## 0.1.6

- `list_balances` and `list_team_balances` give only holiday balances (every leave type drawing on the allowance has Factorial's holiday identifier) and time off in lieu (funded by overtime). Any other balance, such as sick leave, or one whose kind cannot be told, is left out: an employee's balance by its name and use can be health data. `list_my_balances` still gives the person's own balances in full.
- A balance list says it is cut short (`truncated`) also when the allowances or the leave types could not be read in full.

## 0.1.5

- A leave in an answer no longer carries its type (`leaveType`, `leaveTypeId`): a type such as sick leave is health data. Leaves still have their days, status and dates.
- `list_org_units` no longer gives the team leads' employee ids (`leadIds`): the company's structure names no one.

## 0.1.4

- A planned shift is removed (`delete_planned_shift`, `delete_team_planned_shift`) only while it is a draft in Factorial: a published shift has been shown to the employee, and a state that is missing or unknown refuses the delete before anything is sent.

## 0.1.3

- `update_employee` no longer changes an employee's manager or time-off approver (`managerId`, `timeoffManagerId`): they decide who is in a team lead's team and who approves whose leave, so they are permissions, and a call with either is refused before anything is sent.

## 0.1.2

- The person's own case is also found by email: a company-wide change (deciding or deleting a leave or an overtime request, changing an employee, adding or correcting a clock record) is refused when the employee's work or login email is the person's address, even when the person's own employee could not be found by their work email. An owner Factorial does not give, or an employee read without both addresses, refuses the change.
- HR cannot register their own leave (`create_leave`) or plan or remove their own shifts (`create_planned_shift`, `create_planned_shifts`, `delete_planned_shift`); in a batch such a row is `failed` and was never sent.
- A team member's leave is decided (`approve_team_leave`, `reject_team_leave`) only by their time-off approver in Factorial, or by their manager when Factorial gives the approver as empty; an approver that is left out or not an id refuses; a team lead who is neither can still see it.

## 0.1.1

- HR's tools never add or correct the person's own clock records (`create_clock_record`, `update_clock_record`): the person asks with `request_my_clock_record` or `request_my_clock_correction`, as any employee does.

## 0.1.0

First version, built on borgels/mcp-server-template 0.8.1 against Factorial's public API version 2026-10-01.

- Tools for everyday HR work: the company's structure, head count and absence without names, employees (work
  details only), time off (list, register, request, approve, reject, delete while pending), time-off balances, the time
  register (clock in and out, records, corrections, worked time per employee), the shift plan (list, plan, plan in
  batch, remove before it begins), documents (names only), tasks, expenses (read only) and recruitment (job postings,
  applications, moving an application to a phase).
- "My" tools (`self` in the catalog) are bound to the person the host makes the call for: their one active employee,
  found by the verified email. "Team" tools (`team`) are bound to that person's team in Factorial and refuse anyone
  else before anything is sent.
- Every answer has a fixed form (outputSchema). Identity documents, social security number, bank account, home address,
  birthday, personal contacts, the reason or description of a leave, medical fields and clock-in locations are never
  part of an answer.
- Authentication with an OAuth company token from Factorial ID (`Authorization: Bearer`), sent only to Factorial's own
  hosts. The embedding host renews the token.
- No tool approves, pays or reimburses an expense, runs payroll, terminates an employee or deletes a clock record.

After the security and value reviews of the first pull request:

- The person is found by the company communications email only (never the login email, which can be private), by a
  complete lookup, and only when Factorial says they are active. A team that cannot be read in full refuses the call. A
  list Factorial says has more pages but gives no new cursor for is reported as cut short.
- A leave or overtime request is decided or deleted only when Factorial says it is pending; dates and times are
  checked to be real before the "not begun" checks. When the host gives the person, a company-wide change about the
  person themselves (their own leave, overtime or employee record) is refused.
- The gateway sends the token only to `https://api.factorialhr.com` or `https://api.eu2.demo.factorial.dev` (exact
  host, https, default port); custom hosts and loopback are for the standalone server only. The standalone server
  redacts successful results too and withholds one that still holds the token.
- The person's own additions and corrections to the time register go as timesheet edit requests
  (`request_my_clock_record`, `request_my_clock_correction`, `list_my_clock_requests`, and `list_team_clock_requests`
  for team leads); `create_my_clock_record` and `update_my_clock_record` are gone.
- New: overtime requests (list, approve, reject, for HR and for the team; `request_my_overtime`), company holidays
  (`list_holidays`, `list_my_holidays`).
- Expenses: amounts from cents, the category's name, the reimbursable amount, and a status filter. Absence summary:
  non-worked leave types only, working days less company holidays, half days as 0.5, and no counts below 3 people.
  Balances: unit, period, carry-over and its expiry, scheduled. Lists name the employees; employees name their manager
  and workplace; leaves say when they were asked for; documents give their signees and filter on signature status; job
  postings count their applications; the shift plan takes in the last day of the period.
- Nobody makes themselves the manager or time-off manager of an employee through `update_employee`; without a person
  from the host, the token's own employee (a user token) counts as the person for the checks on one's own requests. A
  correction to one end of a clock record is checked together with the other end. The absence summary subtracts a
  holiday only for the people at its workplace and hides the count of waiting requests below three people. A leave
  whose status Factorial does not give is `unknown`, never `pending`. Balances take their period at the reference date.
- A change to the times of a clock record gives both the clock-in and the clock-out: Factorial gives a record's times
  without their offset, so one end alone cannot be checked against the other safely.
