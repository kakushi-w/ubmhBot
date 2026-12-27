import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { banUser } from "./ban.js";
import { runPending } from "./cases.js";
import { completePages } from "./complete.js";
import { loadConfig } from "./config.js";
import { fetchThreadCategory, fetchThreadPosts, resolvePageThread } from "./forum.js";
import { log } from "./log.js";
import { categoryOf } from "./pages.js";
import { statusText } from "./report.js";
import { dataDir } from "./state.js";
import { nowSeconds } from "./util.js";
import type { BotState, CaseItem, ManualItem, PanelLog, PanelOp, Session, UserRef } from "./types.js";

const opsDir = `${dataDir}/ops`;
const actions = ["delete", "quarantine", "restore", "ban", "scan", "load", "complete"];
const deletedPrefix = "deleted:";
const keepDays = 60;

const validPage = /^[\p{L}\p{N}:_-]{1,200}$/u;

type Row = Record<string, unknown>;

export function parseOp(text: string): PanelOp | null {
  try {
    const raw = JSON.parse(text) as Row;
    if (!actions.includes(String(raw.action)) || !/^[\w-]{1,60}$/.test(String(raw.id))) return null;
    const items: PanelOp["items"] = [];
    for (const row of (raw.items as Row[] | undefined) ?? []) {
      const kind = row.kind;
      const id = String(row.id ?? "");
      const threadId = Number(kind === "thread" ? id : (row.threadId ?? 0));
      const page = String(row.page ?? "");
      if (kind === "page") {
        if (!validPage.test(id)) return null;
      } else if ((kind !== "thread" && kind !== "post") || !/^\d{1,15}$/.test(id) || !(threadId > 0 || validPage.test(page))) {
        return null;
      }
      items.push({ kind, id, threadId, page, createdAt: Number(row.createdAt) || 0 });
    }
    const users: UserRef[] = [];
    for (const row of (raw.users as Row[] | undefined) ?? []) {
      if (!/^\d{1,15}$/.test(String(row.id))) return null;
      users.push({ id: String(row.id), name: String(row.name ?? ""), deleted: row.deleted === true });
    }
    return {
      id: String(raw.id),
      by: String(raw.by ?? "").slice(0, 60),
      action: raw.action as PanelOp["action"],
      cascade: raw.cascade === true,
      categoryId: Number(raw.categoryId) || null,
      days: Number(raw.days) > 0 ? Math.min(Number(raw.days), 3650) : null,
      items,
      users,
    };
  } catch {
    return null;
  }
}

function refusal(op: PanelOp, item: PanelOp["items"][number]): string | null {
  const config = loadConfig();
  if (op.action === "restore") return null;
  if (item.kind === "page") {
    const blocked =
      config.panel.protectedPages.includes(item.id) ||
      config.panel.protectedCategories.includes(categoryOf(item.id));
    return blocked ? "受保护的页面" : null;
  }
  const locked = [config.threadId, ...(item.kind === "thread" ? config.forum.exemptThreadIds : [])];
  return locked.includes(item.threadId) ? "受保护的讨论串" : null;
}

const alive = (item: CaseItem) => item.state === "flagged" || item.state === "quarantined";

function findExisting(state: BotState, kind: string, id: string): CaseItem | undefined {
  const all = [...state.cases.flatMap((record) => record.items), ...state.manual];
  return all.find(
    (item) => item.kind === kind && alive(item) && (kind === "page" ? (item.current ?? item.id) === id : item.id === id)
  );
}

function queue(state: BotState, op: PanelOp, entry: PanelLog): void {
  const targets = [...op.items].sort((left, right) =>
    left.kind === "post" && right.kind === "post" ? Number(right.id) - Number(left.id) : 0
  );
  for (const target of targets) {
    const label = `${target.kind}:${target.id}`;
    const reason = refusal(op, target);
    if (reason) {
      entry.failed.push(`${label} ${reason}`);
      continue;
    }
    const action = op.action as "delete" | "quarantine" | "restore";
    const found = findExisting(state, target.kind, target.id);
    if (action === "quarantine" && (found?.state === "quarantined" || target.id.startsWith(deletedPrefix))) {
      continue;
    }
    if (found) {
      Object.assign(found, { pending: action, attempts: 0, cascade: op.cascade, opId: op.id });
      delete found.error;
      if (found.kind === "thread" && !found.origin && op.categoryId) found.origin = String(op.categoryId);
      continue;
    }
    const isolatedPage = target.kind === "page" && target.id.startsWith(deletedPrefix);
    const origin = isolatedPage
      ? target.id.slice(deletedPrefix.length)
      : target.kind === "page"
        ? target.id
        : "";
    const item: ManualItem = {
      kind: target.kind,
      id: origin || target.id,
      no: 0,
      createdAt: target.createdAt,
      origin: target.kind === "post" ? target.page : origin,
      threadId: target.threadId,
      state: action === "restore" || isolatedPage ? "quarantined" : "flagged",
      listedAt: 0,
      attempts: 0,
      pending: action,
      cascade: op.cascade,
      opId: op.id,
      user: { id: "", name: "", deleted: false },
      ...(isolatedPage ? { current: target.id } : {}),
      ...(target.kind === "thread" && action === "restore"
        ? { locked: true, origin: op.categoryId ? String(op.categoryId) : "" }
        : {}),
    };
    state.manual.push(item);
  }
}

async function resolve(session: Session, item: ManualItem): Promise<string | null> {
  const { quarantineCategoryId } = loadConfig().forum;
  if (item.kind === "post" && !item.threadId) {
    item.threadId = (await resolvePageThread(session, item.origin)) ?? 0;
    if (!item.threadId) return "thread_unreadable";
  }
  const threadId = item.threadId ?? 0;
  if (item.kind === "page") return null;
  if (item.kind === "thread" && item.pending === "restore") {
    return item.origin ? null : "missing_category";
  }
  if (item.kind === "thread" && !item.origin) {
    const category = await fetchThreadCategory(session, threadId);
    if (category === null) return "thread_unreadable";
    if (category === quarantineCategoryId) item.state = "quarantined";
    else item.origin = String(category);
  }
  if (item.pending === "delete" && !item.cascade) {
    const posts = await fetchThreadPosts(session, threadId);
    if (!posts) return "thread_unreadable";
    const post =
      item.kind === "post"
        ? posts.find((entry) => entry.postId === Number(item.id))
        : [...posts].sort((left, right) => left.postId - right.postId)[0];
    if (post) item.user = post.user;
  }
  return null;
}

export function loadOps(): { file: string; op: PanelOp | null }[] {
  if (!existsSync(opsDir)) return [];
  return readdirSync(opsDir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => ({ file: `${opsDir}/${name}`, op: parseOp(readFileSync(`${opsDir}/${name}`, "utf8")) }));
}

export interface PanelTask {
  scanDays: number | null;
  threads: number[];
}

export async function acceptOps(session: Session, state: BotState, save: () => void): Promise<PanelTask> {
  const task: PanelTask = { scanDays: null, threads: [] };
  for (const { file, op } of loadOps()) {
    if (!op) {
      log.error({ file }, "panel request rejected");
    } else if (!state.panelLog.some((entry) => entry.id === op.id)) {
      const entry: PanelLog = {
        id: op.id,
        at: nowSeconds(),
        by: op.by,
        action: op.action,
        total: op.action === "ban" ? op.users.length : op.items.length,
        done: 0,
        waiting: 0,
        failed: [],
        notes: [],
      };
      state.panelLog.push(entry);
      if (op.action === "scan") task.scanDays = op.days ?? loadConfig().panel.postDays;
      else if (op.action === "load") {
        task.threads.push(...op.items.filter((item) => item.kind === "thread").map((item) => item.threadId));
        entry.done = task.threads.length;
      }
      else if (op.action === "complete") {
        const pages = op.items.filter((item) => item.kind === "page").map((item) => item.id);
        const listed = pages.filter((page) => state.modules[page]?.missing);
        entry.failed.push(...pages.filter((page) => !listed.includes(page)).map((page) => `page:${page} 不在缺少讨论区的名单中`));
        await completePages(session, state, listed, entry);
      } else if (op.action === "ban") {
        for (const user of op.users) {
          const result = await banUser(session, user, `面板操作 ${op.by}`);
          if (result.startsWith("已")) entry.done++;
          else entry.failed.push(`user:${user.id} ${result}`);
        }
      } else queue(state, op, entry);
      log.info({ op: op.id, by: op.by, action: op.action, total: entry.total }, "panel request accepted");
    }
    save();
    rmSync(file, { force: true });
  }
  return task;
}

export async function runManual(session: Session, state: BotState, save: () => void): Promise<void> {
  for (const item of state.manual) {
    if (!item.pending || item.attempts >= 5) continue;
    const problem = await resolve(session, item);
    if (problem) {
      item.error = problem;
      item.attempts = problem === "missing_category" ? 5 : item.attempts + 1;
      continue;
    }
    await runPending(session, { id: 0, user: item.user, reportPostId: null, items: [item] }, save);
    if (!item.pending) item.finishedAt = nowSeconds();
  }
}

export function settleOps(state: BotState): void {
  const items = [...state.cases.flatMap((record) => record.items), ...state.manual];
  for (const entry of state.panelLog) {
    if (["ban", "scan", "load", "complete"].includes(entry.action)) continue;
    const own = items.filter((item) => item.opId === entry.id);
    const refused = entry.failed.filter((line) => line.includes("受保护"));
    const failed = own.filter((item) => item.pending && item.error);
    entry.waiting = own.filter((item) => item.pending && !item.error).length;
    entry.failed = [...refused, ...failed.map((item) => `${item.kind}:${item.id} ${statusText(item.error!)}`)];
    entry.done = entry.total - entry.waiting - entry.failed.length;
    const kept = own.filter((item) => item.note?.includes("其他用户的回复")).length;
    entry.notes = kept ? [`${kept} 项包含其他用户的回复，仅隐藏本人内容`] : [];
  }
  state.panelLog = state.panelLog.slice(-100);
  const floor = nowSeconds() - keepDays * 86400;
  state.manual = state.manual.filter(
    (item) => item.pending || item.state === "quarantined" || (item.finishedAt ?? 0) > floor
  );
}
