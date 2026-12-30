# ZenTao identity and member directory

Checked 2026-09-28 against official source at 18.13 (`b4e44fceb89044dd2efc3af55d490988a0075456`) and 22.6 (`d5bfff8c91cea48018275381e0a127ed6fa5c79f`). Evidence covers response shapes and permissions in these versions.

## Current user

Both versions implement `GET api.php/v1/user` as the authenticated user's profile. Its body is `{ "profile": { "id": 123, "account": "example", "realname": "Example", ... } }`. The entry calls `user->getById($this->app->user->account)`, removes the password, and returns `profile`. It does not require listing company users. The REST `send()` method directly JSON-encodes its argument; this is not the classic stringified `data` envelope. A normalizer accepting only a flat user or `user` property therefore discards the real numeric ID.

Sources: [18.13 current user](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/api/v1/entries/user.php#L23-L77), [22.6 current user](https://github.com/easysoft/zentaopms/blob/d5bfff8c91cea48018275381e0a127ed6fa5c79f/api/v1/entries/user.php#L23-L72), [direct response serialization](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/framework/api/entry.class.php#L209-L219).

`POST api.php/v1/tokens` returns only `token`, not a profile. The classic read-only `my-profile.json` controller is another supported identity source: it looks up the authenticated account and assigns `view.user`, without depending on the company directory. Reading identity through this controller is separate from choosing a unified `user-*` work-item query family.

Sources: [token response](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/api/v1/entries/tokens.php#L23-L36), [18.13 profile](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/my/control.php#L1512-L1527), [22.6 profile](https://github.com/easysoft/zentaopms/blob/d5bfff8c91cea48018275381e0a127ed6fa5c79f/module/my/control.php#L1641-L1655).

22.6 explicitly maps v1 `/user` to the current-user entry and `/users/:id` to the specified-user entry. Its v2 routes instead explicitly map `/users` to company browsing and `/users/:userID` to user profile; there is no explicit singular `/user` current-profile alias in that configuration. Do not infer that changing `v1` to `v2` preserves the current-user contract.

Sources: [v1 routes](https://github.com/easysoft/zentaopms/blob/d5bfff8c91cea48018275381e0a127ed6fa5c79f/config/apiv1.php#L111-L113), [v2 routes](https://github.com/easysoft/zentaopms/blob/d5bfff8c91cea48018275381e0a127ed6fa5c79f/config/apiv2.php#L356-L357).

## Member directory

A common named-parameter request for the reviewed versions is:

```text
GET api.php/v1/users?full=1&browse=inside&type=bydept&order=id_asc&limit=100&page=1
```

It returns `{ "page": 1, "total": N, "limit": 100, "users": [...] }`, with `id`, `account`, `realname`, and `pinyin` in each full user. Read all pages and validate completeness. Project or execution team discovery is not a prerequisite.

| Version | Default GET /users | full=1 |
| --- | --- | --- |
| 18.13 | Full records, requires `company-browse` privilege | Same; parameter is ignored |
| 22.6 | Only `account` and `realname`; no numeric ID | Full records, requires `company-browse` privilege |

A denied full directory returns HTTP 400 with `error: no company-browse priv.` in both inspected implementations. Do not turn this into an empty successful directory. Conversely, accepting newer default limited records and dropping rows without IDs would silently empty a valid response.

Sources: [18.13 list and permission](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/api/v1/entries/users.php#L23-L53), [22.6 list, full flag, and permission](https://github.com/easysoft/zentaopms/blob/d5bfff8c91cea48018275381e0a127ed6fa5c79f/api/v1/entries/users.php#L23-L58).

The list delegates to `company->getUsers(..., deptID=0, ...)`. Root department 0 yields an empty department filter, so it selects all undeleted internal users within the current vision. It does not mean only users whose department equals 0. The classic company-browse route uses this same model. Thus this source is an organization directory, not the authenticated user's project team. A future project/team filter needs an explicit selected project or execution rather than assuming each user has one team.

Sources: [18.13 company model](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/company/model.php#L78-L85), [18.13 root department](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/dept/model.php#L281-L289), [18.13 directory conditions](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/dept/model.php#L381-L392), [22.6 root department](https://github.com/easysoft/zentaopms/blob/d5bfff8c91cea48018275381e0a127ed6fa5c79f/module/dept/model.php#L109-L116), [22.6 directory conditions](https://github.com/easysoft/zentaopms/blob/d5bfff8c91cea48018275381e0a127ed6fa5c79f/module/dept/model.php#L338-L348).

## Search and alternatives

`user-ajaxGetMore` reads base64-encoded `params`, calls `getPairs`, then matches `search` with case-insensitive substring checks against the returned key and display name. Results are capped by `config.maxCount` and returned as `{value,text}` rows, without page metadata. `getPairs` supports `useid`, but that changes the key from account to numeric ID; it does not produce a complete id/account/name record. This is not a simpler replacement for the paged full directory, and it does not implement transliteration of Chinese search text.

Sources: [18.13 picker endpoint](https://github.com/easysoft/zentaopms/blob/b4e44fceb89044dd2efc3af55d490988a0075456/module/user/control.php#L1385-L1415), [22.6 picker endpoint](https://github.com/easysoft/zentaopms/blob/d5bfff8c91cea48018275381e0a127ed6fa5c79f/module/user/control.php#L1225-L1255), [22.6 pair fields and key](https://github.com/easysoft/zentaopms/blob/d5bfff8c91cea48018275381e0a127ed6fa5c79f/module/user/model.php#L264-L310).

The full REST directory exposes `pinyin`, but the inspected endpoint does not accept a free-text search argument. Client-side matching can use account, real name, server-provided pinyin, and locally generated phonetic keys when needed. Supporting full pinyin or initials is an explicit client feature; it should not be claimed merely because a picker performs fuzzy matching over Chinese characters. Permission errors, loading, an empty directory, and no search matches need distinct presentation.
