# 禅道软件需求接口

核对日期: 2026-09-09. 来源为 easysoft/zentaopms 官方源码的 master 分支, 不同安装版本仍需实测.

- [my/control.php](https://github.com/easysoft/zentaopms/blob/master/module/my/control.php): `work(mode, browseType, param, orderBy, recTotal, recPerPage, pageID)` 转发到 `story`. 默认 `assignedTo`, 软件需求类型明确为 `story`, 返回 `stories` 和 `pager`. 使用 `my-work-story-assignedTo-0-id_asc-0-100-{page}.json` 分页, 不把首页当完整列表.
- [story/control.php](https://github.com/easysoft/zentaopms/blob/master/module/story/control.php): `view(storyID, version, param, storyType)` 默认 `storyType=story`, 检查产品访问权限, 返回 `story`, `product`, `actions` 等. 本次通过 `story-view-{id}.json` 读取.
- [story/model.php](https://github.com/easysoft/zentaopms/blob/master/module/story/model.php): `getByID` 读取当前版本的 `spec` 与 `verify`, 关联 `tasks` 按 execution 分组. 客户端将分组归一化为任务引用列表.
- 评论复用现有 `action-comment-{kind}-{id}.json` 协议, 仅显式提交时发送 POST. 需求只提供评论和打开 `story-edit-{id}.html`, 不猜测评审, 变更或关闭所需字段.

以上记录 `my-work` 的接口行为. 当前列表采用统一用户 ID 查询, 路由差异见[个人与成员接口兼容性](zentao-personal-member-api-compatibility.md), 加载与刷新规则见[工作台设计](../changes/vscode-workbench.md).
