# ZenTao reminder task query options

Research date: 2026-10-15. Scope: upstream open-source ZenTao, modern commit `ab2efdde9fb7d9b3434b37fca4d61216750ee4af` and release 18.13 commit `b4e44fceb89044dd2efc3af55d490988a0075456`. No internal server or credentials were accessed. Findings describe source contracts, not verification against the deployed installation.

## Recommended direction

The strongest request-count improvement is one paginated, server-filtered task search for all relevant assignee accounts, shared across reminder groups, followed by local intersection with eligible project and execution IDs. Retain the existing `doing` project and `wait`/`doing` execution rules. Do not silently make unfinished tasks in closed or suspended executions eligible.

The client already supports REST tokens, so missing authentication infrastructure is not the blocker. Before release, validate filter contracts, permission scope, complete pagination and matching current task semantics against upstream implementations and local protocol fixtures. Keep the current path as the compatibility baseline; administrators should not need to select a ZenTao version. Prefer reducing query cost while retaining reminder coverage rather than requiring teams to exclude unstarted executions for performance. Cache sharing and service-wide throttling apply to both paths.

A lower-risk incremental prototype can retain the existing verified project/execution discovery and its five-minute shared cache, replacing only execution task-list calls with the multi-account task search and local scope intersection. There is no need to migrate discovery to the potentially expensive REST execution overview at the same time. Compare both paths with the same discovery cost: execution task pages versus assignee-filtered task pages. The search has no project filter, so it can also return unfinished tasks assigned to these users in other projects; include that extra volume in the estimate before promising a gain.

Both inspected versions implement this REST request:

```text
GET /tasks?search=1&assignedTo=alice,bob&status=wait,doing,pause&order=id_asc&limit=100&page=1
```

The status list is illustrative. Implementation must derive it from actual reminder rules rather than treating this example as a new business rule. Account lists need bounded chunks to avoid URL limits. Empty account scope must short-circuit; omitting `assignedTo` means all accessible tasks, not zero tasks.

The search branch is explicitly marked `TODO: document this api` upstream. It is present in both inspected versions. Preserve compatibility through the adapter and test the contract locally before release, rather than asking administrators to configure a version or validate the optimization after deployment. An empty HTTP 200 response alone cannot prove the server honored filters. A nonempty matching response followed by an empty response for `id=-1` can distinguish the inspected search branch from older entries that silently ignore search and return my-task; it is not a proof of arbitrary third-party modifications.

Sources: [modern tasks entry, lines 23-48](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/api/v1/entries/tasks.php#L23-L48), [18.13 tasks entry, lines 23-48](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/api/v1/entries/tasks.php#L23-L48).

## Exact search behavior

- Public filters forwarded by the entry are `pri`/`priList`, `assignedTo`/`assignedToList`, `status`/`statusList`, `id`/`idList`, and `name`/`taskName`. Comma-separated list values become SQL `IN` filters. Pagination uses `total`, `limit`, and `page`; response contains `page`, `total`, `limit`, and `tasks`.
- There is no forwarded project, execution, deadline, estimated-start, or modification-time filter. Although the modern model understands `executionList`, the REST entry does not copy that argument into the condition object. Do not invent support by sending it anyway.
- The model selects `*` from the task table, so task `project`, `execution`, `deadline`, `estStarted`, and `assignedTo` are available without one detail request per task. The entry formats assignees as user values. Normalization must continue using account identity.
- The query filters deleted tasks and, for non-admin users, restricts execution IDs to visible sprints. It does not join project/execution status or filter deleted parent executions. Client-side eligibility intersection is necessary to preserve current scope and exclude stale records.
- This branch calls a model directly, avoiding the execution-task controller's module/product browse cookies. It does not use saved `bysearch` queries.
- Search matches the stored `assignedTo` column. It does not expand multi-person task team membership. That distinction must remain explicit if reminder semantics later include every active team participant.

Sources: [modern condition model, lines 2009-2039](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/task/model.php#L2009-L2039), [18.13 condition model, lines 4528-4555](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/task/model.php#L4528-L4555), [modern response formatting](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/api/v1/entries/tasks.php#L79-L137), [18.13 response formatting](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/api/v1/entries/tasks.php#L79-L95).

## Preserving project and execution status

Task search alone cannot preserve lifecycle gating. Prefer reusing already-fetched complete project/execution metadata when available. Both versions also expose `/executions` and `/projects/:id/executions`; list responses include execution `id`, `project`, `type`, `parent`, `status`, and pagination. A complete list can replace per-execution metadata reads. Page and normalize nested children carefully; do not use merge mode to infer reliable total counts.

However, execution lists are not inherently lightweight database queries. The REST entry delegates to the execution overview controller and `getStatData`. The 18.13 overview additionally invokes `program->refreshStats()` on each request. Fewer HTTP requests do not guarantee less database load. Cache and share this metadata across groups and preview reads, and measure against the actual deployment before replacing an existing cheap metadata source.

Sources: [modern execution entry](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/api/v1/entries/executions.php#L23-L111), [18.13 execution entry](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/api/v1/entries/executions.php#L23-L75), [modern overview controller, lines 3002-3055](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/execution/control.php#L3002-L3055), [18.13 overview controller, lines 4101-4155](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/execution/control.php#L4101-L4155).

## Alternatives checked

| Option | Verified behavior | Assessment |
| --- | --- | --- |
| Project-wide task REST route | Neither pinned route table has `/projects/:id/tasks`; both task entries accept execution IDs | Do not design around a nonexistent route |
| Classic `project-task` | Neither pinned project controller defines `task` | Not a portable project-bulk solution |
| Classic `user-task` | `userID, assignedTo, orderBy, recTotal, recPerPage, pageID`; paginated per user | Useful fallback for small scopes, but request count grows with users and historical tasks |
| REST `/tasks` without `search=1` | Delegates to `my-task` for the authenticated account | Does not fetch another account simply by sending `assignedTo` |
| REST execution tasks | Delegates to `execution-task`; a project ID only maps to a hidden execution for projects without multiple executions | Does not aggregate a normal project's executions |

The user-task model includes completed/historical tasks and multi-person task participation, applies visible-execution permissions, and does not return execution status. It therefore still needs lifecycle metadata and may require many pages. For up to 1000 configured members it can be substantially worse than the current execution-based traversal.

Sources: [modern route table](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/config/apiv1.php#L90-L107), [18.13 route table](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/config/routes.php#L86-L103), [modern project controller](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/project/control.php), [18.13 project controller](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/project/control.php), [modern user-task controller](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/user/control.php#L154-L181), [18.13 user-task model](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/task/model.php#L2683-L2728), [modern user-task query](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/task/tao.php#L585-L623), [task entry dispatch](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/api/v1/entries/tasks.php#L48-L77).

## Bug queries are different

Neither inspected `bugsEntry::get()` has the task search branch. Supported list routes are `/products/:id/bugs` and `/bugs?product=<id>`; the latter still requires a nonzero product ID and otherwise returns HTTP 400. The entry forwards only `branch`, `status`, `order`, `limit`, and `page` to `bug::browse`. `status` is passed as the controller's browse-type argument, not as a documented comma-separated SQL status list. `assignedTo`, `assignedToList`, `search=1`, deadline, and multiple-product filters are not forwarded. Do not copy the task query syntax to Bug and assume it works.

Continue one paginated Bug query per eligible product, shared across groups, with account filtering locally. Keep the current validated browse selector for unresolved Bugs. The route tables also contain project/execution Bug lists, but those do not establish a cross-product multi-assignee search contract and would reintroduce smaller-scope traversal. Bug request count is therefore approximately `sum(eligible product Bug pages)` plus shared discovery; task-search savings should not be presented as Bug savings.

Sources: [modern Bug entry, lines 23-53](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/api/v1/entries/bugs.php#L23-L53), [18.13 Bug entry, lines 23-53](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/api/v1/entries/bugs.php#L23-L53), [modern Bug routes](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/config/apiv1.php#L73-L83), [18.13 Bug routes](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/config/routes.php#L69-L79), [modern Bug browse signature](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/bug/control.php#L110).

## Request-count tradeoffs and implementation boundaries

Let `C` be all candidate executions inspected, `E` eligible executions, `T(e)` each eligible execution's task pages, `A` configured assignee chunks, `S(a)` filtered task pages for each chunk, and `M` complete project/execution metadata pages.

- Current traversal on a cold cache: discovery/seed requests plus approximately `C + sum(T(e))`, since even excluded candidates need a metadata read. Warm metadata caches reduce the `C` term.
- Bulk task search: approximately `M + sum(S(a))`. Cost scales with matching unfinished tasks and bounded account chunks, rather than at least one task request per execution.
- Per-user lists: metadata requests plus `sum(user task pages)`, including historical task volume and at least one call per user, even users with no matching tasks.

Illustration, not a measured benchmark: 100 executions with one task page and one metadata read each cost about 200 calls before shared discovery. If a bounded account chunk yields 200 matching tasks at 100 tasks/page and complete eligibility metadata takes 2 pages, bulk retrieval takes about 4 calls. Many account chunks, large unfinished backlogs, or expensive stats metadata can reduce the gain.

Keep existing concurrency and request-spacing limits. Share in-flight and short-lived cached data at the service/client boundary; separate explicit fresh reads from cache reads correctly. Exhaust pagination, detect inconsistent/repeated pages, deduplicate by ID, and fail the reminder batch on an incomplete required query. Do not fall back from an arbitrary authorization/network failure to unfiltered data or silently label partial results as no reminders.

No proposal here requires a per-task detail call. This document records upstream evidence; the feature spec describes application behavior.
