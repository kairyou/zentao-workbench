# Reminder query filtering

Checked 2026-09-11. Current application routes are classic execution-task and bug-browse, not REST v2 list endpoints.

- These controller signatures expose browseType, query identifier, sort and pagination, but no direct deadline-from/deadline-to arguments. See the pinned [execution controller](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/execution/control.php) and [Bug controller](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/bug/control.php).
- execution.getTasks treats unclosed as a status filter and has a separate bysearch branch using a query identifier. bug.getBugs also dispatches unclosed to getByStatus. See [execution model](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/execution/model.php) and [Bug model](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/bug/model.php).
- This does not establish that all ZenTao versions or custom search APIs lack date filters. The deployed version and search protocol must be verified before changing the query contract.

Implementation: keep overdue-day selection local. It does not reduce transferred rows. Skip product/Bug queries for task-only groups and project/execution/task queries for Bug-only groups. Existing resource caches remain shared across groups.

Future date filtering must retain items matching other enabled conditions, especially not-started tasks without deadlines. Filtering by creation date is not equivalent to filtering by deadline. Do not stop pagination based on ID order or an unreliable recTotal.
