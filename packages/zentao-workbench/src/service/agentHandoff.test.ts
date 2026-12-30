import type { WorkItemDetailView } from "@zentao-workbench/protocol";
import { describe, expect, it } from "vitest";

import { agentTemplateError, formatAgentInstruction, formatMarkdownSummary } from "./agentHandoff";

const item = {
  kind: "bug" as const,
  id: 21,
  title: "修复登录问题",
  status: "激活",
  statusKey: "active",
  assignee: "developer",
  deadline: "2026-09-01",
  dueState: "today" as const,
  terminal: false,
  url: "http://zentao.local/bug-view-21.html",
};

describe("Agent handoff formatters", () => {
  it.each(["list", "detail"])(
    "keeps useful context while omitting planning metadata from %s Agent copies",
    (mode) => {
      const detail: WorkItemDetailView = {
        ...item,
        startDate: "2026-08-31",
        priority: "3",
        severity: "2",
        type: "codeerror",
        openedBuild: "主干",
        project: "Example Project",
        execution: "Sprint 2",
        product: "Example Product",
        module: "认证",
        attachments: [
          {
            id: 5,
            name: "trace.log",
            size: 1024,
            url: "http://zentao.local/file-download-5.html",
          },
        ],
        description: "Reproduction steps",
        images: [],
        descriptionBlocks: [
          { type: "text", content: "Reproduction steps" },
          { type: "image", image: { url: "https://example.test/screenshot.png", alt: "Evidence" } },
        ],
        story: { id: 42, title: "Related requirement" },
        task: { id: 43, title: "Related task" },
        comments: [{ id: "c1", actor: "qa", content: "Verified reproduction" }],
        availableActions: [],
      };
      const { description: _description, ...list } = detail;
      const source = mode === "detail" ? detail : list;
      const text = formatAgentInstruction(source);
      expect(text).toContain("先核实问题是否成立");
      expect(text).toContain("不改代码");
      expect(text).toContain("业务规则或预期行为不明确时, 先向用户确认");
      expect(text).not.toContain("若实际是需求变更");
      for (const label of ["指派", "预计开始", "截止", "优先级"])
        expect(text).not.toContain(`- ${label}:`);
      for (const value of [
        "状态: 激活",
        "严重程度: 严重",
        "类型: 代码错误",
        "影响版本: 主干",
        "项目: Example Project",
        "执行: Sprint 2",
        "产品: Example Product",
        "模块: 认证",
        item.url,
        item.title,
      ])
        expect(text).toContain(value);
      if (mode === "detail") {
        for (const value of [
          "Reproduction steps",
          "screenshot.png",
          "trace.log",
          "story#42",
          "task#43",
          "Verified reproduction",
        ])
          expect(text).toContain(value);
      } else expect(text).toContain("仅有列表摘要");
      const summary = formatMarkdownSummary(source);
      for (const value of [
        "指派: developer",
        "预计开始: 2026-08-31",
        "截止: 2026-09-01",
        "优先级: 3",
      ])
        expect(summary).toContain(value);
    },
  );
  it("formats a sanitized Markdown snapshot", () => {
    expect(formatMarkdownSummary(item)).toContain("Bug #21: 修复登录问题");
  });
  it("uses the same fallback and custom labels for cached Markdown handoffs", () => {
    const custom = { ...item, type: "pec", typeLabel: "Engine issue" };
    expect(formatAgentInstruction(custom)).toContain("类型: Engine issue");
    expect(formatMarkdownSummary(custom)).toContain("类型: Engine issue");
    expect(formatMarkdownSummary({ ...item, type: "pec" })).toContain("类型: pec");
    expect(formatMarkdownSummary({ ...item, status: "active" })).toContain("状态: 激活");
    expect(formatMarkdownSummary({ ...item, status: "等待验证" })).toContain("状态: 等待验证");
    expect(formatMarkdownSummary({ ...item, status: "custom", statusKey: "custom" })).toContain(
      "状态: custom",
    );
  });

  it("provides a tool-neutral default and labels incomplete list context", () => {
    const text = formatAgentInstruction(item, "D:\\dev\\project");
    expect(text).toContain("bug#21");
    expect(text).toContain("Bug #21");
    expect(text).not.toContain("at-zentao");
    expect(text).not.toContain("VSCode");
    expect(text).toContain("不要自动关闭, 解决或修改禅道状态");
    expect(text).toContain("仅有列表摘要");
    expect(text).not.toMatch(/password|token|secret/i);
  });

  it("renders an optional skill template once and always appends work-item context", () => {
    const text = formatAgentInstruction(
      { ...item, title: "Literal {{url}}" },
      "D:/project",
      "Use at-zentao for {{reference}}. {{title}}. Project: {{workspace}}",
    );
    expect(text).toContain("Use at-zentao for bug#21. Literal {{url}}. Project: D:/project");
    expect(text).not.toContain("先核实问题是否成立");
    expect(text).toContain(item.url);
    expect(text).toContain("不要自动关闭");
    expect(agentTemplateError("{{unknown}}")).toContain("不支持的模板变量");
    expect(agentTemplateError("x".repeat(32769))).toContain("32 KB");
  });

  it("includes sanitized detail fields and reply history", () => {
    const summary = formatMarkdownSummary({
      ...item,
      description: "<p>重现步骤&nbsp;&nbsp;1</p><script>alert(1)</script>",
      comments: [{ id: "c1", actor: "qa", date: "2026-08-31", content: "<b>已验证</b>" }],
      availableActions: [],
    });
    expect(summary).toContain("重现步骤  1");
    expect(summary).toContain("已验证");
    expect(summary).not.toContain("alert(1)");
  });

  it("includes parentTask, childTasks, and local attachment paths in markdown summaries", () => {
    const summary = formatMarkdownSummary(
      {
        ...item,
        kind: "task",
        id: 50,
        parentTask: { id: 10, title: "总任务" },
        childTasks: [
          {
            ...item,
            kind: "task",
            id: 51,
            title: "子任务 A",
            status: "doing",
            statusKey: "doing",
          },
        ],
        attachments: [
          {
            id: 7,
            name: "crash.log",
            url: "https://zentao.example.test/file-download-7.html",
            localPath: "D:\\cache\\attachments\\crash.log",
          },
        ],
        description: "正文",
        comments: [],
        availableActions: [],
      },
      "agent",
    );
    expect(summary).toContain("父任务: task#10 总任务");
    expect(summary).toContain("## 子任务");
    expect(summary).toContain("- task#51 子任务 A (进行中)");
    expect(summary).toContain("- crash.log: D:/cache/attachments/crash.log");
  });
});
