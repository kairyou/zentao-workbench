import type { WorkMember } from "@zentao-workbench/protocol";
import { match, pinyin } from "pinyin-pro";
import * as vscode from "vscode";

interface MemberChoice extends vscode.QuickPickItem {
  member?: WorkMember;
  retry?: boolean;
}

/**
 * Lowercase search text for a member: name, account, full pinyin and initials,
 * so the Webview can filter like this picker does without bundling pinyin data.
 */
export function memberSearchText(displayName: string, account: string): string {
  const full = pinyin(displayName, { toneType: "none", type: "array" }).join("");
  const initials = pinyin(displayName, { pattern: "first", toneType: "none", type: "array" }).join(
    "",
  );
  return [displayName, account, full, initials].join(" ").toLowerCase();
}

export function pickWorkMember(options: {
  selfName: string;
  selfAccount: string;
  loadMembers: () => Promise<WorkMember[]>;
  isCurrent: () => boolean;
  onError: (error: unknown) => void;
}): Promise<{ member?: WorkMember } | undefined> {
  return new Promise((resolve) => {
    const picker = vscode.window.createQuickPick<MemberChoice>();
    const mine: MemberChoice = {
      label: options.selfName || options.selfAccount || "我",
      description: `${options.selfAccount} · 我的工作项`,
      alwaysShow: true,
    };
    const retry: MemberChoice = { label: "重新加载成员", retry: true, alwaysShow: true };
    let choices: MemberChoice[] = [mine];
    let closed = false;
    let loading = false;
    const subscriptions: vscode.Disposable[] = [];
    const finish = (choice?: MemberChoice) => {
      if (closed) return;
      closed = true;
      for (const subscription of subscriptions) subscription.dispose();
      picker.dispose();
      resolve(choice ? { member: choice.member } : undefined);
    };
    const filter = () => {
      const query = picker.value.trim().toLowerCase();
      // alwaysShow keeps VS Code's own label filter from hiding local pinyin matches.
      picker.items = choices.filter(
        (choice) =>
          !query ||
          choice.retry ||
          [choice.label, choice.description ?? ""].some(
            (text) => text.toLowerCase().includes(query) || match(text, query) !== null,
          ),
      );
    };
    const load = async () => {
      if (loading || closed) return;
      loading = true;
      picker.busy = true;
      picker.placeholder = "正在加载成员, 可先选择我的工作项";
      try {
        const members = await options.loadMembers();
        if (closed) return;
        if (!options.isCurrent()) {
          finish();
          return;
        }
        const others = members
          .filter((member) => member.account !== options.selfAccount)
          .sort((a, b) => a.displayName.localeCompare(b.displayName));
        choices = [
          mine,
          ...others.map((member) => ({
            label: member.displayName,
            description: member.account,
            member,
            alwaysShow: true,
          })),
        ];
        if (!others.length) choices.push(retry);
        picker.placeholder = others.length
          ? "搜索姓名, 账号, 全拼或拼音首字母"
          : "未返回其他成员, 可选择我的工作项或重新加载";
      } catch (error) {
        if (closed) return;
        if (!options.isCurrent()) {
          finish();
          return;
        }
        choices = [mine, retry];
        picker.placeholder = "成员加载失败, 可返回我的工作项或重新加载";
        options.onError(error);
      } finally {
        loading = false;
        if (!closed) {
          picker.busy = false;
          filter();
        }
      }
    };
    picker.title = "切换查看用户";
    picker.items = choices;
    subscriptions.push(
      picker.onDidChangeValue(filter),
      picker.onDidHide(() => finish()),
      picker.onDidAccept(() => {
        const choice = picker.selectedItems[0];
        if (!choice) return;
        if (choice.retry) void load();
        else finish(choice);
      }),
    );
    picker.show();
    void load();
  });
}
