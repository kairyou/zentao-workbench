import { workItemsFromInput } from "@zentao-workbench/workbench/commit-work-items";
import * as vscode from "vscode";
import type { CommitRepository } from "./git";

const SETTING_SECTION = "devToolkit.commitMessage";
const SETTING = "offerResolveBug";
/** VSCode hides an information toast after 15 seconds while the window has focus. */
const TOAST_VISIBLE_MS = 15_000;

interface Commit {
  hash: string;
  message: string;
}

type OfferedCommit = Commit & { branch?: string };

interface OpenOffer {
  commit: OfferedCommit;
  shownAt: number;
}

/** The ZenTao side reads Bug state and opens drafts. */
export interface ResolveAfterCommitSource {
  /** The Bug when it is in the user's assigned list and can still be resolved. */
  unresolvedBug(id: number): Promise<{ title: string } | undefined>;
  showBug(id: number): Promise<void>;
  /** Opens the Bug's resolve form with this comment; the user still submits it. */
  openResolveForm(id: number, comment: string): Promise<void>;
}

interface WatchedRepository extends Pick<CommitRepository, "state"> {
  onDidCommit?: vscode.Event<void>;
  getCommit(ref: string): Promise<Commit>;
}
interface WatchedGitApi {
  repositories: WatchedRepository[];
  onDidOpenRepository: vscode.Event<WatchedRepository>;
  onDidCloseRepository?: vscode.Event<WatchedRepository>;
}

export function bugsFromCommitTitle(message: string): number[] {
  return workItemsFromInput(message.split(/\r?\n/, 1)[0] ?? "").flatMap((item) =>
    item.kind === "bug" ? [item.id] : [],
  );
}

/**
 * After a VSCode commit, offers to open resolve forms for assigned, unresolved Bugs.
 */
export class ResolveAfterCommit implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly repoSubscriptions = new Map<WatchedRepository, vscode.Disposable>();
  private readonly open = new Map<string, OpenOffer>();
  private disposed = false;

  constructor(private readonly source: ResolveAfterCommitSource) {}

  async start(): Promise<void> {
    try {
      const extension = vscode.extensions.getExtension<{
        enabled: boolean;
        getAPI(version: 1): WatchedGitApi;
      }>("vscode.git");
      const git = await extension?.activate();
      if (this.disposed || !git?.enabled) return;
      this.watch(git.getAPI(1));
    } catch {
      // Without the Git extension there is nothing to watch.
    }
  }

  watch(api: WatchedGitApi): void {
    const follow = (repository: WatchedRepository) => {
      if (this.repoSubscriptions.has(repository)) return;
      // onDidCommit fires for commits made through VSCode, not for `git commit` in a terminal.
      const subscription = repository.onDidCommit?.(() => void this.committed(repository));
      if (subscription) this.repoSubscriptions.set(repository, subscription);
    };
    const unfollow = (repository: WatchedRepository) => {
      const subscription = this.repoSubscriptions.get(repository);
      if (!subscription) return;
      subscription.dispose();
      this.repoSubscriptions.delete(repository);
    };
    for (const repository of api.repositories) follow(repository);
    this.disposables.push(api.onDidOpenRepository(follow));
    if (api.onDidCloseRepository) this.disposables.push(api.onDidCloseRepository(unfollow));
  }

  async committed(repository: WatchedRepository): Promise<void> {
    if (!this.enabled()) return;
    const branch = repository.state?.HEAD?.name;
    let commit: OfferedCommit;
    try {
      commit = { ...(await repository.getCommit("HEAD")), branch };
    } catch {
      return;
    }
    const ids = bugsFromCommitTitle(commit.message);
    if (!ids.length) return;
    if (ids.length === 1 && this.joinVisibleOffer(String(ids[0]), commit)) return;
    const bugs = await this.eligibleBugs(ids);
    if (!bugs.length || !this.enabled()) return;
    const key = bugs
      .map((bug) => bug.id)
      .sort((left, right) => left - right)
      .join(",");
    if (this.joinVisibleOffer(key, commit)) return;
    const offer: OpenOffer = { commit, shownAt: Date.now() };
    this.open.set(key, offer);
    const single = bugs.length === 1 ? bugs[0] : undefined;
    const directActions = new Map(bugs.map(({ id }) => [`bug#${id}`, id]));
    let choice: string | undefined;
    try {
      choice = single
        ? await vscode.window.showInformationMessage(
            `提交已关联 bug#${single.id} ${single.title}, 要标记解决吗?`,
            "标记解决",
            "查看详情",
            "不再提示",
          )
        : await vscode.window.showInformationMessage(
            `本次提交关联 ${bugs.length} 个待解决 Bug`,
            ...directActions.keys(),
            "不再提示",
          );
    } finally {
      // Closing the offer means "not yet": the next commit naming this Bug asks again.
      commit = this.open.get(key)?.commit ?? offer.commit;
      if (this.open.get(key) === offer) this.open.delete(key);
    }
    if (!choice || !this.enabled()) return;
    const directBug = directActions.get(choice);
    try {
      if (choice === "标记解决" && single)
        await this.source.openResolveForm(single.id, this.comment(commit));
      else if (choice === "查看详情" && single) await this.source.showBug(single.id);
      else if (directBug !== undefined) {
        const eligible = await this.source.unresolvedBug(directBug).catch(() => undefined);
        if (!this.enabled()) return;
        if (eligible) await this.source.openResolveForm(directBug, this.comment(commit));
        else void vscode.window.showInformationMessage(`bug#${directBug} 已不在待处理范围内`);
      } else if (choice === "不再提示") {
        await vscode.workspace
          .getConfiguration(SETTING_SECTION)
          .update(SETTING, false, vscode.ConfigurationTarget.Global);
        void vscode.window.showInformationMessage(
          "提交后不再提示解决 Bug, 可在设置中搜索 offerResolveBug 重新开启",
        );
      }
    } catch (error) {
      if (!this.disposed)
        void vscode.window.showErrorMessage(error instanceof Error ? error.message : "操作失败");
    }
  }

  private enabled(): boolean {
    return !this.disposed && vscode.workspace.getConfiguration(SETTING_SECTION).get(SETTING, true);
  }

  private async eligibleBugs(ids: number[]) {
    const bugs = await Promise.all(
      ids.map(async (id) => {
        const bug = await this.source.unresolvedBug(id).catch(() => undefined);
        return bug ? { id, title: bug.title } : undefined;
      }),
    );
    return bugs.filter((bug) => bug !== undefined);
  }

  private comment({ hash, branch }: OfferedCommit): string {
    return `提交 ${hash.slice(0, 7)}${branch ? `, 分支 ${branch}` : ""}.`;
  }

  /**
   * A toast hides into the notification center after about 15 seconds while its answer stays
   * pending, so only a toast still on screen takes over a new commit; one hidden there gets a
   * fresh toast. Either answer uses the newest commit.
   */
  private joinVisibleOffer(key: string, commit: OfferedCommit): boolean {
    const offer = this.open.get(key);
    if (!offer) return false;
    offer.commit = commit;
    return Date.now() - offer.shownAt < TOAST_VISIBLE_MS;
  }

  dispose(): void {
    this.disposed = true;
    this.open.clear();
    for (const subscription of this.repoSubscriptions.values()) subscription.dispose();
    this.repoSubscriptions.clear();
    for (const disposable of this.disposables) disposable.dispose();
  }
}
