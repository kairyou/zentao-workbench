# Personal work history in classic ZenTao

Checked 2026-09-28 against official source, not a live installation. R is release `zentaopms_18.13_20240809`, commit `b4e44fceb89044dd2efc3af55d490988a0075456`. M is main pinned to `ab2efdde9fb7d9b3434b37fca4d61216750ee4af`. Custom deployments may differ.

## Read routes and semantics

Use the existing authenticated session. The personal account comes from the server session, not a caller-supplied account. PATH_INFO routes, with positive page size and 1-based page:

```text
my-contribute-task-finishedBy-0-finishedDate_desc-0-{size}-{page}.json
my-contribute-task-closedBy-0-closedDate_desc-0-{size}-{page}.json
my-contribute-task-canceledBy-0-canceledDate_desc-0-{size}-{page}.json
my-contribute-bug-resolvedBy-0-resolvedDate_desc-0-{size}-{page}.json
my-contribute-bug-closedBy-0-closedDate_desc-0-{size}-{page}.json
```

The positional signature is `mode, type, param, orderBy, recTotal, recPerPage, pageID`. M renames `type` to `browseType` without changing positions. `contribute` forwards to the task or bug controller. Those controllers append an ID tie-breaker to ordering, construct a pager, and return `tasks` or `bugs` plus `pager`.

Evidence: [R contribute](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/my/control.php#L248-L253), [R task and bug controllers](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/my/control.php#L463-L620), [M contribute](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/my/control.php#L124), [M task and bug controllers](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/my/control.php#L416-L539).

- Task `finishedBy` means the task's finisher is the current account OR the current account's task-team entry has status `done`. A multi-person task can therefore belong to this scope while its overall status is still `doing`. Do not re-filter this scope using only `task.finishedBy` or overall status `done`. Its overall `finishedDate` can be empty while the user's part is done.
- Task `closedBy` and `canceledBy` match the corresponding actor field. A completed task later closed by someone else still belongs to the original finisher's `finishedBy` scope.
- Bug `resolvedBy` and `closedBy` match those actor fields. Resolved scope includes bugs subsequently closed. Reactivation clears resolution fields, so this is current attribution, not an immutable log of every past action.
- `contribute` does not itself restrict ownership. Do not invent `type=all` as an actor union. The inspected models validate the type against real fields before querying, and `all` is not a supported personal-history scope.
- Standard deleted, visibility, and permissions rules still apply. This is not a promise of access to every formerly visible record.

Evidence: [R task ownership query](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/task/model.php#L2683-L2720), [M task ownership query](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/task/tao.php#L585-L622), [R bug ownership query](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/bug/model.php#L1746-L1801), [M bug ownership query](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/bug/model.php#L899-L951), [R bug reactivation](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/bug/model.php#L1440-L1468).

## Filtering and pagination constraints

These signatures have no independent status, date-range, or free-text parameter. `param` is a saved search query ID only in the `bySearch` / `bysearch` branch. That search uses session/query-builder state and must not be treated as a free-text API. Using lifecycle date ordering is supported by the inspected controllers and DAO queries.

For an incremental history UI, keep actor scope as the server filter. Local date, status, and ID/title search must explicitly mean loaded records, or the implementation must fetch all pages needed to establish complete results. Never call a filtered empty first page proof that no history exists. Missing personal completion dates for team tasks must remain representable instead of being silently dropped or replaced with an unrelated edit date.

The pager exposes `recTotal`, `recPerPage`, `pageTotal`, `pageID`. Follow validated metadata and detect repeated/clamped pages. R's task controller nests a child into `parent.children` and removes that child from the top-level collection if both appeared on that page. Normalize child tasks too; top-level array length is not the server row count. Avoid a short-top-level-page completeness heuristic. Existing routing and pagination details are in [scope pagination](zentao-scope-pagination.md).

## Duplicate bug selection

The native duplicate picker is not a stable cross-version API:

- R: `ajaxGetProductBugs(productID, bugID, type='html')` reads query-string `search` and `limit`. Passing `type=json` returns a map with `bugID123` keys and display titles. It calls `getProductBugPairs` with `range=all`, searches accessible products and all lifecycle statuses, prioritizes the source product, applies source branch rules, and excludes the source bug. Search matches ID or title.
- M: signature changes to `ajaxGetProductBugs(productID, bugID, search='', duplicateBug=0)`. It returns a list of `{value, text}`, restricts to the given product when nonzero, and has different branch handling.

Evidence: [R picker](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/bug/control.php#L2640-L2663), [R search query](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/bug/model.php#L2057-L2076), [M picker](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/bug/control.php#L1603-L1623).

A compatible alternative is explicit product-wide, all-status pagination using `bug-browse-{productID}-all-all-0-id_desc-0-{size}-{page}.json`, then local ID/title matching with clearly stated loaded scope. It reuses the existing browse protocol and normalizes status as well as title. Product scope, loaded scope, and exclusion of the source bug should be visible in the selection behavior. Choosing a candidate must not resolve the source bug automatically.
