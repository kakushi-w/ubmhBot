import { callAmc, canWrite, fetchPage, isDryRun, writeAmc } from "./ajax.js";
import { loadConfig, siteUrl } from "./config.js";
import { openPageThread, savePost } from "./forum.js";
import { load } from "./html.js";
import { log } from "./log.js";
import { categoryOf, fetchAllPages, fetchPageSource } from "./pages.js";
import { statusText } from "./report.js";
import { nowSeconds, sleep } from "./util.js";
import type { BotState, PageChange, PanelLog, Session } from "./types.js";

const modulePattern = /\[\[module\s+comments\b/i;

function withoutExamples(source: string): string {
  return source.replace(/\[!--[\s\S]*?--\]/g, "").replace(/\[\[code[^\]]*\]\][\s\S]*?\[\[\/code\]\]/gi, "");
}

export function needsDiscussion(page: string, tags: string[]): boolean {
  const { complete, panel } = loadConfig();
  return (
    complete.categories.includes(categoryOf(page)) &&
    !panel.protectedPages.includes(page) &&
    tags.some((tag) => complete.tags.includes(tag)) &&
    !tags.some((tag) => complete.exemptTags.includes(tag))
  );
}

interface Check {
  pageId: string;
  title: string;
  source: string;
  missing: boolean;
}

export async function checkDiscussion(session: Session, page: string): Promise<Check | null> {
  const res = await fetchPage(session, `${siteUrl()}/${encodeURI(page)}/noredirect/true`);
  const pageId = res?.text.match(/WIKIREQUEST\.info\.pageId\s*=\s*(\d+);/)?.[1];
  if (!res || !pageId) return null;
  const source = await fetchPageSource(session, pageId);
  if (source === null) return null;
  const $ = load(res.text);
  const rendered = $("#page-content").html() ?? "";
  const present =
    modulePattern.test(withoutExamples(source)) ||
    /comments-box|thread-container|forumThreadId|new-post-button/.test(rendered) ||
    /\[\[module\s+redirect\b/i.test(source);
  return { pageId, title: $("#page-title").text().trim(), source, missing: !present };
}

export async function addDiscussion(
  session: Session,
  page: string,
  onSaved: (pageId: string) => void = () => {}
): Promise<string> {
  const before = await checkDiscussion(session, page);
  if (!before) return "page_unreadable";
  if (!before.missing) return "unchanged";
  if (isDryRun()) {
    log.info({ page }, "dry run, discussion module not added");
    return "ok";
  }

  const lock = (await callAmc(session, {
    moduleName: "edit/PageEditModule",
    mode: "append",
    page_id: before.pageId,
    wiki_page: page,
  })) as Record<string, unknown> | null;
  if (lock?.status !== "ok") return String(lock?.status ?? "no_response");
  if (lock.locked || lock.other_locks || !lock.lock_id) return "page_locked";

  const identity = {
    mode: "append",
    page_id: before.pageId,
    wiki_page: page,
    lock_id: String(lock.lock_id),
    lock_secret: String(lock.lock_secret ?? ""),
    revision_id: String(lock.page_revision_id ?? ""),
  };
  const saved = await writeAmc(session, {
    action: "WikiPageAction",
    event: "savePage",
    ...identity,
    title: before.title,
    source: loadConfig().complete.source,
    comments: loadConfig().complete.comment,
  });
  const refused = (saved.response as Record<string, unknown> | null)?.noLockError;
  if (!saved.ok || refused) {
    await callAmc(session, {
      action: "WikiPageAction",
      event: "removePageEditLock",
      moduleName: "Empty",
      ...identity,
    });
    return saved.ok ? "page_locked" : saved.status;
  }

  const after = await checkDiscussion(session, page);
  const intact = after && after.title === before.title && after.source.startsWith(before.source.trimEnd());
  if (!intact || after.missing) {
    log.error({ page }, "page looks wrong after adding discussion module");
    return "verify_failed";
  }
  onSaved(before.pageId);
  return "ok";
}

export async function postNotices(session: Session, state: BotState): Promise<void> {
  const { notice, comment } = loadConfig().complete;
  for (const [page, entry] of Object.entries(state.notices)) {
    if (!notice || entry.attempts >= 5) {
      if (notice) log.error({ page }, "discussion notice given up");
      delete state.notices[page];
      continue;
    }
    if (!canWrite(2)) return;
    entry.attempts++;
    const threadId = await openPageThread(session, page, entry.pageId);
    if (!threadId) continue;
    const postId = await savePost(session, { threadId, parentId: null, title: comment, source: notice });
    if (postId !== null) delete state.notices[page];
  }
}

export async function completePages(
  session: Session,
  state: BotState,
  pages: string[],
  entry: PanelLog
): Promise<void> {
  for (const page of pages) {
    const status = canWrite(4)
      ? await addDiscussion(session, page, (pageId) => {
          state.notices[page] = { pageId, attempts: 0 };
        })
      : "write_limit";
    if (status === "ok" || status === "unchanged") {
      entry.done++;
      state.modules[page] = { missing: false, at: nowSeconds() };
    } else {
      entry.failed.push(`page:${page} ${statusText(status)}`);
    }
    if (status === "verify_failed") break;
  }
  await postNotices(session, state);
  const unsent = pages.filter((page) => state.notices[page]).length;
  if (unsent) entry.notes.push(`${unsent} 个页面的声明尚未发出，将在下次运行时重试`);
}

export async function scanDiscussions(
  session: Session,
  state: BotState,
  changes: PageChange[],
  now: number,
  save: () => void
): Promise<void> {
  const { complete, pages: rules, lookbackSeconds } = loadConfig();
  if (!complete.enabled) return;

  await postNotices(session, state);

  const eligible = (await fetchAllPages(session)).filter(
    (page) => page.at <= now - rules.graceSeconds && needsDiscussion(page.id, page.tags.split(" "))
  );
  const names = new Set(eligible.map((page) => page.id));
  for (const name of Object.keys(state.modules)) if (!names.has(name)) delete state.modules[name];

  const edited = new Map<string, number>();
  for (const change of changes) {
    edited.set(change.page, Math.max(edited.get(change.page) ?? 0, change.createdAt));
  }
  const due = eligible
    .filter((page) => {
      const known = state.modules[page.id];
      return !known || (edited.get(page.id) ?? 0) > known.at;
    })
    .sort((left, right) => right.at - left.at)
    .slice(0, complete.checksPerRun);

  const broken = state.panelLog.some((entry) =>
    entry.failed.some((line) => line.endsWith(statusText("verify_failed")))
  );
  if (broken) log.error({}, "automatic discussion module stopped after a bad save");

  const add: string[] = [];
  for (const page of due) {
    const check = await checkDiscussion(session, page.id);
    await sleep(100);
    if (!check) continue;
    state.modules[page.id] = { missing: check.missing, at: now };
    if (check.missing && complete.auto && !broken && page.at >= now - lookbackSeconds) add.push(page.id);
  }
  if (add.length) {
    const entry: PanelLog = {
      id: `auto-${now}`,
      at: now,
      by: "机器人",
      action: "complete",
      total: add.length,
      done: 0,
      waiting: 0,
      failed: [],
      notes: [...add],
    };
    await completePages(session, state, add, entry);
    state.panelLog.push(entry);
  }
  save();
  const missing = Object.values(state.modules).filter((entry) => entry.missing).length;
  log.info({ checked: due.length, added: add.length, missing }, "discussion check finished");
}
