# ZenTao resolved build options

Date: 2026-09-29. Evidence is official EasySoft source at 16.5, 18.12 and 21.7.9.

## Recommendation

Use one searchable resolved-build selector without an All button. Prefer the options supplied by the Bug resolve form itself, which already loads the product/branch's broad selection. Normalize options in `zentao-client`; never render upstream HTML in the Webview. Preserve server IDs, including `trunk`, and labels. Loading a form/options must remain a GET and must not perform a lifecycle write.

`build-ajaxGetProductBuilds-1-openedBuild-trunk-0-0-all.html` addresses affected builds (`openedBuild`), not resolved builds (`resolvedBuild`). The controller supports both fields. JSON is explicitly supported, so HTML parsing is unnecessary for the inspected versions.

## Product Ajax contract

| Version | `ajaxGetProductBuilds` arguments | `resolvedBuild` response |
| --- | --- | --- |
| [16.5 control](https://github.com/easysoft/zentaopms/blob/zentaopms_16.5/module/build/control.php#L352) | `productID, varName, build='', branch='all', index=0, type='normal'` | JSON view: ID-to-label object. HTML view: single select. |
| [18.12 control](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/module/build/control.php#L429) | Same, plus `extra=''` | JSON view: ID-to-label object. HTML view: single select plus All button. |
| [21.7.9 control](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/build/control.php#L233) | `productID, varName, build='', branch='all', type='normal'` | JSON view: ID-to-label object. Other view: JSON picker items with release labels. |

PATH_INFO examples for product 1, branch 0, selected trunk, broad options:

- 16.5/18.12: `build-ajaxGetProductBuilds-1-resolvedBuild-trunk-0-0-all.json`.
- 21.7.9: `build-ajaxGetProductBuilds-1-resolvedBuild-trunk-0-all.json`.

The `index` positional argument disappeared in 21.7.9. Do not reuse the old positional URL unconditionally: it would set `type` to `0`, restoring the normal filter. Exact routing prefixes and query routing must follow the client's existing deployment handling.

For resolved builds, normal mode uses `noterminate,nodone,withbranch` in 16.5 and adds `noreleased` in 18.12/21.7.9. All mode removes `noterminate,nodone`; it does not mean every build across every product or branch. The selected product/branch still constrains the options.

The [16.5 model](https://github.com/easysoft/zentaopms/blob/zentaopms_16.5/module/build/model.php#L194) excludes builds without a release when their associated execution is done under `nodone`, and terminated releases under `noterminate`. Product Ajax in 18.12/21.7.9 passes `objectType='project'`, so the joined object's status is the project's. The [18.12 model](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/module/build/model.php#L245) and [21.7.9 model](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/build/model.php#L305) also handle release/shadow options and branch filtering. `noreleased` suppresses component build entries replaced by a release's shadow build; it must not be described as simply excluding every released version.

## Actual resolve dialog

| Version | Resolve form options |
| --- | --- |
| [16.5 resolve controller](https://github.com/easysoft/zentaopms/blob/zentaopms_16.5/module/bug/control.php#L1572) | `getBuildPairs(productID, bug.branch, 'withbranch')`, assigned to `view.builds`. |
| [18.12 resolve controller](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/module/bug/control.php#L1966) | `getBuildPairs(productID, bug.branch, 'withbranch,noreleased')`, assigned to `view.builds`. |
| [21.7.9 resolve controller](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/bug/control.php#L507) | `getBuildPairs([productID], bug.branch, 'withbranch,noreleased,nofail')`, then `addReleaseLabelForBuilds`, assigned to `view.builds`. |

These resolve forms do not apply the normal Ajax `nodone/noterminate` filter and do not offer an All button beside this field: [16.5 view](https://github.com/easysoft/zentaopms/blob/zentaopms_16.5/module/bug/view/resolve.html.php#L43), [18.12 view](https://github.com/easysoft/zentaopms/blob/zentaopms_18.12/module/bug/view/resolve.html.php#L45), [21.7.9 UI](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/bug/ui/resolve.html.php#L90). The older forms also offer create-build functionality, which is separate from selecting an existing version.

The [21.7.9 picker conversion](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/build/model.php#L951) returns `{value,text,keys,content?}` items; `keys` includes ID, name and pinyin. Use `value`, `text` and optional search keys, discarding HTML `content`. Earlier `view.builds` uses ID-to-label pairs. `trunk` is supplied by the model; older models also include an empty option.

Ajax `type=all` approximates the old resolve form's scope, but is not identical to 21.7.9: the form's `nofail` filters failed releases in [getRelatedReleases](https://github.com/easysoft/zentaopms/blob/zentaopms_21.7.9_20260303/module/build/model.php#L430), while the Ajax resolved-build branch omits that flag. Therefore form-provided options are preferable to guessing client-side eligibility from an Ajax label map. Test the existing client's GET form JSON envelope handling before using `view.builds`; this note confirms controller/view data, not an independently executed network response envelope.

## Compatibility limits

These three tagged sources establish contracts at those versions, not every edition, custom extension or intermediate release. Permission/login/error responses must remain errors rather than silently becoming an empty successful option list. Preserve the entered selection on loading failure and show a useful retry/fallback state. No lifecycle action may be performed automatically while loading options.
