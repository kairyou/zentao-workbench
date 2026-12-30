import type { Context } from "@opencode/plugin/gui";
import type { AgentHandoffHost } from "../../agent-handoff";

export function openCodeAgentHandoff(ctx: Context): AgentHandoffHost | undefined {
  if (!ctx.screen?.current) return;
  return {
    mode: "current",
    async destinations() {
      const session = ctx.sessions.current();
      const screen = ctx.screen.current();
      if (!session || !screen?.composer.quotable()) return [];
      const { key, visit, directory } = session;
      const client = session.server.client;
      const current = () => {
        const latest = ctx.sessions.current();
        return (
          latest?.key === key &&
          latest.visit === visit &&
          latest.directory === directory &&
          latest.server.client === client &&
          ctx.screen.current() === screen &&
          screen.composer.quotable()
        );
      };
      return [
        {
          id: key,
          label: "当前对话",
          localFiles: session.server.builtin,
          current,
          async deliver(content) {
            if (!current()) throw new Error("当前会话已变化, 请重新操作");
            screen.composer.insert(`\n\n${content.text}\n`);
            screen.composer.focus();
          },
        },
      ];
    },
  };
}
