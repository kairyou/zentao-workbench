export const PANEL_REPLY_CHUNK_HANDLER = "zentao.panel-reply";
export const PANEL_REPLY_BYTES = 512 * 1024;

export interface PanelReplyTransfer {
  transferId: string;
  bytes: number;
  first: string;
}

export function isPanelReplyTransfer(value: unknown): value is PanelReplyTransfer {
  return (
    !!value &&
    typeof value === "object" &&
    "transferId" in value &&
    typeof value.transferId === "string" &&
    "bytes" in value &&
    typeof value.bytes === "number" &&
    Number.isSafeInteger(value.bytes) &&
    value.bytes > PANEL_REPLY_BYTES &&
    "first" in value &&
    typeof value.first === "string"
  );
}
