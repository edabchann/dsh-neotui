// Mounted with app.openFullBuffer(panel). Reopen the same instance after a
// jump to restore the selected result, preview scroll and history cursors.
import { Widget, Input, wrapIndex } from "./widgets.js";
import { T } from "./theme.js";
import { fmtDateTime, graphemes, graphemeWidth, strWidth, truncate } from "./text.js";
import { cleanText } from "./search-match.js";
import { SearchScan } from "./search-scan.js";

const choices = {
  scope: { current: "当前会话", directory: "当前目录", all: "全部", archived: "全部含归档" },
  role: { all: "全部角色", user: "用户", assistant: "助手", tool: "工具", system: "系统" },
  kind: { all: "全部内容", text: "正文", reasoning: "思考", tool: "工具调用", output: "工具输出", path: "文件路径" },
  mode: { literal: "字面", regex: "正则" },
};
const fields = ["query", ...Object.keys(choices), "from", "to"];
const line = value => cleanText(value).replace(/\n/g, " ");

function previewLines(hit, width) {
  const rows = [[]];
  let used = 0, index = 0, anchor = 0;
  for (const g of graphemes(hit.text)) {
    const w = graphemeWidth(g);
    if (g === "\n" || used + w > width) { rows.push([]); used = 0; }
    if (index <= hit.offset) anchor = rows.length - 1;
    const highlight = index + g.length > hit.offset && index < hit.offset + hit.match.length;
    if (g !== "\n") {
      const row = rows.at(-1);
      if (row.at(-1)?.highlight === highlight) row.at(-1).text += g;
      else row.push({ text: g, highlight });
      used += w;
    }
    index += g.length;
  }
  return { rows, anchor };
}

export class AdvancedSearchPanel extends Widget {
  constructor(app) {
    super();
    this.app = app;
    this.field = "query";
    this.options = { scope: "current", role: "all", kind: "all", mode: "literal" };
    const input = (prompt, placeholder) => new Input({ prompt, placeholder, h: 1, onChange: () => this.#invalidate() });
    this.inputs = { query: input("查找 › ", "关键词 · 不区分大小写"), from: input("从 ", "YYYY-MM-DD"), to: input("至 ", "YYYY-MM-DD") };
    this.selected = this.top = 0;
    this.buttons = [];
  }

  relayout(x, y, w, h) { Object.assign(this, { x, y, w, h }); }
  cancel() { this.scan?.cancel(); }
  dispose() { this.cancel(); }
  get hits() { return this.scan?.hits ?? []; }

  #invalidate() {
    this.cancel();
    this.scan = this.error = this.preview = null;
    this.selected = this.top = 0;
  }

  async search() {
    this.#invalidate();
    const { query, from, to } = this.inputs;
    try {
      this.scan = new SearchScan(this.app, { ...this.options, regex: this.options.mode === "regex",
        query: query.value, from: from.value.trim(), to: to.value.trim() });
    } catch (e) { this.error = e.message; return; }
    this.field = "results";
    await this.scan.loadMore();
  }

  async jump() {
    const hit = this.hits[this.selected];
    if (!hit || this.jumping) return;
    this.cancel();
    this.jumping = true;
    this.error = null;
    try { await this.app.jumpToSearchResult(hit, this); }
    catch (e) { this.error = `跳转失败：${e.message ?? e}`; }
    finally { this.jumping = false; this.app.redraw(); }
  }

  #cycle(field, delta) {
    const keys = Object.keys(choices[field]);
    this.options[field] = keys[wrapIndex(keys.indexOf(this.options[field]) + delta, keys.length)];
    this.#invalidate();
  }

  #move(delta) {
    if (!this.scan) return;
    this.field = "results";
    this.selected = Math.max(0, Math.min(this.hits.length - 1, this.selected + delta));
  }

  #scroll(delta) {
    const p = this.preview;
    if (p) p.scroll = Math.max(0, Math.min(p.rows.length - p.height, p.scroll + delta));
  }

  onKey(ev) {
    const key = ev.type === "key" ? ev.name : "";
    const ch = ev.type === "text" ? ev.text : key === "char" && !ev.ctrl && !ev.alt ? ev.text ?? ev.key : "";
    if (key === "escape") {
      if (this.scan?.loading) { this.cancel(); return true; }
      return false; // App closes the full buffer.
    }
    if (key === "tab" || key === "backtab") {
      const order = this.scan ? [...fields, "results"] : fields;
      this.field = order[wrapIndex(order.indexOf(this.field) + (ev.shift || key === "backtab" ? -1 : 1), order.length)];
    } else if (key === "enter") {
      if (this.field !== "results") void this.search();
      else if (this.hits.length) void this.jump();
      else void this.scan?.loadMore();
    } else if (["up", "down", "pgup", "pgdn"].includes(key)) {
      const direction = key === "up" || key === "pgup" ? -1 : 1;
      const size = ev.ctrl ? this.preview?.height : this.listHeight;
      const delta = direction * (key.startsWith("pg") ? size || 1 : 1);
      if (ev.ctrl) this.#scroll(delta);
      else if (this.field !== "results" && this.scan) this.field = "results";
      else this.#move(delta);
    } else if (this.field === "results") {
      if (ch === "/") this.field = "query";
      if (ch === "j" || ch === "k") this.#move(ch === "j" ? 1 : -1);
      if (key === "home" || key === "end") this.#move(key === "home" ? -this.hits.length : this.hits.length);
      if (ch === "n") void this.scan?.loadMore();
      if (ch === "r") void this.search();
    } else if (choices[this.field]) {
      if (key === "left" || key === "right" || key === "space" || ch === " ") this.#cycle(this.field, key === "left" ? -1 : 1);
    } else {
      const input = this.inputs[this.field];
      if (ev.type === "paste" || ev.type === "text" || ch) {
        const text = line(ev.text ?? ch);
        if (input.value.length + text.length > 512) this.error = "输入过长（最多 512 字符）";
        else input.insert(text);
      } else input.onKey(ev);
    }
    return true;
  }

  onMouse(ev) {
    if (!this.inside(ev.x, ev.y) || this.listHeight <= 0) return true;
    if (ev.kind === "wheel-up" || ev.kind === "wheel-down") {
      const delta = ev.kind === "wheel-up" ? -3 : 3;
      const p = this.previewVisible && this.preview;
      if (p && ev.x >= p.x && ev.x < p.x + p.width && ev.y >= p.y && ev.y <= p.y + p.height) this.#scroll(delta);
      else this.#move(delta);
    } else if (ev.kind === "press" && ev.button === 0) {
      const button = this.buttons.find(b => ev.y === b.y && ev.x >= b.x && ev.x < b.x + b.w);
      const i = ev.y - this.listY;
      if (button) {
        this.field = button.field;
        if (choices[this.field]) this.#cycle(this.field, 1);
        else this.inputs[this.field].onMouse(ev);
      } else if (i >= 0 && i < this.listHeight && ev.x >= this.listX && ev.x < this.listX + this.listWidth) {
        const index = this.top + i;
        const hit = this.hits[index];
        if (hit) {
          this.field = "results";
          this.selected = index;
          const now = Date.now();
          if (this.click?.hit === hit && now - this.click.time < 400) { this.click = null; void this.jump(); }
          else this.click = { hit, time: now };
        }
      }
    }
    return true;
  }

  #status() {
    const s = this.scan;
    if (!s) return "按需读取会话历史 · 本地日期（含首尾） · 不搜索临时流式片段";
    const state = s.loading ? "扫描中" : s.cancelled ? "已取消" : s.hasMore ? "待继续" : s.warning ? "部分完成" : "扫描完成";
    const more = s.hasMore && !s.loading ? " · n 下一批" : "";
    const context = s.loading ? s.queue[0]?.title : this.options.scope === "directory" ? s.cwd : "";
    return `${state}${more} · ${s.hits.length} 命中 · 会话 ${s.done}/${s.total} · ${s.pages} 页${context ? ` · ${context}` : ""}`;
  }

  render(screen) {
    const { x, y, w, h } = this;
    screen.fillRect(x, y, x + w - 1, y + h - 1, " ", { bg: T.BG2 });
    const put = (row, text, fg = T.TXT) => screen.text(x + 1, row, truncate(line(text), w - 2), { fg });
    this.buttons = [];
    this.previewVisible = false;
    this.listHeight = 0;
    if (w < 35 || h < 10) { this.click = null; put(y, "高级搜索 · 请扩大终端"); return; }
    screen.hline(x, x + w - 1, y, ' ', { bg: T.PANEL });
    screen.hline(x, x + w - 1, y + h - 1, ' ', { bg: T.PANEL });
    const drawInput = (field, col, row, width) => {
      const active = field === this.field;
      const input = this.inputs[field];
      Object.assign(input, { x: col, y: row, w: width, fg: T.TXT, bg: active ? T.SELBG : T.PANEL });
      input.render(screen);
      this.buttons.push({ field, x: col, y: row, w: width });
      if (active) screen.invertRect(input.cursorCell.x, row, input.cursorCell.x, row);
      if (active && screen.cells[row]?.[input.cursorCell.x]?.ch === " ") screen.put(input.cursorCell.x, row, "▏", { fg: T.ACCENT });
    };
    put(y, "高级搜索  ·  Tab 切换条件  ·  ← → / 空格 切换选项", T.ACCENT);
    drawInput("query", x + 1, y + 1, w - 2);
    let col = x + 1, row = y + 2;
    for (const [field, labels] of Object.entries(choices)) {
      const label = ` ${labels[this.options[field]]} ▾ `;
      const width = strWidth(label);
      if (col + width > x + w - 1) { col = x + 1; row++; }
      const active = this.field === field;
      screen.text(col, row, label, { fg: active ? T.SELFG : T.TXT, bg: active ? T.SELBG : T.PANEL });
      this.buttons.push({ field, x: col, y: row, w: width });
      col += width + 1;
    }
    drawInput("from", x + 1, ++row, 16);
    drawInput("to", x + 18, row, 16);
    if (w > 46) screen.text(x + 36, row, truncate("本地日期 · 含首尾", w - 37), { fg: T.DIM });
    put(++row, this.#status(), this.scan?.loading ? T.ACCENT : T.DIM);
    const warning = this.error || this.scan?.warning || (this.scan?.hasMore && !this.scan.loading && "尚有历史未扫描，按 n 继续");
    if (warning) put(++row, (this.error ? "" : "部分覆盖 · ") + warning, T.WARN);
    const footer = y + h - 1;
    const height = footer - ++row;
    const split = w >= 76;
    this.listWidth = split ? Math.floor(w * 0.48) : w - 2;
    this.listHeight = split || height < 4 ? height : Math.ceil(height / 2);
    this.listX = x + 1;
    this.listY = row;
    const hit = this.hits[this.selected];
    if (!hit) {
      const empty = !this.scan ? "Enter 开始搜索 · 每批最多 8 页，每页 50 条" : this.scan.loading ? "正在读取历史…"
        : this.scan.hasMore || this.scan.warning ? "已读部分暂无命中" : !this.scan.total ? "范围内没有会话" : "未找到匹配内容";
      put(row, empty, T.DIM);
    } else {
      this.top = Math.max(0, Math.min(this.top, this.selected, this.hits.length - this.listHeight));
      this.top = Math.max(this.top, this.selected - this.listHeight + 1);
      for (let i = 0; i < this.listHeight; i++) {
        const item = this.hits[this.top + i];
        if (!item) break;
        const active = item === hit;
        const title = truncate(line(item.title), Math.min(14, Math.floor(this.listWidth / 3)));
        const label = `${active ? "›" : " "}${item.archived ? "档·" : ""}${title} ${choices.kind[item.kind]}  `;
        const start = Math.max(0, item.offset - 4);
        const snippet = (start ? "…" : "") + line(item.text.slice(start, start + this.listWidth));
        const focused = active && this.field === 'results';
        if (active) screen.hline(this.listX, this.listX + this.listWidth - 1, row + i, ' ', { bg: focused ? T.SELBG : T.PANEL });
        screen.text(this.listX, row + i, truncate(label + snippet, this.listWidth), { fg: focused ? T.SELFG : T.TXT });
      }
      const px = split ? x + this.listWidth + 3 : x + 1;
      const py = split ? row : row + this.listHeight;
      const pw = x + w - px - 1, ph = footer - py;
      if (ph > 1) {
        this.previewVisible = true;
        screen.fillRect(px - 1, py, px + pw, py + ph - 1, ' ', { bg: T.BG });
        this.#preview(screen, hit, px, py, pw, ph);
      }
    }
    const help = this.field === "results" ? "↑↓ 选择 · Enter 跳转 · / 编辑 · n 下一批 · r 重搜 · Ctrl+↑↓ 预览" : "Enter 搜索 · Tab 条件 · ← → 切换";
    put(footer, `Esc ${this.scan?.loading ? "取消" : "关闭"} · ${help}`, T.ACCENT);
  }

  #preview(screen, hit, x, y, width, height) {
    const date = Number.isFinite(hit.time) ? `${new Date(hit.time).getFullYear()}-${fmtDateTime(hit.time)}` : "无日期";
    const meta = `${choices.role[hit.role]} · ${choices.kind[hit.kind]} · ${date} · #${hit.seq} · ${hit.title}`;
    screen.text(x, y, truncate(line(meta), width), { fg: T.ACCENT });
    if (this.preview?.hit !== hit || this.preview.width !== width || this.preview.height !== height - 1) {
      const { rows, anchor } = previewLines(hit, width);
      this.preview = { hit, width, height: height - 1, rows, scroll: Math.max(0, anchor - Math.floor((height - 2) / 2)) };
      this.#scroll(0);
    }
    const p = this.preview;
    p.x = x; p.y = y;
    for (let i = 0; i < p.height; i++) {
      let col = x;
      for (const segment of p.rows[p.scroll + i] ?? []) {
        col = screen.text(col, y + 1 + i, segment.text, segment.highlight ? { fg: T.BG, bg: T.WARN, attrs: 1 } : { fg: T.TXT });
      }
    }
  }
}
