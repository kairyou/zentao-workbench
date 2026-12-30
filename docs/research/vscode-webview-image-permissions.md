# VSCode Webview 图片权限

排查日期: 2026-09-09. 验证环境: Windows, VSCode 1.136.2.

## 结论

Bug 详情图片以 Node fs 写入 `globalStorageUri.fsPath/zentao-images`, 加载时经 `Uri.file` 和 `asWebviewUri` 转换. 原来的 `localResourceRoots` 直接包含 `globalStorageUri`, 但真实 Extension Host 测试日志显示其 scheme 为 `vscode-userdata`. 图片请求的 scheme 为 `file`, 授权失败, 返回 401.

- [VSCode resourceLoading.ts](https://github.com/microsoft/vscode/blob/1.136.2/src/vs/workbench/contrib/webview/browser/resourceLoading.ts): 读取文件前通过 `getResourceToLoad` 检查 URI 是否属于授权根目录; 不匹配返回 `AccessDenied`.
- [VSCode Webview URI 转换](https://github.com/microsoft/vscode/blob/1.136.2/src/vs/workbench/contrib/webview/common/webview.ts): 资源的 scheme 和 authority 编码在 `vscode-resource.vscode-cdn.net` 主机名中. 该地址由 service worker 接管, 不代表图片上传到外部 CDN.
- [VSCode service worker](https://github.com/microsoft/vscode/blob/1.136.2/src/vs/workbench/contrib/webview/browser/pre/service-worker.js): 主进程返回 401 时生成 Unauthorized 响应. 此响应不是禅道服务器认证结果.

## 修复与验证

统一从本地文件路径生成图片缓存根 URI, 下载路径与 Webview 授权共用同一函数. 只授权 `zentao-images`, 不开放整个 globalStorage. 不改 CSP, 不改变禅道登录或 TLS 设置.

真实 Webview 回归覆盖旧 `vscode-userdata` 根拒绝 `file` 图片请求, 新 `file` 根允许 PNG 渲染, 同时保持缓存目录外文件不可访问. 路径包含点号和空格. 测试不访问真实禅道或使用真实附件.
