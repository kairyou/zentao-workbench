import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-api-remotes/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-right/client";
import { ShadowPanel } from "../../panel/ShadowPanel";
import type { PanelTransport } from "../../panel-protocol";
import { namespace, packageName, remoteInfo } from "./remote";
import hostStyles from "./styles.scss?inline";

export const inject = ["slots", "sidebarRightTabs", "remote"];

export function apply(ctx: Context): void {
  ctx.effect(async () => {
    const unmount = await ctx.remote.$mount(remoteInfo);
    const host = workbenchHost(ctx);
    const unregisterTab = ctx.sidebarRightTabs.register({
      id: packageName,
      kind: packageName,
      title: () => "禅道",
      guide: [{ id: "workbench", order: 70, title: () => "禅道" }],
    });
    const unregisterBody = ctx.slots.inject("sidebar.right.pane.tab", () =>
      ctx.slots.register({ name: "sidebar.right.pane.tab", key: packageName }, () => (
        <ShadowPanel transport={host} hostStyles={hostStyles} />
      )),
    );
    return () => {
      unregisterBody();
      unregisterTab();
      return unmount();
    };
  });
}

function workbenchHost(ctx: Context): PanelTransport {
  // The desktop preload exposes its native picker only in the local app document.
  const desktop = window as Window & { __DSH_DIRECTORY_PICKER__?: { pick?: unknown } };
  return {
    localExportAvailable: typeof desktop.__DSH_DIRECTORY_PICKER__?.pick === "function",
    async request(input) {
      const method = remoteInfo.methods[`${namespace}/panel`];
      if (!method) throw new Error("禅道接口未加载");
      const result = await method.invoke(ctx.remote, {
        message: JSON.parse(JSON.stringify(input)),
      });
      if (!("ok" in result) || !result.ok) throw new Error("禅道请求失败, 请稍后重试");
      return result.value;
    },
    async copyText(text) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        return false;
      }
    },
    async openExternal(url) {
      window.open(url, "_blank", "noopener,noreferrer");
    },
  };
}
