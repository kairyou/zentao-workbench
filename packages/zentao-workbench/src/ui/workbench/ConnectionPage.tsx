import type { ExtensionViewState } from "@zentao-workbench/protocol";
import { useEffect, useLayoutEffect, useState } from "react";
import { ArrowLeftIcon, DeleteIcon } from "tdesign-icons-react";
import { Button, Form, Input, InputNumber, Select, Switch } from "tdesign-react";
import { useWorkbenchBridge } from "./bridge";
import { ErrorBanner } from "./ErrorBanner";

interface ConnectionFormData {
  dueSoonDays: number;
  baseUrl: string;
  account: string;
  password: string;
  pollIntervalMinutes: number;
}

const refreshInputProps = { placeholder: "请选择刷新间隔", "aria-label": "列表自动刷新" };

export function ConnectionPage({
  state,
  canGoBack = false,
  embedded = false,
  section = "connection",
}: {
  state: ExtensionViewState;
  canGoBack?: boolean;
  embedded?: boolean;
  section?: string;
}): React.JSX.Element {
  const {
    postMessage,
    panelControls,
    persistentCredentials,
    canManageReminders,
    backgroundListRefresh,
    scrollContainer,
    settingsHeaderActions,
    settingsFooter,
  } = useWorkbenchBridge();
  const showBack = !embedded && canGoBack;
  const Page = embedded ? "div" : "main";
  useLayoutEffect(() => {
    if (embedded) return;
    const scroll = scrollContainer ?? document.documentElement;
    scroll.scrollTop = 0;
  }, [embedded, scrollContainer]);
  const [form] = Form.useForm();
  // The Webview never receives the saved password. An empty field keeps it for the same server
  // and account; the Host requires a new password when either changes.
  const identity = `${state.connection.profile.baseUrl}:${state.connection.profile.account}`;
  const [editedIdentity, setEditedIdentity] = useState<string>();
  const keepsSavedPassword = state.connection.hasSavedPassword && editedIdentity !== identity;
  useEffect(() => {
    if (!state.connection.hasSavedPassword) form?.setFieldsValue({ password: "" });
  }, [state.connection.hasSavedPassword, form]);
  const initialData: ConnectionFormData = {
    dueSoonDays: state.connection.profile.dueSoonDays,
    baseUrl: state.connection.profile.baseUrl,
    account: state.connection.profile.account,
    password: "",
    pollIntervalMinutes: state.connection.profile.pollIntervalMinutes,
  };
  return (
    <Page className={embedded ? "app-shell" : "app-shell connection-settings-page"}>
      {!embedded && (
        <header className="connection-settings-heading">
          <div className="connection-settings-title">
            {showBack && (
              <Button
                className="connection-settings-back"
                variant="text"
                shape="square"
                type="button"
                icon={<ArrowLeftIcon />}
                aria-label="返回"
                title="返回"
                onClick={() => postMessage({ type: "connection/hide-settings" })}
              />
            )}
            <h1>{state.connection.hasSavedPassword ? "禅道设置" : "连接禅道"}</h1>
          </div>
          {settingsHeaderActions ? (
            <div className="connection-settings-header-actions">{settingsHeaderActions}</div>
          ) : null}
        </header>
      )}
      <section className="connection-settings-card" hidden={embedded && section === "offline"}>
        {!embedded && !state.connection.hasSavedPassword ? (
          <p className="connection-intro muted">
            输入禅道地址和账号以同步个人任务, Bug 与项目工作项.
          </p>
        ) : null}
        {state.connection.error ? <ErrorBanner>{state.connection.error}</ErrorBanner> : null}
        <Form
          key={`${initialData.baseUrl}:${initialData.account}`}
          form={form}
          labelAlign="top"
          initialData={initialData}
          onValuesChange={(changed) => {
            if ("baseUrl" in changed || "account" in changed) {
              setEditedIdentity(identity);
              form?.setFieldsValue({ password: "" });
            }
          }}
          rules={{
            baseUrl: [{ required: true, message: "请输入禅道地址" }],
            account: [{ required: true, message: "请输入用户名" }],
            password: keepsSavedPassword ? [] : [{ required: true, message: "请输入密码" }],
          }}
          onSubmit={({ validateResult, fields }) => {
            if (embedded && section === "sync") {
              postMessage({
                type: "settings/sync",
                dueSoonDays: Math.max(
                  0,
                  Math.min(30, Number(form?.getFieldValue("dueSoonDays")) || 0),
                ),
              });
              return;
            }
            if (validateResult !== true) return;
            const data = fields as ConnectionFormData;
            postMessage({
              type: "connection/save",
              profile: {
                ...state.connection.profile,
                baseUrl: data.baseUrl,
                account: data.account,
                pollIntervalMinutes: Math.max(15, Number(data.pollIntervalMinutes) || 60),
                dueSoonDays: Math.max(0, Math.min(30, Number(data.dueSoonDays) || 0)),
              },
              password: data.password,
            });
          }}
        >
          <div className="connection-settings-group" hidden={embedded && section === "sync"}>
            {!embedded && state.connection.hasSavedPassword && <h2>连接</h2>}
            <Form.FormItem label="禅道地址" name="baseUrl">
              <Input placeholder="https://zentao.example.com" />
            </Form.FormItem>
            <div className="connection-credentials-grid">
              <Form.FormItem label="用户名" name="account">
                <Input autocomplete="username" placeholder="请输入禅道用户名" />
              </Form.FormItem>
              <Form.FormItem
                label="密码"
                name="password"
                help={
                  persistentCredentials
                    ? "密码只保存在宿主的加密凭据存储中, 不在此回显."
                    : "密码仅用于当前会话, 重启后需重新连接."
                }
              >
                <Input
                  type="password"
                  autocomplete="current-password"
                  aria-label="禅道密码"
                  placeholder={keepsSavedPassword ? "已保存, 留空则继续使用" : "请输入禅道密码"}
                />
              </Form.FormItem>
            </div>
          </div>
          <div className="connection-settings-group" hidden={embedded && section === "connection"}>
            {!embedded && <h2>列表偏好</h2>}
            <div className="connection-preferences-grid">
              <Form.FormItem
                label="列表自动刷新"
                help={
                  canManageReminders
                    ? "仅在面板可见时定时更新. 关闭后, 打开面板仍会检查更新. 提醒每 15 分钟独立检查."
                    : backgroundListRefresh
                      ? "当前个人列表可在后台定时更新. 其他成员的列表在可见时更新."
                      : "个人视角的列表可见时定时更新. 重新打开面板时会检查更新."
                }
              >
                <div>
                  <Select
                    inputProps={refreshInputProps}
                    value={state.listRefreshMinutes ?? 5}
                    options={[
                      { label: "关闭", value: 0 },
                      ...[2, 5, 10, 15].map((value) => ({ label: `${value} 分钟`, value })),
                    ]}
                    onChange={(value) =>
                      postMessage({ type: "settings/list-refresh", minutes: Number(value) })
                    }
                  />
                </div>
              </Form.FormItem>
              <Form.FormItem
                label={canManageReminders ? "临近截止提醒(天)" : "即将到期(天)"}
                name="dueSoonDays"
              >
                <InputNumber min={0} max={30} decimalPlaces={0} />
              </Form.FormItem>
            </div>
          </div>
          <div className="form-actions connection-settings-actions">
            {(panelControls || (embedded && section === "connection")) &&
            state.connection.hasSavedPassword ? (
              <Button
                className="connection-sign-out"
                variant="text"
                type="button"
                onClick={() => postMessage({ type: "connection/sign-out" })}
              >
                退出登录
              </Button>
            ) : null}
            <Button
              theme="primary"
              type={embedded && section === "sync" ? "button" : "submit"}
              onClick={() => {
                if (embedded && section === "sync")
                  postMessage({
                    type: "settings/sync",
                    dueSoonDays: Math.max(
                      0,
                      Math.min(30, Number(form?.getFieldValue("dueSoonDays")) || 0),
                    ),
                  });
              }}
            >
              {embedded && section === "sync"
                ? "保存同步设置"
                : state.connection.hasSavedPassword
                  ? "保存设置"
                  : "连接并保存"}
            </Button>
          </div>
        </Form>
      </section>
      {embedded && section === "offline" ? (
        <section className="cache-settings">
          <div className="cache-settings-header">
            <h2>离线与存储</h2>
            <span className="cache-usage-badge">
              已占用 {((state.workbench.offlineCacheBytes ?? 0) / 1024 / 1024).toFixed(1)} MB
            </span>
          </div>
          <p>只保存当前登录账号自己的工作项. 其他成员的数据不保留为离线快照.</p>
          <p className="muted">
            最多 100 份详情, 总容量 200 MB, 优先清理久未访问的内容. 图片随详情保存.
          </p>
          <div className="offline-preference">
            <div className="offline-preference-copy">
              <span>后台准备我的待处理详情</span>
              <p className="muted">每轮最多 30 项, 仅包含指派给自己的未完成任务和激活 Bug.</p>
            </div>
            <Switch
              value={state.workbench.offlinePrefetch ?? true}
              onChange={(enabled) =>
                postMessage({ type: "settings/prefetch", enabled: Boolean(enabled) })
              }
            />
          </div>
          <div className="form-actions">
            <Button
              variant="outline"
              icon={<DeleteIcon />}
              onClick={() => postMessage({ type: "settings/clear-offline" })}
            >
              清理离线缓存
            </Button>
          </div>
        </section>
      ) : null}
      {!embedded && settingsFooter}
    </Page>
  );
}

export function ConnectionFailure({ state }: { state: ExtensionViewState }): React.JSX.Element {
  const { postMessage } = useWorkbenchBridge();
  return (
    <main className="centered-state failure-state">
      <section className="failure-card">
        <h2>暂时无法连接禅道</h2>
        {state.connection.error ? <ErrorBanner>{state.connection.error}</ErrorBanner> : null}
        <div className="inline-actions">
          <Button theme="primary" onClick={() => postMessage({ type: "connection/retry" })}>
            重试
          </Button>
          <Button
            variant="outline"
            onClick={() => postMessage({ type: "connection/show-settings" })}
          >
            重新配置
          </Button>
        </div>
      </section>
    </main>
  );
}
