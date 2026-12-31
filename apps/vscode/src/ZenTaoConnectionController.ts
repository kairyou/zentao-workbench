import { normalizeBaseUrl } from "@zentao-workbench/client";
import {
  DEFAULT_CONNECTION_PROFILE,
  EMPTY_WORKBENCH_STATE,
  type ExtensionViewState,
} from "@zentao-workbench/protocol";
import type { ExtensionContext } from "vscode";
import { loadDistributionConfig } from "./distribution";
import type { ReminderManager } from "./ReminderManager";
import type { WorkItemService } from "./WorkItemService";

export const CONNECTION_PROFILE_KEY = "zentao.connectionProfile.v1";
declare const __DEV_TOOLKIT_DEFAULT_ZENTAO_URL__: string;

export function defaultConnectionProfile(baseDir?: string) {
  const fromDistribution = loadDistributionConfig(baseDir).defaultZenTaoUrl;
  const fromBuild =
    typeof __DEV_TOOLKIT_DEFAULT_ZENTAO_URL__ === "string"
      ? __DEV_TOOLKIT_DEFAULT_ZENTAO_URL__
      : "";
  return {
    ...DEFAULT_CONNECTION_PROFILE,
    baseUrl: fromDistribution || fromBuild,
  };
}

export const PASSWORD_SECRET_KEY = "zentao.password";

/** Background probes while offline: 30 s, doubling, at most every 5 minutes. */
const RESUME_BASE_MS = 30_000;
const RESUME_MAX_MS = 5 * 60_000;
/**
 * Each background wait varies by up to 20% either way. A server outage takes
 * every client offline at the same moment; without jitter they would all sign
 * in again on the same schedule when it recovers.
 */
const RESUME_JITTER = 0.2;
/** User actions probe at once, but not more often than this. */
const RESUME_USER_MS = 15_000;
interface ConnectionEnvironment {
  state(): ExtensionViewState;
  replaceState(state: ExtensionViewState): void;
  disposed(): boolean;
  invalidateNavigation(): void;
  loadVisibleList(): Promise<void>;
  /** Reloads what is on screen after a quiet reconnect and publishes the result. */
  resumeView(): Promise<void>;
  markOffline(): void;
  publish(): Promise<void>;
  context: Pick<ExtensionContext, "globalState" | "secrets">;
  service: Pick<
    WorkItemService,
    | "connect"
    | "forgetSession"
    | "clear"
    | "cached"
    | "protectImages"
    | "safeError"
    | "isAuthenticationError"
    | "isOfflineError"
  >;
  reminders(): Pick<
    ReminderManager,
    "updateItems" | "updateInterval" | "updateDueSoonDays" | "refreshNow"
  >;
}

/** Owns authentication, connection persistence and connection-state transitions. */
export class ZenTaoConnectionController {
  private resuming = false;
  private resumeFailures = 0;
  private lastResumeAt = 0;
  /** The current background wait, drawn once per step so heartbeat checks do not re-roll it. */
  private resumeDelay = RESUME_BASE_MS;
  /** The connection state of the current offline episode, to restart the backoff per episode. */
  private offlineEpisode?: ExtensionViewState["connection"];

  constructor(private readonly environment: ConnectionEnvironment) {}

  private jittered(ms: number): number {
    return Math.round(ms * (1 - RESUME_JITTER + 2 * RESUME_JITTER * Math.random()));
  }

  /**
   * Quietly reconnects after a network outage, without the reset a full
   * reconnect does: the open detail, lists and filters stay on screen. Only
   * network-class failures are retried; an authentication failure ends in the
   * usual sign-in error instead of repeated attempts. Writes are never queued.
   */
  async resumeIfOffline(userAction = false): Promise<void> {
    const env = this.environment;
    const before = env.state().connection;
    if (env.disposed() || this.resuming || before.status !== "connection-error" || !before.offline)
      return;
    const now = Date.now();
    if (this.offlineEpisode !== before) {
      // Just went offline: that request already failed, so wait before probing.
      this.offlineEpisode = before;
      this.resumeFailures = 0;
      this.resumeDelay = this.jittered(RESUME_BASE_MS);
      this.lastResumeAt = now;
    }
    const wait = userAction ? RESUME_USER_MS : this.resumeDelay;
    if (now - this.lastResumeAt < wait) return;
    this.resuming = true;
    this.lastResumeAt = now;
    const stillOffline = () =>
      !env.disposed() &&
      env.state().connection === before &&
      before.status === "connection-error" &&
      Boolean(before.offline);
    try {
      const password = await env.context.secrets.get(PASSWORD_SECRET_KEY);
      if (!password || !stillOffline()) return;
      const connection = await env.service.connect(before.profile, password);
      if (!stillOffline()) return;
      this.resumeFailures = 0;
      env.state().connection = {
        status: "ready",
        profile: before.profile,
        hasSavedPassword: true,
        showSettings: false,
        userDisplayName: connection.user.displayName,
      };
      env.state().workbench.error = undefined;
      env.state().workbench.detailError = undefined;
      env.state().workbench.actionError = undefined;
      await env.resumeView();
    } catch (error) {
      if (!stillOffline()) return;
      if (env.service.isAuthenticationError(error)) await this.handleError(error, before.profile);
      else {
        this.resumeFailures += 1;
        this.resumeDelay = this.jittered(
          Math.min(RESUME_MAX_MS, RESUME_BASE_MS * 2 ** this.resumeFailures),
        );
      }
    } finally {
      this.resuming = false;
    }
  }

  async save(
    profile: ExtensionViewState["connection"]["profile"],
    password: string,
  ): Promise<void> {
    let normalizedUrl: string;
    try {
      normalizedUrl = normalizeBaseUrl(profile.baseUrl).toString();
    } catch (error) {
      this.environment.state().connection.error = this.environment.service.safeError(error);
      this.environment.state().connection.status = "unconfigured";
      await this.environment.publish();
      return;
    }

    const account = profile.account.trim();
    const previousProfile = this.environment.state().connection.profile;
    const identityChanged =
      previousProfile.account !== account || previousProfile.baseUrl !== normalizedUrl;
    if (identityChanged && !password) {
      this.environment.state().connection.error = "切换服务器或账号时请填写密码";
      await this.environment.publish();
      return;
    }
    if (!account || (!password && !this.environment.state().connection.hasSavedPassword)) {
      this.environment.state().connection.error = "请输入禅道用户名和密码.";
      this.environment.state().connection.status = "unconfigured";
      await this.environment.publish();
      return;
    }

    const nextProfile = { ...profile, account, baseUrl: normalizedUrl };
    if (identityChanged) {
      this.environment.invalidateNavigation();
      this.environment.service.clear();
      this.environment.state().workbench = { ...EMPTY_WORKBENCH_STATE };
      await this.environment.reminders().updateItems([], new Date().toISOString());
    }
    await this.environment.context.globalState.update(CONNECTION_PROFILE_KEY, nextProfile);
    this.environment.reminders().updateInterval(15);
    this.environment.reminders().updateDueSoonDays(nextProfile.dueSoonDays);
    if (password) await this.environment.context.secrets.store(PASSWORD_SECRET_KEY, password);

    if (!identityChanged && !password && this.environment.state().connection.status === "ready") {
      this.environment.state().connection.profile = nextProfile;
      await this.environment.publish();
      return;
    }

    this.environment.state().connection = {
      status: "connecting",
      profile: nextProfile,
      hasSavedPassword: true,
      showSettings: false,
    };
    await this.environment.publish();
    const savedPassword =
      password || (await this.environment.context.secrets.get(PASSWORD_SECRET_KEY));
    // A password the user just entered is checked by signing in, not by a shared Token.
    if (savedPassword) await this.connect(nextProfile, savedPassword, !password);
  }

  async restore(): Promise<void> {
    if (this.environment.state().connection.status !== "connecting") {
      await this.environment.publish();
      return;
    }
    const password = await this.environment.context.secrets.get(PASSWORD_SECRET_KEY);
    if (!password) return;
    await this.connect(this.environment.state().connection.profile, password);
  }

  async retry(): Promise<void> {
    if (this.environment.state().workbench.submitting || this.resuming) return;
    const before = this.environment.state().connection;
    const password = await this.environment.context.secrets.get(PASSWORD_SECRET_KEY);
    if (
      this.environment.disposed() ||
      this.environment.state().connection !== before ||
      this.resuming ||
      this.environment.state().workbench.submitting
    )
      return;
    if (!password) {
      this.environment.state().connection.status = "unconfigured";
      this.environment.state().connection.showSettings = true;
      await this.environment.publish();
      return;
    }
    if (this.environment.state().workbench.selected) {
      // An explicit retry must preserve the open detail and the Webview's draft.
      let attempt: ExtensionViewState["connection"] = {
        ...before,
        status: "connecting",
        error: undefined,
      };
      this.environment.state().connection = attempt;
      this.resuming = true;
      try {
        await this.environment.publish();
        const connected = await this.environment.service.connect(before.profile, password);
        if (this.environment.disposed() || this.environment.state().connection !== attempt) return;
        attempt = {
          ...attempt,
          status: "ready",
          offline: false,
          userDisplayName: connected.user.displayName,
        };
        this.environment.state().connection = attempt;
        await this.environment.resumeView();
      } catch (error) {
        if (!this.environment.disposed() && this.environment.state().connection === attempt)
          await this.handleError(error, before.profile);
      } finally {
        this.resuming = false;
      }
    } else await this.connect(this.environment.state().connection.profile, password);
  }

  private async connect(
    profile: ExtensionViewState["connection"]["profile"],
    password: string,
    reuseSession = true,
  ): Promise<void> {
    if (this.environment.disposed()) return;
    const { workbench } = this.environment.state();
    this.environment.invalidateNavigation();
    workbench.selected = undefined;
    workbench.canGoBack = false;
    workbench.stories = [];
    workbench.storiesLoaded = false;
    workbench.storiesLoading = false;
    workbench.storiesError = undefined;
    workbench.tasks = [];
    workbench.bugs = [];
    workbench.lastUpdatedAt = undefined;
    workbench.cached = false;
    workbench.browse = undefined;
    workbench.memberView = undefined;
    workbench.assignees = undefined;
    workbench.resolveBuilds = undefined;
    this.environment.service.protectImages([]);
    this.environment.state().connection = {
      status: "connecting",
      profile,
      hasSavedPassword: true,
      showSettings: false,
    };
    workbench.loading = true;
    workbench.error = undefined;
    workbench.detailError = undefined;
    workbench.actionError = undefined;
    const attempt = this.environment.state().connection;
    const cache = this.environment.service.cached(profile);
    if (cache) {
      this.environment.state().workbench = {
        ...workbench,
        tasks: cache.tasks,
        bugs: cache.bugs,
        lastUpdatedAt: cache.updatedAt,
        loading: false,
        cached: true,
      };
    }
    await this.environment.publish();
    try {
      const connection = await this.environment.service.connect(profile, password, {
        reuseSession,
      });
      if (this.environment.state().connection !== attempt) return;
      if (this.environment.disposed()) {
        this.environment.service.clear({ images: false });
        return;
      }
      this.environment.state().connection = {
        status: "ready",
        profile,
        hasSavedPassword: true,
        showSettings: false,
        userDisplayName: connection.user.displayName,
      };
      // One fetch through the scheduler loads the workbench and evaluates reminders.
      this.environment.state().workbench.loading = false;
      void this.environment.loadVisibleList();
      await this.environment.reminders().refreshNow();
    } catch (error) {
      if (this.environment.state().connection !== attempt) return;
      await this.handleError(error, profile);
    }
  }

  async handleError(
    error: unknown,
    profile: ExtensionViewState["connection"]["profile"],
  ): Promise<void> {
    const authenticationError = this.environment.service.isAuthenticationError(error);
    if (authenticationError)
      await Promise.all([
        this.environment.context.secrets.delete(PASSWORD_SECRET_KEY),
        this.environment.service.forgetSession(),
      ]);
    const cache = authenticationError ? undefined : this.environment.service.cached(profile);
    this.environment.state().connection = {
      status: authenticationError ? "authentication-error" : "connection-error",
      offline: this.environment.service.isOfflineError(error),
      profile,
      error: this.environment.service.safeError(error),
      hasSavedPassword: !authenticationError,
      showSettings: authenticationError,
    };
    this.environment.state().workbench = {
      ...this.environment.state().workbench,
      ...(cache
        ? {
            tasks: cache.tasks,
            bugs: cache.bugs,
            lastUpdatedAt: cache.updatedAt,
          }
        : {}),
      loading: false,
      refreshing: false,
      cached: Boolean(cache),
      error: this.environment.service.safeError(error),
    };
    if (this.environment.state().connection.offline) {
      this.environment.markOffline();
      await this.environment.loadVisibleList();
    }
    await this.environment.publish();
  }

  async signOut(): Promise<void> {
    this.environment.invalidateNavigation();
    this.environment.service.protectImages([]);
    await Promise.all([
      this.environment.context.globalState.update(CONNECTION_PROFILE_KEY, undefined),
      this.environment.context.secrets.delete(PASSWORD_SECRET_KEY),
      this.environment.service.forgetSession(),
    ]);
    this.environment.replaceState({
      connection: {
        status: "unconfigured",
        profile: defaultConnectionProfile(),
        hasSavedPassword: false,
        showSettings: false,
      },
      workbench: { ...EMPTY_WORKBENCH_STATE },
    });
    this.environment.service.clear();
    await this.environment.publish();
  }
}
