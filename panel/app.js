"use strict";

const $ = (id) => document.getElementById(id);
const demo = window.DEMO_INDEX ?? null;
const perPage = 50;
const names = { quarantine: "屏蔽", restore: "恢复", delete: "删除", ban: "封禁作者", scan: "重新扫描", load: "读取帖子", complete: "补讨论区" };
const kinds = { threads: "thread", posts: "post", pages: "page" };

let index = null;
let tab = "threads";
let page = 0;
let shown = [];
let config = null;
let waitingFor = null;
let thread = null;
let listPage = 0;
let listTab = "threads";
const selected = { threads: new Set(), posts: new Set(), pages: new Set() };
const busy = new Set();

const isHidden = (type, row) =>
  type === "threads" ? row.category === index.quarantineCategory : type === "posts" ? row.hidden : row.id.startsWith("deleted:");
const isMissing = (type, row) => type === "pages" && index.missing.includes(row.id);
const markOf = (type, row) => index.marks[`${kinds[type]}:${row.id}`];
const who = (user) => (user.deleted ? `已注销账号${user.id ? ` ${user.id}` : ""}` : user.name);
const categoryName = (id) => index.categories.find((item) => item.id === id)?.name ?? "";
const pageCategory = (id) => (id.includes(":") ? id.split(":")[0] : "默认");
const time = (at) => new Date(at * 1000).toLocaleString("zh-CN", { dateStyle: "short", timeStyle: "short" });

function isProtected(type, row) {
  if (type === "threads") return index.protectedThreads.includes(row.id);
  if (type === "posts") return row.thread === index.protectedThreads[0];
  return index.protectedPages.includes(row.id) || index.protectedCategories.includes(pageCategory(row.id));
}

function url(type, row) {
  if (type === "threads") return `${index.site}/forum/t-${row.id}`;
  if (type === "posts") {
    const place = row.thread ? `forum/t-${row.thread}` : `${encodeURI(row.page)}/comments/show`;
    return `${index.site}/${place}#post-${row.id}`;
  }
  return `${index.site}/${row.id}`;
}

const openOriginal = (type, row) => window.open(url(type, row), "_blank", "noopener");

let children = new Map();
let byId = new Map();

function readTree() {
  children = new Map();
  byId = new Map(index.posts.map((post) => [post.id, post]));
  for (const post of [...index.posts].sort((left, right) => left.id - right.id)) {
    if (!post.parent) continue;
    if (!children.has(post.parent)) children.set(post.parent, []);
    children.get(post.parent).push(post);
  }
}

function descendants(row) {
  const found = [];
  const queue = [...(children.get(row.id) ?? [])];
  while (queue.length) {
    const post = queue.shift();
    found.push(post);
    queue.unshift(...(children.get(post.id) ?? []));
  }
  return found;
}

function depthOf(row) {
  let depth = 0;
  for (let post = byId.get(row.parent); post; post = byId.get(post.parent)) depth++;
  return depth;
}

function make(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function say(text) {
  $("message").textContent = text;
  $("message").hidden = !text;
}

function filtered() {
  const text = $("search").value.trim().toLowerCase();
  const author = $("author").value.trim().toLowerCase();
  const status = $("status").value;
  const period = Number($("period").value);
  const category = $("category").value;
  const since = period ? Date.now() / 1000 - period * 86400 : 0;
  const rows = index[tab].filter((row) => {
    if (thread && row.thread !== thread.id) return false;
    if (row.at < since) return false;
    if (author && row.user.id !== author && !who(row.user).toLowerCase().includes(author)) return false;
    if (category && String(tab === "pages" ? pageCategory(row.id) : row.category) !== category) return false;
    if (status === "normal" && isHidden(tab, row)) return false;
    if (status === "hidden" && !isHidden(tab, row)) return false;
    if (status === "marked" && !markOf(tab, row)) return false;
    if (status === "missing" && !isMissing(tab, row)) return false;
    if (status === "gone" && !row.user.deleted) return false;
    if (!text) return true;
    return [row.title, row.text, row.tags, row.page, tab === "pages" ? row.id : `t-${row.thread ?? row.id}`]
      .some((value) => value?.toLowerCase().includes(text));
  });
  if (!thread) return rows;
  const wanted = new Set(rows);
  return index.posts
    .filter((post) => post.thread === thread.id && !byId.has(post.parent))
    .sort((left, right) => left.id - right.id)
    .flatMap((root) => [root, ...descendants(root)])
    .filter((post) => wanted.has(post));
}

function renderRow(row) {
  const box = make("input", { type: "checkbox", checked: selected[tab].has(row.id) });
  box.setAttribute("aria-label", "选择");
  box.disabled = isProtected(tab, row) || busy.has(`${kinds[tab]}:${row.id}`);
  box.onchange = () => {
    if (box.checked) selected[tab].add(row.id);
    else selected[tab].delete(row.id);
    renderSelection();
  };
  const text = row.title || row.text || row.id || "无标题";
  const target = tab === "threads" ? row : thread ? null : index.threads.find((entry) => entry.id === row.thread);
  const title = target ? make("a", { href: "#" }, text) : make("span", {}, text);
  if (target) {
    title.onclick = (event) => {
      event.preventDefault();
      openThread(target);
    };
  }
  const user = make("a", { href: "#" }, who(row.user) || "未知");
  user.onclick = (event) => {
    event.preventDefault();
    $("author").value = row.user.id || who(row.user);
    refresh();
  };
  const facts = [time(row.at)];
  if (busy.has(`${kinds[tab]}:${row.id}`)) facts.push("处理中");
  else if (isHidden(tab, row)) facts.push("已屏蔽");
  if (tab === "threads") facts.push(`${row.posts} 帖`, categoryName(row.category));
  if (tab === "posts") facts.push(row.page ? `页面 ${row.page} 的讨论区` : categoryName(row.category));
  if (tab === "pages") facts.push(row.id, row.tags || "无标签");
  const replies = tab === "posts" ? descendants(row).length : 0;
  const parent = tab === "posts" && byId.get(row.parent);
  if (parent) facts.push(`回复 ${who(parent.user)}`);
  if (replies) facts.push(`${replies} 条回复`);
  const cell = make("td", {}, title);
  if (tab === "posts" && row.title && row.text) cell.append(make("br"), row.text);
  cell.append(make("br"), make("small", {}, user, ` ${facts.filter(Boolean).join("，")}`));

  if (isMissing(tab, row)) cell.append(make("br"), make("strong", {}, "缺讨论区"));
  if (tab !== "threads" && !thread) {
    const open = make("button", {}, "查看原页面");
    open.onclick = () => openOriginal(tab, row);
    cell.append(make("br"), open);
  }
  const mark = markOf(tab, row);
  if (mark) cell.append(make("br"), make("strong", { title: mark.reasons.join("；") }, `异常 ${mark.score} 分`));
  if (!thread) return make("tr", {}, make("td", {}, box), cell);
  cell.colSpan = 2;
  cell.prepend(box, " ");
  cell.style.paddingLeft = `${Math.min(depthOf(row), 8) * 1.5}em`;
  return make("tr", {}, cell);
}

function renderSelection() {
  const usable = shown.filter((row) => !isProtected(tab, row) && !busy.has(`${kinds[tab]}:${row.id}`));
  const picked = usable.filter((row) => selected[tab].has(row.id)).length;
  $("all").checked = usable.length > 0 && picked === usable.length;
  $("all").indeterminate = picked > 0 && picked < usable.length;
  $("all").disabled = usable.length === 0;
  $("count").textContent = usable.length;
  const total = selected[tab]?.size ?? 0;
  $("selected").textContent = total;
  $("actions").hidden = total === 0;
}

function renderList() {
  shown = filtered();
  const pages = Math.max(1, Math.ceil(shown.length / perPage));
  page = Math.min(page, pages - 1);
  const rows = shown.slice(page * perPage, (page + 1) * perPage).map(renderRow);
  if (!rows.length) rows.push(make("tr", {}, make("td", {}, "没有内容")));
  $("rows").replaceChildren(...rows);
  $("page").textContent = `第 ${page + 1} / ${pages} 页`;
  $("prev").disabled = page === 0;
  $("next").disabled = page >= pages - 1;
  renderSelection();
}

function renderLog() {
  const rows = index.log.map((entry) => {
    const cell = make("td", {}, `${time(entry.at)} ${entry.by} ${names[entry.action]}`);
    if (entry.action !== "scan") {
      cell.append(`：共 ${entry.total}，完成 ${entry.done}`);
      if (entry.waiting) cell.append(`，排队 ${entry.waiting}`);
      if (entry.failed.length) cell.append(`，失败 ${entry.failed.length}`);
    }
    for (const line of entry.notes) cell.append(make("br"), line);
    for (const line of entry.failed) cell.append(make("br"), make("strong", {}, line));
    return make("tr", {}, cell);
  });
  if (!rows.length) rows.push(make("tr", {}, make("td", {}, "没有记录")));
  $("logrows").replaceChildren(...rows);
}

function refresh() {
  page = 0;
  renderList();
}

function openThread(row) {
  listPage = page;
  listTab = tab;
  for (const id of filterIds) $(id).dataset.saved = $(id).value;
  clearFilters();
  openTab("posts", row);
  scrollTo(0, 0);
}

function closeThread() {
  openTab(listTab);
  for (const id of filterIds) $(id).value = $(id).dataset.saved ?? "";
  page = listPage;
  renderList();
}

function openTab(next, row = null) {
  tab = next;
  thread = row;
  $("thread").hidden = !thread;
  $("category").hidden = Boolean(thread);
  $("status").querySelector('[value="missing"]').hidden = tab !== "pages";
  if (tab !== "pages" && $("status").value === "missing") $("status").value = "";
  $("actions").querySelector('[data-action="complete"]').hidden = tab !== "pages";
  if (thread) {
    const known = index.posts.filter((post) => post.thread === thread.id).length;
    $("name").textContent = thread.title;
    $("load").hidden = known >= thread.posts;
    $("load").textContent = `读取全部 ${thread.posts} 帖`;
  }
  for (const link of $("tabs").children) link.setAttribute("aria-current", String(link.hash === `#${tab}`));
  const isList = tab in kinds;
  $("list").hidden = !isList;
  $("log").hidden = tab !== "log";
  $("settings").hidden = tab !== "settings";
  $("actions").hidden = true;
  if (isList) {
    const options =
      tab === "pages"
        ? [...new Set(index.pages.map((row) => pageCategory(row.id)))].sort().map((name) => [name, name])
        : index.categories.map((item) => [String(item.id), item.name]);
    $("category").replaceChildren(
      make("option", { value: "" }, "全部分类"),
      ...options.map(([value, label]) => make("option", { value }, label))
    );
    refresh();
  }
  if (tab === "log") renderLog();
}

function show(data) {
  index = data;
  readTree();
  for (const type of Object.keys(kinds)) {
    const ids = new Set(index[type].map((row) => row.id));
    for (const id of selected[type]) if (!ids.has(id)) selected[type].delete(id);
    $("tabs").querySelector(`[href="#${type}"]`).textContent =
      `${{ threads: "讨论串", posts: "帖子", pages: "页面" }[type]} ${index[type].length}`;
  }
  say("");
  const current = thread && index.threads.find((row) => row.id === thread.id);
  if (thread && !current) openTab("threads");
  else openTab(tab, current ?? null);
}

const filterIds = ["search", "author", "status", "period", "category"];
const clearFilters = () => {
  for (const id of filterIds) $(id).value = "";
};

const token = () => sessionStorage.getItem("ubmhbot-token") || localStorage.getItem("ubmhbot-token") || "";

async function api(path, method = "GET", body) {
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    cache: "no-store",
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token()}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (res.status === 401) throw new Error("令牌无效或已过期，请到设置里重新填。");
  if (res.status === 403 || res.status === 404) throw new Error("令牌没有这个仓库的 Contents 或 Actions 写权限。");
  if (!res.ok) throw new Error(`GitHub 返回 ${res.status}，请稍后再试。`);
  return res.status === 204 ? null : res.json();
}

function encode(text) {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function send(op) {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const { login } = await api("/user");
  await api(`/repos/${index.repo}/contents/data/ops/${id}.json`, "PUT", {
    message: `panel: ${op.action} ${op.items.length || op.users.length}`,
    content: encode(JSON.stringify({ id, by: login, ...op })),
    branch: index.branch,
  });
  try {
    await api(`/repos/${index.repo}/actions/workflows/bot.yml/dispatches`, "POST", {
      ref: index.branch,
      inputs: { dry_run: "false" },
    });
    say("已提交，等待执行。");
  } catch (err) {
    say(`已提交，下次定时运行时执行。${err.message}`);
  }
  waitingFor = id;
  setTimeout(poll, 20000);
}

async function poll() {
  if (!waitingFor) return;
  try {
    const res = await fetch(`index.json?t=${Date.now()}`, { cache: "no-store" });
    const data = res.ok ? await res.json() : null;
    const entry = data?.log.find((item) => item.id === waitingFor);
    if (entry) {
      waitingFor = null;
      busy.clear();
      show(data);
      const rest = entry.waiting ? `，${entry.waiting} 项排队到下次运行` : "";
      const bad = entry.failed.length ? `，${entry.failed.length} 项失败，原因见操作记录` : "";
      say(entry.action === "scan" ? "扫描完成。" : entry.action === "load" && entry.done ? "读取完成。" : `${names[entry.action]}完成 ${entry.done} / ${entry.total}${rest}${bad}。`);
      return;
    }
  } catch {
  }
  setTimeout(poll, 15000);
}

function runDemo(op) {
  if (op.action === "load") {
    const row = index.threads.find((entry) => String(entry.id) === op.items[0].id);
    const known = index.posts.filter((post) => post.thread === row.id).length;
    for (let i = known; i < row.posts; i++) {
      index.posts.push({ ...index.posts[0], id: row.id * 100 + i, thread: row.id, page: undefined, at: row.at + i * 600, title: "", text: `示例旧帖 ${i + 1}`, hidden: false });
    }
    index.posts.sort((left, right) => right.at - left.at);
    show(index);
    return;
  }
  for (const item of op.items) {
    const type = `${item.kind}s`;
    const row = index[type].find((entry) => String(entry.id) === item.id);
    if (!row) continue;
    if (op.action === "complete") {
      index.missing = index.missing.filter((id) => id !== row.id);
    } else if (op.action === "delete") {
      index[type] = index[type].filter((entry) => entry !== row);
      if (type === "threads") index.posts = index.posts.filter((post) => post.thread !== row.id);
    } else if (type === "threads") {
      row.category = op.action === "restore" ? op.categoryId || 1 : index.quarantineCategory;
    } else if (type === "posts") {
      row.hidden = op.action === "quarantine";
    } else {
      row.id = op.action === "restore" ? row.id.replace(/^deleted:/, "") : `deleted:${row.id.replace(/^deleted:/, "")}`;
    }
  }
  const total = op.items.length || op.users.length;
  index.log.unshift({ id: String(Date.now()), at: Date.now() / 1000, by: "示例", action: op.action, total, done: total, waiting: 0, failed: [], notes: [] });
  show(index);
  say(`示例：已${names[op.action]} ${total || ""}`);
}

async function submit(op, type) {
  if (demo) {
    if (type) selected[type].clear();
    runDemo(op);
    return;
  }
  if (!token()) {
    openTab("settings");
    say("操作前先填 GitHub 令牌。");
    return;
  }
  say("正在提交……");
  try {
    await send(op);
  } catch (err) {
    say(`没有提交成功，什么都没执行。${err.message}`);
    return;
  }
  if (type) {
    for (const item of op.items) busy.add(`${item.kind}:${item.id}`);
    selected[type].clear();
    renderList();
  }
}

function ask(action) {
  const type = tab;
  let rows = index[type].filter((row) => selected[type].has(row.id));
  if (action === "quarantine") rows = rows.filter((row) => !isHidden(type, row));
  if (action === "restore") rows = rows.filter((row) => isHidden(type, row));
  if (action === "complete") rows = rows.filter((row) => isMissing(type, row));
  const users = [...new Map(rows.filter((row) => row.user.id && !row.user.deleted).map((row) => [row.user.id, row.user])).values()];
  const targets = action === "ban" ? users : rows;
  if (!targets.length) {
    say({ quarantine: "选中的都已经屏蔽了。", restore: "选中的都没有被屏蔽。", ban: "选中内容的作者都已注销，不用封禁。", complete: "选中的都不缺讨论区。" }[action] ?? "没有选中内容。");
    return;
  }
  const count = targets.length;
  const what = { threads: "个讨论串", posts: "个帖子", pages: "个页面" }[type];
  const texts = {
    delete: "，不能恢复",
  };
  const noOrigin = action === "restore" && type === "threads" && rows.some((row) => !index.origins.includes(row.id));
  $("c-title").textContent = `${action === "ban" ? `封禁 ${count} 个作者` : action === "complete" ? `给 ${count} 个页面补讨论区` : `${names[action]} ${count} ${what}`}${texts[action] ?? ""}`;
  const label = (row) => (action === "ban" ? row.name : `${row.title || row.text || row.id}（${who(row.user)}）`);
  $("c-items").replaceChildren(
    ...targets.slice(0, 10).map((row) => make("li", {}, label(row).slice(0, 80))),
    ...(count > 10 ? [make("li", {}, `还有 ${count - 10} 项`)] : [])
  );
  const picked = new Set(rows.map((row) => row.id));
  const replies =
    type === "posts" && action !== "ban"
      ? [...new Set(rows.flatMap(descendants))].filter(
          (post) => !picked.has(post.id) && (action === "delete" || isHidden("posts", post) === (action === "restore"))
        )
      : [];
  const uncertain = action === "delete" && (type === "threads" || (type === "posts" && rows.some((row) => row.parent === undefined)));
  $("cascade").checked = false;
  $("c-cascade").hidden = !replies.length && !uncertain;
  $("c-replies").textContent = replies.length
    ? `连同 ${replies.length} 条回复一起${names[action]}`
    : `连别人的回复一起${names[action]}`;
  $("c-category").hidden = !noOrigin;
  $("target").replaceChildren(
    ...index.categories.filter((item) => item.id !== index.quarantineCategory).map((item) => make("option", { value: item.id }, item.name))
  );
  $("c-type").hidden = action !== "delete";
  $("c-number").textContent = count;
  $("typed").value = "";
  $("go").textContent = action === "ban" ? "封禁" : names[action];
  $("go").disabled = action === "delete";
  const total = () => count + ($("cascade").checked ? replies.length : 0);
  const recount = () => {
    $("c-number").textContent = total();
    if (action === "delete") $("go").disabled = $("typed").value.trim() !== String(total());
  };
  $("typed").oninput = recount;
  $("cascade").onchange = recount;

  const dialog = $("confirm");
  dialog.returnValue = "";
  dialog.onclose = () => {
    if (dialog.returnValue !== "go") return;
    submit(
      {
        action,
        cascade: $("cascade").checked,
        categoryId: noOrigin ? Number($("target").value) : null,
        items:
          action === "ban"
            ? []
            : [...rows, ...($("cascade").checked ? replies : [])].map((row) => ({
                kind: kinds[type],
                id: String(row.id),
                ...(type === "posts" ? { threadId: row.thread, page: row.page ?? "" } : {}),
                createdAt: row.at,
              })),
        users: action === "ban" ? users : [],
      },
      type
    );
  };
  dialog.showModal();
}

const wordLists = ["blockWords", "sensitiveWords", "wordExceptions", "abuseWords", "raidWords"];
const lines = (id) => $(id).value.split("\n").map((line) => line.trim()).filter(Boolean);

async function loadConfig() {
  if (demo) config = { sha: "", data: structuredClone(window.DEMO_CONFIG) };
  else {
    const file = await api(`/repos/${index.repo}/contents/config.json?ref=${index.branch}`);
    const bytes = Uint8Array.from(atob(file.content.replace(/\s/g, "")), (char) => char.charCodeAt(0));
    config = { sha: file.sha, data: JSON.parse(new TextDecoder().decode(bytes)) };
  }
  const { policy, forum } = config.data;
  for (const key of ["autoQuarantine", "autoBan"]) $(`c-${key}`).checked = policy[key];
  for (const key of ["autoDelete", "reportScore", "quarantineScore", "autoDeleteScore"]) $(`c-${key}`).value = policy[key];
  $("c-complete").checked = config.data.complete.auto;
  $("c-exemptThreadIds").value = forum.exemptThreadIds.join("\n");
  for (const key of wordLists) $(`c-${key}`).value = config.data[key].join("\n");
  $("config").hidden = false;
}

async function saveConfig() {
  const data = structuredClone(config.data);
  for (const key of ["autoQuarantine", "autoBan"]) data.policy[key] = $(`c-${key}`).checked;
  data.complete.auto = $("c-complete").checked;
  data.policy.autoDelete = $("c-autoDelete").value;
  for (const key of ["reportScore", "quarantineScore", "autoDeleteScore"]) {
    const value = Number($(`c-${key}`).value);
    if (!(value > 0)) throw new Error("分数线要填大于 0 的数字。");
    data.policy[key] = value;
  }
  if (data.policy.quarantineScore < data.policy.reportScore) throw new Error("屏蔽分数线不能低于汇报分数线。");
  const ids = lines("c-exemptThreadIds").map((line) => Number(line.match(/(?:t-)?(\d+)/)?.[1]));
  if (ids.some((id) => !id)) throw new Error("水楼名单里有一行不是讨论串 ID 或链接。");
  data.forum.exemptThreadIds = ids;
  for (const key of wordLists) data[key] = lines(`c-${key}`);
  if (demo) window.DEMO_CONFIG = data;
  else {
    const saved = await api(`/repos/${index.repo}/contents/config.json`, "PUT", {
      message: "panel: update settings",
      content: encode(`${JSON.stringify(data, null, 2)}\n`),
      sha: config.sha,
      branch: index.branch,
    });
    config.sha = saved.content.sha;
  }
  config.data = data;
  say("已保存，下次运行生效。");
}

const guard = (task) => async () => {
  if (!demo && !token()) return say("先填 GitHub 令牌。");
  try {
    await task();
  } catch (err) {
    say(err.message);
  }
};

for (const link of $("tabs").children) {
  link.onclick = (event) => {
    event.preventDefault();
    if (index) openTab(link.hash.slice(1));
  };
}
for (const id of filterIds) $(id).oninput = refresh;
$("back").onclick = closeThread;
$("original").onclick = () => openOriginal("threads", thread);
$("load").onclick = () =>
  submit({ action: "load", items: [{ kind: "thread", id: String(thread.id), createdAt: thread.at }], users: [] }, null);
$("reset").onclick = () => {
  clearFilters();
  refresh();
};
$("all").onchange = () => {
  for (const row of shown) {
    if (isProtected(tab, row) || busy.has(`${kinds[tab]}:${row.id}`)) continue;
    if ($("all").checked) selected[tab].add(row.id);
    else selected[tab].delete(row.id);
  }
  renderList();
};
$("prev").onclick = () => (page--, renderList(), $("list").scrollIntoView());
$("next").onclick = () => (page++, renderList(), $("list").scrollIntoView());
$("clear").onclick = () => (selected[tab].clear(), renderList());
for (const button of $("actions").querySelectorAll("[data-action]")) button.onclick = () => ask(button.dataset.action);
$("savetoken").onclick = () => {
  const value = $("token").value.trim();
  if (!value) return say("还没有填令牌。");
  sessionStorage.setItem("ubmhbot-token", value);
  if ($("remember").checked) localStorage.setItem("ubmhbot-token", value);
  $("token").value = "";
  say("令牌已保存。");
};
$("cleartoken").onclick = () => {
  sessionStorage.removeItem("ubmhbot-token");
  localStorage.removeItem("ubmhbot-token");
  say("令牌已删除。");
};
$("scan").onclick = () => submit({ action: "scan", days: Number($("days").value) || 180, items: [], users: [] }, null);
$("loadconfig").onclick = guard(loadConfig);
$("saveconfig").onclick = guard(saveConfig);

(async () => {
  if (demo) return show(demo);
  try {
    const res = await fetch(`index.json?t=${Date.now()}`, { cache: "no-store" });
    if (!res.ok) throw new Error();
    show(await res.json());
  } catch {
    say("没有数据，先在 Actions 里运行一次机器人。");
  }
})();
