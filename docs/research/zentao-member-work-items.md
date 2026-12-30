# Member work items in classic ZenTao

Checked 2026-09-28 against official source, not a live installation. R is release `zentaopms_18.13_20240809`, commit `b4e44fceb89044dd2efc3af55d490988a0075456`. M is main pinned to `ab2efdde9fb7d9b3434b37fca4d61216750ee4af`. Custom deployments may differ.

## Member routes

The first argument is a positive numeric user ID, not an account or encoded account. Both versions look up that user by ID and pass its account into the ownership query. They do not replace it with the current session account. Use the existing authenticated session.

```text
user-task-{userID}-assignedTo-id_desc-0-{size}-{page}.json
user-bug-{userID}-assignedTo-id_desc-0-{size}-{page}.json
user-story-{userID}-story-assignedTo-id_desc-0-{size}-{page}.json

user-task-{userID}-finishedBy-finishedDate_desc-0-{size}-{page}.json
user-task-{userID}-closedBy-closedDate_desc-0-{size}-{page}.json
user-task-{userID}-canceledBy-canceledDate_desc-0-{size}-{page}.json
user-bug-{userID}-resolvedBy-resolvedDate_desc-0-{size}-{page}.json
user-bug-{userID}-closedBy-closedDate_desc-0-{size}-{page}.json
```

Task and Bug positions are `userID, type, orderBy, recTotal, recPerPage, pageID`. Story inserts `storyType` after `userID`; use `story` for software requirements. M renames `type` to `browseType` without changing positions. Controllers expose `tasks`, `bugs`, or `stories`, plus `pager`. Account characters, including hyphens, never appear in these routes. Validate IDs before interpolation; base64 or URI-encoding an account does not turn it into a valid user ID.

Sources: [R controllers](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/user/control.php#L116-L232), [M controllers](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/user/control.php#L100-L222).

## Ownership, pagination, and visibility

- `assignedTo` member routes can return lifecycle-terminal rows. The special `my-work` status exclusions are conditional on the original module and method, and do not apply here. Count and validate server rows before applying the existing pending-status predicates locally.
- Task assignment includes active multi-person task-team participation. Do not discard rows simply because `assignedTo` is another account. `finishedBy` includes tasks where the member's team entry is done even when the overall task remains doing. Other task history scopes and Bug history scopes match their actor fields. The attribution caveats in [personal history research](zentao-work-history.md) still apply.
- The member task controller directly returns `getUserTasks`. In 18.13, the personal controller instead nests children under parents; newer personal responses can be flat. Member pagination can count returned rows, while personal pagination must follow the version-specific shape. See [personal/member compatibility](zentao-personal-member-api-compatibility.md).
- These routes have no independent text or date search argument. Preserve authoritative pager metadata and reject repeated or inconsistent pages. Local filtering must describe its loaded scope unless all necessary pages have been fetched.
- The current session needs the corresponding `user-task`, `user-bug`, or `user-story` route privilege. Switching the target user does not impersonate them. The task query explicitly filters by the viewer's accessible executions. The inspected Bug and Story ownership queries do not contain an explicit product visibility filter, so these sources alone do not prove per-product ACL enforcement for every returned row. Follow server responses and surface denied detail requests; do not advertise broader access or silently fall back to a different account.

Sources: [R task query](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/task/model.php#L2683-L2720), [R task processing](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/task/model.php#L3250-L3263), [M task query](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/task/tao.php#L585-L622), [R Bug query](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/bug/model.php#L1746-L1799), [M Bug query](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/bug/model.php#L899-L952), [R Story query](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/story/model.php#L3946-L3974), [M Story query](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/story/model.php#L3222-L3245), [route privilege check](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/common/model.php#L2579-L2629).

## Searchable member directory

Classic paged directory route:

```text
company-browse-inside-0-bydept-id_asc-0-{size}-{page}.json
```

The extension uses the full REST user directory; its version differences and permissions are documented in [identity and directory](zentao-identity-and-member-directory.md). The route above is a classic alternative.

Positions are `browseType, param, type, orderBy, recTotal, recPerPage, pageID`. `inside` selects internal members, `param=0` selects the root department and descendants, and `bydept` avoids stateful saved search queries. Both versions expose `users` with numeric `id`, `account`, `realname`, and `pager`. The server removes `password`, but returns other user attributes: normalize immediately to the three needed fields rather than forwarding raw records. Search normalized names and accounts locally after paging. This is an organization directory, not a project-specific team roster. `company-browse` permission may be unavailable to ordinary users; report that limitation and keep the personal view usable.

Sources: [R directory controller](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/company/control.php#L49-L98), [M directory controller](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/company/control.php#L53-L86), [R department selection](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/company/model.php#L78-L102), [R directory filtering](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/dept/model.php#L381-L391).

The lighter `user-ajaxGetMore` endpoint is not a drop-in directory: R returns an account/name map with query-string `limit`, while M returns `{value, text}` rows and uses the configured maximum instead. Both accept base64-encoded query parameters and a text search, but normal pairs do not include numeric IDs. `getPairs` supports `useid` and `showid`, at the cost of changing keys or display values; joining multiple differently limited calls is less reliable than the paged directory. M also has `ajaxGetItems`, absent from R. No fallback through these endpoints is required for the first member-view implementation.

Sources: [R ajaxGetMore](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/user/control.php#L1385-L1403), [M ajaxGetMore](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/user/control.php#L1221-L1247), [R pair keys and values](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/user/model.php#L79-L155), [M ajaxGetItems](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/user/control.php#L1113-L1144).
