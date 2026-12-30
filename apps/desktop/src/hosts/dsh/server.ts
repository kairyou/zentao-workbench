import { isAbsolute, join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import { principalOf, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import type {} from "@deepseek-ai/dsh-typert-registry";
import { localFolderExport } from "../../desktop-export";
import { draftDirectory, filePanelStorage } from "../../desktop-storage";
import type { PanelEvent } from "../../panel-protocol";
import { PanelSession } from "../../panel-session";
import { namespace, packageName, remoteInfo } from "./remote";

export const inject = ["typert"];

export async function apply(ctx: Context): Promise<void> {
  await ctx.plugin(WorkbenchService);
  ctx.effect(() =>
    ctx.typert.register({
      package: packageName,
      face: "host",
      schemas: [],
      model: { services: [], events: [], objects: [] },
      invocations: remoteInfo.descriptors,
    }),
  );
}

class WorkbenchService extends TypertRemoteService {
  private readonly session: PanelSession;

  constructor(ctx: Context) {
    super(ctx, namespace);
    const profile: { dir?: unknown; name?: unknown } | undefined = ctx.get("profileContext");
    const dir = profile?.dir;
    const desktopProfile = process.env.DSH_DESKTOP_PROFILE;
    const localDesktop = desktopProfile && desktopProfile === profile?.name;
    const storage = typeof dir === "string" && isAbsolute(dir) ? join(dir, packageName) : undefined;
    this.session = new PanelSession({
      ...(localDesktop ? localFolderExport() : {}),
      storage: storage ? filePanelStorage(storage) : undefined,
      draftDirectory: storage ? join(storage, "drafts") : draftDirectory("dsh"),
    });
    ctx.effect(() => () => this.session.dispose());
  }

  async panel(input: unknown): Promise<PanelEvent[]> {
    if (principalOf(this.ctx.invocation)) {
      throw new Error("只有当前 DSH 主机的所有者可以访问禅道");
    }
    return this.session.request(input);
  }
}
