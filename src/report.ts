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
  missing_category: "无法确定原分类，请在面板中选择",
  no_response: "Wikidot 无响应",
  thread_unreadable: "无法读取讨论串",
  edit_form_unavailable: "无法编辑该帖子",
  source_too_long: "源代码过长",
  history_unreadable: "无法读取历史记录",
  newer_edit_exists: "该页面已有后续编辑，或由该用户创建",
  page_unreadable: "无法读取页面源代码",
  page_locked: "该页面正在被编辑",
  write_limit: "已达单次写入上限，请重新提交",
  verify_failed: "添加后校验未通过，请人工核实",
  page_missing: "页面不存在",
  backup_failed: "源代码备份失败，页面未删除",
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
  const details: string[] = [stateNames[item.state]];
  if (item.note) details.push(clean(item.note));
  if (item.error) details.push(`处理失败：${statusText(item.error)}`);
  const name = `${kindNames[item.kind]} ${clean(item.id)}`;
  return `${item.no}. [${itemUrl(item)} ${name}]（${details.join("，")}）`;
}

function itemList(items: CaseItem[]): string[] {
  return [
    `[[collapsible show="查看全部 ${items.length} 项" hide="收起"]]`,
    items.map(itemLine).join("\n"),
    "",
    "[[/collapsible]]",
  ];
}

export function countKinds(items: CaseItem[]): string {
  return (Object.keys(kindNames) as (keyof typeof kindNames)[])
    .map((kind) => [kind, items.filter((item) => item.kind === kind).length] as const)
    .filter(([, count]) => count > 0)
    .map(([kind, count]) => `${count} 个${kindNames[kind]}`)
    .join("、");
}

function isolationText(items: CaseItem[]): string {
  const isolated = items.filter((item) => item.state === "quarantined");
  if (!isolated.length) return "尚未对上述内容进行处理。";
  const kinds = new Set(isolated.map((item) => item.kind));
  const places = [
    ...(kinds.has("thread") ? ["讨论串已移至回收分类并锁定"] : []),
    ...(kinds.has("post") ? ["帖子内容已隐藏"] : []),
    ...(kinds.has("page") ? ["页面已移至 {{deleted}} 分类"] : []),
  ];
  return `已隔离其中 ${isolated.length} 项，可随时恢复。${places.join("，")}。`;
}

export function reportSource(record: Case, items: CaseItem[], followUp: boolean): string {
  const lines = [
    followUp
      ? `${userTag(record.user)} 仍在发布异常内容，新增 ${countKinds(items)}。`
      : `检测到 ${userTag(record.user)} 存在异常行为，涉及 ${countKinds(items)}，异常评分为 ${record.score} 分。`,
    "",
    "触发原因：",
    "",
    ...record.reasons.map((reason) => `* ${clean(reason)}`),
    "",
    isolationText(items),
    "",
    ...itemList(items),
    "",
  ];
  if (followUp) {
    lines.push("请回复此帖或原检出帖下达指令，编号与原检出帖连续。");
    return lines.join("\n");
  }
  const kinds = new Set(items.map((item) => item.kind));
  lines.push("请管理员审查后回复以下指令，回复中请勿包含其他内容：", "");
  lines.push("* 删除：永久删除相关内容，不可恢复。");
  lines.push("* 恢复：撤销隔离，并视为误判。");
  if (items.some((item) => item.state === "flagged")) {
    lines.push("* 隔离：隔离待处理的内容。", "* 忽略：不处理待处理的内容。");
  }
  if (kinds.has("edit")) lines.push("* 回退：将页面恢复至该用户编辑前的版本。");
  if (!record.user.deleted) lines.push("* 封禁：封禁该用户。", "* 删除并封禁：删除相关内容，并封禁该用户。");
  lines.push("", "如需指定项目，请在指令后填写编号，例如 {{删除 1,3-5}} 或 {{删除 除了 2}}。封禁指令不支持编号。");
  return lines.join("\n");
}

export function resultSource(record: Case, command: CaseCommand): string {
  const targets = record.items.filter((item) => command.nos.includes(item.no));
  const failed = targets.filter((item) => item.pending && item.error);
  const waiting = targets.filter((item) => item.pending && !item.error);
  const lines = [`已收到 [[*user ${command.operator}]] 的指令：${command.label}。`];

  if (targets.length > 0) {
    lines.push(`共 ${targets.length} 项，已完成 ${targets.length - failed.length - waiting.length} 项。`);
  } else if (command.action) {
    lines.push("暂无可执行该指令的项目。");
  }
  if (command.banResult) lines.push(command.banResult + "。");
  const partial = targets.filter(
    (item) => item.state === "deleted" && item.error === undefined && item.note?.includes("其他用户的回复")
  );
  if (partial.length > 0) {
    lines.push(`其中 ${partial.length} 项包含其他用户的回复，为避免一并删除，仅隐藏了该用户的内容。`);
  }
  if (waiting.length > 0) lines.push(`其余 ${waiting.length} 项将在下次运行时继续处理。`);
  if (failed.length > 0) lines.push("以下项目处理失败，将在后续运行时重试：", "", ...itemList(failed));
  return lines.join("\n");
}

export const helpSource = [
  "无法识别该指令，未执行任何操作。回复中请仅包含指令，例如：",
  "",
  "* 删除",
  "* 删除 1,3-5",
  "* 删除 除了 2",
  "* 恢复",
  "* 封禁",
].join("\n");
