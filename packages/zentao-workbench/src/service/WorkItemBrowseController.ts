import {
  defaultWorkStatuses,
  type ExtensionViewState,
  PERSONAL_LIST_OPEN_MINUTES,
  personalListIsFresh,
  personalWorkItems,
  type WorkBrowseState,
  type WorkItemKind,
} from "@zentao-workbench/protocol";
import type { WorkbenchService } from "./WorkbenchService";

interface BrowseEnvironment {
  state(): ExtensionViewState;
  disposed(): boolean;
  visible(): boolean;
  /** Whether this IDE window has focus. Each window is its own Extension Host and client. */
  focused(): boolean;
  refreshMinutes(): number;
  publish(): Promise<void>;
  service: Pick<WorkbenchService, "cachedBrowse" | "browseItems" | "historyLimited" | "safeError">;
}

/**
 * What asked for a freshness check: showing the panel (`show`) or switching
 * lists (`open`), both with a 2-minute threshold; IDE window focus (`focus`,
 * the configured interval); or the heartbeat (`timer`, the configured
 * interval, focused window only). Only `show` rereads history relations;
 * the others reread assignment and keep history until it is 30 minutes old.
 */
export type RefreshTrigger = "show" | "open" | "focus" | "timer";

/** Owns list loading, stale-response guards and background refresh backoff. */
export class WorkItemBrowseController {
  private readonly browseRequests = new WeakSet<WorkBrowseState>();
  private browseRetries = new WeakMap<WorkBrowseState, { failures: number; after: number }>();

  constructor(private readonly environment: BrowseEnvironment) {}

  /** After reconnecting, failures from the outage must not delay the next load. */
  resetBackoff(): void {
    this.browseRetries = new WeakMap();
  }

  openVisibleList(): Promise<void> {
    const { activeKind, browse } = this.environment.state().workbench;
    return browse?.[activeKind]?.loaded ? this.refreshVisible("open") : this.load(activeKind);
  }

  async refreshVisible(trigger: RefreshTrigger = "timer"): Promise<void> {
    const { workbench, connection } = this.environment.state();
    if (
      this.environment.disposed() ||
      !this.environment.visible() ||
      (trigger === "timer" && !this.environment.focused()) ||
      connection.status !== "ready" ||
      workbench.selected ||
      workbench.submitting ||
      workbench.viewMode === "project"
    )
      return;
    const configured = this.environment.refreshMinutes();
    // Zero disables periodic refresh only; focus then falls back to the opening threshold.
    const interval =
      trigger === "show" || trigger === "open"
        ? PERSONAL_LIST_OPEN_MINUTES
        : trigger === "focus"
          ? configured || PERSONAL_LIST_OPEN_MINUTES
          : configured;
    await this.refreshIfDue(workbench.activeKind, interval, trigger === "show");
  }

  async refreshPersonalInBackground(): Promise<void> {
    const { workbench, connection } = this.environment.state();
    if (
      this.environment.disposed() ||
      connection.status !== "ready" ||
      workbench.submitting ||
      workbench.memberView ||
      workbench.viewMode === "project"
    )
      return;
    await this.refreshIfDue(workbench.activeKind, this.environment.refreshMinutes());
  }

  private async refreshIfDue(kind: WorkItemKind, interval: number, full = false): Promise<void> {
    if (!interval) return;
    const entry = this.environment.state().workbench.browse?.[kind];
    const retry = entry && this.browseRetries.get(entry);
    if (retry && Date.now() < retry.after) return;
    if (personalListIsFresh(entry, interval)) return;
    await this.load(kind, true, full);
  }

  /**
   * `full` rereads every relation; by default a foreground load (first load,
   * manual refresh, after a write) does and a background refresh does not.
   */
  async load(
    kind: WorkItemKind,
    background = false,
    full = !background,
    allHistory = false,
  ): Promise<void> {
    if (this.environment.disposed()) return;
    const { workbench, connection } = this.environment.state();
    if (workbench.viewMode === "project") return;
    if (connection.status !== "ready" && (!connection.offline || workbench.memberView)) return;
    const memberId = workbench.memberView?.member.id;
    const previous = workbench.browse?.[kind];
    if (previous && (previous.loading || this.browseRequests.has(previous))) return;
    const entry: WorkBrowseState = {
      items: previous?.items ?? [],
      statuses: previous?.statuses ?? defaultWorkStatuses(kind),
      loaded: previous?.loaded ?? false,
      updatedAt: previous?.updatedAt,
      cached: previous?.cached,
      // Kept while refreshing so the hint does not flicker.
      historyLimited: previous?.historyLimited,
      loading: !background || !previous?.loaded,
      refreshing: true,
    };
    this.browseRequests.add(entry);
    workbench.browse = { ...workbench.browse, [kind]: entry };
    const isCurrent = () =>
      !this.environment.disposed() &&
      this.environment.state().connection === connection &&
      this.environment.state().workbench.browse?.[kind] === entry;
    await this.environment.publish();
    try {
      if (!memberId && !previous?.loaded) {
        const cached = await this.environment.service.cachedBrowse(connection.profile, kind);
        if (!isCurrent()) return;
        if (cached) Object.assign(entry, cached, { loaded: true, cached: true });
        else if (connection.offline && kind !== "story" && workbench.cached) {
          Object.assign(entry, {
            items: personalWorkItems(workbench, kind),
            loaded: true,
            cached: true,
            notice: "离线仅有个人待办列表, 全部关联工作项需联网加载",
          });
        }
        await this.environment.publish();
      }
      if (connection.status !== "ready") {
        if (!entry.loaded) entry.error = "此列表尚未缓存, 请联网后加载";
        return;
      }
      const items = await this.environment.service.browseItems(kind, memberId, {
        full,
        allHistory,
      });
      if (!isCurrent()) return;
      entry.items = items;
      entry.historyLimited = this.environment.service.historyLimited(kind, memberId);
      entry.loaded = true;
      entry.cached = false;
      entry.updatedAt = new Date().toISOString();
    } catch (error) {
      if (!isCurrent()) return;
      entry.error = this.environment.service.safeError(error);
      const failures = ((previous && this.browseRetries.get(previous)?.failures) || 0) + 1;
      this.browseRetries.set(entry, {
        failures,
        after: Date.now() + Math.min(30, 2 ** failures) * 60_000,
      });
    } finally {
      this.browseRequests.delete(entry);
      entry.refreshing = false;
      if (isCurrent()) entry.loading = false;
      if (isCurrent()) await this.environment.publish();
    }
  }
}
