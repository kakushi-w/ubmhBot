import { createServer } from "node:http";

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export class FakeWikidot {
  users = new Map();
  threads = new Map();
  posts = new Map();
  pages = new Map();
  members = new Set();
  blocked = new Set();
  writes = [];
  failEvents = new Set();
  nextId = 1000;

  user(id, name, deleted = false) {
    this.users.set(id, { id, name, deleted });
    return id;
  }
  thread(userId, title, text, time, categoryId = 1) {
    const id = this.nextId++;
    this.threads.set(id, { id, userId, title, categoryId, time, locked: false });
    this.post(id, userId, text, time, null, title);
    return id;
  }
  post(threadId, userId, source, time, parentId = null, title = "") {
    const id = this.nextId++;
    this.posts.set(id, { id, threadId, userId, source, html: `<p>${esc(source)}</p>`, time, parentId, title, rev: 1 });
    return id;
  }
  page(name, userId, time, tags = ["原创"], source = "这是一段足够长的正常页面内容") {
    const id = this.nextId++;
    this.pages.set(id, { id, name, tags, source, revs: [{ id: this.nextId++, no: 0, userId, time }] });
    return id;
  }
  edit(pageId, userId, time, source) {
    const page = this.pages.get(pageId);
    page.source = source;
    page.revs.push({ id: this.nextId++, no: page.revs.length, userId, time });
  }

  u(id) {
    const user = this.users.get(id);
    return user.deleted
      ? `<span class="printuser deleted" data-id="${id}"><img alt=""/>(account deleted)</span>`
      : `<span class="printuser avatarhover"><a onclick="WIKIDOT.page.listeners.userInfo(${id}); return false;"><img alt="${user.name}"/></a><a onclick="WIKIDOT.page.listeners.userInfo(${id}); return false;">${user.name}</a></span>`;
  }
  t(time) {
    return `<span class="odate time_${time} format_x">x</span>`;
  }
  postHtml(post, recent) {
    const thread = this.threads.get(post.threadId);
    const where = recent && thread.page
      ? `<br/><a href="/forum/c-${thread.categoryId}/">c</a> <a href="/${thread.page}/comments/show">${esc(thread.title)}</a>`
      : recent
      ? `<br/><a href="/forum/c-${thread.categoryId}/">c</a> <a href="/forum/t-${thread.id}/">${esc(thread.title)}</a>`
      : "";
    return `<div class="post" id="post-${post.id}"><div class="long"><div class="head"><div class="title" id="post-title-${post.id}">${esc(post.title)}</div><div class="info">${this.u(post.userId)} ${this.t(post.time)}${where}</div></div><div class="content" id="post-content-${post.id}">${post.html}</div></div></div>`;
  }
  tree(threadId, parentId) {
    return [...this.posts.values()]
      .filter((p) => p.threadId === threadId && p.parentId === parentId)
      .map((p) => `<div class="post-container">${this.postHtml(p)}${this.tree(threadId, p.id)}</div>`)
      .join("");
  }

  module(q) {
    const page = Number(q.page ?? q.p ?? q.pageNo ?? 1);
    switch (q.moduleName) {
      case "forum/ForumStartModule":
        return `<a href="/forum/c-1/">闲聊</a><a href="/forum/c-2/">公告</a><a href="/forum/c-6934876/">回收</a>`;
      case "forum/ForumRecentPostsListModule":
        return [...this.posts.values()].sort((a, b) => b.time - a.time || b.id - a.id)
          .slice((page - 1) * 20, page * 20).map((p) => this.postHtml(p, true)).join("");
      case "forum/ForumViewCategoryModule": {
        const all = [...this.threads.values()].filter((t) => t.categoryId === Number(q.c)).sort((a, b) => b.time - a.time);
        const total = Math.max(1, Math.ceil(all.length / 20));
        return `<div class="pager"><span class="pager-no">page ${page} of ${total}</span></div><table>${all.slice((page - 1) * 20, page * 20).map((t) =>
          `<tr><td class="name"><div class="title"><a href="/forum/t-${t.id}/">${esc(t.title)}</a></div></td><td class="started">${this.u(t.userId)}${this.t(t.time)}</td><td class="posts">${[...this.posts.values()].filter((p) => p.threadId === t.id).length}</td><td class="last"></td></tr>`).join("")}</table>`;
      }
      case "forum/ForumViewThreadPostsModule":
        return `\n${this.tree(Number(q.t), null)}\n`;
      case "forum/sub/ForumEditPostFormModule": {
        const p = this.posts.get(Number(q.postId));
        if (!p) return { status: "no_post" };
        return `<form><input name="currentRevisionId" value="${p.rev}"/><input name="title" value="${esc(p.title)}"/><textarea name="source">${esc(p.source)}</textarea></form>`;
      }
      case "changes/SiteChangesListModule": {
        const rows = [...this.pages.values()].flatMap((p) => p.revs.map((r) => ({ p, r }))).sort((a, b) => b.r.time - a.r.time);
        return rows.slice((page - 1) * 200, page * 200).map(({ p, r }) =>
          `<div class="changes-list-item"><table><tr><td class="title"><a href="/${p.name}">t</a></td><td class="flags"><span class="spantip">${r.no === 0 ? "N" : "S"}</span></td><td class="mod-date">${this.t(r.time)}</td><td class="mod-by">${this.u(r.userId)}</td></tr></table></div>`).join("");
      }
      case "forum/ForumViewThreadModule":
        return `<div class="forum-breadcrumbs"><a href="/forum/start">F</a><a href="/forum/c-${this.threads.get(Number(q.t))?.categoryId}/">c</a></div>`;
      case "list/ListPagesModule":
        if (q.module_body.includes("created_by_linked")) {
          return `<table>${[...this.pages.values()].map((p) => `<tr><td>${p.name}|${this.t(p.revs[0].time)}|${this.u(p.revs[0].userId)}|${p.tags.join(" ")}|标题|竖线</td></tr>`).join("")}</table>`;
        }
        return `<table>${[...this.pages.values()].map((p) => `<tr><td>${p.name}|${p.tags.join(" ")}</td></tr>`).join("")}</table>`;
      case "history/PageRevisionListModule":
        return `<table>${this.pages.get(Number(q.page_id)).revs.map((r) => `<tr id="revision-row-${r.id}"><td>${r.no}.</td><td>${this.u(r.userId)}</td></tr>`).join("")}</table>`;
      case "edit/PageEditModule": {
        const target = this.pages.get(Number(q.page_id));
        if (target.editing) return { status: "ok", locked: true, body: "locked" };
        target.lock = "L1";
        return { status: "ok", lock_id: "L1", lock_secret: "S", page_revision_id: "1", body: "form" };
      }
      case "viewsource/ViewSourceModule":
        return `<h1>源代码</h1><div class="page-source">${esc(this.pages.get(Number(q.page_id)).source).replace(/\n/g, "<br />")}</div>`;
    }
    return "";
  }

  event(q) {
    this.writes.push(q);
    if (this.failEvents.has(q.event)) return { status: "no_permission", message: "x" };
    const now = Math.floor(Date.now() / 1000);
    const thread = this.threads.get(Number(q.threadId));
    const post = this.posts.get(Number(q.postId));
    const page = this.pages.get(Number(q.page_id ?? q.pageId));
    switch (q.event) {
      case "savePost":
        return { status: "ok", postId: String(this.post(Number(q.threadId), 999, q.source, now, q.parentId ? Number(q.parentId) : null, q.title)) };
      case "moveThread":
        if (!thread) return { status: "no_thread" };
        thread.categoryId = Number(q.categoryId);
        return { status: "ok" };
      case "saveBlock":
        thread.locked = Boolean(q.block);
        return { status: "ok" };
      case "saveThreadMeta":
        thread.title = q.title;
        return { status: "ok" };
      case "deletePost": {
        if (!post) return { status: "no_post" };
        const drop = (id) => {
          for (const p of [...this.posts.values()]) if (p.parentId === id) drop(p.id);
          this.posts.delete(id);
        };
        drop(post.id);
        return { status: "ok" };
      }
      case "saveEditPost":
        if (!post || String(post.rev) !== q.currentRevisionId) return { status: "no_post" };
        Object.assign(post, { source: q.source, title: q.title, rev: post.rev + 1, html: `<p>${esc(q.source.replace(/\[!--[\s\S]*?--\]/g, ""))}</p>` });
        return { status: "ok" };
      case "createPageDiscussionThread": {
        const id = this.nextId++;
        this.threads.set(id, { id, userId: 999, title: page.name, categoryId: 1, time: now, page: page.name });
        return { status: "ok", thread_id: String(id) };
      }
      case "removePageEditLock":
        delete page.lock;
        return { status: "ok" };
      case "savePage":
        if (q.mode !== "append" || page.lock !== q.lock_id) return { status: "ok", noLockError: "other_locks" };
        delete page.lock;
        page.source = `${page.source}\n\n${q.source}`;
        if (this.clearsTitle) page.title = "坏掉的标题";
        page.revs.push({ id: this.nextId++, no: page.revs.length, userId: 999, time: now });
        return { status: "ok" };
      case "renamePage":
        if ([...this.pages.values()].some((p) => p.name === q.new_name)) return { status: "page_exists" };
        page.name = q.new_name;
        return { status: "ok" };
      case "deletePage":
        this.pages.delete(page.id);
        return { status: "ok" };
      case "revert":
        page.source = `reverted:${q.revisionId}`;
        page.revs.push({ id: this.nextId++, no: page.revs.length, userId: 999, time: now });
        return { status: "ok" };
      case "blockUser":
        if (this.members.has(q.userId)) return { status: "user_member" };
        this.blocked.add(q.userId);
        return { status: "ok" };
      case "removeMember":
        this.members.delete(q.user_id);
        if (q.ban) this.blocked.add(q.user_id);
        return { status: "ok" };
      case "deleteBlock":
        this.blocked.delete(q.userId);
        return { status: "ok" };
    }
    return null;
  }

  async listen() {
    this.server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const path = decodeURIComponent(req.url);
      if (path === "/ajax-module-connector.php") {
        const q = Object.fromEntries(new URLSearchParams(body));
        const out = q.action ? this.event(q) : this.module(q);
        if (out === null) return void res.writeHead(500).end();
        return void res.end(JSON.stringify(typeof out === "string" ? { status: "ok", body: `\n${out}` } : out));
      }
      const feed = path.match(/^\/feed\/forum\/t-(\d+)\.xml$/);
      if (feed) {
        const items = [...this.posts.values()].filter((p) => p.threadId === Number(feed[1])).map((p) =>
          `<item><guid>http://x/forum/t-${p.threadId}#post-${p.id}</guid><pubDate>${new Date(p.time * 1000).toUTCString()}</pubDate></item>`);
        return void res.end(`<rss><channel>${items.join("")}</channel></rss>`);
      }
      const name = path.slice(1).replace(/\/noredirect\/true(\/comments\/show)?$/, "");
      const page = [...this.pages.values()].find((p) => p.name === name);
      if (!page) return void res.writeHead(404).end();
      res.end(`<script>WIKIREQUEST.info.pageId = ${page.id};</script><div id="page-title">${esc(page.title ?? page.name)}</div><div id="page-content"><p>${esc(page.source)}</p></div><a href="/forum/t-7/other">正文里的链接</a><div id="page-info"></div><a href="${((t) => (t ? `/forum/t-${t.id}/x` : "javascript:;"))([...this.threads.values()].find((t) => t.page === name))}" id="discuss-button">讨论</a>`);
    });
    await new Promise((done) => this.server.listen(0, "127.0.0.1", done));
    return `http://127.0.0.1:${this.server.address().port}`;
  }
}
