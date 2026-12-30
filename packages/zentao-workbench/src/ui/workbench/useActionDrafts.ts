import type { WorkItemDetailView } from "@zentao-workbench/protocol";
import { useEffect, useMemo, useState } from "react";
import { isActionCompleted } from "../../view-model/action-forms";
import { ActionDrafts, type RequestDraft } from "./action-drafts";

export type { ActionDrafts } from "./action-drafts";
export { type ActionDraft, isPersistableAction, type RequestDraft } from "./action-drafts";

export function useActionDrafts(baseUrl: string, account: string, request?: RequestDraft) {
  const [error, setError] = useState<"read" | "save">();
  const drafts = useMemo(
    () => new ActionDrafts(request, baseUrl, account, setError),
    [request, baseUrl, account],
  );
  useEffect(() => {
    setError(undefined);
    const timer = setInterval(() => drafts.prune(), 60_000);
    return () => {
      clearInterval(timer);
      void drafts.flush();
    };
  }, [drafts]);
  return { drafts, error };
}

export function useActionDraftReady(drafts: ActionDrafts, key: string): boolean {
  const [loaded, setLoaded] = useState<{ drafts: ActionDrafts; key: string }>();
  useEffect(() => {
    drafts.activate(key);
    let active = true;
    if (drafts.persistent)
      void drafts.load(key).then(() => {
        if (active) setLoaded({ drafts, key });
      });
    return () => {
      active = false;
      drafts.activate(undefined);
    };
  }, [drafts, key]);
  return !drafts.persistent || (loaded?.drafts === drafts && loaded.key === key);
}

/** Retire obsolete lifecycle forms only after a successful, online detail read. */
export function useCompletedActionDraft(
  drafts: ActionDrafts,
  detail: WorkItemDetailView,
  ready: boolean,
): number {
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!ready || detail.offline) return;
    const key = `${detail.kind}:${detail.id}`;
    const draft = drafts.get(key);
    if (!draft || !isActionCompleted(detail, draft.action)) return;
    drafts.delete(key);
    setRevision((value) => value + 1);
  }, [drafts, detail, ready]);
  return revision;
}
