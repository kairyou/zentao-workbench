# ZenTao comment editing (`action-editComment`)

Date: 2026-12-11. Evidence is official EasySoft source code (`zentaopms_16.5`, `zentaopms_18.12`, and `zentaopms_21.7.9_20260303`), not a live customer-server test.

## Recommendation

Use `POST action-editComment-<actionID>.json` with form fields `lastComment` (required, non-empty text or `<img ...>` HTML) and optional `uid` (32-char hex string from `file-ajaxUpload-<uid>.json` when adding new screenshots in the same session).

Because server-side `action::editComment` in inspected versions through 21.7.9 (and CVE-2026-111346 through 22.6) does **not** verify that `actionID` is the last action, owned by the caller, or attached to the target work item, the client **must** re-read the classic item view (`task-view-<id>.json`, `bug-view-<id>.json`, or `story-view-<id>.json`) immediately before posting and refuse the write unless all eligibility checks pass.

## Endpoint and form contract

| Source | Route and fields | Validation and response |
| --- | --- | --- |
| [16.5 action/control.php](https://github.com/easysoft/zentaopms/blob/zentaopms_16.5/module/action/control.php#L152-L165) | `POST action-editComment-<actionID>.json`, form fields `lastComment`, optional `uid`. No GET view (`GET` falls directly into empty-comment failure). | Requires `trim(strip_tags($lastComment, '<img>')) !== ''`. Returns `{result:'fail',message}` on empty input, `{result:'success',locate:'reload'}` on success. |
| [18.12 action/control.php](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/module/action/control.php#L392-L420) | Same POST route and fields (`lastComment`, `uid`). GET renders edit modal. | Same empty check. Returns `{status:'success',closeModal:true,callback:...}` or `{result:'success',locate:'reload',load:true,closeModal:true}`. |
| [21.7.9 action/control.php](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/action/control.php#L363-L405), [config/form.php](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/action/config/form.php#L6-L10) | Same POST route and form schema (`lastComment` required string, `uid` optional string, optional `deleteFiles`/`renameFiles`). | Same empty check (`trim(strip_tags(..., '<img>')) !== ''`). Returns `{status:'success',...}` or `{result:'success',locate:'reload'}` on success; `{result:'fail',message}` if empty or action missing. |

### Update behavior and inline images

- [16.5 updateComment](https://github.com/easysoft/zentaopms/blob/zentaopms_16.5/module/action/model.php#L1607-L1621), [18.12 updateComment](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/module/action/model.php#L2462-L2476), and [21.7.9 updateComment](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/action/model.php#L1869-L1901) all run `file->processImgURL(..., 'comment', $uid)`, update `zt_action.date` and `zt_action.comment`, and call `file->updateObjectID($uid, $action->objectID, $action->objectType)`.
- When reading actions, [21.7.9 action/model.php getList](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/action/model.php#L274) calls `file->setImgSize($action->comment, ...)`, which expands stored `{123.png}` placeholders into local `file-read` URLs ([21.7.9 setImgSize](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/file/model.php#L579-L594)).
- On save, [21.7.9 processImgURL](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/file/model.php#L814-L851) rewrites local `file-read` URLs back to `{123.png}` when there is a literal space after the closing `src` quote (`<img src="/zentao/file-read-123.png" alt="screenshot" />`). Existing inline images from the original comment therefore round-trip without re-uploading if their original local route is kept intact.
- Do not call `GET action-editComment-<actionID>.json` to probe support or load text, because 16.5 treats GET as a failed empty submission.

## ZenTao Web eligibility rules

Both 18.12 and 21.7.9 enforce the exact same UI eligibility rule:

- [18.12 action.html.php](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/module/common/view/action.html.php#L54):
  `end($actions) == $action && trim($action->comment) != '' && $action->actor == $this->app->user->account && common::hasPriv('action', 'editComment')`
- [21.7.9 action/model.php buildActionList](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/action/model.php#L1002-L1007):
  `strlen(trim($action->comment)) !== 0 && $endAction->id == $action->id && $action->rawActor == $account && common::hasPriv('action', 'editComment')`

Key implications:

1. **Last action overall, not last commented action**: Any subsequent action (even without a comment, such as assigning or editing a field) locks earlier comments.
2. **Non-empty `comment` field**: History entries with empty `comment` (pure status/field changes) are not editable comments.
3. **Author must be the signed-in account**:
   - Classic `.json` views (`task-view-<id>.json`, `bug-view-<id>.json`, `story-view-<id>.json`) expose raw account names in `action.actor` plus a separate `users` dictionary.
   - REST v1 detail routes (`api.php/v1/tasks/<id>`, `api.php/v1/bugs/<id>`) run [processActionForAPI](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/action/model.php#L2077-L2104), which overwrites `action.actor` with the display `realname` and omits `rawActor`. Display-name matching alone is ambiguous if two users share a realname; pre-write verification against `<kind>-view-<id>.json` resolves the true `actor` account.
4. **Privilege enforcement**: `action/editComment` privilege is checked by ZenTao's access-control router; unauthorized accounts receive a permission failure / deny page.

## Client safety boundaries

1. **Never accept an arbitrary `actionID` from the Webview**: `editComment(kind, id, actionId, comment, uid)` must belong to the target `(kind, id)` and re-read `<kind>-view-<id>.json` (with `allowRefresh: !uid` so uploaded images stay bound to the same session) before posting.
2. **Verify all 4 guards before posting**:
   - `actionId` is a positive integer present in `actions`.
   - `actionId` is the last item in `actions` (note: respect `actions` ordering by comparing the final entry / max ID consistently; `getList` defaults to `date_asc, id_asc`).
   - `action.actor` matches the signed-in account case-insensitively.
   - `action.comment` is non-empty.
3. **Preserve existing image URLs safely**: Only allow existing image URLs that appeared in the target comment's own server-returned HTML, validated as same-origin local routes; reject external origins, credentials, or injected HTML.
4. **No auto-retry after write POST**: Follow existing `#writeForm` semantics (`allowRefresh: false`), preserve the user's edit draft on failure, and refresh detail after success.
