import type { ExtensionViewState } from "@zentao-workbench/protocol";

export function nextListRefreshAt({
  connection,
  workbench,
  listRefreshMinutes,
}: ExtensionViewState) {
  const minutes = listRefreshMinutes ?? 5;
  if (
    minutes <= 0 ||
    connection.status !== "ready" ||
    connection.showSettings ||
    workbench.selected ||
    workbench.submitting ||
    workbench.viewMode === "project"
  )
    return Infinity;

  const entry = workbench.browse?.[workbench.activeKind];
  const updatedAt = Date.parse(entry?.updatedAt ?? "");
  return entry?.loaded && !entry.cached && Number.isFinite(updatedAt)
    ? updatedAt + minutes * 60_000
    : 0;
}
