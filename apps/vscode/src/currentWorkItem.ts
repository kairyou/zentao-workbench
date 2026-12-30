import type { ConnectionProfile } from "@zentao-workbench/protocol";
import type { CommitWorkItem } from "@zentao-workbench/workbench/commit-prompt";
import type { Memento } from "vscode";

/**
 * Tasks and Bugs the user recently worked on in this workspace: picked one for
 * a commit, started it, generated a commit from its detail or copied it for an
 * Agent. Source Control commit generation lists them first in the work item
 * picker and preselects the newest while it is fresh; it never links a commit
 * without the user confirming it.
 */
const RECENT_WORK_ITEMS_KEY = "zentao.recentWorkItems.v1";
/** The single record kept before the recent list; read once so nothing is lost on update. */
const LEGACY_CURRENT_KEY = "zentao.currentWorkItem.v1";
/** Older than this, the newest record no longer says what the user is working on now. */
export const CURRENT_WORK_ITEM_MAX_AGE_MS = 12 * 60 * 60_000;
/** A recent item is kept this long after it was last used; using it again restarts the period. */
export const RECENT_WORK_ITEM_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
export const RECENT_WORK_ITEM_LIMIT = 3;
/** Records of other servers or accounts are kept too, within this total. */
const STORED_LIMIT = 20;

interface WorkItemRecord extends CommitWorkItem {
  baseUrl: string;
  account: string;
  at: string;
}

type Profile = Pick<ConnectionProfile, "baseUrl" | "account">;

function valid(value: unknown): value is WorkItemRecord {
  const record = value as Partial<WorkItemRecord> | undefined;
  return (
    (record?.kind === "task" || record?.kind === "bug") &&
    typeof record.id === "number" &&
    typeof record.baseUrl === "string" &&
    typeof record.account === "string" &&
    Number.isFinite(Date.parse(record.at ?? ""))
  );
}

function stored(state: Memento): WorkItemRecord[] {
  const list = state.get<unknown[]>(RECENT_WORK_ITEMS_KEY);
  if (Array.isArray(list)) return list.filter(valid);
  const legacy = state.get<unknown>(LEGACY_CURRENT_KEY);
  return valid(legacy) ? [legacy] : [];
}

const owned = (record: WorkItemRecord, profile: Profile) =>
  record.baseUrl === profile.baseUrl && record.account === profile.account;

export function rememberCurrentWorkItem(
  state: Memento,
  profile: Profile,
  item: CommitWorkItem,
  now = new Date(),
): Thenable<void> {
  const others = stored(state).filter(
    (record) => !(owned(record, profile) && record.kind === item.kind && record.id === item.id),
  );
  const record: WorkItemRecord = {
    kind: item.kind,
    id: item.id,
    baseUrl: profile.baseUrl,
    account: profile.account,
    at: now.toISOString(),
  };
  const mine = others.filter((entry) => owned(entry, profile)).slice(0, RECENT_WORK_ITEM_LIMIT - 1);
  const rest = others.filter((entry) => !owned(entry, profile));
  return state.update(
    RECENT_WORK_ITEMS_KEY,
    [record, ...mine, ...rest]
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
      .slice(0, STORED_LIMIT),
  );
}

/**
 * Up to three items of the signed-in server and account, newest first, each
 * used within the last seven days. Finished items still count: commits often follow them.
 */
export function recentWorkItems(
  state: Memento,
  profile: Profile,
  now = new Date(),
): CommitWorkItem[] {
  return stored(state)
    .filter((record) => {
      const age = now.getTime() - Date.parse(record.at);
      return owned(record, profile) && age >= 0 && age <= RECENT_WORK_ITEM_MAX_AGE_MS;
    })
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, RECENT_WORK_ITEM_LIMIT)
    .map((record) => ({ kind: record.kind, id: record.id }));
}

/** The newest recent item, only while it was used within the last 12 hours. */
export function currentWorkItem(
  state: Memento,
  profile: Profile,
  now = new Date(),
): CommitWorkItem | undefined {
  const [newest] = stored(state)
    .filter((record) => owned(record, profile))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  if (!newest) return undefined;
  const age = now.getTime() - Date.parse(newest.at);
  return age >= 0 && age <= CURRENT_WORK_ITEM_MAX_AGE_MS
    ? { kind: newest.kind, id: newest.id }
    : undefined;
}
