import type { AgentHandoffContent } from "@zentao-workbench/workbench/view-model";
import { describe, expect, it, vi } from "vitest";
import { type AgentDestination, createAgentHandoff } from "./agent-handoff";
import { openCodeAgentHandoff } from "./hosts/opencode/agent-handoff";
import { paseoAgentHandoff } from "./hosts/paseo/agent-handoff";
import { prepareAgentContent } from "./panel-protocol";

const item = { kind: "bug", id: 42 } as const;
const content: AgentHandoffContent = {
  ...item,
  token: "prepared",
  title: "Login",
  text: "Full detail",
  imageCount: 0,
  missingImages: 0,
};
function setup(mode: "current" | "choose" = "current") {
  const destination: AgentDestination = {
    id: "target",
    label: "Chosen chat",
    localFiles: true,
    current: vi.fn(async () => true),
    deliver: vi.fn(async () => {}),
  };
  const destinations = vi.fn(async () => [destination]);
  const prepare = vi.fn(async () => content);
  const changed = vi.fn();
  const notice = vi.fn();
  let connected = true;
  const controller = createAgentHandoff(
    { mode, destinations },
    prepare,
    changed,
    notice,
    () => connected,
  );
  return {
    controller,
    destination,
    destinations,
    prepare,
    changed,
    notice,
    disconnect: () => {
      connected = false;
    },
  };
}

describe("shared Agent handoff", () => {
  it("keeps a listing error visible until explicit retry or close without sending", async () => {
    const s = setup("choose");
    s.destinations.mockRejectedValueOnce(new Error("Fixture listing failed"));
    await s.controller.start(item);
    expect(s.changed).toHaveBeenLastCalledWith({
      busy: false,
      item,
      destinations: [],
      error: "Fixture listing failed",
    });
    expect(s.notice).not.toHaveBeenCalled();
    expect(s.destination.deliver).not.toHaveBeenCalled();
    await s.controller.start(item);
    expect(s.changed).toHaveBeenLastCalledWith({
      busy: false,
      item,
      destinations: [s.destination],
    });
    expect(s.destination.deliver).not.toHaveBeenCalled();
    vi.mocked(s.destination.deliver).mockRejectedValueOnce(new Error("Fixture uncertain delivery"));
    await s.controller.select("target");
    expect(s.changed).toHaveBeenLastCalledWith(
      expect.objectContaining({ error: "Fixture uncertain delivery", item }),
    );
    expect(s.destination.deliver).toHaveBeenCalledTimes(1);
    s.controller.cancel();
    expect(s.changed).toHaveBeenLastCalledWith({ busy: false });
  });
  it("requires an explicit selection without preparing or sending to the first choice", async () => {
    const s = setup("choose");
    await s.controller.start(item);
    expect(s.prepare).not.toHaveBeenCalled();
    expect(s.destination.deliver).not.toHaveBeenCalled();
    await s.controller.select("unknown");
    expect(s.prepare).not.toHaveBeenCalled();
    await s.controller.select("target");
    expect(s.destination.deliver).toHaveBeenCalledExactlyOnceWith(content);
    await s.controller.select("target");
    expect(s.destination.deliver).toHaveBeenCalledTimes(1);
  });

  it("captures the target before asynchronous preparation and refuses a changed conversation", async () => {
    const s = setup();
    vi.mocked(s.destination.current).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await s.controller.start(item);
    expect(s.destinations.mock.invocationCallOrder[0]).toBeLessThan(
      s.prepare.mock.invocationCallOrder[0] ?? Infinity,
    );
    expect(s.destination.deliver).not.toHaveBeenCalled();
    expect(s.notice).toHaveBeenCalledWith("error", expect.stringContaining("会话已变化"));
  });

  it.each(["disconnect", "cancel"])(
    "does not deliver after %s during preparation",
    async (reason) => {
      const s = setup();
      let finish: ((value: AgentHandoffContent) => void) | undefined;
      s.prepare.mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const running = s.controller.start(item);
      await vi.waitFor(() => expect(finish).toBeDefined());
      if (reason === "disconnect") s.disconnect();
      else s.controller.cancel();
      finish?.(content);
      await running;
      expect(s.destination.deliver).not.toHaveBeenCalled();
      expect(s.notice).not.toHaveBeenCalled();
    },
  );

  it.each([
    { imageCount: 2, missingImages: 1, localFiles: true, sent: false },
    { imageCount: 2, missingImages: 0, localFiles: false, sent: false },
    { imageCount: 0, missingImages: 0, localFiles: false, sent: true },
    { imageCount: 2, missingImages: 0, localFiles: true, sent: true },
  ])(
    "protects image handoff $imageCount/$missingImages with localFiles=$localFiles",
    async ({ imageCount, missingImages, localFiles, sent }) => {
      const s = setup();
      s.destination.localFiles = localFiles;
      s.prepare.mockResolvedValue({ ...content, imageCount, missingImages });
      await s.controller.start(item);
      expect(s.destination.deliver).toHaveBeenCalledTimes(sent ? 1 : 0);
      if (!sent) expect(s.notice).toHaveBeenCalledWith("error", expect.stringContaining("图片"));
    },
  );

  it("does not choose an ambiguous current target, retry a failed send or submit a different item", async () => {
    const s = setup();
    s.destinations.mockResolvedValueOnce([s.destination, { ...s.destination, id: "other" }]);
    await s.controller.start(item);
    expect(s.prepare).not.toHaveBeenCalled();
    s.prepare.mockResolvedValueOnce({ ...content, id: 999 });
    await s.controller.start(item);
    expect(s.destination.deliver).not.toHaveBeenCalled();
    vi.mocked(s.destination.deliver).mockRejectedValueOnce(new Error("Uncertain delivery"));
    await s.controller.start(item);
    expect(s.destination.deliver).toHaveBeenCalledTimes(1);
    expect(s.notice).toHaveBeenCalledWith("error", "Uncertain delivery");
  });
});

describe("native composer adapters", () => {
  it("uses OpenCode insertion without replacing/sending the existing draft, and fences route visits", async () => {
    const composer = {
      quotable: () => true,
      insert: vi.fn(),
      focus: vi.fn(),
      setText: vi.fn(),
      send: vi.fn(),
    };
    const screen = { composer };
    let session = {
      key: "sidecar\nchat-a",
      id: "chat-a",
      visit: {},
      directory: "/repo",
      server: { builtin: true, client: {} },
    };
    const host = openCodeAgentHandoff({
      screen: { current: () => screen },
      sessions: { current: () => session },
    } as unknown as Parameters<typeof openCodeAgentHandoff>[0]);
    const [target] = (await host?.destinations()) ?? [];
    if (!target) throw new Error("Missing target");
    await target.deliver(content);
    expect(composer.insert).toHaveBeenCalledWith(expect.stringContaining("Full detail"));
    expect(composer.setText).not.toHaveBeenCalled();
    expect(composer.send).not.toHaveBeenCalled();
    session = { ...session, visit: {} };
    expect(await target.current()).toBe(false);
    await expect(target.deliver(content)).rejects.toThrow("会话已变化");
    expect(composer.insert).toHaveBeenCalledTimes(1);
  });

  it("uses the captured Paseo composer and collapses selection instead of overwriting draft text", async () => {
    const target = {
      context: "agent",
      prompt: "Unsent draft",
      focus: vi.fn(async () => {}),
      insertText: vi.fn(),
      setPrompt: vi.fn(),
    };
    type Composer = ReturnType<Parameters<typeof paseoAgentHandoff>[0]>[number];
    let focused: readonly Composer[] = [target as unknown as Composer];
    const host = paseoAgentHandoff(() => focused);
    const [destination] = await host.destinations();
    if (!destination) throw new Error("Missing target");
    await destination.deliver(content);
    expect(target.focus).toHaveBeenCalledWith({
      selection: { start: target.prompt.length, end: target.prompt.length },
    });
    expect(target.insertText).toHaveBeenCalledWith(expect.stringContaining("Full detail"));
    expect(target.setPrompt).not.toHaveBeenCalled();
    focused = [];
    expect(destination.current()).toBe(false);
    expect(await host.destinations()).toEqual([]);
  });

  it("sends only kind and id in desktop/prepare-agent even when passed a detail object with type", async () => {
    const request = vi.fn(async () => [{ type: "desktop/agent-content", ...content }]);
    const detailLike = {
      kind: "bug" as const,
      id: 42,
      type: "codeerror",
      title: "Login",
      description: "huge body",
    };
    const result = await prepareAgentContent(request, detailLike);
    expect(request).toHaveBeenCalledExactlyOnceWith({
      type: "desktop/prepare-agent",
      kind: "bug",
      id: 42,
    });
    expect(result.token).toBe("prepared");
  });
});
