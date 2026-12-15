// Full-screen Agent tree and monitor. The current chat stays connected;
// observations use passive, bounded history snapshots rather than setSession.
import { Widget, Input, wrapIndex } from "./widgets.js";
import { T } from "./theme.js";
import { fmtClock, graphemes, graphemeWidth, pad, truncate } from "./text.js";
import { address, agentName, clean, duration, readAgentTree } from "./agent-data.js";

const REFRESH_MS = 3000;
const status = row => `${row.running ? "●" : "○"} ${row.status}`;
const tone = row => row.running ? T.OK : row.warning ? T.WARN : T.DIM;
const title = row => row.name && row.label ? `${agentName(row)} · ${clean(row.label)}` : agentName(row);
const column = (s, w) => pad(truncate(s, w), w);

function wrapLog(log, width) {
  const lines = [];
  for (const line of log) {
    let s = "", used = 0;
    for (const g of graphemes(line)) {
      const n = graphemeWidth(g);
      if (used + n > width) { lines.push(s); s = ""; used = 0; }
      s += g; used += n;
    }
    lines.push(s);
  }
  return lines;
}

export class AgentPanel extends Widget {
  constructor(app) {
    super({ w: app.screen.w, h: app.screen.h });
    this.app = app;
    this.generation = 0;
    this.rows = [];
    this.mode = "tree";
    this.marked = new Set();
    this.hits = [];
  }
  relayout(x, y, w, h) { Object.assign(this, { x, y, w, h }); }

  // Closing, re-opening, and switching roots all invalidate pending reads,
  // confirmations, and editor targets. Never replay a write on reconnect.
  dispose() {
    this.generation++;
    clearTimeout(this.refreshTimer);
    this.refreshTimer = this.action = this.parentId = this.selectedId = null;
    this.rows = []; this.hits = []; this.marked.clear();
    this.loading = this.limited = false;
    this.error = this.updated = this.logCache = null;
    this.offset = this.scroll = 0;
  }
  load(parentId = this.app.currentSession, mode = this.mode) {
    this.dispose();
    this.mode = mode === "monitor" ? mode : "tree";
    this.parentId = parentId;
    return this.refresh();
  }
  async refresh() {
    if (this.loading || !this.parentId) return;
    clearTimeout(this.refreshTimer);
    const gen = this.generation;
    const alive = () => gen === this.generation && this.parentId === this.app.currentSession;
    this.loading = true;
    try {
      const { rows, limited } = await readAgentTree(this.app.api, this.parentId, alive);
      if (!alive()) return;
      this.rows = rows; this.limited = limited; this.updated = Date.now(); this.error = null;
      const ids = new Set(rows.map(r => r.id));
      for (const id of this.marked) if (!ids.has(id)) this.marked.delete(id);
      if (!ids.has(this.selectedId)) {
        this.selectedId = (this.mode === "monitor" ? this.cards : rows)[0]?.id;
        this.offset = 0;
        if (this.mode === "detail") this.mode = "tree";
      }
      const action = this.action;
      if (action && !action.busy && !this.#validTarget(action)) {
        this.action = null;
        this.app.toast?.("原目标已变更，操作已取消");
      }
    } catch (e) {
      if (!alive()) return;
      this.error = `目录不可用：${clean(e.message)}`;
      this.rows = []; this.action = null; this.hits = [];
    } finally {
      if (alive()) {
        this.loading = false;
        // Re-arm after completion: one refresh at a time, even on slow hosts.
        this.refreshTimer = setTimeout(() => void this.refresh(), REFRESH_MS);
        this.refreshTimer.unref?.();
        this.app.redraw?.();
      }
    }
  }

  get selected() { return this.rows.find(row => row.id === this.selectedId); }
  get cards() { return this.marked.size ? this.rows.filter(r => this.marked.has(r.id)) : this.rows; }
  get inputMode() { return !!this.action?.input; }
  #validTarget(action) {
    const row = this.selected;
    return this.parentId === this.app.currentSession && row?.id === action.id && row.parentId === action.parentId
      && row.mode === "continuable" && row.kind !== "diagnostic" && (action.input || row.running);
  }
  #begin(interrupt) {
    const row = this.selected;
    if (!row) return;
    const action = { id: row.id, parentId: row.parentId, name: agentName(row), input: interrupt ? null : new Input({ placeholder: "补充指令…" }) };
    if (!this.#validTarget(action)) {
      this.app.toast?.(interrupt ? "只能中断正在运行的可继续子代理" : "该 Agent 只读，不能补充指令");
      return;
    }
    this.action = action;
  }
  async #submit(action) {
    if (action.busy || !this.#validTarget(action)) return;
    const text = action.input?.value;
    if (action.input && !text.trim()) return;
    action.busy = true;
    const row = this.selected;
    try {
      const receipt = action.input ? await this.app.api.call("subagent.prompt", {
        ...address(row), delivery: "steer", content: [{ type: "text", text }],
        clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }) : await this.app.api.call("subagent.interrupt", address(row));
      if (this.action !== action) return;
      if (receipt?.accepted === false) throw new Error("Host 未受理");
      this.action = null;
      this.app.toast?.(`${action.input ? "已提交指令" : "已请求中断"} · ${agentName(row)}`);
      void this.refresh();
    } catch (e) {
      if (this.action !== action) return;
      if (!action.input) this.action = null;
      action.busy = false;
      this.app.toast?.(`${action.input ? "指令" : "中断"}提交失败：${clean(e.message)}`);
    }
    this.app.redraw?.();
  }
  #move(by) {
    if (this.mode === "detail") {
      this.offset = Math.max(0, Math.min(this.maxOffset ?? 0, this.offset - by));
      return;
    }
    const rows = this.mode === "monitor" ? this.cards : this.rows;
    this.selectedId = rows[wrapIndex(rows.indexOf(this.selected) + by, rows.length)]?.id;
  }
  #openDetail() {
    if (!this.selected || this.mode === "detail") return;
    this.back = this.mode; this.mode = "detail"; this.offset = 0;
  }
  #monitor() {
    this.mode = "monitor";
    if (!this.cards.includes(this.selected)) this.selectedId = this.cards[0]?.id;
  }
  onKey(ev) {
    const key = ev.type === "text" ? (ev.text?.length === 1 ? ev.text : null) : ev.type === "key" && !ev.ctrl && !ev.alt
      ? ev.name === "char" ? ev.key ?? ev.text : ev.name : null;
    const action = this.action;
    if (action) {
      if (key === "escape" || (!action.input && key === "n")) this.action = null;
      else if (!action.busy) {
        if (!action.input) { if (key === "y") void this.#submit(action); }
        else if (ev.type === "key" && ev.name === "enter") void this.#submit(action);
        else if (ev.type === "paste" || ev.type === "text") action.input.insert(clean(ev.text));
        else action.input.onKey(ev.name === "char" ? { ...ev, text: ev.text ?? ev.key } : ev);
      }
      return true;
    }
    switch (key) {
      case "q": case "escape":
        if (this.mode === "detail") this.mode = this.back;
        else if (this.mode === "monitor") this.mode = "tree";
        else if (key === "q") this.app.closeFullBuffer?.();
        else return false; // App closes top-level full buffers on unhandled Esc.
        break;
      case "up": case "left": case "k": this.#move(-1); break;
      case "down": case "right": case "j": case "tab": this.#move(1); break;
      case "pgup": case "pgdn": this.#move((key === "pgup" ? -1 : 1) * Math.max(1, this.h - 8)); break;
      case "enter": this.#openDetail(); break;
      case "space": case " ":
        if (this.mode === "tree" && this.selected) {
          if (!this.marked.delete(this.selectedId)) this.marked.add(this.selectedId);
        }
        break;
      case "m": if (this.mode === "monitor") this.mode = "tree"; else this.#monitor(); break;
      case "i": case "x": this.#begin(key === "x"); break;
      case "r": void this.refresh(); break;
    }
    return true;
  }
  onMouse(ev) {
    if (this.action) {
      const input = this.action.input;
      if (input?.inside(ev.x, ev.y) && !this.action.busy) input.onMouse(ev);
    } else if (ev.kind === "wheel-up" || ev.kind === "wheel-down") {
      this.#move(ev.kind === "wheel-up" ? -1 : 1);
    } else if (ev.kind === "press" && ev.button === 0) {
      const hit = this.hits.find(h => ev.x >= h.x && ev.x < h.x + h.w && ev.y >= h.y && ev.y < h.y + h.h);
      if (hit) { this.selectedId = hit.id; this.#openDetail(); }
    }
    return true;
  }

  #tree(screen, top, h) {
    const stride = h > 1 ? 2 : 1, count = Math.max(1, Math.floor(h / stride));
    const index = this.rows.indexOf(this.selected);
    this.scroll = Math.max(0, Math.min(index, Math.max(this.scroll, index - count + 1), this.rows.length - count));
    this.rows.slice(this.scroll, this.scroll + count).forEach((row, i) => {
      const y = top + i * stride, selected = row === this.selected;
      const prefix = "  ".repeat(Math.min(row.depth - 1, 10)) + "└─ " + (this.marked.has(row.id) ? "◆ " : "◇ ");
      this.hits.push({ x: this.x, y, w: this.w, h: stride, id: row.id });
      if (selected) screen.fillRect(this.x, y, this.x + this.w - 1, y + stride - 1, " ", { bg: T.MENUSEL });
      const w = Math.min(48, Math.max(10, Math.floor(this.w * 0.4)));
      const name = column(prefix + title(row), w);
      const stats = `${column(status(row), 12)} ${column(duration(row), 15)} Token ${row.tokens ?? "—"}`;
      screen.text(this.x, y, truncate(`${name} ${stats}`, this.w), { fg: selected ? T.BOLD : tone(row), attrs: selected ? 1 : 0 });
      if (stride === 2) {
        const second = row.warning || `工具 ${row.tool}  ·  最近 ${row.recent}`;
        screen.text(this.x, y + 1, truncate(`     ${second}`, this.w), { fg: row.warning ? T.WARN : T.DIM });
      }
    });
  }
  #card(screen, row, x, top, w, h, detail) {
    const selected = row === this.selected;
    const line = (n, text, fg = T.TXT, attrs = 0) => {
      if (n < h) screen.text(x, top + n, truncate(text, w), { fg, attrs });
    };
    if (!detail) this.hits.push({ x, y: top, w, h, id: row.id });
    if (selected) screen.hline(x, x + w - 1, top, " ", { bg: T.MENUSEL });
    line(0, `${selected ? "›" : " "} ${title(row)}`, T.ACCENT, 1);
    line(1, `${status(row)} · 耗时 ${duration(row)}`, tone(row));
    line(2, `Token ${row.tokens ?? "—"}  ·  工具 ${row.tool ?? "—"}`);
    line(3, `最近 ${row.recent ?? "—"}`, T.DIM);
    let n = 4;
    if (row.warning) line(n++, row.warning, T.WARN);
    if (detail) {
      line(n++, `${clean(row.mode)} · ${clean(row.parentId)} → ${clean(row.id)}`, T.DIM);
      line(n++, `最近事件 · ${this.offset ? "↑ " + this.offset : "跟随最新"}`, T.ACCENT);
    }
    const count = Math.max(0, h - n);
    const log = row.log ?? [];
    if (detail) {
      if (this.logCache?.log !== log || this.logCache.w !== w) this.logCache = { log, w, lines: wrapLog(log, w) };
      const lines = this.logCache.lines;
      this.maxOffset = Math.max(0, lines.length - count);
      this.offset = Math.min(this.offset, this.maxOffset);
      const start = this.maxOffset - this.offset;
      for (const s of lines.slice(start, start + count)) line(n++, s);
    } else if (count) {
      for (const s of log.slice(-count)) line(n++, s);
    }
  }
  render(screen) {
    this.hits = [];
    const { x, y, w, h } = this;
    if (w < 1 || h < 1) return;
    screen.fillRect(x, y, x + w - 1, y + h - 1, " ", { bg: T.BG2 });
    const write = (n, text, fg = T.DIM) => {
      if (n >= 0 && n < h) screen.text(x, y + n, truncate(text, w), { fg });
    };
    const mode = this.mode;
    const heading = mode === "tree" ? "Agent 树" : mode === "monitor" ? "Agent 并排监控" : "Agent 详情";
    const pending = this.loading ? "刷新中…" : this.updated ? `${fmtClock(this.updated)} · 3s 快照` : "";
    write(0, ` ${heading}  ${this.rows.filter(r => r.running).length} 运行 / ${this.rows.length} 子代理  ·  ${pending}`, T.ACCENT);
    const note = this.error || (!this.parentId ? "请先打开会话" : this.limited ? "仅显示前 64 个子代理" : "");
    write(1, note || ` lead · ${clean(this.parentId)}  ${this.marked.size ? `◆ 已标记 ${this.marked.size}` : ""}  ·  — 表示未提供`, note ? T.WARN : T.DIM);
    const body = h - 4;
    if (body > 0 && !this.rows.length) write(2, this.loading ? " 正在读取子代理…" : note || " 当前会话没有子代理");
    else if (body > 0 && mode === "tree") this.#tree(screen, y + 2, body);
    else if (body > 0 && mode === "detail" && this.selected) this.#card(screen, this.selected, x, y + 2, w, body, true);
    else if (body > 0 && this.rows.length) {
      const cards = this.cards;
      const cols = Math.max(1, Math.min(3, cards.length, Math.floor(w / 32)));
      const start = Math.max(0, Math.min(cards.indexOf(this.selected) - cols + 1, cards.length - cols));
      const cw = Math.floor(w / cols);
      cards.slice(start, start + cols).forEach((row, i) => {
        if (i) screen.vline(x + i * cw - 1, y + 2, y + body + 1, "│", { fg: T.BORDER });
        this.#card(screen, row, x + i * cw, y + 2, Math.max(1, cw - 1), body, false);
      });
    }
    const a = this.action;
    if (a) {
      const target = a.name === a.id ? a.name : `${a.name} · ${clean(a.id)}`;
      write(h - 2, a.input ? ` 补充给 ${target} · Enter 发送 / Esc 取消` : ` 确认中断 ${target}？`, T.WARN);
      if (a.busy) write(h - 1, " 提交中…");
      else if (!a.input) write(h - 1, " y 确认 · n / Esc 取消", T.WARN);
      else {
        Object.assign(a.input, { x, y: y + h - 1, w, bg: T.STATUSBG, fg: T.TXT });
        a.input.render(screen);
        const cell = a.input.cursorCell;
        const cursor = screen.cells?.[cell.y]?.[cell.x];
        if (cursor) cursor.attrs |= 16;
      }
      return;
    }
    write(h - 2, mode === "tree" ? " ↑↓ 选择 · Enter 详情 · Space 标记 · m 并排监控" : mode === "detail" ? " ↑↓ / PgUp PgDn 翻阅最近事件 · m 监控" : " ←→ 切换 Agent · Enter 详情 · m 返回树");
    write(h - 1, " i 补充指令 · x 中断 · r 刷新 · Esc 返回", T.ACCENT);
  }
}
