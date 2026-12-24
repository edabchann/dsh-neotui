// Full-screen, read-only diff buffer. The Git and tool sources deliberately
// share only the renderer; session paths are NEVER passed to git or node:fs.
import { isAbsolute } from "node:path";
import { Widget, wrapIndex } from "./widgets.js";
import { T } from "./theme.js";
import { strWidth, truncate, graphemes, graphemeWidth } from "./text.js";
import { gitChanges } from "./diff-git.js";
import { addedRows, patchRows, sessionChanges, splitRows } from "./diff-lines.js";

// Text and filenames (including errors from Git) are untrusted terminal input.
function clean(text) {
  const value = text.length > 8192 ? text.slice(0, 8192) + "…" : text;
  return value.replace(/\t/g, "    ").replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "�");
}

function clippedCode(text, offset, width) {
  const value = clean(text).slice(0, offset + width + 32);
  let result = "", x = 0;
  for (const g of graphemes(value)) {
    const w = graphemeWidth(g);
    if (x + w > offset + width) break;
    if (x >= offset) result += g;
    else if (x + w > offset) result += " ";
    x += w;
  }
  return result;
}

const token = /(\/\/.*|#.*|\/\*.*)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|(\b\d+(?:\.\d+)?\b)|\b(?:import|export|default|from|const|let|var|async|await|function|class|extends|new|return|throw|try|catch|if|else|for|in|while|break|def|pass|yield|fn|pub|struct|func|type|interface|true|false|null|None|True|False)\b/g;

function drawCode(screen, x, y, value, fg) {
  let i = 0;
  for (const m of value.matchAll(token)) {
    x = screen.text(x, y, value.slice(i, m.index), { fg });
    x = screen.text(x, y, m[0], { fg: m[1] ? T.DIM : m[2] ? T.STRING : m[3] ? T.NUMBER : T.KEYWORD });
    i = m.index + m[0].length;
  }
  screen.text(x, y, value.slice(i), { fg });
}

function message(err) {
  if (err.code === "ENOENT") return "找不到 Git 或本地目录";
  if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return "对比内容过大，超出预览上限";
  if (err.killed) return "Git 读取超时";
  return (err.stderr || err.message || "无法读取差异").trim().split("\n")[0];
}

export class DiffPanel extends Widget {
  constructor(app, { localRoot = null } = {}) {
    super({ w: app.screen.w, h: app.screen.h });
    this.app = app;
    this.localRoot = typeof localRoot === "string" && isAbsolute(localRoot) ? localRoot : null;
    this.source = this.localRoot ? "git" : "session";
    this.focus = "files";
    this.split = false;
    this.files = [];
    this.sel = this.fileTop = this.scroll = this.offset = 0;
    this.rows = this.pairs = [];
    this.info = this.notice = this.stats = "";
  }

  relayout(x, y, w, h) { Object.assign(this, { x, y, w, h }); }
  get height() { return Math.max(1, this.h - 4); }
  get listWidth() { return this.w < 68 ? (this.focus === "files" ? this.w : 0) : Math.min(46, Math.floor(this.w * 0.34)); }
  get visibleRows() { return this.split ? this.pairs : this.rows; }
  get maxScroll() { return Math.max(0, this.visibleRows.length - this.height); }

  dispose() {
    this.request?.abort();
    this.preview?.abort();
  }

  async load() {
    this.dispose();
    this.request = new AbortController();
    const { signal } = this.request;
    const previous = this.files[this.sel]?.path;
    this.files = [];
    this.rows = this.pairs = [];
    this.sel = this.fileTop = this.scroll = this.offset = 0;
    this.info = this.stats = "";
    this.notice = "正在读取…";
    this.app.redraw();
    try {
      const git = this.source === "git";
      const chat = this.app.chat;
      const nodes = chat?.sessionId && chat.sessionId !== this.app.currentSession ? [] : chat?.nodes;
      const data = git ? await gitChanges(this.localRoot, signal) : sessionChanges(nodes);
      if (signal.aborted) return;
      this.files = data.files;
      const tracking = data.ahead == null ? "无上游" : data.ahead || data.behind ? `↑${data.ahead} ↓${data.behind}` : "与上游同步";
      this.info = git ? `${data.base} · ${data.branch} ${tracking} → 工作树（含未跟踪）${data.filters ? " · 禁用外部过滤器" : ""} · ${data.root}`
        : `${this.localRoot ? "" : "本地 Git 未授权 · "}已加载的工具事件片段，非 Git 净变化 · ${this.app.currentSession ?? "无会话"}`;
      let add = 0, del = 0, unknown = 0;
      for (const file of this.files) {
        add += file.add ?? 0; del += file.del ?? 0;
        if (file.add == null) unknown++;
      }
      this.stats = `${this.files.length} 文件  +${add} -${del}${unknown ? `  ${unknown} 未计行` : ""}${data.truncated ? " · 已截断" : ""}`;
      this.notice = this.files.length ? "" : git ? "工作树无差异" : "没有已加载的文件改动事件";
      await this.select(Math.max(0, this.files.findIndex(f => f.path === previous)));
    } catch (err) {
      if (signal.aborted) return;
      this.notice = message(err);
    }
    if (!signal.aborted) this.app.redraw();
  }

  async select(index) {
    const file = this.files[index];
    if (!file) return;
    this.sel = index;
    this.preview?.abort();
    this.preview = new AbortController();
    const { signal } = this.preview;
    this.rows = this.pairs = [];
    this.scroll = this.offset = 0;
    this.notice = file.note ?? "正在读取…";
    this.app.redraw();
    if (file.note) return;
    try {
      const rows = file.rows ?? (file.content != null ? addedRows(file.content) : patchRows(await file.loadPatch(signal)));
      if (signal.aborted) return;
      this.rows = rows;
      this.pairs = splitRows(rows);
      this.notice = rows.length ? "" : "无文本差异";
    } catch (err) {
      if (signal.aborted) return;
      this.notice = message(err);
    }
    this.app.redraw();
  }

  move(dy) {
    if (this.focus === "files") {
      const index = Math.max(0, Math.min(this.files.length - 1, this.sel + dy));
      if (index !== this.sel) void this.select(index);
    } else this.scroll = Math.max(0, Math.min(this.maxScroll, this.scroll + dy));
  }

  onKey(ev) {
    if (ev.type === "text") {
      for (const key of ev.text.slice(0, 64)) {
        this.onKey({ type: "key", name: "char", key });
        if (key === "q") break;
      }
      return true;
    }
    if (ev.type !== "key" || ev.alt) return false;
    const key = ev.name === "char" ? (ev.ctrl ? `C-${ev.key}` : ev.shift ? ev.key.toUpperCase() : ev.key) : ev.name;
    switch (key) {
      case "q": case "escape": this.dispose(); this.app.closeFullBuffer(); break;
      case "r": void this.load(); break;
      case "t":
        if (this.localRoot) {
          this.source = this.source === "git" ? "session" : "git";
          this.focus = "files";
          void this.load();
        }
        break;
      case "s": {
        const top = this.visibleRows[this.scroll];
        this.split = !this.split;
        const row = top?.left ?? top?.right ?? top;
        this.scroll = Math.max(0, Math.min(this.maxScroll, this.visibleRows.findIndex(r => r === row || r.left === row || r.right === row)));
        break;
      }
      case "tab": this.focus = this.focus === "files" ? "diff" : "files"; break;
      case "enter": this.focus = "diff"; break;
      case "backspace": this.focus = "files"; break;
      case "j": case "down": this.move(1); break;
      case "k": case "up": this.move(-1); break;
      case "pgdn": case "C-f": this.move(this.height); break;
      case "pgup": case "C-b": this.move(-this.height); break;
      case "C-u": case "C-d": this.move((key === "C-u" ? -1 : 1) * Math.ceil(this.height / 2)); break;
      case "g": case "home": this.move(-Infinity); break;
      case "G": case "end": this.move(Infinity); break;
      case "[": case "]": void this.select(wrapIndex(this.sel + (key === "[" ? -1 : 1), this.files.length)); break;
      case "h": case "left":
        if (!this.offset) this.focus = "files";
        this.offset = Math.max(0, this.offset - 8); break;
      case "l": case "right":
        if (this.focus === "files") this.focus = "diff";
        else this.offset = Math.min(8192, this.offset + 8);
        break;
      case "0": this.offset = 0; break;
      default: return false;
    }
    this.app.redraw();
    return true;
  }

  onMouse(ev) {
    if (!this.inside(ev.x, ev.y)) return false;
    const files = ev.x < this.x + this.listWidth;
    if (ev.kind === "wheel-up" || ev.kind === "wheel-down") {
      this.focus = files ? "files" : "diff";
      this.move(ev.kind === "wheel-up" ? -3 : 3);
    } else if (ev.kind === "press" && ev.button === 0) {
      const index = this.fileTop + ev.y - this.y - 3;
      if (files && ev.y >= this.y + 3 && ev.y < this.y + this.h - 1 && this.files[index]) {
        void this.select(index);
        this.focus = "diff";
      } else if (!files) this.focus = "diff";
    } else return false;
    this.app.redraw();
    return true;
  }

  render(screen) {
    const { x, y, w, h, listWidth: list, height } = this;
    if (!this.visible || w < 1 || h < 1) return;
    const text = (dx, dy, label, fg, width = w - dx, attrs = 0) => {
      if (dy < h && dx < w) screen.text(x + dx, y + dy, truncate(clean(label), width), { fg, attrs });
    };
    screen.fillRect(x, y, x + w - 1, y + h - 1, " ", { bg: T.BG });
    screen.hline(x, x + w - 1, y, " ", { bg: T.STATUSBG });
    const source = this.source === "git" ? "Git Diff" : "会话工具";
    text(1, 0, `${source}  ${this.split ? "Split" : "Unified"}  ${this.stats}`, T.ACCENT, w - 1, 1);
    text(1, 1, this.info, T.DIM);
    if (h < 5) return;
    this.scroll = Math.min(this.scroll, this.maxScroll);
    this.fileTop = Math.max(0, Math.min(this.sel, Math.max(0, this.files.length - height), Math.max(this.sel - height + 1, this.fileTop)));
    if (list) {
      screen.fillRect(x, y + 2, x + list - 1, y + h - 2, " ", { bg: T.BG2 });
      const tip = list === w ? " · Enter 查看" : "";
      text(1, 2, `文件 ${this.files.length ? this.sel + 1 : 0}/${this.files.length}${tip}`, this.focus === "files" ? T.ACCENT : T.DIM, list - 2, 1);
      for (let i = 0; i < height; i++) {
        const f = this.files[this.fileTop + i];
        if (!f) break;
        const selected = i + this.fileTop === this.sel;
        if (selected) screen.hline(x, x + list - 2, y + 3 + i, " ", { bg: T.SELBG });
        const color = f.status === "A" ? T.OK : f.status === "D" ? T.ERR : T.WARN;
        const counts = f.add != null ? `+${f.add} -${f.del}` : "—";
        const at = list - 2 - strWidth(counts);
        text(0, 3 + i, `${selected ? "›" : " "}${f.status}`, color, 2, 1);
        text(3, 3 + i, f.path, selected ? T.SELFG : T.TXT, at - 4);
        if (at > 4) text(at, 3 + i, counts, selected ? T.SELFG : T.DIM);
      }
    }
    if (list && list < w) screen.vline(x + list - 1, y + 2, y + h - 2, "│", { fg: T.BORDER2 });
    const file = this.files[this.sel];
    if (list < w) {
      const cursor = this.visibleRows.length ? `${this.scroll + 1}/${this.visibleRows.length}${this.offset ? ` →${this.offset}` : ""}` : "";
      text(list + 1, 2, `${file?.untracked ? "未跟踪 · " : ""}${file?.path ?? ""}`, this.focus === "diff" ? T.ACCENT : T.TXT, w - list - cursor.length - 3, 1);
      text(w - cursor.length - 1, 2, cursor, T.DIM);
      for (let i = 0; i < height; i++) {
        const row = this.visibleRows[this.scroll + i];
        if (!row) break;
        const cy = y + 3 + i;
        if (row.kind === "@") {
          screen.hline(x + list, x + w - 1, cy, " ", { bg: T.CARD });
          text(list + 1, 3 + i, row.text, T.ACCENT);
        } else if (this.split) {
          const half = Math.floor((w - list - 1) / 2);
          this.drawRow(screen, row.left, x + list, cy, half, "old");
          screen.put(x + list + half, cy, "│", { fg: T.BORDER2 });
          this.drawRow(screen, row.right, x + list + half + 1, cy, w - list - half - 1, "next");
        } else this.drawRow(screen, row, x + list, cy, w - list);
      }
    }
    if (this.notice && (!file || list < w)) text((file ? list : 0) + 1, 3, this.notice, T.WARN);
    screen.hline(x, x + w - 1, y + h - 1, " ", { bg: T.STATUSBG });
    text(1, h - 1, `q/Esc 退出  Tab 焦点  s 布局${this.localRoot ? "  t 来源" : ""}  r 刷新  j/k 移动  [/] 文件  h/l 横移  gg/G 首尾  ^u/^d 半页`, T.TXT);
  }

  drawRow(screen, row, x, y, w, side = null) {
    if (!row || w < 1) return;
    const fg = row.kind === "+" ? T.OK : row.kind === "-" ? T.ERR : T.TXT;
    const bg = row.kind === "+" ? T.TOOLOK : row.kind === "-" ? T.TOOLERR : T.BG;
    screen.hline(x, x + w - 1, y, " ", { bg });
    const number = value => String(value ?? "").padStart(4);
    const gutter = side ? number(row[side]) : `${number(row.old)} ${number(row.next)}`;
    const label = w > gutter.length + 6 ? `${gutter} ` : "";
    screen.text(x, y, label, { fg: T.DIM });
    screen.put(x + label.length, y, row.kind, { fg, attrs: 1 });
    const start = label.length + 2;
    if (start < w) drawCode(screen, x + start, y, clippedCode(row.text, this.offset, w - start), fg);
  }
}
