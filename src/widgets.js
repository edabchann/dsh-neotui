// widgets.js — Minimal widget layer: hit-testing, lists, scroll views, input,
// popups, context menus, status bar. Keyboard-first, with mouse hit-testing as an auxiliary path.
import { truncate, pad, strWidth, graphemes } from "./text.js";
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, isAbsolute } from "node:path";
import { T } from "./theme.js";

/** Circular cursor movement shared by every finite choice list. Text cursors
 * and scroll offsets deliberately do not use this helper. */
export function wrapIndex(index, length) {
  if (!Number.isFinite(length) || length <= 0) return 0;
  return ((index % length) + length) % length;
}

// Shared by context menus and fuzzy pickers. The title has priority over a
// long shortcut or hint; the caller owns the two outer border cells.
export function drawChoiceRow(screen, x, y, width, label, { selected, hint, fg = T.TXT, bg = T.BG2 } = {}) {
  if (width <= 0) return;
  const fill = selected ? T.MENUSEL : bg;
  screen.hline(x, x + width - 1, y, ' ', { bg: fill });
  const available = width - 2;
  const right = hint && available >= 12 ? truncate(hint, Math.floor(available * 0.45)) : '';
  const style = { fg: selected ? T.SELFG : fg, bg: fill, attrs: selected ? 1 : 0 };
  screen.text(x + 1, y, truncate(label, available - (right ? strWidth(right) + 2 : 0)), style);
  if (right) screen.text(x + width - 1 - strWidth(right), y, right, { fg: selected ? T.SELFG : T.DIM, bg: fill });
}

export class Widget {
  constructor({ x = 0, y = 0, w = 0, h = 0 } = {}) {
    this.x = x; this.y = y; this.w = w; this.h = h;
    this.visible = true;
  }
  inside(px, py) {
    return px >= this.x && px < this.x + this.w && py >= this.y && py < this.y + this.h;
  }
  hitTest(px, py) { return this.inside(px, py) ? this : null; }
  render() {}
  onMouse() { return false; }
  onKey() { return false; }
  onFocus() {}
  onBlur() {}
  dispose() {}
}

// ---- ScrollView: styled lines with vertical scroll ----

export class ScrollView extends Widget {
  constructor(opts = {}) {
    super(opts);
    this.lines = [];       // array of arrays of segs: {t, fg, bg, bold, italic, underline, strike, code, link}
    this.scrollY = 0;
    this.anchorLock = null; // click anchor held beyond maxScroll (fold at the tail)
    this.follow = opts.follow ?? true; // auto-follow the tail while pinned
    this.autoScroll = opts.autoScroll ?? false;
    this.onClick = opts.onClick ?? null;    // (y, ev) => bool
    this.onWheel = null;                    // optional custom wheel handler
    this.showScrollbar = opts.showScrollbar ?? true;
    this.title = opts.title ?? "";
    // Opt-in surfaces only. Ordinary prose, code and diff segments retain
    // their own inline colours and never imply a whole-row selection.
    this.bg = opts.bg;
    this.rowBg = opts.rowBg;
    this.rowFg = opts.rowFg;
  }
  setLines(lines, { keep = false } = {}) {
    const atBottom = this.autoScroll && this.follow && this.scrollY + this.h >= this.lines.length - 1 || (keep && this.scrollY + this.h >= this.lines.length);
    this.lines = lines;
    if (this.anchorLock != null) {
      // A click fold removed the tail content: hold the exact anchored
      // position even though the buffer now ends above it (no delayed snap).
      this.scrollY = this.anchorLock;
      if (this.scrollY <= Math.max(0, this.lines.length - this.h)) this.anchorLock = null;
    } else if (atBottom || this.scrollY > Math.max(0, this.lines.length - this.h)) {
      this.scrollY = Math.max(0, this.lines.length - this.h);
    }
  }
  contentHeight() { return Math.max(this.lines.length, 0); }
  maxScroll() { return Math.max(0, this.lines.length - this.h); }
  reveal(index) {
    if (index < 0 || this.h <= 0) return;
    const offset = Math.min(index, Math.max(this.scrollY, index - this.h + 1));
    this.scrollY = Math.max(0, Math.min(this.maxScroll(), offset));
  }
  scroll(dy) {
    const before = this.scrollY;
    this.anchorLock = null; // explicit scroll releases the click anchor
    this.scrollY = Math.max(0, Math.min(this.maxScroll(), this.scrollY + dy));
    this.follow = this.scrollY >= this.maxScroll(); // reaching the bottom re-follows
    return this.scrollY !== before;
  }
  render(screen) {
    if (!this.visible || this.w <= 0 || this.h <= 0) return;
    const y0 = this.y;
    const base = typeof this.bg === 'function' ? this.bg() : this.bg;
    for (let i = 0; i < this.h; i++) {
      const lineIdx = this.scrollY + i;
      const line = this.lines[lineIdx];
      const bg = line ? this.rowBg?.(lineIdx, line) ?? base : base;
      if (bg != null || !line) screen.hline(this.x, this.x + this.w - 1, y0 + i, ' ', { bg });
      if (!line) continue;
      const fg = this.rowFg?.(lineIdx, line);
      let px = this.x;
      for (const seg of line) {
        const w = strWidth(seg.t);
        if (w === 0) continue;
        if (px >= this.x + this.w) break;
        const style = {
          fg: fg ?? seg.fg, bg: seg.bg,
          attrs: (seg.bold ? 1 : 0) | (seg.dim ? 2 : 0) | (seg.italic ? 4 : 0) | (seg.underline ? 8 : 0) | (seg.strike ? 32 : 0) | (seg.reverse ? 16 : 0),
          link: seg.link,
        };
        let tx = seg.t;
        if (px + w > this.x + this.w) tx = truncate(tx, this.x + this.w - px);
        screen.text(px, y0 + i, tx, style);
        px += strWidth(tx);
      }
    }
    if (this.showScrollbar && this.lines.length > this.h) {
      const sbX = this.x + this.w - 1;
      const trackH = Math.max(1, this.h - 2);
      const total = Math.max(1, this.lines.length);
      const thumbH = Math.max(1, Math.floor(this.h * this.h / total));
      const frac = Math.min(1, this.scrollY / Math.max(1, this.maxScroll()));
      const thumbY = Math.floor((this.h - 2) * frac);
      for (let i = 0; i < this.h; i++) {
        const inThumb = i >= 1 + thumbY && i < 1 + thumbY + thumbH;
        const inTrack = i >= 1 && i < this.h - 1;
        screen.put(sbX, y0 + i, inThumb ? "█" : inTrack ? "░" : " ", { fg: inThumb ? T.SCROLLTHUMB : T.SCROLLTRACK });
      }
    }
    if (this.title) screen.text(this.x, y0, truncate(this.title, this.w), { fg: T.DIM, attrs: 8 });
  }
  onMouse(ev) {
    if (ev.kind === "wheel-up") return this.scroll(-3);
    if (ev.kind === "wheel-down") return this.scroll(3);
    // scrollbar interaction: click to jump, drag to scrub (nvim-style)
    if (this.showScrollbar && this.lines.length > this.h && ev.x === this.x + this.w - 1) {
      if (ev.kind === "press" && ev.button === 0) {
        this.scrubbing = true;
        this.#scrubTo(ev.y);
        return true;
      }
      if (ev.kind === "drag" && ev.button === 0 && this.scrubbing) {
        this.#scrubTo(ev.y);
        return true;
      }
      if (ev.kind === "release" && ev.button === 0 && this.scrubbing) {
        this.scrubbing = false;
        return true;
      }
      return this.scrubbing;
    }
    if (ev.kind === "press" && ev.button === 0) {
      if (this.onClick && this.onClick(ev.y - this.y + this.scrollY, ev)) return true;
      return false;
    }
    return false;
  }
  #scrubTo(ey) {
    this.anchorLock = null; // scrubbing releases the click anchor
    this.follow = this.scrollY >= this.maxScroll();
    const trackH = Math.max(1, this.h - 2);
    const total = Math.max(1, this.lines.length);
    const thumbH = Math.max(1, Math.floor(this.h * this.h / total));
    const ty = Math.max(0, Math.min(this.h - 2 - thumbH, ey - this.y - 1 - Math.floor(thumbH / 2)));
    const frac = this.h - 2 - thumbH > 0 ? ty / (this.h - 2 - thumbH) : 0;
    this.scrollY = Math.round(frac * this.maxScroll());
  }
}

// ---- List: selectable items over a ScrollView ----

export class List extends ScrollView {
  constructor(opts = {}) {
    super(opts);
    this.items = [];       // { text, sub, badge, badgeFg, data, lines? }
    this.selected = 0;
    this.onSelect = opts.onSelect ?? null;   // (item, ev) => void
    this.onContext = opts.onContext ?? null; // (item, ev) => void
    this.selFg = opts.selFg;
    this.selBg = opts.selBg;
    this.rowBg = i => i === this.selected ? this.selBg ?? T.MENUSEL : opts.rowBg?.(i, this.lines[i]);
    this.rowFg = i => i === this.selected ? this.selFg ?? T.SELFG : opts.rowFg?.(i, this.lines[i]);
    this.cursorFg = opts.cursorFg ?? T.CURSORFG;
    this.cursorBg = opts.cursorBg ?? T.CURSORBG;
    // Finite option lists wrap by default (↑ on the first reaches the last).
    this.wrap = opts.wrap ?? true;
  }
  setItems(items, { keepSelection = false } = {}) {
    this.items = items;
    if (!keepSelection || this.selected >= items.length) this.selected = Math.min(this.selected, items.length - 1);
    if (this.selected < 0) this.selected = 0;
    this.#rebuildLines();
    this.scrollToSelected();
  }
  #rebuildLines() {
    const w = Math.max(8, this.w - (this.showScrollbar ? 1 : 0));
    this.lines = this.items.map((it) => it.lines ?? this.itemLine(it, w));
  }
  itemLine(it, w) {
    const segs = [];
    if (it.badge) segs.push({ t: it.badge + " ", fg: it.badgeFg ?? T.ACCENT });
    segs.push({ t: truncate(it.text ?? "", Math.max(0, w - strWidth(it.sub ?? "") - (it.badge ? strWidth(it.badge) + 1 : 0))), bold: it.bold });
    if (it.sub) segs.push({ t: " " + truncate(it.sub, Math.min(24, w)), fg: T.DIM });
    return segs;
  }
  scrollToSelected() {
    if (this.items.length === 0) { this.selected = 0; this.scrollY = 0; return; }
    this.selected = Math.max(0, Math.min(this.items.length - 1, this.selected));
    this.reveal(this.selected);
  }
  move(delta) {
    if (this.items.length === 0) return false;
    const next = this.selected + delta;
    if (next < 0 || next >= this.items.length) {
      if (this.wrap) this.selected = wrapIndex(next, this.items.length);
      else return false;
    } else this.selected = next;
    this.scrollToSelected();
    return true;
  }
  onMouse(ev) {
    if (super.onMouse(ev)) return true;
    if (ev.kind === "press") {
      if (ev.button === 0) {
        const idx = ev.y - this.y + this.scrollY;
        if (idx >= 0 && idx < this.items.length) {
          this.selected = idx;
          this.onSelect?.(this.items[idx], ev);
          return true;
        }
      } else if (ev.button === 2) {
        const idx = ev.y - this.y + this.scrollY;
        if (idx >= 0 && idx < this.items.length) {
          this.selected = idx;
          this.onContext?.(this.items[idx], ev);
          return true;
        }
      }
    }
    return false;
  }
  onKey(ev) {
    if (ev.type !== "key") return false;
    switch (ev.name) {
      case "up": return this.move(-1);
      case "down": return this.move(1);
      case "pgup": return this.scroll(-this.h);
      case "pgdn": return this.scroll(this.h);
      case "home": this.selected = 0; this.scrollToSelected(); return true;
      case "end": this.selected = Math.max(0, this.items.length - 1); this.scrollToSelected(); return true;
      case "enter": if (this.items[this.selected]) this.onSelect?.(this.items[this.selected], ev); return true;
    }
    return false;
  }
}

// ---- Input line (cursor = code-point index; CJK-safe) ----

export class Input extends Widget {
  constructor(opts = {}) {
    super(opts);
    this.value = "";
    this.cursor = 0;             // grapheme index into value
    this.prompt = opts.prompt ?? "❯ ";
    this.onEnter = opts.onEnter ?? null;
    this.onChange = null;
    this.placeholder = opts.placeholder ?? "";
    this.fg = opts.fg;
    this.bg = opts.bg ?? -1;
    this.border = opts.border ?? T.BORDER2;
    this.multi = opts.multi ?? false;
    this.maxLines = opts.maxLines ?? 6;
    this.baseMaxLines = this.maxLines; // restored when the input collapses
    this.expanded = false;             // Ctrl+L: drop the line cap and fill the window
    this.app = opts.app ?? null;
    this.pendingPaste = null;          // large-paste stage 1: held-back clipboard text
    this.pasteMark = null;             // code-point span of the immutable "[已复制…]" token
    this.atomicMarks = [];             // other immutable spans, e.g. staged attachments
    this.selStart = null;              // drag-selection [start, end) code-point span
    this.selEnd = null;
    this.commands = opts.commands ?? []; // / command candidates: [{name, desc}]
    this.cmdOpen = false;              // the candidate bar is showing
    this.cmdIdx = 0;                   // highlighted candidate
    this.cmds = [];                    // filtered candidates
    this.fileRoot = null;              // completion base dir (session cwd)
    this.fileCands = [];               // file-path completion candidates
    this.atCands = [];                // @-mention candidates
    this.atIdx = 0;
    this.atLast = null;
    this.fileIdx = 0;
    this.onChange = opts.onChange ?? null;
    this.allowEmptyEnter = opts.allowEmptyEnter ?? false;
    this.history = [];
    this.histIdx = -1;
    this.masked = opts.masked ?? false;  // secret fields render •••• instead of the value
    this.undoStack = [];                 // {value,cursor,selStart,selEnd} snapshots (user edits)
    this.redoStack = [];
  }
  #cps() { return graphemes(this.value); }             // user-perceived characters
  /** Visual rows for multi-line input: logical lines wrapped at the width. */
  #visualRows() {
    const inner0 = Math.max(1, this.w - strWidth(this.prompt) - 2);
    const innerN = Math.max(1, this.w - 2);
    const rows = [];
    const cps = this.#cps();
    let text = "", width = 0, limit = inner0, start = 0;
    for (let i = 0; i < cps.length; i++) {
      const ch = cps[i];
      if (ch === "\n") {
        rows.push({ text, start, end: i, limit });
        text = ""; width = 0; limit = innerN; start = i + 1;
        continue;
      }
      const cw = strWidth(ch);
      if (width + cw > limit && width > 0) {
        rows.push({ text, start, end: i, limit });
        text = ""; width = 0; limit = innerN; start = i;
      }
      text += ch; width += cw;
    }
    rows.push({ text, start, end: cps.length, limit });
    return rows;
  }
  /** [visualRow, display-col] of the cursor in wrapped coordinates. */
  #cursorVisual() {
    const rows = this.#visualRows();
    const cursor = Math.max(0, Math.min(this.cursor, this.#cps().length));
    for (let ri = 0; ri < rows.length; ri++) {
      const r = rows[ri];
      if (cursor >= r.start && cursor <= r.end) {
        const before = graphemes(r.text).slice(0, cursor - r.start);
        return { row: ri, col: before.reduce((w, ch) => w + strWidth(ch), 0) };
      }
    }
    const last = rows[rows.length - 1];
    return { row: rows.length - 1, col: strWidth(last.text) };
  }
  /** Code-point index of the nearest position at a visual [row, col]. */
  #indexAtVisual(row, col) {
    const rows = this.#visualRows();
    const r = rows[Math.max(0, Math.min(row, rows.length - 1))];
    const cps = graphemes(r.text);
    let w = 0, j = 0;
    for (; j < cps.length; j++) {
      const cw = strWidth(cps[j]);
      if (col < w + cw / 2) break;
      w += cw;
    }
    return r.start + j;
  }
  /** Rendered height: 1, or wrapped rows capped at maxLines when multi. */
  height() { return this.multi ? Math.max(1, Math.min(this.maxLines, this.#visualRows().length)) : 1; }
  setValue(v, opts = {}) {
    this.fileLast = null; // any value change resets file-completion cycling
    this.atLast = null;
    this.#touch();
    this.value = String(v);
    this.cursor = this.#cps().length;
    this.selectAll = Boolean(opts.select);  // first insert/text replaces the whole value
    this.#updateCmds();
    this.onChange?.();
  }
  insertAtomic(text, id = null) {
    const at = this.selectAll ? 0 : this.cursor;
    this.insert(text);
    this.atomicMarks.push({ start: at, end: at + graphemes(text).length, id });
    this.#snapCursor(1);
  }
  removeAtomic(id) {
    const m = this.atomicMarks.find((x) => x.id === id); if (!m) return false;
    this.#edit(m.start, m.end, ""); return true;
  }
  insert(text) {
    const at = this.selectAll ? 0 : this.cursor;
    if (this.selectAll) {
      this.selectAll = false;
      this.value = "";
      this.cursor = 0;
      this.#touch();
    }
    this.#edit(at, at, text);
  }
  /**
   * The workspace-relative query for a typed directory spelling, or null when
   * the token addresses something the Host's workspace-root-relative file index
   * cannot answer (`/abs`, `~`, `..`): those stay genuinely local.
   */
  #hostQuery(dirDisplay) {
    let value = String(dirDisplay ?? "");
    while (value.startsWith("./")) value = value.slice(2);
    if (value === "." ) return "";
    if (value.startsWith("/") || value.startsWith("~") || value.split("/").includes("..")) return null;
    return value;
  }

  /**
   * Candidate names for one directory, from the HOST when it can answer.
   *
   *  - `string[]`  candidates (directories keep a trailing "/")
   *  - `"pending"` the Host query is in flight; `retry` runs the completion
   *                again once it lands, so the first Tab press still completes
   *  - `null`      the Host cannot answer here — the caller scans locally
   *
   * The Host owns the workspace, so a remote deployment never sees this
   * machine's files; a host that answers "no candidates" is trusted (no local
   * fallback) — only an unusable/failed host surface falls back.
   */
  #hostNames(dirDisplay, token, retry) {
    const files = this.app?.files;
    const fallback = this.app?.localHost === false || this.app?.api?.modern ? [] : null;
    if (files?.usable !== true) return fallback;
    if (this.#hostQuery(dirDisplay) === null) return fallback;
    const query = String(token ?? "");
    const cached = files.peekRefs(query);
    if (cached === null) {
      // First Tab for this token: ask the Host, then complete from its answer.
      const snapshot = this.value;
      const session = this.app.currentSession;
      void files.references(query).then((result) => {
        if (this.value !== snapshot || this.app.currentSession !== session) return;
        if (result.ok) retry();
      }).catch(() => {});
      return "pending";
    }
    // The Host echoes the typed directory prefix in every candidate path, so
    // the name is what follows it — exactly what the insertion code expects.
    const prefix = String(dirDisplay ?? "");
    const names = [];
    for (const item of cached) {
      if (!item || typeof item.path !== "string") continue;
      const relative = item.path.startsWith(prefix) ? item.path.slice(prefix.length) : item.path;
      if (relative === "") continue;
      names.push(item.dir === true ? `${relative}/` : relative);
    }
    return names;
  }

  /** @-mention completion: the token after "@" is completed against the
   *  session cwd (dir scans stay bounded); Tab cycles the candidates. */
  #completeAtMention() {
    const cps = this.#cps();
    const before = cps.slice(0, this.cursor).join("");
    const m = /(?<=^|\s)@([^\s]*)$/.exec(before);
    if (!m) return false;
    const token = m[1];
    if (!token) return false;
    const root = this.fileRoot ?? process.cwd();
    const slash = token.lastIndexOf("/");
    const dirPart = slash < 0 ? root : (token.startsWith("/") || token.startsWith(".") || token.startsWith("~") ? token.slice(0, slash) : join(root, token.slice(0, slash)));
    const base = token.slice(slash + 1);
    const dirResolved = token.startsWith("~") ? join(homedir(), dirPart.slice(1)) : dirPart;
    // An unchanged line with a candidate list already in hand only CYCLEs: no
    // Host round trip, exactly like the local scan used to behave.
    const cycling = this.atLast === this.value && this.atCands.length > 1;
    if (!cycling) {
      // Host-indexed candidates first: `fileReferences/list` is the Host's own
      // @-mention surface (`[{path, kind}]`, workspace-root relative).
      const hosted = this.#hostNames(token.slice(0, slash + 1), token, () => this.#completeAtMention());
      if (hosted === "pending") return true;
      let names;
      if (hosted !== null) {
        names = hosted.slice(0, 12);
      } else {
        names = [];
        try {
          names = readdirSync(dirResolved, { withFileTypes: true })
            .filter((e) => e.name.startsWith(base) && (base.startsWith(".") ? e.name.startsWith(".") : !e.name.startsWith(".")))
            .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
            .slice(0, 12)
            .map((e) => `${e.isDirectory() ? e.name + "/" : e.name}`);
        } catch { names = []; }
      }
      // Falling back to the live value's own list when it is already complete.
      if (!names.length) {
        if (this.atCands.length === 1 && this.atCands[0] === (slash >= 0 ? token.slice(slash + 1) : token)) return false;
        this.atCands = [];
        return false;
      }
      this.atCands = names;
      this.atIdx = 0;
    } else {
      this.atIdx = (this.atIdx + 1) % this.atCands.length;
    }
    const name = this.atCands[this.atIdx];
    const dirDisplay = slash >= 0 ? token.slice(0, slash + 1) : "";
    const repl = `@${dirDisplay}${name}`;
    const head = before.slice(0, m.index) + "@"; // keep the space before the @
    const tail = cps.slice(this.cursor).join("");
    const next = head + dirDisplay + name + tail;
    this.setValue(next);
    this.cursor = graphemes(head + dirDisplay + name).length;
    this.atLast = next;
    return true;
  }

  /** File-path completion: Tab completes the token before the caret when it
   *  looks like a path (contains "/" or starts with "."/"~"). Repeated Tab
   *  cycles the candidates; directories complete with a trailing "/". */
  #completeFile() {
    const cps = this.#cps();
    const before = cps.slice(0, this.cursor).join("");
    const m = /([^\s\n]*)$/.exec(before);
    const token = m ? m[1] : "";
    if (!token || token.startsWith("/") || token.includes("\n")) return false;
    const pathy = token.includes("/") || token.startsWith(".") || token.startsWith("~");
    if (!pathy) return false;
    const root = this.fileRoot ?? process.cwd();
    let dirPart, base;
    if (token.startsWith("~")) {
      const tail = token.slice(1);
      const cut = tail.indexOf("/");
      dirPart = cut < 0 ? (base = "", homedir()) : (base = tail.slice(cut + 1), join(homedir(), tail.slice(0, cut)));
    } else if (token.startsWith("/")) {
      const cut = token.lastIndexOf("/");
      dirPart = cut <= 0 ? "/" : token.slice(0, cut);
      base = token.slice(cut + 1);
    } else {
      const cut = token.lastIndexOf("/");
      dirPart = cut < 0 ? root : (cut === 0 ? "/" : token.slice(0, cut));
      base = token.slice(cut + 1);
      if (cut < 0) {} else if (!isAbsolute(dirPart)) dirPart = join(root, dirPart);
    }
    if (dirPart.startsWith("~")) dirPart = join(homedir(), dirPart.slice(1));
    if (!isAbsolute(dirPart)) dirPart = join(root, dirPart);
    // An unchanged line with candidates in hand only cycles (see the mention path).
    if (this.fileLast === this.value && this.fileCands.length > 1) {
      this.fileIdx = (this.fileIdx + 1) % this.fileCands.length;
    } else {
      // The typed spelling's directory part doubles as the Host query; `/abs`
      // and `~` tokens stay local (the Host index is workspace-root relative).
      const typedDir = (() => {
        const cut = token.lastIndexOf("/");
        if (cut < 0) return "";
        return token.slice(0, cut + 1);
      })();
      const hosted = this.#hostNames(typedDir, token, () => this.#completeFile());
      if (hosted === "pending") return true;
      let names;
      if (hosted !== null) {
        names = hosted;
      } else {
        names = [];
        try {
          names = readdirSync(dirPart, { withFileTypes: true })
            .filter((e) => e.name.startsWith(base) && (base.startsWith(".") ? e.name.startsWith(".") : !e.name.startsWith(".")))
            .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
            .map((e) => e.isDirectory() ? e.name + "/" : e.name);
        } catch { names = []; }
      }
      if (!names.length) { this.fileCands = []; this.fileLast = null; return false; }
      this.fileCands = names;
      this.fileIdx = 0;
    }
    const name = this.fileCands[this.fileIdx];
    // keep the user's own spelling ("./" stays "./", "~/x" stays "~/x")
    const slash = token.lastIndexOf("/");
    const dirDisplay = slash >= 0 ? token.slice(0, slash + 1) : "";
    const replace = `${dirDisplay}${name}`;
    const head = before.slice(0, before.length - token.length);
    const tail = cps.slice(this.cursor).join("");
    const next = head + replace + tail;
    this.setValue(next);
    this.cursor = graphemes(head + replace).length;
    this.fileLast = next; // built by completion: unchanged → cycle on Tab
    return true;
  }

  /** The / command candidate bar opens while the value is a bare "/…" prefix. */
  #updateCmds() {
    const v = this.value;
    if (v.startsWith("/") && !v.includes(" ") && !v.includes("\n")) {
      this.cmds = this.commands.filter((c) => c.name.startsWith(v));
      if (this.cmds.length > 0) {
        this.cmdOpen = true;
        if (this.cmdIdx >= this.cmds.length) this.cmdIdx = 0;
        return;
      }
    }
    this.cmdOpen = false;
    this.cmdIdx = 0;
    this.cmds = [];
  }
  /** EVERY edit goes through here so the immutable paste token behaves as
   *  one unit: deleting any part of it removes it whole, typing inside it
   *  replaces it, edits elsewhere just shift it. Always notifies onChange —
   *  the second-paste swap must reflow the layout just like typing. */
  #edit(from, to, text = "") {
    this.fileLast = null;
    this.#pushUndo();
    this.selStart = this.selEnd = null; // edits consume the selection
    const cps = this.#cps();
    const t = graphemes(text);
    const atomic = this.atomicMarks.find((x) => to > x.start && from < x.end);
    if (atomic) { from = Math.min(from, atomic.start); to = Math.max(to, atomic.end); this.atomicMarks = this.atomicMarks.filter((x) => x !== atomic); }
    for (const mark of this.atomicMarks) { if (to <= mark.start) { const delta = graphemes(text).length - (to - from); mark.start += delta; mark.end += delta; } }
    const m = this.pasteMark;
    if (m && to > m.start && from < m.end) {
      // the edit touches the token: apply it over the whole token span
      const lo = Math.min(from, m.start);
      const hi = Math.max(to, m.end);
      cps.splice(lo, hi - lo, ...t);
      this.cursor = lo + t.length;
      this.pasteMark = null;
      this.pendingPaste = null;
      this.value = cps.join("");
      this.#updateCmds();
      this.onChange?.();
      return;
    }
    if (m && to <= m.start) {
      const delta = t.length - (to - from);
      m.start += delta; m.end += delta;
    }
    cps.splice(from, to - from, ...t);
    this.cursor = from + t.length;
    this.value = cps.join("");
    this.#updateCmds();
    this.onChange?.();
  }
  #deleteAt(idx) {
    this.#edit(idx, idx + 1);
  }
  /** Scroll offset that keeps the cursor's visual row inside the window. */
  #scrollStart(h) {
    const rows = this.#visualRows();
    const { row } = this.#cursorVisual();
    const maxStart = Math.max(0, rows.length - this.maxLines);
    let start = this.scrollY ?? 0;
    if (row < start) start = row;
    else if (row >= start + h) start = row - h + 1;
    start = Math.max(0, Math.min(maxStart, start));
    this.scrollY = start;
    return start;
  }
  render(screen) {
    if (this.w <= 0) { this.cursorCell = null; return; }
    if (!this.multi) {
      // single-line: horizontal scroll (search/rename/picker inputs)
      screen.fillRect(this.x, this.y, this.x + this.w - 1, this.y, " ", { bg: this.bg });
      const prompt = truncate(this.prompt, this.w - 1);
      const promptW = strWidth(prompt);
      const inner = Math.max(0, this.w - promptW - 2);
      screen.text(this.x, this.y, prompt, { fg: T.ACCENT, bg: this.bg });
      if (this.value === "" && this.placeholder) {
        screen.text(this.x + promptW, this.y, truncate(this.placeholder, inner), { fg: T.FAINT, bg: this.bg });
        this.cursorCell = { x: this.x + promptW, y: this.y };
        return;
      }
      const cps = this.#cps();
      const before = cps.slice(0, this.cursor).join("");
      const cx = strWidth(before);
      const desiredCol = Math.max(0, cx - Math.max(1, inner - 1));
      let startIdx = 0, startCol = 0;
      while (startIdx < cps.length && startCol + strWidth(cps[startIdx]) <= desiredCol) {
        startCol += strWidth(cps[startIdx]);
        startIdx++;
      }
      const visible = truncate(cps.slice(startIdx).join(""), inner);
      const drawn = this.masked ? "•".repeat(graphemes(visible).length) : visible;
      screen.text(this.x + promptW, this.y, drawn, { fg: this.fg ?? T.TXT, bg: this.bg });
      this.cursorCell = { x: this.x + promptW + Math.min(inner, Math.max(0, cx - startCol)), y: this.y };
      return;
    }
    // multi-line: auto-wrap + scroll window that follows the cursor
    const rows = this.#visualRows();
    const h = Math.min(this.maxLines, rows.length);
    screen.fillRect(this.x, this.y, this.x + this.w - 1, this.y + h - 1, " ", { bg: this.bg });
    if (this.value === "" && this.placeholder) {
      screen.text(this.x, this.y, this.prompt, { fg: T.ACCENT, bg: this.bg });
      screen.text(this.x + strWidth(this.prompt), this.y, truncate(this.placeholder, this.w - strWidth(this.prompt) - 2), { fg: T.FAINT, bg: this.bg });
      this.cursorCell = { x: this.x + strWidth(this.prompt), y: this.y };
      return;
    }
    const { row: curRow, col: curCol } = this.#cursorVisual();
    const start = this.#scrollStart(h);
    for (let ri = start; ri < Math.min(rows.length, start + h); ri++) {
      const r = rows[ri];
      const y = this.y + (ri - start);
      const drawn = this.masked ? "•".repeat(graphemes(r.text).length) : r.text;
      if (ri === 0) {
        screen.text(this.x, y, this.prompt, { fg: T.ACCENT, bg: this.bg });
        screen.text(this.x + strWidth(this.prompt), y, drawn, { fg: this.fg ?? T.TXT, bg: this.bg });
      } else {
        screen.text(this.x + 1, y, drawn, { fg: this.fg ?? T.TXT, bg: this.bg });
      }
    }
    // drag-selection highlight: invert the selected columns per wrapped row
    if (this.selStart !== null && this.selEnd !== null && this.selEnd > this.selStart) {
      for (let ri = start; ri < Math.min(rows.length, start + h); ri++) {
        const r = rows[ri];
        const lo = Math.max(r.start, this.selStart);
        const hi = Math.min(r.end, this.selEnd);
        if (lo >= hi) continue;
        const rowY = this.y + (ri - start);
        const text = graphemes(r.text);
        const preW = strWidth(text.slice(0, lo - r.start).join(""));
        const selW = strWidth(text.slice(lo - r.start, hi - r.start).join(""));
        const x0 = this.x + (ri === 0 ? strWidth(this.prompt) : 1) + preW;
        screen.invertRect(x0, rowY, Math.min(this.x + this.w - 1, x0 + Math.max(0, selW - 1)), rowY);
      }
    }
    // Native terminal caret (blinking bar) is positioned by the app after the
    // frame; store the cell it should occupy (the char at the cursor index).
    const curY = this.y + (curRow - start);
    const curX = curRow === 0 ? this.x + strWidth(this.prompt) + curCol : this.x + 1 + curCol;
    this.cursorCell = { x: Math.min(this.x + this.w - 1, curX), y: Math.min(this.y + h - 1, curY) };
  }
  onMouse(ev) {
    if (ev.kind === "press" && ev.button === 0) {
      if (this.multi) {
        const h = this.height();
        const start = this.scrollY ?? 0;
        const row = start + Math.max(0, Math.min(h - 1, ev.y - this.y));
        const rx = ev.x - this.x - (row === 0 ? strWidth(this.prompt) : 1);
        this.cursor = this.#indexAtVisual(row, Math.max(0, rx));
        this.#snapCursor();
      } else {
        const rx = ev.x - this.x - strWidth(this.prompt);
        let w = 0, idx = 0;
        for (const ch of this.#cps()) {
          const cw = strWidth(ch);
          if (rx < w + cw / 2) break;
          w += cw;
          idx++;
        }
        this.cursor = idx;
        this.#snapCursor();
      }
      // press anchors a drag-selection at the cursor
      this.selStart = this.cursor;
      this.selEnd = this.cursor;
      return true;
    }
    if ((ev.kind === "drag" || ev.kind === "release") && ev.button === 0 && this.selStart !== null) {
      // extend the selection with the pointer (clamped to the text)
      if (this.multi) {
        const h = this.height();
        const start = this.scrollY ?? 0;
        const row = start + Math.max(0, Math.min(h - 1, ev.y - this.y));
        const rx = ev.x - this.x - (row === 0 ? strWidth(this.prompt) : 1);
        this.cursor = this.#indexAtVisual(row, Math.max(0, rx));
      } else {
        const rx = ev.x - this.x - strWidth(this.prompt);
        let w = 0, idx = 0;
        for (const ch of this.#cps()) {
          const cw = strWidth(ch);
          if (rx < w + cw / 2) break;
          w += cw;
          idx++;
        }
        this.cursor = idx;
      }
      this.#snapCursor();
      this.selEnd = this.cursor;
      if (this.selEnd < this.selStart) { const t = this.selStart; this.selStart = this.selEnd; this.selEnd = t; }
      return true;
    }
    return false;
  }
  /** The paste token is a single cursor unit: the caret never rests inside
   *  its span — LEFT from the end hops to its start, RIGHT from the start
   *  hops to its end, and clicks/moves snap to the nearest boundary.
   *  dir: -1 = leftward movement → start, +1 = rightward → end, 0 = nearest. */
  #snapCursor(dir = 0) {
    const marks = [...this.atomicMarks, ...(this.pasteMark ? [this.pasteMark] : [])];
    const m = marks.find((x) => this.cursor > x.start && this.cursor < x.end);
    if (!m) return;
    if (this.cursor > m.start && this.cursor < m.end) {
      if (dir < 0) this.cursor = m.start;
      else if (dir > 0) this.cursor = m.end;
      else this.cursor = this.cursor - m.start < m.end - this.cursor ? m.start : m.end;
    }
  }
  /** Cancel the held-back paste AND its token. */
  #touch() { this.pendingPaste = null; this.pasteMark = null; }
  /** Claude-Code-style two-stage paste: the first Ctrl+Shift+V of a large
   *  clipboard shows a "[已复制 N 行内容]" placeholder — an IMMUTABLE token:
   *  deleting/typing into it consumes it whole, edits around it keep it, and
   *  pasting the same content again replaces exactly that token. */
  #paste(text) {
    text = String(text ?? "");
    const large = text.includes("\n") || text.length > 300;
    if (large) {
      if (this.pendingPaste && this.pendingPaste.text === text) {
        const full = this.pendingPaste.text;
        const m = this.pasteMark;
        this.#touch();
        if (m) this.#edit(m.start, m.end, full);
        else this.insert(full);
        this.app?.toast?.("已粘贴完整内容");
        return true;
      }
      const lines = text.split("\n").length;
      const placeholder = `[已复制 ${lines} 行内容]`;
      const at = this.selectAll ? 0 : this.cursor;
      this.insert(placeholder);
      this.pasteMark = { start: at, end: at + graphemes(placeholder).length };
      this.pendingPaste = { text };
      this.app?.toast?.("再次 Ctrl+Shift+V 粘贴完整内容（Ctrl+L 展开输入栏）");
      return true;
    }
    this.#touch();
    this.insert(text);
    return true;
  }
  #copySelection() {
    // Both the configurable copy binding and Ctrl+Shift+C reach this path.
    if (this.masked) return true;
    if (this.selStart !== null && this.selEnd !== null && this.selEnd > this.selStart) {
      const text = this.#cps().slice(this.selStart, this.selEnd).join("");
      this.selStart = this.selEnd = null;
      this.app?.copyText?.(text);
    } else {
      this.app?.toast?.("先用鼠标拖动选中要复制的内容");
    }
    return true;
  }
  #toggleExpanded() {
    this.expanded = !this.expanded;
    this.maxLines = this.expanded ? 1000 : this.baseMaxLines;
    this.onChange?.();
    this.app?.toast?.(this.expanded ? "输入栏已展开（Ctrl+L 折叠）" : "输入栏已折叠（Ctrl+L 展开）");
    return true;
  }
  #record() { return { value: this.value, cursor: this.cursor, selStart: this.selStart, selEnd: this.selEnd }; }
  #pushUndo() {
    this.undoStack.push(this.#record());
    if (this.undoStack.length > 200) this.undoStack.shift();
    this.redoStack = [];
  }
  #applySnapshot(snap) {
    this.value = snap.value;
    this.cursor = Math.max(0, Math.min(snap.cursor, this.#cps().length));
    this.selStart = snap.selStart;
    this.selEnd = snap.selEnd;
    this.selectAll = false;
    this.#touch();
    this.#snapCursor();
    this.#updateCmds();
    this.onChange?.();
  }
  #undo() {
    if (!this.undoStack.length) { this.app?.toast?.("没有可撤销的操作"); return true; }
    this.redoStack.push(this.#record());
    this.#applySnapshot(this.undoStack.pop());
    return true;
  }
  #redo() {
    if (!this.redoStack.length) { this.app?.toast?.("没有可重做的操作"); return true; }
    this.undoStack.push(this.#record());
    this.#applySnapshot(this.redoStack.pop());
    return true;
  }
  onKey(ev) {
    if (ev.type === "text" || ev.type === "paste") { return this.#paste(ev.text ?? ""); }
    if (ev.type !== "key") return false;
    const inputHit = this.app?.inputBindingFor?.(ev) ?? null;
    if (inputHit?.id === "copyInput") return this.#copySelection();
    if (inputHit?.id === "expandInput") return this.#toggleExpanded();
    if (inputHit?.id === "undoInput") return this.#undo();
    if (inputHit?.id === "redoInput") return this.#redo();
    switch (ev.name) {
      case "backspace":
        if (this.cursor > 0) this.#edit(this.cursor - 1, this.cursor);
        return true;
      case "delete":
        if (this.cursor < this.#cps().length) this.#edit(this.cursor, this.cursor + 1);
        return true;
      case "left": this.selectAll = false; this.selStart = this.selEnd = null; this.cursor = Math.max(0, this.cursor - 1); this.#snapCursor(-1); return true;
      case "right": this.selectAll = false; this.selStart = this.selEnd = null; this.cursor = Math.min(this.#cps().length, this.cursor + 1); this.#snapCursor(1); return true;
      case "home": {
        this.selStart = this.selEnd = null;
        if (this.multi) { const rows = this.#visualRows(); const { row } = this.#cursorVisual(); this.cursor = rows[row].start; }
        else this.cursor = 0;
        this.#snapCursor();
        return true;
      }
      case "end": {
        this.selStart = this.selEnd = null;
        if (this.multi) { const rows = this.#visualRows(); const { row } = this.#cursorVisual(); this.cursor = rows[row].end; }
        else this.cursor = this.#cps().length;
        this.#snapCursor();
        return true;
      }
      case "up": {
        this.selStart = this.selEnd = null;
        if (this.cmdOpen && this.cmds.length) {
          this.cmdIdx = (this.cmdIdx - 1 + this.cmds.length) % this.cmds.length;
          this.onChange?.();
          return true;
        }
        if (this.multi) {
          const rows = this.#visualRows();
          const { row, col } = this.#cursorVisual();
          if (row > 0) { this.cursor = this.#indexAtVisual(row - 1, col); this.#snapCursor(); return true; }
          // at the first visual row: ↑ walks the history like other clients
        }
        if (this.history.length) {
          this.histIdx = this.histIdx < 0 ? this.history.length - 1 : Math.max(0, this.histIdx - 1);
          this.setValue(this.history[this.histIdx] ?? "");
        }
        return true;
      }
      case "down": {
        this.selStart = this.selEnd = null;
        if (this.cmdOpen && this.cmds.length) {
          this.cmdIdx = (this.cmdIdx + 1) % this.cmds.length;
          this.onChange?.();
          return true;
        }
        if (this.multi) {
          const rows = this.#visualRows();
          const { row, col } = this.#cursorVisual();
          if (row < rows.length - 1) { this.cursor = this.#indexAtVisual(row + 1, col); this.#snapCursor(); return true; }
          // at the last visual row: ↓ walks the history forward
        }
        if (this.histIdx >= 0) {
          this.histIdx++;
          if (this.histIdx >= this.history.length) { this.histIdx = -1; this.setValue(""); }
          else this.setValue(this.history[this.histIdx]);
        }
        return true;
      }
      case "tab":
        // Secret values may look like paths or mentions. Never send them to
        // a Host file-reference lookup, even if the field has an app object.
        if (this.masked) return true;
        if (this.cmdOpen && this.cmds.length) {
          // Tab completes the highlighted / command candidate
          const c = this.cmds[this.cmdIdx];
          this.setValue(c.name + " ");
          this.cmdOpen = false;
          return true;
        }
        if (this.#completeAtMention()) return true;
        return this.#completeFile();
      case "char":
        if (ev.ctrl) {
          switch (ev.key) {
            case "j": if (this.multi) { this.insert("\n"); return true; } return false;
            case "c": {
              if (ev.shift) return this.#copySelection();
              // plain Ctrl+C keeps ONE meaning here: clear the input
              this.#pushUndo();
              this.#touch();
              this.value = "";
              this.cursor = 0;
              this.selectAll = false;
              this.onChange?.();
              this.app?.toast?.("已清空输入栏");
              return true;
            }
            case "u": this.#edit(0, this.cursor); return true;
            case "k": this.#edit(this.cursor, this.#cps().length); return true;
            case "l": return this.#toggleExpanded();
            case "a": this.cursor = 0; return true;
            case "e": this.cursor = this.#cps().length; return true;
            case "w": {
              const cps = this.#cps();
              let idx = this.cursor;
              while (idx > 0 && /\s/.test(cps[idx - 1])) idx--;
              while (idx > 0 && !/\s/.test(cps[idx - 1])) idx--;
              cps.splice(idx, this.cursor - idx);
              this.value = cps.join("");
              this.cursor = idx;
              this.onChange?.();
              return true;
            }
          }
          return false;
        }
        this.insert(ev.text);
        return true;
      case "enter":
        if (ev.shift && this.multi) { this.insert("\n"); return true; }  // Shift+Enter = newline
        if (this.value.trim() === "" && !(typeof this.allowEmptyEnter === 'function' ? this.allowEmptyEnter() : this.allowEmptyEnter)) return false;
        if (this.beforeEnter && !this.beforeEnter(this.value)) return true;
        const v = this.value;
        this.#touch();
        // A submitted draft is finished: undo history starts fresh (web parity).
        this.undoStack = [];
        this.redoStack = [];
        if (!this.masked && !this.manageHistory) this.history.push(v);
        this.histIdx = -1;
        this.value = "";
        this.cursor = 0;
        this.onChange?.();
        this.onEnter?.(v);
        return true;
    }
    return false;
  }
}

// ---- Popup (modal) ----

export class Popup extends Widget {
  constructor(opts = {}) {
    super(opts);
    this.title = opts.title ?? "";
    this.lines = opts.lines ?? [];   // styled line arrays
    this.buttons = opts.buttons ?? []; // { label, action, key, style }
    this.btnIdx = 0;
    this.onAction = opts.onAction ?? null;
    this.fg = opts.fg;
    this.rowBg = opts.rowBg;
    // opt-in vertical scrolling: content longer than the box scrolls with
    // PgUp/PgDn/up/down/wheel instead of being clipped away
    this.scrollable = opts.scrollable ?? false;
    this.scrollY = 0;
  }
  contentRows() {
    // rows between the border and the buttons row
    return Math.max(0, this.h - 2 - (this.buttons.length ? 1 : 0));
  }
  maxScroll() {
    return Math.max(0, this.lines.length - this.contentRows());
  }
  // Rendering and hit testing must agree even if a narrow modal cannot fit
  // every full label. Preserve the active action if only one can be shown.
  #buttonLayout() {
    const width = this.w - 4;
    if (!this.buttons.length || this.h < 3 || width <= 0) return [];
    const total = this.buttons.reduce((n, b) => n + strWidth(b.label) + 3, -1);
    const perButton = total <= width ? width : Math.floor((width + 1) / this.buttons.length) - 1;
    const onlyActive = perButton < 4;
    const buttons = [];
    let x = this.x + 2;
    for (let i = 0; i < this.buttons.length; i++) {
      if (onlyActive && i !== this.btnIdx) continue;
      const max = onlyActive ? width : perButton;
      const label = truncate(` ${this.buttons[i].label} `, max);
      buttons.push({ x, label, i });
      x += strWidth(label) + 1;
    }
    return buttons;
  }
  render(screen) {
    if (this.w < 1 || this.h < 1) return;
    screen.fillRect(this.x, this.y, this.x + this.w - 1, this.y + this.h - 1, " ", { bg: T.BG2 });
    screen.box(this.x, this.y, this.x + this.w - 1, this.y + this.h - 1, { fg: this.fg ?? T.ACCENT, bg: T.BG2 }, this.title);
    let ly = this.y + 1;
    const draw = (line, idx) => {
      const bg = this.rowBg?.(idx, line);
      if (bg != null) screen.hline(this.x + 1, this.x + this.w - 2, ly, ' ', { bg });
      if (Array.isArray(line)) {
        // styled line: array of segments
        let px = this.x + 2;
        for (const seg of line) {
          if (typeof seg !== "object" || seg === null || typeof seg.t !== "string") continue;
          const tx = truncate(seg.t, this.x + this.w - 2 - px);
          if (tx) screen.text(px, ly, tx, {
            fg: seg.fg ?? T.TXT, bg: seg.bg,
            attrs: (seg.bold ? 1 : 0) | (seg.italic ? 4 : 0) | (seg.underline ? 8 : 0),
          });
          px += strWidth(tx);
        }
      } else {
        screen.text(this.x + 2, ly, truncate(String(line), this.w - 4), { fg: T.TXT });
      }
      ly++;
    };
    const avail = this.contentRows();
    const start = this.scrollable ? (this.scrollY = Math.max(0, Math.min(this.scrollY, this.maxScroll()))) : 0;
    for (let i = start; i < Math.min(start + avail, this.lines.length); i++) draw(this.lines[i], i);
    if (this.scrollable && this.maxScroll() > 0 && avail > 0) {
      const hint = truncate(` ${start > 0 ? '↑' : ''}${start < this.maxScroll() ? '↓' : ''} ${start + avail}/${this.lines.length} `, this.w - 4);
      screen.text(this.x + this.w - 2 - strWidth(hint), this.y + this.h - 1, hint, { fg: T.ACCENT, bg: T.BG2 });
    }
    for (const { x, label, i } of this.#buttonLayout()) {
      const sel = i === this.btnIdx;
      screen.text(x, this.y + this.h - 2, label, {
        fg: sel ? T.SELFG : T.TXT, bg: sel ? T.MENUSEL : T.PANEL, attrs: sel ? 1 : 0,
      });
    }
  }
  onMouse(ev) {
    if (this.scrollable) {
      if (ev.kind === "wheel-up") { this.scrollY = Math.max(0, this.scrollY - 3); return true; }
      if (ev.kind === "wheel-down") { this.scrollY = Math.min(this.maxScroll(), this.scrollY + 3); return true; }
    }
    if (ev.kind === "press" && ev.button === 0 && ev.y === this.y + this.h - 2) {
      for (const { x, label, i } of this.#buttonLayout()) {
        if (ev.x >= x && ev.x < x + strWidth(label)) {
          this.onAction?.(this.buttons[i], i);
          return true;
        }
      }
    }
    return false;
  }
  /** Activate a button whose label carries a "(y)"-style accelerator letter
   *  from either a text event (non-CSI-u terminals) or a char key event. */
  #accelerator(ev) {
    const ch = ev.type === "text" ? String(ev.text ?? "").trim().toLowerCase()
      : (ev.name === "char" && !ev.ctrl && !ev.alt ? String(ev.key ?? "").toLowerCase() : "");
    if (ch.length !== 1) return false;
    const idx = this.buttons.findIndex(b => String(b?.label ?? '').toLowerCase().includes(`(${ch.toLowerCase()})`));
    if (idx < 0) return false;
    this.btnIdx = idx;
    this.onAction?.(this.buttons[idx], idx);
    return true;
  }
  onKey(ev) {
    if (ev.type !== "key" && ev.type !== "text") return false;
    if (this.#accelerator(ev)) return true;
    if (ev.type !== "key") return false;
    if (this.scrollable) {
      if (ev.name === "up") { this.scrollY = Math.max(0, this.scrollY - 1); return true; }
      if (ev.name === "down") { this.scrollY = Math.min(this.maxScroll(), this.scrollY + 1); return true; }
      if (ev.name === "pgup") { this.scrollY = Math.max(0, this.scrollY - this.contentRows()); return true; }
      if (ev.name === "pgdn") { this.scrollY = Math.min(this.maxScroll(), this.scrollY + this.contentRows()); return true; }
    }
    if (ev.name === "escape") { this.onAction?.({ label: "__cancel__", action: "__cancel__" }, -1); return true; }
    if (ev.name === "tab" || ev.name === "right") { this.btnIdx = wrapIndex(this.btnIdx + 1, this.buttons.length); return true; }
    if (ev.name === "backtab" || ev.name === "left") { this.btnIdx = wrapIndex(this.btnIdx - 1, this.buttons.length); return true; }
    if (ev.name === "enter" && this.buttons[this.btnIdx]) { this.onAction?.(this.buttons[this.btnIdx], this.btnIdx); return true; }
    return false;
  }
}

// ---- Floating context menu ----

export class Menu extends Widget {
  constructor(opts = {}) {
    super(opts);
    this.items = opts.items ?? [];  // { label, action, hint?, danger? }
    this.sel = 0;
    this.scroll = 0;
    this.onAction = opts.onAction ?? null;
  }
  render(screen) {
    screen.fillRect(this.x, this.y, this.x + this.w - 1, this.y + this.h - 1, " ", { bg: T.MENUBG });
    screen.box(this.x, this.y, this.x + this.w - 1, this.y + this.h - 1, { fg: T.ACCENT, bg: T.MENUBG });
    const visible = Math.max(0, this.h - 2);
    this.scroll = Math.max(0, Math.min(this.sel, this.items.length - visible, Math.max(this.scroll, this.sel - visible + 1)));
    for (let i = this.scroll; i < Math.min(this.items.length, this.scroll + visible); i++) {
      const it = this.items[i];
      drawChoiceRow(screen, this.x + 1, this.y + 1 + i - this.scroll, this.w - 2, it.label, {
        selected: i === this.sel, hint: it.hint, fg: it.danger ? T.ERR : T.TXT, bg: T.MENUBG,
      });
    }
  }
  onMouse(ev) {
    if (ev.kind === "press" && ev.button === 0) {
      if (ev.y <= this.y || ev.y >= this.y + this.h - 1) return true;
      const idx = this.scroll + ev.y - this.y - 1;
      if (idx >= 0 && idx < this.items.length) { this.onAction?.(this.items[idx], idx); return true; }
      return true; // swallow clicks inside menu
    }
    return ev.x >= this.x && ev.x < this.x + this.w && ev.y >= this.y && ev.y < this.y + this.h;
  }
  onKey(ev) {
    if (ev.type !== "key") return false;
    switch (ev.name) {
      case "up": this.sel = wrapIndex(this.sel - 1, this.items.length); return true;
      case "down": this.sel = wrapIndex(this.sel + 1, this.items.length); return true;
      case "enter": if (this.items[this.sel]) { this.onAction?.(this.items[this.sel], this.sel); return true; } return false;
      case "escape": this.onAction?.(null, -1); return true;
    }
    return false;
  }
}

// ---- Status bar (multi-row powerline footer) ----

export class StatusBar extends Widget {
  constructor(opts = {}) {
    super(opts);
    this.rows = []; // array of { left: [seg], right: [seg] }
  }
  render(screen) {
    for (let r = 0; r < this.rows.length; r++) {
      const row = this.rows[r];
      const y = this.y + r;
      screen.fillRect(this.x, y, this.x + this.w - 1, y, " ", { bg: T.STATUSBG });
      let px = this.x;
      for (const seg of row.left ?? []) {
        const t = truncate(seg.t, this.x + this.w - px - 4);
        if (!t) break;
        screen.text(px, y, t, { fg: seg.fg ?? T.DIM, bg: seg.bg ?? T.STATUSBG, attrs: seg.bold ? 1 : 0 });
        px += strWidth(t);
      }
      let rx = this.x + this.w;
      for (let i = (row.right ?? []).length - 1; i >= 0; i--) {
        const seg = row.right[i];
        const t = truncate(seg.t, Math.max(0, rx - px - 2));
        if (!t) continue;
        rx -= strWidth(t);
        if (rx >= px) {
          screen.text(rx, y, t, { fg: seg.fg ?? T.DIM, bg: seg.bg ?? T.STATUSBG, attrs: seg.bold ? 1 : 0 });
        }
      }
    }
  }
}
