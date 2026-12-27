import { readFileSync, writeFileSync } from "node:fs";

const here = new URL("./", import.meta.url);
const read = (name) => readFileSync(new URL(name, here), "utf8");
const now = Math.floor(Date.now() / 1000);
const people = ["小明", "北区居民", "alpha_01", "晚风", "Tester"].map((name, i) => ({ id: String(101 + i), name, deleted: false }));
const gone = { id: "900001", name: "", deleted: true };
const threads = [];
const posts = [];
const marks = {};
const add = (id, user, at, title, text, category = 1) => {
  threads.push({ id, category, user, at, title, posts: 1 });
  posts.push({ id: id * 10, thread: id, category, user, at, title, text, hidden: false });
};
["今晚吃什么", "求推荐好玩的小游戏", "拍卖一张旧车票", "新人报到", "标签怎么申请", "周末有人联机吗", "分享一个壁纸站"].forEach((title, i) =>
  add(1000 + i, people[i % 5], now - (i + 1) * 40000, title, "示例内容", (i % 3) + 1)
);
for (let i = 0; i < 64; i++) {
  add(2000 + i, gone, now - 200000 + i * 35, `垃圾主题 ${i + 1}`, "刷屏内容", i < 4 ? 9 : 1);
  marks[`thread:${2000 + i}`] = { case: 1, score: 220, reasons: ["10 分钟内开了 18 个讨论串", "账号已注销"] };
}
posts.push(
  { id: 50001, thread: 1000, category: 1, user: people[2], at: now - 3000, title: "Re: 今晚吃什么", text: "火锅", hidden: false },
  { id: 50002, thread: 3000, page: "example-page", category: 1, user: people[3], at: now - 5000, title: "", text: "页面讨论区里的评论", hidden: false },
  { id: 50003, thread: 1001, category: 1, user: people[4], at: now - 9000, title: "", text: "此内容已被机器人暂时隐藏，等待管理员审查。", hidden: true }
);
const pages = ["example-page", "old-repost", "file:xiaoming", "theme:plain", "deleted:junk-1", "deleted:junk-2", "start"].map((id, i) => ({
  id, user: people[i % 5], at: now - (i + 1) * 90000, title: `示例页面 ${i + 1}`, tags: i % 2 ? "" : "原创",
}));
threads.push({ id: 950, category: 1, user: people[0], at: now - 1000, title: "有回复树的串", posts: 6 });
[[1, null, 0, "一楼"], [2, 1, 1, "回复一楼"], [3, 2, 2, "回复 2 号"], [4, 1, 3, "也回复一楼"], [5, null, 4, "另一条"], [6, 3, 0, "回复 3 号"]].forEach(([no, parent, who, text]) =>
  posts.push({ id: 9500 + no, thread: 950, parent: parent && 9500 + parent, category: 1, user: people[who], at: now - 1000 + no * 60, title: "", text, hidden: false })
);
threads.push({ id: 900, category: 1, user: people[0], at: now - 400 * 86400, title: "一年前的老串", posts: 6 });
threads.find((row) => row.id === 1000).posts = 2;
const byTime = (list) => list.sort((left, right) => right.at - left.at);
const index = {
  site: "https://ubmh.wikidot.com", repo: "", branch: "main", updatedAt: now, postsSince: now - 180 * 86400,
  quarantineCategory: 9, protectedThreads: [], protectedPages: ["start"], protectedCategories: ["admin", "nav"],
  categories: [{ id: 1, name: "闲聊区" }, { id: 2, name: "拍卖区" }, { id: 3, name: "奇思妙想" }, { id: 9, name: "已删除的讨论串" }],
  threads: byTime(threads), posts: byTime(posts), pages: byTime(pages), marks, origins: [2000, 2001, 2002], missing: ["example-page", "old-repost"],
  log: [{ id: "demo", at: now - 7200, by: "kakushi-w", action: "quarantine", total: 5, done: 4, waiting: 0, failed: ["thread:1999 机器人权限不足"], notes: [] }],
};
const json = (value) => JSON.stringify(value).replace(/</g, "\\u003c");
const html = read("index.html")
  .replace(/<meta http-equiv[^>]*>\n/, "")
  .replace('<link rel="stylesheet" href="style.css">', () => `<style>\n${read("style.css")}</style>`)
  .replace('<script src="app.js" defer></script>\n', "")
  .replace("<title>ubmh 内容管理", "<title>ubmh 内容管理（示例）")
  .replace("</body>", () => `<script>\nwindow.DEMO_INDEX = ${json(index)};\nwindow.DEMO_CONFIG = ${json(JSON.parse(read("../config.json")))};\n</script>\n<script>\n${read("app.js")}</script>\n</body>`);
writeFileSync(process.argv[2] ?? "demo.html", html);
