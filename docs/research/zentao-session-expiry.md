# ZenTao session expiry on legacy routes

Date: 2026-10-26. Evidence is official EasySoft source, not a live server test.

## Finding

The `Token` header is a PHP session id. When that session has ended, `api.php` REST routes answer 401, but legacy `*.json` routes (user lists, comment and lifecycle forms, file upload) answer **HTTP 200** with a redirect to the login page:

```json
{"status":"success","data":"{\"locate\":\"/zentao/user-login-<referer>.json\"}","md5":"..."}
```

With `requestType=GET` the locate is `index.php?m=user&f=login&...` instead. Only a request carrying `X-Requested-With: XMLHttpRequest` gets `{"result":false,"message":<loginTimeout>}`; the client does not send that header.

The check runs in `checkPriv` before the module method, so a refused write did not run.

## Sources

- The router restores the session from the header, without validating it: [18.12 router](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/framework/base/router.class.php#L1123).
- When the user is not logged in, `checkPriv` ends with `js::locate(createLink('user', 'login', ...))`: [18.12](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/module/common/model.php#L2611-L2629), [21.7.9](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/common/model.php#L1201-L1214).
- `js::locate` in the JSON view returns `status: success` with the locate in `data`: [18.12 front](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/lib/base/front/front.class.php#L1041-L1061).
- ZenTao sets no session lifetime of its own. It uses PHP `session.gc_maxlifetime`, 1440 seconds by default, and garbage collection is probabilistic: [18.12 config](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/config/config.php).

## Consequence

Without detection, an ended session looked like a malformed list ("分页信息无效"), and a refused write was parsed as success. The client now treats a 2xx response whose locate points at user-login as an ended session: it signs in again and retries a read once, and fails a write with `session_expired` without resubmitting it.
