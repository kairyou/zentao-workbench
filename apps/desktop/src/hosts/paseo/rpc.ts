import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import type { PanelEvent, PanelRequest } from "../../panel-protocol";

function taggedMessage(value: unknown): boolean {
  return (
    value !== null && typeof value === "object" && "type" in value && typeof value.type === "string"
  );
}

export const panelRpc = defineRpc({
  name: "zentao.panel",
  input: z
    .custom<PanelRequest>(taggedMessage)
    .and(z.object({ workspaceId: z.string().min(1).max(256).optional() })),
  output: z.array(z.custom<PanelEvent>(taggedMessage)),
});

export const archiveChunkRpc = defineRpc({
  name: "zentao.archive-chunk",
  input: z.object({ id: z.uuid(), offset: z.number().int().nonnegative() }),
  output: z.instanceof(Uint8Array),
});
