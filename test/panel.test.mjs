import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { FakeWikidot } from "./fake-wikidot.mjs";

process.env.RETRY_BASE_MS = "1";
for (const key of ["GROQ_API_KEY", "ZHIPU_API_KEY"]) delete process.env[key];
const dataDir = mkdtempSync(join(tmpdir(), "ubmhpanel-"));
process.env.BOT_DATA_DIR = dataDir;
process.env.WIKIDOT_USERNAME = "WikitVerify";
const { run } = await import("../dist/index.js");
const { parseOp } = await import("../dist/ops.js");
const { loadConfig } = await import("../dist/config.js");
const config = loadConfig();
const trash = config.forum.quarantineCategoryId;
const panelFile = join(dataDir, "cache", "index.json");
const day = 86400;
let site, now, seq = 0;

const go = async (dryRun = false) => {
  await run({ dryRun, panelFile, session: { cookie: "wikidot_token7=x", token7: "x" } });
  return JSON.parse(readFileSync(panelFile, "utf8"));
};
const op = (body) => {
  mkdirSync(join(dataDir, "ops"), { recursive: true });
  const id = `op-${++seq}`;
  writeFileSync(join(dataDir, "ops", `${id}.json`), JSON.stringify({ id, by: "kakushi-w", items: [], users: [], ...body }));
  return id;
};
const T = (id) => ({ kind: "thread", id: String(id), createdAt: now });
const P = (id, extra) => ({ kind: "post", id: String(id), threadId: site.posts.get(id)?.threadId ?? 1, createdAt: now, ...extra });
const G = (name) => ({ kind: "page", id: name, createdAt: now });
const inThread = (id) => [...site.posts.values()].filter((p) => p.threadId === id);

beforeEach(async () => {
  site?.server.close();
  for (const name of ["state.json", "ops", "cache"]) rmSync(join(dataDir, name), { recursive: true, force: true });
  site = new FakeWikidot();
  process.env.WIKIDOT_BASE_URL = await site.listen();
  now = Math.floor(Date.now() / 1000);
  site.user(1, "Kakushi");
  site.user(2, "甲");
  site.user(3, "乙");
  site.user(999, "WikitVerify");
  site.threads.set(config.threadId, { id: config.threadId, userId: 1, title: "公告", categoryId: 2, time: now - 90 * day });
});
after(() => {
  site.server.close();
  rmSync(dataDir, { recursive: true, force: true });
});

test("列表包含串、帖、页面和页面讨论区", async () => {
  const thread = site.thread(2, "老串", "很久以前", now - 400 * day);
  site.page("some-page", 2, now - 10 * day);
  site.threads.set(5000, { id: 5000, userId: 2, title: "some-page", categoryId: 1, time: now - day, page: "some-page" });
  const comment = site.post(5000, 3, "页面评论", now - 100);
  const index = await go();
  assert.ok(index.threads.some((t) => t.id === thread));
  assert.deepEqual([index.pages[0].id, index.pages[0].title, index.pages[0].user.name], ["some-page", "标题|竖线", "甲"]);
  const row = index.posts.find((p) => p.id === comment);
  assert.deepEqual([row.page, row.thread], ["some-page", 5000]);
});

test("读取旧讨论串的帖子", async () => {
  const id = site.thread(2, "老串", "第一帖", now - 400 * day);
  site.post(id, 3, "第二帖", now - 399 * day, inThread(id)[0].id);
  let index = await go();
  assert.equal(index.posts.filter((p) => p.thread === id).length, 0);
  op({ action: "load", items: [T(id)] });
  index = await go();
  assert.deepEqual(index.posts.filter((p) => p.thread === id).map((p) => p.text), ["第二帖", "第一帖"]);
  assert.deepEqual([index.log[0].done, index.log[0].failed.length], [1, 0]);
  index = await go();
  assert.equal(index.posts.filter((p) => p.thread === id).length, 2, "下次运行后还在");
  assert.equal(site.writes.length, 0);
});

test("讨论串：屏蔽、恢复回原分类、连带删除", async () => {
  const a = site.thread(2, "A", "a", now - 400 * day, 2);
  const b = site.thread(2, "B", "b", now - 400 * day);
  site.post(b, 3, "路人回复", now - 399 * day, inThread(b)[0].id);
  await go();
  op({ action: "quarantine", items: [T(a), T(b)] });
  let index = await go();
  assert.ok([a, b].every((id) => site.threads.get(id).categoryId === trash && site.threads.get(id).locked));
  assert.equal(index.threads.find((t) => t.id === a).category, trash);
  assert.ok(index.origins.includes(a));

  op({ action: "restore", items: [T(a)] });
  op({ action: "delete", cascade: true, items: [T(b)] });
  index = await go();
  assert.deepEqual([site.threads.get(a).categoryId, site.threads.get(a).locked], [2, false]);
  assert.equal(inThread(b).length, 0);
  assert.equal(index.threads.find((t) => t.id === b).title, "已删除的讨论串");
  assert.deepEqual(index.log.map((entry) => entry.done), [1, 1, 2]);
  assert.ok(!existsSync(join(dataDir, "ops", "op-1.json")));
});

test("不勾连带时保留别人的回复", async () => {
  const id = site.thread(2, "T", "楼主", now - 5 * day);
  const root = inThread(id)[0].id;
  const other = site.post(id, 3, "路人", now - 4 * day, root);
  op({ action: "delete", items: [P(root)] });
  const index = await go();
  assert.ok(site.posts.has(other));
  assert.match(site.posts.get(root).source, /ubmhbot:hidden/);
  assert.match(index.log[0].notes[0], /其他用户的回复/);
});

test("回复树：列表带父帖，同时选中父帖和回复时全部删掉", async () => {
  const id = site.thread(2, "树", "一楼", now - 2 * day);
  const root = inThread(id)[0].id;
  const a = site.post(id, 3, "回复一楼", now - day, root);
  const b = site.post(id, 2, "回复 a", now - 0.5 * day, a);
  const other = site.post(id, 3, "另一条", now - 1000);
  let index = await go();
  const parent = (post) => index.posts.find((p) => p.id === post).parent;
  assert.deepEqual([parent(root), parent(a), parent(b), parent(other)], [null, root, a, null]);

  op({ action: "delete", items: [P(root), P(a), P(b)] });
  index = await go();
  assert.deepEqual(inThread(id).map((p) => p.id), [other]);
  assert.deepEqual([index.log[0].done, index.log[0].notes.length], [3, 0]);
});

test("帖子屏蔽后原样恢复；页面讨论区的帖子也能操作", async () => {
  site.page("wiki", 2, now - 9 * day);
  site.threads.set(5000, { id: 5000, userId: 2, title: "wiki", categoryId: 1, time: now - day, page: "wiki" });
  const id = site.post(5000, 3, "评论原文", now - 1000);
  op({ action: "quarantine", items: [P(id, { threadId: 0, page: "wiki" })] });
  let index = await go();
  assert.equal(index.posts.find((p) => p.id === id).hidden, true);
  op({ action: "restore", items: [P(id)] });
  index = await go();
  assert.equal(site.posts.get(id).source, "评论原文");
  assert.equal(index.posts.find((p) => p.id === id).hidden, false);
});

test("页面：屏蔽、恢复、备份后删除，受保护的拒绝", async () => {
  const x = site.page("x", 2, now - 9 * day);
  const y = site.page("deleted:y", 2, now - 9 * day);
  const start = site.page("start", 1, now - 900 * day);
  const nav = site.page("nav:side", 1, now - 900 * day);
  op({ action: "quarantine", items: [G("x"), G("start")] });
  op({ action: "restore", items: [G("deleted:y")] });
  await go();
  assert.equal(site.pages.get(x).name, "deleted:x");
  assert.equal(site.pages.get(y).name, "y");
  op({ action: "delete", items: [G("deleted:x"), G("nav:side")] });
  const index = await go();
  assert.ok(!site.pages.has(x) && site.pages.has(start) && site.pages.has(nav));
  assert.ok([...site.posts.values()].some((p) => p.title === "删除前备份"));
  assert.match(index.log[0].failed[0], /受保护/);
  assert.equal(index.log[0].done, 1);
});

test("没有原分类记录的串要指定分类", async () => {
  const id = site.thread(2, "手动移走的", "a", now - 400 * day, trash);
  op({ action: "restore", items: [T(id)] });
  let index = await go();
  assert.equal(site.threads.get(id).categoryId, trash);
  assert.match(index.log[0].failed[0], /无法确定原分类/);
  op({ action: "restore", categoryId: 1, items: [T(id)] });
  index = await go();
  assert.equal(site.threads.get(id).categoryId, 1);
});

test("补讨论区：新页面自动，旧页面点了才补，指导页不动", async () => {
  const text = "正文\n第二行";
  const fresh = site.page("fresh", 2, now - day, ["搬运"], text);
  const justNow = site.page("just-now", 2, now - 60, ["搬运"], text);
  const old = site.page("old", 2, now - 300 * day, ["原创"], text);
  const guide = site.page("guide", 2, now - 2 * day, ["原创", "指导"], text);
  const has = site.page("has", 2, now - 1.5 * day, ["搬运"], `${text}\n[[module comments]]`);
  const sample = site.page("sample", 2, now - 300 * day, ["搬运"], "[[code]]\n[[module Comments]]\n[[/code]]");
  let index = await go();
  const source = (id) => site.pages.get(id).source;
  assert.equal(source(fresh), `${text}\n\n${config.complete.source}`);
  const sent = site.writes.find((w) => w.event === "savePage");
  assert.deepEqual(
    [sent.mode, sent.comments, sent.title, sent.wiki_page, sent.source],
    ["append", "追加讨论区模块代码", "fresh", "fresh", config.complete.source]
  );
  for (const id of [justNow, old, guide]) assert.equal(source(id), text);
  assert.equal(source(has).match(/module/g).length, 1);
  assert.deepEqual([...index.missing].sort(), ["old", "sample"]);
  assert.deepEqual([index.log[0].by, index.log[0].done], ["机器人", 1]);

  op({ action: "complete", items: [G("old"), G("guide")] });
  index = await go();
  assert.ok(source(old).endsWith("[[module Comments]]"));
  assert.equal(source(guide), text);
  const noticeOf = (name) => {
    const thread = [...site.threads.values()].find((t) => t.page === name);
    return thread ? inThread(thread.id).map((p) => p.source) : [];
  };
  for (const name of ["fresh", "old"]) assert.deepEqual(noticeOf(name), [config.complete.notice]);
  assert.deepEqual(noticeOf("has"), []);
  assert.deepEqual([index.log[0].done, index.log[0].failed.length], [1, 1]);
  assert.deepEqual(index.missing, ["sample"]);
  await go();
  assert.equal(source(old).match(/module/g).length, 1, "不重复添加");
  assert.equal(source(fresh).match(/module/g).length, 1);
});

test("补讨论区：声明发失败会重试，已有讨论串就用原来的", async () => {
  site.page("p", 2, now - day, ["搬运"], "正文");
  site.threads.set(5000, { id: 5000, userId: 2, title: "p", categoryId: 1, time: now - day, page: "p" });
  site.failEvents.add("savePost");
  let index = await go();
  assert.match(index.log[0].notes.at(-1), /声明尚未发出/);
  site.failEvents.clear();
  await go();
  await go();
  assert.deepEqual(inThread(5000).map((p) => p.source), [config.complete.notice]);
  assert.equal(site.writes.filter((w) => w.event === "createPageDiscussionThread").length, 0);
  assert.equal(site.writes.filter((w) => w.event === "savePage").length, 1);
});

test("补讨论区：有人在编辑时跳过，试运行不写", async () => {
  const id = site.page("busy", 2, now - day, ["搬运"], "正文");
  await go(true);
  assert.equal(site.writes.length, 0);
  site.pages.get(id).editing = true;
  const index = await go();
  assert.equal(site.pages.get(id).source, "正文");
  assert.match(index.log[0].failed[0], /正在被编辑/);
  assert.deepEqual(index.missing, ["busy"]);
});

test("补讨论区：保存结果不对就停手", async () => {
  site.page("one", 2, now - day, ["搬运"], "正文");
  site.page("two", 3, now - 2 * day, ["搬运"], "正文");
  site.clearsTitle = true;
  const index = await go();
  const saves = () => site.writes.filter((w) => w.event === "savePage").length;
  assert.equal(saves(), 1);
  assert.match(index.log[0].failed[0], /校验未通过/);
  await go();
  assert.equal(saves(), 1, "之后不再自动补");
});

test("封禁作者跳过管理员", async () => {
  op({ action: "ban", users: [{ id: "1", name: "Kakushi" }, { id: "3", name: "乙" }] });
  const index = await go();
  assert.deepEqual([...site.blocked], ["3"]);
  assert.deepEqual([index.log[0].done, index.log[0].failed.length], [1, 1]);
});

test("超过写入上限时分多次完成", async () => {
  const ids = Array.from({ length: 8 }, (_, i) => site.thread(2, `t${i}`, "x", now - 400 * day - i));
  config.panel.maxWritesPerRun = config.maxWritesPerRun = 9;
  op({ action: "quarantine", items: ids.map(T) });
  let index = await go();
  assert.ok(index.log[0].waiting > 0 && index.log[0].done > 0);
  await go();
  index = await go();
  config.panel.maxWritesPerRun = config.maxWritesPerRun = 400;
  assert.deepEqual([index.log[0].done, index.log[0].waiting], [8, 0]);
});

test("试运行不会把内容标成已屏蔽", async () => {
  for (let i = 0; i < 8; i++) site.thread(3, `raid${i}`, "x", now - 900 + i * 20);
  const index = await go(true);
  assert.ok(index.threads.every((thread) => thread.category !== trash));
});

test("试运行不消费请求；格式不对的请求被拒绝", async () => {
  const id = site.thread(2, "t", "x", now - 400 * day);
  op({ action: "delete", items: [T(id)] });
  await go(true);
  assert.equal(site.writes.length, 0);
  assert.ok(existsSync(join(dataDir, "ops")));
  const base = { id: "a", by: "x", items: [], users: [] };
  assert.equal(parseOp("{"), null);
  assert.equal(parseOp(JSON.stringify({ ...base, action: "format" })), null);
  assert.equal(parseOp(JSON.stringify({ ...base, action: "delete", items: [{ kind: "page", id: "a/b" }] })), null);
  assert.equal(parseOp(JSON.stringify({ ...base, action: "delete", items: [{ kind: "post", id: "1 or 2", threadId: 1 }] })), null);
});
