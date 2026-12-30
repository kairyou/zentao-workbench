import type {
  CommentContentBlock,
  CommentImageDraft,
  DescriptionBlock,
  WorkbenchViewState,
  WorkItemCommentView,
  WorkItemDetailView,
} from "@zentao-workbench/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CheckIcon, CopyIcon, ZoomInIcon } from "tdesign-icons-react";
import { Button, Dropdown } from "tdesign-react";
import { hasHistoryHeading, itemStatusLabel } from "../../view-model/presentation";
import { CommentInput, commentBlocksToDraft } from "../CommentInput";
import { useWorkbenchBridge, type WorkbenchBridge } from "./bridge";
import { ErrorBanner } from "./ErrorBanner";
import { useAfterSubmit } from "./useAfterSubmit";

function ImageThumbnail({
  uri,
  alt,
  onOpen,
  onError,
}: {
  uri: string;
  alt?: string;
  onOpen: () => void;
  onError: () => void;
}): React.JSX.Element {
  const { copyImage } = useWorkbenchBridge();
  const image = useRef<HTMLImageElement>(null);
  const clearTimer = useRef<number | undefined>(undefined);
  const [copyState, setCopyState] = useState<"copying" | "copied" | "failed">();
  useEffect(
    () => () => {
      if (clearTimer.current !== undefined) window.clearTimeout(clearTimer.current);
    },
    [],
  );
  const triggerCopy = () => {
    if (!copyImage || !image.current || copyState === "copying") return;
    if (clearTimer.current !== undefined) {
      window.clearTimeout(clearTimer.current);
      clearTimer.current = undefined;
    }
    setCopyState("copying");
    // Invoke in the user gesture, before awaiting image encoding.
    void copyImage(image.current).then(
      () => {
        setCopyState("copied");
        clearTimer.current = window.setTimeout(() => {
          clearTimer.current = undefined;
          setCopyState((current) => (current === "copied" ? undefined : current));
        }, 2500);
      },
      () => setCopyState("failed"),
    );
  };
  const preview = (
    <Button
      className="detail-image-preview"
      variant="text"
      title="点击查看大图"
      aria-label={`查看大图: ${alt || "ZenTao 图片"}`}
      onClick={onOpen}
    >
      <img
        ref={image}
        crossOrigin={copyImage ? "anonymous" : undefined}
        src={uri}
        alt={alt || "ZenTao 图片"}
        onError={onError}
      />
    </Button>
  );
  const frame = (
    <div className="detail-image-frame">
      {preview}
      {copyImage ? (
        <div
          className={
            copyState === "copied" || copyState === "copying"
              ? "detail-image-overlay is-pinned"
              : "detail-image-overlay"
          }
        >
          <button
            type="button"
            className={
              copyState === "copied" ? "detail-image-copy-btn is-copied" : "detail-image-copy-btn"
            }
            disabled={copyState === "copying"}
            aria-label="复制图片"
            title="复制图片"
            onClick={(event) => {
              event.stopPropagation();
              triggerCopy();
            }}
          >
            {copyState === "copied" ? (
              <CheckIcon aria-hidden="true" />
            ) : (
              <CopyIcon aria-hidden="true" />
            )}
            <span>
              {copyState === "copying" ? "复制中" : copyState === "copied" ? "已复制" : "复制"}
            </span>
          </button>
        </div>
      ) : null}
    </div>
  );
  return (
    <figure className="detail-image">
      {copyImage ? (
        <Dropdown
          trigger="context-menu"
          options={[
            {
              content: "查看大图",
              value: "open-image",
              prefixIcon: <ZoomInIcon />,
              onClick: onOpen,
            },
            {
              content: "复制图片",
              value: "copy-image",
              prefixIcon: <CopyIcon />,
              disabled: copyState === "copying",
              onClick: triggerCopy,
            },
          ]}
        >
          {frame}
        </Dropdown>
      ) : (
        frame
      )}
      {alt ? <figcaption>{alt}</figcaption> : null}
      {copyState && (
        <figcaption
          className="detail-image-status"
          data-tone={copyState === "failed" ? "error" : copyState === "copied" ? "success" : "info"}
          role={copyState === "failed" ? "alert" : "status"}
        >
          {copyState === "copying"
            ? "正在复制图片..."
            : copyState === "copied"
              ? "图片已复制"
              : "图片复制失败. 请重试."}
        </figcaption>
      )}
    </figure>
  );
}

type ImageState =
  | { status: "waiting" | "loading" }
  | { status: "failed"; reason?: string }
  | { status: "loaded"; uri: string };

function DeferredImage({
  imageId,
  alt,
  loadImage,
}: {
  imageId: string;
  alt?: string;
  loadImage: NonNullable<WorkbenchBridge["loadImage"]>;
}) {
  const { openImage, openLogs, scrollContainer } = useWorkbenchBridge();
  const placeholder = useRef<HTMLDivElement>(null);
  const request = useRef<Promise<string> | null>(null);
  const [image, setImage] = useState<ImageState>({ status: "waiting" });

  const load = useCallback(() => {
    if (request.current) return;
    const pending = loadImage(imageId);
    request.current = pending;
    setImage({ status: "loading" });
    void pending.then(
      (uri) => {
        if (request.current !== pending) return;
        request.current = null;
        setImage({ status: "loaded", uri });
      },
      (error) => {
        if (request.current !== pending) return;
        request.current = null;
        const reason =
          error instanceof Error && error.message.trim() ? error.message.trim() : undefined;
        setImage({ status: "failed", reason });
      },
    );
  }, [imageId, loadImage]);

  useEffect(
    () => () => {
      request.current = null;
    },
    [],
  );
  useEffect(() => {
    if (
      !placeholder.current ||
      image.status !== "waiting" ||
      typeof IntersectionObserver === "undefined"
    )
      return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        load();
      },
      { root: scrollContainer ?? null },
    );
    observer.observe(placeholder.current);
    return () => observer.disconnect();
  }, [image.status, load, scrollContainer]);

  if (image.status === "loaded")
    return (
      <ImageThumbnail
        uri={image.uri}
        alt={alt}
        onOpen={() => openImage(image.uri)}
        onError={() => setImage({ status: "failed" })}
      />
    );
  return (
    <div ref={placeholder} className="detail-image-placeholder">
      <Button variant="text" size="small" onClick={load}>
        {image.status === "failed"
          ? image.reason && image.reason !== "图片加载失败"
            ? `图片加载失败 (${image.reason}), 点击重试`
            : "图片加载失败, 点击重试"
          : image.status === "loading"
            ? "正在加载图片..."
            : "加载图片"}
        {alt ? `: ${alt}` : ""}
      </Button>
      {image.status === "failed" && openLogs ? (
        <Button variant="text" size="small" onClick={openLogs}>
          查看日志
        </Button>
      ) : null}
    </div>
  );
}

function DescriptionImage({ image }: { image: NonNullable<DescriptionBlock["image"]> }) {
  const { openImage, restoreImage, loadImage } = useWorkbenchBridge();
  const { webviewUri, imageId, alt } = image;
  const [failedUri, setFailedUri] = useState<string>();
  if (imageId && loadImage)
    return <DeferredImage key={imageId} imageId={imageId} alt={alt} loadImage={loadImage} />;
  return webviewUri && webviewUri !== failedUri ? (
    <ImageThumbnail
      key={webviewUri}
      uri={webviewUri}
      alt={alt}
      onOpen={() => openImage(webviewUri)}
      onError={() => {
        setFailedUri(webviewUri);
        // The local copy may have been removed; the Host restores it and re-posts a new URI.
        restoreImage?.(webviewUri);
      }}
    />
  ) : (
    <p className="muted">图片加载失败{alt ? `: ${alt}` : ""}</p>
  );
}

function CommentEditForm({
  detail,
  comment,
  disabled,
  error,
  onCancel,
}: {
  detail: WorkItemDetailView;
  comment: WorkItemCommentView;
  disabled: boolean;
  error?: string;
  onCancel: () => void;
}): React.JSX.Element {
  const { postMessage, loadImage } = useWorkbenchBridge();
  const initial = useMemo(
    () => commentBlocksToDraft(comment.blocks, comment.content),
    [comment.blocks, comment.content],
  );
  const [text, setText] = useState(initial.text);
  const [images, setImages] = useState<CommentImageDraft[]>([]);
  const [content, setContent] = useState<CommentContentBlock[]>(initial.content);
  const [reading, setReading] = useState(false);
  const [localError, setLocalError] = useState<string>();

  const hasContent =
    Boolean(text.trim()) ||
    images.length > 0 ||
    content.some((block) => block.type === "image" || block.type === "existing-image");

  const handleSave = () => {
    if (disabled || reading) return;
    if (!hasContent) {
      setLocalError("回复内容不能为空");
      return;
    }
    const actionId = Number(comment.id);
    if (!Number.isSafeInteger(actionId) || actionId <= 0) {
      setLocalError("该历史记录不支持编辑");
      return;
    }
    setLocalError(undefined);
    postMessage({
      type: "workbench/submit-action",
      payload: {
        kind: detail.kind,
        id: detail.id,
        action: "edit-comment",
        actionId,
        comment: text,
        images: images.length ? images : undefined,
        commentContent: content.length ? content : undefined,
      },
    });
  };

  return (
    <div className="comment-edit-form">
      <CommentInput
        initialDraft={{ document: initial.document, text: initial.text }}
        value={text}
        onChange={(next) => {
          setText(next);
          if (localError) setLocalError(undefined);
        }}
        onImagesChange={(next) => {
          setImages(next);
          if (localError) setLocalError(undefined);
        }}
        onContentChange={setContent}
        disabled={disabled}
        onReadingChange={setReading}
        ariaLabel="编辑备注"
        loadImage={loadImage}
      />
      {localError || error ? <ErrorBanner>{localError || error}</ErrorBanner> : null}
      <div className="comment-edit-actions">
        <Button size="small" variant="outline" tag="button" disabled={disabled} onClick={onCancel}>
          取消
        </Button>
        <Button
          size="small"
          theme="primary"
          tag="button"
          disabled={disabled || reading}
          onClick={handleSave}
        >
          保存
        </Button>
      </div>
    </div>
  );
}

export function DetailContent({
  detail,
  submitting,
  editDisabled = false,
  actionError,
}: {
  detail: WorkItemDetailView;
  submitting: boolean;
  editDisabled?: boolean;
  actionError?: WorkbenchViewState["actionError"];
}) {
  const { postMessage } = useWorkbenchBridge();
  const [editingCommentId, setEditingCommentId] = useState<string>();
  const [onlyComments, setOnlyComments] = useState(false);
  const editError =
    actionError?.action === "edit-comment" &&
    actionError.actionId !== undefined &&
    String(actionError.actionId) === editingCommentId
      ? actionError.message
      : undefined;
  useAfterSubmit(submitting, editError, () => setEditingCommentId(undefined));
  const detailKey = `${detail.kind}:${detail.id}`;
  const lastDetailKey = useRef(detailKey);
  useEffect(() => {
    if (lastDetailKey.current !== detailKey) {
      lastDetailKey.current = detailKey;
      setEditingCommentId(undefined);
      setOnlyComments(false);
    }
  }, [detailKey]);
  const isUserComment = (comment: WorkItemCommentView) =>
    comment.hasComment ?? !hasHistoryHeading(comment);
  const commentOnlyCount = detail.comments.filter(isUserComment).length;
  const canFilterComments = commentOnlyCount > 0 && commentOnlyCount < detail.comments.length;
  const visibleComments =
    onlyComments && canFilterComments ? detail.comments.filter(isUserComment) : detail.comments;
  return (
    <>
      <section className="detail-section detail-section-card">
        <h2>描述</h2>
        {detail.descriptionBlocks?.length ? (
          <div className="detail-description-content">
            {detail.descriptionBlocks.map((block, index) =>
              block.type === "image" && block.image ? (
                // Blocks are positional; the same image or text can repeat.
                <DescriptionImage key={index} image={block.image} />
              ) : block.content ? (
                <p key={index}>{block.content}</p>
              ) : null,
            )}
          </div>
        ) : (
          <pre>{detail.description || "暂无描述"}</pre>
        )}
        {detail.kind !== "story" &&
        !detail.descriptionBlocks?.length &&
        detail.images.length > 0 ? (
          <div className="detail-images">
            {detail.images.map((image, index) => (
              <DescriptionImage key={index} image={image} />
            ))}
          </div>
        ) : null}
      </section>
      {detail.kind === "task" && detail.childTasks?.length ? (
        <section className="detail-section related-items" aria-label="子任务">
          <h2>子任务 ({detail.childTasks.length})</h2>
          {detail.childTasks.map((item) => (
            <Button
              key={item.id}
              variant="text"
              disabled={submitting}
              onClick={() =>
                postMessage({
                  type: "workbench/open-related",
                  kind: "task",
                  id: item.id,
                })
              }
            >
              #{item.id} {item.title} · {itemStatusLabel(item)}
            </Button>
          ))}
        </section>
      ) : null}
      {detail.kind === "story" ? (
        <>
          <section className="detail-section story-acceptance">
            <h2>验收标准</h2>
            {detail.acceptanceBlocks?.length ? (
              detail.acceptanceBlocks.map((block, index) =>
                block.image ? (
                  <DescriptionImage key={index} image={block.image} />
                ) : (
                  <p key={index}>{block.content}</p>
                ),
              )
            ) : (
              <p className="muted">暂无验收标准</p>
            )}
          </section>
          <section className="detail-section related-items">
            <h2>关联任务</h2>
            {detail.relatedTasks?.length ? (
              detail.relatedTasks.map((item) => (
                <Button
                  key={item.id}
                  variant="text"
                  disabled={submitting}
                  onClick={() =>
                    postMessage({
                      type: "workbench/open-related",
                      kind: "task",
                      id: item.id,
                    })
                  }
                >
                  #{item.id} {item.title} · {itemStatusLabel(item)}
                </Button>
              ))
            ) : (
              <p className="muted">暂无关联任务</p>
            )}
          </section>
        </>
      ) : null}
      <section className="detail-section">
        <div className="detail-section-heading">
          <div className="detail-section-title">
            <h2>历史记录</h2>
            {detail.comments.length > 0 ? (
              <span className="detail-section-count">{visibleComments.length}</span>
            ) : null}
          </div>
          {canFilterComments ? (
            <Button
              size="small"
              variant="text"
              tag="button"
              onClick={() => setOnlyComments((current) => !current)}
            >
              {onlyComments ? "显示全部" : "仅看评论"}
            </Button>
          ) : null}
        </div>
        {detail.comments.length === 0 ? (
          <p className="muted">暂无历史记录</p>
        ) : (
          <div className="comment-timeline">
            {visibleComments.map((comment) => {
              const isEditing = editingCommentId === comment.id && comment.editable === true;
              const showHead = !hasHistoryHeading(comment) || comment.editable === true;
              return (
                <article className="comment" key={comment.id}>
                  {showHead ? (
                    <div className="comment-head">
                      <strong>{comment.actor}</strong>
                      <span className="comment-head-meta">
                        {comment.date ? <span>{comment.date}</span> : null}
                        {comment.editable && !isEditing ? (
                          <Button
                            className="comment-edit-trigger"
                            size="small"
                            variant="text"
                            tag="button"
                            disabled={submitting || editDisabled}
                            aria-label="编辑备注"
                            onClick={() => setEditingCommentId(comment.id)}
                          >
                            编辑
                          </Button>
                        ) : null}
                      </span>
                    </div>
                  ) : null}
                  <div className={isEditing ? "comment-body comment-editing" : "comment-body"}>
                    {isEditing ? (
                      <CommentEditForm
                        key={`${detail.kind}:${detail.id}:${comment.id}`}
                        detail={detail}
                        comment={comment}
                        disabled={submitting}
                        error={editError}
                        onCancel={() => setEditingCommentId(undefined)}
                      />
                    ) : comment.blocks?.length ? (
                      comment.blocks.map((block, index) =>
                        block.image ? (
                          <DescriptionImage key={index} image={block.image} />
                        ) : (
                          <pre key={index}>{block.content}</pre>
                        ),
                      )
                    ) : (
                      <pre>{comment.content}</pre>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </>
  );
}
