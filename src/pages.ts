import { callAmc, fetchPage, writeAmc } from "./ajax.js";
import { siteUrl } from "./config.js";
import { load, pagerMax, parseTime, parseUser, plain } from "./html.js";
import { log } from "./log.js";
import { sleep } from "./util.js";
import type { PageChange, PageDetails, Revision, Session, UserRef } from "./types.js";

const deletedPrefix = "deleted:";
const changesPerPage = 200;

export function pageUrl(page: string): string {
  return `${siteUrl()}/${page.split("/").map(encodeURI).join("/")}`;
}

export function categoryOf(page: string): string {
  return page.includes(":") ? (page.split(":")[0] ?? "_default") : "_default";
}

export function parseChanges(html: string): PageChange[] {
  const $ = load(html);
  const changes: PageChange[] = [];

  $("div.changes-list-item").each((_, element) => {
    const item = $(element);
    const href = item.find("td.title a").attr("href") ?? "";
    let page = href.replace(/^\/+|\/+$/g, "");
    try {
      page = decodeURIComponent(page);
    } catch {
      log.warn({ page }, "page name not decodable");
    }
    if (!page) return;
    changes.push({
      page,
      user: parseUser($, item.find("td.mod-by")),
      createdAt: parseTime(item.find("td.mod-date")),
      flags: item
        .find("td.flags span")
        .map((_i, flag) => $(flag).text().trim())
        .get(),
    });
  });

  return changes;
}

export async function fetchChanges(session: Session, since: number): Promise<PageChange[]> {
  const changes: PageChange[] = [];

  for (let page = 1; page <= 20; page++) {
    const resp = await callAmc(session, {
      moduleName: "changes/SiteChangesListModule",
      perpage: changesPerPage,
      page,
      options: "{'all':true}",
    });
    if (resp?.status !== "ok" || !resp.body) throw new Error(`site changes page ${page} failed`);
    const batch = parseChanges(resp.body);
    changes.push(...batch);
    if (batch.length < changesPerPage) break;
    if ((batch.at(-1)?.createdAt ?? 0) < since) break;
    await sleep(300);
  }

  return changes.filter((change) => change.createdAt >= since);
}

export async function fetchPageTags(session: Session): Promise<Map<string, string[]>> {
  const resp = await callAmc(session, {
    moduleName: "list/ListPagesModule",
    category: "*",
    order: "created_at desc",
    perPage: 250,
    separate: "no",
    module_body: "||%%fullname%%|%%tags%%||",
  });
  const tags = new Map<string, string[]>();
  if (resp?.status !== "ok" || !resp.body) return tags;
  const $ = load(resp.body);
  $("td").each((_, cell) => {
    const [page, list] = $(cell).text().split("|");
    if (page && list !== undefined) tags.set(page.trim(), list.split(/\s+/).filter(Boolean));
  });
  return tags;
}

export async function inspectPage(
  session: Session,
  page: string,
  tags: string[] | null
): Promise<PageDetails | null> {
  const res = await fetchPage(session, pageUrl(page));
  if (!res || res.status === 404) return null;
  if (res.status >= 300 && res.status < 400) {
    return { pageId: "", readable: false, tags, textLength: 0, text: "", mediaCount: 0, redirect: true };
  }
  const pageId = res.text.match(/WIKIREQUEST\.info\.pageId\s*=\s*(\d+);/)?.[1];
  if (!pageId) return null;
  const $ = load(res.text);
  const content = $("#page-content").clone();
  content.find("style, script").remove();
  return {
    pageId,
    readable: $("#page-info").length > 0,
    tags,
    textLength: plain(content.text()).length,
    text: `${$("#page-title").text()} ${plain(content.text())}`,
    mediaCount: content.find("img, iframe, video, audio, object, embed").length,
    redirect: false,
  };
}

export async function resolvePageId(session: Session, page: string): Promise<string | null> {
  const res = await fetchPage(session, `${pageUrl(page)}/noredirect/true`);
  return res?.text.match(/WIKIREQUEST\.info\.pageId\s*=\s*(\d+);/)?.[1] ?? null;
}

export async function fetchRevisions(
  session: Session,
  pageId: string
): Promise<Revision[] | null> {
  const resp = await callAmc(session, {
    moduleName: "history/PageRevisionListModule",
    page: 1,
    perpage: 10000,
    page_id: pageId,
  });
  if (resp?.status !== "ok" || !resp.body) return null;
  const $ = load(resp.body);
  return $("tr[id^='revision-row-']")
    .map((_, element) => {
      const row = $(element);
      return {
        revisionId: (row.attr("id") ?? "").replace("revision-row-", ""),
        revisionNo: Number.parseInt(row.find("td").first().text(), 10),
        user: parseUser($, row),
      };
    })
    .get()
    .sort((left, right) => right.revisionNo - left.revisionNo);
}

export function revertTarget(revisions: Revision[], userId: string): string | null {
  if (!userId || revisions[0]?.user.id !== userId) return null;
  if (revisions.at(-1)?.user.id === userId) return null;
  return revisions.find((revision) => revision.user.id !== userId)?.revisionId ?? null;
}

export async function revertPage(
  session: Session,
  pageId: string,
  userId: string
): Promise<{ ok: boolean; status: string }> {
  const revisions = await fetchRevisions(session, pageId);
  if (!revisions) return { ok: false, status: "history_unreadable" };
  const revisionId = revertTarget(revisions, userId);
  if (!revisionId) return { ok: false, status: "newer_edit_exists" };
  return writeAmc(
    session,
    { action: "WikiPageAction", event: "revert", pageId, revisionId },
    ["no_change"]
  );
}

export async function renamePage(session: Session, pageId: string, newName: string) {
  return writeAmc(session, {
    action: "WikiPageAction",
    event: "renamePage",
    page_id: pageId,
    new_name: newName,
  });
}

export async function quarantinePage(
  session: Session,
  pageId: string,
  page: string
): Promise<{ ok: boolean; status: string; name: string }> {
  const flat = page.replace(/:/g, "-");
  const names = new Set([
    `${deletedPrefix}${page.includes(":") ? flat : page}`,
    `${deletedPrefix}${flat}-${pageId}`,
  ]);
  let status = "";
  for (const name of names) {
    const result = await renamePage(session, pageId, name);
    if (result.ok) return { ok: true, status: "ok", name };
    status = result.status;
  }
  return { ok: false, status, name: "" };
}

export async function deletePage(session: Session, pageId: string) {
  return writeAmc(
    session,
    { action: "WikiPageAction", event: "deletePage", page_id: pageId },
    ["no_page"]
  );
}

export async function fetchPageSource(session: Session, pageId: string): Promise<string | null> {
  const resp = await callAmc(session, { moduleName: "viewsource/ViewSourceModule", page_id: pageId });
  if (resp?.status !== "ok" || !resp.body) return null;
  const $ = load(resp.body.replace(/<br\s*\/?>\n?/g, "\n"));
  const node = $("div.page-source");
  return node.length ? node.text().replace(/\u00a0/g, " ").trim() : null;
}

export interface PanelPage {
  id: string;
  user: UserRef;
  at: number;
  title: string;
  tags: string;
}

export function parsePageList(html: string): PanelPage[] {
  const $ = load(html);
  const pages: PanelPage[] = [];
  $("table tr").each((_, element) => {
    const cell = $(element).find("td").first();
    const parts = cell.text().split("|");
    const id = parts[0]?.trim();
    if (!id || parts.length < 5) return;
    const user = parseUser($, cell);
    pages.push({
      id,
      user: user.id ? user : { id: "", name: "", deleted: true },
      at: parseTime(cell),
      tags: plain(parts[3] ?? ""),
      title: plain(parts.slice(4).join("|")),
    });
  });
  return pages;
}

export async function fetchAllPages(session: Session): Promise<PanelPage[]> {
  const pages = new Map<string, PanelPage>();
  for (let p = 1; p <= 100; p++) {
    const resp = await callAmc(session, {
      moduleName: "list/ListPagesModule",
      category: "*",
      order: "created_at desc",
      perPage: 250,
      p,
      separate: "no",
      module_body: "||%%fullname%%|%%created_at%%|%%created_by_linked%%|%%tags%%|%%title%%||",
    });
    if (resp?.status !== "ok" || !resp.body) throw new Error(`page list ${p} failed`);
    const batch = parsePageList(resp.body);
    for (const page of batch) pages.set(page.id, page);
    if (batch.length === 0 || p >= pagerMax(load(resp.body))) break;
    await sleep(250);
  }
  return [...pages.values()];
}
