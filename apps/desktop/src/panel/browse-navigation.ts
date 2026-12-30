import {
  defaultWorkStatuses,
  type ExtensionViewState,
  type ProjectWorkbench,
  personalListIsFresh,
  projectListFreshness,
  type WorkItemKind,
} from "@zentao-workbench/protocol";
import type { PanelRequest } from "../panel-protocol";

export type BrowseNavigation =
  | Extract<
      PanelRequest,
      { type: "workbench/select-view" | "workbench/select-kind" | "workbench/project-kind" }
    >
  | { type: "workbench/refresh"; mode: "personal" | "project" };

export function browseNavigation(
  state: ExtensionViewState | undefined,
  request: PanelRequest,
): BrowseNavigation | undefined {
  if (
    state?.connection.status !== "ready" ||
    state.connection.showSettings ||
    state.workbench.selected ||
    state.workbench.submitting
  )
    return;
  const { activeKind, viewMode = "personal", projectBrowse } = state.workbench;
  if (request.type === "workbench/select-view" && request.mode !== viewMode) return request;
  if (request.type === "workbench/refresh" && (viewMode === "personal" || projectBrowse))
    return { ...request, mode: viewMode };
  if (viewMode === "personal") {
    if (request.type === "workbench/select-kind" && request.kind !== activeKind) return request;
    return;
  }
  if (!projectBrowse) return;
  if (request.type === "workbench/project-kind" && request.kind !== (projectBrowse.kind ?? "task"))
    return request;
}

function previewProject(
  project: ProjectWorkbench,
  kind: WorkItemKind = project.kind ?? "task",
  force = false,
): ProjectWorkbench {
  return {
    ...project,
    kind,
    loading: force || projectListFreshness(project, kind) !== "fresh",
    error: undefined,
  };
}

export function previewBrowseNavigation(
  state: ExtensionViewState,
  request: BrowseNavigation,
): ExtensionViewState {
  const { workbench } = state;
  const mode =
    "mode" in request
      ? request.mode
      : request.type === "workbench/select-kind"
        ? "personal"
        : "project";
  const kind = request.type === "workbench/select-kind" ? request.kind : workbench.activeKind;
  const entry = workbench.browse?.[kind];
  const loadingPersonal =
    mode === "personal" && (request.type === "workbench/refresh" || !personalListIsFresh(entry));
  const project = workbench.projectBrowse;
  return {
    ...state,
    workbench: {
      ...workbench,
      viewMode: mode,
      activeKind: kind,
      selected: undefined,
      canGoBack: false,
      error: undefined,
      loading: false,
      browse: loadingPersonal
        ? {
            ...workbench.browse,
            [kind]: {
              items: [],
              loaded: false,
              statuses: defaultWorkStatuses(kind),
              ...entry,
              loading: !entry?.loaded,
              refreshing: true,
              error: undefined,
            },
          }
        : workbench.browse,
      projectBrowse:
        mode === "project" && project
          ? previewProject(
              project,
              request.type === "workbench/project-kind" ? request.kind : undefined,
              request.type === "workbench/refresh",
            )
          : project,
    },
  };
}
