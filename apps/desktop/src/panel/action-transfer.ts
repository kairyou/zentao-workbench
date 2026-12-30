import {
  ACTION_CHUNK_BYTES,
  MAX_CHUNKED_ACTION_BYTES,
  type PanelEvent,
  type PanelRequest,
} from "../panel-protocol";

export async function sendChunkedAction(
  request: (message: PanelRequest) => Promise<unknown>,
  input: Extract<PanelRequest, { type: "workbench/submit-action" | "workbench/draft" }>,
): Promise<unknown> {
  const draft = input.type === "workbench/draft";
  const body = new TextEncoder().encode(JSON.stringify(draft ? input : input.payload));
  if (body.length <= 48 * 1024) return request(input);
  if (body.length > MAX_CHUNKED_ACTION_BYTES)
    return draft
      ? [{ type: "workbench/draft-result", requestId: input.requestId, error: true }]
      : ([
          { type: "notification", level: "error", message: "截图和备注太大, 请分次提交" },
        ] satisfies PanelEvent[]);

  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  let submitted = false;
  try {
    for (let offset = 0; offset < body.length; offset += ACTION_CHUNK_BYTES) {
      const bytes = body.subarray(offset, offset + ACTION_CHUNK_BYTES);
      const reply = await request({
        type: draft ? "desktop/stage-draft" : "desktop/stage-action",
        id,
        offset,
        data: btoa(String.fromCharCode(...bytes)),
      });
      if (!Array.isArray(reply) || reply.length) return reply;
    }
    const reply = await request({
      type: draft ? "desktop/save-staged-draft" : "desktop/submit-staged-action",
      id,
      bytes: body.length,
    });
    submitted = true;
    return reply;
  } finally {
    if (!submitted)
      void request({ type: draft ? "desktop/discard-draft" : "desktop/discard-action", id }).catch(
        () => {},
      );
  }
}
