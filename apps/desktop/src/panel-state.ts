import type { ExtensionViewState } from "@zentao-workbench/protocol";
import type { PanelEvent, PanelRequest } from "./panel-protocol";

type StateEvent = Extract<PanelEvent, { type: "state/update" }>;
type Lists = NonNullable<StateEvent["lists"]>;
type StoredList = { revision: string; items: unknown[] };
export type WireRequest = PanelRequest & { knownLists?: Record<string, string> };

// The controller replaces item arrays when their contents change.
export function visitPanelLists(
  state: ExtensionViewState,
  visit: (key: string, items: unknown[]) => unknown[],
): void {
  const { workbench } = state;
  for (const kind of ["task", "bug", "story"] as const) {
    const field = kind === "story" ? "stories" : kind === "bug" ? "bugs" : "tasks";
    const personal = workbench[field];
    if (personal) workbench[field] = visit(field, personal) as typeof personal;
    const project = workbench.projectBrowse;
    const items = project?.[field];
    if (project && items) project[field] = visit(`project.${kind}`, items) as typeof items;
    const entry = workbench.browse?.[kind];
    if (entry) entry.items = visit(`browse.${kind}`, entry.items) as typeof entry.items;
  }
}

export class PanelListRevisions {
  private readonly revisions = new WeakMap<unknown[], string>();
  private revision = 0;

  constructor(private readonly session: string) {}

  encode(event: StateEvent, known: WireRequest["knownLists"]): StateEvent {
    if (!known || typeof known !== "object") return event;
    const { state } = event;
    const workbench = { ...state.workbench };
    if (workbench.projectBrowse) workbench.projectBrowse = { ...workbench.projectBrowse };
    if (workbench.browse) {
      workbench.browse = { ...workbench.browse };
      for (const kind of ["task", "bug", "story"] as const) {
        const entry = workbench.browse[kind];
        if (entry) workbench.browse[kind] = { ...entry };
      }
    }
    const next = { ...state, workbench };
    const lists: Lists = {};
    visitPanelLists(next, (key, items) => {
      let revision = this.revisions.get(items);
      if (!revision) {
        revision = `${this.session}:${++this.revision}`;
        this.revisions.set(items, revision);
      }
      const retained = known[key] === revision;
      lists[key] = { revision, retained };
      return retained ? [] : items;
    });
    return { ...event, state: next, lists };
  }
}

export function createPanelStateClient(
  send: (request: WireRequest, traceId?: string) => Promise<unknown>,
) {
  let cached = new Map<string, StoredList>();
  let requestSequence = 0;
  let storedSequence = 0;
  return async (request: PanelRequest, traceId?: string) => {
    const sequence = ++requestSequence;
    const previous = cached;
    const knownLists = Object.fromEntries(
      [...previous].map(([key, { revision }]) => [key, revision]),
    );
    const reply = await send({ ...request, knownLists }, traceId);
    if (!Array.isArray(reply)) return reply;
    for (const event of reply as PanelEvent[]) {
      if (event.type !== "state/update" || !event.lists) continue;
      const { lists } = event;
      const next = new Map<string, StoredList>();
      visitPanelLists(event.state, (key, items) => {
        const entry = lists[key];
        if (!entry) return items;
        if (entry.retained) {
          const stored = previous.get(key);
          if (!stored || stored.revision !== entry.revision) throw new Error("Missing panel list");
          items = stored.items;
        }
        next.set(key, { revision: entry.revision, items });
        return items;
      });
      if (sequence >= storedSequence) {
        cached = next;
        storedSequence = sequence;
      }
      delete event.lists;
    }
    return reply;
  };
}
