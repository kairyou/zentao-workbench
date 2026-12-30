import type { ProgramView, WorkItemListItem } from "@zentao-workbench/protocol";

export const RESOLUTION_OPTIONS = [
  { label: "设计如此", value: "bydesign" },
  { label: "重复Bug", value: "duplicate" },
  { label: "外部原因", value: "external" },
  { label: "已解决", value: "fixed" },
  { label: "无法重现", value: "notrepro" },
  { label: "延期处理", value: "postponed" },
  { label: "不予解决", value: "willnotfix" },
  { label: "转为需求", value: "tostory" },
];

export const PRIORITY_OPTIONS = [
  { label: "P1", value: "1" },
  { label: "P2", value: "2" },
  { label: "P3", value: "3" },
  { label: "P4", value: "4" },
];

export const SEVERITY_OPTIONS = [
  { label: "致命 (S1)", value: "1" },
  { label: "严重 (S2)", value: "2" },
  { label: "一般 (S3)", value: "3" },
  { label: "轻微 (S4)", value: "4" },
];

export function executionStatusLabel(status: string): string {
  return (
    {
      wait: "未开始",
      doing: "进行中",
      suspended: "已挂起",
      pause: "已暂停",
      done: "已完成",
      closed: "已关闭",
      cancel: "已取消",
    }[status] ?? status
  );
}

export function projectProgramOptions(programs: ProgramView[]) {
  const byId = new Map(programs.map((program) => [program.id, program]));
  return programs.map((program) => {
    const names = [program.name];
    let parent = program.parentId;
    for (let depth = 0; parent && depth < programs.length; depth++) {
      const ancestor = byId.get(parent);
      if (!ancestor) break;
      names.unshift(ancestor.name);
      parent = ancestor.parentId;
    }
    return { value: program.id, label: names.join(" / ") };
  });
}

export function projectAssigneeOptions(items: WorkItemListItem[]) {
  const options = new Map(
    items.map((item) => {
      const value = item.assigneeAccount || item.assignee || "__unassigned__";
      return [value, { value, label: item.assignee || item.assigneeAccount || "未指派" }] as const;
    }),
  );
  return [...options.values()];
}
