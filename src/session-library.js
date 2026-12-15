// Local annotations never modify Host titles or workspace order. Only a
// confirmed archive changes Host state; browsing needs no history requests.
import { createHash } from "node:crypto";
import { loadLocalState, saveLocalState, privacySettings } from "./config.js";
import { fuzzyScore } from "./panels.js";
import { fmtDateTime, truncate } from "./text.js";
import { T } from "./theme.js";
import { Input, Widget, wrapIndex } from "./widgets.js";

const EMPTY = Object.freeze({ pinned: false, starred: false, tags: Object.freeze([]) });
const RECENT_LIMIT = 100;
const STATUS = ["全部状态", "运行中", "空闲"];
const clean = text => String(text ?? "").replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ");
const tagsOf = text => [...new Set(clean(text).split(/[\s,，#]+/).filter(Boolean))];
const titleOf = s => clean(s.projections?.values?.title || s.title || (s.blank ? "（空白会话）" : s.sessionId.slice(0, 8)));

function decode(saved) {
  const items = new Map();
  for (const [id, item] of Object.entries(saved?.items ?? {})) {
    const tags = Array.isArray(item?.tags) ? tagsOf(item.tags.filter(t => typeof t === "string").join(" ")) : [];
    items.set(id, { pinned: item?.pinned === true, starred: item?.starred === true, tags });
  }
  const recent = Array.isArray(saved?.recent) ? saved.recent.filter(id => typeof id === "string") : [];
  return { items, recent: [...new Set(recent)].slice(0, RECENT_LIMIT) };
}

function visibleSessions(app) {
  const archived = new Set(app.archivedSessionIds);
  return app.sessions.filter(s => s.origin !== "subagent" && !archived.has(s.sessionId)
    && (!s.blank || s.sessionId === app.currentSession));
}

export class SessionLibraryState {
  constructor(app) { this.app = app; }

  // Resolve the Host lazily: launchTui can supply its URL after constructing App.
  // A privacy transition discards the previous cache, so private edits can
  // never leak into a later write after incognito is turned off.
  snapshot() {
    const { app } = this;
    const host = app.localHost ? "local" : String(app.api.base);
    const incognito = privacySettings().incognito;
    if (this.data?.host === host && this.data.incognito === incognito) return this.data;
    const key = createHash("sha256").update(host).digest("hex");
    const saved = incognito ? null : loadLocalState("sessions", key, null);
    return this.data = { host, key, incognito, ...decode(saved) };
  }

  // Merge only the changed field under the storage lock. Two terminals can
  // independently tag and pin a conversation without clobbering each other.
  #save(data, change) {
    change(data);
    if (data.incognito) return;
    const ok = saveLocalState("sessions", data.key, saved => {
      const disk = decode(saved);
      change(disk);
      return { items: Object.fromEntries(disk.items), recent: disk.recent };
    });
    if (!ok) {
      this.app.toast("会话库未能写入本地，变更仅在本次运行有效");
    }
  }

  visit(id) {
    const data = this.snapshot();
    if (!id || data.recent[0] === id) return;
    this.#save(data, target => {
      target.recent = [id, ...target.recent.filter(i => i !== id)].slice(0, RECENT_LIMIT);
    });
  }

  switchPrevious() {
    const ids = new Set(visibleSessions(this.app).map(s => s.sessionId));
    const previous = this.snapshot().recent.find(id => id !== this.app.currentSession && ids.has(id));
    if (!previous) return this.app.toast("没有可切换的上个会话");
    if (this.app.overlay instanceof SessionLibrary) this.app.closeOverlay();
    return this.app.openSession(previous);
  }

  get(id) { return this.snapshot().items.get(id) ?? EMPTY; }
  badge(id) {
    // Sidebar.setData calls sortPinned before drawing. Don't read settings
    // from disk again for every visible row on every frame.
    const { pinned, starred } = (this.data ?? this.snapshot()).items.get(id) ?? EMPTY;
    const marks = (pinned ? "↑" : "") + (starred ? "★" : "");
    return marks ? marks + " " : "";
  }
  sortPinned(sessions) {
    const { items } = this.snapshot();
    const rank = s => items.get(s.sessionId)?.pinned ? 1 : 0;
    return sessions.sort((a, b) => rank(b) - rank(a));
  }

  #update(id, patch) {
    this.#save(this.snapshot(), ({ items }) => {
      const next = { ...EMPTY, ...items.get(id), ...patch };
      if (next.pinned || next.starred || next.tags.length) items.set(id, next);
      else items.delete(id);
    });
    const { sidebar, workspaceItems = [], sessions, archivedSessionIds, currentSession } = this.app;
    sidebar?.setData(workspaceItems, sessions, archivedSessionIds, currentSession);
  }
  togglePin(id) { this.#update(id, { pinned: !this.get(id).pinned }); }
  toggleStar(id) { this.#update(id, { starred: !this.get(id).starred }); }
  setTags(id, text) { this.#update(id, { tags: tagsOf(text) }); }
}

const HELP = [
  "j/k 或 ↑↓ 移动 · gg/G 首尾 · Ctrl+u/d 半页 · Enter 打开 · - 上个会话",
  "/ 标题模糊搜索 · w 当前工作区 · s 全部/运行中/空闲 · r 最近访问",
  "p 置顶 · f 收藏 · F 仅收藏 · t 编辑标签 · # 筛标签 · c 重置筛选",
  "Space 勾选 · x 清空勾选 · a 核对归档清单 · y 确认 · 其他键取消",
  "勾选跨筛选保留；归档只隐藏会话，不删除日志。",
];

export class SessionLibrary extends Widget {
  constructor(app) {
    super({ w: app.screen.w, h: app.screen.h });
    this.app = app;
    this.state = app.sessionLibrary;
    this.marked = new Set();
    this.sel = this.scroll = 0;
    this.#reset();
  }
  #reset() {
    this.query = this.tag = "";
    this.status = 0;
    this.workspace = this.favorites = this.recent = false;
    this.#select(0);
  }
  #select(index, rows = []) {
    this.sel = Math.max(0, index);
    this.selectedId = rows[this.sel]?.id;
  }

  rows() {
    const { app } = this;
    const { items, recent } = this.state.snapshot();
    const order = new Map(recent.map((id, index) => [id, index]));
    const groups = new Map();
    for (const ws of app.workspaceItems ?? []) for (const id of ws.sessionIds ?? []) groups.set(id, ws);
    const current = groups.get(app.currentSession);
    const cwd = app.sessions.find(s => s.sessionId === app.currentSession)?.cwd ?? app.launchCwd;
    const rows = [];
    for (const session of visibleSessions(app)) {
      const id = session.sessionId, ws = groups.get(id), meta = items.get(id) ?? EMPTY;
      if (this.workspace && (current ? ws !== current : (ws?.path ?? session.cwd) !== cwd)) continue;
      if (this.status && Boolean(session.running) !== (this.status === 1)) continue;
      if (this.favorites && !meta.starred || this.recent && !order.has(id)) continue;
      if (this.tag && !meta.tags.some(t => t.toLowerCase().includes(this.tag.toLowerCase()))) continue;
      const title = titleOf(session);
      const score = this.query ? fuzzyScore(this.query, title) : 1;
      if (score > 0) rows.push({ id, title, session, meta, score, workspace: clean(ws?.title || session.cwd || "未分组") });
    }
    // Host refreshes, including status changes, must not move the cursor to a
    // different session just before a keystroke or while editing its tags.
    rows.sort((a, b) => this.recent ? order.get(a.id) - order.get(b.id)
      : b.score - a.score || b.meta.pinned - a.meta.pinned);
    const found = rows.findIndex(row => row.id === this.selectedId);
    this.#select(found < 0 ? Math.min(this.sel, rows.length - 1) : found, rows);
    return rows;
  }

  #startEdit(field, row) {
    const input = new Input({ x: 1, y: 1, h: 1, fg: T.TXT, bg: T.PANEL,
      prompt: { query: "/ 标题: ", tag: "# 筛标签: ", tags: "标签: " }[field] });
    const original = field === "tags" ? row.meta.tags.join(" ") : this[field];
    input.setValue(original);
    this.edit = { input, field, original, id: row?.id };
  }

  #editKey(ev) {
    const { input, field, original, id } = this.edit;
    if (ev.name === "enter" || ev.name === "escape") {
      if (field === "tags") {
        if (ev.name === "enter") this.state.setTags(id, input.value);
      } else this[field] = ev.name === "enter" ? this[field].trim() : original;
      this.edit = null;
      return;
    }
    if (ev.type === "paste" || ev.type === "text" || ev.name === "char" && !ev.ctrl && !ev.alt) {
      input.insert(clean(ev.text ?? ev.key).slice(0, Math.max(0, 1024 - input.value.length)));
    } else if (ev.name !== "tab") input.onKey(ev);
    if (field !== "tags") {
      this[field] = field === "tag" ? input.value.replace(/^#/, "") : input.value;
      this.#select(0);
    }
  }

  #confirmArchive() {
    const rows = visibleSessions(this.app).filter(s => this.marked.has(s.sessionId));
    if (!rows.length) return this.app.toast("请先用 Space 勾选要归档的会话");
    this.confirm = rows.map(s => ({ id: s.sessionId, title: titleOf(s) }));
  }

  async #archive(targets) {
    this.busy = true;
    const done = [], failed = [];
    // Freeze ids at confirmation. Never retry a failed mutation automatically.
    for (const { id } of targets) {
      try {
        await this.app.api.call("workspace.archiveSession", { sessionId: id });
        done.push(id);
        this.marked.delete(id);
      } catch (error) { failed.push(clean(error?.message ?? error)); }
    }
    const app = this.app;
    app.archivedSessionIds = [...new Set([...(app.archivedSessionIds ?? []), ...done])];
    app.sidebar?.setData(app.workspaceItems ?? [], app.sessions, app.archivedSessionIds, app.currentSession);
    let result = `已归档 ${done.length} 个会话` + (failed.length ? ` · 失败 ${failed.length} 个：${failed[0]}` : "");
    try { await app.refreshSessions(); }
    catch { result += " · 列表刷新失败"; }
    finally { this.busy = false; }
    app.toast(result);
    app.redraw();
  }

  onKey(ev) {
    if (this.busy) return true;
    if (this.edit) { this.#editKey(ev); return true; }
    if (ev.type === "paste" || ev.alt) return true;
    const raw = ev.text ?? ev.key;
    const key = ev.type === "text" ? raw : ev.name !== "char" ? ev.name
      : ev.ctrl ? `ctrl-${ev.key}` : ev.shift ? raw?.toUpperCase() : raw;
    if (this.help) { this.help = false; return true; }
    if (this.confirm) {
      const targets = this.confirm;
      this.confirm = null;
      if (key === "y") void this.#archive(targets);
      return true;
    }
    const rows = this.rows(), row = rows[this.sel];
    const gg = key === "gg" || key === "g" && this.g;
    this.g = key === "g" && !gg;
    const page = Math.max(1, this.page ?? this.h - 6);
    if (key === "escape" || key === "q") this.app.closeOverlay();
    else if (key === "?") this.help = true;
    else if (key === "-") void this.state.switchPrevious();
    else if (key === "/" || key === "#") this.#startEdit(key === "/" ? "query" : "tag", row);
    else if (key === "w") this.workspace = !this.workspace;
    else if (key === "s") this.status = (this.status + 1) % STATUS.length;
    else if (key === "F") this.favorites = !this.favorites;
    else if (key === "r") this.recent = !this.recent;
    else if (key === "c") this.#reset();
    else if (key === "x") this.marked.clear();
    else if (key === "a") this.#confirmArchive();
    else if (!row) return true;
    else if (gg || key === "home") this.#select(0, rows);
    else if (key === "G" || key === "end") this.#select(rows.length - 1, rows);
    else if (key === "k" || key === "up") this.#select(wrapIndex(this.sel - 1, rows.length), rows);
    else if (key === "j" || key === "down") this.#select(wrapIndex(this.sel + 1, rows.length), rows);
    else if (key === "pgup" || key === "ctrl-u") this.#select(this.sel - (ev.ctrl ? Math.ceil(page / 2) : page), rows);
    else if (key === "pgdn" || key === "ctrl-d") this.#select(Math.min(rows.length - 1, this.sel + (ev.ctrl ? Math.ceil(page / 2) : page)), rows);
    else if (key === "p") this.state.togglePin(row.id);
    else if (key === "f") this.state.toggleStar(row.id);
    else if (key === "t") this.#startEdit("tags", row);
    else if (key === " ") { if (!this.marked.delete(row.id)) this.marked.add(row.id); }
    else if (key === "enter") {
      this.app.closeOverlay();
      if (this.app.currentSession !== row.id) void this.app.openSession(row.id);
    }
    return true;
  }

  onMouse(ev) {
    if (this.edit || this.busy || this.confirm || this.help) return true;
    if (ev.kind === "wheel-up" || ev.kind === "wheel-down") return this.onKey({ name: ev.kind === "wheel-up" ? "up" : "down" });
    if (ev.kind === "press" && ev.button === 0 && ev.y >= 3 && ev.y < 3 + this.page) {
      const rows = this.rows(), index = this.scroll + ev.y - 3;
      if (rows[index]) {
        this.#select(index, rows);
        if (ev.x >= 1 && ev.x <= 3) this.onKey({ type: "text", text: " " });
      }
    }
    return true;
  }

  render(screen) {
    const w = this.w = screen.w, h = this.h = screen.h;
    const line = (y, text, fg = T.TXT, bg = T.BG2) => {
      screen.hline(0, w - 1, y, " ", { bg });
      screen.text(1, y, truncate(text, w - 2), { fg, bg });
    };
    screen.fillRect(0, 0, w - 1, h - 1, " ", { bg: T.BG2 });
    if (this.help || this.confirm || this.busy) {
      const title = this.help ? "会话库 · 快捷键" : this.busy ? "正在归档…" : `确认归档 ${this.confirm.length} 个会话？（日志保留）`;
      line(0, title, this.help ? T.ACCENT : T.WARN, T.PANEL);
      const labels = this.help ? HELP : this.confirm?.map(row => `${row.id.slice(0, 8)}  ${row.title}`) ?? [];
      labels.slice(0, Math.max(0, h - 2)).forEach((label, i) => line(i + 1, label));
      if (this.confirm && labels.length > h - 2) line(h - 2, `…另有 ${labels.length - h + 3} 个会话`, T.WARN);
      if (!this.busy) line(h - 1, this.help ? "任意键返回" : "y 确认归档 · 其他键取消", T.ACCENT, T.PANEL);
      return;
    }
    const rows = this.rows();
    line(0, `会话库  ${rows.length ? this.sel + 1 : 0}/${rows.length} · 已选 ${this.marked.size} · ? 帮助 · Esc 关闭`, T.ACCENT, T.PANEL);
    const filters = [this.workspace ? "当前工作区" : "所有工作区", STATUS[this.status], this.favorites && "★ 收藏",
      this.recent && "最近访问", this.tag && `#${this.tag}`, this.query && `/${this.query}`];
    line(1, filters.filter(Boolean).join(" · "), T.HEADING);
    const timeW = w >= 80 ? 14 : 0, wsW = w >= 52 ? Math.min(30, Math.floor(w / 4)) : 0;
    const wsX = w - timeW - wsW, timeX = w - timeW;
    line(2, "[ ] 状态  标题 / 标签", T.DIM, T.PANEL);
    if (wsW) screen.text(wsX, 2, "工作区", { fg: T.DIM });
    if (timeW) screen.text(timeX, 2, "更新时间", { fg: T.DIM });
    this.page = Math.max(1, h - 5);
    this.scroll = Math.max(0, Math.min(this.scroll, rows.length - this.page, this.sel), this.sel - this.page + 1);
    if (!rows.length) line(3, "没有匹配的会话 · c 清除筛选", T.DIM);
    rows.slice(this.scroll, this.scroll + this.page).forEach(({ id, title, session, workspace, meta }, i) => {
      const y = 3 + i, selected = this.scroll + i === this.sel;
      const bg = selected ? T.MENUSEL : T.BG2;
      line(y, `[${this.marked.has(id) ? "x" : " "}] ${session.running ? "●" : "○"} ${id === this.app.currentSession ? "›" : " "}`, session.running ? T.OK : T.DIM, bg);
      const label = this.state.badge(id) + title + meta.tags.map(t => `  #${t}`).join("");
      screen.text(10, y, truncate(label, wsX - 12), { fg: selected ? T.SELFG : T.TXT, bg, attrs: selected ? 1 : 0 });
      if (wsW) screen.text(wsX, y, truncate(workspace, wsW - 2), { fg: T.DIM, bg });
      if (timeW && Number.isFinite(session.updatedAt)) screen.text(timeX, y, fmtDateTime(session.updatedAt), { fg: T.DIM, bg });
    });
    line(h - 2, "/ 搜索 · w 当前工作区 · s 状态 · r 最近 · F 仅收藏 · # 筛标签 · c 重置", T.DIM);
    line(h - 1, "j/k 移动 · Enter 打开 · - 上个 · p 置顶 · f 收藏 · t 标签 · Space 勾选 · a 归档", T.ACCENT, T.PANEL);
    if (this.edit) {
      const { input, field } = this.edit;
      input.w = Math.max(1, w - 2);
      input.render(screen);
      const { x, y } = input.cursorCell;
      if (x < w && y < h) screen.cells[y][x].bg = T.ACCENT;
      line(h - 1, `Enter 应用 · Esc 取消 · Ctrl+u 清空${field === "tags" ? " · 空格或逗号分隔，留空删除" : ""}`, T.ACCENT, T.PANEL);
    }
  }
}
