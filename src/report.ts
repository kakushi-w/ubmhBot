import { publicUrl } from "./config.js";
import type { Case, CaseCommand, CaseItem, UserRef } from "./types.js";

const kindNames = { thread: "讨论串", post: "帖子", page: "页面", edit: "页面改动" } as const;
const stateNames = {
  flagged: "待处理",
  quarantined: "已隔离",
  deleted: "已删除",
  restored: "已恢复",
  ignored: "已忽略",
  reverted: "已回退",
} as const;

const statusNames: Record<string, string> = {
  no_permission: "机器人权限不足",
  missing_category: "不知道原来的分类，请在面板里选一个",
  no_response: "Wikidot 无响应",
  thread_unreadable: "讨论串读取失败",
  edit_form_unavailable: "无法打开帖子编辑",
  source_too_long: "源代码过长",
  history_unreadable: "历史记录读取失败",
  newer_edit_exists: "之后已有别人编辑，或页面由该用户创建",
  page_unreadable: "读不到页面源代码",
  page_locked: "有人正在编辑",
  write_limit: "本次写入已达上限，请再点一次",
  verify_failed: "补上后检查不通过，请人工查看",
  page_missing: "页面不存在",
  backup_failed: "源代码备份失败，未删除",
};

export function userTag(user: UserRef): string {
  if (user.deleted) return `已注销账号（ID ${user.id}）`;
  return `[[*user ${user.name}]]`;
}

export function caseTitle(record: Case): string {
  return `异常行为检出 #${record.id}`;
}

export function itemUrl(item: CaseItem): string {
  if (item.kind === "thread") return `${publicUrl()}/forum/t-${item.id}`;
  if (item.kind === "post") return `${publicUrl()}/forum/t-${item.threadId}#post-${item.id}`;
  return `${publicUrl()}/${item.current ?? item.id}`;
}

function clean(text: string): string {
  return text.replace(/[\[\]@{}|*#]/g, " ").replace(/\s+/g, " ").slice(0, 160);
}

export function statusText(status: string): string {
  return statusNames[status] ?? clean(status);
}

function itemLine(item: CaseItem): string {
  const parts = [`${item.no}. ${kindNames[item.kind]} ${itemUrl(item)}`, stateNames[item.state]];
  if (item.note) parts.push(clean(item.note));
  if (item.error) parts.push(`操作失败：${statusText(item.error)}`);
  return parts.join(" · ");
}

function itemList(items: CaseItem[]): string[] {
  return [
    `[[collapsible show="展开全部 ${items.length} 项" hide="收起"]]`,
    items.map(itemLine).join("\n"),
    "",
    "[[/collapsible]]",
  ];
}

export function countKinds(items: CaseItem[]): string {
  return (Object.keys(kindNames) as (keyof typeof kindNames)[])
    .map((kind) => [kind, items.filter((item) => item.kind === kind).length] as const)
    .filter(([, count]) => count > 0)
    .map(([kind, count]) => `**${count}**个${kindNames[kind]}`)
    .join("、");
}

export function reportSource(record: Case, items: CaseItem[], followUp: boolean): string {
  const isolated = items.filter((item) => item.state === "quarantined").length;
  const lines = [
    followUp
      ? `${userTag(record.user)}仍在继续，新增${countKinds(items)}。`
      : `${userTag(record.user)}触发异常检测，涉及${countKinds(items)}。异常分**${record.score}**。`,
    "",
    ...record.reasons.map((reason) => `* ${clean(reason)}`),
    "",
    isolated > 0
      ? `其中**${isolated}**项已隔离，可随时恢复：讨论串移入回收分类并锁定，帖子暂时隐藏，页面移到{{deleted}}分类。`
      : "尚未对以下内容做任何改动。",
    "",
    ...itemList(items),
    "",
  ];
  if (followUp) {
    lines.push("继续回复本帖或原检出帖即可下达指令，编号连续有效。");
    return lines.join("\n");
  }
  const kinds = new Set(items.map((item) => item.kind));
  lines.push("请管理员审查后回复指令，整条回复只写指令：", "");
  lines.push("* **删除** 永久删除全部（讨论串会清空帖子和标题，空壳留在回收分类），也可写 **删除 1,3-5** 或 **删除 除了 2**");
  lines.push("* **恢复** 撤销隔离，视为误判，编号写法同上");
  if (items.some((item) => item.state === "flagged")) {
    lines.push("* **隔离** 先隔离待处理的项目，**忽略** 不处理待处理的项目");
  }
  if (kinds.has("edit")) lines.push("* **回退** 把被改动的页面恢复到该用户编辑之前的版本");
  if (!record.user.deleted) lines.push("* **封禁** 或 **删除并封禁**");
  return lines.join("\n");
}

export function resultSource(record: Case, command: CaseCommand): string {
  const targets = record.items.filter((item) => command.nos.includes(item.no));
  const failed = targets.filter((item) => item.pending && item.error);
  const waiting = targets.filter((item) => item.pending && !item.error);
  const lines = [`已收到[[*user ${command.operator}]]的指示：**${command.label}**。`];

  if (targets.length > 0) {
    lines.push(`共**${targets.length}**项，完成**${targets.length - failed.length - waiting.length}**项。`);
  } else if (command.action) {
    lines.push("没有可以执行该指令的项目。");
  }
  if (command.banResult) lines.push(command.banResult + "。");
  const partial = targets.filter((item) => item.state === "deleted" && item.error === undefined && item.note?.includes("别人回复"));
  if (partial.length > 0) {
    lines.push(`有**${partial.length}**项下面带有别人的回复，删除会连带删掉那些回复，因此只隐藏了该用户的内容。`);
  }
  if (waiting.length > 0) lines.push(`**${waiting.length}**项留到下次运行继续。`);
  if (failed.length > 0) lines.push("以下项目失败，后续会重试：", "", ...itemList(failed));
  return lines.join("\n");
}

export const helpSource = [
  "没有看懂这条指令，未执行任何操作。整条回复只写指令，例如：",
  "",
  "* 删除",
  "* 删除 1,3-5",
  "* 删除 除了 2",
  "* 恢复",
  "* 封禁",
].join("\n");
