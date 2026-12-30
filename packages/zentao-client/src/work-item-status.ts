import type { WorkItemKind } from "./types.js";

/** Pure definitions shared by API normalization and presentation, without network dependencies. */
export const WORK_ITEM_STATUS_LABELS: Readonly<
  Record<WorkItemKind, Readonly<Record<string, string>>>
> = {
  task: {
    wait: "未开始",
    doing: "进行中",
    pause: "已暂停",
    done: "已完成",
    closed: "已关闭",
    cancel: "已取消",
  },
  bug: { active: "激活", resolved: "已解决", closed: "已关闭" },
  story: {
    draft: "草稿",
    reviewing: "评审中",
    active: "激活",
    changing: "变更中",
    closed: "已关闭",
  },
};

export const STORY_STAGE_LABELS: Readonly<Record<string, string>> = {
  wait: "未开始",
  planned: "已计划",
  projected: "研发立项",
  designing: "设计中",
  designed: "设计完毕",
  developing: "研发中",
  developed: "研发完毕",
  testing: "测试中",
  tested: "测试完毕",
  verified: "已验收",
  rejected: "验收失败",
  delivering: "交付中",
  delivered: "已交付",
  released: "已发布",
  closed: "已关闭",
};

export const BUG_SEVERITY_LABELS: Readonly<Record<string, string>> = {
  "1": "致命",
  "2": "严重",
  "3": "一般",
  "4": "轻微",
};

export const BUG_TYPE_LABELS: Readonly<Record<string, string>> = {
  codeerror: "代码错误",
  config: "配置相关",
  install: "安装部署",
  security: "安全相关",
  performance: "性能问题",
  standard: "标准规范",
  automation: "测试脚本",
  designdefect: "设计缺陷",
  codeimprovement: "代码改进",
  interface: "界面优化",
  others: "其他",
};

export const TASK_TYPE_LABELS: Readonly<Record<string, string>> = {
  design: "设计",
  devel: "开发",
  request: "需求",
  test: "测试",
  study: "研究",
  discuss: "讨论",
  ui: "界面",
  affair: "事务",
  misc: "其他",
};

export const BUG_RESOLUTION_LABELS: Readonly<Record<string, string>> = {
  bydesign: "设计如此",
  duplicate: "重复 Bug",
  external: "外部原因",
  fixed: "已解决",
  notrepro: "无法重现",
  notrepeat: "无法重现",
  postponed: "延期处理",
  willnotfix: "不予解决",
  wontfix: "不予解决",
  tostory: "转为研发需求",
};

export const STORY_SOURCE_LABELS: Readonly<Record<string, string>> = {
  customer: "客户",
  user: "用户",
  po: "产品经理",
  market: "市场",
  service: "客服",
  operation: "运营",
  support: "技术支持",
  competitor: "竞争对手",
  partner: "合作伙伴",
  dev: "开发人员",
  tester: "测试人员",
  bug: "Bug",
  forum: "论坛",
  other: "其他",
};

function labelFor(labels: Readonly<Record<string, string>>, key: string, label?: string): string {
  const custom = label?.trim();
  return custom && custom !== key
    ? custom
    : Object.hasOwn(labels, key)
      ? (labels[key] ?? key)
      : key;
}

export function workItemStatusLabel(kind: WorkItemKind, status: string, label?: string): string {
  return labelFor(WORK_ITEM_STATUS_LABELS[kind], status, label);
}

export function storyStageLabel(stage: string, label?: string): string {
  return labelFor(STORY_STAGE_LABELS, stage, label);
}

export function bugSeverityLabel(severity: string): string {
  const key = severity.trim();
  return BUG_SEVERITY_LABELS[key] ?? key;
}

export function bugTypeLabel(type: string, label?: string): string {
  return labelFor(BUG_TYPE_LABELS, type.trim(), label);
}

export function taskTypeLabel(type: string, label?: string): string {
  return labelFor(TASK_TYPE_LABELS, type.trim(), label);
}

export function bugResolutionLabel(resolution: string): string {
  const key = resolution.trim();
  return BUG_RESOLUTION_LABELS[key] ?? key;
}

export function storySourceLabel(source: string): string {
  const key = source.trim();
  return STORY_SOURCE_LABELS[key] ?? key;
}

export function workItemPriorityLabel(priority: string): string {
  const key = priority.trim();
  if (!key || key === "0") return "";
  return /^\d+$/.test(key) ? `P${key}` : key;
}

export function workItemStatusOptions(
  kind: WorkItemKind,
  observed: ReadonlyArray<{ status: string; statusLabel?: string }> = [],
): Array<{ value: string; label: string }> {
  const labels = new Map(Object.entries(WORK_ITEM_STATUS_LABELS[kind]));
  for (const item of observed) {
    const fallback = workItemStatusLabel(kind, item.status);
    const label = workItemStatusLabel(kind, item.status, item.statusLabel);
    if (!labels.has(item.status) || labels.get(item.status) === fallback || label !== fallback)
      labels.set(item.status, label);
  }
  return [...labels].map(([value, label]) => ({ value, label }));
}
