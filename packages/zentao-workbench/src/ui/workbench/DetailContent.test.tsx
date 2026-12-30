// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { WorkItemDetailView } from "@zentao-workbench/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { ActionDrafts } from "./action-drafts";
import { WorkbenchBridgeContext } from "./bridge";
import { Detail } from "./Detail";
import { DetailContent } from "./DetailContent";
import { WorkItemCard } from "./WorkItemCard";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("loads visible images in place and opens a preview after retrying a failed download", async () => {
  let intersect: (() => void) | undefined;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: IntersectionObserverCallback) {
        intersect = () =>
          callback(
            [{ isIntersecting: true } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver,
          );
      }
      observe() {}
      disconnect() {}
    },
  );
  const image = { imageId: "fixture-image", alt: "截图" };
  const detail: WorkItemDetailView = {
    kind: "bug",
    id: 12,
    title: "Test bug",
    status: "Active",
    statusKey: "active",
    assignee: "Tester",
    dueState: "none",
    terminal: false,
    url: "https://zentao.example.test/bug-view-12.html",
    description: "Bug description",
    descriptionBlocks: [
      { type: "text", content: "Bug description" },
      { type: "image", image },
    ],
    images: [image],
    comments: [],
    availableActions: [],
  };
  const uri = "data:image/png;base64,iVBORw==";
  const loadImage = vi
    .fn()
    .mockRejectedValueOnce(new Error("Fixture failed"))
    .mockResolvedValue(uri);
  const openImage = vi.fn();
  const copyImage = vi
    .fn()
    .mockRejectedValueOnce(new Error("Clipboard denied"))
    .mockResolvedValue(undefined);
  render(
    <WorkbenchBridgeContext.Provider
      value={{
        openImage,
        copyImage,
        loadImage,
        postMessage: vi.fn(),
        subscribe: () => () => {},
        connect: () => () => {},
      }}
    >
      <DetailContent detail={detail} submitting={false} />
    </WorkbenchBridgeContext.Provider>,
  );
  expect(screen.getByText("Bug description")).toBeTruthy();
  expect(loadImage).not.toHaveBeenCalled();
  act(() => intersect?.());
  expect(loadImage).toHaveBeenCalledExactlyOnceWith(image.imageId);
  expect(openImage).not.toHaveBeenCalled();
  fireEvent.click(
    await screen.findByRole("button", { name: "图片加载失败 (Fixture failed), 点击重试: 截图" }),
  );
  const thumbnail = await screen.findByAltText("截图");
  expect(thumbnail.getAttribute("src")).toBe(uri);
  expect(openImage).not.toHaveBeenCalled();
  expect(screen.getByText("Bug description")).toBeTruthy();
  fireEvent.click(thumbnail);
  expect(loadImage).toHaveBeenCalledTimes(2);
  expect(openImage).toHaveBeenCalledExactlyOnceWith(uri);
  expect(thumbnail.getAttribute("crossorigin")).toBe("anonymous");
  fireEvent.contextMenu(thumbnail);
  fireEvent.click(await screen.findByText("复制图片"));
  expect(copyImage).toHaveBeenCalledExactlyOnceWith(thumbnail);
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "图片复制失败. 请重试.");
  expect(openImage).toHaveBeenCalledTimes(1);
  fireEvent.contextMenu(thumbnail);
  fireEvent.click(await screen.findByText("复制图片"));
  expect(await screen.findByRole("status")).toHaveProperty("textContent", "图片已复制");
  expect(copyImage).toHaveBeenCalledTimes(2);
});

it("renders priority, severity, bug metadata, and clickable attachments in card and detail views", () => {
  const postMessage = vi.fn();
  const detail: WorkItemDetailView = {
    kind: "bug",
    id: 88,
    title: "导出崩溃",
    status: "激活",
    statusKey: "active",
    assignee: "张开发",
    priority: "1",
    severity: "2",
    type: "optimiz",
    typeLabel: "优化需求",
    confirmed: false,
    openedBy: "李测试",
    openedAt: "2026-12-10 10:00:00",
    openedBuild: "主干, V2.1",
    activatedCount: 2,
    project: "平台项目",
    execution: "迭代 12",
    product: "核心产品",
    module: "导出模块",
    dueState: "none",
    terminal: false,
    url: "https://zentao.example.test/bug-view-88.html",
    description: "复现步骤",
    images: [],
    attachments: [
      {
        id: 7,
        name: "dump.zip",
        size: 2048,
        url: "https://zentao.example.test/file-download-7.html",
      },
    ],
    comments: [],
    availableActions: [],
  };
  const bridge = {
    openImage: vi.fn(),
    postMessage,
    subscribe: () => () => {},
    connect: () => () => {},
  };

  render(
    <WorkbenchBridgeContext.Provider value={bridge}>
      <WorkItemCard item={detail} viewing={{ account: "dev", displayName: "张开发" }} />
      <Detail
        detail={detail}
        commitMessageEnabled={false}
        generatingCommit={false}
        submitting={false}
        error={undefined}
        canPrevious={false}
        canNext={false}
        position="1 / 1"
        loading={false}
        connectionOffline={false}
        connecting={false}
        openByIdKind="bug"
        connectionReady
        drafts={new ActionDrafts()}
      />
    </WorkbenchBridgeContext.Provider>,
  );

  expect(screen.getAllByText("P1")).toHaveLength(2);
  expect(screen.getAllByText("严重")).toHaveLength(2);
  expect(screen.getByText("未确认")).toBeTruthy();
  expect(screen.getByText("李测试 (2026-12-10)")).toBeTruthy();
  expect(screen.getByText("优化需求")).toBeTruthy();
  expect(screen.getByText("主干, V2.1")).toBeTruthy();
  expect(screen.getByText("2 次")).toBeTruthy();
  expect(screen.getByText("迭代 12")).toBeTruthy();
  expect(screen.getByText("导出模块")).toBeTruthy();
  expect(screen.getByText("2 KB")).toBeTruthy();

  fireEvent.click(screen.getByText("dump.zip"));
  expect(postMessage).toHaveBeenCalledWith({
    type: "workbench/download-attachment",
    id: 7,
    name: "dump.zip",
    url: "https://zentao.example.test/file-download-7.html",
  });
  fireEvent.click(screen.getByLabelText("在禅道中打开附件 dump.zip"));
  expect(postMessage).toHaveBeenCalledWith({
    type: "workbench/open-item",
    url: "https://zentao.example.test/file-download-7.html",
  });
});

it("renders parentTask and childTasks on task detail and navigates via workbench/open-related", () => {
  const postMessage = vi.fn();
  const detail: WorkItemDetailView = {
    kind: "task",
    id: 50,
    title: "拆分父任务",
    status: "进行中",
    statusKey: "doing",
    assignee: "张开发",
    parentTask: { id: 10, title: "顶级任务" },
    childTasks: [
      {
        kind: "task",
        id: 51,
        title: "实现接口",
        status: "未开始",
        statusKey: "wait",
        assignee: "张开发",
        dueState: "none",
        terminal: false,
        url: "https://zentao.example.test/task-view-51.html",
      },
    ],
    dueState: "none",
    terminal: false,
    url: "https://zentao.example.test/task-view-50.html",
    description: "任务说明",
    images: [],
    comments: [],
    availableActions: ["comment", "assign-task"],
  };
  const bridge = {
    openImage: vi.fn(),
    postMessage,
    subscribe: () => () => {},
    connect: () => () => {},
  };

  render(
    <WorkbenchBridgeContext.Provider value={bridge}>
      <Detail
        detail={detail}
        commitMessageEnabled={false}
        generatingCommit={false}
        submitting={false}
        error={undefined}
        canPrevious={false}
        canNext={false}
        position="1 / 1"
        loading={false}
        connectionOffline={false}
        connecting={false}
        openByIdKind="task"
        connectionReady
        drafts={new ActionDrafts()}
      />
    </WorkbenchBridgeContext.Provider>,
  );

  fireEvent.click(screen.getByText("#10 顶级任务"));
  expect(postMessage).toHaveBeenCalledWith({
    type: "workbench/open-related",
    kind: "task",
    id: 10,
  });
  fireEvent.click(screen.getByText("#51 实现接口 · 未开始"));
  expect(postMessage).toHaveBeenCalledWith({
    type: "workbench/open-related",
    kind: "task",
    id: 51,
  });
});

it("exposes direct export button in detail header and surfaces image load error reason with log viewer", async () => {
  const postMessage = vi.fn();
  const openLogs = vi.fn();
  const detail: WorkItemDetailView = {
    kind: "bug",
    id: 35428,
    title: "详情图片失败",
    status: "激活",
    statusKey: "active",
    assignee: "张开发",
    dueState: "none",
    terminal: false,
    url: "https://zentao.example.test/bug-view-35428.html",
    description: "",
    descriptionBlocks: [{ type: "image", image: { imageId: "img-1", alt: "截图" } }],
    images: [{ imageId: "img-1", alt: "截图" }],
    comments: [],
    availableActions: [],
  };
  const bridge = {
    openImage: vi.fn(),
    loadImage: vi.fn(async () => {
      throw new Error("禅道返回的文件格式无效");
    }),
    openLogs,
    canExport: true,
    postMessage,
    subscribe: () => () => {},
    connect: () => () => {},
  };

  render(
    <WorkbenchBridgeContext.Provider value={bridge}>
      <Detail
        detail={detail}
        commitMessageEnabled={false}
        generatingCommit={false}
        submitting={false}
        error={undefined}
        canPrevious={false}
        canNext={false}
        position="1 / 1"
        loading={false}
        connectionOffline={false}
        connecting={false}
        openByIdKind="bug"
        connectionReady
        drafts={new ActionDrafts()}
      />
    </WorkbenchBridgeContext.Provider>,
  );

  fireEvent.click(screen.getByRole("button", { name: "导出详情" }));
  expect(postMessage).toHaveBeenCalledWith({ type: "workbench/export-detail" });

  fireEvent.click(screen.getByRole("button", { name: /加载图片/ }));
  expect(
    await screen.findByRole("button", {
      name: /图片加载失败 \(禅道返回的文件格式无效\), 点击重试/,
    }),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "查看日志" }));
  expect(openLogs).toHaveBeenCalledTimes(1);
});
