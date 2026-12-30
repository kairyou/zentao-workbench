import type { WorkMember } from "@zentao-workbench/protocol";
import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ createQuickPick: vi.fn() }));
vi.mock("vscode", () => ({ window: { createQuickPick: mocks.createQuickPick } }));

import { pickWorkMember } from "./MemberPicker";

interface Choice {
  label: string;
  description?: string;
  member?: WorkMember;
  retry?: boolean;
  alwaysShow?: boolean;
}
class Picker {
  items: Choice[] = [];
  selectedItems: Choice[] = [];
  value = "";
  placeholder = "";
  busy = false;
  title = "";
  show = vi.fn();
  dispose = vi.fn();
  readonly change = new Set<() => void>();
  readonly accept = new Set<() => void>();
  readonly hide = new Set<() => void>();
  onDidChangeValue = (fn: () => void) => this.subscribe(this.change, fn);
  onDidAccept = (fn: () => void) => this.subscribe(this.accept, fn);
  onDidHide = (fn: () => void) => this.subscribe(this.hide, fn);
  private subscribe(set: Set<() => void>, fn: () => void) {
    set.add(fn);
    return { dispose: () => set.delete(fn) };
  }
  search(value: string) {
    this.value = value;
    for (const fn of this.change) fn();
  }
  choose(choice: Choice) {
    this.selectedItems = [choice];
    for (const fn of this.accept) fn();
  }
  cancel() {
    for (const fn of this.hide) fn();
  }
}

const members: WorkMember[] = [
  { id: 7, account: "me", displayName: "我" },
  { id: 42, account: "zhang.san", displayName: "张三" },
  { id: 43, account: "li.si", displayName: "李四" },
];
function setup(loadMembers = vi.fn(async () => members)) {
  const picker = new Picker();
  mocks.createQuickPick.mockReturnValue(picker);
  const options = {
    selfName: "我",
    selfAccount: "me",
    loadMembers,
    isCurrent: vi.fn(() => true),
    onError: vi.fn(),
  };
  const result = pickWorkMember(options);
  return { picker, options, result };
}
afterEach(() => vi.clearAllMocks());

it("shows my account immediately and searches loaded members by Chinese, account, full pinyin and initials", async () => {
  let complete!: (value: WorkMember[]) => void;
  const { picker, result } = setup(
    vi.fn(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    ),
  );
  expect(picker.show).toHaveBeenCalledOnce();
  expect(picker.busy).toBe(true);
  expect(picker.items).toMatchObject([{ description: "me · 我的工作项" }]);
  picker.search("zs");
  complete(members);
  await vi.waitFor(() => expect(picker.busy).toBe(false));
  for (const query of ["张", "zhangsan", "zhangs", "zs", "ZHANG.SAN"]) {
    picker.search(query);
    expect(picker.items).toMatchObject([{ member: { id: 42 }, alwaysShow: true }]);
    expect(picker.items).toHaveLength(1);
  }
  picker.search("不存在的姓名");
  expect(picker.items).toEqual([]);
  picker.search("ls");
  const choice = picker.items[0];
  if (!choice) throw new Error("Missing fixture choice");
  picker.choose(choice);
  expect(await result).toEqual({ member: members[2] });
  expect(picker.dispose).toHaveBeenCalledOnce();
});

it("keeps mine available after failure and lets the user retry inside the picker", async () => {
  const failure = new Error("permission denied");
  const load = vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce(members);
  const { picker, options, result } = setup(load);
  await vi.waitFor(() => expect(picker.busy).toBe(false));
  expect(options.onError).toHaveBeenCalledWith(failure);
  expect(picker.placeholder).toContain("加载失败");
  const retry = picker.items.find((choice) => choice.retry);
  if (!retry) throw new Error("Missing retry choice");
  picker.choose(retry);
  expect(picker.busy).toBe(true);
  await vi.waitFor(() => expect(picker.busy).toBe(false));
  expect(picker.items).toHaveLength(3);
  const mine = picker.items[0];
  if (!mine) throw new Error("Missing own account");
  picker.choose(mine);
  expect(await result).toEqual({ member: undefined });
  expect(load).toHaveBeenCalledTimes(2);
});

it("shows an explicit empty directory state while preserving the own-account choice", async () => {
  const { picker, options, result } = setup(vi.fn(async () => []));
  await vi.waitFor(() => expect(picker.busy).toBe(false));
  expect(picker.placeholder).toContain("未返回其他成员");
  expect(picker.items).toHaveLength(2);
  expect(options.onError).not.toHaveBeenCalled();
  picker.cancel();
  expect(await result).toBeUndefined();
});

it("ignores a late directory error after cancellation", async () => {
  let fail!: (error: Error) => void;
  const { picker, options, result } = setup(
    vi.fn(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    ),
  );
  picker.cancel();
  expect(await result).toBeUndefined();
  fail(new Error("late failure"));
  await Promise.resolve();
  expect(options.onError).not.toHaveBeenCalled();
  expect(picker.items).toHaveLength(1);
  expect(picker.change.size).toBe(0);
});

it("discards directory results when the connection changed", async () => {
  let complete!: (value: WorkMember[]) => void;
  const { picker, options, result } = setup(
    vi.fn(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    ),
  );
  options.isCurrent.mockReturnValue(false);
  complete(members);
  expect(await result).toBeUndefined();
  expect(picker.dispose).toHaveBeenCalledOnce();
  expect(picker.items).toHaveLength(1);
});
