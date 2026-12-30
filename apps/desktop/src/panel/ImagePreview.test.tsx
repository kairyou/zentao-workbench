// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ImagePreview } from "./ImagePreview";

it("fits the image, zooms around the pointer and lets users pan and close", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(400);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const onClose = vi.fn();
  try {
    act(() => root.render(<ImagePreview uri="data:image/png;base64,AAAA" onClose={onClose} />));
    const dialog = document.querySelector('[role="dialog"]');
    const image = dialog?.querySelector("img");
    const viewport = dialog?.querySelector(".desktop-image-viewport");
    if (!image || !viewport) throw new Error("Missing image preview");
    vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 20, 400, 300));
    Object.defineProperties(image, {
      naturalWidth: { value: 1600 },
      naturalHeight: { value: 900 },
    });
    act(() => {
      image.dispatchEvent(new Event("load"));
    });
    const actualSize = dialog?.querySelector<HTMLButtonElement>("button[title='恢复原尺寸']");
    const fit = [...(dialog?.querySelectorAll("button") ?? [])].find(
      (button) => button.textContent === "适应",
    );
    if (!actualSize || !fit) throw new Error("Missing image preview controls");
    expect(image.style.transform).toContain("scale(0.235)");
    act(() => actualSize.click());
    expect(image.style.transform).toContain("scale(1)");
    const wheel = new WheelEvent("wheel", {
      deltaY: -Math.log(2) / 0.002,
      clientX: 290,
      clientY: 230,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      viewport.dispatchEvent(wheel);
    });
    expect(wheel.defaultPrevented).toBe(true);
    expect(image.style.transform).toBe("translate(-50%, -50%) translate(-80px, -60px) scale(2)");
    const capture = vi.fn();
    Object.defineProperty(viewport, "setPointerCapture", { value: capture });
    act(() => {
      viewport.dispatchEvent(
        new PointerEvent("pointerdown", {
          pointerId: 1,
          clientX: 290,
          clientY: 230,
          button: 0,
          bubbles: true,
        }),
      );
      viewport.dispatchEvent(
        new PointerEvent("pointermove", {
          pointerId: 1,
          clientX: 320,
          clientY: 250,
          bubbles: true,
        }),
      );
    });
    expect(capture).toHaveBeenCalledWith(1);
    expect(image.style.transform).toBe("translate(-50%, -50%) translate(-50px, -40px) scale(2)");
    // The image is 3200 x 1800 after zooming. At either drag limit, the corner
    // is 12 px inside the 400 x 300 viewport.
    for (const direction of [1, -1]) {
      act(() => {
        viewport.dispatchEvent(
          new PointerEvent("pointermove", {
            pointerId: 1,
            clientX: direction * 5000,
            clientY: direction * 5000,
            bubbles: true,
          }),
        );
      });
      expect(image.style.transform).toBe(
        `translate(-50%, -50%) translate(${direction * 1412}px, ${direction * 762}px) scale(2)`,
      );
    }
    act(() => fit.click());
    expect(image.style.transform).toBe("translate(-50%, -50%) translate(0px, 0px) scale(0.235)");
    act(() => image.dispatchEvent(new Event("error")));
    expect(dialog?.querySelector('[role="alert"]')?.textContent).toContain("图片无法显示");
    expect(actualSize.disabled).toBe(true);
    expect(image.style.visibility).toBe("hidden");
    act(() => {
      viewport.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
