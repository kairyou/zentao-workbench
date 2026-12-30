import {
  type CSSProperties,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Button, Dialog } from "tdesign-react";

function CopyGlyph() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="9" y="9" width="13" height="13" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

function CheckGlyph() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}

type Point = { x: number; y: number };
type Size = { width: number; height: number };
type View = Point & { scale: number };
const CENTER = { x: 0, y: 0 };
const MAX_SCALE = 8;
const ZOOM_STEP = 1.25;
const IMAGE_EDGE_GAP = 12;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

function imageArea(length: number): number {
  return Math.max(1, length - IMAGE_EDGE_GAP * 2);
}

function panLimits(view: View, image: Size, viewport: Size): Point {
  // Let an edge of the image move far enough to expose a strip of canvas.
  return {
    x: Math.max(0, (image.width * view.scale - imageArea(viewport.width)) / 2),
    y: Math.max(0, (image.height * view.scale - imageArea(viewport.height)) / 2),
  };
}

function constrain(view: View, image: Size, viewport: Size): View {
  const { x, y } = panLimits(view, image, viewport);
  return { ...view, x: clamp(view.x, -x, x), y: clamp(view.y, -y, y) };
}

export function ImagePreview({
  uri,
  copyImage,
  notify,
  onClose,
}: {
  uri: string;
  copyImage?: (image: HTMLImageElement) => Promise<void>;
  notify?: (level: "success" | "error", message: string) => void;
  onClose: () => void;
}) {
  const [viewport, setViewport] = useState<HTMLElement | null>(null);
  const [bounds, setBounds] = useState<Size>({ width: 0, height: 0 });
  const [image, setImage] = useState<Size | null>();
  const [camera, setCamera] = useState<View>();
  const [dragging, setDragging] = useState(false);
  const [copyState, setCopyState] = useState<"copying" | "copied">();
  const imageEl = useRef<HTMLImageElement>(null);
  const copyTimer = useRef<number | undefined>(undefined);
  const drag = useRef<(Point & { id: number }) | null>(null);
  useEffect(
    () => () => {
      if (copyTimer.current !== undefined) window.clearTimeout(copyTimer.current);
    },
    [],
  );
  const handleCopy = () => {
    if (!copyImage || !imageEl.current || copyState === "copying") return;
    if (copyTimer.current !== undefined) {
      window.clearTimeout(copyTimer.current);
      copyTimer.current = undefined;
    }
    setCopyState("copying");
    void copyImage(imageEl.current).then(
      () => {
        setCopyState("copied");
        notify?.("success", "图片已复制");
        copyTimer.current = window.setTimeout(() => {
          copyTimer.current = undefined;
          setCopyState(undefined);
        }, 2000);
      },
      () => {
        setCopyState(undefined);
        notify?.("error", "图片复制失败, 请重试");
      },
    );
  };
  const fit =
    image && bounds.width > 0 && bounds.height > 0
      ? Math.min(1, imageArea(bounds.width) / image.width, imageArea(bounds.height) / image.height)
      : 1;
  const minScale = Math.min(fit, 0.1);
  const view = image && camera ? constrain(camera, image, bounds) : { ...CENTER, scale: fit };
  const limit = image ? panLimits(view, image, bounds) : CENTER;
  const canPan = limit.x > 0 || limit.y > 0;
  const updateView = useCallback(
    (update: (from: View) => View) => {
      if (!image) return;
      setCamera((current) => {
        const from = current ? constrain(current, image, bounds) : { ...CENTER, scale: fit };
        return constrain(update(from), image, bounds);
      });
    },
    [image, bounds, fit],
  );

  useLayoutEffect(() => {
    if (!viewport) return;
    const measure = () => setBounds({ width: viewport.clientWidth, height: viewport.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [viewport]);

  useLayoutEffect(() => {
    if (!viewport || !image) return;
    const wheel = (event: WheelEvent) => {
      if (!event.deltaY) return;
      event.preventDefault();
      const rect = viewport.getBoundingClientRect();
      const anchor = {
        x: event.clientX - rect.left - rect.width / 2,
        y: event.clientY - rect.top - rect.height / 2,
      };
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? bounds.height : 1;
      const factor = Math.exp(-event.deltaY * unit * 0.002);
      updateView((from) => zoomAt(from, factor, anchor, minScale));
    };
    viewport.addEventListener("wheel", wheel, { passive: false });
    return () => viewport.removeEventListener("wheel", wheel);
  }, [viewport, image, bounds.height, minScale, updateView]);

  const zoom = (factor: number) => {
    updateView((from) => zoomAt(from, factor, CENTER, minScale));
  };
  const pan = (x: number, y: number) => {
    updateView((from) => ({ ...from, x: from.x + x, y: from.y + y }));
  };
  const endDrag = (id: number) => {
    if (drag.current?.id !== id) return;
    drag.current = null;
    setDragging(false);
  };
  const modal = { role: "dialog", "aria-modal": true, "aria-label": "图片预览" };
  const previewStyle = image
    ? ({ "--image-height-ratio": image.height / image.width } as CSSProperties)
    : undefined;

  return (
    <Dialog
      {...modal}
      visible
      className="desktop-image-dialog"
      dialogClassName="desktop-image-card"
      header={false}
      footer={false}
      closeBtn={false}
      placement="center"
      width="min(960px, calc(100% - 16px))"
      showInAttachedElement
      closeOnOverlayClick
      closeOnEscKeydown={false}
      onEscKeydown={({ e }) => {
        if (!e.nativeEvent.isComposing) onClose();
      }}
      onClose={onClose}
      onOpened={() => viewport?.focus({ preventScroll: true })}
    >
      <div className="desktop-image-preview" style={previewStyle}>
        <div className="desktop-image-toolbar">
          <strong>图片预览</strong>
          <fieldset className="desktop-image-zoom" aria-label="图片缩放">
            <Button
              tag="button"
              size="small"
              variant="text"
              aria-label="缩小"
              disabled={!image || view.scale <= minScale}
              onClick={() => zoom(1 / ZOOM_STEP)}
            >
              −
            </Button>
            <Button
              tag="button"
              size="small"
              variant="text"
              title="恢复原尺寸"
              aria-label="恢复原尺寸"
              disabled={!image}
              onClick={() => setCamera({ ...CENTER, scale: 1 })}
            >
              {Math.round(view.scale * 100)}%
            </Button>
            <Button
              tag="button"
              size="small"
              variant="text"
              aria-label="放大"
              disabled={!image || view.scale >= MAX_SCALE}
              onClick={() => zoom(ZOOM_STEP)}
            >
              +
            </Button>
            <Button
              tag="button"
              size="small"
              variant="text"
              disabled={!image}
              onClick={() => setCamera(undefined)}
            >
              适应
            </Button>
          </fieldset>
          {copyImage ? (
            <Button
              tag="button"
              size="small"
              variant="outline"
              icon={copyState === "copied" ? <CheckGlyph /> : <CopyGlyph />}
              loading={copyState === "copying"}
              disabled={!image || copyState === "copying"}
              onClick={handleCopy}
            >
              {copyState === "copied" ? "已复制" : "复制图片"}
            </Button>
          ) : null}
          <Button size="small" variant="text" aria-label="关闭图片预览" onClick={onClose}>
            ×
          </Button>
        </div>
        <section
          className="desktop-image-viewport"
          data-pan={dragging ? "dragging" : canPan ? "ready" : undefined}
          ref={setViewport}
          aria-label="图片内容"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users can pan and zoom here.
          tabIndex={0}
          onPointerDown={(event) => {
            if (!canPan || event.button !== 0 || drag.current) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
            setDragging(true);
          }}
          onPointerMove={(event) => {
            const start = drag.current;
            if (start?.id !== event.pointerId) return;
            pan(event.clientX - start.x, event.clientY - start.y);
            drag.current = { id: start.id, x: event.clientX, y: event.clientY };
          }}
          onLostPointerCapture={(event) => endDrag(event.pointerId)}
          onKeyDown={(event) => {
            const direction = PAN_KEYS[event.key];
            if (direction) pan(direction.x, direction.y);
            else if (event.key === "+" || event.key === "=") zoom(ZOOM_STEP);
            else if (event.key === "-") zoom(1 / ZOOM_STEP);
            else if (event.key === "0") setCamera(undefined);
            else return;
            event.preventDefault();
          }}
        >
          {image === null && (
            <p className="desktop-image-error" role="alert">
              图片无法显示, 请刷新详情后重试.
            </p>
          )}
          <img
            ref={imageEl}
            crossOrigin={copyImage ? "anonymous" : undefined}
            src={uri}
            alt="禅道图片"
            draggable={false}
            width={image?.width}
            height={image?.height}
            onError={() => setImage(null)}
            onLoad={({ currentTarget }) => {
              if (currentTarget.naturalWidth && currentTarget.naturalHeight)
                setImage({
                  width: currentTarget.naturalWidth,
                  height: currentTarget.naturalHeight,
                });
            }}
            style={{
              visibility: image ? undefined : "hidden",
              transform: `translate(-50%, -50%) translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
            }}
          />
        </section>
      </div>
    </Dialog>
  );
}

const PAN_KEYS: Readonly<Record<string, Point>> = {
  ArrowLeft: { x: 48, y: 0 },
  ArrowRight: { x: -48, y: 0 },
  ArrowUp: { x: 0, y: 48 },
  ArrowDown: { x: 0, y: -48 },
};

function zoomAt(from: View, factor: number, anchor: Point, minimum: number): View {
  const scale = clamp(from.scale * factor, minimum, MAX_SCALE);
  const ratio = scale / from.scale;
  return {
    scale,
    x: anchor.x + (from.x - anchor.x) * ratio,
    y: anchor.y + (from.y - anchor.y) * ratio,
  };
}
