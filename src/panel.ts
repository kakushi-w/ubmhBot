import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { anonymousSession } from "./auth.js";
import { loadConfig, publicUrl } from "./config.js";
import { fetchNewThreads, fetchRecentPosts, fetchThreadPosts, hiddenNotice, listCategories } from "./forum.js";
import { fetchAllPages, type PanelPage } from "./pages.js";
import { nowSeconds } from "./util.js";
import type { PanelTask } from "./ops.js";
import type { BotState, PanelLog, Session, UserRef } from "./types.js";

const maxTreePosts = 300;

export interface PanelThread {
  id: number;
  category: number;
  user: UserRef;
  at: number;
  title: string;
  posts: number;
}

export interface PanelPost {
  id: number;
  thread: number;
  page?: string;
  parent?: number | null;
  category: number;
  user: UserRef;
  at: number;
  title: string;
  text: string;
  hidden: boolean;
}

export interface PanelIndex {
  site: string;
  repo: string;
  branch: string;
  updatedAt: number;
  postsSince: number;
  quarantineCategory: number;
  protectedThreads: number[];
  protectedPages: string[];
  protectedCategories: string[];
  categories: { id: number; name: string }[];
  threads: PanelThread[];
  posts: PanelPost[];
  pages: PanelPage[];
  marks: Record<string, { case: number; score: number; reasons: string[] }>;
  origins: number[];
  missing: string[];
  log: PanelLog[];
}

function linkPageThreads(
  posts: PanelPost[],
  threads: PanelThread[],
  pages: PanelPage[],
  known: Record<string, number>
): void {
  const byTitle = new Map<string, number | null>();
  for (const thread of threads) {
    if (thread.user.id || thread.user.deleted) continue;
    byTitle.set(thread.title, byTitle.has(thread.title) ? null : thread.id);
  }
  const titles = new Map(pages.map((page) => [page.id, page.title]));
  const uses = new Map<string, number>();
  for (const title of titles.values()) uses.set(title, (uses.get(title) ?? 0) + 1);
  for (const post of posts) {
    if (post.thread || !post.page) continue;
    const title = titles.get(post.page) ?? "";
    post.thread = known[post.page] ?? (uses.get(title) === 1 ? byTitle.get(title) : null) ?? 0;
  }
}

async function addReplyTrees(
  session: Session,
  posts: PanelPost[],
  threads: PanelThread[],
  old: PanelIndex | null,
  requested: number[],
  since: number,
  onFail: (id: number) => void
): Promise<void> {
  const rows = new Map(threads.map((thread) => [thread.id, thread]));
  const before = new Map(old?.posts.map((post) => [post.id, post.parent]));
  const wanted = new Set(requested);
  for (const post of posts) {
    if (post.parent === undefined) post.parent = before.get(post.id);
    const row = rows.get(post.thread);
    if (post.parent !== undefined || !row || post.at < since) continue;
    if (row.posts === 1 && row.at >= since) post.parent = null;
    else if (row.posts <= maxTreePosts) wanted.add(row.id);
  }

  for (const id of wanted) {
    const found = await fetchThreadPosts(session, id);
    if (!found) {
      if (requested.includes(id)) onFail(id);
      continue;
    }
    const row = rows.get(id);
    const listed = posts.filter((post) => post.thread === id);
    const page = listed.find((post) => post.page)?.page;
    const kept = posts.filter((post) => post.thread !== id);
    posts.splice(0, posts.length, ...kept);
    for (const post of found) {
      posts.push({
        id: post.postId,
        thread: id,
        ...(page ? { page } : {}),
        parent: post.parentId,
        category: row?.category ?? listed[0]?.category ?? 0,
        user: post.user,
        at: post.createdAt,
        title: post.title,
        text: post.text.slice(0, 160),
        hidden: post.text.startsWith(hiddenNotice),
      });
    }
    if (row) row.posts = found.length;
  }
}

export async function buildPanel(file: string, state: BotState, task: PanelTask): Promise<void> {
  const config = loadConfig();
  const { scanDays } = task;
  const session = anonymousSession();
  const now = nowSeconds();
  const old = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as PanelIndex) : null;
  const full = !old || scanDays !== null;
  const since = now - config.lookbackSeconds;
  const postsSince = full ? now - (scanDays ?? config.panel.postDays) * 86400 : old.postsSince;

  const categories = await listCategories(session);
  const threads: PanelThread[] = full ? [] : old.threads.filter((thread) => thread.at < since);
  for (const { id } of categories) {
    for (const thread of await fetchNewThreads(session, id, full ? 0 : since, 1000)) {
      threads.push({
        id: thread.threadId,
        category: id,
        user: thread.starter,
        at: thread.createdAt,
        title: thread.title,
        posts: thread.postCount,
      });
    }
  }

  const posts: PanelPost[] = full ? [] : old.posts.filter((post) => post.at < since);
  for (const post of await fetchRecentPosts(session, full ? postsSince : since, full ? 6000 : 200)) {
    posts.push({
      id: post.postId,
      thread: post.threadId || state.pageThreads[post.page!] || 0,
      ...(post.page ? { page: post.page } : {}),
      category: post.categoryId,
      user: post.user,
      at: post.createdAt,
      title: post.title,
      text: post.text.slice(0, 160),
      hidden: post.text.startsWith(hiddenNotice),
    });
  }

  const pages = await fetchAllPages(session);
  linkPageThreads(posts, threads, pages, state.pageThreads);
  await addReplyTrees(session, posts, threads, old, task.threads, full ? 0 : since, (id) => {
    for (const entry of state.panelLog) {
      if (entry.action !== "load" || entry.at < now - 7200) continue;
      entry.failed = [`thread:${id} 讨论串读取失败`];
      entry.done = 0;
    }
  });

  const items = [...state.cases.flatMap((record) => record.items), ...state.manual];
  const done = new Map(items.filter((item) => !item.pending).map((item) => [`${item.kind}:${item.id}`, item]));
  const trash = config.forum.quarantineCategoryId;
  for (const thread of threads) {
    const item = done.get(`thread:${thread.id}`);
    if (item?.state === "quarantined" || item?.state === "deleted") thread.category = trash;
    if (item?.state === "deleted") Object.assign(thread, { title: "已删除的讨论串", posts: 0 });
    if (item?.state === "restored" && item.origin) thread.category = Number(item.origin);
  }
  for (const post of posts) {
    const item = done.get(`post:${post.id}`);
    if (item && item.state !== "flagged") post.hidden = item.state !== "restored";
  }

  const marks: PanelIndex["marks"] = {};
  for (const record of state.cases) {
    if (record.closedAt) continue;
    for (const item of record.items) {
      if (item.state !== "flagged" && item.state !== "quarantined") continue;
      const id = item.kind === "page" || item.kind === "edit" ? `page:${item.current ?? item.id}` : `${item.kind}:${item.id}`;
      marks[id] = { case: record.id, score: record.score, reasons: record.reasons };
    }
  }

  const index: PanelIndex = {
    site: publicUrl(),
    repo: process.env.GITHUB_REPOSITORY ?? "",
    branch: process.env.GITHUB_REF_NAME ?? "main",
    updatedAt: now,
    postsSince,
    quarantineCategory: trash,
    protectedThreads: [config.threadId, ...config.forum.exemptThreadIds],
    protectedPages: config.panel.protectedPages,
    protectedCategories: config.panel.protectedCategories,
    categories,
    threads: threads.sort((left, right) => right.at - left.at),
    posts: posts
      .filter((post) => {
        const own = done.get(`post:${post.id}`);
        const parent = done.get(`thread:${post.thread}`);
        if (own?.state === "deleted" && !own.note?.includes("其他用户的回复")) return false;
        return parent?.state !== "deleted" || !parent.cascade;
      })
      .sort((left, right) => right.at - left.at),
    pages,
    marks,
    origins: items
      .filter((item) => item.kind === "thread" && item.state === "quarantined" && item.origin)
      .map((item) => Number(item.id)),
    missing: Object.keys(state.modules).filter((page) => state.modules[page]!.missing),
    log: [...state.panelLog].reverse(),
  };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(index), "utf8");
}
