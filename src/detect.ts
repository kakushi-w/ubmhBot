import { isProtected } from "./config.js";
import { categoryOf } from "./pages.js";
import { itemKey } from "./util.js";
import type {
  AiVerdict,
  BotConfig,
  Finding,
  FoundItem,
  PageChange,
  PageDetails,
  RecentPost,
  Signal,
  ThreadInfo,
  UserHistory,
  UserRef,
} from "./types.js";

const minute = 60;
const hour = 3600;
const day = 86400;

export interface DetectInput {
  now: number;
  config: BotConfig;
  posts: RecentPost[];
  threads: ThreadInfo[];
  changes: PageChange[];
  pageDetails: Map<string, PageDetails>;
  verdicts: Map<number, AiVerdict>;
  users: Record<string, UserHistory>;
  priors: Map<string, "open" | "past">;
  dismissed: Set<string>;
}

interface Timed {
  createdAt: number;
}

export function burst<T extends Timed>(
  events: T[],
  windowSeconds: number,
  threshold: number
): { max: number; hits: T[] } {
  const list = [...events].sort((left, right) => left.createdAt - right.createdAt);
  const hits = new Set<T>();
  let start = 0;
  let max = 0;

  for (let end = 0; end < list.length; end++) {
    while (list[end]!.createdAt - list[start]!.createdAt > windowSeconds) start++;
    const size = end - start + 1;
    max = Math.max(max, size);
    if (size >= threshold) for (let i = start; i <= end; i++) hits.add(list[i]!);
  }

  return { max, hits: [...hits] };
}

function maxDistinct(posts: RecentPost[], windowSeconds: number): number {
  const list = [...posts].sort((left, right) => left.createdAt - right.createdAt);
  let start = 0;
  let max = 0;
  for (let end = 0; end < list.length; end++) {
    while (list[end]!.createdAt - list[start]!.createdAt > windowSeconds) start++;
    max = Math.max(max, new Set(list.slice(start, end + 1).map((post) => post.threadId)).size);
  }
  return max;
}

export function normalize(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/^(re:\s*)+/, "")
    .replace(/[\p{P}\p{S}\p{Z}\p{M}\p{Cf}\d]+/gu, "");
}

function squash(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\p{S}\p{Z}\p{M}\p{Cf}\s]+/gu, "");
}

export function hitsWords(text: string, words: string[], exceptions: string[]): boolean {
  let value = squash(text);
  for (const word of exceptions) value = value.replaceAll(squash(word), "|");
  return words.some((word) => value.includes(squash(word)));
}

function grams(text: string): Set<string> {
  const value = normalize(text).slice(0, 400);
  const set = new Set<string>();
  for (let i = 0; i + 1 < value.length; i++) set.add(value.slice(i, i + 2));
  return set;
}

function similar(left: Set<string>, right: Set<string>): boolean {
  if (left.size < 3 || right.size < 3) return false;
  const [small, large] = left.size < right.size ? [left, right] : [right, left];
  if (small.size / large.size < 0.7) return false;
  let shared = 0;
  for (const gram of small) if (large.has(gram)) shared++;
  return shared / (left.size + right.size - shared) >= 0.7;
}

export function layoutProblems(html: string, text: string, longPostChars: number): Signal[] {
  const signals: Signal[] = [];
  const styles = [...html.matchAll(/style\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)]
    .map((match) => (match[1] ?? match[2] ?? "").toLowerCase())
    .join(";");
  const sheets = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)]
    .map((match) => match[1]!.toLowerCase())
    .join(";");
  const css = `${styles};${sheets}`;
  const biggest = (pattern: RegExp) =>
    Math.max(0, ...[...css.matchAll(pattern)].map((match) => Math.abs(Number(match[1]))));

  const fixed = /position\s*:\s*(fixed|sticky)/.test(css);
  const floating = /position\s*:\s*absolute/.test(css) && /z-index\s*:\s*\d{2,}/.test(css);
  const viewport = biggest(/(?:width|height|margin[a-z-]*|top|left)\s*:\s*(-?\d+(?:\.\d+)?)v[wh]/g) >= 90;
  const huge = biggest(/(?:width|height|margin[a-z-]*|padding[a-z-]*|top|left)\s*:\s*(-?\d+(?:\.\d+)?)px/g) >= 3000;
  const font =
    biggest(/font-size\s*:\s*(\d+(?:\.\d+)?)px/g) >= 120 ||
    biggest(/font-size\s*:\s*(\d+(?:\.\d+)?)%/g) >= 1000 ||
    biggest(/font-size\s*:\s*(\d+(?:\.\d+)?)em/g) >= 10;
  if (fixed || floating || viewport || huge || font || sheets) {
    signals.push({ group: "layout", score: 70, text: "帖子包含遮挡或破坏版面的样式" });
  }

  const marks = text.match(/\p{M}/gu)?.length ?? 0;
  if (marks >= 200) signals.push({ group: "layout", score: 70, text: "帖子包含大量组合字符" });

  const media = html.match(/<(img|iframe|video|audio|embed)\b/gi)?.length ?? 0;
  if (media >= 40) signals.push({ group: "layout", score: 40, text: `单个帖子嵌入 ${media} 个媒体` });

  if (text.length >= longPostChars && !html.includes("collapsible-block")) {
    signals.push({ group: "layout", score: 40, text: `帖子长达 ${text.length} 字且未折叠` });
  }
  return signals;
}

function pageProblems(page: string, details: PageDetails, config: BotConfig): string[] {
  const rules = config.pages;
  const category = categoryOf(page);
  const problems: string[] = [];
  if (!rules.allowedCategories.includes(category)) problems.push(`使用了未经许可的分类 ${category}`);
  if (details.redirect) return [...problems, "未经批准的重定向页面"];
  if (details.tags?.length === 0 && !rules.untaggedExemptCategories.includes(category)) {
    problems.push("未添加标签");
  }
  if (details.readable && details.textLength < rules.minContentChars && details.mediaCount === 0) {
    problems.push(`正文仅有 ${details.textLength} 字`);
  }
  return problems;
}

class Suspect {
  signals: Signal[] = [];
  items = new Map<string, FoundItem>();

  constructor(readonly user: UserRef) {}

  add(group: Signal["group"], score: number, text: string, items: FoundItem[] = []): void {
    this.signals.push({ group, score, text });
    for (const item of items) this.addItem(item);
  }

  addItem(item: FoundItem): void {
    const key = `${item.kind}:${item.id}`;
    const old = this.items.get(key);
    if (!old) {
      this.items.set(key, item);
      return;
    }
    if (item.block) old.block = true;
    if (item.note && !old.note?.includes(item.note)) {
      old.note = [old.note, item.note].filter(Boolean).join("，");
    }
  }

  total(group: Signal["group"]): number {
    return this.signals.filter((s) => s.group === group).reduce((sum, s) => sum + s.score, 0);
  }
}

const threadItem = (thread: ThreadInfo): FoundItem => ({
  kind: "thread",
  id: String(thread.threadId),
  threadId: thread.threadId,
  createdAt: thread.createdAt,
  origin: String(thread.categoryId),
});

const postItem = (post: RecentPost, note?: string): FoundItem => ({
  kind: "post",
  id: String(post.postId),
  threadId: post.threadId,
  createdAt: post.createdAt,
  origin: String(post.categoryId),
  ...(note ? { note } : {}),
});

const pageItem = (change: PageChange, note?: string): FoundItem => ({
  kind: "page",
  id: change.page,
  createdAt: change.createdAt,
  origin: change.page,
  ...(note ? { note } : {}),
});

export function detect(input: DetectInput): Finding[] {
  const { config, now, users, priors, dismissed } = input;
  const forum = config.forum;
  const since = now - config.lookbackSeconds;
  const eligible = (user: UserRef) => user.id !== "" && !isProtected(user);

  const threads = input.threads.filter(
    (thread) => eligible(thread.starter) && !dismissed.has(`thread:${thread.threadId}`)
  );
  const dismissedThreads = new Set(
    [...dismissed].filter((key) => key.startsWith("thread:")).map((key) => Number(key.slice(7)))
  );
  const posts = input.posts.filter(
    (post) =>
      eligible(post.user) &&
      post.categoryId !== forum.quarantineCategoryId &&
      !dismissedThreads.has(post.threadId) &&
      !dismissed.has(`post:${post.postId}`)
  );
  const changes = input.changes.filter(
    (change) => eligible(change.user) && !change.page.startsWith("deleted:")
  );
  const starters = new Map(input.threads.map((thread) => [thread.threadId, thread.starter.id]));
  const exempt = new Set([...forum.exemptThreadIds, config.threadId]);

  const suspects = new Map<string, Suspect>();
  const suspect = (user: UserRef): Suspect => {
    const found = suspects.get(user.id) ?? new Suspect(user);
    suspects.set(user.id, found);
    return found;
  };
  for (const event of [...threads.map((t) => t.starter), ...posts.map((p) => p.user), ...changes.map((c) => c.user)]) {
    suspect(event);
  }

  const history = (id: string) => users[id];
  const trusted = (user: UserRef): boolean => {
    const record = history(user.id);
    return (
      !user.deleted &&
      !priors.has(user.id) &&
      record !== undefined &&
      record.firstSeen <= now - config.trust.minDays * day &&
      record.activity >= config.trust.minActivity
    );
  };

  const fresh = threads.filter((thread) => !trusted(thread.starter));
  const siteBurst = burst(fresh, hour, forum.threads1hSevere);
  const siteRaiders = new Set(siteBurst.hits.map((thread) => thread.starter.id));

  const texts = posts
    .filter((post) => !exempt.has(post.threadId) && !trusted(post.user))
    .slice(0, 500)
    .map((post) => ({ post, grams: grams(post.text || post.title) }));
  const twins = new Map<number, Set<string>>();
  for (let i = 0; i < texts.length; i++) {
    for (let j = i + 1; j < texts.length; j++) {
      const left = texts[i]!;
      const right = texts[j]!;
      if (!similar(left.grams, right.grams)) continue;
      for (const [own, other] of [[left, right], [right, left]] as const) {
        const set = twins.get(own.post.postId) ?? new Set<string>();
        twins.set(own.post.postId, set.add(other.post.user.id));
      }
    }
  }

  const findings: Finding[] = [];

  for (const entry of suspects.values()) {
    const { user } = entry;
    const isTrusted = trusted(user);
    const prior = priors.get(user.id);
    const ownThreads = threads.filter((thread) => thread.starter.id === user.id);
    const userPosts = posts.filter((post) => post.user.id === user.id);
    const free = userPosts.filter((post) => !exempt.has(post.threadId));
    const inOwn = free.filter((post) => starters.get(post.threadId) === user.id);
    const elsewhere = free.filter((post) => starters.get(post.threadId) !== user.id);

    const t10 = burst(ownThreads, 10 * minute, forum.threads10m);
    const t60 = burst(ownThreads, hour, forum.threads1h);
    if (t10.hits.length) {
      entry.add("flood", 50, `10 分钟内创建 ${t10.max} 个讨论串`, t10.hits.map(threadItem));
    }
    if (t60.hits.length) {
      const severe = t60.max >= forum.threads1hSevere;
      entry.add("flood", severe ? 70 : 40, `1 小时内创建 ${t60.max} 个讨论串`, t60.hits.map(threadItem));
    }
    const t3d = burst(ownThreads, 3 * day, forum.threads3d);
    if (t3d.hits.length) {
      entry.add("flood", 25, `3 天内创建 ${t3d.max} 个讨论串`, isTrusted ? [] : t3d.hits.map(threadItem));
    }

    const p10 = burst(elsewhere, 10 * minute, forum.posts10m);
    if (p10.hits.length) {
      entry.add("flood", 45, `10 分钟内在他人的讨论串中发布 ${p10.max} 个帖子`, p10.hits.map((p) => postItem(p)));
    }
    const own10 = burst(inOwn, 10 * minute, forum.ownThreadPosts10m);
    if (own10.hits.length) {
      const ids = new Set(own10.hits.map((post) => post.threadId));
      entry.add(
        "flood",
        40,
        `10 分钟内在本人的讨论串中发布 ${own10.max} 个帖子`,
        ownThreads.filter((thread) => ids.has(thread.threadId)).map(threadItem)
      );
    }
    const spread = maxDistinct(elsewhere, 10 * minute);
    if (spread >= forum.spread10m) {
      entry.add("flood", 45, `10 分钟内在 ${spread} 个讨论串中发帖`, elsewhere.map((p) => postItem(p)));
    }

    if (free.length >= 5) {
      const sets = free.map((post) => grams(post.text || post.title));
      const repeated = free.filter((_, i) => sets.some((other, j) => j !== i && similar(sets[i]!, other)));
      if (repeated.length / free.length >= 0.6) {
        entry.add("flood", 25, `${free.length} 个帖子中有 ${repeated.length} 个内容雷同`);
      }
      const empty = free.filter((post) => normalize(post.text).length < 3);
      if (empty.length / free.length >= 0.6) {
        entry.add("content", 15, `${free.length} 个帖子中有 ${empty.length} 个无实际内容`);
      }
    }

    const shared = free.filter((post) => {
      const others = new Set(twins.get(post.postId));
      others.delete(user.id);
      return others.size >= 2;
    });
    if (shared.length) {
      entry.add("flood", 45, `${shared.length} 个帖子与其他新账号的内容雷同`, [
        ...shared.filter((post) => starters.get(post.threadId) !== user.id).map((p) => postItem(p)),
        ...ownThreads.filter((t) => shared.some((p) => p.threadId === t.threadId)).map(threadItem),
      ]);
    }

    const newPages = changes.filter(
      (change) =>
        change.user.id === user.id &&
        change.flags.includes("N") &&
        !dismissed.has(itemKey({ kind: "page", id: change.page, createdAt: change.createdAt }))
    );
    const pageRules: [number, number, number, string][] = [
      [config.pages.windowSeconds, config.pages.pageThreshold, 70, `${config.pages.windowSeconds} 秒`],
      [10 * minute, config.pages.pages10m, 70, "10 分钟"],
      [hour, config.pages.pages1h, 60, "1 小时"],
    ];
    for (const [windowSeconds, threshold, score, label] of pageRules) {
      const result = burst(newPages, windowSeconds, threshold);
      if (!result.hits.length) continue;
      entry.add("flood", score, `${label}内创建 ${result.max} 个页面`, result.hits.map((c) => pageItem(c)));
    }

    const created = new Set(
      changes.filter((c) => c.user.id === user.id && c.flags.includes("N")).map((c) => c.page)
    );
    const edits = changes.filter(
      (change) =>
        change.user.id === user.id &&
        change.flags.includes("S") &&
        !created.has(change.page) &&
        !dismissed.has(itemKey({ kind: "edit", id: change.page, createdAt: change.createdAt }))
    );
    const latest = new Map<string, PageChange>();
    for (const edit of [...edits].sort((a, b) => a.createdAt - b.createdAt)) latest.set(edit.page, edit);
    const editBurst = burst([...latest.values()], 10 * minute, config.pages.editedPages10m);
    if (editBurst.hits.length && !isTrusted) {
      entry.add(
        "rule",
        50,
        `10 分钟内修改 ${editBurst.max} 个已有页面`,
        editBurst.hits.map((change) => ({ ...pageItem(change), kind: "edit" as const }))
      );
    }

    if (siteRaiders.has(user.id) && ownThreads.length >= 2 && !isTrusted) {
      entry.add("flood", 20, `全站新账号在 1 小时内创建 ${siteBurst.max} 个讨论串`, ownThreads.map(threadItem));
    }

    if (prior === "open" && !isTrusted) {
      const recent = [
        ...ownThreads.map(threadItem),
        ...elsewhere.map((p) => postItem(p)),
        ...newPages.map((c) => pageItem(c)),
      ];
      if (recent.length) entry.add("flood", 50, "此前的检出记录尚未处理完毕，该用户仍在发布内容", recent);
    }

    const flood = entry.total("flood");
    if (flood > 0) {
      if (user.deleted) entry.add("account", 20, "该账号已注销");
      else if (!isTrusted) entry.add("account", 20, "该账号历史活动较少");
      else entry.add("account", -30, "该账号长期活跃，已降低评分");
    }

    if (flood >= 50 && !isTrusted) {
      for (const thread of ownThreads) entry.addItem(threadItem(thread));
      if (flood >= 70) for (const post of elsewhere) entry.addItem(postItem(post));
    }

    const hasWord = (post: RecentPost, words: string[]) => {
      const value = `${post.title} ${post.text}`.toLowerCase();
      return words.some((word) => value.includes(word.toLowerCase()));
    };
    if (free.some((post) => hasWord(post, config.raidWords)) && flood > 0) {
      entry.add("content", 15, "帖子包含炸站宣言");
    }
    const abusive = free.filter((post) => hasWord(post, config.abuseWords));
    if (abusive.length >= 3) entry.add("content", 20, `${abusive.length} 个帖子包含辱骂用语`);

    const severe = free.filter((post) => (input.verdicts.get(post.postId)?.severity ?? 0) >= 3);
    if (severe.length) {
      const labels = [...new Set(severe.map((p) => input.verdicts.get(p.postId)!.label))].join("、");
      entry.add(
        "content",
        0,
        `AI 判定 ${severe.length} 个帖子严重违规（${labels}），请人工核实`,
        severe.map((post) => postItem(post, `AI：${input.verdicts.get(post.postId)!.label}`))
      );
    }

    const level = (text: string): "block" | "report" | null => {
      const { blockWords, sensitiveWords, wordExceptions } = config;
      if (hitsWords(text, blockWords, wordExceptions)) return "block";
      if (!hitsWords(text, sensitiveWords, wordExceptions)) return null;
      return isTrusted ? "report" : "block";
    };
    const worded = { block: [] as FoundItem[], report: [] as FoundItem[] };
    for (const thread of ownThreads) {
      const found = level(thread.title);
      if (found) worded[found].push(threadItem(thread));
    }
    for (const post of userPosts) {
      const title = /^re:/i.test(post.title) ? "" : post.title;
      const found = level(`${title}\n${post.text}`);
      if (!found) continue;
      const own = ownThreads.find(
        (thread) => thread.threadId === post.threadId && Math.abs(thread.createdAt - post.createdAt) <= 5
      );
      worded[found].push(own ? threadItem(own) : postItem(post));
    }
    if (worded.block.length) {
      const items = worded.block.map((item) => ({ ...item, note: "包含屏蔽词", block: true }));
      entry.add("content", 70, "内容包含屏蔽词", items);
    }
    if (worded.report.length) {
      const items = worded.report.map((item) => ({ ...item, note: "包含敏感词" }));
      entry.add("content", worded.block.length ? 0 : 40, "内容包含敏感词，请人工核实", items);
    }

    const breaking = new Set<string>();
    for (const post of userPosts) {
      for (const problem of layoutProblems(post.html, post.text, forum.longPostChars)) {
        if (problem.score >= 70) breaking.add(`post:${post.postId}`);
        entry.add("layout", entry.signals.some((s) => s.group === "layout" && s.score >= problem.score) ? 0 : problem.score, problem.text, [
          postItem(post, problem.text),
        ]);
      }
    }

    let pageScored = false;
    for (const change of newPages) {
      const details = input.pageDetails.get(change.page);
      if (!details) continue;
      const problems = pageProblems(change.page, details, config);
      const words = [...config.blockWords, ...config.sensitiveWords];
      if (hitsWords(details.text, isTrusted ? config.blockWords : words, config.wordExceptions)) {
        problems.push("包含敏感词");
      }
      if (!problems.length) continue;
      entry.add("rule", pageScored ? 0 : 40, `页面 ${change.page} ${problems.join("，")}`, [
        pageItem(change, problems.join("，")),
      ]);
      pageScored = true;
    }

    const listed = new Set(
      [...entry.items.values()].filter((item) => item.kind === "thread").map((item) => item.threadId)
    );
    const items = [...entry.items.values()]
      .filter((item) => item.createdAt >= since)
      .filter((item) => item.kind !== "post" || !listed.has(item.threadId) || breaking.has(`post:${item.id}`))
      .sort((left, right) => left.createdAt - right.createdAt);
    if (!items.length) continue;

    const ruleScore = entry.signals.reduce((sum, signal) => sum + signal.score, 0);
    const score = severe.length ? Math.max(ruleScore, config.policy.reportScore) : ruleScore;
    if (score < config.policy.reportScore) continue;
    const strong = isTrusted ? flood - 30 >= config.policy.quarantineScore : flood >= 40 || breaking.size > 0;
    findings.push({
      user,
      score,
      quarantine: strong && score >= config.policy.quarantineScore,
      signals: entry.signals,
      items,
    });
  }

  return findings.sort((left, right) => right.score - left.score);
}
