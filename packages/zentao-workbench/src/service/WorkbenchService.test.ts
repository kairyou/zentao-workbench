import {
  initialProjectFilters,
  matchesWorkItemSearch,
  type ProjectWorkbench,
  projectWorkItems,
  type WorkItemImageView,
} from "@zentao-workbench/protocol";
import { describe, expect, it } from "vitest";
import { isSafeTextAttachment, sanitizeAttachmentFilename } from "./DetailFiles";
import { descriptionBlocks } from "./WorkbenchService";

describe("descriptionBlocks", () => {
  const downloaded: WorkItemImageView = { alt: "本地图", localPath: "C:\\store\\bug-1-0.png" };

  it("preserves rich-text spacing and decodes escaped examples only once", () => {
    const html = "<p>aa&nbsp;&nbsp;bb<br>&#160;&#xA0;cc\u00a0dd</p><p>&amp;nbsp; &lt;div&gt;</p>";
    expect(descriptionBlocks(html, new Map())).toEqual([
      { type: "text", content: "aa  bb\n  cc dd\n&nbsp; <div>" },
    ]);
    expect(descriptionBlocks("<p>&nbsp;</p>", new Map())).toEqual([]);
  });

  it("keeps text and images in document order and matches images by src", () => {
    const html =
      '<p>步骤一</p><img src="/data/upload/a.png" alt="A" /><p>步骤二</p><img src="/data/upload/b.png"><p>结束</p>';
    const images = new Map<string, WorkItemImageView>([
      ["/data/upload/a.png", downloaded],
      ["/data/upload/b.png", { alt: undefined, url: "/data/upload/b.png" }],
    ]);

    expect(descriptionBlocks(html, images)).toEqual([
      { type: "text", content: "步骤一" },
      { type: "image", image: downloaded },
      { type: "text", content: "步骤二" },
      { type: "image", image: { alt: undefined, url: "/data/upload/b.png" } },
      { type: "text", content: "结束" },
    ]);
  });

  it("does not shift later images when an earlier one was skipped or has no src", () => {
    const html =
      '<p>A</p><img src="https://cdn.other/x.png" alt="外链"><p>B</p><img alt="无来源"><p>C</p><img src="/data/upload/y.png">';
    const images = new Map<string, WorkItemImageView>([["/data/upload/y.png", downloaded]]);

    const blocks = descriptionBlocks(html, images);
    expect(blocks.filter((block) => block.type === "image").map((block) => block.image)).toEqual([
      { alt: "外链", url: "https://cdn.other/x.png" },
      { alt: "无来源", url: undefined },
      downloaded,
    ]);
    expect(blocks.at(-1)).toEqual({ type: "image", image: downloaded });
  });

  it("reuses the same download when an image repeats", () => {
    const html = '<img src="/data/upload/a.png"><p>再看一次</p><img src="/data/upload/a.png">';
    const images = new Map<string, WorkItemImageView>([["/data/upload/a.png", downloaded]]);

    const blocks = descriptionBlocks(html, images);
    expect(blocks).toHaveLength(3);
    expect(blocks[0]?.image).toBe(downloaded);
    expect(blocks[2]?.image).toBe(downloaded);
    expect(
      descriptionBlocks(
        '<img src="index.php?m=file&amp;f=read&amp;fileID=1&amp;t=png" />',
        new Map([["index.php?m=file&f=read&fileID=1&t=png", downloaded]]),
      )[0]?.image,
    ).toBe(downloaded);
  });
});

describe("matchesWorkItemSearch and projectWorkItems ranking", () => {
  const bugA = {
    kind: "bug" as const,
    id: 1024,
    title: "导出报表崩溃",
    status: "激活",
    statusKey: "active",
    assignee: "张伟",
    assigneeAccount: "zhangwei",
    product: "核心平台",
    priority: "2",
    severity: "1",
    dueState: "none" as const,
    terminal: false,
    url: "https://zentao.example.test/bug-view-1024.html",
    projectId: 1,
    projectName: "主项目",
  };
  const bugB = {
    ...bugA,
    id: 1025,
    title: "登录页样式错位",
    assignee: "李敏",
    assigneeAccount: "limin",
    priority: "1",
    severity: "3",
    url: "https://zentao.example.test/bug-view-1025.html",
  };

  it("matches #id, kind#id, multi-word queries, assignee, and product", () => {
    expect(matchesWorkItemSearch(bugA, "#1024")).toBe(true);
    expect(matchesWorkItemSearch(bugA, "bug#1024")).toBe(true);
    expect(matchesWorkItemSearch(bugA, "task#1024")).toBe(false);
    expect(matchesWorkItemSearch(bugA, "导出 张伟")).toBe(true);
    expect(matchesWorkItemSearch(bugA, "导出 核心平台")).toBe(true);
    expect(matchesWorkItemSearch(bugA, "导出 李敏")).toBe(false);
  });

  it("filters and sorts project Bugs by priority and severity", () => {
    const project: ProjectWorkbench = {
      programs: [],
      programsLoaded: true,
      programIds: [],
      projects: [],
      projectsLoaded: true,
      projectIds: [1],
      executions: [],
      executionsLoaded: true,
      executionStatuses: [],
      tasks: [],
      tasksLoaded: true,
      filters: initialProjectFilters("task"),
      kind: "bug",
      bugs: [bugA, bugB],
      bugsLoaded: true,
      bugFilters: { ...initialProjectFilters("bug"), sort: "priority" },
      loading: false,
    };

    expect(projectWorkItems(project, "bug").map((item) => item.id)).toEqual([1025, 1024]);
    project.bugFilters = { ...initialProjectFilters("bug"), sort: "severity" };
    expect(projectWorkItems(project, "bug").map((item) => item.id)).toEqual([1024, 1025]);
    project.bugFilters = { ...initialProjectFilters("bug"), priorities: ["1"] };
    expect(projectWorkItems(project, "bug").map((item) => item.id)).toEqual([1025]);
    project.bugFilters = { ...initialProjectFilters("bug"), severities: ["1"] };
    expect(projectWorkItems(project, "bug").map((item) => item.id)).toEqual([1024]);
  });

  it("classifies safe text attachments and sanitizes attachment filenames", () => {
    expect(isSafeTextAttachment({ name: "app.log", size: 1024 })).toBe(true);
    expect(isSafeTextAttachment({ name: "huge.log", size: 5 * 1024 * 1024 })).toBe(false);
    expect(isSafeTextAttachment({ name: "dump.zip", size: 512 })).toBe(false);
    expect(sanitizeAttachmentFilename("../../etc/passwd.txt", ".txt")).toBe("passwd.txt");
    expect(sanitizeAttachmentFilename("...weird:name", ".log")).toBe("weird_name.log");
  });
});
