import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { FakeWikidot } from "./fake-wikidot.mjs";

process.env.RETRY_BASE_MS = "1";
for (const key of ["GROQ_API_KEY", "ZHIPU_API_KEY"]) delete process.env[key];
const dataDir = mkdtempSync(join(tmpdir(), "ubmhbot-"));
process.env.BOT_DATA_DIR = dataDir;
process.env.WIKIDOT_USERNAME = "WikitVerify";

const { run } = await import("../dist/index.js");
const { loadConfig } = await import("../dist/config.js");
const config = loadConfig();
const session = { cookie: "wikidot_token7=x", token7: "x" };
const trash = config.forum.quarantineCategoryId;
const day = 86400;
let site;
let now;

const go = (dryRun = false) => run({ dryRun, session });
const named = (event) => site.writes.filter((w) => w.event === event);
const reports = () => [...site.posts.values()].filter((p) => p.userId === 999 && p.title.startsWith("异常行为检出"));
const replies = () => [...site.posts.values()].filter((p) => p.userId === 999 && p.title.startsWith("Re:"));
const order = (text, userId = 1, parent = reports()[0].id) =>
  site.post(config.threadId, userId, text, Math.floor(Date.now() / 1000) + 5, parent);

beforeEach(async () => {
  site?.server.close();
  rmSync(join(dataDir, "state.json"), { force: true });
  site = new FakeWikidot();
  process.env.WIKIDOT_BASE_URL = await site.listen();
  now = Math.floor(Date.now() / 1000);
  config.policy.autoDelete = "off";
  config.policy.autoBan = false;
  config.maxWritesPerRun = 400;
  site.user(1, "Kakushi");
  site.user(2, "老用户");
  site.user(3, "raider");
  site.user(4, "gone", true);
  site.user(999, "WikitVerify");
  site.threads.set(config.threadId, { id: config.threadId, userId: 1, title: "公告", categoryId: 2, time: now - 90 * day });
  for (let i = 0; i < 8; i++) site.thread(2, `日常话题${i}`, `第${i}天的随便聊聊`, now - (i + 10) * day);
});
after(() => {
  site.server.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const raid = (userId, count, start = now - 3000, gap = 30) =>
  Array.from({ length: count }, (_, i) => site.thread(userId, `垃圾串${i}`, `我就要炸站 ${i}`, start + i * gap));

test("注销账号开串：隔离、汇报、只按指令删除", async () => {
  const ids = raid(4, 12);
  const kept = site.thread(2, "正常串", "大家吃了吗", now - 2900);
  const root = [...site.posts.values()].find((p) => p.threadId === ids[2]);
  const innocent = site.post(ids[2], 2, "别闹了", now - 2000, root.id);

  await go();
  assert.ok(ids.every((id) => site.threads.get(id).categoryId === trash && site.threads.get(id).locked));
  assert.equal(site.threads.get(kept).categoryId, 1);
  assert.equal(named("deletePost").length, 0);
  assert.equal(reports().length, 1);
  assert.ok(!reports()[0].source.includes("http"), "汇报只用站内链接");

  await go();
  assert.equal(reports().length, 1, "不重复汇报");

  order("先别删除，我看看");
  order("删除", 2);
  await go();
  assert.equal(named("deletePost").length, 0, "否定句和非管理员都不触发");

  order("删除 除了 1,2");
  await go();
  assert.equal(named("deletePost").length, 9);
  for (const id of ids.slice(0, 2)) assert.ok([...site.posts.values()].some((p) => p.threadId === id));
  assert.ok(site.posts.has(innocent), "路人的回复必须保留");
  assert.match(site.posts.get(root.id).source, /ubmhbot:hidden/);
  assert.equal(site.threads.get(ids[5]).title, "已删除的讨论串");
  assert.equal(site.threads.get(ids[0]).title, "垃圾串0");

  order("恢复");
  await go();
  assert.equal(site.threads.get(ids[0]).categoryId, 1);
  assert.equal(site.threads.get(ids[0]).locked, false);
  const before = site.writes.length;
  await go();
  await go();
  assert.equal(site.writes.length, before, "结案后安静");
});

test("攻击持续：追加到同一记录，旧指令不波及新项目", async () => {
  raid(4, 6);
  await go();
  order("删除 1");
  const late = raid(4, 3, now - 100, 10);
  await go();
  assert.equal(named("deletePost").length, 1);
  assert.ok(late.every((id) => site.threads.get(id).categoryId === trash));
  assert.equal(reports().length, 1);
  assert.ok(replies().some((p) => p.source.includes("仍在发布异常内容")));
});

test("误判恢复后不再重复隔离", async () => {
  const ids = raid(3, 7);
  await go();
  assert.ok(ids.every((id) => site.threads.get(id).categoryId === trash));
  order("恢复");
  await go();
  await go();
  assert.ok(ids.every((id) => site.threads.get(id).categoryId === 1));
  assert.equal(reports().length, 1);
});

test("群发回帖：隐藏后可原样恢复", async () => {
  const target = [...site.threads.values()].filter((t) => t.userId === 2);
  const source = "加群看片 [[code]]x[[/code]] --] 结尾";
  const ids = target.flatMap((t, i) => [0, 1].map((n) => site.post(t.id, 3, source, now - 600 + i * 20 + n)));
  await go();
  assert.ok(ids.every((id) => site.posts.get(id).source.includes("ubmhbot:hidden")));
  order("恢复");
  await go();
  assert.ok(ids.every((id) => site.posts.get(id).source === source));
});

test("刷页面：移到 deleted，删除前备份源代码，封禁成员", async () => {
  site.members.add("3");
  const ids = [0, 1, 2, 3].map((i) => site.page(`junk${i}`, 3, now - 500 + i * 20, [], "垃圾 [[/code]] 内容"));
  await go();
  assert.ok(ids.every((id) => site.pages.get(id).name.startsWith("deleted:junk")));
  order("删除并封禁");
  await go();
  assert.ok(ids.every((id) => !site.pages.has(id)));
  assert.equal([...site.posts.values()].filter((p) => p.title.startsWith("删除前备份")).length, 4);
  assert.ok(site.blocked.has("3"));
  order("解封");
  await go();
  assert.ok(!site.blocked.has("3"));
});

test("备份失败时不删除页面", async () => {
  const ids = [0, 1, 2].map((i) => site.page(`junk${i}`, 3, now - 500 + i * 20, []));
  await go();
  order("删除");
  site.failEvents.add("savePost");
  await go();
  assert.ok(ids.every((id) => site.pages.has(id)));
});

test("批量篡改页面：只上报，回退后恢复旧版本", async () => {
  const ids = Array.from({ length: 6 }, (_, i) => site.page(`good${i}`, 2, now - 20 * day));
  ids.forEach((id, i) => site.edit(id, 3, now - 500 + i * 20, "hacked"));
  await go();
  assert.equal(named("revert").length, 0);
  assert.equal(reports().length, 1);
  site.edit(ids[0], 2, now - 10, "作者已自行修复");
  order("回退");
  await go();
  assert.equal(site.pages.get(ids[0]).source, "作者已自行修复");
  assert.ok(ids.slice(1).every((id) => site.pages.get(id).source.startsWith("reverted:")));
});

test("遮挡版面的帖子会被隐藏，管理员与水楼不受影响", async () => {
  const thread = [...site.threads.values()].find((t) => t.userId === 2).id;
  const bad = site.post(thread, 3, "x", now - 100);
  site.posts.get(bad).html = `<div style="position: fixed; width: 100vw">x</div>`;
  raid(1, 8);
  const water = config.forum.exemptThreadIds[0];
  site.threads.set(water, { id: water, userId: 2, title: "水K", categoryId: 1, time: now - 90 * day });
  for (let i = 0; i < 40; i++) site.post(water, 3, "水", now - 300 + i);
  await go();
  assert.match(site.posts.get(bad).source, /ubmhbot:hidden/);
  assert.equal(named("moveThread").length, 0);
  assert.equal(named("saveEditPost").length, 1);
});

test("多个新账号轮流发雷同内容", async () => {
  for (let i = 0; i < 4; i++) {
    site.user(20 + i, `sock${i}`);
    for (let n = 0; n < 2; n++) site.thread(20 + i, "地下黑市管理全是废物赶紧关站", "地下黑市管理全是废物赶紧关站", now - 1000 + i * 100 + n);
  }
  await go();
  assert.equal([...site.threads.values()].filter((t) => t.categoryId === trash).length, 0, "未达隔离分只上报");
  assert.equal(reports().length, 4);
});

test("写操作上限：分多次运行完成", async () => {
  const ids = raid(4, 12);
  config.maxWritesPerRun = 14;
  const moved = () => ids.filter((id) => site.threads.get(id).categoryId === trash).length;
  await go();
  assert.ok(moved() > 0 && moved() < 12);
  await go();
  await go();
  assert.equal(moved(), 12);
});

test("权限不足时如实汇报", async () => {
  raid(4, 6);
  site.failEvents.add("moveThread");
  await go();
  assert.match(reports()[0].source, /机器人权限不足/);
  assert.match(reports()[0].source, /尚未对上述内容进行处理/);
});

test("autoDelete 只对注销账号生效", async () => {
  config.policy.autoDelete = "deleted-account";
  raid(4, 16);
  const other = raid(3, 16);
  await go();
  assert.equal(named("deletePost").length, 16);
  assert.ok(other.every((id) => [...site.posts.values()].some((p) => p.threadId === id)));
});

test("屏蔽词：单帖也隐藏，回复者不受牵连；敏感词对老用户只汇报", async () => {
  const bad = site.thread(3, "打倒共产党", "x", now - 500);
  const reply = site.post(bad, 2, "别发这个", now - 400, null, "Re: 打倒共产党");
  const place = [...site.threads.values()].find((t) => t.userId === 2).id;
  const single = site.post(place, 3, "天 灭 中 共", now - 300);
  const old = site.post(place, 2, "小事别搞得像大屠杀一样", now - 200);
  await go();
  assert.equal(site.threads.get(bad).categoryId, trash);
  assert.match(site.posts.get(single).source, /ubmhbot:hidden/);
  assert.equal(site.posts.get(old).source, "小事别搞得像大屠杀一样");
  assert.equal(site.posts.get(reply).source, "别发这个");
  assert.equal(reports().length, 2);
  assert.ok(reports().every((p) => !/打倒|大屠杀|天灭/.test(p.source)), "公告里不重复敏感词");
});

test("自动封禁：默认关；打开后先移出成员再封，只试一次，管理员恢复后不再封", async () => {
  site.members.add("3");
  raid(3, 16);
  await go();
  assert.equal(site.blocked.size, 0, "默认不封");
  config.policy.autoBan = true;
  await go();
  assert.equal(site.blocked.size, 0, "中途打开不追溯旧记录");

  site.user(5, "raider2");
  site.members.add("5");
  raid(5, 16);
  await go();
  assert.deepEqual([...site.blocked], ["5"]);
  assert.deepEqual(site.writes.filter((w) => /block|remove/.test(w.event) && /User|Member/.test(w.event)).map((w) => w.event), ["blockUser", "removeMember", "blockUser"]);
  assert.equal(named("blockUser")[0].userId, "5");
  assert.ok(reports().some((p) => p.source.includes("自动封禁结果：已移出成员并封禁")));
});

test("自动封禁失败只试一次，注销账号不封", async () => {
  config.policy.autoBan = true;
  site.failEvents.add("blockUser");
  raid(3, 16);
  raid(4, 16);
  await go();
  await go();
  assert.equal(named("blockUser").length, 1);
  assert.equal(named("removeMember").length, 0);
});

test("试运行不产生任何写请求", async () => {
  raid(4, 12);
  await go(true);
  assert.equal(site.writes.length, 0);
});
