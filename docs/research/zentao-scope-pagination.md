# Classic ZenTao scope pagination

Checked 2026-09-07 against official `easysoft/zentaopms` source. Main was pinned to `ab2efdde9fb7d9b3434b37fca4d61216750ee4af` (M below). Also checked release `zentaopms_18.13_20240809`, commit `b4e44fceb89044dd2efc3af55d490988a0075456` (R). Source-confirmed, not tested against a live installation. Custom extensions and other releases can differ.

## Exact PATH_INFO routes

With the default `-` separator, relative to the existing ZenTao installation base. Replace `{id}`, `{size}`, and `{page}` with positive integers. Page numbering starts at 1. These examples pass `recTotal=0`, explicit ordering, and the controllers' default browse filters:

```text
execution-task-{id}-unclosed-0-id_asc-0-{size}-{page}.json
bug-browse-{id}--unclosed-0-id_asc-0-{size}-{page}.json
program-project-{id}-doing-order_desc-0-{size}-{page}.json
program-product-{id}-noclosed-order_asc-0-{size}-{page}.json
company-browse-inside-0-bydept-id_asc-0-{size}-{page}.json
```

The double hyphen after the bug product ID is intentional: it supplies the empty `branch` argument. For an explicitly product-wide, all-branch bug scope, use `bug-browse-{id}-all-unclosed-0-id_asc-0-{size}-{page}.json`; this changes the branch scope of the short route, which can use a remembered branch. Do not substitute branch `0` for `all`.

Controller argument order through `pageID` and defaults:

| Method | Arguments in order | Default filter / size | Result collection |
| --- | --- | --- | --- |
| execution.task | executionID, browseType, param, orderBy, recTotal, recPerPage, pageID | unclosed / 100 | tasks |
| bug.browse | productID, branch, browseType, param, orderBy, recTotal, recPerPage, pageID | empty browseType becomes unclosed / 20 | bugs |
| program.project | programID, browseType, orderBy, recTotal, recPerPage, pageID | doing / 15 | projectStats |
| program.product | programID, browseType, orderBy, recTotal, recPerPage, pageID | noclosed / 15 | products |
| company.browse | browseType, param, type, orderBy, recTotal, recPerPage, pageID | inside, 0, bydept / 20 | users |

Evidence: [M execution controller, signature and pager/view assignment](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/execution/control.php#L122-L218), [M bug controller](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/bug/control.php#L110-L150), [M program products](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/program/control.php#L96-L136), [M program projects](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/program/control.php#L454-L483), [M company members](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/company/control.php#L53-L86), [M branch selection](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/bug/zen.php#L181-L190).

Release cross-check: the same positional layouts exist in [R execution](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/execution/control.php#L117), [R bug](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/bug/control.php#L89), [R program product](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/program/control.php#L141), [R program project](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/program/control.php#L465), and [R company](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/company/control.php#L49). In R, execution's second argument is named `status`, not `browseType`, and company defaults to order `id`, not `id_asc`. Explicit positional routes avoid that parameter-name difference. M adds optional trailing context arguments to execution/bug; these may be omitted.

## Routing and GET semantics

- PATH_INFO arguments are split and consumed in controller declaration order. Missing trailing arguments receive defaults, but middle arguments cannot be skipped without a placeholder. `.json` selects the view. See [M parsing](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/framework/base/router.class.php#L1466-L1529) and [M argument binding](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/framework/base/router.class.php#L2600-L2705).
- Do not append `?pageID=2&recPerPage=100` to `execution-task-ID.json` or `bug-browse-ID.json` and expect pagination. PATH_INFO binding does not merge those query values into controller arguments. The [ZenTao router override](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/framework/router.class.php#L789-L798) does not add such behavior.
- A deployment configured for GET routing instead uses `index.php?m=...&f=...&t=json&...`, with [default variable names](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/config/config.php#L33-L38). Important: the inspected `mergeParams` converts passed parameters with `array_values`, so preserve controller argument order even in GET query strings. Do not send only `pageID` and assume named binding.

Confirmed GET-mode example for M, with every argument through pageID in order:

```text
index.php?m=execution&f=task&t=json&executionID=42&browseType=unclosed&param=0&orderBy=id_asc&recTotal=0&recPerPage=100&pageID=2
index.php?m=bug&f=browse&t=json&productID=42&branch=all&browseType=unclosed&param=0&orderBy=id_asc&recTotal=0&recPerPage=100&pageID=2
```

## Completeness hazards and implementation guidance

Source facts:

- Paging every default-filter page is not every lifecycle state: tasks/bugs default to `unclosed`, projects to `doing`, products to `noclosed`, members to `inside`. Decide scope separately from pagination. Execution `unclosed` excludes closed tasks, not just completed tasks: [M execution model](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/execution/model.php#L2045-L2064).
- Company `inside-0-bydept` obtains department members via [company.getUsers](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/company/model.php#L54-L59). [dept.getUsers](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/dept/model.php#L338-L347) excludes deleted users, filters `inside`/`outside`, and applies the current vision. `company-browse-all-0-bydept-id_asc-0-{size}-{page}.json` removes the inside/outside filter, not other access or visibility constraints. Use paged `users`, not the auxiliary `userPairs` map.
- Execution can retain module/product cookie filters; bug can retain a module cookie filter even with explicit browseType. See execution controller lines 146-155 above and [M bug parameter preparation](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/bug/zen.php#L600-L624). Program products also normalize a nonzero program to its top ancestor (controller lines 110-126). Pagination alone does not remove those scope behaviors.
- The [pager](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/lib/base/pager/pager.class.php#L128-L222) exposes `recTotal`, `recPerPage`, `pageTotal`, `pageID`, computes pageTotal with ceiling division, and can reset an invalid page to 1. JSON skips the page-size preference cookie in this revision. [DAO page](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/lib/base/dao/dao.class.php#L1121-L1137) recalculates total and can clamp an out-of-range request to the last page. An empty-page-only termination loop can therefore repeat forever.

Recommendations, not an upstream guarantee: use explicit stable ordering and a bounded page size; follow validated returned pager metadata; verify the returned page advances; deduplicate by item ID; detect repeated pages; bound requests and fail visibly on incomplete traversal. Never silently label partial data complete after a request failure or safety cap. Normalize arrays and ID-keyed collections before counting. If pager metadata is missing, treat fallback termination as a compatibility policy, not proof that the entire scope was fetched. Offset pagination is not a snapshot under concurrent writes. Add tests for multiple pages, exact page-size multiples, page clamping/repetition, malformed metadata, and a failed later page.
