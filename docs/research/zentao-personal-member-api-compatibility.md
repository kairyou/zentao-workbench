# Personal and member list compatibility

Checked 2026-09-28 against official public source. Personal tasks can be nested in some versions, but nesting is not universal; compare the [member routes](zentao-member-work-items.md).

## Version evidence

| Version and pinned commit | Personal task result | Member task result |
| --- | --- | --- |
| 12.5.3, `2422e1f0d4eacf1cfcbdf2ed7e1bd4f894d550f5` | Flat rows from `getUserTasks`; `my-work` and `my-contribute` are absent from this controller | Flat rows from the same model; route has no `orderBy` argument |
| 18.13, `b4e44fceb89044dd2efc3af55d490988a0075456` | Nests a child under `parent.children` if both are in the fetched page, then removes the top-level child | Flat rows from `getUserTasks` |
| 22.6, `d5bfff8c91cea48018275381e0a127ed6fa5c79f` | Flat rows after `myZen::buildTaskData`, with presentation transformations | Flat rows from `getUserTasks`, without that personal presentation step |
| Previously inspected main snapshot, `ab2efdde9fb7d9b3434b37fca4d61216750ee4af` | Same flat `buildTaskData` behavior | Flat rows from `getUserTasks` |

At this check, `git ls-remote` resolved `HEAD` and `refs/heads/main` to the same commit as 22.6. The earlier main pin is a historical snapshot, not today's main. Tags inspected: `zentaopms_12.5.3_20210108`, `zentaopms_18.13_20240809`, `zentaopms_22.6_20260917`. This is a sample across versions, not certification of every intervening release, commercial edition, or customized deployment.

Sources: [12.5.3 personal controller](https://github.com/easysoft/zentaopms/blob/2422e1f0d4eacf1cfcbdf2ed7e1bd4f894d550f5/module/my/control.php#L176-L210), [12.5.3 member controller](https://github.com/easysoft/zentaopms/blob/2422e1f0d4eacf1cfcbdf2ed7e1bd4f894d550f5/module/user/control.php#L148-L173), [12.5.3 shared query](https://github.com/easysoft/zentaopms/blob/2422e1f0d4eacf1cfcbdf2ed7e1bd4f894d550f5/module/task/model.php#L1968-L1997), [18.13 nesting](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/my/control.php#L481-L542), [22.6 personal controller](https://github.com/easysoft/zentaopms/blob/d5bfff8c91cea48018275381e0a127ed6fa5c79f/module/my/control.php#L477-L524), [22.6 member controller](https://github.com/easysoft/zentaopms/blob/d5bfff8c91cea48018275381e0a127ed6fa5c79f/module/user/control.php#L154-L180), [22.6 transformation](https://github.com/easysoft/zentaopms/blob/d5bfff8c91cea48018275381e0a127ed6fa5c79f/module/my/zen.php#L22-L59), [earlier main transformation](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/my/zen.php#L22-L59).

## What actually differs

Both personal and member task lists reuse `getUserTasks(account, ...)`. The common model is real; the final response is not necessarily identical.

18.13 personal controller, after querying and before JSON serialization:

```php
if(isset($tasks[$task->parent]))
{
    $tasks[$task->parent]->children[$task->id] = $task;
    unset($tasks[$task->id]);
}
```

This branch has no HTML-only guard. Both `my-work-task` and `my-contribute-task` forward to that controller, so nesting applies to pending and history reads when the page contains both rows. `array_values` only reindexes the outer collection; it does not flatten children. Sources: [work forwarding](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/my/control.php#L88-L93), [contribute forwarding](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/my/control.php#L248-L253).

22.6 instead retains the rows and marks a present parent:

```php
$tasks[$task->parent]->hasChild = true;
```

Its personal transformation also appends work-hour units to `estimate`, `consumed`, and `left`, can replace `status` with `changed` when the linked story version changed, and prefixes an orphan-on-this-page child's name with the parent's name while setting `parent = 0`. These transformations also occur before JSON output. The member controller does not call `buildTaskData`. Flat shape therefore does not imply identical field semantics.

Query behavior can depend on the original route even though the model is shared. In 18.13 and the earlier main snapshot, `assignedTo` under `my-work` excludes `closed,cancel`; the member route does not. A separate suspended execution/project condition is applied for `my` or `block`, but not `user`. Bug `my-work` excludes closed Bugs while the user route does not. Finished task attribution also evolved: 12.5.3 uses `finishedList`, whereas the newer model checks the task-team row's `done` status. Sources: [18.13 task conditions](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/task/model.php#L2683-L2720), [newer task conditions](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/task/tao.php#L585-L619), [newer Bug conditions](https://github.com/easysoft/zentaopms/blob/ab2efdde9fb7d9b3434b37fca4d61216750ee4af/module/bug/model.php#L931-L952).

## Classic JSON is not a universal REST contract

The routes discussed here are classic page-controller `.json` responses. The framework serializes the controller's view, so UI-oriented transformations can enter JSON. The classic envelope has `status`, stringified `data`, and `md5`; the same framework has a separate API v2 serialization branch. Versioned `api.php/v1` or `api.php/v2` entry points must be investigated as separate contracts, not inferred from `my-*.json` or `user-*.json`. Sources: [JSON serialization](https://github.com/easysoft/zentaopms/blob/d5bfff8c91cea48018275381e0a127ed6fa5c79f/framework/base/control.class.php#L708-L759), [API router](https://github.com/easysoft/zentaopms/blob/d5bfff8c91cea48018275381e0a127ed6fa5c79f/www/api.php#L21-L67).

## Design implication

Using the current user's numeric ID with `user-task` is technically feasible and can provide a cleaner common list source for self and members on supported servers. The inspected controller resolves that ID to an account and uses the same underlying query; it has no rule forbidding one's own ID. Avoiding personal page transformations is a real benefit, so retaining two route families is a compatibility tradeoff, not inherently the better design.

A universal replacement still needs an explicit supported-version range, the relevant `user-*` route privileges, and a decision about personal pending semantics. Merely filtering terminal statuses cannot reproduce every route-dependent condition. Older positional signatures differ, and a user ID does not bypass route permissions. Keep pagination and normalization common internally; select the server route based on verified capabilities and desired semantics. Current list behavior is maintained in the [workbench contract](../changes/vscode-workbench.md).
