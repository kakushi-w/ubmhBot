import { canWrite, isDryRun } from "./ajax.js";
import { banUser, unbanUser } from "./ban.js";
import { mentionsCommand, parseCommand } from "./command.js";
import { isAdmin, loadConfig } from "./config.js";
import {
  clearThreadTitle,
  deletePost,
  editPost,
  fetchRssItems,
  fetchThreadPosts,
  hideSource,
  lockThread,
  moveThread,
  removeAllPosts,
  removeUserPosts,
  savePost,
  unhideSource,
} from "./forum.js";
import { log } from "./log.js";
import { deletePage, fetchPageSource, quarantinePage, renamePage, resolvePageId, revertPage } from "./pages.js";
import { caseTitle, helpSource, reportSource, resultSource, statusText } from "./report.js";
import { itemKey, nowSeconds } from "./util.js";
import type {
  BotState,
  Case,
  CaseCommand,
  CaseItem,
  Finding,
  ForumPost,
  ItemAction,
  Session,
} from "./types.js";

const maxAttempts = 5;
const historyDays = 60;

type Save = () => void;
export type Owner = Pick<Case, "id" | "user" | "reportPostId">;

const isOpen = (item: CaseItem) => item.state === "flagged" || item.state === "quarantined";

export function dismissedKeys(state: BotState): Set<string> {
  return new Set(
    [...state.cases.flatMap((record) => record.items), ...state.manual]
      .filter((item) => item.state === "restored" || item.state === "ignored")
      .map((item) => itemKey(item))
  );
}

export function priorCases(state: BotState): Map<string, "open" | "past"> {
  const priors = new Map<string, "open" | "past">();
  for (const record of state.cases) {
    if (!record.user.id) continue;
    if (!record.closedAt && record.items.some((item) => item.state === "quarantined")) {
      priors.set(record.user.id, "open");
    } else if (record.items.some((item) => item.state === "deleted") && !priors.has(record.user.id)) {
      priors.set(record.user.id, "past");
    }
  }
  return priors;
}

export function registerFindings(state: BotState, findings: Finding[], now: number): void {
  const { policy } = loadConfig();
  const known = new Set(
    [...state.cases.flatMap((record) => record.items), ...state.manual].map((item) => itemKey(item))
  );

  for (const finding of findings) {
    const fresh = finding.items.filter((item) => !known.has(itemKey(item)));
    if (!fresh.length) continue;

    let record = state.cases.find((entry) => !entry.closedAt && entry.user.id === finding.user.id);
    if (!record) {
      record = {
        id: state.nextCaseId++,
        user: finding.user,
        createdAt: now,
        score: 0,
        reasons: [],
        reportPostId: null,
        lastCheckedAt: now,
        handledReplies: [],
        commands: [],
        items: [],
        banned: false,
        closedAt: null,
      };
      state.cases.push(record);
    }
    record.user = finding.user;
    record.score = Math.max(record.score, finding.score);
    const bans = record.reasons.filter((reason) => reason.startsWith("自动封禁"));
    record.reasons = [...new Set(finding.signals.map((signal) => signal.text)), ...bans];

    const autoDelete =
      finding.quarantine &&
      finding.score >= policy.autoDeleteScore &&
      (policy.autoDelete === "all" || (policy.autoDelete === "deleted-account" && finding.user.deleted));
    for (const item of fresh) {
      const pending: ItemAction | undefined =
        item.kind === "edit"
          ? undefined
          : autoDelete
            ? "delete"
            : (finding.quarantine || item.block) && policy.autoQuarantine
              ? "quarantine"
              : undefined;
      record.items.push({
        ...item,
        no: record.items.length + 1,
        state: "flagged",
        listedAt: null,
        attempts: 0,
        ...(pending ? { pending } : {}),
      });
    }
    log.info(
      { caseId: record.id, user: finding.user, score: finding.score, added: fresh.length },
      "finding registered"
    );
  }
}

async function backupPage(session: Session, record: Owner, item: CaseItem, source: string) {
  if (isDryRun()) return true;
  const config = loadConfig();
  const safe = source.replace(/\[\[\/code\]\]/gi, "[[\u200b/code]]");
  const postId = await savePost(session, {
    threadId: config.threadId,
    parentId: record.reportPostId,
    title: record.id ? `删除前备份 #${record.id}-${item.no}` : "删除前备份",
    source: `页面 {{${item.origin}}} 的源代码如下：\n\n[[collapsible show="查看源代码" hide="收起"]]\n[[code]]\n${safe}\n[[/code]]\n[[/collapsible]]`,
  });
  return postId !== null;
}

async function runItem(session: Session, record: Owner, item: CaseItem): Promise<string> {
  const config = loadConfig();
  const action = item.pending!;
  const threadId = item.threadId ?? 0;

  if (item.kind === "thread") {
    if (action === "quarantine" || (action === "delete" && item.state !== "quarantined")) {
      const moved = await moveThread(session, threadId, config.forum.quarantineCategoryId);
      if (!moved.ok) return moved.status;
      item.state = "quarantined";
      const locked = await lockThread(session, threadId, true);
      item.locked = locked.ok;
    }
    if (action === "delete") {
      if (item.cascade) {
        const removed = await removeAllPosts(session, threadId);
        if (!removed.ok) return removed.status;
      } else {
        const removed = await removeUserPosts(session, threadId, record.user);
        if (!removed.ok) return removed.status;
        if (removed.hidden > 0) item.note = "包含其他用户的回复，仅隐藏本人内容";
      }
      const cleared = await clearThreadTitle(session, threadId);
      if (!cleared.ok) return cleared.status;
      item.state = "deleted";
    }
    if (action === "restore") {
      if (item.state === "quarantined") {
        if (item.locked) {
          const unlocked = await lockThread(session, threadId, false);
          if (!unlocked.ok) return unlocked.status;
        }
        const moved = await moveThread(session, threadId, Number(item.origin));
        if (!moved.ok) return moved.status;
      }
      item.state = "restored";
    }
    return "ok";
  }

  if (item.kind === "post") {
    if (action === "delete" && item.cascade) {
      const removed = await deletePost(session, Number(item.id));
      if (!removed.ok) return removed.status;
      item.state = "deleted";
      return "ok";
    }
    if (action === "delete") {
      const removed = await removeUserPosts(session, threadId, record.user, Number(item.id));
      if (!removed.ok) return removed.status;
      if (removed.hidden > 0) item.note = "包含其他用户的回复，仅隐藏本人内容";
      item.state = "deleted";
      return "ok";
    }
    if (action === "quarantine" || item.state === "quarantined") {
      const change = action === "quarantine" ? hideSource : unhideSource;
      const edited = await editPost(session, threadId, Number(item.id), change);
      if (!edited.ok) return edited.status;
    }
    item.state = action === "quarantine" ? "quarantined" : "restored";
    return "ok";
  }

  const name = item.current ?? item.id;
  if (action === "restore" && item.state === "flagged") {
    item.state = "restored";
    return "ok";
  }
  const pageId = await resolvePageId(session, name);
  if (!pageId) {
    if (action !== "delete") return "page_missing";
    item.state = "deleted";
    return "ok";
  }

  if (action === "revert") {
    const reverted = await revertPage(session, pageId, record.user.id);
    if (reverted.ok) item.state = "reverted";
    return reverted.status;
  }
  if (action === "quarantine") {
    const moved = await quarantinePage(session, pageId, item.origin);
    if (!moved.ok) return moved.status;
    item.current = moved.name;
    item.state = "quarantined";
    return "ok";
  }
  if (action === "restore") {
    const renamed = await renamePage(session, pageId, item.origin);
    if (!renamed.ok) return renamed.status;
    delete item.current;
    item.state = "restored";
    return "ok";
  }
  if (config.policy.backupPageSource) {
    const source = await fetchPageSource(session, pageId);
    if (source === null || (source && !(await backupPage(session, record, item, source)))) {
      return "backup_failed";
    }
  }
  const removed = await deletePage(session, pageId);
  if (!removed.ok) return removed.status;
  item.state = "deleted";
  return "ok";
}

export async function runPending(
  session: Session,
  record: Owner & { items: CaseItem[] },
  save: Save
): Promise<void> {
  for (const item of record.items) {
    if (!item.pending || item.attempts >= maxAttempts) continue;
    if (!canWrite(4)) {
      log.warn({ caseId: record.id }, "write limit reached, continuing next run");
      return;
    }
    const wanted = item.pending;
    let status: string;
    try {
      status = await runItem(session, record, item);
    } catch (err) {
      log.error({ err, caseId: record.id, item: item.id }, "item action crashed");
      status = "internal_error";
    }
    const finished = ["ok", "same_category", "no_page", "no_post", "no_change", "unchanged"].includes(status);
    if (finished) {
      delete item.pending;
      delete item.error;
      item.attempts = 0;
    } else {
      item.error = status;
      item.attempts++;
      log.warn({ caseId: record.id, item: item.id, wanted, status: statusText(status) }, "item action failed");
    }
    save();
  }
}

export async function reportCase(session: Session, record: Case, now: number): Promise<void> {
  const waiting = (item: CaseItem) => item.pending && !item.error;
  const items = record.items.filter((item) => item.listedAt === null && !waiting(item));
  if (!items.length) return;

  const followUp = record.reportPostId !== null;
  const postId = await savePost(session, {
    threadId: loadConfig().threadId,
    parentId: record.reportPostId,
    title: followUp ? `Re: ${caseTitle(record)}` : caseTitle(record),
    source: reportSource(record, items, followUp),
  });
  if (postId === null) {
    log.error({ caseId: record.id }, "report failed, will retry");
    return;
  }
  record.reportPostId ??= postId;
  for (const item of items) item.listedAt = Math.max(now, nowSeconds());
}

const applicable: Record<ItemAction | "ignore", (item: CaseItem) => boolean> = {
  delete: (item) => isOpen(item) && item.kind !== "edit",
  restore: (item) => isOpen(item),
  quarantine: (item) => item.state === "flagged" && item.kind !== "edit",
  revert: (item) => item.state === "flagged" && item.kind === "edit",
  ignore: (item) => item.state === "flagged",
};

function descendants(posts: ForumPost[], rootId: number): ForumPost[] {
  const found: ForumPost[] = [];
  let level = [rootId];
  while (level.length) {
    const next = posts.filter((post) => post.parentId !== null && level.includes(post.parentId));
    found.push(...next);
    level = next.map((post) => post.postId);
  }
  return found.sort((left, right) => left.postId - right.postId);
}

async function reply(session: Session, record: Case, parentId: number, source: string) {
  return savePost(session, {
    threadId: loadConfig().threadId,
    parentId,
    title: `Re: ${caseTitle(record)}`,
    source,
  });
}

export async function readCommands(
  session: Session,
  state: BotState,
  startedAt: number,
  save: Save
): Promise<void> {
  const open = state.cases.filter((record) => record.reportPostId);
  if (!open.length) return;

  const { threadId } = loadConfig();
  const rss = await fetchRssItems(session, threadId);
  if (!rss) {
    log.warn({}, "command feed unavailable");
    return;
  }
  const oldest = Math.min(...open.map((record) => record.lastCheckedAt));
  if (!rss.some((item) => item.createdAt >= oldest)) return;

  const posts = await fetchThreadPosts(session, threadId, open.map((record) => record.reportPostId!));
  if (!posts) {
    log.warn({}, "command thread unavailable");
    return;
  }

  for (const record of open) {
    for (const post of descendants(posts, record.reportPostId!)) {
      if (!isAdmin(post.user) || record.handledReplies.includes(post.postId)) continue;
      const parsed = parseCommand(post.text);
      if (!parsed) {
        if (mentionsCommand(post.text) && post.text.length <= 40) {
          if ((await reply(session, record, post.postId, helpSource)) === null) continue;
        }
        record.handledReplies.push(post.postId);
        save();
        continue;
      }

      const targets = record.items.filter(
        (item) =>
          item.listedAt !== null &&
          item.listedAt <= post.createdAt &&
          (parsed.include === null || parsed.include.includes(item.no)) &&
          !parsed.exclude.includes(item.no) &&
          parsed.action !== null &&
          applicable[parsed.action](item)
      );
      for (const item of targets) {
        item.attempts = 0;
        delete item.error;
        if (parsed.action === "ignore") {
          item.state = "ignored";
          delete item.pending;
        } else if (parsed.action) {
          item.pending = parsed.action;
        }
      }
      record.handledReplies.push(post.postId);
      record.commands.push({
        postId: post.postId,
        operator: post.user.name,
        label: parsed.label,
        action: parsed.action,
        nos: targets.map((item) => item.no),
        ban: parsed.ban,
        notified: false,
        done: false,
      });
      record.closedAt = null;
      log.info(
        { caseId: record.id, operator: post.user.name, action: parsed.label, count: targets.length },
        "instruction received"
      );
      save();
    }
    record.lastCheckedAt = startedAt;
  }
}

export async function runBans(session: Session, record: Case): Promise<void> {
  const { policy } = loadConfig();
  for (const command of record.commands) {
    if (!command.ban || command.banResult || !canWrite(2)) continue;
    if (command.ban === "ban") {
      command.banResult = await banUser(session, record.user, `检出记录 #${record.id}`);
      record.banned = command.banResult.startsWith("已");
    } else {
      command.banResult = await unbanUser(session, record.user);
      if (command.banResult === "已解封") record.banned = false;
    }
  }
  const acted = record.items.some(
    (item) => item.listedAt === null && (item.state === "quarantined" || item.state === "deleted")
  );
  const tried = record.reasons.some((reason) => reason.startsWith("自动封禁"));
  const auto = policy.autoBan && record.score >= policy.autoDeleteScore && !record.user.deleted;
  if (auto && acted && !tried && !record.banned && !record.commands.length) {
    const result = await banUser(session, record.user, `检出记录 #${record.id}`);
    record.banned = result.startsWith("已");
    record.reasons.push(`自动封禁结果：${result}`);
  }
}

export async function answerCommands(session: Session, record: Case): Promise<void> {
  for (const command of record.commands) {
    if (command.done) continue;
    const targets = record.items.filter((item) => command.nos.includes(item.no));
    const finished = targets.every((item) => !item.pending) && (!command.ban || !!command.banResult);
    const givenUp = targets.every((item) => !item.pending || item.attempts >= maxAttempts);
    if (command.notified && !finished && !givenUp) continue;
    if ((await reply(session, record, command.postId, resultSource(record, command))) === null) continue;
    command.notified = true;
    command.done = finished || givenUp;
  }
}

export function closeCases(state: BotState, now: number): void {
  for (const record of state.cases) {
    const active = record.items.some((item) => isOpen(item) || item.pending || item.listedAt === null);
    if (!record.closedAt && !active && record.commands.every((command) => command.done)) {
      record.closedAt = now;
      log.info({ caseId: record.id }, "case closed");
    }
  }
  state.cases = state.cases.filter(
    (record) => !record.closedAt || record.closedAt > now - historyDays * 86400
  );
}
