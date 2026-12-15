import { Widget, wrapIndex } from './widgets.js';
import { partsToText } from './state/events.js';
import { truncate } from './text.js';
import { T } from './theme.js';
import { keyBindings } from './config.js';
import { bindingMatchFor, SIDEBAR_BINDING_ORDER } from './keybindings.js';

// ---- SidebarTree: web-style workspace(folder) → session(file) tree, collapsible ----

export class SidebarTree extends Widget {
  constructor(app) {
    super({ x: 0, y: 0, w: 30, h: app.screen.h - 1 });
    this.app = app;
    this.groups = [];          // [{ kind:'group', key, title, path, workspaceId, collapsed, sessions: [...] }]
    this.rows = [];            // flattened rows: { kind:'group'|'session', group?, session? }
    this.scrollY = 0;
    this.sel = 0;
    this.focused = false;
    this.collapsed = new Set(); // group keys
    this.preview = { open: false, sessionId: null, title: "", lines: [], loading: false, error: null };
    this.previewToken = 0;
  }
  setData(workspaces, sessions, archivedIds, currentSessionId) {
    const archived = new Set(archivedIds ?? []);
    // Blank drafts and durable subagent children are not root navigation rows.
    // Subagents belong in Ctrl+J/Ctrl+A; listing them under 未分组 leaks the
    // implementation's child Sessions into the user's conversation library.
    // Keep the currently-open id visible only for an ordinary root draft.
    const visible = (s) => s.origin !== "subagent" && (!s.blank || s.sessionId === currentSessionId);
    const byId = new Map(sessions.map((s) => [s.sessionId, s]));
    const groups = [];
    const accounted = new Set();
    for (const ws of workspaces) {
      const members = [];
      for (const id of ws.sessionIds ?? []) {
        const s = byId.get(id);
        if (s === undefined || archived.has(id) || !visible(s)) continue;
        accounted.add(id);
        members.push(s);
      }
      groups.push({
        kind: "group", key: `ws:${ws.workspaceId}`, title: ws.title, path: ws.path,
        workspaceId: ws.workspaceId, sessions: members,
      });
    }
    const stray = sessions.filter((s) => !accounted.has(s.sessionId) && !archived.has(s.sessionId) && visible(s));
    if (stray.length > 0) {
      groups.push({ kind: "group", key: "ws:", title: "未分组", path: null, workspaceId: null, sessions: stray });
    }
    // groups default to expanded; explicit collapses persist across refreshes
    const selectedId = this.rows[this.sel]?.session?.sessionId;
    for (const group of groups) this.app.sessionLibrary?.sortPinned(group.sessions);
    this.groups = groups;
    this.#flatten();
    const selected = selectedId && this.rows.findIndex(row => row.session?.sessionId === selectedId);
    if (selected != null && selected >= 0) this.sel = selected;
    this.sel = Math.min(this.sel, Math.max(0, this.rows.length - 1));
    this.scrollY = Math.max(0, Math.min(this.scrollY, this.maxScroll()));
    this.#scrollToSel();
    this.app.redraw();
  }
  #flatten() {
    const rows = [];
    for (const g of this.groups) {
      rows.push({ kind: "group", group: g });
      if (!this.collapsed.has(g.key)) {
        for (const sess of g.sessions) rows.push({ kind: "session", group: g, session: sess });
      }
    }
    this.rows = rows;
  }
  toggle(group) {
    if (this.collapsed.has(group.key)) this.collapsed.delete(group.key);
    else this.collapsed.add(group.key);
    this.#flatten();
    this.sel = Math.min(this.sel, Math.max(0, this.rows.length - 1));
    this.scrollY = Math.max(0, Math.min(this.scrollY, this.maxScroll()));
    this.#scrollToSel();
  }
  collapseAll() { for (const g of this.groups) this.collapsed.add(g.key); this.#flatten(); this.sel = Math.min(this.sel, Math.max(0, this.rows.length - 1)); this.scrollY = Math.max(0, Math.min(this.scrollY, this.maxScroll())); this.#scrollToSel(); }
  expandAll() { this.collapsed.clear(); this.#flatten(); this.sel = Math.min(this.sel, Math.max(0, this.rows.length - 1)); this.scrollY = Math.max(0, Math.min(this.scrollY, this.maxScroll())); this.#scrollToSel(); }
  #rowTitle(sess) {
    return (this.app.sessionLibrary?.badge(sess.sessionId) ?? '') + (sess.projections?.values?.title ?? (sess.blank ? "（空白会话）" : sess.sessionId.slice(0, 8)));
  }
  render(screen) {
    if (this.w < 1 || this.h < 1) return;
    screen.fillRect(this.x, this.y, this.x + this.w - 1, this.y + this.h - 1, " ", { bg: T.BG2 });
    const w = this.w - 1;
    if (!w) return;
    if (this.lastHeight !== this.h) {
      this.scrollY = Math.min(this.scrollY, this.maxScroll());
      if (this.focused && this.h > 2) this.#scrollToSel();
      this.lastHeight = this.h;
    }
    // Header itself becomes the pane-focus badge. When focused, chat/trajectory
    // tabs deliberately relinquish their highlight to this label.
    screen.hline(this.x, this.x + w - 1, this.y, " ", { bg: this.focused ? T.ACCENT : T.PANEL });
    screen.text(this.x, this.y, truncate("▣ 工作区", w), { fg: this.focused ? T.BG : T.ACCENT, attrs: 1 });
    if (this.h < 2) return;
    screen.hline(this.x, this.x + w, this.y + 1, "─", { fg: T.BORDER });
    const listTop = this.y + 2;
    for (let i = 0; i < this.h - 2; i++) {
      const idx = this.scrollY + i;
      const row = this.rows[idx];
      const y = listTop + i;
      if (!row) break;
      const sel = idx === this.sel && this.focused;
      if (sel) screen.hline(this.x, this.x + w - 1, y, " ", { bg: T.MENUSEL });
      if (row.kind === "group") {
        const g = row.group;
        const open = !this.collapsed.has(g.key);
        const hasRun = g.sessions.some((s) => s.running);
        screen.text(this.x, y, truncate(`${open ? "▾" : "▸"} ${g.title} (${g.sessions.length})`, w - 2),
          { fg: sel ? T.SELFG : T.DIM, attrs: sel ? 1 : 0 });
        if (hasRun) screen.text(this.x + w - 1, y, "●", { fg: T.OK });
      } else {
        const s = row.session;
        const badge = s.running ? "●" : s.blank ? "○" : " ";
        if (w > 2) screen.put(this.x + 2, y, badge, { fg: s.running ? T.OK : T.FAINT });
        screen.text(this.x + 4, y, truncate(this.#rowTitle(s), w - 4), { fg: sel ? T.SELFG : T.TXT, attrs: sel ? 1 : 0 });
      }
    }
    // scrollbar (below the 2-row header)
    const listH = this.h - 2;
    if (this.rows.length > listH) {
      const total = Math.max(1, this.rows.length);
      const thumbH = Math.max(1, Math.floor(listH * listH / total));
      const thumbY = Math.floor((listH - 2) * this.scrollY / Math.max(1, this.rows.length - listH));
      for (let i = 0; i < listH; i++) {
        const inThumb = i >= 1 + thumbY && i < 1 + thumbY + thumbH;
        const inTrack = i >= 1 && i < listH - 1;
        screen.put(this.x + this.w - 1, this.y + 2 + i, inThumb ? "█" : inTrack ? "░" : " ", { fg: inThumb ? T.SCROLLTHUMB : T.SCROLLTRACK });
      }
    }
  }
  maxScroll() { return Math.max(0, this.rows.length - Math.max(1, this.h - 2)); }
  scroll(dy) { this.scrollY = Math.max(0, Math.min(this.maxScroll(), this.scrollY + dy)); }
  #scrollToSel() {
    const visible = Math.max(1, this.h - 2);
    if (this.sel < this.scrollY) this.scrollY = this.sel;
    else if (this.sel >= this.scrollY + visible) this.scrollY = this.sel - visible + 1;
  }
  move(delta) {
    if (this.rows.length === 0) return false;
    const next = wrapIndex(this.sel + delta, this.rows.length);
    this.sel = next;
    this.#scrollToSel();
    return true;
  }
  currentRow() { return this.rows[this.sel] ?? null; }
  #menuFor(row) {
    if (!row) return [
      { label: "新建工作区…", action: () => this.app.addWorkspace() },
      { label: "新建会话", action: () => this.app.newSessionIn(null) },
    ];
    if (row.kind === "session") return null;
    const items = [
      { label: "新建会话", action: () => this.app.newSessionIn(row.group) },
      { label: "新建工作区…", action: () => this.app.addWorkspace() },
      { label: "折叠全部", action: () => { this.collapseAll(); this.app.redraw(); } },
      { label: "展开全部", action: () => { this.expandAll(); this.app.redraw(); } },
    ];
    if (row.group.workspaceId) {
      items.push({ label: "重命名工作区", action: () => this.app.renameWorkspace(row.group) });
      items.push({ label: "删除工作区…", action: () => this.app.deleteWorkspace(row.group) });
    }
    return items;
  }
  openCurrentMenu() {
    const row = this.currentRow();
    const ev = { x: this.x + 2, y: this.y + 2 + Math.max(0, this.sel - this.scrollY) };
    if (row?.kind === "session") this.app.sessionMenu({ data: row.session }, ev);
    else this.app.openMenu(this.#menuFor(row), ev);
    return true;
  }
  onMouse(ev) {
    if (ev.kind === "wheel-up") { this.scroll(-3); return true; }
    if (ev.kind === "wheel-down") { this.scroll(3); return true; }
    if (!this.inside(ev.x, ev.y) || ev.x === this.x + this.w - 1) return false;
    // Header coordinates must never resolve to sessions scrolled above the viewport.
    const idx = ev.y < this.y + 2 ? -1 : this.scrollY + ev.y - this.y - 2;
    const row = this.rows[idx];
    if (ev.kind === "press" && ev.button === 0) {
      if (!row) return false;
      this.sel = idx;
      if (row.kind === "group") {
        this.toggle(row.group);
        this.app.redraw();
      } else {
        this.app.openSession(row.session.sessionId);
      }
      return true;
    }
    if (ev.kind === "press" && ev.button === 2) {
      if (!row) { this.app.openMenu(this.#menuFor(null), ev); return true; }
      this.sel = idx;
      if (row.kind === "session") this.app.sessionMenu({ data: row.session }, ev);
      else this.app.openMenu(this.#menuFor(row), ev);
      return true;
    }
    return false;
  }
  /** Attached preview card (not a modal): p toggles it (Tab switched to the
   *  window toggle); it never steals focus — ↑/↓ still moves the tree and the
   *  card follows the selection. */
  #togglePreview() {
    const row = this.currentRow();
    if (!row || row.kind !== "session") return;
    if (this.preview.open && this.preview.sessionId === row.session.sessionId) {
      this.preview.open = false;
      this.app.redraw();
      return;
    }
    this.preview.open = true;
    void this.#refreshPreview(row.session, true);
  }
  /** Load the preview for a session (token-guarded, throttled at 250ms). */
  async #refreshPreview(session, force = false) {
    const app = this.app;
    const token = ++this.previewToken;
    this.preview.sessionId = session.sessionId;
    this.preview.title = session.title ?? session.sessionId.slice(0, 8);
    this.preview.loading = true;
    this.preview.error = null;
    this.preview.lines = [];
    app.redraw();
    try {
      const res = await app.api.call("session.history", { sessionId: session.sessionId, maxMessages: 12 });
      if (token !== this.previewToken) return; // stale
      const lines = [];
      for (const item of (res?.events ?? [])) {
        const ev = item?.event ?? item;
        const event = ev?.event ?? ev;
        const type = event?.type ?? ev?.type;
        const data = event?.data ?? ev?.data ?? {};
        if (type === "user/message") {
          const d = data.message ?? data;
          const text = (partsToText(data.content ?? d.content ?? []) ?? "").replace(/\s+/g, " ").trim();
          lines.push(["你", truncate(text || data.id || "（无文本）", 28)]);
        } else if (type === "assistant/message") {
          const d = data.message ?? data;
          const text = (partsToText(d.content ?? []) ?? "").replace(/\s+/g, " ").trim();
          lines.push(["AI", truncate(text || "（无文本）", 28)]);
        } else if (type === "tool/call") {
          const name = (data.call ?? data).name ?? data.name ?? "tool";
          lines.push(["⚙", truncate(String(name), 28)]);
        }
      }
      this.preview.lines = lines;
    } catch (e) {
      if (token === this.previewToken) this.preview.error = e.message;
    }
    if (token === this.previewToken) { this.preview.loading = false; app.redraw(); }
  }

  onKey(ev) {
    if (ev.type !== "key") return false;
    const key = ev.name === 'char' && !ev.ctrl && !ev.alt ? ev.key : null;
    const top = this.pendingG && key === 'g';
    this.pendingG = key === 'g' && !ev.shift && !top;
    if (this.pendingG) return true;
    if (key === 'g') ev = { ...ev, name: ev.shift ? 'end' : 'home' };
    else if (['h','j','k','l'].includes(key)) ev = { ...ev, name: ({h:'left',j:'down',k:'up',l:'right'})[key] };
    switch (ev.name) {
      case "up":
        if (this.move(-1)) { if (this.preview.open) { const r = this.currentRow(); if (r?.kind === "session") void this.#refreshPreview(r.session); } return true; }
        return false;
      case "down":
        if (this.move(1)) { if (this.preview.open) { const r = this.currentRow(); if (r?.kind === "session") void this.#refreshPreview(r.session); } return true; }
        return false;
      case "pgup": this.scroll(-this.h); return true;
      case "pgdn": this.scroll(this.h); return true;
      case "home": this.sel = 0; this.#scrollToSel(); return true;
      case "end": this.sel = Math.max(0, this.rows.length - 1); this.#scrollToSel(); return true;
      case "enter": {
        const row = this.currentRow();
        if (!row) return false;
        if (row.kind === "group") { this.toggle(row.group); this.app.redraw(); }
        else { this.preview.open = false; this.app.openSession(row.session.sessionId); } // pane focus intentionally stays here
        return true;
      }
      case "left": {
        if (ev.ctrl) return false;
        const row = this.currentRow();
        if (row?.kind === "group" && !this.collapsed.has(row.group.key)) { this.toggle(row.group); this.app.redraw(); return true; }
        if (row?.kind === "session") { this.sel = this.rows.findLastIndex((r, i) => i <= this.sel && r.kind === "group"); this.#scrollToSel(); return true; }
        return false;
      }
      case "right": {
        if (ev.ctrl) return false;
        const row = this.currentRow();
        if (row?.kind === "group" && this.collapsed.has(row.group.key)) { this.toggle(row.group); this.app.redraw(); return true; }
        if (row?.kind === "group") { this.sel = Math.min(this.rows.length - 1, this.sel + 1); this.#scrollToSel(); return true; }
        return false;
      }
      case "char":
        if (ev.ctrl && ev.key === "r") return this.openCurrentMenu();
        if (ev.ctrl) return false;
        // p (no ctrl): toggle the attached preview card (Tab now switches the
        // focused window at the App layer, so the preview trigger moved here).
        if (ev.key === "p") {
          const row = this.currentRow();
          if (row?.kind === "session") { this.#togglePreview(); return true; }
          return false;
        }
        {
          const sbHit = bindingMatchFor(ev, keyBindings(), false, SIDEBAR_BINDING_ORDER);
          if (sbHit?.id === "insert") { this.app.focus(this.app.chat.input); this.app.redraw(); return true; }
          if (sbHit?.id === "newSession") { const r = this.currentRow(); if (r?.kind === "group") this.app.newSessionIn(r.group); else this.app.newSession(); return true; }
        }
        if (ev.key === " ") {
          const row = this.currentRow();
          if (row?.kind === "group") { this.toggle(row.group); this.app.redraw(); return true; }
          if (row?.kind === "session") {
            const groupIndex = this.rows.findLastIndex((candidate, index) => index <= this.sel && candidate.kind === "group");
            this.toggle(row.group); this.sel = Math.max(0, groupIndex); this.#scrollToSel(); this.app.redraw(); return true;
          }
          return false;
        }
        if (!ev.ctrl && (ev.key === "[" || ev.key === "]")) {
          const r = this.currentRow();
          if (r?.kind === "session") { this.app.moveSession(r.session, ev.key === "[" ? -1 : 1); return true; }
          return false;
        }
        return false;
    }
    return false;
  }
}
