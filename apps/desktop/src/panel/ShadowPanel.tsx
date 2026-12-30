import { useCallback, useState } from "react";
import { createPortal } from "react-dom";
import type { PanelTransport } from "../panel-protocol";
import { SharedPanel } from "./SharedPanel";
import { sharedPanelStyles } from "./shadow-styles";

export function ShadowPanel({
  transport,
  hostStyles,
}: {
  transport: PanelTransport;
  hostStyles: string;
}) {
  const [root, setRoot] = useState<ShadowRoot>();
  const mount = useCallback((element: HTMLDivElement | null) => {
    if (element) setRoot(element.shadowRoot ?? element.attachShadow({ mode: "open" }));
  }, []);

  return (
    <div ref={mount} style={{ height: "100%", overflow: "auto" }}>
      {root &&
        createPortal(
          <>
            <style>{sharedPanelStyles + hostStyles}</style>
            <SharedPanel transport={transport} />
          </>,
          root,
        )}
    </div>
  );
}
