import { List, Widget } from "./widgets.js";
import { truncate } from "./text.js";
import { T } from "./theme.js";
import {
  clearHistory, privacySettings, promptHistory, savePrivacySettings, searchHistory,
} from "./config.js";
import { clearSideQuestionMemory } from "./side-question-history.js";

const rows = [
  { key: "incognito", label: "本机无痕模式", hint: "暂停历史、草稿、布局及会话标记的本机读写；不影响 Host。" },
  { key: "promptHistory", label: "保存输入历史", hint: "最多 50 条。关闭只暂停记录与读取，不删除已有内容。" },
  { key: "searchHistory", label: "保存搜索历史", hint: "最多 20 条。关闭只暂停记录与读取，不删除已有内容。" },
  { key: "perWorkspace", label: "按工作区隔离历史", hint: "共享与分区记录互不合并。隔离仅适用于输入和搜索历史。" },
  { key: "persistDrafts", label: "保存会话文本草稿", hint: "开启后未发送文字将以明文保存到本机，不含附件。" },
  { kind: "prompt", label: "清除输入历史", hint: "清除当前范围的本机输入记录，不影响 Host 会话。" },
  { kind: "search", label: "清除搜索历史", hint: "清除当前范围的本机搜索记录，不影响 Host 会话。" },
  { kind: "drafts", label: "清除全部磁盘草稿", hint: "仅删除本机磁盘上的文本草稿，不清空正在编辑的文字。" },
  { kind: "all", label: "清除所有历史和磁盘草稿", hint: "包括共享和所有工作区的记录。保留布局、会话标记及 Host 数据。" },
  { key: "sideQuestionHistory", label: "保存 /btw 侧问结果", hint: "默认仅保存在当前进程内存；开启后最多保存 20 条问答明文到本机，不外发历史。" },
  { kind: "sideQuestionHistory", label: "清除 /btw 侧问结果", hint: "清除本机保存的侧问结果及当前进程内存副本。" },
];

/** Modal overlay. The app owns focus and routes all events until closeOverlay. */
export class PrivacyPanel extends Widget {
  constructor(app, workspace = process.cwd()) {
    super();
    this.app = app;
    this.workspace = workspace;
    this.list = new List({ onSelect: () => this.activate() });
    this.layout(app.screen);
  }

  layout(screen) {
    this.w = Math.min(72, screen.w);
    this.h = Math.min(rows.length + 5, screen.h);
    this.x = Math.floor((screen.w - this.w) / 2);
    this.y = Math.floor((screen.h - this.h) / 2);
    Object.assign(this.list, {
      x: this.x + 1, y: this.y + 1,
      w: Math.max(1, this.w - 2), h: Math.max(1, this.h - 5),
    });
    const settings = privacySettings();
    this.list.setItems(rows.map(({ key, kind, label }) => {
      if (key) return { text: `${settings[key] ? "[开]" : "[关]"} ${label}` };
      const scope = kind === "prompt" || kind === "search" ? (settings.perWorkspace ? "当前工作区" : "共享") : "";
      return { text: `  ×  ${label}${scope ? `（${scope}）` : ""}` };
    }));
  }

  render(screen) {
    this.layout(screen);
    const { x, y, w, h, list } = this;
    const right = x + w - 1, bottom = y + h - 1;
    screen.fillRect(x, y, right, bottom, " ", { bg: T.BG2 });
    screen.box(x, y, right, bottom, { fg: T.ACCENT, bg: T.BG2 }, truncate("本机隐私与历史", Math.max(0, w - 4)));
    list.render(screen);
    const line = (py, text, fg) => screen.text(x + 1, py, truncate(text, Math.max(0, w - 2)), { fg, bg: T.BG2 });
    if (h >= 6) line(bottom - 3, rows[list.selected].hint, T.DIM);
    if (h >= 5) line(bottom - 2, this.message || "仅管理本机记录，不删除 Host 对话。", T.TXT);
    if (h >= 3) line(bottom - 1, this.confirm ? "Y 确认删除 · Esc 取消" : "↑↓ 选择 · Enter 切换/操作 · Esc 关闭", this.confirm ? T.WARN : T.ACCENT);
  }

  static refreshHistory(app, workspace) {
    if (app.chat?.input) Object.assign(app.chat.input, { history: promptHistory(workspace).reverse(), histIdx: -1 });
    if (app.searchInput) Object.assign(app.searchInput, { history: searchHistory(workspace), histIdx: -1 });
  }

  activate(confirmed = false) {
    const { key, kind, label } = rows[this.list.selected];
    const workspace = kind === "prompt" || kind === "search" ? this.workspace : undefined;
    if (kind && !confirmed) {
      this.confirm = true;
      this.message = `确定${label}？无法撤销。`;
      return;
    }
    this.confirm = false;
    if (key === "incognito" && process.env.DSH_TUI_INCOGNITO === "1") {
      this.message = "无痕由 DSH_TUI_INCOGNITO=1 强制开启。";
      return;
    }
    const ok = key ? savePrivacySettings({ [key]: !privacySettings()[key] }) : clearHistory(kind, workspace);
    this.message = ok ? (key ? "设置已保存。" : "已清除。") : "操作失败，请检查本机文件权限或配置格式。";
    if (ok) {
      if (kind === "sideQuestionHistory" || kind === "all" || key === "incognito") clearSideQuestionMemory();
      if (this.app.onPrivacyChange) this.app.onPrivacyChange({ key, kind, workspace });
      else PrivacyPanel.refreshHistory(this.app, this.workspace);
    }
  }

  onKey(ev) {
    const ch = ev.type === "text" ? ev.text : ev.name === "char" && !ev.ctrl && !ev.alt ? ev.key : "";
    if (this.confirm) {
      if (ch === "y" || ch === "Y") this.activate(true);
      else if (ev.name === "escape" || ch === "n" || ch === "N") { this.confirm = false; this.message = "已取消。"; }
      return true;
    }
    this.message = "";
    if (ev.name === "escape") { this.app.closeOverlay(); return true; }
    if (ch === "j" || ch === "k") return this.list.move(ch === "j" ? 1 : -1);
    if (ch === " " || ev.name === "space") { this.activate(); return true; }
    return this.list.onKey(ev);
  }

  onMouse(ev) {
    if (this.confirm) return true;
    if (ev.kind === "wheel-up" || ev.kind === "wheel-down") return this.list.move(ev.kind === "wheel-up" ? -1 : 1);
    if (!this.list.inside(ev.x, ev.y)) return false;
    return this.list.onMouse(ev);
  }
}
