// /tools — a full-screen view of the tools already loaded in this chat.
import { Widget } from "./widgets.js";
import { T } from "./theme.js";
import { fmtClock, fmtDateTime, truncate, graphemes, graphemeWidth } from "./text.js";
import { formatJSON, groupRuns, journalEntries, statusOf, toolData } from "./tool-journal-model.js";

const color = state => ({ 运行: T.ACCENT, 完成: T.OK, 失败: T.ERR, 停止: T.WARN }[state] ?? T.DIM);
const clock = time => Number.isFinite(time) ? fmtClock(time) : "--:--:--";
const safe = s => String(s).replace(/\t/g, "    ").replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "�");

// Keep huge one-line outputs scrollable without segmenting the entire string
// per frame. Host spill files are paged separately and never opened locally.
const CHUNK = 32768;
function addLines(rows, text, width, fg) {
  if (text.includes("\0")) { rows.push({ text: "二进制数据 · 不显示原始字节", fg: "WARN" }); return; }
  for (const line of text.split(/\r?\n/)) {
    let part = "", used = 0;
    for (const g of graphemes(safe(line))) {
      const n = graphemeWidth(g);
      if (used + n > width && part) { rows.push({ text: part, fg }); part = ""; used = 0; }
      part += g; used += n;
    }
    rows.push({ text: part, fg });
  }
}

export class ToolJournal extends Widget {
  constructor(app) {
    super({ w: app.screen.w, h: app.screen.h });
    this.app = app;
    this.pretty = true;
    this.folded = false;
    this.focus = "list";
    this.collapsed = new Set();
    this.sel = this.top = this.scroll = 0;
    this.refresh();
  }

  relayout(x, y, w, h) { Object.assign(this, { x, y, w, h }); }
  get height() { return Math.max(1, this.h - 5); }
  get listWidth() {
    if (this.preview) return 0;
    if (this.w < 83) return this.focus === "list" ? this.w : 0;
    return Math.min(55, Math.max(36, Math.floor(this.w * 0.4)));
  }
  get current() { return this.items?.[this.sel]?.entry; }

  refresh() {
    const chat = this.app.chat;
    const id = this.app.currentSession;
    const same = id === this.sessionId;
    const previous = same ? this.current?.block : null;
    if (!same) { this.collapsed.clear(); this.top = 0; this.focus = "list"; }
    this.sessionId = id;
    this.seq = chat?.lastSeq;
    this.nodeCount = chat?.nodes?.length;
    const entries = journalEntries(chat?.sessionId && chat.sessionId !== id ? [] : chat?.nodes);
    this.groups = groupRuns(entries);
    this.count = entries.length;
    this.relist(previous);
  }

  relist(previous) {
    this.items = [];
    for (const group of this.groups) {
      const folded = this.collapsed.has(group.at(-1).block);
      const shown = folded ? group.slice(0, 1) : group;
      shown.forEach((entry, index) => this.items.push({ entry, group, index, folded }));
    }
    const index = this.items.findIndex(i => i.entry.block === previous);
    this.select(Math.max(0, index));
  }

  select(index) {
    this.sel = Math.max(0, Math.min(index, this.items.length - 1));
    this.preview = null;
    this.scroll = 0;
    this.cache = null;
    this.data = this.current ? toolData(this.current) : null;
  }

  toggleGroup() {
    const item = this.items[this.sel];
    if (!item || item.group.length < 2) return;
    const id = item.group.at(-1).block;
    if (item.folded) this.collapsed.delete(id);
    else this.collapsed.add(id);
    this.relist(item.group[0].block);
  }

  async openOutput() {
    if (!this.data || this.sessionId !== this.app.currentSession) return;
    this.focus = "detail";
    this.scroll = 0;
    this.cache = null;
    this.preview = { offset: 1, next: null, path: this.data.spill, chunk: 0, sections: this.data.output };
    if (this.preview.path) await this.readPage(1);
  }

  async readPage(offset) {
    const page = this.preview;
    if (!page?.path || page.loading) return;
    const files = this.app.files, sessionId = this.sessionId;
    this.scroll = 0;
    page.loading = true;
    this.cache = null;
    this.app.redraw();
    try {
      if (!files?.usable || !sessionId) throw new Error("Host 文件接口不可用");
      const res = await files.readText(page.path, { offset, limit: 200, sessionId });
      if (this.preview !== page || sessionId !== this.app.currentSession) return;
      if (!res.ok) throw new Error(res.error?.message ?? "Host 上的完整输出不可用");
      const { text, lines, eof } = res.value;
      if (typeof text !== "string") throw new Error("输出格式不支持");
      page.sections = [{ label: `Host · 第 ${offset} 行起`, text }];
      page.next = eof === false && lines > 0 ? offset + lines : null;
      page.offset = offset;
      page.chunk = 0;
      page.error = null;
    } catch (err) {
      page.error = `Host 读取失败：${err.message} · 保留已加载内容`;
    } finally {
      page.loading = false;
      if (page === this.preview) { this.cache = null; this.app.redraw(); }
    }
  }

  detailRows() {
    const width = Math.max(1, this.w - this.listWidth - 3);
    if (this.cache?.width === width) return this.cache.rows;
    const rows = [], page = this.preview, data = this.data;
    if (!data) return rows;
    const section = ({ label, text }, json = true) => {
      const formatted = json ? formatJSON(text, this.pretty, this.folded) : { text };
      const start = (page?.chunk ?? 0) * CHUNK;
      const limit = page ? CHUNK : 4096;
      if (page && start > 0 && formatted.text.length <= start) return;
      rows.push({ text: `─ ${label}${formatted.json ? (this.folded ? " · JSON ▸" : " · JSON ▾") : ""}`, fg: "ACCENT" });
      // Avoid splitting astral code points at a preview page boundary.
      const boundary = index => /[\udc00-\udfff]/.test(formatted.text[index] ?? "") ? index - 1 : index;
      const value = formatted.text.slice(Math.max(0, boundary(start)), boundary(start + limit));
      const fg = label === "stderr" || label === "错误" ? "ERR" : label === "命令" || formatted.json ? "CODE" : "TXT";
      addLines(rows, value || "（空）", width, fg);
      if (formatted.text.length > start + limit) {
        if (page) page.more = true;
        else rows.push({ text: label === "参数" || label === "命令" ? "… 预览已截断" : "… 内容过长 · o 预览输出", fg: "DIM" });
      }
    };
    if (page) {
      page.more = false;
      if (page.path) rows.push({ text: `Host: ${page.path}`, fg: "DIM" });
      if (page.loading) rows.push({ text: "读取中…", fg: "ACCENT" });
      if (page.error) rows.push({ text: page.error, fg: "WARN" });
    } else {
      if (data.cwd) rows.push({ text: `cwd: ${data.cwd}`, fg: "DIM" });
      if (data.command) section({ label: "命令", text: data.command }, false);
      else if (data.args) section({ label: "参数", text: data.args });
      if (data.spill) rows.push({ text: `o 预览 Host 完整输出 · ${data.spill}`, fg: "WARN" });
    }
    const output = page?.sections ?? data.output;
    for (const value of output) section(value);
    if (!output.length) rows.push({ text: "暂无可用输出", fg: "DIM" });
    if (page?.more || page?.next) rows.push({ text: "… ] 继续读取", fg: "ACCENT" });
    this.cache = { width, rows };
    return rows;
  }

  pageBy(delta) {
    const p = this.preview;
    if (!p || p.loading) return;
    this.detailRows();
    if ((delta === 1 && p.more) || (delta === -1 && p.chunk > 0)) {
      p.chunk += delta; this.scroll = 0; this.cache = null;
    } else if (delta > 0 && p.next) void this.readPage(p.next);
    else if (delta < 0 && p.offset > 1) void this.readPage(Math.max(1, p.offset - 200));
  }

  jumpToChat() {
    const entry = this.current, chat = this.app.chat;
    if (!entry || this.sessionId !== this.app.currentSession) return;
    const ni = chat.nodes.indexOf(entry.node), bi = entry.node.blocks.indexOf(entry.root);
    if (ni < 0 || bi < 0) { this.app.toast("记录已更新 · r 刷新"); return; }
    this.preview = null;
    this.app.closeFullBuffer();
    this.app.setTab("chat");
    // jumpToNode alone would land on the first sibling, not the selected call.
    chat.flushRebuild?.();
    const idx = chat.blockItems?.findIndex(item => item.nodeIdx === ni && item.blockIdx === bi) ?? -1;
    if (idx < 0) { chat.jumpToNode(ni); return; }
    const line = chat.blockItems[idx].headerLine;
    chat.blockSel = idx;
    chat.cursor = { line, col: 0 };
    chat.view.follow = false;
    chat.view.anchorLock = null;
    chat.view.scrollY = Math.max(0, line - 2);
  }

  move(delta) {
    if (this.focus === "list") this.select(this.sel + delta);
    else this.scroll = Math.max(0, Math.min(this.detailRows().length - this.height, this.scroll + delta));
  }

  onKey(ev) {
    if (ev.type === "text") {
      if (ev.text === "gg") this.move(-Infinity);
      else if (ev.text.length === 1) return this.onKey({ type: "key", name: "char", key: ev.text });
      else return false;
      this.app.redraw(); return true;
    }
    if (ev.type !== "key" || ev.alt) return false;
    const k = ev.name === "char" ? (ev.ctrl ? `C-${ev.key}` : ev.shift ? ev.key.toUpperCase() : ev.key) : ev.name;
    switch (k) {
      case "escape": case "q":
        if (this.preview) { this.preview = null; this.scroll = 0; this.cache = null; }
        else this.app.closeFullBuffer();
        break;
      case "r": this.refresh(); break;
      case "o": void this.openOutput(); break;
      case "y":
        if (this.data?.command) this.app.copyText(this.data.command);
        else this.app.toast("此调用没有可复制的命令");
        break;
      case "c": this.jumpToChat(); break;
      case "d": this.preview = null; this.app.showDiffBuffer(); break;
      case "z": if (!this.preview) this.toggleGroup(); break;
      case "f": case "p":
        if (k === "f") this.folded = !this.folded;
        else { this.pretty = !this.pretty; this.folded = false; }
        if (this.preview) this.preview.chunk = 0;
        this.cache = null; this.scroll = 0; break;
      case "[": case "]": this.pageBy(k === "[" ? -1 : 1); break;
      case "j": case "down": this.move(1); break;
      case "k": case "up": this.move(-1); break;
      case "g": case "home": this.move(-Infinity); break;
      case "G": case "end": this.move(Infinity); break;
      case "pgdn": this.move(this.height); break;
      case "pgup": this.move(-this.height); break;
      case "C-d": case "C-u": this.move((k === "C-d" ? 1 : -1) * Math.ceil(this.height / 2)); break;
      case "l": case "right": case "enter": this.focus = "detail"; break;
      case "tab": case "h": case "left":
        if (!this.preview) this.focus = k === "tab" && this.focus === "list" ? "detail" : "list";
        break;
      default: return false;
    }
    this.app.redraw(); return true;
  }

  onMouse(ev) {
    if (!this.inside(ev.x, ev.y)) return false;
    const list = ev.x < this.x + this.listWidth;
    if (ev.kind === "wheel-down" || ev.kind === "wheel-up") {
      this.focus = list ? "list" : "detail";
      this.move(ev.kind === "wheel-down" ? 3 : -3);
    } else if (ev.kind === "press" && ev.button === 0) {
      const row = ev.y - this.y - 3;
      if (list && row >= 0 && row < this.height && row + this.top < this.items.length) this.select(this.top + row);
      this.focus = "detail";
    } else return false;
    this.app.redraw(); return true;
  }

  render(screen) {
    const chat = this.app.chat;
    if (this.sessionId !== this.app.currentSession || (!this.preview && (this.seq !== chat?.lastSeq || this.nodeCount !== chat?.nodes?.length))) {
      const scroll = this.scroll, old = this.current?.block;
      this.refresh();
      if (this.current?.block === old) this.scroll = scroll;
    }
    const { x, y, w, h, height, listWidth: list } = this;
    const draw = (dx, dy, s, fg, width = w - dx, attrs = 0) => {
      if (dx < w && dy >= 0 && dy < h) screen.text(x + dx, y + dy, truncate(safe(String(s).slice(0, 4096)), width), { fg, attrs });
    };
    screen.fillRect(x, y, x + w - 1, y + h - 1, " ", { bg: T.BG });
    screen.hline(x, x + w - 1, y, " ", { bg: T.STATUSBG });
    draw(1, 0, `${this.preview ? "完整输出" : "工具执行日志"} · ${this.count} 次 · ${this.groups.length} 组 · 当前会话已加载记录`, T.ACCENT, w - 1, 1);
    if (h < 5) return;
    if (this.current) {
      const s = statusOf(this.current);
      const time = Number.isFinite(s.start) ? fmtDateTime(s.start) : "时间未知";
      const code = s.code == null ? "" : `  exit ${s.code}`;
      draw(1, 1, `${this.current.name}  ${s.state}${code}  ${s.signal ?? ""} ${s.duration}  ${time}`, color(s.state));
    } else draw(1, 1, "暂无工具调用 · r 刷新", T.DIM);
    if (list) {
      screen.fillRect(x, y + 2, x + list - 1, y + h - 3, " ", { bg: T.BG2 });
      draw(1, 2, "最近调用   状态   耗时   工具", this.focus === "list" ? T.ACCENT : T.DIM, list - 2);
      this.top = Math.max(0, Math.min(this.sel, this.items.length - height, Math.max(this.top, this.sel - height + 1)));
      for (let i = 0; i < height; i++) {
        const index = this.top + i, item = this.items[index];
        if (!item) break;
        const { entry, group, folded } = item, status = statusOf(entry);
        const groupMark = group.length === 1 ? "" : item.index ? "│ " : `${folded ? "▸" : "▾"}×${group.length} `;
        const selected = this.sel === index;
        if (selected) screen.hline(x, x + list - 1, y + 3 + i, " ", { bg: T.SELBG });
        const label = `${groupMark}${entry.depth ? "↳" : ""}${entry.name}`;
        const state = status.state === "未保留" ? "缺失" : status.state;
        const line = list < 33 ? `${state} ${label}` : `${clock(status.start)} ${state} ${status.duration.padStart(6)} ${label}`;
        draw(0, 3 + i, `${selected ? "›" : " "}${line}`, color(status.state), list - 1, selected ? 1 : 0);
      }
      if (list < w) screen.vline(x + list - 1, y + 2, y + h - 3, "│", { fg: T.BORDER2 });
    }
    if (list < w) {
      const rows = this.detailRows();
      this.scroll = Math.max(0, Math.min(this.scroll, rows.length - height));
      draw(list + 1, 2, `详情 ${rows.length ? this.scroll + 1 : 0}/${rows.length} · JSON ${this.folded ? "折叠" : this.pretty ? "格式化" : "原文"}`, this.focus === "detail" ? T.ACCENT : T.DIM);
      for (let i = 0; i < height; i++) {
        const row = rows[this.scroll + i];
        if (row) draw(list + 1, 3 + i, row.text, T[row.fg]);
      }
    }
    const keys = this.preview ? "q/Esc 返回   [ ] 输出翻页   j/k 滚动   gg/G 首尾" : "q/Esc 退出   Tab/Enter 详情   j/k 移动   z 折叠同类   r 刷新";
    draw(1, h - 2, keys, T.DIM);
    draw(1, h - 1, "y 复制命令   c 聊天卡片   d Diff   o 完整输出   f 折叠 JSON   p 格式", T.TXT);
  }
}
