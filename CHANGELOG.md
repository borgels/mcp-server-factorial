# Changelog

## 0.1.0

First version, built on borgels/mcp-server-template 0.8.1 against Factorial's public API version 2026-10-01.

- 54 tools for everyday HR work: the company's structure, head count and absence without names, employees (work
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
