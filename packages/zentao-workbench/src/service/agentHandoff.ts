import { htmlToPlainText as sanitize } from "@zentao-workbench/client/html";
import {
  bugResolutionLabel,
  bugSeverityLabel,
  storySourceLabel,
  storyStageLabel,
  workItemStatusLabel,
} from "@zentao-workbench/client/work-item-status";
import type {
  DescriptionBlock,
  WorkItemDetailView,
  WorkItemImageView,
  WorkItemListItem,
} from "@zentao-workbench/protocol";

import { formatItemType } from "../view-model/presentation";

function heading(item: WorkItemListItem): string {
  return `${item.kind === "story" ? "Story" : item.kind === "bug" ? "Bug" : "Task"} #${item.id}: ${sanitize(item.title)}`;
}

export function formatWorkItemLink(item: WorkItemListItem): string {
  return item.url;
}

export function mapDetailImages(
  detail: WorkItemDetailView,
  map: (image: WorkItemImageView) => WorkItemImageView,
): WorkItemDetailView {
  const blocks = (values: WorkItemDetailView["descriptionBlocks"]) =>
    values?.map((block) => (block.image ? { ...block, image: map(block.image) } : block));
  return {
    ...detail,
    images: detail.images.map(map),
    comments: detail.comments.map((comment) => ({ ...comment, blocks: blocks(comment.blocks) })),
    acceptanceBlocks: blocks(detail.acceptanceBlocks),
    descriptionBlocks: blocks(detail.descriptionBlocks),
  };
}

export function formatMarkdownSummary(
  item: WorkItemListItem | WorkItemDetailView,
  purpose: "summary" | "agent" = "summary",
): string {
  const planningMetadata = purpose === "summary";
  const type = formatItemType(item.kind, item.type, item.typeLabel);
  const lines = [
    `# ${heading(item)}`,
    "",
    `- 状态: ${sanitize(workItemStatusLabel(item.kind, item.statusKey, item.status))}`,
    ...(planningMetadata ? [`- 指派: ${sanitize(item.assignee || "未指派")}`] : []),
    ...(planningMetadata && item.startDate ? [`- 预计开始: ${item.startDate}`] : []),
    ...(planningMetadata && item.deadline ? [`- 截止: ${item.deadline}`] : []),
    ...(item.stage
      ? [`- 阶段: ${sanitize(storyStageLabel(item.stageKey ?? item.stage, item.stage))}`]
      : []),
    ...(planningMetadata && item.priority ? [`- 优先级: ${sanitize(item.priority)}`] : []),
    ...(item.kind === "bug" && item.severity
      ? [`- 严重程度: ${sanitize(bugSeverityLabel(item.severity))}`]
      : []),
    ...(type ? [`- 类型: ${sanitize(type)}`] : []),
    ...("openedBuild" in item && item.openedBuild
      ? [`- 影响版本: ${sanitize(item.openedBuild)}`]
      : []),
    ...("resolution" in item && item.resolution
      ? [`- 解决方案: ${sanitize(bugResolutionLabel(item.resolution))}`]
      : []),
    ...("resolvedBuild" in item && item.resolvedBuild
      ? [`- 解决版本: ${sanitize(item.resolvedBuild)}`]
      : []),
    ...("project" in item && item.project ? [`- 项目: ${sanitize(item.project)}`] : []),
    ...("execution" in item && item.execution ? [`- 执行: ${sanitize(item.execution)}`] : []),
    ...("product" in item && item.product ? [`- 产品: ${sanitize(item.product)}`] : []),
    ...("module" in item && item.module ? [`- 模块: ${sanitize(item.module)}`] : []),
    ...("plan" in item && item.plan ? [`- 计划: ${sanitize(item.plan)}`] : []),
    ...("source" in item && item.source
      ? [`- 来源: ${sanitize(storySourceLabel(item.source))}`]
      : []),
    `- 禅道链接: ${item.url}`,
  ];
  if ("description" in item) {
    lines.push("", "## 描述", "", formatDescriptionMarkdown(item));
    if (item.story)
      lines.push("", `关联需求: story#${item.story.id} ${sanitize(item.story.title)}`);
    if (item.task) lines.push("", `关联任务: task#${item.task.id} ${sanitize(item.task.title)}`);
    if (item.parentTask)
      lines.push("", `父任务: task#${item.parentTask.id} ${sanitize(item.parentTask.title)}`);
    if (item.acceptanceBlocks?.length)
      lines.push(
        "",
        "## 验收标准",
        "",
        item.acceptanceBlocks.map(formatDescriptionBlock).join("\n\n"),
      );
    if (item.comments.length) {
      lines.push("", "## 评论与记录", "");
      for (const comment of item.comments)
        lines.push(
          `### ${sanitize(comment.actor)} ${comment.date ?? ""}`,
          "",
          comment.blocks?.length
            ? comment.blocks.map(formatDescriptionBlock).join("\n\n")
            : sanitize(comment.content),
          "",
        );
    }
    if (item.childTasks?.length) {
      lines.push(
        "",
        "## 子任务",
        "",
        ...item.childTasks.map(
          (task) =>
            `- task#${task.id} ${sanitize(task.title)} (${sanitize(workItemStatusLabel(task.kind, task.statusKey, task.status))})`,
        ),
      );
    }
    if (item.relatedTasks?.length) {
      lines.push(
        "",
        "## 关联任务",
        "",
        ...item.relatedTasks.map(
          (task) =>
            `- task#${task.id} ${sanitize(task.title)} (${sanitize(workItemStatusLabel(task.kind, task.statusKey, task.status))})`,
        ),
      );
    }
    if (item.efforts?.length) {
      lines.push(
        "",
        "## 工时记录",
        "",
        ...item.efforts.map(
          (effort) =>
            `- ${effort.date ?? ""} ${sanitize(effort.account ?? "")}: 消耗 ${effort.consumed}, 剩余 ${effort.left}. ${sanitize(effort.work ?? "")}`,
        ),
      );
    }
    if (item.attachments?.length) {
      lines.push(
        "",
        "## 附件",
        "",
        ...item.attachments.map((file) =>
          file.localPath
            ? `- ${sanitize(file.name)}: ${file.localPath.replaceAll("\\", "/")}`
            : `- ${sanitize(file.name)} (${file.url})`,
        ),
      );
    }
    if (purpose === "agent") {
      const attachments = (item.images ?? []).flatMap((image) => {
        const target = image.localPath?.replaceAll("\\", "/");
        return target && !lines.some((line) => line.includes(target))
          ? [markdownImage(image, target)]
          : [];
      });
      if (attachments.length) lines.push("", "## 附件图片", "", ...attachments);
    }
  }
  return lines.join("\n");
}

function formatDescriptionMarkdown(item: WorkItemDetailView): string {
  if (item.descriptionBlocks?.length) {
    return item.descriptionBlocks
      .map((block) => formatDescriptionBlock(block))
      .filter(Boolean)
      .join("\n\n");
  }
  const images = item.images ?? [];
  let text = sanitize(item.description);
  images.forEach((image) => {
    const target = image.localPath ? image.localPath.replaceAll("\\", "/") : image.url;
    text = text.replace(/\[图片[^\]]*\]/, markdownImage(image, target));
  });
  return text;
}

function formatDescriptionBlock(block: DescriptionBlock): string {
  if (block.type === "text") return block.content ?? "";
  if (!block.image) return "";
  const target = block.image.localPath
    ? block.image.localPath.replaceAll("\\", "/")
    : block.image.url;
  return markdownImage(block.image, target);
}

function markdownImage(image: WorkItemImageView, target: string | undefined): string {
  return target
    ? `![${image.alt || "ZenTao 图片"}](${target})`
    : `[图片: ${image.alt || "ZenTao 图片"}]`;
}

export const DEFAULT_AGENT_TEMPLATE = `请对照当前代码分析工作项 {{reference}} 的描述和图片.
若为 Bug, 先核实问题是否成立. 行为符合预期或问题已修复时, 说明依据, 不改代码.
按明确的要求完成开发或修复. 业务规则或预期行为不明确时, 先向用户确认, 不猜测.
如有修改, 运行相关测试或验证, 汇报修改内容, 验证结果和遗留问题.`;

export function agentTemplateOverride(template: string): string {
  return template.trim() && template.trim() !== DEFAULT_AGENT_TEMPLATE ? template : "";
}

export function agentTemplateError(template: unknown): string | undefined {
  if (typeof template !== "string" || Buffer.byteLength(template) > 32768)
    return "Agent 模板必须是文本且不能超过 32 KB";
  for (const match of template.matchAll(/\{\{([^{}]+)\}\}/g)) {
    if (!["reference", "title", "url", "workspace"].includes(match[1]?.trim() ?? ""))
      return `不支持的模板变量: ${match[1]}`;
  }
  return undefined;
}

export function formatAgentTask(
  item: WorkItemListItem,
  workspacePath?: string,
  template = "",
): string {
  const values: Record<string, string> = {
    reference: `${item.kind}#${item.id}`,
    title: sanitize(item.title),
    url: item.url,
    workspace: workspacePath || "用户指定的项目",
  };
  const source =
    template.trim() && !agentTemplateError(template) ? template : DEFAULT_AGENT_TEMPLATE;
  return (
    source.replace(/\{\{([^{}]+)\}\}/g, (_, key: string) => values[key.trim()] ?? "") +
    "\n不要自动关闭, 解决或修改禅道状态."
  );
}

export function formatAgentInstruction(
  item: WorkItemListItem | WorkItemDetailView,
  workspacePath?: string,
  template = "",
  missingImages = 0,
): string {
  return [
    formatAgentTask(item, workspacePath, template),
    "",
    "description" in item
      ? "以下是已读取的详情. 请读取 Markdown 引用的本地原图. 图片若无法访问, 请从禅道查看或向用户索取原图."
      : "以下仅有列表摘要. 缺少详细描述和验证信息时, 请向用户索取详情或导出目录.",
    ...(missingImages ? [`有 ${missingImages} 张图片未能读取.`] : []),
    "",
    "## 工作项",
    "",
    formatMarkdownSummary(item, "agent"),
  ].join("\n");
}
