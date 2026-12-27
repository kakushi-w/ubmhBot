import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { parseCommand } from "../dist/command.js";
import { classifyPosts, parseVerdicts } from "../dist/ai.js";
import { loadConfig } from "../dist/config.js";
import { hideSource, unhideSource } from "../dist/forum.js";
import { detect, hitsWords, layoutProblems } from "../dist/detect.js";

test("指令语法", () => {
  const ok = (text, label, include = null, exclude = []) => {
    const parsed = parseCommand(text);
    assert.ok(parsed, text);
    assert.deepEqual([parsed.label, parsed.include, parsed.exclude], [label, include, exclude], text);
  };
  ok("删除", "删除");
  ok(" 请删除。", "删除");
  ok("删除全部", "删除");
  ok("删除 1,3-5", "删除", [1, 3, 4, 5]);
  ok("删除1、3～4", "删除", [1, 3, 4]);
  ok("删除 1 2 9", "删除", [1, 2, 9]);
  ok("删除 除了 2", "删除", null, [2]);
  ok("恢复 #7", "恢复", [7]);
  ok("删除并封禁", "删除并封禁");
  for (const text of ["先别删除", "不要删除", "删除吗？", "删除 5-2", "要不要恢复", "删除一半", "删除 1 恢复 2", "封禁 3", ""]) {
    assert.equal(parseCommand(text), null, text);
  }
});

test("隐藏内容可逆且幂等", () => {
  const source = "a --] [!-- b --] [[/code]]\n中文😂";
  const hidden = hideSource(source);
  assert.equal(unhideSource(hidden), source);
  assert.equal(hideSource(hidden), null);
  assert.equal(unhideSource("普通帖子"), null);
});

test("版面检测", () => {
  const hit = (html) => layoutProblems(html, "", 8000).length > 0;
  assert.ok(hit(`<div style="position:fixed">`));
  assert.ok(hit(`<span style="font-size: 500px">`));
  assert.ok(!hit(`<span style="font-size:150%">`));
  assert.ok(!hit(`<div style="width: 50%; margin: 10px">`));
});

test("AI 输出校验与服务商切换", async () => {
  const allowed = new Set([1, 2]);
  const out = parseVerdicts('```json\n{"results":[{"id":1,"label":"insult","severity":3},{"id":9,"label":"insult","severity":3},{"id":2,"label":"hack","severity":3}]}\n```', allowed);
  assert.deepEqual([...out.keys()], [1]);
  assert.equal(parseVerdicts("抱歉", allowed).size, 0);

  const server = createServer((req, res) => {
    if (req.url === "/a") return void res.writeHead(429).end();
    res.end(JSON.stringify({ choices: [{ message: { content: '{"results":[{"id":1,"label":"raid","severity":2}]}' } }] }));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.TEST_AI_KEY = "k";
  loadConfig().ai.providers = ["a", "b"].map((name) => ({ name, url: `${base}/${name}`, model: "m", keyEnv: "TEST_AI_KEY" }));
  const post = { postId: 1, threadId: 1, categoryId: 1, user: { id: "1", name: "x", deleted: false }, createdAt: 5, title: "", text: "炸", html: "" };
  const { verdicts, checkedUntil } = await classifyPosts([post]);
  server.close();
  assert.equal(verdicts.get(1).severity, 2);
  assert.equal(checkedUntil, 5);
});

test("AI 判定只上报，不会把分数推到隔离线", () => {
  const config = loadConfig();
  const now = 1_800_000_000;
  const user = { id: "77", name: "newbie", deleted: false };
  const build = (count, verdicts) => {
    const threads = Array.from({ length: count }, (_, i) => ({ threadId: 100 + i, categoryId: 1, starter: user, createdAt: now - 3500 + i * 600, title: "t" }));
    const posts = threads.map((t, i) => ({ postId: 500 + i, threadId: t.threadId, categoryId: 1, user, createdAt: t.createdAt, title: "t", text: `内容${"甲乙丙丁戊己"[i]}`, html: "" }));
    return detect({ now, config, posts, threads, changes: [], pageDetails: new Map(), verdicts, users: {}, priors: new Map(), dismissed: new Set() });
  };
  const severe = new Map([[500, { label: "人身攻击", severity: 3 }]]);
  assert.equal(build(1, new Map()).length, 0);
  const [single] = build(1, severe);
  assert.deepEqual([single.score, single.quarantine], [config.policy.reportScore, false]);
  const [plain] = build(6, new Map());
  const [withAi] = build(6, severe);
  assert.deepEqual([withAi.score, withAi.quarantine], [plain.score, false]);
});

test("屏蔽词：能认变体，不误中普通句子", () => {
  const { blockWords, sensitiveWords, wordExceptions } = loadConfig();
  const block = (text) => hitsWords(text, blockWords, wordExceptions);
  for (const text of ["打 倒 共 产 党", "习.近\u200b平", "支那", "ＳＩＥＧ ＨＥＩＬ", "天 灭 中 共"]) assert.ok(block(text), text);
  for (const text of ["一支那么长的笔", "这支那个牌子的", "学习近平原地理", "宝藏独家资源", "新疆独特风景", "买了一台独立显卡", "比例三七或六四", "天安门真大"]) {
    assert.ok(!block(text), text);
  }
  assert.ok(!hitsWords("高中共同学习", sensitiveWords, wordExceptions));
});
