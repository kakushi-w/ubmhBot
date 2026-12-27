import { gunzipSync, gzipSync } from "node:zlib";
import { XMLParser } from "fast-xml-parser";
import { callAmc, fetchText, isDryRun, writeAmc } from "./ajax.js";
import { loadConfig, siteUrl } from "./config.js";
import { load, pagerMax, parseTime, parseUser, plain } from "./html.js";
import { log } from "./log.js";
import { sleep, toArray } from "./util.js";
import type { ForumPost, RecentPost, RssItem, Session, ThreadInfo, UserRef } from "./types.js";

const readDelay = 250;
const maxThreadPages = 500;
export const hiddenNotice = "此内容已被机器人暂时隐藏，等待管理员审查。";
const hiddenPattern = /\[!-- ubmhbot:hidden:([A-Za-z0-9+/=]+) --\]/;

const rssParser = new XMLParser({ ignoreAttributes: true, removeNSPrefix: true, trimValues: true });

interface RssNode {
  guid?: string;
  link?: string;
  pubDate?: string;
  authorName?: string | number;
}

export async function listCategories(session: Session): Promise<{ id: number; name: string }[]> {
  const resp = await callAmc(session, { moduleName: "forum/ForumStartModule", hidden: "show" });
  if (resp?.status !== "ok" || !resp.body) throw new Error("forum category list failed");
  const $ = load(resp.body);
  const names = new Map<number, string>();
  $("a[href^='/forum/c-']").each((_, element) => {
    const id = Number($(element).attr("href")?.match(/c-(\d+)/)?.[1]);
    if (id && !names.has(id)) names.set(id, plain($(element).text()));
  });
  return [...names].map(([id, name]) => ({ id, name }));
}

export async function fetchThreadCategory(session: Session, threadId: number): Promise<number | null> {
  const resp = await callAmc(session, { moduleName: "forum/ForumViewThreadModule", t: threadId });
  if (resp?.status !== "ok" || !resp.body) return null;
  const href = load(resp.body)("div.forum-breadcrumbs a[href^='/forum/c-']").last().attr("href");
  return Number(href?.match(/c-(\d+)/)?.[1]) || null;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export async function resolvePageThread(session: Session, page: string): Promise<number | null> {
  const html = await fetchText(session, `${siteUrl()}/${encodeURI(page)}/noredirect/true/comments/show`);
  if (!html) return null;
  const button = load(html)("#discuss-button").attr("href") ?? "";
  const match = button.match(/\/forum\/t-(\d+)/) ?? html.match(/forumThreadId = (\d+)/);
  return Number(match?.[1]) || null;
}

export async function openPageThread(
  session: Session,
  page: string,
  pageId: string
): Promise<number | null> {
  const existing = await resolvePageThread(session, page);
  if (existing) return existing;
  const { ok, response } = await writeAmc(session, {
    action: "ForumAction",
    event: "createPageDiscussionThread",
    page_id: pageId,
  });
  if (!ok) return null;
  const created = Number((response as Record<string, unknown> | null)?.thread_id);
  return created > 0 ? created : resolvePageThread(session, page);
}

export async function fetchFeedThreads(session: Session): Promise<Map<number, number>> {
  const xml = await fetchText(session, `${siteUrl()}/feed/forum/posts.xml`);
  const pairs = [...(xml ?? "").matchAll(/<guid>[^<]*\/t-(\d+)#post-(\d+)<\/guid>/g)];
  return new Map(pairs.map((match) => [Number(match[2]), Number(match[1])]));
}

export function parseRecentPosts(html: string): RecentPost[] {
  const $ = load(html);
  const posts: RecentPost[] = [];

  $("div.post[id^='post-']").each((_, element) => {
    const post = $(element);
    const postId = Number((post.attr("id") ?? "").slice(5));
    const info = post.find("div.head > div.info").first();
    const threadId = info.find("a[href^='/forum/t-']").attr("href")?.match(/t-(\d+)/)?.[1];
    const categoryId = info.find("a[href^='/forum/c-']").attr("href")?.match(/c-(\d+)/)?.[1];
    const page = info.find("a[href$='/comments/show']").attr("href")?.match(/^\/(.+)\/comments\/show$/)?.[1];
    if (!postId || (!threadId && !page)) return;
    const content = post.find(`#post-content-${postId}`);
    posts.push({
      postId,
      threadId: Number(threadId ?? 0),
      ...(threadId ? {} : { page: safeDecode(page!) }),
      categoryId: Number(categoryId ?? 0),
      user: parseUser($, info),
      createdAt: parseTime(info),
      title: plain(post.find(`#post-title-${postId}`).text()),
      text: plain(content.text()),
      html: content.html() ?? "",
    });
  });

  return posts;
}

export async function fetchRecentPosts(
  session: Session,
  since: number,
  maxPages: number
): Promise<RecentPost[]> {
  const posts = new Map<number, RecentPost>();

  for (let page = 1; page <= maxPages; page++) {
    const resp = await callAmc(session, { moduleName: "forum/ForumRecentPostsListModule", page });
    if (resp?.status !== "ok" || !resp.body) throw new Error(`recent posts page ${page} failed`);
    const batch = parseRecentPosts(resp.body);
    for (const post of batch) posts.set(post.postId, post);
    if (batch.length === 0 || batch.every((post) => post.createdAt < since)) break;
    if (page === maxPages) log.warn({ maxPages }, "recent posts truncated");
    await sleep(readDelay);
  }

  return [...posts.values()].filter((post) => post.createdAt >= since);
}

export function parseThreadList(html: string, categoryId: number): ThreadInfo[] {
  const $ = load(html);
  const threads: ThreadInfo[] = [];

  $("tr")
    .has("td.started")
    .each((_, element) => {
      const row = $(element);
      const link = row.find("td.name .title a[href^='/forum/t-']").first();
      const threadId = link.attr("href")?.match(/t-(\d+)/)?.[1];
      if (!threadId) return;
      const started = row.find("td.started");
      threads.push({
        threadId: Number(threadId),
        categoryId,
        starter: parseUser($, started),
        createdAt: parseTime(started),
        title: plain(link.text()),
        postCount: Number.parseInt(row.find("td.posts").text(), 10) || 0,
      });
    });

  return threads;
}

export async function fetchNewThreads(
  session: Session,
  categoryId: number,
  since: number,
  maxPages: number
): Promise<ThreadInfo[]> {
  const threads = new Map<number, ThreadInfo>();

  for (let page = 1; page <= maxPages; page++) {
    const resp = await callAmc(session, {
      moduleName: "forum/ForumViewCategoryModule",
      c: categoryId,
      sort: "start",
      p: page,
    });
    if (resp?.status !== "ok" || !resp.body) throw new Error(`category ${categoryId} failed`);
    const batch = parseThreadList(resp.body, categoryId);
    for (const thread of batch) threads.set(thread.threadId, thread);
    const last = pagerMax(load(resp.body));
    if (page >= last || batch.length === 0 || batch.every((item) => item.createdAt < since)) break;
    await sleep(readDelay);
  }

  return [...threads.values()].filter((thread) => thread.createdAt >= since);
}

export function parseThreadHtml(html: string): ForumPost[] {
  const $ = load(html);
  const posts = new Map<number, ForumPost>();

  $("div.post-container").each((_, element) => {
    const container = $(element);
    const post = container.children("div.post").first();
    const postId = Number((post.attr("id") ?? "").match(/^post-(\d+)$/)?.[1]);
    if (!postId || posts.has(postId)) return;
    const parent = container.parent().closest("div.post-container").children("div.post").first();
    const parentId = (parent.attr("id") ?? "").match(/^post-(\d+)$/)?.[1];
    const info = post.children("div.long").children("div.head").children("div.info");
    posts.set(postId, {
      postId,
      parentId: parentId ? Number(parentId) : null,
      user: parseUser($, info),
      createdAt: parseTime(info),
      title: plain($(`#post-title-${postId}`).text()),
      text: plain($(`#post-content-${postId}`).text()),
    });
  });

  return [...posts.values()];
}

async function fetchThreadPage(session: Session, threadId: number, pageNo: number) {
  const resp = await callAmc(session, {
    moduleName: "forum/ForumViewThreadPostsModule",
    t: threadId,
    pageNo,
    order: "",
  });
  return resp?.status === "ok" && resp.body ? resp.body : null;
}

export async function fetchThreadPosts(
  session: Session,
  threadId: number,
  wantedPostIds?: number[]
): Promise<ForumPost[] | null> {
  const first = await fetchThreadPage(session, threadId, 1);
  if (!first) return null;
  const posts = new Map(parseThreadHtml(first).map((post) => [post.postId, post]));
  const last = Math.min(pagerMax(load(first)), maxThreadPages);
  const missing = wantedPostIds && new Set(wantedPostIds.filter((id) => !posts.has(id)));

  for (let page = last; page >= 2; page--) {
    if (missing && missing.size === 0) break;
    const body = await fetchThreadPage(session, threadId, page);
    if (!body) return null;
    for (const post of parseThreadHtml(body)) {
      posts.set(post.postId, post);
      missing?.delete(post.postId);
    }
    await sleep(readDelay);
  }

  return [...posts.values()];
}

export async function fetchRssItems(session: Session, threadId: number): Promise<RssItem[] | null> {
  const xml = await fetchText(session, `${siteUrl()}/feed/forum/t-${threadId}.xml`);
  if (!xml) return null;
  const doc = rssParser.parse(xml) as { rss?: { channel?: { item?: RssNode | RssNode[] } } };

  return toArray(doc.rss?.channel?.item).flatMap((node) => {
    const postId = (node.guid ?? node.link ?? "").match(/#post-(\d+)/)?.[1];
    if (!postId) return [];
    const date = node.pubDate ? Date.parse(node.pubDate) : Number.NaN;
    return [
      {
        postId: Number(postId),
        authorName: String(node.authorName ?? ""),
        createdAt: Number.isNaN(date) ? 0 : Math.floor(date / 1000),
      },
    ];
  });
}

export async function savePost(
  session: Session,
  options: { threadId: number; parentId: number | null; title: string; source: string }
): Promise<number | null> {
  if (isDryRun()) {
    console.log(`\n===== [试运行，未执行] ${options.title} =====\n${options.source}\n`);
    return 0;
  }
  const { ok, response } = await writeAmc(session, {
    action: "ForumAction",
    event: "savePost",
    threadId: options.threadId,
    parentId: options.parentId ?? "",
    title: options.title,
    source: options.source,
  });
  const postId = Number(response?.postId);
  return ok && postId > 0 ? postId : null;
}

export async function moveThread(session: Session, threadId: number, categoryId: number) {
  return writeAmc(
    session,
    { action: "ForumAction", event: "moveThread", threadId, categoryId },
    ["same_category"]
  );
}

export async function lockThread(session: Session, threadId: number, locked: boolean) {
  return writeAmc(session, {
    action: "ForumAction",
    event: "saveBlock",
    threadId,
    ...(locked ? { block: "true" } : {}),
  });
}

export async function clearThreadTitle(session: Session, threadId: number) {
  return writeAmc(session, {
    action: "ForumAction",
    event: "saveThreadMeta",
    threadId,
    title: "已删除的讨论串",
    description: "",
  });
}

export async function deletePost(session: Session, postId: number) {
  return writeAmc(session, { action: "ForumAction", event: "deletePost", postId }, ["no_post"]);
}

async function readPostForm(session: Session, threadId: number, postId: number) {
  const resp = await callAmc(session, {
    moduleName: "forum/sub/ForumEditPostFormModule",
    threadId,
    postId,
  });
  if (resp?.status !== "ok" || !resp.body) return null;
  const $ = load(resp.body);
  const revisionId = $("input[name='currentRevisionId']").attr("value");
  const source = $("textarea[name='source']");
  if (!revisionId || !source.length) return null;
  return {
    revisionId,
    title: $("input[name='title']").attr("value") ?? "",
    source: source.text(),
  };
}

export async function editPost(
  session: Session,
  threadId: number,
  postId: number,
  change: (source: string) => string | null
): Promise<{ ok: boolean; status: string }> {
  if (isDryRun()) {
    log.info({ threadId, postId }, "dry run, edit skipped");
    return { ok: true, status: "ok" };
  }
  const form = await readPostForm(session, threadId, postId);
  if (!form) return { ok: false, status: "edit_form_unavailable" };
  const source = change(form.source);
  if (source === null) return { ok: true, status: "unchanged" };
  if (source.length > 190_000) return { ok: false, status: "source_too_long" };
  return writeAmc(session, {
    action: "ForumAction",
    event: "saveEditPost",
    threadId,
    postId,
    currentRevisionId: form.revisionId,
    title: form.title,
    source,
  });
}

export function hideSource(source: string): string | null {
  if (hiddenPattern.test(source)) return null;
  const packed = gzipSync(Buffer.from(source, "utf8")).toString("base64");
  return `//${hiddenNotice}//\n[!-- ubmhbot:hidden:${packed} --]`;
}

export function unhideSource(source: string): string | null {
  const packed = source.match(hiddenPattern)?.[1];
  return packed ? gunzipSync(Buffer.from(packed, "base64")).toString("utf8") : null;
}

export async function removeAllPosts(
  session: Session,
  threadId: number
): Promise<{ ok: boolean; status: string }> {
  const posts = await fetchThreadPosts(session, threadId);
  if (!posts) return { ok: false, status: "thread_unreadable" };
  for (const post of posts.filter((entry) => entry.parentId === null)) {
    const { ok, status } = await deletePost(session, post.postId);
    if (!ok) return { ok, status };
  }
  return { ok: true, status: "ok" };
}

export async function removeUserPosts(
  session: Session,
  threadId: number,
  target: UserRef,
  onlyPostId?: number
): Promise<{ ok: boolean; status: string; deleted: number; hidden: number }> {
  const result = { ok: true, status: "ok", deleted: 0, hidden: 0 };
  const posts = await fetchThreadPosts(session, threadId);
  if (!posts) return { ...result, ok: false, status: "thread_unreadable" };

  const children = new Map<number, ForumPost[]>();
  for (const post of posts) {
    if (post.parentId === null) continue;
    children.set(post.parentId, [...(children.get(post.parentId) ?? []), post]);
  }
  const isTarget = (post: ForumPost) => target.id !== "" && post.user.id === target.id;
  const pure = (post: ForumPost): boolean =>
    isTarget(post) && (children.get(post.postId) ?? []).every(pure);

  const byId = new Map(posts.map((post) => [post.postId, post]));
  const picked = posts.filter(
    (post) => isTarget(post) && (onlyPostId === undefined || post.postId === onlyPostId)
  );
  for (const post of picked) {
    const parent = post.parentId === null ? undefined : byId.get(post.parentId);
    if (onlyPostId === undefined && parent && pure(parent)) continue;
    const removable = pure(post);
    const { ok, status } = removable
      ? await deletePost(session, post.postId)
      : await editPost(session, threadId, post.postId, hideSource);
    if (!ok) return { ...result, ok: false, status };
    if (removable) result.deleted++;
    else result.hidden++;
  }
  return result;
}
