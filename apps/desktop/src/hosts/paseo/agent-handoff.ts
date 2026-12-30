import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { AgentHandoffHost } from "../../agent-handoff";

type Composer = ReturnType<PluginClientContext["composers"]>[number];

export function paseoAgentHandoff(read: () => readonly Composer[]): AgentHandoffHost {
  return {
    mode: "current",
    async destinations() {
      const targets = read();
      const target = targets.length === 1 ? targets[0] : undefined;
      if (target?.context !== "agent") return [];
      return [
        {
          id: "focused",
          label: "当前对话",
          localFiles: true,
          current: () => read()[0] === target,
          async deliver(content) {
            // Collapse the selection at the end; insertText must not replace selected draft text.
            const end = target.prompt.length;
            await target.focus({ selection: { start: end, end } });
            target.insertText(`\n\n${content.text}\n`);
          },
        },
      ];
    },
  };
}
