import { DEFAULT_INPUT_KB, inputKilobytes } from "@zentao-workbench/workbench/commit-input";
import {
  DEFAULT_COMMIT_PROMPT,
  DEFAULT_WORK_ITEM_PROMPT,
} from "@zentao-workbench/workbench/commit-prompt";
import type { CommitCatalog, CommitSettings } from "@zentao-workbench/workbench/commit-types";
import { useEffect, useRef, useState } from "react";
import type { RequestCommit } from "../panel-protocol";

const drafts = new WeakMap<
  RequestCommit,
  { settings: CommitSettings; apiKey: string; removeApiKey: boolean; inputLimit?: string }
>();
const signature = (s: CommitSettings) =>
  JSON.stringify([
    s.source ?? (s.api ? "api" : "cli"),
    s.agent,
    s.model,
    s.api?.baseUrl,
    s.api?.model,
    s.api?.protocol,
    s.api?.modelField ?? "id",
    s.maxInputKB ?? DEFAULT_INPUT_KB,
  ]);

export function useCommitConfiguration(request: RequestCommit, configurationOnly = false) {
  const [settings, setSettings] = useState<CommitSettings>({
    source: "api",
    agent: "codex",
    model: "",
  });
  const [ready, setReady] = useState(false);
  const [repositorySource, setRepositorySource] = useState<"host" | "manual">("manual");
  const [repository, setRepository] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [configured, setConfigured] = useState(true);
  const [apiKey, setApiKey] = useState("");
  const [savedApiBase, setSavedApiBase] = useState("");
  const [savedApiKey, setSavedApiKey] = useState(false);
  const [persistentApiKey, setPersistentApiKey] = useState(false);
  const [removeApiKey, setRemoveApiKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [baseline, setBaseline] = useState<CommitSettings>();
  const [rulesError, setRulesError] = useState("");
  const [savingRules, setSavingRules] = useState(false);
  const [inputLimit, setInputLimit] = useState<string>();
  const [saveFailed, setSaveFailed] = useState(false);
  const maxInputText = inputLimit ?? String(settings.maxInputKB ?? DEFAULT_INPUT_KB);
  const effectiveSettings =
    inputLimit === undefined ? settings : { ...settings, maxInputKB: Number(inputLimit) };
  const rulesDirty =
    ready &&
    (settings.prompt !== baseline?.prompt || settings.workItemPrompt !== baseline?.workItemPrompt);
  const modelDirty =
    ready &&
    (!baseline ||
      signature(effectiveSettings) !== signature(baseline) ||
      Boolean(apiKey.trim()) ||
      removeApiKey);
  const dirty = modelDirty || rulesDirty;
  const [catalog, setCatalog] = useState<CommitCatalog>();
  const [discovering, setDiscovering] = useState(false);
  const [revision, setRevision] = useState(0);
  const previousDiscovery = useRef(0);
  const previousModels = useRef<Partial<Record<CommitSettings["agent"], string>>>({});
  const api = settings.api ?? {
    baseUrl: "",
    protocol: "chat-completions" as const,
    model: "",
    modelField: "id",
  };
  const isApi = settings.source === "api";
  const apiBase = api.baseUrl;
  const apiProtocol = api.protocol;
  const apiModelField = api.modelField ?? "id";
  const keepsApiKey = savedApiKey && apiIdentity(apiBase) === savedApiBase && !removeApiKey;
  useEffect(() => {
    let disposed = false;
    void request({
      type: "desktop/commit-prepare",
      ...(configurationOnly ? { configurationOnly: true as const } : {}),
    })
      .then((result) => {
        if (disposed) return;
        if (!result.settings) throw new Error(result.error || "AI 配置无法读取, 请重新打开设置页");
        const restored = configurationOnly ? drafts.get(request) : undefined;
        setBaseline(result.settings);
        setSettings(
          restored?.settings ?? {
            ...result.settings,
            source: result.settings.source ?? (result.settings.api ? "api" : "cli"),
          },
        );
        if (restored) {
          setApiKey(restored.apiKey);
          setRemoveApiKey(restored.removeApiKey);
          setInputLimit(restored.inputLimit);
        }
        setReady(true);
        if (result.catalog) setCatalog(result.catalog);
        setSavedApiBase(apiIdentity(result.settings?.api?.baseUrl ?? ""));
        setSavedApiKey(Boolean(result.hasApiKey));
        setPersistentApiKey(Boolean(result.persistentApiKey));
        setConfigured(result.configured !== false);
        setRepository(result.repository ?? "");
        setRepositorySource(result.repositorySource ?? "manual");
        setError(result.error ?? "");
      })
      .catch((cause) => {
        if (!disposed) setError(cause instanceof Error ? cause.message : "AI 配置无法读取, 请重试");
      })
      .finally(() => {
        if (!disposed) setLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [request, configurationOnly]);
  useEffect(() => {
    if (!configurationOnly || loading || !ready) return;
    if (dirty) drafts.set(request, { settings, apiKey, removeApiKey, inputLimit });
    else drafts.delete(request);
  }, [
    configurationOnly,
    loading,
    ready,
    dirty,
    request,
    settings,
    apiKey,
    removeApiKey,
    inputLimit,
  ]);
  useEffect(() => {
    if (
      !configurationOnly ||
      !dirty ||
      typeof window === "undefined" ||
      typeof window.addEventListener !== "function"
    )
      return;
    const protect = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", protect);
    return () => window.removeEventListener("beforeunload", protect);
  }, [configurationOnly, dirty]);
  useEffect(() => {
    if (loading || !ready || !configurationOnly) return;
    if (isApi && (!apiBase.trim() || !(apiKey.trim() || keepsApiKey))) {
      setDiscovering(false);
      return;
    }
    let disposed = false;
    setDiscovering(true);
    const force = revision !== previousDiscovery.current;
    const timer = setTimeout(
      () => {
        previousDiscovery.current = revision;
        void request(
          isApi
            ? {
                type: "desktop/commit-api-models",
                config: {
                  baseUrl: apiBase,
                  model: "",
                  protocol: apiProtocol,
                  modelField: apiModelField,
                },
                ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
              }
            : {
                type: "desktop/commit-catalog",
                agent: settings.agent,
                repository: repository.trim() || undefined,
                ...(force ? { force: true as const } : {}),
              },
        )
          .then((reply) => {
            if (disposed) return;
            if (reply.error) throw new Error(reply.error);
            if (!reply.catalog) throw new Error("Missing catalog");
            if (
              !isApi &&
              !configured &&
              reply.catalog.agents.find((agent) => agent.id === settings.agent)?.available === false
            ) {
              const available = reply.catalog.agents.find((agent) => agent.available);
              if (available) {
                setSettings((current) => ({ ...current, agent: available.id, model: "" }));
                return;
              }
            }
            setCatalog(reply.catalog);
          })
          .catch((cause) => {
            if (!disposed)
              setCatalog((current) => ({
                agents: current?.agents ?? [],
                models: [],
                warning:
                  cause instanceof Error && cause.message !== "Missing catalog"
                    ? cause.message
                    : "模型列表暂不可用, 可继续使用已保存的模型",
              }));
          })
          .finally(() => {
            if (!disposed) setDiscovering(false);
          });
      },
      isApi ? 800 : 250,
    );
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [
    loading,
    ready,
    configurationOnly,
    request,
    repository,
    settings.agent,
    revision,
    configured,
    isApi,
    apiBase,
    apiProtocol,
    apiModelField,
    apiKey,
    keepsApiKey,
  ]);
  const edit = (value: CommitSettings) => {
    setSaved(false);
    setSaveFailed(false);
    setError("");
    setSettings(value);
  };
  const editRules = (value: CommitSettings) => {
    setRulesError("");
    setSettings(value);
  };
  const prompt = useRule(settings, editRules, "prompt", DEFAULT_COMMIT_PROMPT);
  const workItemPrompt = useRule(settings, editRules, "workItemPrompt", DEFAULT_WORK_ITEM_PROMPT);
  const selectedModel = isApi ? api.model : settings.model;
  const models = [
    ...(!isApi ? [{ value: "", label: "CLI 默认模型" }] : []),
    ...(catalog?.models ?? []).map((model) => ({ value: model.id, label: model.label })),
  ];
  if (selectedModel && !models.some(({ value }) => value === selectedModel))
    models.push({ value: selectedModel, label: selectedModel });
  const acceptSaved = (result: import("../panel-protocol").CommitReply) => {
    const persisted = result.settings ?? effectiveSettings;
    setBaseline(persisted);
    setInputLimit(undefined);
    setSaveFailed(false);
    setSettings((current) =>
      rulesDirty
        ? { ...persisted, prompt: current.prompt, workItemPrompt: current.workItemPrompt }
        : persisted,
    );
    setSavedApiBase(apiIdentity((result.settings ?? settings).api?.baseUrl ?? ""));
    setSavedApiKey(Boolean(result.hasApiKey));
    setApiKey("");
    setRemoveApiKey(false);
    setConfigured(true);
  };
  return {
    settings,
    ready,
    repositorySource,
    configured,
    isApi,
    api,
    apiKey,
    keepsApiKey,
    persistentApiKey,
    removeApiKey,
    selectedModel,
    modelLabel: isApi
      ? api.model || "未选择模型"
      : (models.find((model) => model.value === settings.model)?.label ??
        (settings.model || "CLI 默认模型")),
    acceptSaved,
    sourceLabel: loading
      ? "正在读取 AI 配置"
      : !ready
        ? "AI 配置无法读取"
        : isApi
          ? "模型 API"
          : (catalog?.agents.find((agent) => agent.id === settings.agent)?.label ?? settings.agent),
    reconfigure: () => {
      setSettings({ source: "api", agent: "codex", model: "" });
      setConfigured(false);
      setReady(true);
      setSavedApiKey(false);
      setApiKey("");
      setError("");
    },
    editApiKey: (key: string) => {
      setSaveFailed(false);
      setError("");
      setApiKey(key);
      setRemoveApiKey(false);
      setSaved(false);
    },
    clearApiKey: () => {
      setApiKey("");
      setRemoveApiKey(true);
      setSaved(false);
    },
    undoClearApiKey: () => {
      setRemoveApiKey(false);
      setSaved(false);
    },
    selectSource: (source: "api" | "cli") => {
      setCatalog((current) => current && { ...current, models: [], warning: undefined });
      edit({ ...settings, source });
    },
    editApi: (change: Partial<typeof api>) => {
      if (change.baseUrl !== undefined && apiIdentity(change.baseUrl) !== apiIdentity(api.baseUrl))
        setRemoveApiKey(false);
      setCatalog((current) => current && { ...current, models: [], warning: undefined });
      edit({ ...settings, api: { ...api, ...change } });
    },
    selectModel: (model: string) =>
      isApi ? edit({ ...settings, api: { ...api, model } }) : edit({ ...settings, model }),
    setSettings: edit,
    repository,
    setRepository: (value: string) => {
      setRepository(value);
      setRepositorySource("manual");
    },
    error,
    setError,
    loading,
    saving,
    saved,
    modelDirty,
    rulesDirty,
    savingRules,
    rulesError,
    saveFailed,
    maxInputText,
    editMaxInput(value: string) {
      setError("");
      setInputLimit(value);
      setSaved(false);
      setSaveFailed(false);
    },
    catalog,
    discovering,
    models,
    prompt,
    workItemPrompt,
    refreshCatalog: () => {
      if (isApi && !apiBase.trim()) {
        setError("请填写模型 API 地址");
        return;
      }
      if (isApi && !(apiKey.trim() || keepsApiKey)) {
        setError("请填写此 API 地址的 Key");
        return;
      }
      setError("");
      setRevision((value) => value + 1);
    },
    selectAgent(agent: CommitSettings["agent"]) {
      previousModels.current[settings.agent] = settings.model;
      setCatalog(undefined);
      edit({ ...settings, agent, model: previousModels.current[agent] ?? "" });
    },
    async saveRules() {
      if (saving || savingRules || !rulesDirty) return;
      const rules = { prompt: settings.prompt, workItemPrompt: settings.workItemPrompt };
      setSavingRules(true);
      setRulesError("");
      try {
        const result = await request({ type: "desktop/commit-save-rules", rules });
        if (result.error) {
          setRulesError(result.error);
          return;
        }
        const { prompt, workItemPrompt } = result.settings ?? rules;
        setBaseline((current) => current && { ...current, prompt, workItemPrompt });
        setSettings((current) => ({ ...current, prompt, workItemPrompt }));
      } catch {
        setRulesError("保存规则失败, 修改已保留, 请重试");
      } finally {
        setSavingRules(false);
      }
    },
    async save() {
      if (saving || savingRules || !modelDirty) return;
      if (!maxInputText.trim() || inputKilobytes(Number(maxInputText)) !== Number(maxInputText)) {
        setSaveFailed(true);
        setError("最大输入必须是 16 到 8192 KB 的整数");
        return;
      }
      setSaving(true);
      setSaved(false);
      setSaveFailed(false);
      setError("");
      try {
        const { prompt, workItemPrompt, ...model } = effectiveSettings;
        const result = await request({
          type: "desktop/commit-save-settings",
          settings: model,
          ...(isApi && apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
          ...(removeApiKey ? { removeApiKey: true as const } : {}),
        });
        if (result.error) {
          setSaveFailed(true);
          setError(result.error);
          return;
        }
        acceptSaved(result);
        setSaved(true);
      } catch {
        setSaveFailed(true);
        setError("保存失败, 请检查配置后重试. 修改已保留");
      } finally {
        setSaving(false);
      }
    },
  };
}

function apiIdentity(value: string): string {
  try {
    return new URL(value.trim()).href.replace(/\/+$/, "");
  } catch {
    return value.trim();
  }
}

function useRule(
  settings: CommitSettings,
  change: (settings: CommitSettings) => void,
  key: "prompt" | "workItemPrompt",
  builtin: string,
) {
  const value = settings[key];
  const [draft, setDraft] = useState(value ?? builtin);
  useEffect(() => {
    if (value !== undefined) setDraft(value);
  }, [value]);
  return {
    builtin,
    draft,
    useBuiltin: value === undefined,
    onModeChange: (useBuiltin: boolean) =>
      change({ ...settings, [key]: useBuiltin ? undefined : draft }),
    onDraftChange: (text: string) => {
      setDraft(text);
      change({ ...settings, [key]: text });
    },
  };
}

export type CommitConfiguration = ReturnType<typeof useCommitConfiguration>;
