// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { CommentContentBlock, CommentImageDraft } from "@zentao-workbench/protocol";
import { useState } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { CommentInput } from "./CommentInput";

afterEach(cleanup);

it("copies and cuts selected local text/images and pastes them in order into another editor", async () => {
  const content = vi.fn();
  const images = vi.fn();
  const props = {
    disabled: false,
    onReadingChange: () => {},
    onImagesChange: images,
    onContentChange: content,
  };
  const view = render(<CommentInput {...props} />);
  const input = screen.getByRole("textbox");
  const pasteText = (text: string) =>
    fireEvent.paste(input, {
      clipboardData: { items: [], getData: (type: string) => (type === "text/plain" ? text : "") },
    });
  pasteText("Before");
  const file = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "a.png", {
    type: "image/png",
  });
  fireEvent.paste(input, {
    clipboardData: {
      getData: () => "",
      items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
    },
  });
  await screen.findByRole("img", { name: "截图 1" });
  await waitFor(() => expect(input.getAttribute("contenteditable")).toBe("true"));
  pasteText("After");
  fireEvent.keyDown(input, { key: "a", code: "KeyA", ctrlKey: true });
  const clipboard = new Map<string, string>();
  const transfer = {
    setData: (type: string, value: string) => clipboard.set(type, value),
    getData: (type: string) => clipboard.get(type) ?? "",
    items: [],
  };
  fireEvent.copy(input, { clipboardData: transfer });
  expect(clipboard.get("text/plain")).toBe("BeforeAfter");
  expect(clipboard.get("application/x-dev-toolkit-comment")).toContain("data:image/png;base64,");
  expect(screen.getByRole("img", { name: "截图 1" })).toBeTruthy();
  fireEvent.cut(input, { clipboardData: transfer });
  expect(screen.queryByRole("img", { name: "截图 1" })).toBeNull();
  view.unmount();
  render(<CommentInput {...props} />);
  fireEvent.paste(screen.getByRole("textbox"), { clipboardData: transfer });
  expect(await screen.findByRole("img", { name: "截图 1" })).toBeTruthy();
  expect(content).toHaveBeenLastCalledWith([
    { type: "text", text: "Before\n" },
    { type: "image", imageIndex: 0 },
    { type: "text", text: "\nAfter" },
  ]);
  expect(images).toHaveBeenLastCalledWith([
    { dataUrl: expect.stringContaining("data:image/png;base64,") },
  ]);
});

it.each([
  "https://external.test/pixel.png",
  "data:image/svg+xml;base64,PHN2Zz4=",
  "javascript:alert(1)",
])("rejects unsafe images in a forged internal clipboard: %s", (src) => {
  render(
    <CommentInput
      disabled={false}
      onReadingChange={() => {}}
      onImagesChange={() => {}}
      onContentChange={() => {}}
    />,
  );
  fireEvent.paste(screen.getByRole("textbox"), {
    clipboardData: {
      items: [],
      getData: (type: string) =>
        type === "application/x-dev-toolkit-comment"
          ? JSON.stringify({ version: 1, content: [{ type: "image", attrs: { src } }] })
          : type === "text/plain"
            ? "Safe fallback"
            : "",
    },
  });
  expect(document.querySelector(".comment-editor img")).toBeNull();
  expect(screen.getByRole("textbox").textContent).toBe("Safe fallback");
});

// jsdom has no layout. ProseMirror requests range geometry when undo scrolls the caret.
const rangeRects = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects");
const rangeBounds = Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect");
beforeAll(() => {
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => new DOMRect(),
  });
});
afterAll(() => {
  for (const [key, descriptor] of [
    ["getClientRects", rangeRects],
    ["getBoundingClientRect", rangeBounds],
  ] as const) {
    if (descriptor) Object.defineProperty(Range.prototype, key, descriptor);
    else Reflect.deleteProperty(Range.prototype, key);
  }
});

it("keeps text and more than three images in caret order, with deletion and undo", async () => {
  let content: CommentContentBlock[] = [];
  let images: CommentImageDraft[] = [];
  function Harness() {
    const [value, setValue] = useState("");
    return (
      <CommentInput
        value={value}
        onChange={setValue}
        disabled={false}
        onReadingChange={() => {}}
        onImagesChange={(next) => {
          images = next;
        }}
        onContentChange={(next) => {
          content = next;
        }}
      />
    );
  }
  render(<Harness />);
  const input = screen.getByRole("textbox");
  const pasteText = (text: string) =>
    fireEvent.paste(input, {
      clipboardData: { items: [], getData: (type: string) => (type === "text/plain" ? text : "") },
    });
  pasteText("Before");
  const file = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "a.png", {
    type: "image/png",
  });
  fireEvent.paste(input, {
    clipboardData: {
      getData: () => "",
      items: Array.from({ length: 4 }, () => ({
        kind: "file",
        type: "image/png",
        getAsFile: () => file,
      })),
    },
  });
  await screen.findByRole("img", { name: "截图 4" });
  await waitFor(() => expect(input.getAttribute("contenteditable")).toBe("true"));
  pasteText("After <script>");
  expect(images).toHaveLength(4);
  expect(content).toEqual([
    { type: "text", text: "Before\n" },
    ...Array.from({ length: 4 }, (_, imageIndex) => [
      ...(imageIndex ? [{ type: "text", text: "\n" }] : []),
      { type: "image", imageIndex },
    ]).flat(),
    { type: "text", text: "\nAfter <script>" },
  ]);
  expect(input.querySelector("script")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "删除截图 2" }));
  expect(images).toHaveLength(3);
  expect(content.filter((block) => block.type === "image")).toEqual([
    { type: "image", imageIndex: 0 },
    { type: "image", imageIndex: 1 },
    { type: "image", imageIndex: 2 },
  ]);
  fireEvent.keyDown(input, { key: "z", code: "KeyZ", ctrlKey: true });
  await waitFor(() => expect(images).toHaveLength(4));
});

it("pastes rich clipboard content as text without loading remote images", () => {
  const content = vi.fn();
  render(
    <CommentInput
      disabled={false}
      onReadingChange={() => {}}
      onImagesChange={() => {}}
      onContentChange={content}
    />,
  );
  fireEvent.paste(screen.getByRole("textbox"), {
    clipboardData: {
      items: [],
      getData: (type: string) =>
        type === "text/plain"
          ? "Pasted text"
          : '<img src="https://external.test/pixel.png"><script>bad()</script>',
    },
  });
  expect(content).toHaveBeenLastCalledWith([{ type: "text", text: "Pasted text" }]);
  expect(document.querySelector(".comment-editor img")).toBeNull();
  expect(document.querySelector(".comment-editor script")).toBeNull();
});

it("does not complete a pending image read into a different unmounted draft", async () => {
  const images = vi.fn();
  let reader: FileReader | undefined;
  const read = vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(function (
    this: FileReader,
  ) {
    reader = this;
  });
  const view = render(
    <CommentInput
      disabled={false}
      onReadingChange={() => {}}
      onImagesChange={images}
      onContentChange={() => {}}
    />,
  );
  fireEvent.paste(screen.getByRole("textbox"), {
    clipboardData: {
      getData: () => "",
      items: [
        {
          kind: "file",
          type: "image/png",
          getAsFile: () => new File(["x"], "a.png", { type: "image/png" }),
        },
      ],
    },
  });
  view.unmount();
  await act(async () => {
    if (!reader) throw new Error("Missing reader");
    Object.defineProperty(reader, "result", { value: "data:image/png;base64,eA==" });
    reader.dispatchEvent(new ProgressEvent("load"));
  });
  expect(images).not.toHaveBeenCalled();
  read.mockRestore();
});

it("puts consecutive screenshot pastes on adjacent lines without blank lines", async () => {
  const content = vi.fn();
  render(
    <CommentInput
      disabled={false}
      onReadingChange={() => {}}
      onImagesChange={() => {}}
      onContentChange={content}
    />,
  );
  const input = screen.getByRole("textbox");
  const file = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "a.png", {
    type: "image/png",
  });
  for (const name of ["截图 1", "截图 2"]) {
    fireEvent.paste(input, {
      clipboardData: {
        getData: () => "",
        items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
      },
    });
    await screen.findByRole("img", { name });
    await waitFor(() => expect(input.getAttribute("contenteditable")).toBe("true"));
  }
  expect(content).toHaveBeenLastCalledWith([
    { type: "image", imageIndex: 0 },
    { type: "text", text: "\n" },
    { type: "image", imageIndex: 1 },
  ]);
});
