import { createHash } from "node:crypto";
import type { WorkItemListItem } from "@zentao-workbench/protocol";

export interface AssignmentIdentity {
  baseUrl: string;
  account: string;
}

export interface AssignmentBaselines {
  version: 1;
  identities: Record<string, string[]>;
}

export function assignmentIdentityKey({ baseUrl, account }: AssignmentIdentity): string {
  return createHash("sha256")
    .update(JSON.stringify([baseUrl.replace(/\/+$/, ""), account.toLowerCase()]))
    .digest("hex");
}

/** Compare complete personal snapshots. The first successful read establishes the baseline. */
export function observeAssignments(
  identity: AssignmentIdentity,
  items: WorkItemListItem[],
  stored?: AssignmentBaselines | null,
): { baseline: AssignmentBaselines; added: WorkItemListItem[] } {
  const key = assignmentIdentityKey(identity);
  const account = identity.account.toLowerCase();
  const identities = stored?.version === 1 ? { ...stored.identities } : {};
  const previous = Object.hasOwn(identities, key) ? new Set(identities[key]) : undefined;
  const assigned = new Map<string, WorkItemListItem>();
  for (const item of items) {
    if (
      (item.kind === "task" || item.kind === "bug") &&
      !item.terminal &&
      Number.isSafeInteger(item.id) &&
      item.id > 0 &&
      item.assigneeAccount?.toLowerCase() === account
    )
      assigned.set(`${item.kind}:${item.id}`, item);
  }
  const added = previous
    ? [...assigned].filter(([itemKey]) => !previous.has(itemKey)).map(([, item]) => item)
    : [];
  // Retain the most recently observed identities within a fixed storage bound.
  delete identities[key];
  identities[key] = [...assigned.keys()];
  for (const old of Object.keys(identities).slice(0, -20)) delete identities[old];
  return { baseline: { version: 1, identities }, added };
}
