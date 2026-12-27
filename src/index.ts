import { parseArgs } from "node:util";
import { classifyPosts, aiAvailable } from "./ai.js";
import { configureWrites, isDryRun } from "./ajax.js";
import { anonymousSession, login } from "./auth.js";
import {
  answerCommands,
  closeCases,
  dismissedKeys,
  priorCases,
  readCommands,
  registerFindings,
  reportCase,
  runBans,
  runPending,
} from "./cases.js";
import { scanDiscussions } from "./complete.js";
import { isProtected, loadConfig } from "./config.js";
import { detect } from "./detect.js";
import { fetchFeedThreads, fetchNewThreads, fetchRecentPosts, listCategories, resolvePageThread } from "./forum.js";
import { log } from "./log.js";
import { fetchChanges, fetchPageTags, inspectPage } from "./pages.js";
import { acceptOps, loadOps, runManual, settleOps } from "./ops.js";
import { buildPanel } from "./panel.js";
import { emptyState, loadState, saveState } from "./state.js";
import { nowSeconds, sleep } from "./util.js";
import type {
  AiVerdict,
  BotState,
  PageChange,
  PageDetails,
  RecentPost,
  Session,
  ThreadInfo,
  UserRef,
} from "./types.js";

const day = 86400;

function recordHistory(state: BotState, events: { user: UserRef; createdAt: number }[]): void {
  let latest = state.lastEventAt;
  for (const { user, createdAt } of events) {
    latest = Math.max(latest, createdAt);
    if (!user.id || createdAt <= state.lastEventAt) continue;
    const entry = (state.users[user.id] ??= { firstSeen: createdAt, activity: 0 });
    entry.firstSeen = Math.min(entry.firstSeen, createdAt);
    entry.activity++;
  }
  state.lastEventAt = latest;
}

async function bootstrapHistory(session: Session, state: BotState, now: number): Promise<void> {
  log.info({}, "building user history");
  const changes = await fetchChanges(session, now - 180 * day);
  const posts = await fetchRecentPosts(session, now - 90 * day, 40);
  recordHistory(state, [...changes, ...posts]);
}

async function inspectNewPages(
  session: Session,
  state: BotState,
  changes: PageChange[],
  now: number
): Promise<Map<string, PageDetails>> {
  const { pages } = loadConfig();
  const details = new Map<string, PageDetails>();
  const due = changes.filter(
    (change) =>
      change.flags.includes("N") &&
      !change.page.startsWith("deleted:") &&
      !isProtected(change.user) &&
      change.createdAt <= now - pages.graceSeconds &&
      state.checkedPages[change.page] !== change.createdAt
  );
  if (!due.length) return details;
  const tags = await fetchPageTags(session);
  for (const change of due.slice(0, pages.maxInspect)) {
    const info = await inspectPage(session, change.page, tags.get(change.page) ?? null);
    if (info) details.set(change.page, info);
    state.checkedPages[change.page] = change.createdAt;
    await sleep(250);
  }
  return details;
}

async function classify(
  state: BotState,
  posts: RecentPost[],
  now: number
): Promise<Map<number, AiVerdict>> {
  const config = loadConfig();
  if (!aiAvailable()) return new Map();
  const since = Math.max(state.aiCheckedUntil, now - config.lookbackSeconds);
  const exempt = new Set([...config.forum.exemptThreadIds, config.threadId]);
  const queue = posts.filter(
    (post) => post.createdAt > since && !isProtected(post.user) && !exempt.has(post.threadId) && post.text
  );
  const { verdicts, checkedUntil } = await classifyPosts(queue);
  if (checkedUntil !== null) state.aiCheckedUntil = checkedUntil;
  log.info({ queued: queue.length, classified: verdicts.size }, "ai classification finished");
  return verdicts;
}

export async function run(options: {
  dryRun: boolean;
  days?: number;
  session?: Session;
  panelFile?: string;
}): Promise<BotState> {
  const config = loadConfig();
  if (options.days) config.lookbackSeconds = options.days * day;
  configureWrites({
    dryRun: options.dryRun,
    limit: loadOps().length ? config.panel.maxWritesPerRun : config.maxWritesPerRun,
  });

  const now = nowSeconds();
  const session = options.session ?? (options.dryRun ? anonymousSession() : await login());
  const state = loadState() ?? emptyState();
  const save = () => {
    if (!isDryRun()) saveState(state);
  };

  const task = isDryRun() ? { scanDays: null, threads: [] } : await acceptOps(session, state, save);
  await runManual(session, state, save);
  save();

  await readCommands(session, state, now, save);
  for (const record of state.cases) {
    await runPending(session, record, save);
    await runBans(session, record);
    save();
    await answerCommands(session, record);
    save();
  }

  if (Object.keys(state.users).length === 0) await bootstrapHistory(session, state, now);

  const since = now - config.lookbackSeconds;
  const skipped = new Set([config.forum.quarantineCategoryId, ...config.forum.excludedCategoryIds]);
  const categories = (await listCategories(session)).map(({ id }) => id).filter((id) => !skipped.has(id));
  const threads: ThreadInfo[] = [];
  for (const id of categories) {
    threads.push(...(await fetchNewThreads(session, id, since, config.forum.maxPostPages)));
  }
  const posts = await fetchRecentPosts(session, since, config.forum.maxPostPages);
  if (posts.some((post) => !post.threadId)) {
    const feed = await fetchFeedThreads(session);
    for (const post of posts) {
      const threadId = post.page && feed.get(post.postId);
      if (threadId) state.pageThreads[post.page!] = threadId;
    }
  }
  for (const page of new Set(posts.flatMap((post) => (post.threadId ? [] : [post.page!])))) {
    const threadId = state.pageThreads[page] ?? (await resolvePageThread(session, page));
    if (!threadId) {
      log.warn({ page }, "discussion thread not resolved");
      continue;
    }
    state.pageThreads[page] = threadId;
    for (const post of posts) if (!post.threadId && post.page === page) post.threadId = threadId;
  }
  const changes = await fetchChanges(session, since);
  log.info({ threads: threads.length, posts: posts.length, changes: changes.length }, "scan finished");

  recordHistory(state, [...changes, ...posts]);
  const findings = detect({
    now,
    config,
    posts: posts.filter((post) => post.threadId > 0),
    threads,
    changes,
    pageDetails: await inspectNewPages(session, state, changes, now),
    verdicts: await classify(state, posts, now),
    users: state.users,
    priors: priorCases(state),
    dismissed: dismissedKeys(state),
  });
  registerFindings(state, findings, now);
  save();

  for (const record of state.cases) {
    if (!record.items.some((item) => item.listedAt === null)) continue;
    await runPending(session, record, save);
    await runBans(session, record);
    await reportCase(session, record, now);
    save();
  }

  try {
    await scanDiscussions(session, state, changes, now, save);
  } catch (err) {
    log.error({ err }, "discussion check failed");
  }

  settleOps(state);
  closeCases(state, now);
  for (const [page, createdAt] of Object.entries(state.checkedPages)) {
    if (createdAt < now - 60 * day) delete state.checkedPages[page];
  }
  save();

  if (options.panelFile) {
    try {
      const actual = isDryRun() ? (loadState() ?? emptyState()) : state;
      await buildPanel(options.panelFile, actual, task);
      save();
    } catch (err) {
      log.error({ err }, "panel list not updated");
    }
  }

  log.info(
    { findings: findings.length, open: state.cases.filter((record) => !record.closedAt).length },
    "run finished"
  );
  return state;
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  const { values } = parseArgs({
    options: { "dry-run": { type: "boolean", default: false }, days: { type: "string" }, panel: { type: "string" } },
  });
  const days = Number(values.days || process.env.LOOKBACK_DAYS || 0);
  run({ dryRun: values["dry-run"], ...(days > 0 ? { days } : {}), ...(values.panel ? { panelFile: values.panel } : {}) }).catch((err: unknown) => {
    log.error({ err }, "run failed");
    process.exitCode = 1;
  });
}
