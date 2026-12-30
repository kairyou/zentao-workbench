import type { ModelFieldOptions } from "@zentao-workbench/protocol";
import { connectWebview, getVsCodeApi } from "@zentao-workbench/vscode-core/webview";
import { CommitCliFields } from "@zentao-workbench/workbench/commit-cli-fields";
import {
  COMMIT_API_PROTOCOLS,
  COMMIT_SOURCE_OPTIONS,
  type CommitCatalog,
} from "@zentao-workbench/workbench/commit-types";
import { PromptEditor } from "@zentao-workbench/workbench/prompt-editor";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CheckCircleIcon, FileSearchIcon, RefreshIcon, SaveIcon } from "tdesign-icons-react";
import {
  Alert,
  AutoComplete,
  Button,
  Collapse,
  Dialog,
  Form,
  Input,
  InputNumber,
  MessagePlugin,
  Select,
  Switch,
  Tooltip,
} from "tdesign-react";
import "./CommitSettings.scss";

interface GatewayDraft {
  baseUrl: string;
  key: string;
  model: string;
  protocol: string;
  modelField: string;
  maxInputKB: number;
}
interface Settings extends Omit<GatewayDraft, "key"> {
  source?: "api" | "cli";
  agent?: string;
  agentModel?: string;
  agents?: CommitCatalog["agents"];
  hasKey: boolean;
  defaultPrompt: string;
  workItemPrompt?: string;
  defaultWorkItemPrompt?: string;
  useDefaultWorkItemPrompt?: boolean;
  revision: number;
  modelApiDetails?: boolean;
}
const DEFAULT_GATEWAY: GatewayDraft = {
  baseUrl: "",
  key: "",
  model: "",
  protocol: "chat-completions",
  modelField: "id",
  maxInputKB: 180,
};
/**
 * Results show as messages at the top of the window, wherever the page is scrolled. Errors stay
 * until closed, since they can be long; a new action closes the previous one.
 */
function notify(result: { error?: string; message?: string }) {
  if (result.error)
    void MessagePlugin.error({ content: result.error, duration: 0, closeBtn: true });
  else if (result.message) void MessagePlugin.success(result.message);
}
/** Compares gateway URLs the way the Host keys saved API keys, ignoring a trailing slash. */
const sameGateway = (left: string, right: string) =>
  left.trim().replace(/\/+$/, "") === right.trim().replace(/\/+$/, "");
const bridge = () => getVsCodeApi() as { postMessage(message: unknown): void } | undefined;
export function CommitSettings() {
  const [form] = Form.useForm();
  const [prompt, setPrompt] = useState("");
  const [workItemPrompt, setWorkItemPrompt] = useState("");
  const [useDefaultPrompt, setUseDefaultPrompt] = useState(true);
  const [useDefaultWorkItemPrompt, setUseDefaultWorkItemPrompt] = useState(true);
  const [saved, setSaved] = useState<Settings>();
  const [source, setSource] = useState<"api" | "cli">("api");
  const [agent, setAgent] = useState("codex");
  const [agentModel, setAgentModel] = useState("");
  const [cliCatalog, setCliCatalog] = useState<CommitCatalog>();
  const previousCliModels = useRef<Record<string, string>>({});
  const [models, setModels] = useState<Array<{ value: string; id?: string }>>([]);
  const [modelFields, setModelFields] = useState<ModelFieldOptions[]>();
  const catalog = useRef<ModelFieldOptions[] | undefined>(undefined);
  const [fieldNotice, setFieldNotice] = useState("");
  const selectField = (fields: ModelFieldOptions[], value: string) => {
    const field = value.trim() || "id";
    const selected = fields.find((entry) => entry.field === field);
    setModels(selected?.models ?? []);
    setFieldNotice(
      selected
        ? ""
        : fields.length
          ? `返回数据中未找到有效的 ${field} 字段, 可选择 ${fields.map((entry) => entry.field).join(", ")}`
          : "返回数据中没有可用的字符串字段, 可以手动填写模型名称.",
    );
    setModelNotice(selected?.skipped ? `已跳过 ${selected.skipped} 条缺少有效取值字段的记录` : "");
  };
  const [busy, setBusy] = useState("");
  // Only a page that cannot work at all shows an error in the page itself.
  const [pageError, setPageError] = useState("");
  const [confirm, setConfirm] = useState<"save" | "save-prompt" | "">("");
  const request = useRef(0);
  const action = useRef("");
  const automatic = useRef(false);
  const lookupRevision = useRef(0);
  const requestedRevision = useRef(-1);
  const [lookupVersion, setLookupVersion] = useState(0);
  const [modelNotice, setModelNotice] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState<Array<string | number>>([]);
  // The Webview never receives a saved key. An empty field makes the Host use the key saved for
  // the draft gateway; the placeholder says so only while the draft is the saved gateway.
  const [draftBaseUrl, setDraftBaseUrl] = useState("");
  const keySaved = Boolean(
    saved?.hasKey && saved.baseUrl && sameGateway(draftBaseUrl, saved.baseUrl),
  );
  const editingDisabled = Boolean(busy) && !automatic.current;
  useEffect(() => {
    const disconnect = connectWebview();
    const onMessage = (event: MessageEvent) => {
      const message = event.data;
      if (message?.type === "commit-settings/diagnostics" && typeof message.enabled === "boolean") {
        setSaved((old) => (old ? { ...old, modelApiDetails: message.enabled } : old));
      }
      if (message?.type === "commit-settings/state") {
        if (typeof message.data?.useDefaultPrompt !== "boolean") {
          setSaved(undefined);
          setPageError(
            "扩展后台与配置页面版本不一致. 请停止后重新启动 F5 调试, 或重新加载 VSCode 窗口.",
          );
          return;
        }
        setSaved(message.data);
        setCliCatalog({ agents: message.data.agents ?? [], models: [] });
        setPrompt(message.data.prompt);
        setWorkItemPrompt(
          message.data.workItemPrompt?.trim()
            ? message.data.workItemPrompt
            : (message.data.defaultWorkItemPrompt ?? ""),
        );
        setUseDefaultPrompt(message.data.useDefaultPrompt);
        setUseDefaultWorkItemPrompt(
          message.data.useDefaultWorkItemPrompt ?? !message.data.workItemPrompt?.trim(),
        );
      }
      if (message?.type === "commit-settings/result" && message.id === request.current) {
        if (typeof message.modelApiDetails === "boolean")
          setSaved((old) => (old ? { ...old, modelApiDetails: message.modelApiDetails } : old));
        setBusy("");
        if (action.current === "cli-models") {
          const auto = automatic.current;
          automatic.current = false;
          if (requestedRevision.current !== lookupRevision.current) return;
          if (message.catalog) setCliCatalog(message.catalog);
          else if (message.error) {
            setCliCatalog((old) => ({
              agents: old?.agents ?? [],
              models: [],
              warning: message.error,
            }));
            if (!auto) notify({ error: message.error });
          }
          return;
        }
        if (
          action.current === "models" &&
          message.fields &&
          requestedRevision.current === lookupRevision.current
        ) {
          catalog.current = message.fields;
          setModelFields(message.fields);
          selectField(message.fields, String(formRef.current?.getFieldValue("modelField") ?? "id"));
          automatic.current = false;
          return;
        }
        if (automatic.current) {
          automatic.current = false;
          if (requestedRevision.current !== lookupRevision.current) return;
          if (message.models) setModels(message.models);
          setModelNotice(
            message.error
              ? "自动获取模型失败, 可手动刷新或直接填写模型名称."
              : message.models?.length === 0
                ? "模型列表为空, 可以手动填写模型名称."
                : message.skipped
                  ? `已跳过 ${message.skipped} 条缺少有效取值字段的记录`
                  : "",
          );
          return;
        }
        if (message.models) {
          setModels(message.models);
          notify({
            message:
              (message.models.length
                ? `已获取 ${message.models.length} 个模型`
                : "模型列表为空, 可以手动填写模型名称") +
              (message.skipped ? `; 已跳过 ${message.skipped} 条缺少有效取值字段的记录` : ""),
          });
        } else notify({ error: message.error, message: message.message });
        if (message.saved) {
          setSaved((old) =>
            message.error && action.current === "save" && old
              ? { ...old, revision: message.saved.revision, hasKey: message.saved.hasKey }
              : message.saved,
          );
          // A saved key is not kept in the page; the placeholder now shows it is saved.
          if (action.current === "save" && !message.error)
            formRef.current?.setFieldsValue({ key: "" });
          if (action.current === "save-prompt" && !message.error) {
            setPrompt(message.saved.prompt);
            setWorkItemPrompt(
              message.saved.workItemPrompt?.trim()
                ? message.saved.workItemPrompt
                : (message.saved.defaultWorkItemPrompt ?? ""),
            );
            setUseDefaultPrompt(message.saved.useDefaultPrompt);
            setUseDefaultWorkItemPrompt(
              message.saved.useDefaultWorkItemPrompt ?? !message.saved.workItemPrompt?.trim(),
            );
          }
        }
      }
    };
    window.addEventListener("message", onMessage);
    bridge()?.postMessage({ type: "commit-settings/ready" });
    return () => {
      disconnect();
      window.removeEventListener("message", onMessage);
    };
  }, []);
  useEffect(() => {
    if ((saved?.modelField && saved.modelField !== "id") || fieldNotice) {
      setAdvancedOpen(["advanced"]);
    }
  }, [saved?.modelField, fieldNotice]);
  useEffect(() => {
    setSource(saved?.source ?? "api");
  }, [saved?.source]);
  useEffect(() => {
    setAgent(saved?.agent ?? "codex");
    setAgentModel(saved?.agentModel ?? "");
  }, [saved?.agent, saved?.agentModel]);
  const invalidateLookup = () => {
    setLookupVersion(++lookupRevision.current);
    if (automatic.current) bridge()?.postMessage({ type: "commit-settings/cancel" });
  };
  const onValuesChange = (changed: Partial<GatewayDraft>) => {
    if (changed.baseUrl !== undefined) setDraftBaseUrl(changed.baseUrl);
    if (
      changed.baseUrl !== undefined ||
      changed.protocol !== undefined ||
      changed.key !== undefined
    ) {
      catalog.current = undefined;
      setModelFields(undefined);
      setFieldNotice("");
      setModels([]);
      setModelNotice("");
      setLookupVersion(++lookupRevision.current);
      if (automatic.current) bridge()?.postMessage({ type: "commit-settings/cancel" });
    }
    if (changed.modelField !== undefined && catalog.current) {
      selectField(catalog.current, changed.modelField);
    }
  };
  const gatewayValues = (): GatewayDraft => (form?.getFieldsValue(true) ?? {}) as GatewayDraft;
  const formRef = useRef(form);
  formRef.current = form;
  const savedGateway = useMemo<Omit<GatewayDraft, "maxInputKB">>(
    () => ({
      baseUrl: saved?.baseUrl ?? "",
      key: "",
      model: saved?.model ?? "",
      protocol: saved?.protocol ?? "chat-completions",
      modelField: saved?.modelField ?? "id",
    }),
    [saved?.baseUrl, saved?.model, saved?.protocol, saved?.modelField],
  );
  useEffect(() => {
    // General save responses update gateway fields without replacing a key draft.
    formRef.current?.setFieldsValue({
      baseUrl: savedGateway.baseUrl,
      model: savedGateway.model,
      protocol: savedGateway.protocol,
      modelField: savedGateway.modelField,
    });
    setDraftBaseUrl(savedGateway.baseUrl);
  }, [savedGateway]);
  useEffect(() => {
    formRef.current?.setFieldsValue({
      maxInputKB: saved?.maxInputKB ?? DEFAULT_GATEWAY.maxInputKB,
    });
  }, [saved?.maxInputKB]);
  const run = useCallback(
    (type: string, auto = false, enabled?: boolean) => {
      if (!saved || busy) return;
      automatic.current = auto;
      if (type === "models" || type === "cli-models") {
        requestedRevision.current = lookupRevision.current;
        setModelNotice("");
      }
      action.current = type;
      setBusy(type);
      if (!auto) MessagePlugin.closeAll();
      const gateway = gatewayValues();
      bridge()?.postMessage({
        type,
        ...(type === "set-diagnostics" ? { enabled } : {}),
        id: ++request.current,
        draft:
          type === "save-prompt"
            ? {
                prompt,
                useDefaultPrompt,
                workItemPrompt: useDefaultWorkItemPrompt ? "" : workItemPrompt,
                useDefaultWorkItemPrompt,
              }
            : source === "cli" && (type === "save" || type === "cli-models")
              ? {
                  source,
                  agent,
                  agentModel,
                  maxInputKB: Number(gateway.maxInputKB) || DEFAULT_GATEWAY.maxInputKB,
                }
              : {
                  source: "api",
                  baseUrl: gateway.baseUrl ?? "",
                  key: gateway.key ?? "",
                  model: gateway.model ?? "",
                  protocol: gateway.protocol ?? "chat-completions",
                  modelField: gateway.modelField ?? "id",
                  maxInputKB: Number(gateway.maxInputKB) || DEFAULT_GATEWAY.maxInputKB,
                },
        revision: saved?.revision,
      });
    },
    [
      saved,
      busy,
      form,
      prompt,
      useDefaultPrompt,
      workItemPrompt,
      useDefaultWorkItemPrompt,
      source,
      agent,
      agentModel,
    ],
  );
  useEffect(() => {
    if (!saved || busy || confirm || requestedRevision.current === lookupVersion) return;
    if (source === "cli") {
      const timer = window.setTimeout(() => run("cli-models", true), 250);
      return () => window.clearTimeout(timer);
    }
    const draftKey = String(form?.getFieldValue("key") ?? "");
    const draftModelField = String(form?.getFieldValue("modelField") ?? "");
    if ((!draftKey.trim() && !keySaved) || draftKey.length > 4096 || /[\r\n]/.test(draftKey))
      return;
    if (
      draftModelField.trim().length > 128 ||
      [...draftModelField].some((character) => {
        const code = character.charCodeAt(0);
        return code < 32 || code === 127;
      })
    )
      return;
    try {
      const url = new URL(draftBaseUrl.trim());
      if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash)
        return;
    } catch {
      return;
    }
    const timer = window.setTimeout(() => run("models", true), 800);
    return () => window.clearTimeout(timer);
  }, [saved, busy, confirm, lookupVersion, run, form, keySaved, draftBaseUrl, source]);
  return (
    <main className="commit-settings">
      <header>
        <div>
          <span className="settings-brand">ZenTao Workbench</span>
          <h1>AI 配置</h1>
        </div>
      </header>
      {pageError && <Alert theme="error" message={pageError} />}
      <section>
        <h2>提交生成</h2>
        <fieldset className="commit-source-field">
          <legend>生成来源</legend>
          <Select
            inputProps={{ name: "commitSource" }}
            options={COMMIT_SOURCE_OPTIONS}
            value={source}
            disabled={!saved || editingDisabled}
            onChange={(value) => {
              invalidateLookup();
              setSource(value === "cli" ? "cli" : "api");
            }}
          />
        </fieldset>
        {source === "cli" && (
          <CommitCliFields
            agent={agent}
            model={agentModel}
            catalog={cliCatalog}
            disabled={!saved || editingDisabled}
            loading={busy === "cli-models"}
            onAgent={(value) => {
              previousCliModels.current[agent] = agentModel;
              setAgent(value);
              setAgentModel(previousCliModels.current[value] ?? "");
              setCliCatalog((old) => old && { ...old, models: [], warning: undefined });
              invalidateLookup();
            }}
            onModel={setAgentModel}
            onRefresh={() => run("cli-models")}
          />
        )}
        <Form
          form={form}
          labelAlign="top"
          disabled={editingDisabled}
          initialData={DEFAULT_GATEWAY}
          onValuesChange={(changed) => onValuesChange(changed as Partial<GatewayDraft>)}
        >
          <div className="settings-grid">
            <div
              className="settings-grid full"
              style={{ display: source === "cli" ? "none" : undefined }}
            >
              <Form.FormItem label="API 协议" name="protocol">
                <Select inputProps={{ name: "commitProtocol" }} options={COMMIT_API_PROTOCOLS} />
              </Form.FormItem>
              <Form.FormItem label="Base URL" name="baseUrl">
                <Input placeholder="https://gateway.example/v1" />
              </Form.FormItem>
              <Form.FormItem className="full" label="API Key" name="key">
                <Input
                  type="password"
                  autocomplete="current-password"
                  placeholder={keySaved ? "已保存, 留空则继续使用" : "请输入此网关的 API Key"}
                />
              </Form.FormItem>
              <div className="full model-row">
                <Form.FormItem className="model-field" label="模型" name="model">
                  <AutoComplete
                    popupProps={{ overlayClassName: "commit-model-popup" }}
                    options={models.map(({ value, id }) => ({
                      text: value,
                      label: (
                        <span className="model-option">
                          <span>{value}</span>
                          {id && id !== value && <small>ID: {id}</small>}
                        </span>
                      ),
                    }))}
                    placeholder="选择模型或手动输入名称"
                  />
                </Form.FormItem>
                <Tooltip content="同步模型">
                  <Button
                    aria-label="同步模型"
                    shape="square"
                    variant="outline"
                    icon={<RefreshIcon />}
                    loading={busy === "models"}
                    disabled={!saved || Boolean(busy)}
                    onClick={() => run("models")}
                  />
                </Tooltip>
              </div>
              {modelNotice && <p className="full">{modelNotice}</p>}
            </div>
            <div className="full commit-advanced">
              <Collapse
                borderless
                value={advancedOpen}
                onChange={(value) => setAdvancedOpen(value)}
              >
                <Collapse.Panel header="高级设置" value="advanced" destroyOnCollapse={false}>
                  <div className="settings-grid">
                    {source === "api" && (
                      <div className="full">
                        <Form.FormItem label="模型列表取值字段" name="modelField">
                          <AutoComplete
                            placeholder="id"
                            popupProps={{ overlayClassName: "commit-model-popup" }}
                            options={(modelFields ?? []).map(({ field, example }) => ({
                              text: field,
                              label: (
                                <span className="model-option">
                                  <span>{field}</span>
                                  <small>示例: {example}</small>
                                </span>
                              ),
                            }))}
                          />
                        </Form.FormItem>
                        <p>
                          {fieldNotice ||
                            "选择用于请求的模型名称字段, 也可手动输入. 获取模型列表后显示可用字段及示例, 留空使用 id."}
                        </p>
                      </div>
                    )}
                    <div className="full">
                      <Form.FormItem label="最大输入" name="maxInputKB">
                        <InputNumber
                          theme="normal"
                          min={16}
                          max={8192}
                          decimalPlaces={0}
                          suffix="KB"
                        />
                      </Form.FormItem>
                      <p>暂存改动超过时, 先把最大的文件精简为增删统计. 上下文大的模型可以调大.</p>
                    </div>
                  </div>
                </Collapse.Panel>
              </Collapse>
            </div>
          </div>
        </Form>
        <div className="settings-actions">
          <Button
            icon={<SaveIcon />}
            disabled={!saved || Boolean(busy)}
            onClick={() => setConfirm("save")}
          >
            保存模型配置
          </Button>
          {source === "api" && (
            <Button
              variant="outline"
              icon={<CheckCircleIcon />}
              disabled={!saved || Boolean(busy)}
              onClick={() => run("verify")}
            >
              验证连接
            </Button>
          )}
          {["models", "cli-models", "verify", "save"].includes(busy) && (
            <>
              <span>
                {busy.startsWith("save")
                  ? "正在保存"
                  : busy === "models" || busy === "cli-models"
                    ? "正在获取模型"
                    : "正在验证连接"}
              </span>
              {!busy.startsWith("save") && (
                <Button
                  variant="text"
                  onClick={() => bridge()?.postMessage({ type: "commit-settings/cancel" })}
                >
                  取消
                </Button>
              )}
            </>
          )}
        </div>
        <p>
          {source === "api"
            ? "验证会调用选定模型, 不携带仓库代码. 获取模型与验证均不自动保存."
            : "模型检测不启动生成. CLI 在插件所在环境执行, 使用自己的登录状态."}
        </p>
        <div
          className="settings-actions"
          style={{ display: source === "cli" ? "none" : undefined }}
        >
          <Button
            variant="text"
            icon={<FileSearchIcon />}
            disabled={!saved || Boolean(busy)}
            onClick={() => run("show-log")}
          >
            查看 API 日志
          </Button>
          <div className="diagnostics-toggle">
            <span id="model-api-details-label">记录调用详情</span>
            <Switch
              aria-labelledby="model-api-details-label"
              aria-checked={saved?.modelApiDetails ?? false}
              value={saved?.modelApiDetails ?? false}
              label={["开启", "关闭"]}
              disabled={!saved || Boolean(busy)}
              onChange={(value) => run("set-diagnostics", false, Boolean(value))}
            />
          </div>
        </div>
      </section>
      <section>
        <div className="prompt-heading">
          <h2>提交信息生成规则</h2>
        </div>
        <PromptEditor
          title="通用提交规则"
          description="根据代码改动生成 Git 提交信息, 在源代码管理面板和任务或 Bug 详情中均生效."
          modeLabel="提示词来源"
          contentLabel="提示词内容"
          builtin={saved?.defaultPrompt ?? ""}
          draft={prompt}
          useBuiltin={useDefaultPrompt}
          disabled={!saved || editingDisabled}
          onModeChange={setUseDefaultPrompt}
          onDraftChange={setPrompt}
        />
        <PromptEditor
          title="任务和 Bug 的补充规则"
          description="提交关联了任务或 Bug 时追加到通用规则后. 内置规则要求 task#ID 或 bug#ID; 自定义规则可省略关联 ID, 或使用其他格式. 插件按模型结果填入提交框."
          modeLabel="补充规则来源"
          contentLabel="任务和 Bug 的补充规则"
          builtin={saved?.defaultWorkItemPrompt ?? ""}
          draft={workItemPrompt}
          useBuiltin={useDefaultWorkItemPrompt}
          disabled={!saved || editingDisabled}
          onModeChange={setUseDefaultWorkItemPrompt}
          onDraftChange={setWorkItemPrompt}
        />
        <div className="settings-actions">
          <Button
            icon={<SaveIcon />}
            disabled={!saved || Boolean(busy)}
            onClick={() => setConfirm("save-prompt")}
            loading={busy === "save-prompt"}
          >
            保存生成规则
          </Button>
        </div>
      </section>
      <Dialog
        header={confirm === "save-prompt" ? "保存生成规则" : "保存模型配置"}
        visible={Boolean(confirm)}
        onClose={() => setConfirm("")}
        onConfirm={() => {
          if (confirm) run(confirm);
          setConfirm("");
        }}
        confirmBtn="确认保存"
      >
        {confirm === "save-prompt"
          ? `保存通用规则(${useDefaultPrompt ? "内置" : "自定义"})和补充规则(${useDefaultWorkItemPrompt ? "内置" : "自定义"}).`
          : "仅保存模型配置, 提示词设置不变."}
      </Dialog>
    </main>
  );
}
