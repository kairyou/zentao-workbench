import Image from "@tiptap/extension-image";
import {
  type Editor,
  EditorContent,
  type JSONContent,
  type NodeViewProps,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  useEditor,
} from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import type {
  CommentContentBlock,
  CommentImageDraft,
  DescriptionBlock,
} from "@zentao-workbench/protocol";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { CloseIcon, ImageIcon } from "tdesign-icons-react";
import { Alert, Button } from "tdesign-react";
import { clipboardImageFiles, readScreenshots, screenshotAccept } from "../browser-screenshots";

const CommentEditable = createContext(true);
const CommentImageLoader = createContext<((imageId: string) => Promise<string>) | undefined>(
  undefined,
);
const COMMENT_CLIPBOARD = "application/x-dev-toolkit-comment";

/** Accept only our small document vocabulary and local raster images, never clipboard HTML. */
function clipboardNodes(value: unknown, inline = false): JSONContent[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const nodes: JSONContent[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return undefined;
    if (item.type === "text" && typeof item.text === "string") {
      if (item.text) nodes.push({ type: "text", text: item.text });
    } else if (item.type === "hardBreak") nodes.push({ type: "hardBreak" });
    else if (item.type === "paragraph" && !inline) {
      const content = clipboardNodes(item.content ?? [], true);
      if (!content) return undefined;
      nodes.push({ type: "paragraph", content });
    } else if (
      item.type === "image" &&
      typeof item.attrs?.src === "string" &&
      /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(item.attrs.src)
    ) {
      nodes.push({
        type: "image",
        attrs: {
          src: item.attrs.src,
          alt: typeof item.attrs.alt === "string" ? item.attrs.alt : "截图",
        },
      });
    } else return undefined;
  }
  return nodes;
}

function Screenshot({ node, editor, deleteNode, selected }: NodeViewProps) {
  const editable = useContext(CommentEditable);
  const loadImage = useContext(CommentImageLoader);
  const [loadedSrc, setLoadedSrc] = useState<string>("");
  const directSrc = typeof node.attrs.src === "string" ? node.attrs.src : "";
  const imageId = typeof node.attrs.imageId === "string" ? node.attrs.imageId : "";

  useEffect(() => {
    if (directSrc || !imageId || !loadImage) return;
    let active = true;
    void loadImage(imageId).then(
      (uri) => {
        if (active) setLoadedSrc(uri);
      },
      () => {},
    );
    return () => {
      active = false;
    };
  }, [directSrc, imageId, loadImage]);

  const src = directSrc || loadedSrc;
  const alt = typeof node.attrs.alt === "string" && node.attrs.alt ? node.attrs.alt : "截图";
  return (
    <NodeViewWrapper
      as="span"
      className={`comment-image${selected ? " selected" : ""}`}
      contentEditable={false}
    >
      {src ? (
        <img src={src} alt={alt} draggable={false} />
      ) : (
        <span className="comment-image-placeholder">{alt}</span>
      )}
      <Button
        className="comment-image-remove"
        tag="button"
        shape="circle"
        theme="danger"
        variant="text"
        icon={<CloseIcon />}
        disabled={!editable}
        aria-label={`删除${alt}`}
        title="删除截图"
        onClick={() => {
          if (editor.isEditable) deleteNode();
        }}
      />
    </NodeViewWrapper>
  );
}

const ScreenshotNode = Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      existingRef: { default: null },
      imageId: { default: null },
    };
  },
  // Images enter through local paste/file selection only, never arbitrary HTML.
  parseHTML: () => [],
  addNodeView: () => ReactNodeViewRenderer(Screenshot),
}).configure({ inline: true, allowBase64: true });

const extensions = [
  StarterKit.configure({
    blockquote: false,
    bold: false,
    bulletList: false,
    code: false,
    codeBlock: false,
    heading: false,
    horizontalRule: false,
    italic: false,
    link: false,
    listItem: false,
    listKeymap: false,
    orderedList: false,
    strike: false,
    underline: false,
    trailingNode: false,
  }),
  ScreenshotNode,
];

function textDocument(text: string): JSONContent {
  return {
    type: "doc",
    content: text.split(/\r?\n/).map((line) => ({
      type: "paragraph",
      content: line ? [{ type: "text", text: line }] : [],
    })),
  };
}

export function restoreCommentDocument(
  blocks: CommentContentBlock[],
  images: CommentImageDraft[],
): JSONContent {
  let paragraph: JSONContent[] = [];
  const paragraphs = [paragraph];
  for (const block of blocks) {
    if (block.type === "image") {
      const image = images[block.imageIndex];
      if (image)
        paragraph.push({
          type: "image",
          attrs: { src: image.dataUrl, alt: `截图 ${block.imageIndex + 1}` },
        });
      continue;
    }
    if (block.type === "existing-image") {
      paragraph.push({
        type: "image",
        attrs: { src: "", alt: block.alt || "原有图片", existingRef: block.ref },
      });
      continue;
    }
    const lines = block.text.split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      if (index) {
        paragraph = [];
        paragraphs.push(paragraph);
      }
      if (line) paragraph.push({ type: "text", text: line });
    }
  }
  return { type: "doc", content: paragraphs.map((content) => ({ type: "paragraph", content })) };
}

export function commentBlocksToDraft(
  blocks: DescriptionBlock[] | undefined,
  fallbackText: string,
): { document: JSONContent; text: string; content: CommentContentBlock[] } {
  if (!blocks?.length) {
    return {
      document: textDocument(fallbackText),
      text: fallbackText,
      content: fallbackText ? [{ type: "text", text: fallbackText }] : [],
    };
  }
  let paragraph: JSONContent[] = [];
  const paragraphs = [paragraph];
  const content: CommentContentBlock[] = [];
  const textParts: string[] = [];
  for (const block of blocks) {
    if (block.type === "image" && block.image) {
      const ref = block.image.imageId ?? block.image.source ?? block.image.url;
      if (!ref) continue;
      const alt = block.image.alt || "原有图片";
      paragraph.push({
        type: "image",
        attrs: {
          src: block.image.webviewUri ?? "",
          alt,
          existingRef: ref,
          imageId: block.image.imageId ?? null,
        },
      });
      content.push({
        type: "existing-image",
        ref,
        ...(block.image.alt ? { alt: block.image.alt } : {}),
      });
      continue;
    }
    if (block.type === "text" && block.content) {
      const last = content.at(-1);
      if (last?.type === "text") last.text += block.content;
      else content.push({ type: "text", text: block.content });
      textParts.push(block.content);
      const lines = block.content.split(/\r?\n/);
      for (const [index, line] of lines.entries()) {
        if (index) {
          paragraph = [];
          paragraphs.push(paragraph);
        }
        if (line) paragraph.push({ type: "text", text: line });
      }
    }
  }
  return {
    document: {
      type: "doc",
      content: paragraphs.map((nodes) => ({ type: "paragraph", content: nodes })),
    },
    text: textParts.join("\n"),
    content,
  };
}

function readDraft(editor: Editor) {
  const images: CommentImageDraft[] = [];
  const content: CommentContentBlock[] = [];
  function text(value: string) {
    const last = content.at(-1);
    if (last?.type === "text") last.text += value;
    else if (value) content.push({ type: "text", text: value });
  }
  editor.state.doc.forEach((paragraph, _offset, index) => {
    if (index) text("\n");
    paragraph.forEach((node) => {
      if (node.type.name === "image") {
        if (typeof node.attrs.existingRef === "string" && node.attrs.existingRef) {
          content.push({
            type: "existing-image",
            ref: node.attrs.existingRef,
            ...(typeof node.attrs.alt === "string" &&
            node.attrs.alt &&
            node.attrs.alt !== "原有图片"
              ? { alt: node.attrs.alt }
              : {}),
          });
        } else {
          content.push({ type: "image", imageIndex: images.length });
          images.push({ dataUrl: node.attrs.src });
        }
      } else if (node.isText) text(node.text ?? "");
      else if (node.type.name === "hardBreak") text("\n");
    });
  });
  // The line break added after a final screenshot should not become a trailing blank line.
  const last = content.at(-1);
  if (last?.type === "text") {
    last.text = last.text.replace(/\n+$/, "");
    if (!last.text) content.pop();
  }
  return { images, content, text: editor.getText({ blockSeparator: "\n" }) };
}

export function CommentInput(props: {
  value?: string;
  onChange?: (value: string) => void;
  onImagesChange: (images: CommentImageDraft[]) => void;
  onContentChange: (content: CommentContentBlock[]) => void;
  disabled: boolean;
  onReadingChange: (reading: boolean) => void;
  initialDraft?: { document: JSONContent; text: string };
  onDocumentChange?: (document: JSONContent) => void;
  ariaLabel?: string;
  loadImage?: (imageId: string) => Promise<string>;
}) {
  const latest = useRef(props);
  latest.current = props;
  const [error, setError] = useState("");
  const [reading, setReading] = useState(false);
  const busy = useRef(false);
  const mounted = useRef(true);
  const picker = useRef<HTMLInputElement>(null);
  const lastText = useRef(props.initialDraft?.text ?? props.value ?? "");
  const restoringText = useRef(props.initialDraft?.text);
  const editor = useEditor({
    extensions,
    content: props.initialDraft?.document ?? textDocument(props.value ?? ""),
    injectCSS: false,
    editorProps: {
      attributes: {
        role: "textbox",
        "aria-label": props.ariaLabel ?? "回复或备注",
        "aria-multiline": "true",
      },
      handleDOMEvents: {
        copy: (view, event) => copySelection(view, event, false),
        cut: (view, event) => copySelection(view, event, true),
      },
      handlePaste: (_view, event) => {
        event.preventDefault();
        if (!editor?.isEditable || busy.current) return true;
        const local = event.clipboardData?.getData(COMMENT_CLIPBOARD);
        if (local) {
          try {
            const parsed = JSON.parse(local);
            const nodes = parsed?.version === 1 ? clipboardNodes(parsed.content) : undefined;
            if (nodes?.length) {
              editor.chain().focus().insertContent(nodes).run();
              return true;
            }
          } catch {
            /* Fall back to ordinary files/text for an invalid custom payload. */
          }
        }
        const files = clipboardImageFiles(event.clipboardData);
        if (files.length) void insertImages(files);
        else {
          const text = event.clipboardData?.getData("text/plain") ?? "";
          if (text)
            editor.commands.insertContent(
              text
                .split(/\r?\n/)
                .flatMap((line, index) => [
                  ...(index ? [{ type: "hardBreak" }] : []),
                  ...(line ? [{ type: "text", text: line }] : []),
                ]),
            );
        }
        return true;
      },
      // Avoid remote image references and browser file navigation on drop.
      handleDrop: (_view, event) => {
        event.preventDefault();
        return true;
      },
    },
    onUpdate: ({ editor: updated }) => {
      const draft = readDraft(updated);
      lastText.current = draft.text;
      latest.current.onDocumentChange?.(updated.getJSON());
      latest.current.onImagesChange(draft.images);
      latest.current.onContentChange(draft.content);
      latest.current.onChange?.(draft.text);
    },
  });

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    editor?.setEditable(!props.disabled && !reading, false);
  }, [editor, props.disabled, reading]);
  useEffect(() => {
    // Form registers children before applying initialData. Its temporary empty value must not
    // replace a restored image document with plain text during that first registration.
    if (restoringText.current !== undefined) {
      if (props.value !== restoringText.current) return;
      restoringText.current = undefined;
    }
    if (editor && props.value !== undefined && props.value !== lastText.current) {
      lastText.current = props.value ?? "";
      editor.commands.setContent(textDocument(lastText.current));
    }
  }, [editor, props.value]);

  function copySelection(view: NonNullable<Editor["view"]>, event: ClipboardEvent, cut: boolean) {
    if (!event.clipboardData || view.state.selection.empty) return false;
    if (cut && (!view.editable || busy.current)) {
      event.preventDefault();
      return true;
    }
    const slice = view.state.selection.content();
    const nodes = clipboardNodes(slice.content.toJSON());
    if (!nodes) return false;
    // Set both formats in the same native clipboard event. Other applications still get plain text.
    event.clipboardData.setData(COMMENT_CLIPBOARD, JSON.stringify({ version: 1, content: nodes }));
    event.clipboardData.setData(
      "text/plain",
      slice.content.textBetween(0, slice.content.size, "\n"),
    );
    event.preventDefault();
    if (cut) view.dispatch(view.state.tr.deleteSelection().scrollIntoView());
    return true;
  }

  async function insertImages(files: File[]) {
    if (!editor || !files.length || latest.current.disabled || busy.current) return;
    const selection = { from: editor.state.selection.from, to: editor.state.selection.to };
    busy.current = true;
    editor.setEditable(false, false);
    setReading(true);
    latest.current.onReadingChange(true);
    setError("");
    try {
      const images = await readScreenshots(files);
      if (!mounted.current || editor.isDestroyed) return;
      const count = readDraft(editor).images.length;
      // Each screenshot gets its own line, so text and images do not run together in ZenTao.
      const isBreak = (node: { type: { name: string } } | null | undefined) =>
        node?.type.name === "hardBreak";
      const before = editor.state.doc.resolve(selection.from).nodeBefore;
      const after = editor.state.doc.resolve(selection.to).nodeAfter;
      editor.commands.insertContentAt(selection, [
        ...(before && !isBreak(before) ? [{ type: "hardBreak" }] : []),
        ...images.flatMap(({ dataUrl: src }, index) => [
          ...(index ? [{ type: "hardBreak" }] : []),
          { type: "image", attrs: { src, alt: `截图 ${count + index + 1}` } },
        ]),
        ...(isBreak(after) ? [] : [{ type: "hardBreak" }]),
      ]);
    } catch (error) {
      if (mounted.current)
        setError(error instanceof Error ? error.message : "读取截图失败, 请重新选择或粘贴");
    } finally {
      busy.current = false;
      if (mounted.current && !editor.isDestroyed) {
        setReading(false);
        latest.current.onReadingChange(false);
        editor.setEditable(!latest.current.disabled, false);
        if (!latest.current.disabled) editor.commands.focus();
      }
    }
  }

  return (
    <div className="comment-input">
      <div className={`comment-editor${props.disabled || reading ? " disabled" : ""}`}>
        <CommentEditable.Provider value={!props.disabled && !reading}>
          <CommentImageLoader.Provider value={props.loadImage}>
            <EditorContent editor={editor} />
          </CommentImageLoader.Provider>
        </CommentEditable.Provider>
        <div className="comment-editor-toolbar">
          <Button
            size="small"
            variant="text"
            shape="square"
            icon={<ImageIcon />}
            aria-label="插入图片"
            tag="button"
            title="插入图片"
            disabled={props.disabled || reading}
            onClick={() => picker.current?.click()}
          />
          <span className="muted">{reading ? "正在读取图片" : "支持 Ctrl+V 粘贴截图"}</span>
        </div>
      </div>
      <input
        ref={picker}
        type="file"
        hidden
        multiple
        accept={screenshotAccept}
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = "";
          void insertImages(files);
        }}
      />
      {error ? <Alert theme="error" message={error} /> : null}
    </div>
  );
}
