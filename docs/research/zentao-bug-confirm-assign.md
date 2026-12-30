# ZenTao bug confirm and assign

Date: 2026-10-13. Evidence is official EasySoft source at 16.5, 18.12 and 21.7.9, with spot checks of the confirm method name at 18.13, 20.0.0 and 22.6.

## Recommendation

Use the classic PATH_INFO controllers already used for resolve/activate/close, but load the action form first and echo the bug's current values back in the POST. Never send a partial confirm or assign form.

- Assign: `bug-assignTo-{id}.json` in every inspected version.
- Confirm: `bug-confirm-{id}.json` from 20.0.0 onward; `bug-confirmBug-{id}.json` up to 18.13. There is no alias. Detect the method like `transitionTask` does: GET one form route, and on `unsupported_version` (the router's "has no <method> method" error) GET the other. The GET performs no write, so probing is safe. Cache the route that worked. Do not probe with a POST.
- Use the GET form's `bug` object (a raw `zt_bug` row) as the source of current values, not the REST detail, which reformats `assignedTo`, `mailto` and `deadline`.

Fields to POST (form-urlencoded, as `#writeForm` already sends):

| Action | Always send | Also send on the 20.0+ `confirm` route |
| --- | --- | --- |
| confirm | `assignedTo`, `type`, `pri`, `mailto`, `comment`, `uid` | `status`, `deadline` |
| assign | `assignedTo`, `mailto`, `comment`, `uid` | (same route and fields in every version) |

`assignedTo`, `type`, `pri` and `mailto` default to the bug's current values. Change only what the user chose. `mailto` goes back as one comma-separated string, exactly as it is stored. `status` is the current status. `deadline` is the raw current value, with `''` when it is null. Do not send `confirmed`; the server sets it. For assign, require a non-empty `assignedTo` on the client, because the server accepts an empty value and unassigns the bug.

Preconditions to enforce on the client. The server does not enforce them, as the table below shows:

- Confirm only when `status == 'active'` and `confirmed == 0`.
- Assign only when `status != 'closed'`.

Read `confirmed` from the bug record as `Number(value) === 1`. It is a raw `tinyint` column that can arrive as `0`/`1` or `"0"`/`"1"`. If it is missing, hide confirm.

Do not use REST v1 `POST /bugs/{id}/confirm|assign` or the v2 generic dispatcher. Both can blank fields or are broken in some versions; see the REST section.

## Routes and signatures

| Version | Assign | Confirm |
| --- | --- | --- |
| [16.5 control](https://github.com/easysoft/zentaopms/blob/zentaopms_16.5/module/bug/control.php#L1228) | `assignTo($bugID)` | [`confirmBug($bugID, $extra = '')`](https://github.com/easysoft/zentaopms/blob/zentaopms_16.5/module/bug/control.php#L1440) |
| [18.12 control](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/module/bug/control.php#L1577) | `assignTo($bugID, $kanbanGroup = 'default', $from = '')` | [`confirmBug($bugID, $extra = '', $from = '')`](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/module/bug/control.php#L1811) |
| [18.13 control](https://github.com/easysoft/zentaopms/blob/zentaopms_18.13_20240809/module/bug/control.php#L1812) | unchanged | `confirmBug(...)` still |
| [20.0.0 control](https://github.com/easysoft/zentaopms/blob/zentaopms_20.0.0_20240430/module/bug/control.php#L362) | `assignTo(int $bugID)` | renamed to `confirm(int $bugID, string $kanbanParams = '', string $from = '')` |
| [21.7.9 control](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/bug/control.php#L352) | `assignTo(int $bugID)` | [`confirm(...)`](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/bug/control.php#L407) |
| [22.6 control](https://github.com/easysoft/zentaopms/blob/zentaopms_22.6_20260917/module/bug/control.php#L444) | `assignTo(int $bugID)` | `confirm(...)` |

Only the ID is needed, so the routes are `bug-assignTo-{id}.json`, `bug-confirmBug-{id}.json` (16.5 to 18.13) and `bug-confirm-{id}.json` (20.0.0+). The 21.7.9 tree has no `confirmBug` method or alias. Its permission/action key is also `confirm` ([21.7.9 actionList](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/bug/config.php#L94)).

Method names are not case sensitive. `setMethodName` lowercases the name ([16.5](https://github.com/easysoft/zentaopms/blob/zentaopms_16.5/framework/base/router.class.php#L1377), [18.12](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/framework/base/router.class.php#L1541), [21.7.9](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/framework/base/router.class.php#L1678)), and PHP method lookup is case-insensitive. An unknown method triggers "the module bug has no <name> method" ([16.5](https://github.com/easysoft/zentaopms/blob/zentaopms_16.5/framework/base/router.class.php#L1985), [18.12](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/framework/base/router.class.php#L1599), [21.7.9](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/framework/base/router.class.php#L1735)). `#requestJson` already maps that error to `unsupported_version`.

## POST fields and omission behavior

The key difference is how a missing field is treated. 16.5 and 18.12 use `fixer::input('post')`, which updates only the posted columns, with a few `setDefault`s. 21.7.9 uses `form::data(config)`, which writes every configured field and fills missing or empty ones with config defaults.

| Version | Confirm write | Assign write |
| --- | --- | --- |
| [16.5 model](https://github.com/easysoft/zentaopms/blob/zentaopms_16.5/module/bug/model.php#L956) | Posted fields only. Sets `confirmed=1`, `assignedDate=now`, `lastEdited*`. Omitted `type/pri/assignedTo/mailto` are kept. | [Posted fields only](https://github.com/easysoft/zentaopms/blob/zentaopms_16.5/module/bug/model.php#L928). Omitted `assignedTo` is kept, posted empty `assignedTo` unassigns. |
| [18.12 model](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/module/bug/model.php#L1068) | As 16.5, plus `setDefault('mailto', '')`: an omitted or empty `mailto` is blanked. | [Same `mailto` blanking](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/module/bug/model.php#L1031). Closed bug: [returns early](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/module/bug/model.php#L1035), but the controller still logs an `Assigned` action. |
| [21.7.9 form config](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/bug/config/form.php#L201) | Writes all of: `pri` (default 3), `deadline` (''), `type` (''), `status` (''), `mailto` (''), `assignedTo` (''), `assignedDate`, `lastEdited*`, plus `confirmed=1`. **Omitting any field resets it**: status and type blanked, pri reset to 3, bug unassigned, deadline set to NULL, mailto cleared. | [Writes](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/bug/config/form.php#L93) `assignedTo` (''), `mailto` (''), dates and editor. Omitting `mailto` clears it, omitting `assignedTo` unassigns. |

Supporting mechanics:

- 21.7.9 `convertField` substitutes the default when a field is absent, null or `''` ([form.class.php](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/lib/form/form.class.php#L416)). `date` converts `''` to null, `array` wraps a string, and `join` implodes it ([convertType](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/framework/base/helper.class.php#L1160)). A posted `mailto=a,b` therefore round-trips as `a,b`. The [dao](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/lib/base/dao/dao.class.php#L2321) writes null as `NULL`. The [21.7.9 model confirm](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/bug/model.php#L428) and [assign](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/bug/model.php#L405) update `data($bug, 'comment')` without further filtering.
- In 16.5/18.12, `fixer::join` leaves a non-array value unchanged ([16.5](https://github.com/easysoft/zentaopms/blob/zentaopms_16.5/lib/base/filter/filter.class.php#L1310), [18.12](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/lib/base/filter/filter.class.php#L1310)), so a comma string is stored as sent. `setDefault` replaces values that are missing *or empty* ([18.12](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/lib/base/filter/filter.class.php#L1163)).
- `uid` is safe to post. The extended dao always skips it ([16.5](https://github.com/easysoft/zentaopms/blob/zentaopms_16.5/lib/dao/dao.class.php#L31), [18.12](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/lib/dao/dao.class.php#L86)), and the 21.7.9 form config does not include it. 18.12 passes it to `processImgURL` for confirm/assign, matching the existing comment-image flow.
- No field is server-required for either action. 21.7.9 [bug config](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/bug/config.php#L11) defines `requiredFields` only for create/edit/resolve.

The web forms always post the full set with current values, which is why they do not hit these defaults. Confirm: [16.5 view](https://github.com/easysoft/zentaopms/blob/zentaopms_16.5/module/bug/view/confirmbug.html.php#L35) has `assignedTo, type, pri, status (hidden), mailto[], comment` and no deadline. [18.12 view](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/module/bug/view/confirmbug.html.php#L35) adds `deadline`. [21.7.9 UI](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/bug/ui/confirm.html.php#L25) has `assignedTo, type, pri, deadline, status (hidden), mailto, comment`. Assign: [16.5](https://github.com/easysoft/zentaopms/blob/zentaopms_16.5/module/bug/view/assignto.html.php#L35)/[18.12](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/module/bug/view/assignto.html.php#L35) has `assignedTo, status (hidden), mailto[], comment`, and [21.7.9](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/bug/ui/assignto.html.php#L27) has `assignedTo, mailto, comment`. The recommended field set mirrors these forms. `status` and `deadline` are omitted on the old `confirmBug` route because fixer keeps unposted columns. That also avoids writing `''` into a date column on 16.5.

## Responses under `.json`

| Version | Success | Failure |
| --- | --- | --- |
| 16.5, 18.12 | `js::locate` in JSON view returns `{"status":"success","data":"{\"locate\":\"...\"}","md5":...}` ([16.5](https://github.com/easysoft/zentaopms/blob/zentaopms_16.5/lib/base/front/front.class.php#L994), [18.12](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/lib/base/front/front.class.php#L1041)). In `RUN_MODE == 'api'`, assign sends `{"status":"success","data":<bugID>}` instead. | `js::error` returns `{"status":"success","data":"{\"result\":\"fail\",\"message\":...}"}` ([16.5](https://github.com/easysoft/zentaopms/blob/zentaopms_16.5/lib/base/front/front.class.php#L863), [18.12](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/lib/base/front/front.class.php#L903)). |
| 21.7.9 | Assign `{"result":"success","message","closeModal":true,"load":true}`. Confirm goes through [responseAfterOperate](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/bug/zen.php#L2133): `{"result":"success","message",...}`. | `{"result":"fail","message":...}` through [send](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/framework/base/control.class.php#L1094). |

`decodeLegacyResponse` plus `#writeForm` already handle every shape, including a fail nested inside a `status: success` envelope. `message` is often an object of field errors (`dao::getError()`), so `getSafeRemoteMessage` returns nothing and the generic rejection text appears. That is acceptable but could be improved. A GET of the form route returns the view variables (`bug`, `users`, ...) as the same stringified `data` envelope ([18.12 parseJSON](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/framework/base/control.class.php#L682), [21.7.9 parseJSON](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/framework/base/control.class.php#L687)). This is source evidence only. The network envelope was not executed.

## Preconditions

| Version | `isClickable` | Server-side enforcement on POST |
| --- | --- | --- |
| [16.5](https://github.com/easysoft/zentaopms/blob/zentaopms_16.5/module/bug/model.php#L2723) | `confirmbug`: `status == 'active' && confirmed == 0`. `assignTo`: always true. | None for confirm or assign. |
| [18.12](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/module/bug/model.php#L3217) | Same as 16.5. | Confirm: none. Assign: model no-op on closed, still reports success and logs an action. |
| [21.7.9](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/bug/model.php#L1936) | `confirm`: `status == 'active' && confirmed == 0`. `assignto`: `status != 'closed'`. | Confirm: none. Assign: [controller skips](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/bug/control.php#L368) on closed but returns success. |

Since a disallowed write can silently "succeed", gate the actions on the client from fresh bug data: confirm when `active` and unconfirmed, assign when not closed. Privileges (`bug-confirmBug` or `bug-confirm`, and `bug-assignTo`) are still checked by the server.

## The `confirmed` field

`confirmed` is a `tinyint` column defaulting to 0 ([16.5 schema](https://github.com/easysoft/zentaopms/blob/zentaopms_16.5/db/zentao.sql#L184), [18.12](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/db/zentao.sql#L320), [21.7.9](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/db/zentao.sql#L355)). None of the client's sources reformat it:

- REST v1 `GET /bugs/{id}` formats only dates, users, `mailto` and `deleted`, so `confirmed` passes through raw ([21.7.9 entry](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/api/v1/entries/bug.php#L81), same list in [16.5](https://github.com/easysoft/zentaopms/blob/zentaopms_16.5/api/v1/entries/bug.php#L80) and [18.12](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/api/v1/entries/bug.php#L81)).
- v2 `GET /bugs/{id}` responds with the view's `bug` ([apiv2 routes](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/config/apiv2.php#L63)), which comes from `t1.*` ([fetchBugInfo](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/bug/tao.php#L15)).
- `user-bug-*` lists use `getUserBugs` with `t1.*` ([16.5](https://github.com/easysoft/zentaopms/blob/zentaopms_16.5/module/bug/model.php#L1545), [18.12](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/module/bug/model.php#L1779), [21.7.9](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/bug/model.php#L895)), and `bug-browse` lists also select `t1.*`.

Whether PDO returns `0` or `"0"` depends on the PHP/PDO configuration, not ZenTao, so the JSON type is unverified. Accept both and treat any other value as unknown.

## REST alternatives

| API | Status |
| --- | --- |
| v1 `POST /bugs/:id/confirm`, `/bugs/:id/assign` | Routed in [16.5](https://github.com/easysoft/zentaopms/blob/zentaopms_16.5/config/routes.php#L64), [18.12](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/config/routes.php#L75) and [21.7.9](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/config/apiv1.php#L79). 16.5 has no `bugassign.php` entry, so assign is broken. The [16.5 confirm entry](https://github.com/easysoft/zentaopms/blob/zentaopms_16.5/api/v1/entries/bugconfirm.php#L37) formats an undefined `$story`, which breaks the response after the write. [18.12 confirm](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/api/v1/entries/bugconfirm.php#L21) forwards only the body's fields, so `mailto` is blanked when omitted. [21.7.9 confirm](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/api/v1/entries/bugconfirm.php#L21) backfills `assignedTo,mailto,comment,pri,type,status,deadline` from the current bug and is safe. [21.7.9 assign](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/api/v1/entries/bugassign.php#L21) does not backfill, so omitting `mailto` clears it. |
| v2 | Not present in 18.12. In 21.7.9, [routeV2](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/framework/api/router.class.php#L300) dispatches `POST /bugs/{id}/confirm` or `/assignTo` generically to the controller with a JSON body. Original values are merged only for `create`/`edit` ([setFormData](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/framework/api/router.class.php#L630)), so it has the same blanking risk as a partial classic POST. Official v2 documentation was not checked. |

None of these beats the classic route plus a full echoed form across versions.

## Assignable users

Server form lists:

- 16.5 assign uses project or execution team members in those tabs, otherwise [`getPairs('noclosed', assignedTo)`](https://github.com/easysoft/zentaopms/blob/zentaopms_16.5/module/bug/control.php#L1282).
- 18.12 assign in the project/execution tab uses the execution team, then the project team, then product members, then all users ([source](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/module/bug/control.php#L1632)). Otherwise it uses `getPairs('devfirst|noclosed')`.
- 21.7.9 is the same, through [getAssignedToPairs](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/bug/zen.php#L310).
- Confirm lists all users with `getPairs('noclosed', assignedTo)` in every version.

`noclosed` only drops the pseudo-user `closed`. [getPairs](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/user/model.php#L247) returns all undeleted internal users in the vision, keyed by account. Which tab a token `.json` request resolves to is unverified. Expect the all-users list.

`apps/dev-toolkit/src/MemberPicker.ts` lists the organization directory from `listMembers()` (`api.php/v1/users?browse=inside`, all undeleted internal users; see [zentao-identity-and-member-directory.md](zentao-identity-and-member-directory.md)). That is essentially the server's default assign list. It needs `company-browse` privilege, which the form's `users` map does not. As written, the picker is a "switch viewed user" picker: it has a fixed "my work items" first entry and its own title and placeholder. To reuse it for assign, parameterize the title and the self entry, and feed it the form's `users` map (account to name, minus `''`/`closed`). Fall back to the directory when needed. Values sent as `assignedTo` must be accounts.

## Compatibility limits

These tagged sources set the contracts for those versions only. They do not cover every edition, custom workflow field (biz `checkFlow` or extra form config) or intermediate release. Not verified: the JSON numeric type of `confirmed`, the exact network envelope of a token-authenticated GET form, and which `app->tab` a `.json` request uses. Never auto-retry a POST after an ambiguous timeout.
