// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PageFind } from "./PageFind";

let highlights: Map<string, Set<Range>>;
const rangeRect = vi.fn<() => DOMRect>();

beforeEach(() => {
  highlights = new Map();
  vi.stubGlobal("CSS", { ...CSS, highlights });
  vi.stubGlobal(
    "Highlight",
    class extends Set<Range> {
      constructor(...ranges: Range[]) {
        super(ranges);
      }
    },
  );
  rangeRect.mockReturnValue({
    top: 80,
    bottom: 100,
    left: 0,
    right: 100,
    width: 100,
    height: 20,
    x: 0,
    y: 80,
    toJSON: () => ({}),
  });
  vi.spyOn(document, "createRange").mockImplementation(() => {
    const range = new Range();
    range.getBoundingClientRect = rangeRect;
    return range;
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function openFind(modifier = "ctrlKey") {
  expect(fireEvent.keyDown(window, { key: "f", [modifier]: true })).toBe(false);
  return screen.getByRole("textbox", { name: "查找当前页面" }) as HTMLInputElement;
}

function search(query: string) {
  const input = openFind();
  fireEvent.change(input, { target: { value: query } });
  return input;
}

const matches = () => [...(highlights.get("page-find") ?? [])].map((range) => range.toString());
const active = () => [...(highlights.get("page-find-active") ?? [])][0];

describe("PageFind", () => {
  it("limits Ctrl+F to its panel and clears only that panel's highlights", () => {
    function Panel({ name, label }: { name: string; label: string }) {
      const [scope, setScope] = useState<HTMLElement | null>(null);
      return (
        <section ref={setScope} aria-label={name}>
          {scope && (
            <PageFind scope={scope}>
              <button type="button">{label}</button>
            </PageFind>
          )}
        </section>
      );
    }
    render(
      <>
        <button type="button">宿主界面</button>
        <Panel name="工作区面板" label="截止日期" />
        <Panel name="侧栏面板" label="自动刷新" />
      </>,
    );
    const shortcut = { key: "f", ctrlKey: true };
    expect(fireEvent.keyDown(screen.getByRole("button", { name: "宿主界面" }), shortcut)).toBe(
      true,
    );
    expect(screen.queryByRole("textbox")).toBeNull();

    const workspace = within(screen.getByRole("region", { name: "工作区面板" }));
    const sidebar = within(screen.getByRole("region", { name: "侧栏面板" }));
    fireEvent.keyDown(workspace.getByRole("button", { name: "截止日期" }), shortcut);
    const workspaceFind = workspace.getByRole("textbox", { name: "查找当前页面" });
    fireEvent.change(workspaceFind, { target: { value: "日期" } });
    expect(sidebar.queryByRole("textbox")).toBeNull();
    fireEvent.keyDown(sidebar.getByRole("button", { name: "自动刷新" }), shortcut);
    fireEvent.change(sidebar.getByRole("textbox"), { target: { value: "刷新" } });
    expect(matches()).toEqual(["日期", "刷新"]);

    fireEvent.keyDown(workspaceFind, { key: "Escape" });
    expect(matches()).toEqual(["刷新"]);
    expect(sidebar.getByRole("status").textContent).toBe("1 / 1");
  });

  it("leaves workspace search and other shortcuts to VS Code", () => {
    render(
      <PageFind>
        <p>content</p>
      </PageFind>,
    );
    expect(fireEvent.keyDown(window, { key: "F", ctrlKey: true, shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(window, { key: "f", ctrlKey: true, altKey: true })).toBe(true);
    expect(screen.queryByRole("region", { name: "页内查找" })).toBeNull();
  });

  it.each(["ctrlKey", "metaKey"])(
    "opens with %s, reselects the query and restores focus on Escape",
    (modifier) => {
      render(
        <PageFind>
          <button type="button">原来的焦点</button>
          <p>关键词</p>
        </PageFind>,
      );
      const original = screen.getByRole("button", { name: "原来的焦点" });
      original.focus();
      const input = openFind(modifier);
      expect(document.activeElement).toBe(input);
      fireEvent.change(input, { target: { value: "关键词" } });
      original.focus();
      openFind(modifier);
      expect(document.activeElement).toBe(input);
      expect(input.selectionStart).toBe(0);
      expect(input.selectionEnd).toBe(3);
      fireEvent.keyDown(input, { key: "Escape" });
      expect(screen.queryByRole("region", { name: "页内查找" })).toBeNull();
      expect(highlights.size).toBe(0);
      expect(document.activeElement).toBe(original);
    },
  );

  it("finds literal Chinese and case-insensitive text across inline nodes without changing the DOM", () => {
    const { container } = render(
      <PageFind>
        <p>
          关键词 key<strong>WORD</strong> a.b A.B axb
        </p>
        <p>key</p>
        <p>word</p>
      </PageFind>,
    );
    const paragraph = container.querySelector("p");
    const text = paragraph?.firstChild;
    const input = search("keyword");
    expect(matches()).toEqual(["keyWORD"]);
    expect(screen.getByRole("status").textContent).toBe("1 / 1");
    fireEvent.change(input, { target: { value: "a.b" } });
    expect(matches()).toEqual(["a.b", "A.B"]);
    fireEvent.change(input, { target: { value: "关键词" } });
    expect(matches()).toEqual(["关键词"]);
    expect(paragraph?.firstChild).toBe(text);
    expect(paragraph?.innerHTML).toBe("关键词 key<strong>WORD</strong> a.b A.B axb");
  });

  it("wraps forward and backward with Enter and buttons, leaving IME confirmation alone", () => {
    render(
      <PageFind>
        <p>bug BUG bug</p>
      </PageFind>,
    );
    const input = search("bug");
    const first = active();
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(active()).toBe(first);
    expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(false);
    expect(screen.getByRole("status").textContent).toBe("2 / 3");
    fireEvent.click(screen.getByRole("button", { name: "下一个匹配" }));
    expect(screen.getByRole("status").textContent).toBe("3 / 3");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(active()?.startOffset).toBe(0);
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(active()?.startOffset).toBe(8);
    fireEvent.click(screen.getByRole("button", { name: "上一个匹配" }));
    expect(active()?.startOffset).toBe(4);
  });

  it("excludes hidden content, collapsed details, form values and editable drafts", () => {
    render(
      <PageFind>
        <p>needle</p>
        <p hidden>needle</p>
        <div style={{ display: "none" }}>
          <p>needle</p>
        </div>
        <p style={{ visibility: "hidden" }}>needle</p>
        <p aria-hidden="true">needle</p>
        <details>
          <summary>Summary</summary>
          <p>needle</p>
        </details>
        <input aria-label="draft" defaultValue="needle" />
        <textarea defaultValue="needle" />
        <div contentEditable suppressContentEditableWarning>
          needle
        </div>
      </PageFind>,
    );
    search("needle");
    expect(matches()).toEqual(["needle"]);
    expect((screen.getByLabelText("draft") as HTMLInputElement).value).toBe("needle");
  });

  it("shows no results, clears matches on an empty query and cleans up when closed or unmounted", () => {
    const { unmount } = render(
      <PageFind>
        <p>bug</p>
      </PageFind>,
    );
    const input = search("absent");
    expect(screen.getByRole("status").textContent).toBe("无结果");
    expect((screen.getByRole("button", { name: "下一个匹配" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    fireEvent.change(input, { target: { value: "bug" } });
    expect(matches()).toEqual(["bug"]);
    fireEvent.change(input, { target: { value: "" } });
    expect(matches()).toEqual([]);
    expect(active()).toBeUndefined();
    fireEvent.click(screen.getByRole("button", { name: "关闭查找" }));
    expect(highlights.size).toBe(0);
    search("bug");
    unmount();
    expect(highlights.size).toBe(0);
    expect(fireEvent.keyDown(window, { key: "f", ctrlKey: true })).toBe(true);
  });

  it("refreshes matches after content changes and visibility changes", async () => {
    const { rerender } = render(
      <PageFind>
        <p>bug old</p>
        <p hidden>bug hidden</p>
      </PageFind>,
    );
    search("bug");
    expect(matches()).toEqual(["bug"]);
    rerender(
      <PageFind>
        <p>new page</p>
        <p>bug hidden</p>
      </PageFind>,
    );
    await waitFor(() => expect(active()?.startContainer.textContent).toBe("bug hidden"));
    expect(screen.getByRole("status").textContent).toBe("1 / 1");
    rerender(
      <PageFind>
        <p>new page</p>
        <p hidden>bug hidden</p>
      </PageFind>,
    );
    await waitFor(() => expect(matches()).toEqual([]));
    expect(screen.getByRole("status").textContent).toBe("无结果");
  });

  it("keeps the editor focus and scroll position when page mutations refresh open find highlights", async () => {
    const scroll = vi.spyOn(window, "scrollBy").mockImplementation(() => {});
    const { rerender } = render(
      <PageFind>
        <p>needle first needle second</p>
        {/* biome-ignore lint/a11y/useSemanticElements: Reproduce the rich-text editor's contenteditable DOM. */}
        <div
          contentEditable
          suppressContentEditableWarning
          tabIndex={0}
          role="textbox"
          aria-label="备注"
        >
          draft
        </div>
      </PageFind>,
    );
    const input = search("needle");
    fireEvent.keyDown(input, { key: "Enter" });
    const editor = screen.getByRole("textbox", { name: "备注" });
    // The user has scrolled down to the action form, above which the match is now off-screen.
    rangeRect.mockReturnValue({ top: -2000, bottom: -1980 } as DOMRect);
    scroll.mockClear();
    editor.focus();
    editor.classList.add("ProseMirror-focused");
    editor.textContent = "edited draft";
    rerender(
      <PageFind>
        <p>needle first needle second</p>
        {/* biome-ignore lint/a11y/useSemanticElements: Reproduce the rich-text editor's contenteditable DOM. */}
        <div
          contentEditable
          suppressContentEditableWarning
          tabIndex={0}
          role="textbox"
          aria-label="备注"
        >
          draft
        </div>
        <p>needle added by a page update</p>
      </PageFind>,
    );
    await waitFor(() => expect(matches()).toHaveLength(3));
    expect(screen.getByRole("status").textContent).toBe("2 / 3");
    expect(document.activeElement).toBe(editor);
    expect(editor.textContent).toBe("edited draft");
    expect(scroll).not.toHaveBeenCalled();
    // Explicit navigation still reveals the match while the find bar stays open.
    fireEvent.click(screen.getByRole("button", { name: "下一个匹配" }));
    expect(scroll).toHaveBeenCalledTimes(1);
    scroll.mockClear();
    fireEvent.change(input, { target: { value: "first" } });
    expect(scroll).toHaveBeenCalledTimes(1);
  });

  it("scrolls to the matched range deep inside a long paragraph without submitting the page form", () => {
    const submit = vi.fn();
    const scroll = vi.spyOn(window, "scrollBy").mockImplementation(() => {});
    render(
      <PageFind>
        <form onSubmit={submit}>
          <p>{`${"long description ".repeat(1000)}needle`}</p>
          <input aria-label="comment" />
        </form>
      </PageFind>,
    );
    rangeRect.mockReturnValue({ top: 5000, bottom: 5020 } as DOMRect);
    const input = search("needle");
    expect(active()?.startOffset).toBe(17000);
    expect(scroll).toHaveBeenCalledWith({
      top: 5000 - window.innerHeight / 2,
      behavior: "instant",
    });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(submit).not.toHaveBeenCalled();
    // Page editor Enter is not captured by the find bar.
    expect(fireEvent.keyDown(screen.getByLabelText("comment"), { key: "Enter" })).toBe(true);
  });
});
