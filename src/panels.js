// panels.js — Command palette, model picker, workspace browser, trajectory
// timeline, jobs/goal panels, and the terminal image viewer (kitty graphics
// protocol with external-viewer / chafa fallbacks).
import { Widget, ScrollView, Input, Popup, wrapIndex, drawChoiceRow } from "./widgets.js";
import { strWidth, truncate, pad, graphemes, graphemeWidth, bytesLabel, prettyJson, fmtDuration } from "./text.js";
import { renderMd, C } from "./md.js";
import { readdirSync, statSync, readFileSync, existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join, basename, extname, dirname } from "node:path";
import { spawn, execFile } from "node:child_process";
import { ImageCache } from "./files/image.js";
import { imageDimensions } from "./file-picker.js";

import { parseChangeFrame, parseUnifiedPatch } from "./host-files.js";
import { T, THEMES, setTheme, setThemePreview, clearThemePreview, themeName, renderedThemeName } from "./theme.js";
import { loadTuiConfig, saveTuiConfig, userPrefix, userName, foldDefaults, keyBindings, setKeyBinding, resetKeyBinding } from "./config.js";
import { validateKeySpec, describeSpec } from "./keybindings.js";
// Live theme accessor: K.K.DIM etc. resolve against the active palette at render time.
const K = new Proxy({}, { get(_k, key) { return T[key]; } });

// ---- fuzzy matcher ----

export function fuzzyScore(query, text) {
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  if (!q) return 1;
  if (t.includes(q)) return 1000 + (1000 - t.indexOf(q)) - t.length / 10;
  let qi = 0, score = 0, streak = 0, firstHit = true;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      score += 10 + streak * 6 + (firstHit ? 5 : 0) + (ti === 0 || /[\s\-_/.]/.test(t[ti - 1]) ? 8 : 0);
      streak++;
      qi++;
      firstHit = false;
    } else {
      streak = 0;
      score -= 0.5;
    }
  }
  return qi === q.length ? score : -1;
}

// ---- Picker: floating fuzzy selector (mouse + keyboard) ----

export class Picker extends Widget {
  constructor({ x, y, w, h, title, items, onPick, onCancel, placeholder = "输入以筛选…" }) {
    super({ x, y, w, h });
    this.title = title;
    this.items = items;        // { label, hint?, action, keywords? }
    this.onPick = onPick;
    this.onCancel = onCancel;
    this.placeholder = placeholder;
    this.query = "";
    this.sel = 0;
    this.scroll = 0;
    this.input = new Input({ x: x + 1, y: y + 1, w: w - 2, h: 1, prompt: "❯ ", placeholder });
  }
  filtered() {
    const scored = this.items
      .map((it) => ({ it, s: fuzzyScore(this.query, `${it.label} ${it.hint ?? ""} ${it.keywords ?? ""}`) }))
      .filter((e) => e.s > 0 || this.query === "")
      .sort((a, b) => b.s - a.s)
      .map((e) => e.it);
    if (this.sel >= scored.length) this.sel = Math.max(0, scored.length - 1);
    return scored;
  }
  render(screen) {
    if (this.input.value !== this.query) this.input.setValue(this.query);
    screen.fillRect(this.x, this.y, this.x + this.w - 1, this.y + this.h - 1, " ", { bg: T.BG2 });
    screen.box(this.x, this.y, this.x + this.w - 1, this.y + this.h - 1, { fg: K.ACCENT, bg: T.BG2 }, this.title);
    if (this.h < 3) return;
    Object.assign(this.input, { x: this.x + 1, y: this.y + 1, w: this.w - 2, bg: T.PANEL });
    this.input.render(screen);
    const list = this.filtered();
    const lh = this.h - 3;
    if (!list.length && lh > 0) screen.text(this.x + 2, this.y + 2, truncate('没有匹配项', this.w - 4), { fg: T.DIM });
    if (this.sel < this.scroll) this.scroll = this.sel;
    if (this.sel >= this.scroll + lh) this.scroll = this.sel - lh + 1;
    for (let i = 0; i < lh; i++) {
      const idx = this.scroll + i;
      const it = list[idx];
      const y = this.y + 2 + i;
      if (!it) break;
      drawChoiceRow(screen, this.x + 1, y, this.w - 2, it.label, { selected: idx === this.sel, hint: it.hint });
    }
  }
  onMouse(ev) {
    if (ev.kind === "press" && ev.button === 0) {
      const idx = this.scroll + (ev.y - this.y - 2);
      const list = this.filtered();
      if (ev.y <= this.y || ev.y >= this.y + this.h - 1) return true;
      if (ev.y === this.y + 1) { this.input.onMouse(ev); return true; }
      if (idx >= 0 && idx < list.length) { this.onPick?.(list[idx]); return true; }
      return true;
    }
    if (ev.kind === "wheel-up") { this.sel = wrapIndex(this.sel - 1, this.filtered().length); return true; }
    if (ev.kind === "wheel-down") { this.sel = wrapIndex(this.sel + 1, this.filtered().length); return true; }
    return true;
  }
  onKey(ev) {
    if (ev.type === "text") { this.query += ev.text; this.sel = 0; return true; }
    if (ev.type !== "key") return false;
    switch (ev.name) {
      case "up": this.sel = wrapIndex(this.sel - 1, this.filtered().length); return true;
      case "down": this.sel = wrapIndex(this.sel + 1, this.filtered().length); return true;
      case "enter": { const l = this.filtered(); if (l[this.sel]) { this.onPick?.(l[this.sel]); } return true; }
      case "escape": this.onCancel?.(); return true;
      case "backspace": this.query = graphemes(this.query).slice(0, -1).join(''); this.sel = 0; return true;
      case "char": if (!ev.ctrl) { this.query += ev.text; this.sel = 0; return true; } return false;
    }
    return false;
  }
}

// ---- Model picker: provider folders → model files ----

export class ModelPickerBuffer extends Widget {
  constructor(app) {
    const w = Math.max(1, Math.min(88, app.screen.w - 4)), h = Math.max(1, Math.min(28, app.screen.h - 4));
    super({ x: Math.floor((app.screen.w - w) / 2), y: Math.floor((app.screen.h - h) / 2), w, h });
    this.app = app;
    this.title = "选择模型";
    this.query = "";
    this.filtering = false;      // "/" enters filter mode, Ctrl+/ exits (like the other buffers)
    this.sel = 0;
    this.scroll = 0;
    this.collapsed = new Set(); // folded provider ids
    this.items = [];            // provider groups [{provider,name,models:[…]}]
    this.rows = [];             // flattened tree rows ({kind:"provider"|"model"|"manage"})
    this.loading = false;
    this.manageRow = { kind: "manage" };
    this.input = new Input({ x: this.x + 1, y: this.y + 1, w: this.w - 2, h: 1, prompt: "❯ ", placeholder: "输入以筛选模型…", bg: T.BG2 });
    this.#load();
  }
  async #load() {
    this.loading = true;
    try {
      const { groups } = await this.app.api.call("llm.models");
      this.items = (groups ?? []).map((g) => ({
        provider: g.id, name: g.name ?? g.id,
        models: (g.models ?? []).map((m) => ({ id: m.id, name: m.name ?? m.id, description: m.description ?? "", efforts: m.reasoning?.efforts ?? [], defaultEffort: m.reasoning?.defaultEffort, provider: g.id })),
      }));
      const cur = this.app.currentModel;
      this.collapsed = new Set(this.items.map((g) => g.provider).filter((p) => p !== cur?.provider));
      this.#rebuildRows();
      const idx = this.rows.findIndex((r) => r.kind === "model" && r.model.provider === cur?.provider && r.model.id === cur?.model);
      this.sel = idx >= 0 ? idx : 0;
    } catch (e) { this.app.toast?.(`模型列表失败: ${e.message}`); }
    this.loading = false;
    this.#clampScroll();
    this.app.redraw?.();
  }
  filteredMatches() {
    if (!this.query) return null;
    const q = this.query.toLowerCase();
    return this.items.flatMap((g) => g.models.filter((m) => fuzzyScore(q, `${m.id} ${m.name} ${m.description}`) > 0).map((model) => ({ group: g, model })));
  }
  #rebuildRows() {
    const rows = [];
    const filtered = this.filteredMatches();
    if (filtered) {
      // Filter mode: every provider with a hit renders expanded.
      const byProvider = new Map();
      for (const { group, model } of filtered) {
        if (!byProvider.has(group.provider)) byProvider.set(group.provider, []);
        byProvider.get(group.provider).push(model);
      }
      for (const group of this.items) {
        const models = byProvider.get(group.provider);
        if (!models) continue;
        rows.push({ kind: "provider", group, count: models.length });
        for (const model of models) rows.push({ kind: "model", group, model });
      }
    } else {
      for (const group of this.items) {
        const open = !this.collapsed.has(group.provider);
        rows.push({ kind: "provider", group, count: group.models.length });
        if (open) for (const model of group.models) rows.push({ kind: "model", group, model });
      }
      rows.push(this.manageRow);
    }
    this.rows = rows;
    if (this.sel >= rows.length) this.sel = Math.max(0, rows.length - 1);
  }
  #clampScroll() {
    const lh = Math.max(1, this.h - 3);
    if (this.sel < this.scroll) this.scroll = this.sel;
    else if (this.sel >= this.scroll + lh) this.scroll = this.sel - lh + 1;
    this.scroll = Math.max(0, this.scroll);
  }
  #toggleGroup(provider) {
    if (this.query) return; // filter mode is always expanded
    if (this.collapsed.has(provider)) this.collapsed.delete(provider);
    else this.collapsed.add(provider);
    this.#rebuildRows();
    const idx = this.rows.findIndex((r) => r.kind === "provider" && r.group.provider === provider);
    if (idx >= 0) this.sel = idx; // keep the cursor on the folder so Space toggles in place
    this.#clampScroll();
    this.app.redraw?.();
  }
  async #selectModel(entry) {
    const it = { provider: entry.model.provider, model: entry.model.id, efforts: entry.model.efforts, defaultEffort: entry.model.defaultEffort };
    const efforts = it.efforts ?? [];
    if (efforts.length > 0) {
      const w2 = Math.max(1, Math.min(60, this.app.screen.w - 4)), h2 = Math.max(1, Math.min(efforts.length + 4, this.app.screen.h - 4));
      this.app.overlay = new Picker({
        x: Math.floor((this.app.screen.w - w2) / 2), y: Math.floor((this.app.screen.h - h2) / 2),
        w: w2, h: h2, title: `思考强度 — ${it.model}`,
        items: efforts.map((e) => ({ label: e.name ?? e.id, hint: e.id === it.defaultEffort ? "默认" : (e.description ?? "").slice(0, 28), provider: it.provider, model: it.model, effort: e.id })),
        onCancel: () => { this.app.overlay = this; this.app.redraw(); },
        onPick: (eff) => this.#commitModel({ provider: eff.provider, model: eff.model, effort: eff.effort }),
      });
      this.app.redraw();
      return;
    }
    await this.#commitModel(it);
  }
  async #commitModel(it) {
    this.app.overlay = null; this.app.redraw?.();
    if (!this.app.currentSession) { this.app.toast?.("先打开一个会话"); return; }
    try {
      await this.app.api.call("session.selectModel", { sessionId: this.app.currentSession, provider: it.provider, model: it.model, ...(it.effort ? { reasoningEffort: it.effort } : {}) });
      this.app.updateModel?.();
      this.app.toast?.(`已切换 ${it.provider}/${it.model}${it.effort ? ` (${it.effort})` : ""}`);
    } catch (e) { this.app.toast?.(`切换失败: ${e.message}`); }
  }
  #activate() {
    const row = this.rows[this.sel];
    if (!row) return;
    if (row.kind === "manage") {
      this.app.overlay = null;
      (typeof this.app.showModelsBuffer === "function" ? this.app.showModelsBuffer() : this.app.setMode?.("models"));
      return;
    }
    if (row.kind === "provider") { this.#toggleGroup(row.group.provider); return; }
    if (row.kind === "model") void this.#selectModel(row);
  }
  render(screen) {
    screen.fillRect(this.x, this.y, this.x + this.w - 1, this.y + this.h - 1, " ", { bg: T.BG2 });
    screen.box(this.x, this.y, this.x + this.w - 1, this.y + this.h - 1, { fg: K.ACCENT, bg: T.BG2 }, this.w >= 48 ? '选择模型 · Space 展开 · Enter 确认' : '选择模型');
    if (this.h < 3) return;
    Object.assign(this.input, { x: this.x + 1, y: this.y + 1, w: this.w - 2, bg: this.filtering ? T.PANEL : T.BG2 });
    this.input.placeholder = this.filtering ? '输入以筛选模型…' : '/ 筛选模型';
    this.input.prompt = this.filtering ? "/ " : "❯ ";
    this.input.setValue(this.filtering ? this.query : "");
    this.input.render(screen);
    const lh = this.h - 3;
    this.#clampScroll();
    screen.text(this.x + 2, this.y + this.h - 1, truncate(this.filtering ? 'Ctrl+/ 退出筛选' : '↑↓ 选择 · / 筛选 · Esc 返回', this.w - 4), { fg: T.DIM });
    for (let i = 0; i < lh; i++) {
      const idx = this.scroll + i;
      const row = this.rows[idx];
      const y = this.y + 2 + i;
      if (!row) break;
      const sel = idx === this.sel;
      const cur = this.app.currentModel;
      let text;
      if (row.kind === "manage") text = "⚙ 管理供应商…";
      else if (row.kind === "provider") {
        const open = this.query ? true : !this.collapsed.has(row.group.provider);
        text = `${open ? "▾" : "▸"} 📁 ${row.group.name} (${row.count})`;
      } else {
        const mark = cur?.provider === row.model.provider && cur?.model === row.model.id ? "●" : "○";
        text = `    ${mark} ${row.model.id}${row.model.name !== row.model.id ? `  ${row.model.name}` : ""}`;
      }
      drawChoiceRow(screen, this.x + 1, y, this.w - 2, text, { selected: sel, fg: row.kind === 'provider' ? T.ACCENT : T.TXT });
    }
  }
  onMouse(ev) {
    if (ev.kind === "press" && ev.button === 0) {
      if (ev.y <= this.y || ev.y >= this.y + this.h - 1) return true;
      if (ev.y === this.y + 1) { this.filtering = true; this.input.onMouse(ev); return true; }
      const idx = this.scroll + (ev.y - this.y - 2);
      if (idx >= 0 && idx < this.rows.length) { this.sel = idx; this.#activate(); }
      return true;
    }
    if (ev.kind === "wheel-up") { this.sel = wrapIndex(this.sel - 1, this.rows.length); this.#clampScroll(); this.app.redraw?.(); return true; }
    if (ev.kind === "wheel-down") { this.sel = wrapIndex(this.sel + 1, this.rows.length); this.#clampScroll(); this.app.redraw?.(); return true; }
    return true;
  }
  onKey(ev) {
    if (ev.type === "text") {
      // Legacy terminals: "/" as text enters filter mode; typed text filters.
      if (this.filtering) { this.query += ev.text; this.sel = 0; this.#rebuildRows(); this.app.redraw?.(); return true; }
      if (ev.text === "/") { this.filtering = true; this.query = ""; this.#rebuildRows(); this.app.redraw?.(); return true; }
      return true;
    }
    if (ev.type !== "key") return false;
    if (ev.ctrl && ev.name === "char" && ev.key === "/") { this.filtering = false; this.query = ""; this.#rebuildRows(); this.app.redraw?.(); return true; }
    switch (ev.name) {
      case "up": this.sel = wrapIndex(this.sel - 1, this.rows.length); this.#clampScroll(); this.app.redraw?.(); return true;
      case "down": this.sel = wrapIndex(this.sel + 1, this.rows.length); this.#clampScroll(); this.app.redraw?.(); return true;
      case "pgup": this.scroll = Math.max(0, this.scroll - Math.max(1, this.h - 3)); return true;
      case "pgdn": this.scroll = this.scroll + Math.max(1, this.h - 3); return true;
      case "enter": this.#activate(); return true;
      case "escape":
        if (this.filtering) { this.filtering = false; this.query = ""; this.#rebuildRows(); this.app.redraw?.(); return true; }
        this.app.overlay = null; this.app.redraw?.(); return true;
      case "backspace":
        if (!this.filtering) return true;
        this.query = this.query.slice(0, -1); this.sel = 0; this.#rebuildRows(); this.app.redraw?.(); return true;
      case "char":
        if (ev.key === " " && !ev.ctrl) { const row = this.rows[this.sel]; if (row?.kind === "provider") this.#toggleGroup(row.group.provider); else if (row?.kind === "model") this.#toggleGroup(row.group.provider); return true; }
        if (!ev.ctrl) {
          if (ev.key === "/") { this.filtering = true; this.query = ""; this.sel = 0; this.#rebuildRows(); this.app.redraw?.(); return true; }
          if (this.filtering) { this.query += ev.text ?? ev.key; this.sel = 0; this.#rebuildRows(); this.app.redraw?.(); }
          return true;
        }
        return false;
    }
    return false;
  }
}

export function buildModelPicker(app) {
  return new ModelPickerBuffer(app);
}

// ---- Mode (agent preset) & permission pickers ----

export const MODE_NAMES = { standard: "标准模式", code: "PTC 模式", minimal: "极简模式", cordis: "创造模式" };
export const PERM_NAMES = { "read-only": "只读", "workspace-write": "工作区写入", "danger-full-access": "完全访问" };

export function modeName(id) { return MODE_NAMES[id] ?? id; }
export function permName(id) { return PERM_NAMES[id] ?? id; }

/** Four-mode selector: the shipped agent presets (standard/code/minimal/cordis). */
export function buildModePicker(app) {
  const w = Math.max(1, Math.min(66, app.screen.w - 4)), h = Math.max(1, Math.min(18, app.screen.h - 4));
  const picker = new Picker({
    x: Math.floor((app.screen.w - w) / 2), y: Math.floor((app.screen.h - h) / 2),
    w, h, title: "模式（Agent 预设）",
    items: [],
    onCancel: () => { app.overlay = null; app.redraw(); },
    onPick: (it) => { app.overlay = null; app.redraw(); app.selectPreset(it.id); },
  });
  app.api.call("agentPreset.list").then(({ presets }) => {
    const cur = app.sessions.find((s) => s.sessionId === app.currentSession)?.agentPreset;
    picker.items = presets.filter((p) => !p.broken).map((p) => ({
      label: `${p.id === cur ? "●" : p.isDefault ? "◐" : "○"} ${modeName(p.id)}`,
      hint: p.id === cur ? "当前" : p.isDefault ? "默认" : p.id,
      id: p.id,
      keywords: `${p.id} ${p.description ?? ""}`,
    }));
    app.redraw();
  }).catch((e) => app.toast(`模式列表失败: ${e.message}`));
  return picker;
}

/** Three-permission selector: read-only / workspace-write / danger-full-access. */
export function buildPermissionPicker(app) {
  const perms = app.projections.permissions;
  const options = (perms?.options ?? []).filter((o) => o.value !== "custom");
  const current = perms?.currentValue;
  const w = Math.max(1, Math.min(60, app.screen.w - 4)), h = Math.max(1, Math.min(options.length + 4, 16, app.screen.h - 4));
  return new Picker({
    x: Math.floor((app.screen.w - w) / 2), y: Math.floor((app.screen.h - h) / 2),
    w, h, title: "权限（沙箱 + 审批）",
    items: options.map((o) => ({
      label: `${o.value === current ? "●" : "○"} ${permName(o.value)}`,
      hint: o.value === current ? "当前" : o.value,
      value: o.value,
      keywords: o.value,
    })),
    onCancel: () => { app.overlay = null; app.redraw(); },
    onPick: (it) => { app.overlay = null; app.redraw(); app.switchPermission(it.value); },
  });
}

/** Theme selector with live preview: moving the cursor re-renders the whole
 *  UI in the hovered scheme (nothing persisted until Enter), and Enter commits
 *  while keeping the buffer open — a control buffer must not exit on pick. */
export class ThemePickerBuffer extends Widget {
  constructor(app) {
    const names = Object.keys(THEMES);
    const w = Math.max(1, Math.min(64, app.screen.w - 4)), h = Math.max(1, Math.min(names.length + 4, app.screen.h - 4));
    super({ x: Math.max(0, Math.floor((app.screen.w - w) / 2)), y: Math.max(0, Math.floor((app.screen.h - h) / 2)), w, h });
    this.app = app;
    this.names = names;
    this.sel = Math.max(0, names.indexOf(themeName()));
    this.scroll = 0;
  }
  #nameOf(idx) { return this.names[idx]; }
  /** Select + preview: the whole TUI re-renders in the hovered scheme. */
  #move(idx) {
    this.sel = wrapIndex(idx, this.names.length);
    setThemePreview(this.#nameOf(this.sel) ?? themeName());
    this.app.redraw();
    return true;
  }
  /** Commit the previewed theme and KEEP the buffer open for further tweaks. */
  #commit() {
    const name = this.#nameOf(this.sel);
    if (!name) return;
    if (setTheme(name)) this.app.toast(`已应用主题: ${name}（Esc 关闭）`);
    this.app.redraw();
  }
  onMouse(ev) {
    if (ev.kind === "wheel-up") return this.#move(this.sel - 1);
    if (ev.kind === "wheel-down") return this.#move(this.sel + 1);
    if (ev.kind === "press" && ev.button === 0) {
      const idx = this.scroll + (ev.y - this.y - 2);
      if (idx < 0 || idx >= this.names.length) return true;
      const now = Date.now();
      this.#move(idx);
      if (this.lastClick && now - this.lastClick < 400) this.#commit();
      else this.lastClick = now;
      return true;
    }
    return true;
  }
  onKey(ev) {
    if (ev.type !== "key") return false;
    if (ev.name === "up") return this.#move(this.sel - 1);
    if (ev.name === "down") return this.#move(this.sel + 1);
    if (ev.name === "pgup") { this.sel = Math.max(0, this.sel - (this.h - 3)); setThemePreview(this.#nameOf(this.sel)); this.app.redraw(); return true; }
    if (ev.name === "pgdn") { this.sel = Math.min(this.names.length - 1, this.sel + (this.h - 3)); setThemePreview(this.#nameOf(this.sel)); this.app.redraw(); return true; }
    if (ev.name === "home") return this.#move(0);
    if (ev.name === "end") return this.#move(this.names.length - 1);
    if (ev.name === "enter") { this.#commit(); return true; }
    if (ev.name === "escape") {
      // Cancel: drop the preview (revert to the committed theme), then close.
      clearThemePreview();
      this.app.overlay = null;
      this.app.redraw();
      return true;
    }
    return false;
  }
  render(s) {
    s.fillRect(this.x, this.y, this.x + this.w - 1, this.y + this.h - 1, " ", { bg: T.BG2 });
    const previewing = renderedThemeName() !== themeName();
    s.box(this.x, this.y, this.x + this.w - 1, this.y + this.h - 1, { fg: K.ACCENT, bg: T.BG2 },
      `外观 · 配色方案${previewing ? ` · 预览: ${renderedThemeName()}` : ""}`);
    s.text(this.x + 2, this.y + this.h - 1, truncate('↑↓ 预览 · Enter/双击应用 · Esc 返回', this.w - 4), { fg: T.DIM });
    const lh = Math.max(1, this.h - 4);
    if (this.sel < this.scroll) this.scroll = this.sel;
    if (this.sel >= this.scroll + lh) this.scroll = this.sel - lh + 1;
    for (let i = 0; i < lh; i++) {
      const idx = this.scroll + i;
      const name = this.#nameOf(idx);
      const y = this.y + 2 + i;
      if (!name) continue;
      const palette = THEMES[name];
      const sel = idx === this.sel, current = name === themeName();
      s.fillRect(this.x + 1, y, this.x + this.w - 2, y, " ", { bg: sel ? T.MENUSEL : T.BG2 });
      // live palette strip: panel / user / accent / ok / warn / err
      let px = this.x + 2;
      for (const key of ["PANEL", "USERBG", "ACCENT", "OK", "WARN", "ERR"]) {
        if (px + 2 > this.x + this.w - 20) break;
        s.text(px, y, "  ", { bg: palette[key] ?? -1, fg: palette[key] ?? -1 });
        px += 2;
      }
      const mark = current && this.w >= 18;
      s.text(px + 1, y, truncate(name, this.w - (px - this.x) - (mark ? 8 : 3)), { fg: sel ? T.SELFG : T.TXT, attrs: sel ? 1 : 0 });
      if (mark) s.text(this.x + this.w - 2 - strWidth("当前"), y, "当前", { fg: sel ? T.SELFG : T.OK });
    }
  }
}

export class ArchivePanel extends Popup {
  constructor(app) {
    const w = Math.min(90, app.screen.w - 4), h = Math.min(28, app.screen.h - 4);
    super({ x: Math.floor((app.screen.w - w) / 2), y: Math.floor((app.screen.h - h) / 2), w, h, title: "归档会话（只读）", lines: [], buttons: [], scrollable: true });
    this.app = app; this.sel = 0; this.rebuild();
  }
  items() { const ids = new Set(this.app.archivedSessionIds ?? []); return (this.app.sessions ?? []).filter((s) => ids.has(s.sessionId)); }
  rebuild() {
    const items = this.items(); this.sel = Math.min(this.sel, Math.max(0, items.length - 1));
    this.rowBg = idx => items.length && idx === this.sel + 1 ? T.MENUSEL : undefined;
    this.lines = [[{ t: ' ↑↓选择 · Enter打开历史 · y复制ID · e导出日志 · Esc关闭', fg: T.DIM }]];
    if (!items.length) this.lines.push([{ t: ' 没有归档会话', fg: T.FAINT }]);
    items.forEach((s, i) => {
      const stamp = this.w >= 48 ? `  ${new Date(s.updatedAt).toLocaleString()}` : '';
      const label = truncate(s.projections?.values?.title ?? s.sessionId, this.w - 7 - strWidth(stamp));
      this.lines.push([{ t: ` ${i === this.sel ? '▸' : ' '} ${label}${stamp}`, fg: i === this.sel ? T.SELFG : T.TXT }]);
    });
    this.scrollY = Math.max(0, Math.min(this.sel, Math.max(this.scrollY, this.sel + 2 - this.contentRows())));
  }
  onKey(ev) {
    if (ev.type !== "key") return false; const items = this.items(), item = items[this.sel];
    if (ev.name === "escape") { this.app.closeOverlay(); return true; }
    if (ev.name === "up" || (ev.name === "char" && ev.key === "k")) { this.sel = wrapIndex(this.sel - 1, items.length); this.rebuild(); return true; }
    if (ev.name === "down" || (ev.name === "char" && ev.key === "j")) { this.sel = wrapIndex(this.sel + 1, items.length); this.rebuild(); return true; }
    if (ev.name === "enter" && item) { this.app.closeOverlay(); this.app.openSession(item.sessionId); return true; }
    if (ev.name === "char" && ev.key === "y" && item) { this.app.copyText(item.sessionId); return true; }
    if (ev.name === "char" && ev.key === "e" && item) { this.app.exportSession(item); return true; }
    return super.onKey(ev);
  }
}

export class PresetPanel extends Popup {
  constructor(app) {
    const w = Math.min(92, app.screen.w - 4), h = Math.min(28, app.screen.h - 4);
    super({ x: Math.floor((app.screen.w - w) / 2), y: Math.floor((app.screen.h - h) / 2), w, h, title: "Agent 预设管理", lines: [], buttons: [], scrollable: true });
    this.app = app; this.items = []; this.sel = 0; this.detail = null; this.meta = {}; this.loadingId = null; this.load();
  }
  async load() {
    try { const r = await this.app.api.call("agentPreset.list"); this.items = (r.presets ?? []).filter((p) => !p.broken); this.meta = r; await this.read(); }
    catch (e) { this.lines = [[{ t: `加载失败: ${e.message}`, fg: K.ERR }]]; }
    this.app.redraw();
  }
  async read() {
    const item = this.items[this.sel]; if (!item) { this.lines = [[{ t: "没有预设", fg: K.FAINT }]]; return; }
    const id = item.id; this.loadingId = id; this.scrollY = 0; this.lines = [[{ t: ` 正在读取 ${id}…`, fg: K.FAINT }]]; this.app.redraw();
    try { const detail = await this.app.api.call("agentPreset.read", { agentPreset: id }); if (this.loadingId !== id) return; this.detail = detail; }
    catch (e) { if (this.loadingId !== id) return; this.detail = { content: `读取失败: ${e.message}` }; }
    this.loadingId = null; this.rebuild();
  }
  rebuild() {
    const item = this.items[this.sel], detail = this.detail; if (!item) return;
    this.title = `Agent 预设管理 · ${item.id}`;
    this.rowBg = idx => idx === 1 ? T.PANEL : undefined;
    const trust = detail?.trust ?? item.trust ?? "?";
    const actions = this.app.api.current ? "" : " · c复制 · o打开目录 · x删除";
    const access = this.app.api.current ? "只读" : trust === "system" ? "内置/只读" : "用户/可管理";
    this.lines = [
      [{ t: ` ↑↓选择 · PgUp/PgDn滚动 · Enter刷新${actions} · Esc关闭`, fg: K.DIM }],
      [{ t: ` ${item.id} · ${access}${item.isDefault ? " · 默认" : ""}`, fg: trust === "system" ? K.FAINT : K.ACCENT, bold: true }],
      [{ t: ` ${detail?.description ?? item.description ?? ""}`, fg: K.FAINT }], [{ t: "" }],
      ...String(detail?.content ?? "").split("\n").map((line) => [{ t: " " + truncate(line, this.w - 4), fg: K.TXT }]),
    ];
  }
  #copy() {
    if (!this.meta.authorable) { this.app.toast("当前部署不允许创建用户预设"); return; }
    const from = this.items[this.sel]?.id;
    const edit = new EditPopup(this.app, { title: `复制 ${from}`, value: `${from}-copy`, placeholder: "新预设 id", onCommit: async (id) => { this.app.overlay = this; try { await this.app.api.call("agentPreset.copy", { from, agentPreset: id.trim(), name: id.trim() }); this.app.toast("预设已复制"); await this.load(); } catch (e) { this.app.toast(`复制失败: ${e.message}`); } } });
    this.app.overlay = edit; this.app.focus(edit.input); this.app.redraw();
  }
  async #open() { const id = this.items[this.sel]?.id; try { const r = await this.app.api.call("agentPreset.openDocument", { agentPreset: id }); this.app.toast(r.opened ? "已打开预设目录" : `预设目录: ${r.path}`); } catch (e) { this.app.toast(`打开失败: ${e.message}`); } }
  #remove() {
    const item = this.items[this.sel]; if (!item || item.trust === "system" || this.detail?.trust === "system") { this.app.toast("内置预设只读，不能删除"); return; }
    const confirm = new Popup({ x: this.x + 8, y: this.y + 5, w: Math.max(28, this.w - 16), h: 7, title: "删除用户预设", lines: [[{ t: ` 确认删除 ${item.id}？`, fg: K.WARN }]], buttons: [{ label: "取消", action: "cancel" }, { label: "确认删除", action: "delete" }], onAction: async (btn) => { this.app.overlay = this; if (btn.action === "delete") { try { await this.app.api.call("agentPreset.remove", { agentPreset: item.id }); this.app.toast("预设已删除"); this.sel = Math.max(0, this.sel - 1); await this.load(); } catch (e) { this.app.toast(`删除失败: ${e.message}`); } } this.app.redraw(); } }); this.app.overlay = confirm; this.app.redraw();
  }
  onKey(ev) {
    if (ev.type !== "key") return false;
    if (ev.name === "escape") { this.app.closeOverlay(); return true; }
    if (ev.name === "up" || (ev.name === "char" && ev.key === "k")) { this.sel = wrapIndex(this.sel - 1, this.items.length); this.read(); return true; }
    if (ev.name === "down" || (ev.name === "char" && ev.key === "j")) { this.sel = wrapIndex(this.sel + 1, this.items.length); this.read(); return true; }
    if (ev.name === "enter") { this.read(); return true; }
    if (this.app.api.current && ev.name === "char" && ["c", "o", "x"].includes(ev.key)) {
      this.app.toast("当前 Host 仅支持查看预设，请在 DSH 中管理预设");
      return true;
    }
    if (ev.name === "char" && ev.key === "c") { this.#copy(); return true; }
    if (ev.name === "char" && ev.key === "o") { this.#open(); return true; }
    if (ev.name === "char" && ev.key === "x") { this.#remove(); return true; }
    return super.onKey(ev);
  }
}

// ---- Command palette ----

export function buildCommandPalette(app) {
  const w = Math.min(70, app.screen.w - 4), h = Math.min(26, app.screen.h - 4);
  const items = [
    { label: "新建会话", action: () => app.newSession(), keywords: "new session create" },
    { label: "新建工作区…", action: () => app.addWorkspace(), keywords: "new workspace create directory" },
    { label: "打开会话…", action: () => app.openSessionPicker(), keywords: "open session" },
    { label: "跨会话全文搜索", hint: "Ctrl+Space s", action: () => app.startSearch(), keywords: "search find full text" },
    { label: "重命名当前会话", action: () => app.renameCurrent(), keywords: "rename title" },
    { label: "切换模型", hint: "/model", action: () => { app.overlay = buildModelPicker(app); app.redraw(); }, keywords: "model provider llm" },
    { label: "模式（Agent 预设）", action: () => app.showModePicker(), keywords: "mode preset standard code minimal cordis" },
    { label: "管理 Agent 预设", action: () => { app.overlay = new PresetPanel(app); app.redraw(); }, keywords: "preset inspect copy edit delete" },
    { label: "权限（沙箱 + 审批）", action: () => app.showPermissionPicker(), keywords: "permission sandbox read-only write full access" },
    { label: "工作区文件", action: () => (app.showWorkspaceBuffer ? app.showWorkspaceBuffer() : app.setMode?.("workspace")), keywords: "workspace files tree" },
    { label: "轨迹视图", action: () => app.setMode("trajectory"), keywords: "trajectory timeline trace" },
    { label: "任务列表", action: () => app.showJobs(), keywords: "jobs tasks" },
    { label: "目标状态", hint: "/goal", action: () => app.showGoal(), keywords: "goal objective" },
    { label: "刷新会话列表", action: () => app.refreshSessions(), keywords: "refresh reload" },
    { label: "查看归档会话", action: () => { app.overlay = new ArchivePanel(app); app.redraw(); }, keywords: "archive archived sessions history" },
    { label: "打开原始配置文件", action: async () => { try { const r = await app.api.call("settings.openDocument"); app.toast(r.opened ? "已在系统编辑器打开配置" : `配置文件: ${r.path}`); } catch (e) { app.toast(`打开配置失败: ${e.message}`); } }, keywords: "settings config raw document" },
    { label: "选择配色主题", action: () => { app.overlay = new ThemePickerBuffer(app); app.redraw(); }, keywords: "theme color scheme palette" },
    { label: "复制当前会话 ID", action: () => app.copyText(app.currentSession ?? ""), keywords: "copy id" },
    { label: "退出", hint: "Ctrl+Q", action: () => app.stop(), keywords: "quit exit" },
  ];
  return new Picker({
    x: Math.floor((app.screen.w - w) / 2), y: Math.floor((app.screen.h - h) / 2),
    w, h, title: "命令", items,
    onCancel: () => { app.overlay = null; app.redraw(); },
    onPick: (it) => { app.overlay = null; it.action(); app.redraw(); },
  });
}

// ---- Workspace browser ----

// Two-pane buffers share a single gutter and use the same quiet/active
// surfaces as the provider form. Coordinates are panel-relative, not terminal.
function splitSurface(screen, panel, mid, title, hint) {
  const { x, y, w, h } = panel;
  const right = x + w - 1, bottom = y + h - 1;
  if (w <= 0 || h <= 0) return;
  screen.fillRect(x, y, mid - 1, bottom, ' ', { bg: T.BG2 });
  screen.vline(mid, y, bottom, '│', { fg: T.BORDER, bg: T.BG2 });
  screen.fillRect(mid + 1, y, right, bottom, ' ', { bg: T.BG });
  screen.text(x, y, truncate(title, mid - x), { fg: T.ACCENT, attrs: 1 });
  screen.text(mid + 1, y, truncate(hint, right - mid), { fg: T.DIM });
}

export class WorkspacePanel extends Widget {
  constructor(app) {
    super({ x: 30, y: 0, w: app.screen.w - 30, h: app.screen.h - 1 });
    this.app = app;
    this.workspaces = [];
    this.tree = [];          // { depth, name, path, isDir, open, children? }
    this.treeScroll = new ScrollView({ x: this.x, y: this.y + 1, w: Math.floor(this.w / 2), h: this.h - 2, showScrollbar: true });
    this.preview = new ScrollView({ x: this.x + Math.floor(this.w / 2) + 1, y: this.y + 1, w: this.w - Math.floor(this.w / 2) - 2, h: this.h - 2, showScrollbar: true });
    this.previewPath = null;
    this.query = "";
    this.searchSel = 0;
    this.searchResults = [];
    this.searchScroll = 0;
  }
  relayout(x, y, w, h) {
    this.x = x; this.y = y; this.w = w; this.h = h;
    const half = Math.floor(w / 2);
    this.treeScroll.x = x; this.treeScroll.y = y + 1; this.treeScroll.w = half; this.treeScroll.h = h - 2;
    this.preview.x = x + half + 1; this.preview.y = y + 1; this.preview.w = w - half - 2; this.preview.h = h - 2;
  }
  async load() {
    this.query = "";
    this.searchSel = 0;
    this.searchResults = [];
    try {
      const { items } = await this.app.api.call("workspace.list");
      this.workspaces = items;
      const tree = [];
      for (const ws of items) {
        tree.push({ depth: 0, name: `▣ ${ws.title}`, title: ws.title, path: ws.path, isDir: true, open: false, ws: true, workspaceId: ws.workspaceId });
      }
      this.tree = tree;
      this.rebuildTree();
    } catch (e) {
      this.app.toast(`工作区加载失败: ${e.message}`);
      this.app.closeFullBuffer?.() ?? this.app.setMode?.("chat");
    }
  }
  expand(node) {
    node.open = !node.open;
    this.rebuildTree();
  }
  rebuildTree() {
    const out = [];
    const walk = (nodes) => {
      for (const n of nodes) {
        out.push(n);
        if (n.isDir && n.open && n.children) walk(n.children);
      }
    };
    walk(this.tree);
    this.treeLines = out.map((n) => {
      const indent = "  ".repeat(n.depth);
      const icon = n.isDir ? (n.open ? "▾" : "▸") : "·";
      const segs = [{ t: `${indent}${icon} ${n.name}`, fg: n.isDir ? K.ACCENT : K.TXT, bold: n.ws }];
      return segs;
    });
    this.treeScroll.setLines(this.treeLines);
    this.app.redraw();
  }
  /** List one tree node's children. The workspace lives on the HOST, so this
   *  asks the Host first and only scans locally for a host without the file
   *  API (a local read would list this terminal's disk, not the session's). */
  async fillChildren(node) {
    const files = this.app?.files;
    let rows = null;
    if (files?.usable) {
      // The Host resolves the session scope from the node path itself, so a
      // workspace with its own session lists through THAT session's root.
      const result = await files.list(node.path);
      if (result.ok) rows = result.value;
      else rows = [];   // not-found or refused: never a local look-alike
    }
    if (rows === null && (this.app.localHost === false || this.app.api?.modern)) rows = [];
    if (rows === null) {
      try {
        rows = readdirSync(node.path, { withFileTypes: true })
          .map((d) => ({ name: d.name, path: join(node.path, d.name), dir: d.isDirectory() }));
      } catch { rows = []; }
    }
    node.children = rows
      .filter((row) => !row.name.startsWith(".") && row.name !== "node_modules")
      .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1))
      .map((row) => ({
        depth: node.depth + 1,
        name: row.name,
        path: row.path,
        isDir: row.dir,
        open: false,
        children: row.dir ? [] : null,
      }));
  }
  onMouse(ev) {
    if (ev.kind === "press" && ev.button === 2) {
      // Right-click anywhere in the panel: workspace actions (add is the
      // primary one; tree rows also offer move/rename).
      const idx = this.treeScroll.scrollY + (ev.y - this.treeScroll.y);
      const node = this.treeLinesNode(idx);
      if (node?.ws) {
        this.app.openMenu([
          { label: "添加工作区…", action: () => this.app.addWorkspace() },
          { label: "重命名工作区", action: () => this.app.renameWorkspace(node) },
          { label: "上移工作区", action: () => this.app.moveWorkspace(node, -1) },
          { label: "下移工作区", action: () => this.app.moveWorkspace(node, 1) },
        ], ev);
      } else {
        this.app.openMenu([
          { label: "添加工作区…", action: () => this.app.addWorkspace() },
        ], ev);
      }
      return true;
    }
    if (this.query && ev.x < this.preview.x) {
      const i = ev.y - this.y - 2;
      const idx = i + this.searchScroll;
      if (ev.kind === 'press' && ev.button === 0 && i >= 0 && i < this.h - 3 && this.searchResults[idx]) {
        this.searchSel = idx;
        void this.previewFile(this.searchResults[idx]);
      }
      return true;
    }
    if (this.treeScroll.inside(ev.x, ev.y)) {
      const idx = this.treeScroll.scrollY + (ev.y - this.treeScroll.y);
      const node = this.treeLinesNode(idx);
      if (node) {
        if (ev.kind === "press" && ev.button === 0) {
          if (node.isDir) {
            if (!node.open && (!node.children || node.children.length === 0)) { void this.fillChildren(node); }
            this.expand(node);
          } else if (!node.ws) void this.previewFile(node.path);
          return true;
        }
        if (ev.kind === "wheel-up" || ev.kind === "wheel-down") return this.treeScroll.onMouse(ev);
      }
      return false;
    }
    return this.preview.onMouse(ev);
  }
  treeLinesNode(idx) {
    let i = 0;
    const find = (nodes) => {
      for (const n of nodes) {
        if (i === idx) return n;
        i++;
        if (n.isDir && n.open && n.children) {
          const r = find(n.children);
          if (r) return r;
        }
      }
      return null;
    };
    return find(this.tree);
  }
  /** Read one file into the right-hand preview pane. The bytes come from the
   *  HOST when it owns the path; a remote TUI has nothing at that path locally. */
  async previewFile(path) {
    this.previewPath = path;
    const files = this.app?.files;
    if (files?.usable) {
      const stat = await files.stat(path);
      const size = stat.ok ? stat.value?.bytes : null;
      if (Number.isFinite(size) && size > 256 * 1024) {
        this.preview.setLines([[{ t: `文件过大（${Math.round(size / 1024)}KB），仅预览前 256KB`, fg: K.WARN }]]);
        this.app.redraw();
        return;
      }
      const page = await files.readText(path, { offset: 1, limit: 300 });
      if (!page.ok) {
        const reason = page.missing ? "Host 上没有该文件" : (page.error?.message ?? "Host 文件接口不可用");
        this.preview.setLines([[{ t: `读取失败: ${reason}`, fg: K.ERR }]]);
        this.app.redraw();
        return;
      }
      this.#renderPreviewText(path, page.value.text);
      return;
    }
    if (this.app.localHost === false || this.app.api?.modern) {
      this.preview.setLines([[{ t: 'Host 文件服务不可用，未读取本机文件', fg: K.WARN }]]);
      this.app.redraw(); return;
    }
    try {
      const st = statSync(path);
      if (st.size > 256 * 1024) {
        this.preview.setLines([[{ t: `文件过大（${Math.round(st.size / 1024)}KB），仅预览前 256KB`, fg: K.WARN }]]);
        return;
      }
      const text = readFileSync(path, "utf8");
      const lang = extname(path).slice(1);
      const lines = [];
      lines.push([{ t: basename(path), fg: K.ACCENT, bold: true, underline: true }]);
      lines.push([{ t: "" }]);
      this.#renderPreviewText(path, text);
    } catch (e) {
      this.preview.setLines([[{ t: `读取失败: ${e.message}`, fg: K.ERR }]]);
    }
  }
  /** Shared markdown-ish preview body (same styling for host and local reads). */
  #renderPreviewText(path, text) {
    const lines = [];
    lines.push([{ t: basename(path), fg: K.ACCENT, bold: true, underline: true }]);
    lines.push([{ t: "" }]);
    const codeLines = String(text ?? "").split("\n").slice(0, 300);
    let inFence = false;
    for (const cl of codeLines) {
      if (cl.trim().startsWith("```")) { inFence = !inFence; lines.push([{ t: cl, fg: K.FAINT }]); continue; }
      if (inFence) lines.push([{ t: truncate(cl, this.preview.w - 2), fg: K.DIM, code: true }]);
      else lines.push([{ t: truncate(cl, this.preview.w - 2), fg: K.TXT }]);
    }
    this.preview.setLines(lines);
    this.app.redraw();
  }
  render(screen) {
    const mid = this.x + Math.floor(this.w / 2);
    splitSurface(screen, this, mid, ` 工作区 (${this.workspaces.length})`, ' 点击目录展开 · 输入搜索 · 右键添加工作区');
    if (this.h < 2) return;
    if (this.query) {
      const results = [];
      const walk = (nodes) => {
        for (const n of nodes) {
          if (!n.ws && !n.isDir && n.name.toLowerCase().includes(this.query.toLowerCase())) results.push(n.path);
          if (n.children) walk(n.children);
        }
      };
      walk(this.tree);
      this.searchResults = results;
      screen.text(this.x, this.y + 1, truncate(` / ${this.query}`, mid - this.x), { fg: T.ACCENT });
      const visH = Math.max(0, this.h - 3);
      if (this.searchSel < (this.searchScroll ?? 0)) this.searchScroll = this.searchSel;
      else if (this.searchSel >= (this.searchScroll ?? 0) + visH) this.searchScroll = this.searchSel - visH + 1;
      this.searchScroll = Math.max(0, Math.min(Math.max(0, results.length - visH), this.searchScroll ?? 0));
      for (let i = 0; i < visH; i++) {
        const idx = this.searchScroll + i;
        if (idx >= results.length) break;
        const sel = idx === this.searchSel;
        drawChoiceRow(screen, this.x, this.y + 2 + i, mid - this.x, '⚲ ' + basename(results[idx]), { selected: sel });
      }
      screen.text(this.x, this.y + this.h - 1, truncate(` 匹配 ${results.length} 个文件 · Esc 退出搜索`, mid - this.x), { fg: K.DIM });
      this.preview.render(screen);
      return;
    }
    this.treeScroll.render(screen);
    this.preview.render(screen);
  }
  onKey(ev) {
    if (ev.type === "text") { this.query += ev.text; this.searchSel = 0; this.app.redraw(); return true; }
    if (ev.type !== "key") return false;
    if (ev.name === "escape") {
      if (this.query) { this.query = ""; this.app.redraw(); return true; }
      this.app.closeFullBuffer?.() ?? this.app.setMode?.("chat");
      return true;
    }
    if (ev.name === "backspace") { this.query = this.query.slice(0, -1); this.app.redraw(); return true; }
    if (ev.name === "down" && this.query) { this.searchSel = wrapIndex((this.searchSel ?? 0) + 1, this.searchResults?.length ?? 0); this.app.redraw(); return true; }
    if (ev.name === "up" && this.query) { this.searchSel = wrapIndex((this.searchSel ?? 0) - 1, this.searchResults?.length ?? 0); this.app.redraw(); return true; }
    if (ev.name === "enter" && this.query && this.searchResults?.length) { void this.previewFile(this.searchResults[this.searchSel ?? 0]); return true; }
    if (ev.name === "up" || ev.name === "down" || ev.name === "pgup" || ev.name === "pgdn") return this.treeScroll.onKey?.(ev) ?? false;
    return false;
  }
}

// ---- DirPicker: yazi-style folder selection buffer ----

export class DirPicker extends Widget {
  constructor(app, { startPath, onPick, onCancel }) {
    const w = Math.min(60, app.screen.w - 4), h = Math.min(20, app.screen.h - 4);
    super({ x: Math.floor((app.screen.w - w) / 2), y: Math.floor((app.screen.h - h) / 2), w, h });
    this.app = app;
    this.path = startPath;
    this.parentPath = null;
    this.onPick = onPick;
    this.onCancel = onCancel;
    this.entries = [];
    this.sel = 0;
    this.scroll = 0;
    this.load();
  }
  async load() {
    try {
      const listing = await this.app.api.call("host.listDirectory", this.path ? { path: this.path } : {});
      this.path = listing.path;
      this.parentPath = listing.crumbs?.length > 1 ? listing.crumbs[listing.crumbs.length - 2].path : null;
      this.entries = (listing.entries ?? []).filter((entry) => !entry.hidden);
      this.truncated = !!listing.truncated;
    } catch (e) { this.entries = []; this.app.toast(`目录读取失败: ${e.message}`); }
    this.sel = 0; this.scroll = 0; this.app.redraw();
  }
  #items() { return [{ kind: "pick", name: "✓ 选择此目录" }, { kind: "create", name: "+ 新建子目录…" }, ...(this.parentPath ? [{ kind: "parent", name: "..", path: this.parentPath }] : []), ...this.entries.map((entry) => ({ kind: "dir", name: entry.name, path: entry.path }))]; }
  #createDirectory() {
    const popup = new EditPopup(this.app, { title: `在 ${truncate(this.path, 38)} 新建目录`, value: "", placeholder: "目录名", onCommit: async (name) => {
      this.app.overlay = this;
      if (!name.trim() || name.includes("/") || name.includes("\\")) { this.app.toast("请输入不含路径分隔符的目录名"); return; }
      try { await this.app.api.call("host.createDirectory", { path: this.path, name: name.trim() }); await this.load(); this.app.toast(`已创建 ${name.trim()}`); }
      catch (e) { this.app.toast(`创建目录失败: ${e.message}`); }
      this.app.redraw();
    } });
    this.app.overlay = popup; this.app.focus(popup.input); this.app.redraw();
  }
  render(screen) {
    screen.fillRect(this.x, this.y, this.x + this.w - 1, this.y + this.h - 1, " ", { bg: T.BG2 });
    screen.box(this.x, this.y, this.x + this.w - 1, this.y + this.h - 1, { fg: K.ACCENT, bg: T.BG2 }, "选择文件夹");
    screen.text(this.x + 2, this.y + 1, truncate("📁 " + this.path, this.w - 4), { fg: K.TXT, bg: T.BG2 });
    const items = this.#items();
    const lh = Math.max(1, this.h - 3);
    if (this.sel < this.scroll) this.scroll = this.sel;
    else if (this.sel >= this.scroll + lh) this.scroll = this.sel - lh + 1;
    this.scroll = Math.max(0, Math.min(Math.max(0, items.length - lh), this.scroll));
    for (let i = 0; i < lh; i++) {
      const idx = this.scroll + i;
      const it = items[idx];
      const y = this.y + 2 + i;
      if (it === undefined) { screen.hline(this.x + 1, this.x + this.w - 2, y, " ", { bg: T.BG2 }); continue; }
      const sel = idx === this.sel;
      const label = it.kind === "pick" ? it.name : it.kind === "create" ? it.name : it.kind === "parent" ? ".. （上级目录）" : "▸ " + it.name + "/";
      const fg = it.kind === "pick" ? K.OK : it.kind === "create" ? K.ACCENT : it.kind === "parent" ? K.DIM : K.TXT;
      drawChoiceRow(screen, this.x + 1, y, this.w - 2, label, { selected: sel, fg });
    }
    screen.text(this.x + 2, this.y + this.h - 1, "↑↓/jk 移动 · Enter 进入/选择 · h/Backspace 上级 · Esc 取消", { fg: K.FAINT, bg: T.BG2 });
  }
  onKey(ev) {
    if (ev.type !== "key") return false;
    const items = this.#items();
    switch (ev.name) {
      case "up": this.sel = wrapIndex(this.sel - 1, items.length); return true;
      case "down": this.sel = wrapIndex(this.sel + 1, items.length); return true;
      case "enter": {
        const it = items[this.sel];
        if (it.kind === "pick") { this.onPick?.(this.path); return true; }
        if (it.kind === "create") { this.#createDirectory(); return true; }
        this.path = it.path; this.load(); return true;
      }
      case "backspace": if (this.parentPath) { this.path = this.parentPath; this.load(); } return true;
      case "char":
        if (ev.key === "j" && !ev.ctrl) { this.sel = wrapIndex(this.sel + 1, items.length); return true; }
        if (ev.key === "k" && !ev.ctrl) { this.sel = wrapIndex(this.sel - 1, items.length); return true; }
        if (ev.key === "h" && !ev.ctrl) { if (this.parentPath) { this.path = this.parentPath; this.load(); } return true; }
        if (ev.key === "l" && !ev.ctrl) {
          const it = items[this.sel];
          if (it?.kind === "create") this.#createDirectory();
          else if (it?.path) { this.path = it.path; this.load(); }
          return true;
        }
        return false;
      case "escape": this.onCancel?.(); return true;
    }
    return false;
  }
  onMouse(ev) {
    if (ev.kind === "press" && ev.button === 0) {
      const idx = this.scroll + (ev.y - this.y - 2);
      const items = this.#items();
      if (idx >= 0 && idx < items.length) {
        const it = items[idx];
        if (it.kind === "pick") { this.onPick?.(this.path); return true; }
        if (it.kind === "create") { this.#createDirectory(); return true; }
        this.path = it.path; this.load(); return true;
      }
      return true;
    }
    if (ev.kind === "wheel-up") { this.sel = wrapIndex(this.sel - 1, this.#items().length); return true; }
    if (ev.kind === "wheel-down") { this.sel = wrapIndex(this.sel + 1, this.#items().length); return true; }
    return true;
  }
}

export class AttachmentPanel extends Widget {
  constructor(app) { const w=Math.min(76,app.screen.w-4),h=Math.min(22,app.screen.h-4);super({x:Math.floor((app.screen.w-w)/2),y:Math.floor((app.screen.h-h)/2),w,h});this.app=app;this.sel=0;this.dArmed=false; }
  items(){return this.app.chat?.attachments??[];}
  close(){this.app.overlay=null;this.app.focus(this.app.chat.input);this.app.chat.inputChanged();this.app.redraw();}
  openItem(external=false) {
    const a = this.items()[this.sel]; if (!a) return;
    if (a.pending) return this.app.toast('正在上传 · x 取消');
    if (external) {
      if (!a.path || (a.source !== 'local' && this.app.localHost !== true)) return this.app.toast('非本地路径，无法用默认程序定位');
      const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
      const child = spawn(cmd, [a.path], { detached:true, stdio:'ignore' });
      child.on('error',e=>this.app.toast(`打开失败: ${e.message}`)); child.unref(); return;
    }
    if (a.mediaType?.startsWith('image/')) this.app.openImage(a,{all:this.items(),index:this.sel,returnTo:this});
    else if (a.receiptId) this.app.toast(`Host 附件: ${a.name} · ${bytesLabel(a.bytes)} · 发送时随消息提交`);
    else if (a.binary) this.app.toast(`仅元数据: ${a.name} · ${a.error ?? 'Host 附件接口不可用'}`);
    else this.app.toast(a.path ?? '这不是本地文件');
  }
  remove() {
    const item = this.items()[this.sel]; if (!item) return;
    item.controller?.abort();
    this.app.chat.attachments.splice(this.sel,1);
    const images = this.app.chat.clipboardImages;
    const idx = images.findIndex(x => x.id === item.id);
    if (idx >= 0) images.splice(idx,1);
    this.sel = Math.max(0,Math.min(this.sel,this.items().length-1));
    this.app.chat.inputChanged(); this.app.redraw();
  }
  render(s) {
    s.fillRect(this.x,this.y,this.x+this.w-1,this.y+this.h-1,' ',{bg:T.BG2});
    s.box(this.x,this.y,this.x+this.w-1,this.y+this.h-1,{fg:K.ACCENT,bg:T.BG2},'附件管理器');
    const items=this.items(); this.offset=Math.max(0,this.sel-this.h+4);
    items.slice(this.offset,this.offset+this.h-3).forEach((a,i)=>{
      const on = i+this.offset===this.sel, y=this.y+1+i, bg=on?T.MENUSEL:T.BG2;
      s.fillRect(this.x+1,y,this.x+this.w-2,y,' ',{bg});
      const state = a.pending ? `${a.phase === 'uploading'?'上传':'读取'} ${a.percent ?? '…'}%` : a.receiptId ? 'Host 附件' : a.binary ? `仅元数据 · ${a.error ?? '不可发送'}` : '图片';
      s.text(this.x+2,y,truncate(`${a.source ?? 'clipboard'} · ${a.name} · ${bytesLabel(a.bytes)||'?'} · ${state}`,this.w-6),{fg:on?T.SELFG:K.TXT,bg});
    });
    if(!items.length)s.text(this.x+2,this.y+2,'暂无附件',{fg:K.FAINT,bg:T.BG2});
    s.text(this.x+2,this.y+this.h-1,truncate('Enter 查看 · Shift+Enter 打开 · x 取消 · r 重试 · dd 移除 · Esc 退出',this.w-4),{fg:K.FAINT,bg:T.BG2});
  }
  onKey(ev) {
    const ch=ev.type==='text'?ev.text:ev.name==='char'?ev.key:ev.name;
    const item=this.items()[this.sel];
    if (ch==='d') {
      if (this.dArmed) { this.dArmed=false; this.remove(); }
      else { this.dArmed=true; this.app.toast('再按 d 删除附件'); }
      return true;
    }
    this.dArmed=false;
    if (ch==='x' && item?.pending) {
      if (item.controller) item.controller.abort(); else this.remove();
    } else if (ch==='r' && item?.binary) void this.app.retryUpload(item);
    else if (ch==='escape'||ch==='q') this.close();
    else if (ch==='up'||ch==='k') this.sel=wrapIndex(this.sel-1,this.items().length);
    else if (ch==='down'||ch==='j') this.sel=wrapIndex(this.sel+1,this.items().length);
    else if (ch==='enter') this.openItem(!!ev.shift);
    else return false;
    return true;
  }
  onMouse(ev) {
    if(ev.kind!=='press'||ev.button!==0) return false;
    const i=ev.y-this.y-1+(this.offset??0);
    if(i>=0&&i<this.items().length){const now=Date.now();if(this.sel===i&&this.lastClick&&now-this.lastClick<400)this.openItem(true);this.sel=i;this.lastClick=now;}
    return true;
  }
}

export class FilePicker extends Widget {
  constructor(app, { startPath, onPick, onCancel }) {
    const w = Math.min(76, app.screen.w - 4), h = Math.min(24, app.screen.h - 4); super({ x: Math.floor((app.screen.w - w) / 2), y: Math.floor((app.screen.h - h) / 2), w, h });
    this.app = app; this.path = startPath ?? process.cwd(); this.onPick = onPick; this.onCancel = onCancel; this.entries = []; this.sel = 0; this.scroll = 0; this.load();
  }
  load() { try { this.entries = readdirSync(this.path, { withFileTypes: true }).filter((e) => !e.name.startsWith(".")).sort((a,b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name)); } catch (e) { this.entries = []; this.app.toast(`读取失败: ${e.message}`); } this.sel = 0; this.scroll = 0; this.app.redraw(); }
  items() { return [{ name: "..", dir: true }, ...this.entries.map((e) => ({ name: e.name, dir: e.isDirectory() }))]; }
  activate() { const it = this.items()[this.sel]; if (!it) return; const path = it.name === ".." ? dirname(this.path) : join(this.path, it.name); if (it.dir) { this.path = path; this.load(); } else this.onPick?.(path); }
  render(s) {
    s.fillRect(this.x, this.y, this.x + this.w - 1, this.y + this.h - 1, ' ', { bg: T.BG2 });
    s.box(this.x, this.y, this.x + this.w - 1, this.y + this.h - 1, { fg: T.ACCENT, bg: T.BG2 }, 'Yazi 风格文件选择');
    if (this.h < 3) return;
    s.text(this.x + 2, this.y + 1, truncate(this.path, this.w - 4), { fg: T.DIM });
    const items = this.items(), n = this.h - 4;
    this.scroll = Math.max(0, Math.min(this.sel, Math.max(this.scroll, this.sel - n + 1)));
    for (let i = 0; i < n; i++) {
      const idx = this.scroll + i, it = items[idx];
      if (!it) break;
      const label = `${it.dir ? '▸' : '·'} ${it.name}${it.dir ? '/' : ''}`;
      drawChoiceRow(s, this.x + 1, this.y + 2 + i, this.w - 2, label, { selected: idx === this.sel, fg: it.dir ? T.ACCENT : T.TXT });
    }
    s.text(this.x + 2, this.y + this.h - 1, truncate('↑↓/jk 选择 · Enter/l 打开 · h上级 · Esc取消', this.w - 4), { fg: T.DIM });
  }
  onKey(ev){if(ev.type!=="key")return false;const n=this.items().length;if(ev.name==="escape"){this.onCancel?.();return true;}if(ev.name==="up"||(ev.name==="char"&&ev.key==="k")){this.sel=wrapIndex(this.sel-1,n);return true;}if(ev.name==="down"||(ev.name==="char"&&ev.key==="j")){this.sel=wrapIndex(this.sel+1,n);return true;}if(ev.name==="enter"||(ev.name==="char"&&ev.key==="l")){this.activate();return true;}if(ev.name==="backspace"||(ev.name==="char"&&ev.key==="h")){this.path=dirname(this.path);this.load();return true;}return false;}
  onMouse(ev){if(ev.kind==="press"&&ev.button===0){const idx=this.scroll+ev.y-this.y-2;if(idx>=0&&idx<this.items().length){this.sel=idx;this.activate();}return true;}if(ev.kind==="wheel-up"){this.sel=wrapIndex(this.sel-1,this.items().length);return true;}if(ev.kind==="wheel-down"){this.sel=wrapIndex(this.sel+1,this.items().length);return true;}return false;}
}

// ---- Trajectory view ----

export class TrajectoryPanel extends Widget {
  constructor(app) {
    super({ x: 30, y: 1, w: app.screen.w - 30, h: app.screen.h - 2 });
    this.app = app;
    this.steps = [];
    this.stats = null;
    this.loading = false;
    this.loadingOlder = false;
    this.hasMore = false;
    this.minSeq = null;
    this.allEvents = [];
    this.sessionId = null;
    this.expandedSteps = new Set(); // step identity keys rendered 详细 (expanded)
    this.selectedStepKey = null;    // stable first-event seq of the keyboard-selected step
    this.visibleStepIndices = [];   // current render order for circular ↑/↓ navigation
    this.flashKey = null;           // step key just jumped to (brief highlight)
    this.flashUntil = 0;
    this.loadPromise = null;        // dedupes concurrent load(currentSession)
    this.loadTarget = null;
    this.liveTickAt = 0;     // ⏱ live timer re-render throttle
    this.tailFetchAt = 0;    // tail-window auto-refresh throttle
    this.refreshing = false;
    this.winSeqLo = null;           // visible window = first-event SEQ range; null = follow the tail
    this.winSeqHi = null;
    // LEFT click toggles a step's 详细/简略 expansion (the ▸/▾ triangle).
    this.view = new ScrollView({ x: this.x, y: this.y, w: this.w, h: this.h, showScrollbar: true, onClick: (y) => this.#clickLine(y) });
    this.stepLines = [];
    this.query = "";
  }

  /** Total step count from the session stats (falls back to the newest loaded). */
  totalSteps() {
    return this.stats?.steps ?? (this.steps[this.steps.length - 1]?.step ?? this.steps.length);
  }

  /** LEFT click: toggle the step under the cursor; the "▲ 更早步骤" row loads
   *  one more window-width upward. */
  #clickLine(y) {
    if (this.hasMore && y === 1) { this.extendUp(); return true; }
    const si = this.stepLines[y];
    if (si !== undefined) { this.#toggleStep(si); return true; }
    return false;
  }

  #eventSummary(e) {
    const d = e.data ?? {};
    if (e.type === "user/message") return `❯ ${String(d.content?.[0]?.text ?? "").slice(0, 40)}`;
    if (e.type === "tool/call") return `⚙ ${d.name ?? "tool"} ${String(d.arguments ?? "").slice(0, 30)}`;
    if (e.type === "tool/result") return "↳ 结果";
    if (e.type === "assistant/message") return `◉ ${String(d.message?.content?.find((c) => c.type === "text")?.text ?? "").slice(0, 40)}`;
    if (e.type === "assistant/chunk") {
      const ch = d.chunk ?? {};
      // `text` is the 0.1.5 StreamChunk field (follow-stream frames); `delta`
      // is the legacy fixture vocabulary — accept both.
      return ch.type === "text-delta" ? String(ch.delta ?? ch.text ?? "").slice(0, 40) : `[${ch.blockType ?? ch.type}]`;
    }
    return e.type;
  }

  #selectedIndex() {
    if (this.steps.length === 0) return -1;
    let index = this.steps.findIndex((step) => this.stepKey(step) === this.selectedStepKey);
    if (index < 0) {
      index = this.visibleStepIndices[0] ?? this.steps.length - 1;
      this.selectedStepKey = this.stepKey(this.steps[index]);
    }
    return index;
  }
  #moveSelection(delta) {
    if (this.visibleStepIndices.length === 0) return false;
    const current = this.#selectedIndex();
    let pos = this.visibleStepIndices.indexOf(current);
    if (pos < 0) pos = this.visibleStepIndices.length - 1;
    const index = this.visibleStepIndices[wrapIndex(pos + delta, this.visibleStepIndices.length)];
    this.selectedStepKey = this.stepKey(this.steps[index]);
    const line = this.stepLines.indexOf(index);
    if (line < this.view.scrollY) this.view.scrollY = line;
    else if (line >= this.view.scrollY + this.view.h) this.view.scrollY = Math.max(0, line - this.view.h + 1);
    this.buildLines();
    this.app.redraw();
    return true;
  }
  #menuItems(si) {
    const step = this.steps[si];
    const key = step ? this.stepKey(step) : null;
    const currentIndex = () => this.steps.findIndex((candidate) => this.stepKey(candidate) === key);
    const open = step && this.expandedSteps.has(key);
    return step ? [
      { label: open ? "折叠（简略）" : "展开（详细）", action: () => { const index = currentIndex(); if (index >= 0) this.#toggleStep(index); } },
      { label: "转跳对话", action: () => { const index = currentIndex(); if (index >= 0) this.app.jumpToChatStep(index); } },
    ] : [];
  }
  openSelectedMenu() {
    const si = this.#selectedIndex();
    if (si < 0) return false;
    const line = this.stepLines.indexOf(si);
    this.app.openMenu(this.#menuItems(si), { x: this.view.x + 4, y: this.view.y + Math.max(0, line - this.view.scrollY) });
    return true;
  }
  #toggleStep(si) {
    const step = this.steps[si];
    if (!step) return;
    const key = this.stepKey(step);
    // Anchor: keep the step header at its current viewport row across the
    // expand/collapse layout change (rows are added/removed BELOW it).
    const headerLine = this.stepLines.indexOf(si);
    const topRow = headerLine >= 0 ? headerLine - this.view.scrollY : null;
    if (this.expandedSteps.has(key)) this.expandedSteps.delete(key);
    else this.expandedSteps.add(key);
    this.buildLines();
    if (topRow !== null) {
      const li2 = this.stepLines.indexOf(si);
      if (li2 >= 0) this.view.scrollY = Math.max(0, Math.min(li2 - topRow, this.view.maxScroll()));
    }
    this.app.redraw();
  }

  /** Stable identity across prepends: prefer the step/turn start sequence.
   *  A history page may begin in the middle of a step; its leading fragment
   *  then merges into the real start when the previous page arrives. */
  stepKey(step) { return step.startSeq ?? step.events[0]?.seq ?? `step-${step.step}`; }

  /** Step index whose events carry the given message id (-1 when absent). */
  indexOfMessage(messageId) {
    if (!messageId) return -1;
    for (let si = this.steps.length - 1; si >= 0; si--) {
      if (this.steps[si].events.some((e) => {
        const d = e.data ?? {};
        return (d.id ?? d.message?.id) === messageId;
      })) return si;
    }
    return -1;
  }

  /** Load older pages until at least `minCount` steps are loaded (or the
   *  session's first step is reached). Used by jumps and Home. */
  async ensureCount(minCount, maxPages = 80) {
    for (let i = 0; i < maxPages; i++) {
      if (!this.hasMore || this.steps.length >= minCount) break;
      this.app.setStatus(`加载更早轨迹…（已加载 ${this.steps.length} 步）`);
      await this.loadOlder();
    }
    this.app.setStatus("");
  }

  /** The visible window is a SEQ RANGE (first-event seqs are globally unique
   *  and monotonic; the server's step numbers restart after compactions and
   *  cannot be used as boundaries). null = follow the tail (newest 20). */
  setWindow(loSeq, hiSeq) {
    this.winSeqLo = loSeq;
    this.winSeqHi = hiSeq;
    this.buildLines();
  }

  /** Tail-follow window: the newest 20 loaded steps. */
  #tailWindow() {
    const n = this.steps.length;
    if (n === 0) return;
    const lo = Math.max(0, n - 20);
    this.winSeqLo = this.stepKey(this.steps[lo]);
    this.winSeqHi = this.stepKey(this.steps[n - 1]);
  }

  /** Seq of the step at the top of the viewport (for anchoring after growth). */
  #topVisibleSeq() {
    const si = this.stepLines[this.view.scrollY];
    return si !== undefined ? this.stepKey(this.steps[si]) : null;
  }

  /** Scroll so the given step seq sits at the top of the viewport. */
  #anchorScroll(seq) {
    const li = this.stepLines.findIndex((si) => this.stepKey(this.steps[si]) === seq);
    if (li >= 0) this.view.scrollY = Math.max(0, Math.min(li, this.view.maxScroll()));
  }

  /** Scroll to a step: open a ±20 window around it (loading older pages on
   *  demand), auto-expand and highlight the step. */
  async jumpToStep(si) {
    if (si < 0 || si >= this.steps.length) return;
    const key = this.stepKey(this.steps[si]);
    this.expandedSteps.add(key);
    this.selectedStepKey = key;
    this.flashKey = key;
    this.flashUntil = Date.now() + 3000;
    // load older pages until at least 20 steps sit above the target
    for (let i = 0; i < 80 && this.hasMore; i++) {
      if (this.steps.findIndex((s) => this.stepKey(s) === key) >= 20) break;
      await this.loadOlder();
    }
    const idx = this.steps.findIndex((s) => this.stepKey(s) === key);
    if (idx < 0) return;
    const lo = Math.max(0, idx - 20), hi = Math.min(this.steps.length - 1, idx + 20);
    this.setWindow(this.stepKey(this.steps[lo]), this.stepKey(this.steps[hi]));
    const li = this.stepLines.indexOf(idx);
    this.view.scrollY = li >= 0 ? Math.max(0, Math.min(li - 2, this.view.maxScroll())) : 0;
    this.app.redraw();
  }

  /** PgUp: extend the window 10 steps upward (loading older if needed),
   *  keeping the view anchored on the step that was at the top. */
  async extendUp() {
    if (this.winSeqLo == null) this.#tailWindow();
    if (this.steps.length === 0) return;
    let topIdx = this.steps.findIndex((s) => this.stepKey(s) === this.winSeqLo);
    if (topIdx < 0) topIdx = 0;
    if (topIdx === 0 && !this.hasMore) { this.app.toast("已到最早步骤"); return; }
    // ensure at least 10 steps above the window top are loaded
    for (let i = 0; i < 80 && this.hasMore && topIdx < 10; i++) {
      await this.loadOlder();
      topIdx = this.steps.findIndex((s) => this.stepKey(s) === this.winSeqLo);
    }
    const anchorSeq = this.#topVisibleSeq();
    this.winSeqLo = this.stepKey(this.steps[Math.max(0, topIdx - 10)]);
    this.buildLines();
    if (anchorSeq != null) this.#anchorScroll(anchorSeq);
    this.app.redraw();
  }

  /** PgDn: extend the window 10 steps downward (the newer steps are already
   *  loaded — the tail is always kept). */
  extendDown() {
    if (this.winSeqLo == null) this.#tailWindow();
    if (this.steps.length === 0) return;
    let bottomIdx = this.steps.length - 1;
    for (let i = this.steps.length - 1; i >= 0; i--) {
      if (this.stepKey(this.steps[i]) <= this.winSeqHi) { bottomIdx = i; break; }
    }
    const target = Math.min(this.steps.length - 1, bottomIdx + 10);
    if (target === bottomIdx) { this.app.toast("已到最新步骤"); return; }
    this.winSeqHi = this.stepKey(this.steps[target]);
    this.buildLines();
    this.app.redraw();
  }

  /** Home: jump to the very first steps (loading all the way back). */
  async gotoHome() {
    for (let i = 0; i < 80 && this.hasMore; i++) {
      this.app.setStatus(`加载全部步骤…（已加载 ${this.steps.length} 步）`);
      await this.loadOlder();
    }
    this.app.setStatus("");
    if (this.steps.length === 0) return;
    const hi = Math.min(19, this.steps.length - 1);
    this.setWindow(this.stepKey(this.steps[0]), this.stepKey(this.steps[hi]));
    this.view.scrollY = 0;
    this.app.toast("已跳到最早步骤");
    this.app.redraw();
  }

  /** End: jump to the newest steps. */
  gotoEnd() {
    if (this.steps.length === 0) return;
    const lo = Math.max(0, this.steps.length - 20);
    this.setWindow(this.stepKey(this.steps[lo]), this.stepKey(this.steps[this.steps.length - 1]));
    this.view.scrollY = this.view.maxScroll();
    this.app.toast("已跳到最新步骤");
    this.app.redraw();
  }

  /** Chat → trajectory jump target: load the current session's steps (if not
   *  already), page back until the message's step is loaded, then jump. */
  async focusMessage(messageId) {
    if (this.sessionId !== this.app.currentSession || this.steps.length === 0) {
      await this.load(this.app.currentSession);
    }
    let si = this.indexOfMessage(messageId);
    for (let i = 0; si < 0 && this.hasMore && i < 10; i++) {
      await this.loadOlder();
      si = this.indexOfMessage(messageId);
    }
    if (si < 0 && messageId) {
      // still not found — the message is far back; scan everything (bounded)
      await this.ensureCount(Infinity, 60);
      si = this.indexOfMessage(messageId);
    }
    if (si >= 0) {
      const S = this.steps[si].step;
      await this.jumpToStep(si);
      this.app.toast(`已定位到 step ${S}`);
    } else if (this.steps.length) {
      await this.jumpToStep(this.steps.length - 1);
      this.app.toast(messageId ? "对应步骤不在已加载窗口" : "消息未关联步骤，已到最新步骤");
    }
  }
  relayout(x, y, w, h) {
    this.x = x; this.y = y; this.w = w; this.h = h;
    this.view.x = x; this.view.y = y; this.view.w = w; this.view.h = h;
    this.buildLines();
  }
  async load(sessionId) {
    // Re-entry into the same session reuses the already-built steps — instant,
    // like the web view (which keeps its timeline in memory). A fresh session
    // or an explicit refresh (r) re-fetches the recent window.
    if (this.sessionId === sessionId && this.steps.length > 0) {
      this.loading = false;
      this.buildLines();
      this.app.redraw();
      return;
    }
    // Dedupe concurrent loads of the same session (setMode + focusMessage).
    if (this.loadPromise && this.loadTarget === sessionId) return this.loadPromise;
    const token = (this.loadToken ?? 0) + 1;
    this.loadToken = token;
    this.loadTarget = sessionId;
    const promise = this.#doLoad(sessionId, token);
    this.loadPromise = promise;
    try { await promise; }
    finally { if (this.loadPromise === promise) { this.loadPromise = null; this.loadTarget = null; } }
  }
  async #doLoad(sessionId, token) {
    this.sessionId = sessionId;
    this.loading = true;
    this.steps = [];
    this.allEvents = [];
    this.stats = null;
    this.hasMore = false;
    this.minSeq = null;
    this.expandedSteps.clear();
    this.selectedStepKey = null;
    this.visibleStepIndices = [];
    this.flashKey = null; this.flashUntil = 0;
    this.winSeqLo = null; this.winSeqHi = null;
    this.query = "";
    this.view.scrollY = 0;
    this.app.setStatus("加载轨迹…");
    try {
      // One bounded call for the recent steps (maxMessages = model messages =
      // steps). Older steps load on demand via PgUp/click.
      const h = await this.app.api.call("session.history", { sessionId, maxMessages: 20 });
      if (this.sessionId !== sessionId || this.loadToken !== token) return;
      this.stats = h.projections?.values?.sessionStats ?? null;
      this.minSeq = h.events[0]?.event?.seq ?? null;
      this.hasMore = h.hasMore;
      const bySeq = new Map();
      for (const wrapped of h.events ?? []) { const seq = wrapped?.event?.seq; if (seq != null) bySeq.set(seq, wrapped); }
      this.allEvents = [...bySeq.values()].sort((a, b) => a.event.seq - b.event.seq);
      this.build();
    } catch (e) { this.app.toast(`轨迹加载失败: ${e.message}`); }
    this.loading = false;
    this.app.setStatus("");
    this.buildLines();
    this.app.redraw();
  }
  async loadOlder() {
    if (!this.hasMore || this.loadingOlder || this.minSeq == null) return;
    const sessionId = this.sessionId;
    const token = this.loadToken;
    this.loadingOlder = true;
    this.app.setStatus("加载更早轨迹…");
    try {
      const h = await this.app.api.call("session.history", { sessionId, beforeSeq: this.minSeq, maxMessages: 40 });
      if (this.sessionId !== sessionId || this.loadToken !== token) { this.loadingOlder = false; return; }
      if (h.events.length === 0) { this.hasMore = false; }
      else {
        const previousMinSeq = this.minSeq;
        this.minSeq = h.events[0]?.event?.seq ?? this.minSeq;
        this.hasMore = h.hasMore && this.minSeq < previousMinSeq;
        const bySeq = new Map();
        for (const wrapped of [...h.events, ...this.allEvents]) {
          const seq = wrapped?.event?.seq;
          if (seq == null) continue;
          bySeq.set(seq, wrapped);
        }
        const selectedEventSeq = this.steps.find((step) => this.stepKey(step) === this.selectedStepKey)?.events[0]?.seq ?? null;
        const expandedEventSeqs = [...this.expandedSteps].map((key) => this.steps.find((step) => this.stepKey(step) === key)?.events[0]?.seq).filter((seq) => seq != null);
        this.allEvents = [...bySeq.values()].sort((a, b) => a.event.seq - b.event.seq);
        this.build();
        const keyForEvent = (seq) => { const step = this.steps.find((candidate) => candidate.events.some((event) => event.seq === seq)); return step ? this.stepKey(step) : null; };
        if (selectedEventSeq != null) this.selectedStepKey = keyForEvent(selectedEventSeq);
        this.expandedSteps = new Set(expandedEventSeqs.map(keyForEvent).filter((key) => key != null));
      }
    } catch (e) { this.app.toast(`加载更早失败: ${e.message}`); }
    this.loadingOlder = false;
    this.app.setStatus("");
    this.buildLines();
    this.app.redraw();
  }
  build() {
    // Segment on step/start: turn/start is turn metadata, not a model step.
    // Keep leading pre-step/page fragments so events remain inspectable and
    // merge them into the first real step rather than fabricating phantom rows.
    const steps = [];
    let cur = null;
    let pending = [];
    for (const { event } of this.allEvents) {
      const d = event.data ?? {};
      if (event.type === "turn/start") {
        if (cur && cur.events.length) steps.push(cur);
        else if (pending.length) steps.push({ events: pending, step: "?", startSeq: null, partial: true });
        cur = null; pending = [event];
      } else if (event.type === "step/start") {
        if (cur && cur.events.length) steps.push(cur);
        if (pending.length && pending[0]?.type !== "turn/start") {
          steps.push({ events: pending, step: "?", startSeq: null, partial: true });
          pending = [];
        }
        cur = { events: [...pending, event], step: d.step ?? steps.length + 1, turn: d.turn ?? pending[0]?.data?.turn, startSeq: event.seq };
        pending = [];
      } else if (!cur) {
        pending.push(event);
      } else {
        cur.events.push(event);
      }
    }
    if (!cur && pending.length) cur = { events: pending, step: "?", turn: pending.find((event) => event.type === "turn/start")?.data?.turn, startSeq: null, partial: true };
    if (cur && cur.events.length) steps.push(cur);
    // Keep every loaded step: Home/End navigation pages across the whole
    // session, so older steps must survive until `r` re-fetches fresh.
    this.steps = steps;
  }
  buildLines() {
    const w = Math.max(40, this.w - 2);
    const N = this.totalSteps();
    // Window boundaries are SEQ-based (step numbers restart after compaction).
    let loSeq = this.winSeqLo, hiSeq = this.winSeqHi;
    if (loSeq == null && this.steps.length) {
      const lo = Math.max(0, this.steps.length - 20);
      loSeq = this.stepKey(this.steps[lo]);
      hiSeq = this.stepKey(this.steps[this.steps.length - 1]);
    }
    const winIdxLo = this.steps.findIndex((s) => this.stepKey(s) === loSeq);
    const winIdxHi = this.steps.findIndex((s) => this.stepKey(s) === hiSeq);
    if (this.steps.length && (winIdxLo < 0 || winIdxHi < 0)) {
      loSeq = this.stepKey(this.steps[Math.max(0, this.steps.length - 20)]);
      hiSeq = this.stepKey(this.steps[this.steps.length - 1]);
      this.winSeqLo = loSeq; this.winSeqHi = hiSeq;
    }
    const safeLo = this.steps.findIndex((s) => this.stepKey(s) === loSeq);
    const safeHi = this.steps.findIndex((s) => this.stepKey(s) === hiSeq);
    const loStepNum = this.steps[safeLo]?.step ?? "?";
    const hiStepNum = this.steps[safeHi]?.step ?? "?";
    const lines = [];
    lines.push([{ t: "轨迹 — ↑↓ 选择 · Ctrl+↑↓ 滚动 · Space 展开 · Enter 转跳对话 · Ctrl+R 菜单 · PgUp/PgDn 加载", fg: K.ACCENT, bold: true }]);
    if (this.hasMore) lines.push([{ t: "▲ 更早步骤（点击 / PgUp 向上加载 10 步）", fg: K.FAINT }]);
    else lines.push([{ t: "" }]);
    const st = this.stats;
    if (st) {
      lines.push([{ t: `回合 ${st.turns} · 步骤 ${st.steps} · LLM ${fmtMs(st.llmMs)} · 工具 ${fmtMs(st.toolMs)}`, fg: K.DIM }]);
    }
    lines.push([{ t: `窗口 #${safeLo + 1}–#${safeHi + 1}（已加载 ${this.steps.length}${this.hasMore ? "+" : ""}）· step ${loStepNum}–${hiStepNum}${this.winSeqLo == null ? "（跟随最新）" : ""}：`, fg: K.DIM, underline: true }]);
    this.stepLines = [];
    const list = (this.query
      ? this.steps.filter((t) => t.events.some((e) => {
        const d = e.data ?? {};
        const hay = `${e.type} ${d.name ?? ""} ${typeof d.content === "string" ? d.content : ""}`.toLowerCase();
        return hay.includes(this.query.toLowerCase());
      }))
      : this.steps.filter((s) => {
        const k = this.stepKey(s);
        return k >= loSeq && k <= hiSeq;
      })).reverse();
    this.visibleStepIndices = list.map((step) => this.steps.indexOf(step));
    if (this.visibleStepIndices.length && !this.visibleStepIndices.some((si) => this.stepKey(this.steps[si]) === this.selectedStepKey)) {
      // The newest step is the first rendered row because trajectory is reverse chronological.
      this.selectedStepKey = this.stepKey(this.steps[this.visibleStepIndices[0]]);
    }
    for (const step of list) {
      const si = this.steps.indexOf(step);
      const tools = [...new Set(step.events.filter((e) => e.type === "tool/call").map((e) => e.data?.name))];
      const hasReasoning = step.events.some((e) => e.type === "assistant/chunk" && e.data?.chunk?.blockType === "reasoning");
      const t0 = step.events[0]?.time, t1 = step.events[step.events.length - 1]?.time;
      // deep-dive style live timer: the newest step ticks while the turn runs
      const isLiveTail = this.app.chat?.running && this.winSeqLo == null && si === this.steps.length - 1;
      const dur = isLiveTail ? `⏱${fmtMs(Date.now() - (t0 ?? Date.now()))}` : (t0 && t1 ? fmtMs(t1 - t0) : "—");
      // Tool-heavy timelines stay neutral: gray reveals the clickable step
      // range without turning every successful bash call into a green slab.
      const bg = tools.length ? T.CARD : hasReasoning ? T.THINKBG : T.CARD;
      const summary = tools.slice(0, 3).join(",") || (hasReasoning ? "模型推理" : "纯文本");
      const open = this.expandedSteps.has(this.stepKey(step));       // 详细
      const flash = this.flashKey === this.stepKey(step) && Date.now() < this.flashUntil;
      const rowBg = flash ? T.ACCENT : bg;
      const selected = this.stepKey(step) === this.selectedStepKey;
      const srcKind = (step.events ?? []).find((e) => e.type === "user/message")?.data?.source?.kind;
      let summary2 = summary;
      let srcPrefix = "";
      const srcLabel = srcKind ? sourceBadge(srcKind) : "";
      if (srcKind === "plugin" || srcKind === "goal") { srcPrefix = `${sourceBadge(srcKind)} `; summary2 = `${srcKind === "goal" ? `目标轮 ${step.events.find((e) => e.type === "user/message")?.data?.source?.round ?? "?"}` : "注入上下文"} · ${summary}`; }
      const label = `${selected ? "=>" : "  "} ${open ? "▾" : "▸"} ${srcPrefix}step ${String(step.step).padStart(3)}  ${pad(dur, 8)}  ${summary2}  ${open ? "[折叠]" : "[展开]"}`;
      const segs = [{ t: label, fg: flash ? T.SELFG : K.TXT, bg: rowBg, bold: true }];
      const fill = w - strWidth(label);
      if (fill > 0) segs.push({ t: " ".repeat(fill), bg: rowBg });
      lines.push(segs);
      this.stepLines[lines.length - 1] = si;
      if (open) {
        // 详细 mode = deep dive: the step's events inline under its color
        // block, each with its OWN duration (web-style Δ timer: time since
        // the previous event; the first is measured from the step start).
        // Expanded means complete: every event stays reachable by ordinary
        // viewport scrolling, replacing the removed duplicate detail picker.
        const evs = step.events;
        let prev = null;
        for (const e of evs) {
          const dt = prev != null && e.time != null ? ` Δ${fmtMs(e.time - prev)}` : "";
          lines.push([{ t: `    #${String(e.seq).padStart(4)}${dt} ${truncate(this.#eventSummary(e), w - 12 - strWidth(dt))}`, fg: K.DIM, bg }]);
          this.stepLines[lines.length - 1] = si;
          prev = e.time;
        }
      }
    }
    this.view.setLines(lines);
  }
  render(screen) {
    screen.fillRect(this.x, this.y, this.x + this.w - 1, this.y + this.h - 1, ' ', { bg: T.BG });
    if (this.loading && this.steps.length === 0) {
      screen.text(this.x + 2, this.y + 1, "加载轨迹…", { fg: K.FAINT });
      return;
    }
    // the live step's ⏱ timer re-renders once per second while the turn runs,
    // and the tail window refreshes periodically so a NEW turn's step (and
    // its timer) appears without pressing r
    if (this.app.chat?.running && this.winSeqLo == null) {
      if (Date.now() - (this.liveTickAt ?? 0) > 1000) {
        this.liveTickAt = Date.now();
        this.buildLines();
      }
      if (!this.refreshing && Date.now() - (this.tailFetchAt ?? 0) > 4000) {
        this.tailFetchAt = Date.now();
        this.#refreshTail();
      }
    }
    this.view.render(screen);
  }
  /** Re-fetch the tail window while following the live turn. */
  async #refreshTail() {
    if (!this.sessionId || this.loadingOlder) return;
    const sessionId = this.sessionId;
    const token = this.loadToken;
    this.refreshing = true;
    try {
      const h = await this.app.api.call("session.history", { sessionId, maxMessages: 20 });
      if (this.sessionId !== sessionId || this.loadToken !== token) { this.refreshing = false; return; }
      if (this.loadingOlder || this.winSeqLo != null) { this.refreshing = false; return; }
      const bySeq = new Map();
      for (const wrapped of h.events ?? []) { const seq = wrapped?.event?.seq; if (seq != null) bySeq.set(seq, wrapped); }
      this.allEvents = [...bySeq.values()].sort((a, b) => a.event.seq - b.event.seq);
      this.minSeq = this.allEvents[0]?.event?.seq ?? this.minSeq;
      this.hasMore = h.hasMore;
      this.stats = h.projections?.values?.sessionStats ?? this.stats;
      this.build();
      this.buildLines();
      this.app.redraw();
    } catch { /* next tick retries */ }
    this.refreshing = false;
  }
  onMouse(ev) {
    // RIGHT click on a step: context menu (expand/collapse · jump · detail).
    if (ev.kind === "press" && ev.button === 2) {
      const y = ev.y - this.view.y + this.view.scrollY;
      const si = this.stepLines[y];
      const step = si !== undefined ? this.steps[si] : null;
      if (step) {
        this.selectedStepKey = this.stepKey(step);
        this.buildLines();
        this.app.openMenu(this.#menuItems(si), ev);
        return true;
      }
      if (this.hasMore && y === 1) {
        this.app.openMenu([{ label: "加载更早步骤", action: () => this.loadOlder() }], ev);
        return true;
      }
      // swallow right-clicks on non-step rows (header/stats) so they cannot
      // leak into the chat view's context menu underneath.
      return this.view.inside(ev.x, ev.y);
    }
    // wheel / scrollbar / LEFT-click toggle keep working (view.onClick)
    if (this.view.onMouse(ev)) return true;
    // swallow left-clicks on non-step rows (header/stats) so they cannot
    // leak through to the chat view underneath (which shares this rectangle).
    if (ev.kind === "press" && ev.button === 0 && this.view.inside(ev.x, ev.y)) return true;
    return false;
  }
  onKey(ev) {
    // Legacy terminals deliver an unmodified Space as text rather than a key
    // event. It is a trajectory action, not a hidden-query character.
    if (ev.type === "text" && ev.text === " ") { const si = this.#selectedIndex(); if (si >= 0) this.#toggleStep(si); return true; }
    if (ev.type === "text") { this.query += ev.text; this.buildLines(); this.app.redraw(); return true; }
    if (ev.type !== "key") return false;
    if (ev.name === "escape") {
      if (this.query) { this.query = ""; this.buildLines(); this.app.redraw(); return true; }
      this.app.setMode("chat");
      return true;
    }
    if (ev.name === "backspace") { this.query = this.query.slice(0, -1); this.buildLines(); this.app.redraw(); return true; }
    if (ev.ctrl && (ev.name === "up" || ev.name === "down")) { this.view.scroll(ev.name === "up" ? -1 : 1); this.app.redraw(); return true; }
    if (ev.name === "up" || ev.name === "down") return this.#moveSelection(ev.name === "up" ? -1 : 1);
    if (ev.name === "char" && ev.key === " " && !ev.ctrl) { const si = this.#selectedIndex(); if (si >= 0) this.#toggleStep(si); return true; }
    if (ev.name === "enter") { const si = this.#selectedIndex(); if (si >= 0) this.app.jumpToChatStep(si); return true; }
    if (ev.name === "char" && ev.key === "r" && ev.ctrl) return this.openSelectedMenu();
    if (ev.name === "char" && ev.key === "r" && !ev.ctrl) {
      this.winSeqLo = this.winSeqHi = null;
      this.steps = [];
      this.selectedStepKey = null;
      this.load(this.sessionId);
      return true;
    }
    if (ev.name === "pgup") { this.extendUp(); return true; }
    if (ev.name === "pgdn") { this.extendDown(); return true; }
    if (ev.name === "home") { this.gotoHome(); return true; }
    if (ev.name === "end") { this.gotoEnd(); return true; }
    return false;
  }
}

export function fmtMs(ms) {
  if (ms == null || isNaN(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return `${(ms / 60000).toFixed(1)}m`;
}

// ---- Terminal image viewer (kitty graphics / external viewer / chafa) ----

export function kittyCapable(env = process.env) {
  if (env.KITTY_WINDOW_ID || env.TERM_PROGRAM === "WezTerm" || env.TERM === "xterm-kitty") return true;
  if (env.DSH_TUI_NO_KITTY) return false;
  return false;
}

export class ImagePopup extends Popup {
  constructor({ app, ref, sessionId, refs = null, index = 0, returnTo = null }) {
    const w = Math.min(80, app.screen.w - 4), h = Math.min(24, app.screen.h - 4);
    super({
      x: Math.floor((app.screen.w - w) / 2), y: Math.floor((app.screen.h - h) / 2),
      w, h, title: `▣ ${truncate(ref?.name ?? "image", 50)}`,
      lines: [[{ t: "加载中…", fg: K.DIM }]],
      buttons: [],
      onAction: () => this.closePreview(),
    });
    this.app = app;
    this.refs = (refs && refs.length > 0) ? refs : [ref];
    this.index = Math.min(index, this.refs.length - 1);
    this.ref = this.refs[this.index];
    this.sessionId = sessionId;
    this.returnTo = returnTo;
    this.data = null;
    this.imageCache = new ImageCache();
    this.kittyImage = null;
    this.imageKey = "";
    this.kittySentKey = "";
    this.kittyId = Math.floor(Math.random() * 2147483646) + 1;
    this.kittyIds = new Set([this.kittyId]);
    this.pixelWidth = ref?.width ?? null;
    this.pixelHeight = ref?.height ?? null;
    this.load();
  }
  #deleteKittyImage() {
    if (this.kittyId && this.app.term?.output) this.app.term.output.write(`\x1b_Ga=d,d=i,i=${this.kittyId},q=2\x1b\\`);
    // Kitty pixels live outside our framebuffer. After deletion, invalidate the
    // ANSI diff cache so the text cells underneath are physically repainted.
    if (this.app.screen) this.app.screen.prev = null;
  }
  #show(idx) {
    // Remove the current placement before allocating/transmitting the next
    // image; otherwise the first gallery item remains welded underneath.
    this.#deleteKittyImage();
    this.index = (idx + this.refs.length) % this.refs.length;
    this.ref = this.refs[this.index];
    this.data = null;
    this.kittyImage = null;
    this.kittySentKey = "";
    this.kittyId = Math.floor(Math.random() * 2147483646) + 1;
    this.kittyIds.add(this.kittyId);
    this.lines = [[{ t: "加载中…", fg: K.DIM }]];
    this.app.redraw();
    this.load();
  }
  galleryTitle() {
    const nm = this.ref?.name ?? "image";
    const dims = this.ref?.width ? ` · ${this.ref.width}×${this.ref.height}` : "";
    return `▣ ${truncate(nm, 40)}${this.refs.length > 1 ? ` (${this.index + 1}/${this.refs.length})` : ""}${dims}`;
  }
  onKey(ev) {
    if (ev.type === "key" && ev.name === "left" && this.refs.length > 1) { this.#show(this.index - 1); return true; }
    if (ev.type === "key" && ev.name === "right" && this.refs.length > 1) { this.#show(this.index + 1); return true; }
    if (ev.type === "key" && ev.name === "enter") { this.openExternal(); return true; }
    if (ev.type === "key" && ev.name === "escape") { this.closePreview(); return true; }
    if (ev.type === "key" && ev.name === "char" && ev.key === "y") { this.copyImage(); return true; }
    return true;
  }
  onMouse(ev) {
    if (ev.kind === "press" && ev.button === 0) { const now = Date.now(); if (this.lastClickAt && now - this.lastClickAt < 400) { this.openExternal(); this.lastClickAt = 0; } else this.lastClickAt = now; return true; }
    if (ev.kind === "press" && ev.button === 2) { this.app.openMenu([{ label: "打开系统查看器", action: () => this.openExternal() }, { label: "复制图片", action: () => this.copyImage() }], ev); return true; }
    return super.onMouse(ev);
  }
  closePreview() {
    this.loading?.abort();
    this.#deleteKittyImage();
    // Defensive cleanup for every id allocated while browsing this gallery.
    // Some terminals may process a switch/delete out of order under load.
    if (this.app.term?.output) for (const id of this.kittyIds) this.app.term.output.write(`\x1b_Ga=d,d=i,i=${id},q=2\x1b\\`);
    if (this.app.screen) this.app.screen.prev = null;
    if (this.returnTo) {
      this.returnTo.sel = Math.max(0, Math.min(this.index, this.returnTo.items().length - 1));
      this.app.overlay = this.returnTo;
      this.app.focus(this.returnTo);
      this.app.redraw();
    } else this.app.closeOverlay();
  }
  copyImage() {
    if (!this.data) return;
    try {
      const child = execFile("wl-copy", ["--type", this.mediaType], { timeout: 4000, maxBuffer: 65536 },
        error => this.app.toast(error ? "复制图片失败，请检查 wl-copy" : "图片已复制到剪贴板"));
      child.stdin.on("error", () => {}).end(this.data);
    }
    catch (e) { this.app.toast(`复制图片失败: ${e.message}`); }
  }
  async load() {
    this.loading?.abort();
    this.loading = new AbortController();
    const { signal } = this.loading;
    const ref = this.ref;
    try {
      let encoded = ref?.data;
      if (!encoded) {
        if (!this.sessionId || !ref?.attachmentId) throw new Error("无附件引用");
        const res = await this.app.api.call("session.attachment", { sessionId: this.sessionId, attachmentId: ref.attachmentId });
        if (signal.aborted) return;
        encoded = res?.data;
      }
      if (typeof encoded !== "string" && !(encoded instanceof Uint8Array)) throw new Error("无图片数据");
      if (Buffer.byteLength(encoded, "base64") > 32 * 1024 * 1024) throw new Error("图片过大");
      const data = Buffer.from(encoded, "base64");
      const dims = imageDimensions(data);
      if (!dims?.width || !dims.height || dims.width * dims.height > 64_000_000) throw new Error("图片格式或尺寸无效");
      // Keep the original for copy/open. Only the Kitty payload is a PNG.
      this.data = data;
      this.mediaType = `image/${dims.format.toLowerCase()}`;
      this.pixelWidth = dims.width;
      this.pixelHeight = dims.height;
      this.title = this.galleryTitle();
      this.lines = [[{ t: `${this.mediaType} · ${dims.width}×${dims.height} · ${Math.round(data.length / 1024)}KB`, fg: K.DIM }], [{ t: `Enter/双击 默认程序 · y 复制 · Esc 关闭${this.refs.length > 1 ? " · ←/→ 切换" : ""}`, fg: K.FAINT }]];
      if (kittyCapable() && this.app.term?.kitty !== false) {
        const image = await this.imageCache.get(data, dims, signal);
        if (signal.aborted) return;
        this.kittyImage = image;
        this.imageKey = image.key;
      } else if (this.app.term?.noImage) {
        // Accessibility mode keeps the image metadata but does not launch a
        // text-art converter or emit terminal graphics protocols.
      } else {
        const text = await this.tryChafa(data, signal);
        if (signal.aborted) return;
        if (text) this.lines = text.trimEnd().split("\n").map(line => [{ t: truncate(line, this.w - 4), fg: K.TXT }]);
        else this.lines.push([{ t: "终端不支持 Kitty，且无可用的 chafa 预览", fg: K.DIM }]);
      }
    } catch (e) {
      if (signal.aborted) return;
      this.lines = [[{ t: `加载失败: ${e.message}`, fg: K.ERR }]];
    }
    this.app.redraw();
  }
  tryChafa(data, signal) {
    const size = `${Math.max(1, Math.min(70, this.w - 6))}x${Math.max(4, this.h - 6)}`;
    return new Promise(resolve => {
      const child = execFile("chafa", ["--format", "symbols", "--colors", "none", "--animate", "off", "--size", size, "-"],
        { signal, encoding: "utf8", timeout: 4000, maxBuffer: 128 * 1024 }, (error, out) => resolve(error ? null : out));
      child.stdin.on("error", () => resolve(null)).end(data);
    });
  }
  async openExternal() {
    if (!this.data) return;
    try {
      const tmp = join(tmpdir(), `dsh-tui-${randomUUID()}.${this.mediaType.slice(6)}`);
      await writeFile(tmp, this.data, { flag: "wx", mode: 0o600 });
      const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
      const args = process.platform === "win32" ? ["/c", "start", "", tmp] : [tmp];
      const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
      child.on("error", error => this.app.toast(`打开失败: ${error.message}`));
      child.unref();
      this.app.toast(`已在查看器中打开: ${tmp}`);
    } catch (e) {
      this.app.toast(`打开失败: ${e.message}`);
    }
  }
  kittyTransmit() {
    // kitty graphics protocol: transmit + place. Returns ANSI or "".
    if (!this.kittyImage || !kittyCapable() || this.app.term?.kitty === false) return "";
    const maxW = Math.min(70, this.w - 6), maxH = Math.max(4, this.h - 7);
    // Terminal cells are roughly twice as tall as wide. Fit by source aspect
    // ratio so a portrait screenshot cannot spill over the popup/TUI.
    const aspect = this.pixelWidth && this.pixelHeight ? this.pixelWidth / this.pixelHeight : 1;
    let w = maxW, h = Math.max(1, Math.round(w / Math.max(0.05, aspect) / 2));
    if (h > maxH) { h = maxH; w = Math.max(1, Math.min(maxW, Math.round(h * aspect * 2))); }
    // Screen redraws every second for clocks/timers. Transmit once per loaded
    // image instead of streaming the full base64 payload on every frame.
    if (this.kittySentKey === this.imageKey) return "";
    this.kittySentKey = this.imageKey;
    const b64 = this.kittyImage.base64;
    const chunks = [];
    for (let i = 0; i < b64.length; i += 4096) chunks.push(b64.slice(i, i + 4096));
    // Only the first chunk carries transmission metadata; continuation chunks
    // carry `m` alone. `a=f` is not a Kitty action and made WezTerm silently
    // discard every chunk after the first.
    const payload = chunks.map((c, i) => i === 0
      ? `\x1b_Ga=t,f=100,i=${this.kittyId},q=2,m=${chunks.length === 1 ? 0 : 1};${c}\x1b\\`
      : `\x1b_Gm=${i === chunks.length - 1 ? 0 : 1};${c}\x1b\\`).join("");
    // Kitty places at the current cursor. Screen.render() leaves the cursor at
    // an arbitrary diff cell, so explicitly move to the popup image viewport.
    const move = `\x1b[${this.y + 4};${this.x + 3}H`;
    // Supplying both c and r stretches the raster to that exact cell box.
    // Supply only the limiting dimension so Kitty/WezTerm preserves aspect.
    const sourceAspect = this.pixelWidth && this.pixelHeight ? this.pixelWidth / this.pixelHeight : 1;
    let cols=w,rows=Math.max(1,Math.round(cols/sourceAspect/2));
    if(rows>h){rows=h;cols=Math.max(1,Math.min(w,Math.round(rows*sourceAspect*2)));}
    const place = `\x1b_Ga=p,i=${this.kittyId},c=${cols},r=${rows},q=2\x1b\\`;
    return payload + move + place;
  }
}

// ---- ControlPanel: leader panel (快捷键 / 命令 / 设置，Tab 翻页；设置内 Shift+Tab 次级翻页) ----

const DEFAULT_COMMANDS = [
  { name: "compact", description: "Compact older conversation history", input: { hint: "" } },
  { name: "export", description: "Download this Session log as a ZIP archive", input: { hint: "" } },
  { name: "feedback", description: "record feedback about this session", input: { hint: "<text>" } },
  { name: "goal", description: "set or view the goal for a long-running task", input: { hint: "[<objective>|clear|edit <objective>|pause|resume]" } },
  { name: "permission", description: "Switch the permission preset (sandbox mode + approval policy)", input: { hint: "<preset>" } },
  { name: "plan", description: "Enter or leave plan mode", input: { hint: "[off|message]" } },
];

export class ControlPanel extends Widget {
  constructor(app, { startPage = 0 } = {}) {
    const w = Math.min(104, app.screen.w - 4);
    const h = Math.min(24, app.screen.h - 4);
    super({ x: Math.floor((app.screen.w - w) / 2), y: Math.floor((app.screen.h - h) / 2), w, h });
    this.app = app;
    // Prefix-key page (leader, nvim-style EDITING logic only): a one-key
    // command page as the START page; the keys fire only while this page is
    // shown, so it never leaks into normal mode.
    this.pages = ["前缀", "快捷键", "命令", "设置", "插件"];
    this.page = startPage;
    this.pluginQuery = ""; this.pluginFilter = false;
    this.sel = 0;
    this.scroll = 0;
    this.commands = DEFAULT_COMMANDS;
    this.plugins = null;
    this.pluginError = null;
    this.loadCommands();
    this.loadPlugins();
  }
  editShortcut(id){const back=this,b=keyBindings()[id];const input=new Input({x:this.x+8,y:this.y+7,w:this.w-16,h:1,prompt:'JSON: ',allowEmptyEnter:true,onEnter(value){try{const parsed=JSON.parse(value);if(!["normal","insert","all"].includes(parsed.mode)||typeof parsed.key!=="string"||!parsed.key.trim())throw new Error('需要 {"mode":"normal|insert|all","key":"..."[, "key2":"..."]}');const k2=typeof parsed.key2==="string"?parsed.key2.trim():"";const vk=validateKeySpec(parsed.key);if(!vk.ok)throw new Error(`key: ${vk.reason}`);if(k2){const vk2=validateKeySpec(k2);if(!vk2.ok)throw new Error(`key2: ${vk2.reason}`);}if(!setKeyBinding(id,{mode:parsed.mode,key:parsed.key.trim(),key2:k2}))throw new Error('写入配置失败');back.app.overlay=back;back.app.focus(back);back.app.toast('快捷键已保存');}catch(e){input.setValue(value);back.app.toast(`语法错误: ${e.message}`);}}});input.setValue(JSON.stringify(b));const pop=new Popup({x:this.x+6,y:this.y+5,w:this.w-12,h:7,title:`编辑 tui-config.json · keyBindings.${id}`,lines:[`配置项: keyBindings.${id} · 两个槽位 key（主）/ key2（备）`,`示例: {"mode":"normal","key":"Ctrl+F","key2":"/"}`],buttons:[]});pop.render=(s)=>{Popup.prototype.render.call(pop,s);input.render(s);};pop.onKey=(ev)=>{if(ev.type==='key'&&ev.name==='escape'){back.app.overlay=back;back.app.focus(back);return true;}return input.onKey(ev);};this.app.overlay=pop;this.app.focus(input);}
  async loadCommands() {
    try {
      const agentId = this.app.currentSession;
      if (agentId) {
        const cmds = await this.app.api.rpcCall("commands/list", { agentId });
        if (Array.isArray(cmds) && cmds.length) this.commands = cmds;
      }
    } catch {}
    this.app.redraw();
  }
  async loadPlugins() {
    try {
      const res = await this.app.api.rpcCall("pluginInventory/list", {});
      this.plugins = res.entries ?? [];
    } catch (e) { this.pluginError = e.message; }
    this.app.redraw();
  }
  shortcutItems() {
    const b=keyBindings();
    const row=(id,desc)=>[`${(b[id]?.mode??"all").toUpperCase()}\t${describeSpec(b[id]?.key)}\t${describeSpec(b[id]?.key2)}`,desc,null,id];
    return [
      row("think","思考块 展开/折叠"),row("tools","工具块 展开/折叠"),row("insert","进入输入"),row("leaveInsert","退出输入"),row("sessionFilter","跨会话搜索"),row("newSession","新建会话"),row("top","跳到首个正文块"),row("bottom","跳到最新正文块"),row("prevQuestion","上一提问的终点"),row("nextQuestion","下一提问的终点"),row("expandInput","输入栏 展开/折叠"),row("copyInput","复制输入栏选区"),row("undoInput","输入撤销"),row("redoInput","输入重做"),row("insertFilePicker","输入中打开文件选择器"),row("pasteImage","输入中粘贴剪贴板图片"),row("copySelection","复制正文选区"),row("addWorkspace","添加工作区"),row("commandPalette","命令面板"),row("modePicker","模式选择器"),row("themePicker","配色主题选择器"),row("logoPicker","欢迎页 logo（预设/自定义/关闭）"),row("quitDouble","双击 Ctrl+C 退出"),row("panel","控制面板"),row("model","切换模型"),row("trajectory","轨迹视图"),row("panePrev","pane 焦点 ← 上一窗格"),row("paneNext","pane 焦点 → 下一窗格"),row("permissionRotate","权限模式轮换"),row("workspace","工作区"),row("settings","设置"),row("subagent","子代理"),row("skills","技能"),row("goal","目标"),row("jobs","后台任务"),row("queue","后台队列"),row("busyEnter","运行中 Enter 策略"),row("attachments","附件管理"),row("stepJump","步骤转跳"),row("sidebar","侧栏显示/隐藏"),row("editConfig","编辑配置文件（默认编辑器）"),row("quit","退出"),
    ];
  }
  prefixRows() {
    // 前缀页 = 引擎同一张表的可视化（which-key）；键路由走同一引擎。
    return this.app.prefixRowsData();
  }
  items() {
    if (this.page === 0) return this.prefixRows().map(([k, d, hint, action]) => [`${k}  ${d}`, hint, action]);
    if (this.page === 1) return this.shortcutItems();
    if (this.page === 2) {
      return this.commands.map((c) => [
        `/${c.name}${c.input?.hint ? " " + c.input.hint : ""}`,
        c.description,
        () => {
          this.app.closeOverlay();
          this.app.focus(this.app.chat.input);
          this.app.chat.input.setValue(`/${c.name} `);
          this.app.redraw();
        },
      ]);
    }
    if (this.page === 3) {
      return [
        ["模型管理（含思考强度）", "切换模型并选择思考强度", () => { this.app.overlay = buildModelPicker(this.app); }],
        ["模式（Agent 预设）", "标准 / PTC / 极简 / 创造", () => { this.app.overlay = buildModePicker(this.app); this.app.redraw(); }],
        ["权限（沙箱 + 审批）", "只读 / 工作区写入 / 完全访问", () => { this.app.overlay = buildPermissionPicker(this.app); this.app.redraw(); }],
        ["完整设置（JSON 编辑器）", "所有命名空间的原始值", () => { this.app.closeOverlay(); this.app.showSettingsBuffer ? this.app.showSettingsBuffer() : this.app.setMode?.("settings"); }],
        ["选择配色主题", Object.keys(THEMES).join(" / "), () => { this.app.overlay = new ThemePickerBuffer(this.app); this.app.redraw(); }],
        ["侧栏显示/隐藏", "nvim 式整体收起", () => this.app.toggleSidebar()],
        ["导出当前会话日志", "下载 ZIP", () => { const sess = this.app.sessions.find((x) => x.sessionId === this.app.currentSession); if (sess) { this.app.closeOverlay(); this.app.exportSession(sess); } }],
        ["复制会话 ID", "", () => this.app.copyText(this.app.currentSession ?? "")],
      ];
    }
    if (this.page === 4 && this.plugins) {
      const q=this.pluginQuery.toLowerCase();
      return this.plugins.filter((pl)=>!q||`${pl.moduleName} ${pl.fiberPhase??""}`.toLowerCase().includes(q)).map((pl) => [`${pl.enabled ? "●" : "○"} ${pl.moduleName}`, pl.fiberPhase ?? "", null]);
    }
    return [[this.pluginError ?? "插件清单加载中…", "", null]];
  }
  render(screen) {
    const s = screen;
    s.fillRect(this.x, this.y, this.x + this.w - 1, this.y + this.h - 1, " ", { bg: T.PANEL });
    s.box(this.x, this.y, this.x + this.w - 1, this.y + this.h - 1, { fg: T.ACCENT, bg: T.PANEL });
    if (this.h < 3 || this.w < 5) return;
    let tx = this.x + 2;
    const width = this.w - 4;
    const compact = strWidth(this.pages.join('  ')) + 2 > width;
    this.pages.forEach((name, i) => {
      const sel = i === this.page;
      if (compact && !sel) return;
      const label = compact ? truncate(` ${name} ${i + 1}/${this.pages.length} · Tab 翻页`, width) : ` ${name} `;
      s.text(tx, this.y, label, { fg: sel ? T.SELFG : T.DIM, bg: sel ? T.MENUSEL : T.PANEL, attrs: sel ? 1 : 0 });
      tx += strWidth(` ${name} `);
    });
    if (this.w >= 56) s.text(this.x + this.w - 18, this.y, 'Tab/←→ 翻页', { fg: T.DIM });
    const items = this.items();
    if (this.sel >= items.length) this.sel = Math.max(0, items.length - 1);
    const visible = this.h - 3;
    if (this.sel < this.scroll) this.scroll = this.sel;
    else if (this.sel >= this.scroll + visible) this.scroll = this.sel - visible + 1;
    this.scroll = Math.max(0, Math.min(Math.max(0, items.length - visible), this.scroll));
    const columns = (y, values, selected = false) => {
      const offsets = this.page === 0 ? [0, 11, width - 22] : [0, 11, 29, 47];
      const colors = this.page === 0 ? [T.PURPLE, T.TXT, T.ACCENT] : [T.PURPLE, T.ACCENT, T.ACCENT, T.TXT];
      values.forEach((value, i) => {
        const space = (offsets[i + 1] ?? width) - offsets[i] - 1;
        s.text(this.x + 2 + offsets[i], y, truncate(value ?? '', space), { fg: selected ? T.SELFG : colors[i], attrs: selected ? 1 : 0 });
      });
    };
    const wide = this.w >= 68;
    if (wide && this.page === 0) columns(this.y + 1, ['KEY', 'ACTION', '等价命令']);
    else if (wide && this.page === 1) columns(this.y + 1, ['MODE', 'KEY1', 'KEY2', 'FUNCTION']);
    else {
      const label = this.page === 4 && this.pluginFilter ? `/ ${this.pluginQuery}` : `控制面板 · ${this.pages[this.page]} (${items.length})`;
      s.text(this.x + 2, this.y + 1, truncate(label, width), { fg: T.ACCENT, attrs: 1 });
    }
    for (let i = 0; i < visible; i++) {
      const idx = this.scroll + i;
      const it = items[idx];
      if (!it) break;
      const sel = idx === this.sel;
      const y = this.y + 2 + i;
      if (wide && this.page < 2) {
        if (sel) s.hline(this.x + 1, this.x + this.w - 2, y, ' ', { bg: T.MENUSEL });
        const fields = this.page === 0 ? it[0].split('  ', 2) : it[0].split('\t');
        columns(y, [...fields, it[1]], sel);
      } else {
        const shortcut = this.page === 1;
        const hint = shortcut ? it[0].split('\t').slice(1).join(' / ') : it[1];
        drawChoiceRow(s, this.x + 1, y, this.w - 2, shortcut ? it[1] : it[0], { selected: sel, hint, bg: T.PANEL });
      }
    }
    const hint = this.page === 0 ? '按行首键或 Enter 执行 · Esc 关闭'
      : this.page === 1 ? 'Enter 编辑 · Shift+Tab 轮换模式 · Alt+Enter 恢复默认 · Esc 关闭'
      : this.page === 4 ? '/ 筛选插件 · Ctrl+/ 清除 · Esc 关闭' : '↑↓ 选择 · Enter 执行 · Esc 关闭';
    s.text(this.x + 2, this.y + this.h - 1, truncate(hint, width), { fg: T.DIM });
  }
  onKey(ev) {
    if (this.page === 4) {
      const char = ev.type === 'text' ? ev.text : ev.name === 'char' && !ev.ctrl && !ev.alt ? ev.text ?? ev.key : '';
      if (ev.ctrl && (ev.key === '/' || ev.key === '_')) { this.pluginFilter = false; this.pluginQuery = ''; return true; }
      if (this.pluginFilter) {
        if (char) { this.pluginQuery += char; this.sel = 0; return true; }
        if (ev.name === 'backspace') { this.pluginQuery = graphemes(this.pluginQuery).slice(0, -1).join(''); this.sel = 0; return true; }
        if (ev.name === 'enter') { this.pluginFilter = false; return true; }
      } else if (char === '/') { this.pluginFilter = true; this.pluginQuery = ''; return true; }
    }
    // Ordinary terminals send printable prefixes as text. Only a single
    // unmodified character on the prefix page may execute a command.
    if (this.page === 0 && !ev.ctrl && !ev.alt) {
      const raw = ev.type === 'text' ? ev.text : ev.type === 'key' && ev.name === 'char' ? ev.text ?? ev.key : '';
      if (raw?.length === 1) {
        const key = ev.shift ? (raw === '/' ? '?' : raw.toUpperCase()) : raw;
        const row = this.prefixRows().find(([k]) => k === key);
        if (row) { row[3](); this.app.redraw(); return true; }
      }
    }
    if (ev.type !== 'key') return false;
    if (ev.name === "escape") { this.app.closeOverlay(); return true; }
    if(this.page===1&&ev.name==="backtab"){const it=this.items()[this.sel],id=it?.[3];if(id){const b=keyBindings()[id],modes=["normal","insert","all"],mode=modes[(modes.indexOf(b.mode)+1)%3];setKeyBinding(id,{...b,mode});this.app.toast(`适用模式: ${mode.toUpperCase()}`);}return true;}
    if(this.page===1&&ev.alt&&ev.name==="enter"){const id=this.items()[this.sel]?.[3];if(id){resetKeyBinding(id);this.app.toast("已恢复默认快捷键");}return true;}
    if (ev.name === "tab" || ev.name === "right") {
      this.page = (this.page + 1) % this.pages.length;
      this.sel = 0;
      this.app.redraw();
      return true;
    }
    if (ev.name === "backtab" || ev.name === "left") { this.page = (this.page + this.pages.length - 1) % this.pages.length; this.sel = 0; this.app.redraw(); return true; }
    if (ev.name === "pgup" || ev.name === "home") { this.sel = 0; this.app.redraw(); return true; }
    if (ev.name === "pgdn" || ev.name === "end") { this.sel = this.items().length - 1; this.app.redraw(); return true; }
    if (ev.name === "up") { this.sel = wrapIndex(this.sel - 1, this.items().length); this.app.redraw(); return true; }
    if (ev.name === "down") { this.sel = wrapIndex(this.sel + 1, this.items().length); this.app.redraw(); return true; }
    if (ev.name === "enter") {
      const it = this.items()[this.sel];
      if(this.page===1&&it?.[3]){this.editShortcut(it[3]);return true;}
      if (it && it[2]) { it[2](); this.app.redraw(); }
      return true;
    }
    return false;
  }
  onMouse(ev) {
    if (ev.kind === "press" && ev.button === 0) {
      if (ev.y === this.y) {
        // top page tabs
        if (strWidth(this.pages.join('  ')) + 2 > this.w - 4) return true;
        let tx = this.x + 2;
        for (let i = 0; i < this.pages.length; i++) {
          const wTab = strWidth(` ${this.pages[i]} `);
          if (ev.x >= tx && ev.x < tx + wTab) { this.page = i; this.sel = 0; this.app.redraw(); return true; }
          tx += wTab;
        }
        // sub-page tabs (on 设置)
        if (this.page === 2 && Array.isArray(this.subPages)) {
          let sx = this.x + 2 + strWidth(" 快捷键   命令   设置 ");
          for (let i = 0; i < this.subPages.length; i++) {
            const wTab = strWidth(` ${this.subPages[i]} `);
            if (ev.x >= sx && ev.x < sx + wTab) { this.subPage = i; this.sel = 0; this.app.redraw(); return true; }
            sx += wTab;
          }
        }
        return true;
      }
      if (ev.y < this.y + 2 || ev.y >= this.y + this.h - 1) return true;
      const idx = this.scroll + (ev.y - this.y - 2);
      const items = this.items();
      if (idx >= 0 && idx < items.length && (ev.y - this.y - 2) < this.h - 3) {
        this.sel = idx;
        const it = items[idx];
        if (this.page === 1 && it?.[3]) this.editShortcut(it[3]);
        else if (it && it[2]) { it[2](); this.app.redraw(); }
        else this.app.redraw();
        return true;
      }
    }
    if (ev.kind === "wheel-up") { this.sel = wrapIndex(this.sel - 1, this.items().length); this.app.redraw(); return true; }
    if (ev.kind === "wheel-down") { this.sel = wrapIndex(this.sel + 1, this.items().length); this.app.redraw(); return true; }
    return true;
  }
}

// ---- Jobs & goal popups ----

/** Background-job list (Ctrl+J) with per-job expand/collapse: Enter/→/l 展开,
 *  ←/h 折叠, ↑↓/j k 选择, q/Esc 关闭, click toggles too. */
export class JobsPanel extends Popup {
  constructor(app) {
    const jobs = app.jobs ?? [];
    const w = Math.max(30, Math.min(110, app.screen.w - 4));
    const h = Math.max(10, Math.min(34, app.screen.h - 4));
    super({
      x: Math.max(0, Math.floor((app.screen.w - w) / 2)), y: Math.max(0, Math.floor((app.screen.h - h) / 2)), w, h,
      title: "后台活动", lines: [],
      buttons: [{ label: "关闭(q)", action: "close" }],
      onAction: () => app.closeOverlay(),
      scrollable: true, // expanded details scroll instead of being clipped
    });
    this.rowBg = idx => this.rowOf[idx] === this.sel ? T.MENUSEL : undefined;
    this.app = app;
    this.page = "jobs";
    this.jobs = jobs;
    this.subagents = [];
    this.subagentError = null;
    this.expanded = new Set(); // job indexes rendered expanded
    this.sel = 0;
    this.rowOf = [];           // rendered line → item index (-1 = chrome/detail)
    this.rebuild();
    this.loadSubagents();
  }
  async loadSubagents() {
    if (!this.app.currentSession) return;
    try { const res = await this.app.api.call("subagent.list", { parentSessionId: this.app.currentSession }); this.subagents = res.items ?? res.entries ?? []; }
    catch (e) { this.subagentError = e.message; }
    this.rebuild(); this.app.redraw();
  }
  /** Width-aware character cut (no ellipsis — continuation chunks follow). */
  static #cutWidth(s, w) {
    let out = "", cw = 0;
    for (const ch of s) {
      const c = strWidth(ch);
      if (cw + c > w) break;
      out += ch; cw += c;
    }
    return out;
  }
  #detailLines(j) {
    // Expanded = EVERYTHING: every field, full values — long commands wrap
    // across lines instead of being truncated (the web clips them; we don't).
    // `label` carries the full command, so it is shown here too (the header
    // row keeps only a 36-column preview of it). Epoch timestamps render as
    // Beijing time, not raw millisecond integers.
    const names = { label: "命令", detail: "结果", startedAt: "开始于", finishedAt: "结束于" };
    const fmtBeijing = (ms) => {
      if (typeof ms !== "number" || !isFinite(ms)) return String(ms ?? "");
      return new Date(ms).toLocaleString("sv-SE", { timeZone: "Asia/Shanghai", hour12: false }).replace("T", " ") + "（北京时间）";
    };
    const lines = [];
    const budget = Math.max(20, this.w - 10);
    for (const [k, v] of Object.entries(j)) {
      if (["status", "kind"].includes(k)) continue;
      let s = v !== null && typeof v === "object" ? (prettyJson(JSON.stringify(v)) ?? JSON.stringify(v)) : String(v ?? "");
      if (k === "startedAt" || k === "finishedAt") s = fmtBeijing(v);
      if (s === "") continue;
      const key = names[k] ?? k;
      let rest = s;
      let first = true;
      while (rest.length > 0 || first) {
        const head = first ? `${key}: ` : "     ";
        const take = JobsPanel.#cutWidth(rest, budget - strWidth(head));
        lines.push([{ t: `      ${head}${take}`, fg: K.DIM }]);
        rest = rest.slice(take.length);
        first = false;
        if (lines.length > 200) break; // pathological safety, never reached in practice
      }
    }
    return lines;
  }
  rebuild() {
    this.title = `后台活动 · ${this.page === "jobs" ? "任务" : "子代理"}（Tab/←→ 切页）`;
    let lines = [[{ t: ` [${this.page === "jobs" ? "任务" : "任务"}] [${this.page === "subagents" ? "子代理" : "子代理"}] · Tab/←→ 切页 · ↑↓选择 · Enter展开 · q关闭`, fg: K.DIM }]];
    const rowOf = [-1];
    if (this.page === "subagents") {
      if (this.subagentError) { lines.push([{ t: ` 子代理加载失败: ${this.subagentError}`, fg: K.ERR }]); rowOf.push(-1); }
      if (!this.subagents.length && !this.subagentError) { lines.push([{ t: " （当前会话没有子代理）", fg: K.FAINT }]); rowOf.push(-1); }
      for (let i = 0; i < this.subagents.length; i++) {
        const child = this.subagents[i];
        const status = child.activity ?? child.status ?? child.mode ?? "idle";
        const open = this.expanded.has(i);
        lines.push([{ t: ` ${open ? "▾" : "▸"} ◇ ${truncate(child.label ?? child.sessionId ?? child.id ?? "子代理", 42)} `, fg: i === this.sel ? T.SELFG : K.TXT, bold: i === this.sel }, { t: status, fg: status === "running" ? K.WARN : K.DIM }]); rowOf.push(i);
        if (this.expanded.has(i)) for (const [key, value] of Object.entries(child)) { const shown = typeof value === "object" ? (prettyJson(JSON.stringify(value)) ?? JSON.stringify(value)) : value; lines.push([{ t: `      ${key}: ${truncate(shown, this.w - 16)}`, fg: K.DIM }]); rowOf.push(-1); }
      }
      this.lines = lines; this.rowOf = rowOf; this.#ensureVisible(); return;
    }
    const jobs = this.jobs;
    if (jobs.length === 0) {
      lines.push([{ t: "  （当前没有任务帧）", fg: K.FAINT }]);
      rowOf.push(-1);
    }
    for (let i = 0; i < jobs.length; i++) {
      const j = jobs[i];
      const icon = j.status === "running" ? "⚙" : j.status === "completed" ? "✓" : j.status === "failed" ? "✗" : "·";
      const color = j.status === "running" ? K.WARN : j.status === "completed" ? K.OK : j.status === "failed" ? K.ERR : K.DIM;
      const open = this.expanded.has(i);
      lines.push([
        { t: ` ${open ? "▾" : "▸"} ${icon} ${truncate(j.kind, 14)}`, fg: color, bold: true },
        { t: ` ${truncate(j.label, 36)}`, fg: i === this.sel ? T.SELFG : K.TXT },
        { t: ` ${j.status}`, fg: K.DIM },
      ]);
      rowOf.push(i);
      if (open) for (const fl of this.#detailLines(j)) { lines.push(fl); rowOf.push(-1); }
    }
    // keep the full content — the panel scrolls now (no more hard clip)
    this.lines = lines;
    this.rowOf = rowOf;
    this.#ensureVisible();
  }
  /** Keep the selected job row inside the scrollable viewport. */
  #ensureVisible() {
    const avail = this.contentRows();
    const row = this.rowOf.findIndex((r) => r === this.sel);
    if (row < 0) return;
    if (row < this.scrollY) this.scrollY = row;
    else if (row >= this.scrollY + avail) this.scrollY = row - avail + 1;
    this.scrollY = Math.max(0, Math.min(this.scrollY, this.maxScroll()));
  }
  #toggle(i) {
    if (this.expanded.has(i)) this.expanded.delete(i);
    else this.expanded.add(i);
    this.rebuild();
    this.app.redraw();
  }
  onKey(ev) {
    if (ev.type === "key") {
      if (ev.name === "escape" || (ev.name === "char" && ev.key === "q" && !ev.ctrl)) { this.app.closeOverlay(); return true; }
      if (ev.name === "tab" || ev.name === "backtab" || ev.name === "left" || ev.name === "right") { this.page = this.page === "jobs" ? "subagents" : "jobs"; this.sel = 0; this.expanded.clear(); this.scrollY = 0; this.rebuild(); return true; }
      const current = this.page === "jobs" ? this.jobs : this.subagents;
      if (current.length === 0) return super.onKey(ev);
      if (ev.name === "up" || (ev.name === "char" && ev.key === "k" && !ev.ctrl)) {
        this.sel = wrapIndex(this.sel - 1, current.length); this.rebuild(); return true;
      }
      if (ev.name === "down" || (ev.name === "char" && ev.key === "j" && !ev.ctrl)) {
        this.sel = wrapIndex(this.sel + 1, current.length); this.rebuild(); return true;
      }
      if (ev.name === "enter" || (ev.name === "char" && ev.key === "l" && !ev.ctrl)) {
        if (current[this.sel]) { if (this.expanded.has(this.sel)) this.expanded.delete(this.sel); else this.expanded.add(this.sel); this.rebuild(); } return true;
      }
      if (ev.name === "char" && ev.key === "h" && !ev.ctrl) {
        this.expanded.delete(this.sel); this.rebuild(); return true;
      }
    }
    return super.onKey(ev);
  }
  onMouse(ev) {
    if (super.onMouse(ev)) return true; // buttons + wheel scrolling
    if (ev.kind === "press" && ev.button === 0) {
      const i = ev.y - this.y - 1;
      const jIdx = this.rowOf[i];
      if (jIdx >= 0) { this.sel = jIdx; this.#toggle(jIdx); return true; }
      return true;
    }
    return false;
  }
}

export class QueuePanel extends Popup {
  constructor(app) {
    const items = app.queueItems ?? [];
    const w = Math.max(24, Math.min(84, app.screen.w - 4));
    const h = Math.max(7, Math.min(24, app.screen.h - 4));
    super({
      x: Math.max(0, Math.floor((app.screen.w - w) / 2)), y: Math.max(0, Math.floor((app.screen.h - h) / 2)), w, h,
      title: "排队命令 · j/k 选择 · Enter 展开 · PgUp/PgDn 滚动 · ? 帮助",
      lines: [], buttons: [], scrollable: true,
    });
    this.rowBg = idx => this.rowOf[idx] === this.sel ? T.MENUSEL : undefined;
    this.app = app;
    this.items = items;
    this.sel = 0;
    this.pending = false;
    this.dArmed = false;
    this.helpVisible = false;
    this.expanded = new Set(); // stable queue item keys, survives mux refresh/reorder
    this.rowOf = [];           // rendered line → queue item index
    this.rebuild();
  }
  #itemKey(item, index = this.items.indexOf(item)) {
    return String(item?.id ?? item?.message?.id ?? `${item?.placement ?? "queue"}:${index}:${partsText(item?.message?.content).slice(0, 80)}`);
  }
  #wrap(label, value, fg = K.TXT) {
    const rows = [];
    const firstHead = `    ${label}: `;
    const nextHead = " ".repeat(strWidth(firstHead));
    const width = Math.max(8, this.w - 4 - strWidth(firstHead));
    let first = true;
    for (const raw of String(value ?? "").split("\n")) {
      if (raw === "") {
        rows.push([{ t: first ? firstHead : nextHead, fg: K.DIM }]);
        first = false;
        continue;
      }
      let line = "", used = 0;
      for (const ch of graphemes(raw)) {
        const cw = graphemeWidth(ch);
        if (line && used + cw > width) {
          rows.push([{ t: first ? firstHead : nextHead, fg: K.DIM }, { t: line, fg }]);
          first = false; line = ""; used = 0;
        }
        line += ch; used += cw;
      }
      rows.push([{ t: first ? firstHead : nextHead, fg: K.DIM }, { t: line, fg }]);
      first = false;
      if (rows.length >= 180) break;
    }
    return rows;
  }
  #content(item) {
    const texts = [], extras = [];
    const walk = (content) => {
      if (typeof content === "string") { texts.push(content); return; }
      if (!Array.isArray(content)) return;
      for (const part of content) {
        if (!part || typeof part !== "object") continue;
        if (part.type === "text" && typeof part.text === "string") texts.push(part.text);
        else {
          const identity = part.name ?? part.fileName ?? part.attachmentId ?? part.id ?? part.mediaType ?? part.url ?? "";
          extras.push(`[${part.type ?? "内容"}]${identity ? ` ${identity}` : ""}`);
        }
        if (Array.isArray(part.content)) walk(part.content);
      }
    };
    walk(item?.message?.content);
    return { text: texts.join("\n"), extras };
  }
  #detailLines(item) {
    const lines = [];
    const placement = item.placement === "queued" ? "排队（下一回合）"
      : item.placement === "steering" ? "追加到当前回合"
      : item.placement === "context" ? "只读上下文" : (item.placement ?? "未知");
    lines.push(...this.#wrap("ID", item.id ?? "（无）", K.DIM));
    lines.push(...this.#wrap("位置", placement, K.DIM));
    const source = item.message?.source?.kind ?? item.source?.kind;
    if (source) lines.push(...this.#wrap("来源", source, K.DIM));
    for (const key of ["createdAt", "updatedAt", "clientTimeZone"]) {
      if (item[key] != null) lines.push(...this.#wrap(key, item[key], K.DIM));
    }
    const content = this.#content(item);
    lines.push(...this.#wrap("内容", content.text || "（无文本内容）"));
    for (const extra of content.extras) lines.push(...this.#wrap("附件", extra, K.ACCENT));
    if (lines.length > 200) return [...lines.slice(0, 200), [{ t: "    …详情超过 200 行，已截断", fg: K.FAINT }]];
    return lines;
  }
  rebuild() {
    const lines = [], rowOf = [];
    if (this.helpVisible) {
      for (const text of [
        " 键盘优先：j/k 或 ↑/↓ 选择命令；Enter/→/l 展开；←/h 折叠",
        " PgUp/PgDn 或 Ctrl+B/F 整页滚动；Ctrl+U/D 半页滚动",
        " Ctrl+Y/E 或 Shift+↑/↓ 逐行滚动；Home/End 到详情首尾",
        " dd 删除当前命令；? 隐藏帮助；q/Esc 关闭",
      ]) { lines.push([{ t: text, fg: K.DIM }]); rowOf.push(-1); }
      lines.push([{ t: "" }]); rowOf.push(-1);
    }
    for (let i = 0; i < this.items.length; i++) {
      const item = this.items[i];
      const key = this.#itemKey(item, i);
      const open = this.expanded.has(key);
      const selected = i === this.sel;
      const text = partsText(item.message?.content).replace(/\s+/g, " ");
      const placement = item.placement === "queued" ? "⏳" : item.placement === "steering" ? "↪" : "ℹ";
      lines.push([{
        t: `${selected ? "▸" : " "} ${open ? "▾" : "▸"} ${placement} ${truncate(text || item.id, this.w - 10)}`,
        fg: selected ? T.SELFG : K.TXT, bold: selected,
      }]);
      rowOf.push(i);
      if (open) {
        for (const line of this.#detailLines(item)) {
          lines.push(line);
          rowOf.push(i);
        }
      }
    }
    if (!this.items.length) { lines.push([{ t: " （队列为空）", fg: K.FAINT }]); rowOf.push(-1); }
    this.lines = lines;
    this.rowOf = rowOf;
    this.scrollY = Math.max(0, Math.min(this.scrollY, this.maxScroll()));
  }
  #ensureSelected() {
    const row = this.rowOf.findIndex((idx) => idx === this.sel);
    if (row < 0) return;
    if (row < this.scrollY) this.scrollY = row;
    else if (row >= this.scrollY + this.contentRows()) this.scrollY = Math.max(0, row - this.contentRows() + 1);
  }
  /** Detail scrolling is intentionally independent from queue selection.
   * j/k chooses a command; these operations move only the viewport. */
  #scrollBy(delta) {
    this.dArmed = false;
    this.scrollY = Math.max(0, Math.min(this.maxScroll(), this.scrollY + delta));
    this.app.redraw();
    return true;
  }
  #scrollTo(position) {
    this.dArmed = false;
    this.scrollY = position === "end" ? this.maxScroll() : 0;
    this.app.redraw();
    return true;
  }
  #toggle(index = this.sel) {
    const item = this.items[index];
    if (!item) return;
    const key = this.#itemKey(item, index);
    if (this.expanded.has(key)) this.expanded.delete(key); else this.expanded.add(key);
    this.rebuild(); this.#ensureSelected(); this.app.redraw();
  }
  syncItems(items) {
    const selectedId = this.items[this.sel]?.id;
    this.items = items ?? [];
    const live = new Set(this.items.map((item, i) => this.#itemKey(item, i)));
    for (const key of [...this.expanded]) if (!live.has(key)) this.expanded.delete(key);
    const next = selectedId ? this.items.findIndex((item) => item.id === selectedId) : -1;
    this.sel = next >= 0 ? next : Math.min(this.sel, Math.max(0, this.items.length - 1));
    this.rebuild(); this.#ensureSelected();
  }
  #errorCode(error) { return error?.code ?? error?.details?.code ?? error?.cause?.code; }
  async #mutate(kind, content) {
    const item = this.items[this.sel];
    if (this.pending) { this.app.toast("队列操作正在进行"); return; }
    if (!item || item.placement === "context") { this.app.toast("该条目为只读上下文，不能修改"); return; }
    this.pending = true; this.rebuild(); this.app.redraw();
    try {
      const action = kind === "edit" ? { kind, content: [{ type: "text", text: content }] } : { kind };
      await this.app.api.call("session.updateQueue", { sessionId: this.app.currentSession, itemId: item.id, action });
      if (kind === "remove") this.syncItems(this.items.filter((row) => row.id !== item.id));
    } catch (e) {
      const code = this.#errorCode(e);
      if (code === "queue-item-not-found" || /queue-item-not-found/.test(e.message ?? "")) {
        this.syncItems(this.items.filter((row) => row.id !== item.id));
        this.app.toast("队列已由其他客户端更新，该条目已移除");
      } else if (code === "steer-unavailable" || /steer-unavailable/.test(e.message ?? "")) {
        this.app.toast("当前回合 steering 窗口已关闭，消息仍保留在队列中");
      } else this.app.toast(`队列操作失败: ${e.message}`);
    } finally { this.pending = false; this.rebuild(); this.app.redraw(); }
  }
  onKey(ev) {
    const ch = ev.type === "text" ? ev.text : ev.type === "key" && ev.name === "char" ? ev.key : null;
    // Plain character bindings only. Modified d belongs to Ctrl+D half-page
    // scrolling and must never arm the destructive dd sequence.
    const plain = !ev.ctrl && !ev.alt && !ev.shift;
    if (plain && ch === "q") { this.app.closeOverlay(); return true; }
    if (!ev.ctrl && !ev.alt && ch === "?") {
      this.helpVisible = !this.helpVisible;
      this.dArmed = false;
      this.rebuild(); this.scrollY = 0; this.app.redraw();
      return true;
    }
    if (plain && ch === "d") {
      if (this.dArmed) { this.dArmed = false; this.#mutate("remove"); }
      else { this.dArmed = true; this.app.toast("再按 d 删除这条排队命令"); }
      return true;
    }
    if (ev.type === "key") {
      if (ev.name === "escape") { this.app.closeOverlay(); return true; }
      // Keyboard-first detail scrolling. Selection is intentionally unchanged.
      if (ev.name === "pgup" || (ev.ctrl && ev.key === "b")) return this.#scrollBy(-this.contentRows());
      if (ev.name === "pgdn" || (ev.ctrl && ev.key === "f")) return this.#scrollBy(this.contentRows());
      if (ev.ctrl && ev.key === "u") return this.#scrollBy(-Math.max(1, Math.floor(this.contentRows() / 2)));
      if (ev.ctrl && ev.key === "d") return this.#scrollBy(Math.max(1, Math.floor(this.contentRows() / 2)));
      if ((ev.ctrl && ev.key === "y") || (ev.name === "up" && ev.shift)) return this.#scrollBy(-1);
      if ((ev.ctrl && ev.key === "e") || (ev.name === "down" && ev.shift)) return this.#scrollBy(1);
      if (ev.name === "home") return this.#scrollTo("home");
      if (ev.name === "end") return this.#scrollTo("end");
      if (ev.name === "enter" || ev.name === "right" || (ev.name === "char" && ev.key === "l" && plain)) { this.dArmed = false; this.#toggle(); return true; }
      if (ev.name === "left" || (ev.name === "char" && ev.key === "h" && plain)) {
        this.dArmed = false;
        const item = this.items[this.sel], key = this.#itemKey(item, this.sel);
        if (item && this.expanded.delete(key)) { this.rebuild(); this.#ensureSelected(); this.app.redraw(); }
        return true;
      }
      if ((ev.name === "up" && !ev.shift) || (ev.name === "char" && ev.key === "k" && plain)) {
        this.dArmed = false; this.sel = wrapIndex(this.sel - 1, this.items.length); this.rebuild(); this.#ensureSelected(); return true;
      }
      if ((ev.name === "down" && !ev.shift) || (ev.name === "char" && ev.key === "j" && plain)) {
        this.dArmed = false; this.sel = wrapIndex(this.sel + 1, this.items.length); this.rebuild(); this.#ensureSelected(); return true;
      }
    }
    this.dArmed = false;
    return false;
  }
  onMouse(ev) {
    if (super.onMouse(ev)) return true;
    if (ev.kind === "press" && ev.button === 0) {
      const row = ev.y - this.y - 1 + this.scrollY;
      const idx = this.rowOf[row];
      if (idx >= 0) { this.sel = idx; this.#toggle(idx); return true; }
    }
    return false;
  }
}

export class GoalPanel extends Popup {
  constructor(app) {
    super({ x: 4, y: 2, w: Math.max(24, Math.min(96, app.screen.w - 8)), h: Math.max(10, Math.min(app.screen.h - 4, 34)), title: "目标与任务", lines: [], buttons: [], scrollable: true });
    this.app = app; this.busy = false; this.actionSel = 0; this.actions = []; this.actionRows = []; this.rebuild();
    this.rowBg = idx => idx === this.actionRows[this.actionSel] ? T.MENUSEL : undefined;
  }
  /** Called by App when a live goal/todo projection arrives while open. */
  sync() { this.rebuild(); this.app.redraw(); }
  get goal() { return this.app.goalData?.goal ?? this.app.goalData; }
  #ref() { const g = this.goal; return g?.id && g?.revision != null ? { id: g.id, revision: g.revision } : null; }
  rebuild() {
    const goal = this.goal, todos = this.app.todos ?? [], lines = [];
    lines.push([{ t: " ↑↓ 选择操作 · Enter 打开 · Esc 关闭（完成/清除会再次确认）", fg: this.busy ? K.WARN : K.DIM }]);
    if (!goal) lines.push([{ t: " 当前没有自动持续目标。它用于需要跨多轮自动推进的长期任务；普通对话无需创建。", fg: K.FAINT }]);
    else {
      lines.push([{ t: ` 目标: ${goal.objective ?? goal}`, fg: K.TXT, bold: true }]);
      lines.push([{ t: ` 阶段: ${goal.phase ?? "active"} · 轮次 ${this.app.goalData?.roundsStarted ?? 0}/${goal.maxGoalRounds ?? "∞"} · 修订 ${goal.revision ?? "?"}`, fg: K.DIM }]);
      const rounds = (this.app.chat?.nodes ?? []).filter((n) => n?.kind === "goal-round" || n?.source?.kind === "goal");
      if (rounds.length) {
        lines.push([{ t: "" }, { t: " ◆ 目标延续轮（自动进入）", fg: K.PURPLE, bold: true }]);
        for (const r of rounds) {
          const text = (r.blocks ?? []).filter((b) => b?.type === "text").map((b) => b.text ?? "").join("").replace(/\s+/g, " ").trim();
          lines.push([{ t: `  ◆ ${r.source?.round ?? "?"}轮 · ${truncate(text || r.id || "（无文本）", Math.max(12, this.w - 12))}`, fg: K.DIM }]);
        }
      }
      if (goal.blockedReason?.message) lines.push([{ t: ` 阻塞: ${goal.blockedReason.message}`, fg: K.ERR }]);
    }
    this.actions = goal ? [
      { label: "编辑目标", run: () => this.#edit("objective") },
      { label: "修改最大轮次", run: () => this.#edit("maxGoalRounds") },
      { label: goal.phase === "active" ? "暂停自动继续" : "继续目标", run: () => this.#call(goal.phase === "active" ? "goal.pause" : "goal.resume", { ref: this.#ref() }) },
      { label: "完成目标…", danger: true, run: () => this.#confirm("确认完成当前目标？", "goal.complete") },
      { label: "清除目标…", danger: true, run: () => this.#confirm("确认清除当前目标？历史会保留 tombstone。", "goal.clear") },
    ] : [{ label: "创建自动持续目标…", run: () => this.#edit("objective") }];
    this.actionSel = Math.min(this.actionSel, this.actions.length - 1);
    lines.push([{ t: "" }, { t: " 操作", fg: K.ACCENT, bold: true }]);
    this.actionRows = [];
    for (let i = 0; i < this.actions.length; i++) {
      const action = this.actions[i], selected = i === this.actionSel; this.actionRows[i] = lines.length;
      lines.push([{ t: ` ${selected ? "▸" : " "} ${action.label}`, fg: action.danger ? K.ERR : selected ? T.SELFG : K.TXT, bold: selected }]);
    }
    lines.push([{ t: "" }, { t: ` 任务清单（${todos.filter((t) => t.status === "completed").length}/${todos.length}）`, fg: K.ACCENT, bold: true }]);
    for (const todo of todos) {
      const icon = todo.status === "completed" ? "✓" : todo.status === "in_progress" ? "◉" : "○";
      lines.push([{ t: `  ${icon} ${truncate(todo.content, this.w - 8)}`, fg: todo.status === "completed" ? K.OK : todo.status === "in_progress" ? K.WARN : K.DIM }]);
    }
    if (!todos.length) lines.push([{ t: "  （没有任务）", fg: K.FAINT }]);
    this.lines = lines;
  }
  async #call(method, payload) {
    if (this.busy) return;
    this.busy = true; this.rebuild(); this.app.redraw();
    try { await this.app.api.call(method, { sessionId: this.app.currentSession, ...payload }); this.app.toast("目标已更新，正在同步…"); }
    catch (e) {
      const conflict = e?.code === "goal-revision-conflict" || /revision|conflict|stale/i.test(e?.message ?? "");
      this.app.toast(conflict ? "目标已被其他客户端更新，请关闭后重新打开" : `目标操作失败: ${e.message}`);
    }
    finally { this.busy = false; this.rebuild(); this.app.redraw(); }
  }
  #confirm(message, method) {
    const confirm = new Popup({ x: Math.max(0, this.x + 6), y: Math.max(0, this.y + 4), w: Math.max(24, Math.min(64, this.w - 12)), h: 7, title: "确认目标操作", lines: [[{ t: " " + message, fg: K.WARN }]], buttons: [{ label: "取消", action: "cancel" }, { label: "确认", action: "confirm" }], onAction: (button) => {
      this.app.overlay = this;
      if (button.action === "confirm") this.#call(method, { ref: this.#ref() });
      else this.app.redraw();
    } });
    this.app.overlay = confirm; this.app.redraw();
  }
  #edit(field) {
    const goal = this.goal;
    const creating = !goal;
    const value = field === "maxGoalRounds" ? String(goal?.maxGoalRounds ?? "") : String(goal?.objective ?? "");
    const popup = new EditPopup(this.app, {
      title: creating ? "创建自动持续目标（长期任务）" : field === "maxGoalRounds" ? "修改最大轮次" : "编辑目标",
      value,
      placeholder: field === "maxGoalRounds" ? "正整数，留空保持不变" : "输入目标…",
      onCommit: (text) => {
        this.app.overlay = this;
        if (field === "maxGoalRounds") {
          const n = Number(text.trim()); if (!Number.isSafeInteger(n) || n <= 0) { this.app.toast("最大轮次必须是正整数"); return; }
          this.#call("goal.edit", { ref: this.#ref(), maxGoalRounds: n });
        } else if (creating) {
          if (!text.trim()) { this.app.toast("目标不能为空"); return; }
          this.#call("goal.create", { objective: text.trim() });
        } else this.#call("goal.edit", { ref: this.#ref(), objective: text.trim() });
      },
    });
    this.app.overlay = popup; this.app.focus(popup.input); this.app.redraw();
  }
  onKey(ev) {
    if (ev.type === "key") {
      if (ev.name === "escape") { this.app.closeOverlay(); return true; }
      if (ev.name === "up") { this.actionSel = wrapIndex(this.actionSel - 1, this.actions.length); this.rebuild(); return true; }
      if (ev.name === "down") { this.actionSel = wrapIndex(this.actionSel + 1, this.actions.length); this.rebuild(); return true; }
      if (ev.name === "enter") { this.actions[this.actionSel]?.run(); return true; }
    }
    return super.onKey(ev);
  }
  onMouse(ev) {
    if (ev.kind === "press" && ev.button === 0) {
      const line = ev.y - this.y - 1 + this.scrollY;
      const idx = this.actionRows.indexOf(line);
      if (idx >= 0) { this.actionSel = idx; this.rebuild(); this.actions[idx]?.run(); return true; }
    }
    return super.onMouse(ev);
  }
}

export function buildGoalPopup(app) { return new GoalPanel(app); }

// ---- Settings panel (generic JSON-tree editor over settings.describe/mutate) ----

const TYPE_COLORS = new Proxy({}, {
  get(_t, key) {
    const map = { string: "STRING", number: "NUMBER", boolean: "LINK", object: "DIM", array: "DIM", null: "FAINT" };
    return T[map[key] ?? key];
  },
});

export class SettingsPanel extends Widget {
  constructor(app) {
    super({ x: 30, y: 0, w: app.screen.w - 30, h: app.screen.h - 1 });
    this.app = app;
    this.namespaces = [];
    this.nsIdx = 0;
    this.rows = [];            // { path: string[], value, type, display }
    this.pendingOps = [];
    this.editing = false;
    this.editPath = null;
    this.secrets = new Set();
    // Browsing namespaces must not discard a staged edit or activate the
    // provider link until Enter. Keep the cursor separate from the open item.
    this.nsCursor = 0;
    this.rowCursor = 0;
    this.inList = false;
    this.nsList = new ScrollView({
      rowBg: i => this.inList && i === this.nsCursor ? T.MENUSEL : i === this.nsIdx ? T.PANEL : undefined,
      rowFg: i => this.inList && i === this.nsCursor ? T.SELFG : i === this.nsIdx ? T.ACCENT : undefined,
    });
    this.tree = new ScrollView({
      rowBg: i => !this.inList && i === this.rowCursor ? T.MENUSEL : undefined,
      rowFg: i => !this.inList && i === this.rowCursor ? T.SELFG : undefined,
    });
    this.input = new Input({ h: 1, prompt: '值: ', placeholder: '输入新值，Enter 暂存，Esc 取消' });
    this.relayout(this.x, this.y, this.w, this.h);
  }
  relayout(x, y, w, h) {
    this.x = x; this.y = y; this.w = w; this.h = h;
    const listW = Math.max(0, Math.min(26, Math.floor(w / 3)));
    const treeW = Math.max(0, w - listW - 1);
    Object.assign(this.nsList, { x, y: y + 1, w: listW, h: Math.max(0, h - 2) });
    Object.assign(this.tree, { x: x + listW + 1, y: y + 1, w: treeW, h: Math.max(0, h - 2) });
    Object.assign(this.input, { x: this.tree.x, y: y + h - 1, w: treeW });
    if (this.layoutHeight !== h) {
      this.nsList.reveal(this.nsCursor);
      this.tree.reveal(this.rowCursor);
      this.layoutHeight = h;
    }
  }
  async load() {
    try {
      const d = await this.app.api.call("settings.describe");
      this.namespaces = d.namespaces ?? [];
      this.writable = d.writable;
    } catch (e) {
      this.app.toast(`设置加载失败: ${e.message}`);
      this.app.closeFullBuffer?.() ?? this.app.setMode?.("chat");
      return;
    }
    // TUI-local settings ride the same tree editor, but persist to the TUI
    // config file instead of the host settings (settings.mutate knows nothing
    // about them). userPrefix = the chat's "edabchann > " display name.
    this.namespaces.unshift({
      ns: "TUI 界面", applies: "live", local: true,
      value: { userPrefix: userName() },
    });
    // 默认展开/折叠: the fold-related defaults as a local sub-panel of
    // booleans (click to toggle), persisted to the TUI config file.
    const fd = foldDefaults();
    this.namespaces.splice(1, 0, {
      ns: "默认展开/折叠", applies: "live", local: true,
      value: { 思考块默认展开: fd.think, 工具块默认展开: fd.bash, 任务清单默认显示: fd.todos },
    });
    // the model provider manager opens its own simple form buffer
    this.namespaces.splice(2, 0, {
      ns: "模型供应商…", applies: "live", local: true, modelsEntry: true,
      value: {},
    });
    this.selectNs(0);
  }
  selectNs(i) {
    this.nsCursor = Math.max(0, Math.min(this.namespaces.length - 1, i));
    const ns = this.namespaces[this.nsCursor];
    if (!ns) return;
    if (ns.modelsEntry) { (this.app.showModelsBuffer ? this.app.showModelsBuffer() : this.app.setMode?.('models')); return; }
    this.nsIdx = this.nsCursor;
    this.rowCursor = 0;
    this.inList = false;
    this.pendingOps = [];
    this.editing = false;
    this.secrets = new Set((ns.secrets ?? []).map((s) => JSON.stringify(s.path ?? [])));
    this.rebuildRows();
    const items = this.namespaces.map((n) => ({
      text: n.ns,
      sub: n.applies === "live" ? "live" : "重启生效",
      badge: n.applies === "live" ? "" : "↻",
      data: n,
    }));
    this.nsList.setLines(items.map(it => this.nsRow(it)));
    this.nsItems = items;
    this.nsList.reveal(this.nsIdx);
    this.tree.reveal(0);
    this.app.redraw();
  }
  nsRow(it) {
    const hint = this.nsList.w >= 20 && !it.data.modelsEntry ? ` ${it.sub}` : '';
    const prefix = it.badge ? ` ${it.badge} ` : ' ';
    const width = this.nsList.w - strWidth(prefix + hint) - 1;
    return [{ t: prefix + truncate(it.text, width), fg: T.TXT }, { t: hint, fg: T.DIM }];
  }
  rebuildRows() {
    const ns = this.namespaces[this.nsIdx];
    if (!ns) { this.rows = []; this.tree.setLines([]); return; }
    const value = applyOps(ns.value, this.pendingOps);
    // Host secret metadata does not necessarily cover arbitrary header maps.
    // Redact the working copy before flattening, including the header names;
    // never mutate the original settings or write this placeholder back.
    const hideHeaders = (obj) => {
      if (!obj || typeof obj !== 'object') return;
      for (const key of Object.keys(obj)) {
        if (key.toLowerCase() === 'headers') obj[key] = '（已隐藏 · 只读）';
        else hideHeaders(obj[key]);
      }
    };
    hideHeaders(value);
    const rows = [];
    flattenJson(value, [], rows);
    this.rows = rows;
    this.tree.setLines(rows.map((r) => this.rowLine(r)));
  }
  rowLine(r) {
    const p = r.path.join(".");
    const vt = typeof r.value;
    let v;
    if (r.value === null) v = "null";
    else if (vt === "object") v = Array.isArray(r.value) ? `[${Object.keys(r.value).length}]` : `{${Object.keys(r.value).length}}`;
    else v = String(r.value);
    if (this.secrets.has(JSON.stringify(r.path))) v = "•••••";
    const segs = [{ t: ' ' + p, fg: K.TXT }];
    if (!(vt === "object" && r.value !== null)) segs.push({ t: " = ", fg: K.FAINT }, { t: v, fg: TYPE_COLORS[vt] ?? K.TXT, bold: vt !== "string" });
    return segs;
  }
  currentNs() { return this.namespaces[this.nsIdx]; }
  render(screen) {
    if (this.w <= 0 || this.h <= 0) return;
    const mid = this.tree.x - 1, right = this.x + this.w - 1, bottom = this.y + this.h - 1;
    screen.fillRect(this.x, this.y, mid - 1, bottom, ' ', { bg: T.BG2 });
    screen.fillRect(mid + 1, this.y, right, bottom, ' ', { bg: T.BG });
    screen.vline(mid, this.y, bottom, '│', { fg: T.BORDER, bg: T.BG2 });
    screen.text(this.x, this.y, truncate(' 设置', this.nsList.w), { fg: this.inList ? T.ACCENT : T.DIM, attrs: 1 });
    if (this.nsItems && (this.listWidth !== this.nsList.w || this.listTheme !== renderedThemeName())) {
      this.nsList.setLines(this.nsItems.map(it => this.nsRow(it)));
      this.listWidth = this.nsList.w;
      this.listTheme = renderedThemeName();
    }
    this.nsList.render(screen);
    const ns = this.currentNs();
    if (ns) {
      const revTag = ns.local || ns.revision == null ? '' : ` rev${ns.revision}`;
      const flag = this.writable === false && !ns.local ? ' 只读' : this.pendingOps.length ? ` 待保存 ${this.pendingOps.length}` : '';
      const title = truncate(` ${ns.ns}${revTag}`, this.tree.w - strWidth(flag));
      screen.text(this.tree.x, this.y, title, { fg: this.inList ? T.DIM : T.ACCENT, attrs: 1 });
      if (flag) screen.text(this.tree.x + strWidth(title), this.y, truncate(flag, this.tree.w), { fg: T.WARN });
    }
    this.tree.render(screen);
    if (this.h < 2) return;
    if (this.editing) {
      screen.text(this.x, bottom, truncate(' Enter 暂存 · Esc 取消', this.nsList.w), { fg: T.DIM });
      this.input.bg = T.PANEL;
      this.input.render(screen);
    } else {
      screen.hline(this.x, right, bottom, ' ', { bg: T.BG2 });
      const hint = this.w < 50 ? ' Tab 切栏 · Enter 确认 · Ctrl+S 保存' : ' Tab 切栏 · ↑↓ 选择 · Enter 打开/编辑 · Ctrl+S 保存 · Esc 返回';
      screen.text(this.x, bottom, truncate(hint, this.w), { fg: T.DIM });
    }
  }
  #activateRow(idx) {
    const row = this.rows[idx];
    if (!row) return false;
    this.inList = false;
    this.rowCursor = idx;
    if (this.writable === false && !this.currentNs()?.local) { this.app.toast('设置为只读'); return true; }
    if (row.path.at(-1)?.toLowerCase() === 'headers') {
      this.app.toast('请求头在通用设置中只读，供应商公开请求头请在模型供应商中编辑');
      return true;
    }
    if (typeof row.value === 'boolean') {
      this.pendingOps.push({ op: 'set', path: row.path, value: !row.value });
      this.rebuildRows();
    } else if (typeof row.value === 'string' || typeof row.value === 'number' || row.value === null) {
      this.editPath = row.path;
      this.editing = true;
      this.input.masked = this.secrets.has(JSON.stringify(row.path));
      // Never carry an undo snapshot from a masked setting into a plain one.
      this.input.undoStack = [];
      this.input.redoStack = [];
      this.input.setValue(row.value === null ? '' : String(row.value), { select: row.value !== null });
    }
    return true;
  }
  onMouse(ev) {
    if (this.nsList.inside(ev.x, ev.y)) {
      if (this.nsList.lines.length > this.nsList.h && ev.x === this.nsList.x + this.nsList.w - 1) return this.nsList.onMouse(ev);
      if (ev.kind === "press" && ev.button === 0) {
        const idx = ev.y - this.nsList.y + this.nsList.scrollY;
        if (idx >= 0 && idx < this.namespaces.length) {
          if (idx !== this.nsIdx) this.selectNs(idx);
          else this.inList = false;
          return true;
        }
      }
      return this.nsList.onMouse(ev);
    }
    if (this.editing && this.input.inside(ev.x, ev.y)) return this.input.onMouse(ev);
    if (!this.tree.inside(ev.x, ev.y)) return false;
    if (this.tree.lines.length > this.tree.h && ev.x === this.tree.x + this.tree.w - 1) return this.tree.onMouse(ev);
    if (ev.kind === 'press' && ev.button === 0) return this.#activateRow(this.tree.scrollY + ev.y - this.tree.y);
    return this.tree.onMouse(ev);
  }
  onKey(ev) {
    if (this.editing) {
      if (ev.type === "key" && ev.name === "escape") { this.editing = false; this.rebuildRows(); return true; }
      if (ev.type === "key" && ev.name === "enter") {
        const typed = this.input.value;
        this.pendingOps.push({ op: "set", path: this.editPath, value: parseScalar(typed) });
        this.editing = false;
        this.input.setValue("");
        this.rebuildRows();
        return true;
      }
      const handled = this.input.onKey(ev);
      if (handled) this.app.redraw();
      return true;
    }
    if (ev.type !== "key") return false;
    if (ev.name === "escape") { this.app.closeFullBuffer?.() ?? this.app.setMode?.("chat"); return true; }
    if (ev.ctrl && ev.key === "s") { this.save(); return true; }
    if (['left', 'right', 'tab', 'backtab'].includes(ev.name)) {
      this.inList = ev.name === 'left' || (ev.name !== 'right' && !this.inList);
      if (this.inList) { this.nsCursor = this.nsIdx; this.nsList.reveal(this.nsIdx); }
      else this.tree.reveal(this.rowCursor);
      return true;
    }
    const view = this.inList ? this.nsList : this.tree;
    const cursor = this.inList ? 'nsCursor' : 'rowCursor';
    const delta = { up: -1, down: 1, pgup: -view.h, pgdn: view.h, home: -view.lines.length, end: view.lines.length }[ev.name];
    if (delta != null) {
      this[cursor] = Math.max(0, Math.min(view.lines.length - 1, this[cursor] + delta));
      view.reveal(this[cursor]);
      return true;
    }
    if (ev.name === 'enter') {
      view.reveal(this[cursor]);
      if (!this.inList) return this.#activateRow(this.rowCursor);
      if (this.nsCursor !== this.nsIdx) this.selectNs(this.nsCursor);
      else this.inList = false;
      return true;
    }
    return false;
  }
  async save() {
    const ns = this.currentNs();
    if (!ns || this.pendingOps.length === 0) { this.app.toast("没有待保存的修改"); return; }
    if (ns.local) {
      // TUI-local config: write the config file, apply instantly.
      const v = applyOps(ns.value, this.pendingOps);
      if (ns.ns === "默认展开/折叠") {
        const patch = { foldDefaults: { think: !!v.思考块默认展开, bash: !!v.工具块默认展开, todos: !!v.任务清单默认显示 } };
        if (saveTuiConfig(patch)) {
          this.pendingOps = [];
          this.app.toast("已保存展开/折叠默认值（即时生效）");
          // apply live to the current chat
          const chat = this.app.chat;
          if (chat) {
            chat.thinkMode = v.思考块默认展开 ? "expanded" : "collapsed";
            chat.bashMode = v.工具块默认展开 ? "expanded" : "collapsed";
            chat.todosVisible = !!v.任务清单默认显示;
            chat.expanded.clear();
            chat.collapsedBlocks.clear();
            chat.queueRebuild();
          }
          await this.load();
        } else {
          this.app.toast("保存失败：无法写入 TUI 配置文件");
        }
        return;
      }
      const name = String(v.userPrefix ?? "").trim();
      if (saveTuiConfig({ userPrefix: name })) {
        this.pendingOps = [];
        this.app.toast(name ? `已保存显示名 “${name}”（即时生效）` : "已清除自定义显示名（回到系统用户名）");
        this.app.chat.cache.clear();
        this.app.chat.queueRebuild();
        await this.load();
      } else {
        this.app.toast("保存失败：无法写入 TUI 配置文件");
      }
      return;
    }
    try {
      await this.app.api.call("settings.mutate", { ns: ns.ns, ops: this.pendingOps, expectedRevision: ns.revision });
      this.pendingOps = [];
      this.app.toast(`已保存 ${ns.ns}`);
      await this.load();
    } catch (e) { this.app.toast(`保存失败: ${e.message}`); }
  }
}

// ---- Model provider management (simple form buffer) ----

/** A centered standalone edit buffer (ControlPanel-style): its own Input with
 *  a visible caret, full key isolation from NORMAL/INSERT routing, and paste
 *  support — Enter commits, Esc cancels. */
export class EditPopup extends Popup {
  constructor(app, { title, value, onCommit, completions, masked, statusHint, placeholder }) {
    const w = Math.min(80, app.screen.w - 8);
    const h = Math.min(16, app.screen.h - 6);
    super({
      x: Math.floor((app.screen.w - w) / 2), y: Math.floor((app.screen.h - h) / 2),
      w, h, title,
      lines: [],
      buttons: [],
      onAction: () => {},
    });
    this.app = app;
    this.onCommit = onCommit;
    this.completions = completions ?? null; // candidate strings for Tab 补全
    this.masked = masked ?? false;          // secret value: never echo it
    this.statusHint = statusHint ?? null;
    this.input = new Input({
      x: this.x + 2, y: this.y + h - 2, w: w - 4, h: 1,
      multi: true, maxLines: 4, app, masked: this.masked,
      prompt: "> ", placeholder: placeholder ?? (completions?.length
        ? "Tab 补全候选 · Enter 确定 · Esc 取消 · Ctrl+Shift+V 粘贴"
        : "输入值…（Ctrl+Shift+V 粘贴,Enter 确定,Esc 取消）"),
    });
    // the cursor starts at the END of the existing value: typing appends and
    // edits in place instead of wiping the original (modify, not replace)
    this.input.setValue(String(value ?? ""));
    this.#layout();
  }
  #layout() {
    const lines = [];
    if (this.statusHint) lines.push([{ t: " " + this.statusHint, fg: K.DIM }]);
    if (this.masked) {
      lines.push([{ t: " 已输入:", fg: K.DIM, underline: true }]);
      const n = Array.from(this.input.value).length;
      lines.push(n === 0
        ? [{ t: "（未输入 — 留空保持现有值不变）", fg: K.FAINT }]
        : [{ t: " " + "•".repeat(Math.min(n, 40)) + (n > 40 ? "…" : ""), fg: K.TXT }, { t: `（${n} 字符）`, fg: K.FAINT }]);
    } else {
      lines.push([{ t: " 当前值预览:", fg: K.DIM, underline: true }]);
      const v = this.input.value;
      if (v === "") lines.push([{ t: "（空）", fg: K.FAINT }]);
      else for (const ln of v.split("\n").slice(0, 6)) lines.push([{ t: " " + truncate(ln, this.w - 6), fg: K.TXT }]);
    }
    if (this.completions?.length) {
      // every possible option is shown as a hint; the one matching the typed
      // prefix lights up, the exact current value is marked ✓
      const v = this.input.value.trim();
      const segs = [{ t: " 候选协议: ", fg: K.DIM }];
      this.completions.forEach((c, i) => {
        if (i > 0) segs.push({ t: " · ", fg: K.FAINT });
        segs.push({ t: c === v ? `✓${c}` : c, fg: c === v ? K.OK : (v !== "" && c.startsWith(v) ? K.ACCENT : K.DIM), bold: c === v });
      });
      lines.push(segs);
    }
    lines.push([{ t: "" }]);
    this.lines = lines;
  }
  render(screen) {
    super.render(screen);
    this.input.render(screen);
  }
  onKey(ev) {
    if (ev.type === "key" && ev.name === "escape") { this.app.closeOverlay(); this.app.focus(this.app.fullBuffer ?? this.app.chat); return true; }
    if (ev.type === "key" && ev.name === "tab" && this.completions?.length) {
      // Tab 选取/补全: an exact current value cycles to the next candidate,
      // anything else completes to the first prefix match
      const v = this.input.value.trim();
      const all = this.completions;
      const i = all.indexOf(v);
      if (i >= 0) {
        this.input.setValue(all[(i + 1) % all.length]);
      } else {
        const m = all.find((c) => c.startsWith(v));
        if (m) this.input.setValue(m);
        else this.app.toast("没有匹配的候选协议");
      }
      this.#layout();
      this.app.redraw();
      return true;
    }
    if (ev.type === "key" && ev.name === "enter") {
      const v = this.input.value;
      this.app.closeOverlay();
      this.app.focus(this.app.fullBuffer ?? this.app.chat);
      this.onCommit?.(v);
      return true;
    }
    const handled = this.input.onKey(ev);
    if (handled) this.#layout();
    this.app.redraw();
    return true;
  }
  onMouse(ev) {
    if (this.input.inside(ev.x, ev.y)) { this.input.onMouse(ev); this.app.redraw(); return true; }
    return super.onMouse(ev);
  }
}

import { compatOptions, supportsCompat } from './provider-compat.js';
import { advancedOptions, discoveryMessage, optionNumber, parseHeader, providerFields, providerIssue, publicHeaders, safeEndpoint } from './provider-options.js';

/** Fallback for Hosts without settings schema metadata. */
const API_PROTOCOLS = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"];
// Provider defaults only. The Host applies compat switches to matching model
// protocols; absent values inherit rather than forcing a gateway policy.
const CACHE_OPTIONS = [
  { key: 'cacheRetention', label: '提示缓存保留', values: ['short', 'long', 'none'], hint: 'short 短期 · long 长期 · none 关闭' },
  { key: 'compat.promptCacheKeyMode', label: '提示缓存键', values: ['auto', 'enabled', 'disabled'],
    apis: ['openai-completions', 'openai-responses'], hint: 'OpenAI · enabled 在缓存开启时发送 prompt_cache_key' },
  { key: 'compat.supportsLongCacheRetention', label: '端点支持长期缓存', values: [true, false],
    apis: ['openai-completions', 'openai-responses', 'anthropic-messages'], hint: '仅在端点支持时开启' },
  { key: 'compat.cacheControlFormat', label: '缓存标记格式', values: ['anthropic'],
    apis: ['openai-completions'], hint: '仅限接受 Anthropic 标记的 Chat Completions 网关' },
  { key: 'compat.supportsCacheControlOnTools', label: '工具定义缓存标记', values: [true, false],
    apis: ['anthropic-messages'], hint: 'Anthropic · 工具定义允许 cache_control' },
];

/** pi-ai reasoning levels the adapter schema accepts, in escalation order. */
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
/** Request modalities the pi-ai adapter schema accepts (audio is NOT one of
 *  them: the adapter rejects any profile that tries to declare it). */
const INPUT_MODALITIES = ["text", "image"];
/** Adapter fallback when neither a model nor its installed catalog declares input. */
const DEFAULT_INPUT_MODALITIES = ["text"];
/** compat.thinkingFormat spellings the adapter accepts on openai-completions. */
const THINKING_FORMATS = ["openai", "deepseek", "openrouter", "together", "zai", "qwen", "string-thinking", "ant-ling"];
/** New custom routes follow the web editor's unambiguous identifier grammar. */
const ROUTE_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
/** Credential reference names must be POSIX shell identifiers. */
const KEY_REF_OK = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** The web settings page's v1 convention: a provider route's key lives under
 *  `<ROUTE_UPPER>_API_KEY`, and the profile records that as apiKeyEnv. */
function deriveKeyRef(provider) {
  return `${provider.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`;
}

/** Keep untrusted catalog/profile text inside one terminal row. */
function inlineLabel(value) {
  return String(value ?? "").replace(/[\x00-\x1F\x7F]/g, "?");
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cloneConfig(value) {
  return JSON.parse(JSON.stringify(value));
}

/** Remove paths owned by the stored user layer, leaving inherited fallback. */
function withoutOwned(resolved, owned) {
  if (!isRecord(resolved)) return {};
  const result = {};
  const stored = isRecord(owned) ? owned : {};
  for (const [key, value] of Object.entries(resolved)) {
    if (!Object.hasOwn(stored, key)) result[key] = value;
    else if (isRecord(value) && isRecord(stored[key])) {
      const child = withoutOwned(value, stored[key]);
      if (Object.keys(child).length > 0) result[key] = child;
    }
  }
  return result;
}

function mergeConfig(inherited, draft) {
  const result = { ...(isRecord(inherited) ? inherited : {}) };
  for (const [key, value] of Object.entries(isRecord(draft) ? draft : {})) {
    result[key] = isRecord(value) && isRecord(result[key]) ? mergeConfig(result[key], value) : value;
  }
  return result;
}

/** Read one settings subtree without enumerating or serializing Host objects. */
function configAt(value, path) {
  let current = value;
  for (const key of path ?? []) {
    if (!isRecord(current) && !Array.isArray(current)) return undefined;
    current = current[key];
  }
  return current;
}

function setConfigAt(value, path, next) {
  let owner = value;
  for (const key of path.slice(0, -1)) owner = owner[key] ??= {};
  owner[path.at(-1)] = next;
}

function unsetConfigAt(value, path) {
  let owner = value;
  for (const key of path.slice(0, -1)) {
    if (!isRecord(owner?.[key])) return;
    owner = owner[key];
  }
  if (owner && path.length) delete owner[path.at(-1)];
  for (let i = path.length - 2; i >= 0; i--) {
    const parent = configAt(value, path.slice(0, i));
    const key = path[i];
    if (isRecord(parent?.[key]) && Object.keys(parent[key]).length === 0) delete parent[key];
  }
}

/** Minimal field operations rooted at an arbitrary provider settings address. */
function profileOps(base, before, after) {
  const previous = isRecord(before) ? before : {};
  const next = isRecord(after) ? after : {};
  const ops = [];
  // The editor only owns public metadata. Never replay a sibling credential
  // (or a redacted placeholder) in an operation targeting one public header.
  if (previous.headers || next.headers) {
    const keys = new Set([...publicHeaders(previous.headers), ...publicHeaders(next.headers)]);
    for (const key of keys) {
      const path = [...base, 'headers', key];
      const value = next.headers?.[key];
      if (value !== previous.headers?.[key]) ops.push(value === undefined ? { op: 'unset', path } : { op: 'set', path, value });
    }
  }
  for (const [field, value] of Object.entries(next)) {
    if (field === 'headers') continue;
    if (JSON.stringify(previous[field]) !== JSON.stringify(value)) ops.push({ op: "set", path: [...base, field], value });
  }
  for (const field of Object.keys(previous)) if (field !== 'headers' && !(field in next)) ops.push({ op: "unset", path: [...base, field] });
  return ops;
}

/** Minimal user-layer operations for the provider fields this panel changed. */
function providerOps(before, after, wholeRoutes = new Set()) {
  const ops = [];
  for (const [route, profile] of Object.entries(after)) {
    const previous = before[route];
    if (previous === undefined && wholeRoutes.has(route)) {
      ops.push({ op: "set", path: ["providers", route], value: profile });
      continue;
    }
    ops.push(...profileOps(['providers', route], previous, profile));
  }
  for (const route of Object.keys(before)) {
    if (!(route in after)) ops.push({ op: "unset", path: ["providers", route] });
  }
  return ops;
}

export class ModelPanel extends Widget {
  constructor(app) {
    super({ x: Math.min(30, Math.max(0, app.screen.w - 1)), y: 0, w: Math.max(1, app.screen.w - 30), h: Math.max(1, app.screen.h - 1) });
    this.app = app;
    this.providers = {};         // llm-pi-ai route → user-layer profile draft
    this.resolvedProviders = {};  // llm-pi-ai route → effective profile received from Host
    this.inheritedProviders = {}; // llm-pi-ai fields not owned by loaded user layer
    this.baseProviders = {};      // composition-owned llm-pi-ai profiles
    this.directory = [];          // Host llm.providers entries (official + catalog + declared)
    this.namespaceViews = new Map(); // every settings namespace addressed by the directory
    this.expandedProvider = null;
    this.compatStash = new WeakMap(); // owner → incompatible switches held until save/discard
    this.configuredDirectory = new Set(); // configured provider identities in this draft
    this.initialConfiguredDirectory = new Set(); // discard target
    this.externalDrafts = new Map(); // non-pi-ai provider → user-layer profile draft
    this.externalInherited = new Map(); // non-pi-ai provider → effective fields below user layer
    this.externalUserConfigured = new Set(); // routes with an actual user-layer settings subtree
    this.externalSnapshots = new Map(); // provider → fully successful save point
    this.externalHostSnapshots = new Map(); // provider → settings confirmed by Host
    this.revisions = new Map();   // settings namespace → CAS revision
    this.revision = 0;            // llm-pi-ai compatibility alias used by existing paths
    this.loaded = false;
    this.writable = true;
    this.routes = [];
    this.addMode = false;   // Host-directory chooser; custom is its final row
    this.addItems = [];
    this.addCursor = 0;
    this.materializeRoutes = new Set(); // dormant catalog routes selected but not saved
    this.sel = 0;          // list cursor (routes.length = the ＋ 添加供应商 row)
    this.mode = "list";    // list | form
    this.formIdx = 0;      // form item cursor
    this.formItems = [];   // {kind:"field"|"model"|"button"|"key", ...}
    this.modelsSel = -1;   // selected model row (shows its subfields)
    this.draftRoute = null; // the un-saved new provider's route (shows the rename field)
    this.editing = null;   // { label, commit } while the inline editor is open
    this.sub = null;       // the 模型管理 sub-buffer ({ cursor })
    this.subItems = [];
    this.scanMode = false;
    this.scanItems = [];
    this.scanSel = new Set();
    this.scanCursor = 0;
    this.scanning = false;
    this.savedSnapshot = "{}"; // last fully successful llm-pi-ai providers+credentials save point
    this.hostSnapshot = "{}";  // llm-pi-ai provider settings last confirmed by the Host
    this.keyStatus = {};       // ref → {configured, writable, source} from credentials.describe
    this.pendingProbeKeys = new Map(); // route → write-only key draft for discovery and save
    // Journal managed cleanup on the App and in tui-config before provider
    // deletion. Closing/recreating this panel cannot lose the retry surface;
    // this map contains references and errors, never credential values.
    if (!(app.pendingModelCredentialCleanups instanceof Map)) {
      const savedCleanups = loadTuiConfig().pendingModelCredentialCleanups;
      app.pendingModelCredentialCleanups = new Map((Array.isArray(savedCleanups) ? savedCleanups : []).flatMap((item) => {
        const ref = typeof item?.ref === "string" ? item.ref : "";
        const route = typeof item?.route === "string" ? item.route : "";
        // Only this panel's route-derived managed credentials may ever enter the
        // automatic cleanup path. Existing Host configs may predate the route
        // grammar enforced for new drafts, so do not reject legacy route names.
        if (!route || ref !== deriveKeyRef(route)) return [];
        return [[ref, {
          route,
          error: typeof item.error === "string" ? item.error : "等待重试",
          reconcile: item.reconcile === true,
        }]];
      }));
    }
    this.pendingCredentialCleanups = app.pendingModelCredentialCleanups; // ref → {route, error}
    this.formClickMap = [];    // rendered form line → item, scan result, or cleanup action
    this.listView = new ScrollView();
    this.formView = new ScrollView();
    this.relayout(this.x, this.y, this.w, this.h);
  }
  relayout(x, y, w, h) {
    const resized = this.w !== w || this.h !== h;
    this.x = x; this.y = y; this.w = Math.max(1, w); this.h = Math.max(1, h);
    const listW = Math.max(1, Math.min(26, Math.floor(this.w / 3)));
    const body = { y: y + 1, h: Math.max(1, this.h - 2) };
    Object.assign(this.listView, body, { x, w: listW });
    Object.assign(this.formView, body, { x: x + listW + 1, w: Math.max(1, this.w - listW - 1) });
    if (resized && this.loaded) this.#rebuild();
  }
  async load() {
    if (this.loaded && this.#dirty()) {
      this.app.toast("模型配置仍有未保存修改");
      this.#rebuild();
      this.app.redraw();
      return;
    }
    this.pendingProbeKeys.clear();
    let described = false;
    let providerState = null;
    try {
      // WebUI parity: the Host directory is the source of truth for official,
      // catalog, and declared provider identities. settings.describe alone can
      // only reveal routes that are already configured.
      const [d, listing] = await Promise.all([
        this.app.api.call("settings.describe"),
        this.app.api.call("llm.providers").catch(() => ({ providers: [] })),
      ]);
      this.directory = (listing?.providers ?? []).filter((entry) => entry && typeof entry.provider === "string");
      this.namespaceViews = new Map((d.namespaces ?? []).map((view) => [view.ns, view]));
      this.revisions = new Map((d.namespaces ?? []).map((view) => [view.ns, view.revision ?? 0]));
      const ns = this.namespaceViews.get("llm-pi-ai");
      const hasLayerView = ns && (Object.hasOwn(ns, "user") || Object.hasOwn(ns, "base"));
      const configured = hasLayerView ? ns.user?.providers : ns?.value?.providers;
      this.providers = cloneConfig(configured ?? {});
      this.compatStash = new WeakMap();
      this.resolvedProviders = { ...(ns?.value?.providers ?? this.providers) };
      this.baseProviders = { ...(ns?.base?.providers ?? {}) };
      this.inheritedProviders = Object.fromEntries(Object.entries({ ...this.baseProviders, ...this.resolvedProviders }).map(([route, profile]) => [
        route,
        mergeConfig(withoutOwned(profile, this.providers[route]), this.baseProviders[route]),
      ]));
      this.configuredDirectory.clear();
      this.configuredDirectory = new Set(this.directory.filter((entry) => this.#configuredEntry(entry)).map((entry) => entry.provider));
      this.initialConfiguredDirectory = new Set(this.configuredDirectory);
      this.externalDrafts = new Map();
      this.externalInherited = new Map();
      this.externalUserConfigured = new Set();
      this.externalSnapshots = new Map();
      this.externalHostSnapshots = new Map();
      for (const entry of this.directory) {
        if (entry.settingsNs === "llm-pi-ai") continue;
        const view = this.namespaceViews.get(entry.settingsNs);
        if (!view) continue;
        const stored = configAt(view.user, entry.settingsPath);
        if (stored !== undefined && entry.settingsPath.length > 0) this.externalUserConfigured.add(entry.provider);
        const draft = cloneConfig(stored ?? {});
        const inherited = mergeConfig(withoutOwned(configAt(view.value, entry.settingsPath), stored), configAt(view.base, entry.settingsPath));
        const snapshot = JSON.stringify(draft);
        this.externalDrafts.set(entry.provider, draft);
        this.externalInherited.set(entry.provider, inherited);
        this.externalSnapshots.set(entry.provider, snapshot);
        this.externalHostSnapshots.set(entry.provider, snapshot);
      }
      this.revision = ns?.revision ?? 0;
      this.writable = d.writable !== false;
      this.materializeRoutes.clear();
      this.addMode = false;
      this.#syncRoutes();
      this.sel = Math.max(0, Math.min(this.sel, this.routes.length));
      providerState = this.#providerStateFromDescription(d);
      described = providerState !== null;
    } catch (e) { this.app.toast(`模型配置加载失败: ${e.message}`); }
    this.savedSnapshot = JSON.stringify(this.providers);
    this.hostSnapshot = this.savedSnapshot;
    const cleanup = described
      ? await this.#retryPendingCredentialCleanups({ notify: false, providerState })
      : { completed: [], failed: [] };
    await this.#refreshKeys();
    if (cleanup.failed.length > 0) this.#showCredentialCleanupFailure(cleanup.failed[0]);
    else if (cleanup.completed.length > 0) this.app.toast(`已清理托管密钥 ${cleanup.completed.join("、")}`);
    this.loaded = true;
    this.modelsSel = -1;
    this.#rebuild();
    this.app.redraw();
  }
  #persistCredentialCleanups() {
    return saveTuiConfig({
      pendingModelCredentialCleanups: [...this.pendingCredentialCleanups].map(([ref, task]) => ({
        ref,
        route: task.route,
        error: task.error,
        ...(task.reconcile ? { reconcile: true } : {}),
      })),
    });
  }
  #providerStateFromDescription(description) {
    const ns = (description?.namespaces ?? []).find((item) => item.ns === "llm-pi-ai");
    if (!isRecord(ns?.value) || !isRecord(ns.value.providers)) return null;
    const providers = ns.value.providers;
    const routes = new Set(Object.keys(providers));
    const refs = new Set(Object.entries(providers).map(([route, profile]) => {
      const configured = isRecord(profile) && typeof profile.apiKeyEnv === "string" ? profile.apiKeyEnv : "";
      return configured || deriveKeyRef(route);
    }));
    return { routes, refs };
  }
  #providerStateFromProfiles(providers) {
    return this.#providerStateFromDescription({ namespaces: [{ ns: "llm-pi-ai", value: { providers } }] });
  }
  #cleanupRouteReserved(route) {
    return [...this.pendingCredentialCleanups.values()].some((task) => task.route === route);
  }
  async #retryPendingCredentialCleanups({ onlyRef = null, notify = true, providerState = null } = {}) {
    const targets = [...this.pendingCredentialCleanups].filter(([ref]) => onlyRef === null || ref === onlyRef);
    if (targets.length === 0) return { completed: [], preserved: [], failed: [], persisted: true };
    const before = new Map([...this.pendingCredentialCleanups].map(([ref, task]) => [ref, { ...task }]));
    const completed = [], preserved = [], failed = [];
    let state = providerState;
    if (state === null) {
      try {
        state = this.#providerStateFromDescription(await this.app.api.call("settings.describe"));
        if (state === null) throw new Error("llm-pi-ai 配置暂不可用");
      } catch (error) {
        const message = `无法核对 Host 模型配置: ${String(error?.message ?? error).slice(0, 500)}`;
        for (const [ref, task] of targets) {
          const failure = { ref, route: task.route, error: message, reconcile: task.reconcile === true };
          this.pendingCredentialCleanups.set(ref, { route: task.route, error: message, reconcile: task.reconcile === true });
          failed.push(failure);
        }
      }
    }
    if (state !== null) {
      for (const [ref, task] of targets) {
        // Any effective Host profile may reuse this reference. In that case the
        // old deletion task resolves by preservation, never by an unset.
        if (state.refs.has(ref)) {
          this.pendingCredentialCleanups.delete(ref);
          preserved.push(ref);
          continue;
        }
        // A pre-mutation journal survives ambiguous transport failures. If its
        // route now exists with another reference, do not guess whether it was
        // recreated; require an explicit keep decision.
        if (task.reconcile && state.routes.has(task.route)) {
          const message = `路由 ${task.route} 仍存在，无法自动确认旧密钥可清理`;
          const failure = { ref, route: task.route, error: message, reconcile: true };
          this.pendingCredentialCleanups.set(ref, { route: task.route, error: message, reconcile: true });
          failed.push(failure);
          continue;
        }
        try {
          await this.app.api.call("credentials.unset", { ref });
          this.pendingCredentialCleanups.delete(ref);
          completed.push(ref);
        } catch (error) {
          const message = String(error?.message ?? error).slice(0, 500);
          const failure = { ref, route: task.route, error: message };
          this.pendingCredentialCleanups.set(ref, { route: task.route, error: message });
          failed.push(failure);
        }
      }
    }
    const persisted = this.#persistCredentialCleanups();
    if (!persisted) {
      this.pendingCredentialCleanups.clear();
      for (const [ref, task] of before) this.pendingCredentialCleanups.set(ref, task);
      completed.length = 0;
      preserved.length = 0;
      failed.length = 0;
      for (const [ref, task] of targets) failed.push({
        ref,
        route: task.route,
        error: "待清理密钥状态无法写入 tui-config.json",
        reconcile: task.reconcile === true,
      });
    }
    if (notify) {
      if (failed.length > 0) this.app.toast(`托管密钥清理失败: ${failed[0].error}`);
      else if (completed.length > 0) this.app.toast(`已清理托管密钥 ${completed.join("、")}`);
      else if (preserved.length > 0) this.app.toast(`凭据 ${preserved.join("、")} 已被新配置使用，已保留`);
    }
    return { completed, preserved, failed, persisted };
  }
  #showCredentialCleanupFailure(task) {
    const current = this.pendingCredentialCleanups.get(task.ref);
    if (!current) return;
    const ref = task.ref;
    const error = current.error || task.error || "未知错误";
    const w = Math.max(30, Math.min(72, this.app.screen.w - 4));
    this.app.overlay = new Popup({
      x: Math.max(0, Math.floor((this.app.screen.w - w) / 2)),
      y: Math.max(0, Math.floor(this.app.screen.h / 2) - 4),
      w, h: Math.min(9, this.app.screen.h), title: "托管密钥待清理",
      lines: [
        [{ t: current.reconcile
          ? ` 供应商 ${inlineLabel(current.route)} 的删除结果待核对，${ref} 暂不清理。`
          : ` 供应商 ${inlineLabel(current.route)} 已删除，但 ${ref} 尚未清理。`, fg: K.WARN }],
        [{ t: ` ${truncate(inlineLabel(error), w - 4)}`, fg: K.DIM }],
        [{ t: " 可立即重试；保留密钥会停止后续自动清理。", fg: K.TXT }],
      ],
      buttons: [
        { label: "稍后", action: "later" },
        { label: "重试清理", action: "retry" },
        { label: "保留密钥", action: "keep" },
      ],
      onAction: async (button) => {
        if (button?.action === "retry") {
          this.app.closeOverlay();
          const result = await this.#retryPendingCredentialCleanups({ onlyRef: ref });
          await this.#refreshKeys();
          if (result.failed.length > 0) this.#showCredentialCleanupFailure(result.failed[0]);
        } else if (button?.action === "keep") {
          const saved = this.pendingCredentialCleanups.get(ref);
          this.pendingCredentialCleanups.delete(ref);
          if (!this.#persistCredentialCleanups()) {
            this.pendingCredentialCleanups.set(ref, saved);
            this.app.toast("无法保存保留决定，清理任务仍待处理");
          } else {
            this.app.closeOverlay();
            this.app.toast(`已保留 ${ref}，不会再自动清理`);
          }
        } else {
          this.app.closeOverlay();
          this.app.toast(`${ref} 仍待清理`);
        }
        this.#rebuild();
        this.app.redraw();
      },
    });
    this.app.redraw();
  }
  /** One batched credentials.describe over every referenced key, exactly like
   *  the web page's store join. Reads are structurally value-free: only the
   *  configured/source/writable view ever reaches this panel. */
  async #refreshKeys() {
    try {
      // only well-formed references can cross the wire (the describe payload
      // validates each name); an ill-formed derived ref is skipped here and
      // reported by the row's edit guard instead
      const refs = [...new Set([
        ...this.routes.map((r) => this.#keyRef(r)),
        ...this.directory.filter((entry) => this.configuredDirectory.has(entry.provider)).map((entry) => this.#keyRef(entry.provider)),
      ].filter((ref) => KEY_REF_OK.test(ref)))];
      if (refs.length === 0) { this.keyStatus = {}; return; }
      const res = await this.app.api.call("credentials.describe", { refs });
      this.keyStatus = res?.credentials ?? {};
    } catch (e) { this.keyStatus = {}; }
  }
  #entry(route) { return this.directory.find((entry) => entry.provider === route); }
  #namespace(route) { return this.#entry(route)?.settingsNs ?? "llm-pi-ai"; }
  #configuredEntry(entry) {
    if (this.configuredDirectory.has(entry.provider)) return true;
    const view = this.namespaceViews.get(entry.settingsNs);
    if (!view) return false;
    // A root-addressed adapter is not automatically configured merely because
    // its namespace exists. Official/active rows are host-owned; optional root
    // adapters need an actual user-layer section before they leave the chooser.
    if (entry.settingsPath.length === 0) return entry.active === true || configAt(view.user, entry.settingsPath) !== undefined;
    return configAt(view.value, entry.settingsPath) !== undefined;
  }
  /** The credential reference a profile names, or the web's derived default. */
  #keyRef(route) {
    const p = this.#profile(route);
    return (p.apiKeyEnv && p.apiKeyEnv.length > 0) ? p.apiKeyEnv : deriveKeyRef(route);
  }
  #syncRoutes() {
    const configuredDirectory = this.directory.filter((entry) => this.configuredDirectory.has(entry.provider)).map((entry) => entry.provider);
    this.routes = [...new Set([...configuredDirectory, ...Object.keys(this.resolvedProviders), ...Object.keys(this.providers)])];
  }
  #route() { return this.routes[this.sel] ?? null; }
  #draftProfile(route) {
    if (route == null) return null;
    if (this.externalDrafts.has(route)) return this.externalDrafts.get(route);
    this.providers[route] ??= {};
    return this.providers[route];
  }
  #profile(route) {
    if (route == null) return null;
    if (this.externalDrafts.has(route)) return mergeConfig(this.externalInherited.get(route), this.externalDrafts.get(route));
    const effective = mergeConfig(this.inheritedProviders[route], this.providers[route]);
    const entry = this.#entry(route);
    // Dormant Host catalog entries are intentionally absent from settings, but
    // the directory still owns their display identity. Do not materialize this
    // fallback into the saved profile.
    if (!effective.displayName && entry?.declared !== true) effective.displayName = entry?.displayName;
    return effective;
  }
  #models(route, { mutable = false } = {}) {
    const draft = mutable ? this.#draftProfile(route) : (this.externalDrafts.has(route) ? this.externalDrafts.get(route) : this.providers[route]);
    if (mutable && !Array.isArray(draft.models)) draft.models = cloneConfig(this.#profile(route).models ?? []);
    return draft?.models ?? this.#profile(route).models ?? [];
  }
  #pruneEmptyDraft(route) {
    if (this.externalDrafts.has(route) || this.materializeRoutes.has(route)) return;
    if (!Object.hasOwn(JSON.parse(this.hostSnapshot), route) && Object.keys(this.providers[route] ?? {}).length === 0) {
      delete this.providers[route];
    }
  }
  #fields(route, model = false) {
    const ns = this.#namespace(route);
    const path = this.#entry(route)?.settingsPath ?? ['providers', route];
    return providerFields(this.namespaceViews.get(ns)?.schema, model ? [...path, 'models', 0] : path);
  }
  #protocols(route) {
    const values = this.#fields(route)?.get('api')?.values;
    return values?.length ? values : API_PROTOCOLS;
  }
  #storedProfile(route) {
    return this.externalHostSnapshots.has(route) ? JSON.parse(this.externalHostSnapshots.get(route)) : JSON.parse(this.hostSnapshot)[route];
  }
  #stripCompat(route) {
    const profile = this.#draftProfile(route);
    const inherited = this.externalInherited.get(route) ?? this.inheritedProviders[route];
    if (profile.api && profile.api === inherited?.api && !this.#storedProfile(route)?.api) delete profile.api;
    const api = this.#profile(route).api, fields = this.#fields(route);
    const unsupported = key => !supportsCompat(api, key, fields);
    // Keep inactive fields out of the draft (the Host rejects them) without
    // losing them if Tab passes through a protocol or the user switches back.
    const prune = owner => {
      const saved = this.compatStash.get(owner) ?? new Map();
      for (const [key, value] of saved) if (!unsupported(key)) {
        (owner.compat ??= {})[key] = value;
        saved.delete(key);
      }
      for (const key of Object.keys(owner.compat ?? {})) if (unsupported(key)) {
        saved.set(key, owner.compat[key]);
        delete owner.compat[key];
      }
      if (saved.size) this.compatStash.set(owner, saved);
      else this.compatStash.delete(owner);
      if (owner.compat && !Object.keys(owner.compat).length) delete owner.compat;
    };
    prune(profile);
    if (this.#models(route).some(m => this.compatStash.has(m) || Object.keys(m.compat ?? {}).some(unsupported))) {
      for (const model of this.#models(route, { mutable: true })) prune(model);
      this.#pruneInheritedModels(route);
    }
    this.#pruneEmptyDraft(route);
  }
  #pruneInheritedModels(route) {
    const draft = this.externalDrafts.get(route) ?? this.providers[route];
    const original = this.#storedProfile(route);
    const inherited = this.externalInherited.get(route) ?? this.inheritedProviders[route];
    if (!original?.models && draft?.models && JSON.stringify(draft.models) === JSON.stringify(inherited?.models)) delete draft.models;
  }
  #optionRows(route, profile, { advanced = false, mi } = {}) {
    const model = mi !== undefined;
    const fields = this.#fields(route, model);
    if (!fields && (advanced || this.#namespace(route) !== 'llm-pi-ai')) return [];
    if (model && (!profile.api || (!fields && this.#fields(route)))) return [];
    const draft = model ? profile.models[mi] : this.externalDrafts.get(route) ?? this.providers[route];
    const options = advanced ? [...advancedOptions(fields, profile), ...compatOptions(profile.api, fields)] : CACHE_OPTIONS;
    const rows = [];
    for (const option of options) {
      const { key, label, apis, hint } = option;
      if (model && !key.startsWith('compat.')) continue;
      if (fields && !fields.has(key)) continue;
      if (!fields && key === 'compat.promptCacheKeyMode' && this.app.api.current === false) continue;
      if (apis && profile.api && !apis.includes(profile.api)) continue;
      const path = key.split('.');
      const stored = configAt(draft, path);
      const effective = configAt(profile, path) ?? fields?.get(key)?.meta?.default;
      const format = v => v === true ? '开启' : v === false ? '关闭' : inlineLabel(v);
      const value = stored === undefined ? (effective === undefined ? '继承' : `继承 (${format(effective)})`) : format(stored);
      const note = key.startsWith('compat.') && !advanced && profile.cacheRetention === 'none'
        ? '已关闭缓存，本项不生效' : hint;
      const row = { key: model ? `model.${mi}.${key}` : key, label: model ? `  ${label}` : label, note, value, option, mi, stored };
      if (option.numeric) rows.push({ ...row, kind: 'field' });
      else {
        const schemaValues = fields?.get(key)?.values;
        const values = schemaValues?.length ? option.values.filter(v => schemaValues.includes(v)) : option.values;
        if (values.length) rows.push({ ...row, kind: 'choice', cacheOption: !advanced, cycle: [undefined, ...values] });
      }
    }
    return rows;
  }
  #updateOption(route, item, next) {
    const draft = item.mi === undefined ? this.#draftProfile(route) : this.#models(route, { mutable: true })[item.mi];
    const path = item.option.key.split('.');
    if (next === undefined) unsetConfigAt(draft, path);
    else {
      if (path[0] === 'retryPolicy') {
        const mode = this.#profile(route).retryPolicy?.mode ?? 'normal';
        (draft.retryPolicy ??= {}).mode ??= mode;
      }
      setConfigAt(draft, path, next);
    }
    if (item.mi !== undefined) this.#pruneInheritedModels(route);
    this.#pruneEmptyDraft(route);
  }
  #formRows() {
    const route = this.#route();
    if (route == null) return [];
    const p = this.#profile(route);
    const entry = this.#entry(route);
    const officialDeepSeek = entry?.settingsNs === "llm-deepseek";
    const catalogRoute = entry?.settingsNs === "llm-pi-ai" && entry.declared !== true;
    const ownsIdentity = !officialDeepSeek && !catalogRoute;
    const items = [];
    // Only hand-declared custom routes own their route identity/display name.
    if (this.draftRoute === route) items.push({ kind: "field", key: "route", label: "路由名", value: route });
    if (ownsIdentity) items.push({ kind: "field", key: "displayName", label: "显示名", value: p.displayName ?? "" });
    // the api protocol is a CHOICE in the web UI (a select over the namespace
    // schema's union), so here Tab cycles the options in the form and Enter
    // opens an edit buffer with every candidate shown as an autocomplete hint
    const api = p.api ?? "";
    const fields = this.#fields(route);
    const protocols = this.#protocols(route);
    if (ownsIdentity) {
      items.push({
        kind: "field", key: "api", label: "协议 api", value: api,
        cycle: protocols.includes(api) ? protocols : ["", ...(api ? [api] : []), ...protocols],
        completions: protocols, note: "Tab 切换",
      });
    }
    items.push({ kind: "field", key: "baseURL", label: "baseURL", value: p.baseURL && !safeEndpoint(p.baseURL) ? '（已隐藏特殊地址）' : p.baseURL ?? "", note: officialDeepSeek ? "留空=https://api.deepseek.com" : catalogRoute ? "留空=提供方默认" : undefined });
    if (ownsIdentity) {
      items.push({ kind: "field", key: "reasoning", label: "默认思考强度", value: p.reasoning ?? "", cycle: ["", ...THINKING_LEVELS], completions: THINKING_LEVELS, note: "留空=模型默认 · Tab 切换" });
      items.push({ kind: "field", key: "defaultContextWindow", label: "默认上下文", value: p.defaultContextWindow ?? "", numeric: true });
      items.push({ kind: "field", key: "defaultMaxTokens", label: "默认最大输出", value: p.defaultMaxTokens ?? "", numeric: true });
      // route-level input fallback: only the modalities the pi-ai adapter schema accepts.
      for (const modality of INPUT_MODALITIES) {
        items.push({ kind: "choice", key: `defaultInput.${modality}`, label: `默认输入 ${modality}`, value: (p.defaultInput ?? DEFAULT_INPUT_MODALITIES).includes(modality) ? "✓" : "·" });
      }
      if (api === "openai-completions") {
        items.push(...this.#thinkingRows(fields, p));
      }
    }
    items.push(...this.#optionRows(route, p));
    // the api key: web-synced handling — the stored value is NEVER shown
    // (credentials.describe is structurally value-free), only its status dot;
    // Enter opens a masked, always-empty editor. The typed value remains a
    // write-only draft until save persists it through credentials.set.
    const keyRef = this.#keyRef(route);
    items.push({ kind: "key", key: "apiKeyEnv", label: "API 密钥", ref: keyRef, pending: this.pendingProbeKeys.has(route), action: () => this.#editKey(route, keyRef) });
    if (this.writable && this.keyStatus?.[keyRef]?.configured && this.keyStatus[keyRef].writable === true) items.push({ kind: "button", label: "清除 API 密钥…", action: () => this.#clearKey(route, keyRef) });
    // models are NOT flat here: one 模型管理 entry summarizing the first
    // five, which opens its own sub-buffer (scan on top, model form below)
    const models = p.models ?? [];
    const names = models.slice(0, 5).map((m) => inlineLabel(m.id || "（未命名）")).join(" · ");
    const inheritedCatalog = models.length === 0 && (officialDeepSeek || catalogRoute);
    items.push({ kind: "button", label: "模型管理", sub: inheritedCatalog ? "使用 Host 内置模型目录" : names + (models.length > 5 ? " · …" : ""), action: () => this.#openModels() });
    const advanced = this.#optionRows(route, p, { advanced: true });
    const headers = fields?.get('headers')?.type === 'dict';
    if (advanced.length || headers) {
      const open = this.expandedProvider === route;
      items.push({ kind: 'button', label: `${open ? '▾' : '▸'} 高级设置`, action: () => {
        this.expandedProvider = open ? null : route;
        this.#rebuild();
      } });
      if (open) {
        if (headers) items.push({ kind: 'button', key: 'headers', label: `公开请求头 (${publicHeaders(p.headers).length}) · 仅写入…`, action: () => this.#editHeader(route) });
        items.push(...advanced);
      }
    }
    items.push({ kind: 'button', label: '本地校验（不联网）', action: () => {
      const issue = this.#issue(route);
      this.app.toast(issue ? `校验失败: ${issue}` : '本地校验通过，最终以 Host 保存结果为准');
    } });
    items.push({ kind: "button", label: "💾 保存配置", action: () => this.#save() });
    if (ownsIdentity && this.#namespace(route) === 'llm-pi-ai' && !this.draftRoute) {
      items.push({ kind: 'button', label: '复制为自定义供应商（不含凭据和请求头）', action: () => this.#copy(route) });
    }
    const externalUserConfig = !officialDeepSeek && this.externalUserConfigured.has(route);
    if (externalUserConfig) {
      items.push({ kind: "button", label: "🗑 取消配置提供方", action: () => this.#unconfigureExternalProvider() });
    } else if (!officialDeepSeek && Object.hasOwn(this.providers, route) && !Object.hasOwn(this.baseProviders, route)) {
      items.push({ kind: "button", label: catalogRoute ? "🗑 取消配置提供方" : "🗑 删除供应商", action: () => this.#deleteProvider() });
    }
    return items;
  }
  #thinkingRows(fields, profile, mi) {
    const rows = [], prefix = mi === undefined ? '' : `model.${mi}.`, indent = mi === undefined ? '' : '  ';
    for (const name of ['thinkingFormat', 'supportsReasoningEffort']) {
      const key = `compat.${name}`;
      if (fields && !fields.has(key)) continue;
      const formats = fields?.get(key)?.values;
      const boolean = name === 'supportsReasoningEffort';
      const completions = boolean ? ['true', 'false'] : formats?.length ? formats : THINKING_FORMATS;
      rows.push({ kind: 'field', key: prefix + key, label: indent + key, value: String(profile.compat?.[name] ?? ''), completions, note: boolean ? '可选 · true/false' : '可选 · Tab 补全' });
    }
    return rows;
  }
  /** The 模型管理 sub-buffer: scan first, then the model-info form rows. */
  #subItems() {
    const route = this.#route();
    if (route == null) return [];
    const p = this.#profile(route);
    const entry = this.#entry(route);
    const officialDeepSeek = entry?.settingsNs === "llm-deepseek";
    const catalogRoute = entry?.settingsNs === "llm-pi-ai" && entry.declared !== true;
    const items = [];
    if (!officialDeepSeek) items.push({ kind: "button", label: "🔄 自动发现可用模型", action: () => this.#scan() });
    if ((officialDeepSeek || catalogRoute) && Object.hasOwn(this.externalDrafts.get(route) ?? this.providers[route] ?? {}, "models")) {
      items.push({ kind: "button", label: "↺ 恢复 Host 内置模型目录", action: () => this.#resetModels() });
    }
    const models = p.models ?? [];
    for (let mi = 0; mi < models.length; mi++) {
      const m = models[mi];
      items.push({ kind: "model", idx: mi, id: m.id ?? "", name: m.name ?? "", ctx: m.contextWindow ?? null, max: m.maxTokens ?? null });
      if (this.modelsSel === mi) {
        items.push({ kind: "field", key: `model.${mi}.id`, label: "  模型 id", value: m.id ?? "" });
        items.push({ kind: "field", key: `model.${mi}.name`, label: "  模型名", value: m.name ?? "" });
        items.push({ kind: "field", key: `model.${mi}.contextWindow`, label: "  上下文窗口", value: m.contextWindow ?? "", numeric: true });
        items.push({ kind: "field", key: `model.${mi}.maxTokens`, label: "  最大输出", value: m.maxTokens ?? "", numeric: true });
        if (!officialDeepSeek && !catalogRoute) {
          const reasoningState = m.reasoningEfforts === undefined ? "继承" : m.reasoningEfforts === false ? "关闭" : "自定义";
          items.push({ kind: "choice", key: `model.${mi}.reasoningMode`, label: "  思考能力", value: reasoningState, cycle: ["继承", "关闭", "自定义"] });
          if (reasoningState === "自定义") {
            for (const level of THINKING_LEVELS) {
              const declared = Object.hasOwn(m.reasoningEfforts, level);
              const value = declared && m.reasoningEfforts[level] === null ? "null" : declared ? m.reasoningEfforts[level] : "";
              items.push({ kind: "field", key: `model.${mi}.reasoning.${level}`, label: `    ${level}`, value, note: level === "off" ? "null 表示关闭" : "至少填写一种非 off 强度" });
            }
          }
          const inputState = m.input === undefined || m.input.length === 0 ? "继承" : "自定义";
          items.push({ kind: "choice", key: `model.${mi}.inputMode`, label: "  输入能力", value: inputState, cycle: ["继承", "自定义"] });
          if (inputState === "自定义") {
            for (const modality of INPUT_MODALITIES) items.push({ kind: "choice", key: `model.${mi}.input.${modality}`, label: `    ${modality}`, value: m.input.includes(modality) ? "✓" : "·", cycle: ["✓", "·"] });
          }
          if (p.api === "openai-completions") {
            items.push(...this.#thinkingRows(this.#fields(route, true), m, mi));
          }
        }
        items.push(...this.#optionRows(route, p, { mi }));
      }
    }
    items.push({ kind: "button", label: "＋ 添加模型", action: () => this.#addModel() });
    items.push({ kind: "button", label: "🗑 删除选中模型", action: () => this.#deleteModel() });
    items.push({ kind: "button", label: "◉ 设为当前会话及后续 Agent 默认模型", action: () => this.#setDefaultModel() });
    return items;
  }
  #openModels() {
    this.sub = { cursor: 0 };
    this.modelsSel = -1;
    this.#rebuild();
    this.app.redraw();
  }
  #rebuild() {
    // left list: the cursor is ALWAYS visible (● on the selected provider),
    // and the row being edited shows ✎ — the mode only changes the color.
    const listLines = [];
    this.providerTitle = '';
    for (let i = 0; i < this.routes.length; i++) {
      const r = this.routes[i];
      const p = this.#profile(r);
      const entry = this.#entry(r);
      const cur = i === this.sel;
      const editing = cur && this.mode === "form";
      const name = inlineLabel(p.displayName || entry?.displayName || r);
      if (cur) this.providerTitle = name;
      listLines.push([{
        t: ` ${cur ? "●" : " "} ${truncate(name, 18)}${editing ? " ✎" : ""}`,
        fg: cur ? (editing ? T.ACCENT : T.SELFG) : T.TXT, bold: cur,
      }]);
    }
    const addCur = this.sel === this.routes.length;
    listLines.push([{ t: ` ${addCur ? "●" : " "} ＋ 添加供应商`, fg: addCur && !this.addMode ? T.SELFG : T.ACCENT, bold: true }]);
    this.listView.setLines(listLines);
    this.listView.scrollY = Math.max(0, Math.min(this.listView.maxScroll(), this.sel < this.listView.scrollY ? this.sel : this.sel >= this.listView.scrollY + this.listView.h ? this.sel - this.listView.h + 1 : this.listView.scrollY));

    // Keep a target beside every rendered row. Titles, previews and help text
    // deliberately map to null, so extra visual rows cannot shift mouse clicks
    // onto the following form action.
    const route = this.#route();
    const formLines = [];
    this.formClickMap = [];
    this.formHighlight = null;
    const pushForm = (line, target = null) => {
      formLines.push(line);
      this.formClickMap.push(target);
    };
    for (const [ref, task] of this.pendingCredentialCleanups) {
      pushForm([{
        t: truncate(`  ⚠ ${ref} 待清理 (${inlineLabel(task.error)}) · [c 处理]`, Math.max(20, this.formView.w - 4)),
        fg: K.WARN, bold: true,
      }], { type: "cleanup", ref });
    }
    if (this.addMode) {
      const selectedAdd = this.addItems[this.addCursor];
      pushForm([{ t: "  添加提供方 — Host 可用目录", fg: K.ACCENT, bold: true }]);
      pushForm([{ t: "  ↑/↓ 或 j/k 循环选择 · Enter 添加 · Esc 返回", fg: K.FAINT }]);
      // Fixed preview: selection changes never require opening a provider just
      // to learn whether it is official, catalog-backed, or fully custom.
      if (selectedAdd?.custom) {
        pushForm([{ t: "  预览  自定义提供方", fg: K.ACCENT, bold: true }]);
        pushForm([{ t: "        手动填写路由、协议、baseURL 与至少一个模型", fg: K.TXT }]);
        pushForm([{ t: "        API 密钥写入 <ROUTE>_API_KEY；支持模型发现（协议允许时）", fg: K.DIM }]);
      } else if (selectedAdd?.entry) {
        const entry = selectedAdd.entry;
        const kind = entry.settingsNs === "llm-deepseek" ? "官方适配器" : entry.declared === true ? "已声明提供方" : "Host 内置目录";
        const address = `${entry.settingsNs}${entry.settingsPath.length ? ` · ${entry.settingsPath.join(".")}` : " · 根配置"}`;
        pushForm([{ t: `  预览  ${truncate(inlineLabel(entry.displayName || entry.provider), 32)}  [${kind}]`, fg: entry.settingsNs === "llm-deepseek" ? K.OK : K.ACCENT, bold: true }]);
        pushForm([{ t: `        路由 ${truncate(inlineLabel(entry.provider), 30)} · ${entry.active ? "当前已激活" : "添加后激活"}`, fg: K.TXT }]);
        pushForm([{ t: `        ${truncate(address, Math.max(20, this.formView.w - 10))}`, fg: K.DIM }]);
        const resolvedProfile = isRecord(configAt(this.namespaceViews.get(entry.settingsNs)?.value, entry.settingsPath)) ? configAt(this.namespaceViews.get(entry.settingsNs)?.value, entry.settingsPath) : {};
        const credentialRef = typeof resolvedProfile.apiKeyEnv === "string" && resolvedProfile.apiKeyEnv ? resolvedProfile.apiKeyEnv : deriveKeyRef(entry.provider);
        pushForm([{ t: `        模型/协议/默认端点由 Host 提供 · 密钥 ${credentialRef}`, fg: K.FAINT }]);
      }
      pushForm([{ t: "" }]);
      for (let i = 0; i < this.addItems.length; i++) {
        const item = this.addItems[i], cur = i === this.addCursor;
        const meta = item.custom ? "手动填写端点/协议/模型" : item.entry.settingsNs === "llm-deepseek" ? "官方" : "内置目录";
        if (cur) this.formHighlight = formLines.length;
        pushForm([{ t: `  ${cur ? "▸" : " "} ${truncate(inlineLabel(item.label), 30)}  [${meta}]`, fg: cur ? T.SELFG : item.custom ? K.ACCENT : T.TXT, bold: cur }], { type: "add", index: i });
      }
      this.formItems = [];
    } else if (route == null) {
      pushForm([{ t: "  左侧 ↑/↓ 选择供应商,Enter 打开编辑", fg: K.FAINT }]);
      pushForm([{ t: "  “＋ 添加供应商”先显示 Host 官方/内置目录，末项为自定义提供方", fg: K.FAINT }]);
      pushForm([{ t: "  高级设置按 Host 支持显示传输、重试、图片和兼容选项", fg: K.FAINT }]);
      pushForm([{ t: "  Esc 退出供应商配置", fg: K.FAINT }]);
      this.formItems = [];
    } else if (this.scanMode) {
      pushForm([{ t: `  扫描 ${truncate(inlineLabel(route), 44)} — 空格勾选,Enter 添加,↑/↓ 移动`, fg: K.ACCENT, bold: true }]);
      if (this.scanning) pushForm([{ t: "  扫描中…", fg: K.WARN }]);
      for (let i = 0; i < this.scanItems.length; i++) {
        const m = this.scanItems[i];
        const on = this.scanSel.has(m.id);
        const cur = i === this.scanCursor;
        if (cur) this.formHighlight = formLines.length;
        pushForm([{ t: `  ${cur ? "▸" : " "} [${on ? "x" : " "}] ${truncate(inlineLabel(m.id), this.formView.w - 10)}`, fg: cur ? T.SELFG : on ? K.OK : K.DIM }], { type: "scan", index: i });
      }
      pushForm([{ t: "  Enter 添加选中 · Esc 取消扫描", fg: K.FAINT }]);
      this.formItems = [];
    } else {
      const isSub = this.sub != null;
      const items = isSub ? this.#subItems() : this.#formRows();
      if (isSub) this.subItems = items;
      else this.formItems = items;
      const w = Math.max(30, this.formView.w - 4);
      const cursor = Math.max(0, Math.min(items.length - 1, isSub ? this.sub.cursor : this.formIdx));
      if (isSub) this.sub.cursor = cursor;
      else this.formIdx = cursor;
      if (isSub) pushForm([{ t: `  模型管理 — ${truncate(inlineLabel(this.#profile(route).displayName || route), 30)}  (Esc 返回)`, fg: K.ACCENT, bold: true }]);
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const cur = (isSub || this.mode === 'form') && i === cursor;
        let t;
        if (it.kind === "field" || it.kind === "choice") {
          const v = it.value === "" || it.value == null ? "（空）" : inlineLabel(it.value);
          t = ` ${cur ? "▸" : " "} ${it.label}: ${truncate(v, w - strWidth(it.label) - 6)}${it.note ? `  [${it.note}]` : ""}`;
        } else if (it.kind === "notice") {
          t = `   ${it.label}: ${truncate(inlineLabel(it.value), w - strWidth(it.label) - 6)}`;
        } else if (it.kind === "key") {
          // status dot + reference, NEVER the value (web-synced posture)
          const st = this.keyStatus?.[it.ref];
          const status = it.pending ? "◐ 待保存" : st?.configured ? "● 已配置" : "○ 未配置";
          const ro = st && st.writable === false ? " [只读]" : "";
          t = ` ${cur ? "▸" : " "} ${it.label}: ${status}${ro} (${it.ref})`;
        } else if (it.kind === "model") {
          const extras = [it.ctx != null ? `ctx ${it.ctx}` : "", it.max != null ? `max ${it.max}` : ""].filter(Boolean).join(" ");
          t = ` ${cur ? "▸" : " "} 模型 ${truncate(inlineLabel(it.id || "（未命名）"), 24)}  ${truncate(inlineLabel(it.name || ""), 20)}  ${truncate(extras, 24)}`;
        } else {
          t = ` ${cur ? "▸" : " "} ${it.label}`;
        }
        if (cur) this.formHighlight = formLines.length;
        pushForm([{ t: truncate(t, w), fg: cur ? T.SELFG : T.TXT }], { type: "item", index: i, sub: isSub });
        // the 模型管理 preview: an indented, non-focusable summary line
        if (!isSub && it.kind === "button" && it.sub) {
          pushForm([{ t: `       ${truncate(it.sub, w - 8)}`, fg: K.DIM }]);
        }
      }
      pushForm([{ t: isSub
        ? "  ↑/↓ 移动 · Enter 编辑或执行 · Esc 返回供应商"
        : "  ↑/↓ 移动 · → 进入选项 · ← 返回列表 · Enter 编辑或执行 · Tab 切换选项 · Esc 返回列表", fg: K.FAINT }]);
    }
    if (!this.writable) pushForm([{ t: "  模型配置只读 · 可浏览、发现模型和切换当前会话模型", fg: K.WARN }]);
    this.formView.setLines(formLines);
    const cursorLine = this.formHighlight;
    if (cursorLine == null) this.formView.scrollY = 0;
    else if (cursorLine < this.formView.scrollY) this.formView.scrollY = cursorLine;
    else if (cursorLine >= this.formView.scrollY + this.formView.h) this.formView.scrollY = cursorLine - this.formView.h + 1;
    this.formView.scrollY = Math.max(0, Math.min(this.formView.scrollY, this.formView.maxScroll()));
  }
  render(screen) {
    // Paint surfaces before glyphs. ScrollView's transparent text preserves
    // the same background under labels, wide characters and trailing space.
    const { listView: list, formView: form } = this;
    const bottom = this.y + this.h - 1;
    const right = this.x + this.w - 1;
    const mid = form.x - 1;
    screen.fillRect(this.x, this.y, mid - 1, bottom, ' ', { bg: T.BG2 });
    if (mid > right) return;
    screen.vline(mid, this.y, bottom, '│', { fg: T.BORDER, bg: T.BG2 });
    screen.fillRect(form.x, this.y, right, bottom, ' ', { bg: T.BG });
    const editing = this.mode === 'form' || this.addMode;
    screen.text(list.x, this.y, truncate(' 模型供应商', list.w), { fg: editing ? T.DIM : T.ACCENT, attrs: 1 });
    if (form.x > right || this.h < 2) return;
    const title = this.addMode ? '添加供应商' : `${this.#dirty() ? '● 待保存 · ' : ''}供应商配置${this.providerTitle ? ` · ${this.providerTitle}` : ''}`;
    screen.text(form.x, this.y, truncate(`  ${title}`, form.w), { fg: editing ? T.ACCENT : T.DIM, attrs: 1 });
    const highlight = (view, line, bg) => {
      if (line == null || line < view.scrollY || line >= view.scrollY + view.h) return;
      screen.hline(view.x, view.x + view.w - 1, view.y + line - view.scrollY, ' ', { bg });
    };
    if (list.lines.length) highlight(list, this.sel, editing ? T.PANEL : T.SELBG);
    highlight(form, this.formHighlight, T.MENUSEL);
    list.render(screen);
    form.render(screen);
  }
  #startEdit(label, value, commit, completions) {
    // a REAL standalone edit buffer in the middle of the window: own caret,
    // isolated from NORMAL/INSERT routing, paste supported
    const popup = new EditPopup(this.app, {
      title: `编辑 ${label}`,
      value,
      completions,
      onCommit: (text) => { commit(text); this.#rebuild(); this.app.redraw(); },
    });
    this.app.overlay = popup;
    this.app.focus(popup.input);
    this.app.redraw();
  }
  /** The web's apiKey judgement, mirrored: empty is fine (keep), whitespace-only
   *  and `NAME=value` / quoted forms fail, and the charset is printable ASCII. */
  #keyFailure(draft) {
    if (draft.length === 0) return null;
    const value = draft.trim();
    if (value.length === 0) return "密钥不能只是空白";
    if (/^[A-Z][A-Z0-9_]*=[^=]/.test(value)) return "密钥不能是 NAME=value 形式的环境变量行";
    if ((value[0] === '"' || value[0] === "'" || value[0] === "`") && value.length > 1 && value.endsWith(value[0])) return "密钥不要带引号";
    if (!/^[\x21-\x7E]+$/.test(value)) return "密钥只能包含可打印 ASCII 字符";
    return null;
  }
  /** Edit the API key value the web-synced way: a masked, always-empty editor.
   *  The stored value is never read back; a non-empty commit stays write-only
   *  until #save persists it, while an empty commit keeps the existing key. */
  #clearKey(route, ref) {
    const users = this.routes.filter((candidate) => this.#keyRef(candidate) === ref);
    const others = users.filter((candidate) => candidate !== route);
    const pending = users.filter((candidate) => this.pendingProbeKeys.has(candidate));
    const lines = [
      [{ t: ` ${inlineLabel(ref)} 是凭据存储中的全局引用。`, fg: K.WARN }],
      ...(others.length > 0 ? [[{ t: ` 其他引用者: ${truncate(others.map(inlineLabel).join("、"), 52)}`, fg: K.WARN }]] : []),
      ...(ref !== deriveKeyRef(route) ? [[{ t: " 这是自定义引用，可能还被面板外配置使用。", fg: K.WARN }]] : []),
      ...(pending.length > 0 ? [[{ t: ` ${pending.length} 个待保存密钥草稿也会取消。`, fg: K.TXT }]] : []),
      [{ t: " 清除后，所有引用者将立即失去此密钥。", fg: K.TXT }],
    ];
    const w = Math.max(32, Math.min(64, this.app.screen.w - 4));
    const h = Math.min(lines.length + 4, this.app.screen.h);
    const confirm = new Popup({
      x: Math.max(0, Math.floor((this.app.screen.w - w) / 2)),
      y: Math.max(0, Math.floor((this.app.screen.h - h) / 2)),
      w, h, title: "全局清除 API 密钥", lines,
      buttons: [{ label: "取消", action: "cancel" }, { label: "全局清除", action: "clear" }],
      onAction: async (btn) => {
        this.app.closeOverlay();
        if (btn.action !== "clear") { this.app.redraw(); return; }
        try {
          await this.app.api.call("credentials.unset", { ref });
          for (const candidate of users) this.pendingProbeKeys.delete(candidate);
          this.app.toast(`已全局清除 ${ref}`);
          await this.#refreshKeys();
          this.#rebuild();
        } catch (e) { this.app.toast(`清除密钥失败: ${e.message}`); }
        this.app.redraw();
      },
    });
    this.app.overlay = confirm; this.app.redraw();
  }
  #editKey(route, ref) {
    if (!KEY_REF_OK.test(ref)) {
      this.app.toast(`路由名 "${route}" 无法派生合法的密钥引用名,请先把路由名改成字母数字(如 my-gateway)`);
      return;
    }
    const st = this.keyStatus?.[ref];
    if (st?.writable === false) { this.app.toast(`${ref} 为只读凭据`); return; }
    const popup = new EditPopup(this.app, {
      title: `设置 API 密钥 — ${ref}`,
      value: "",
      masked: true,
      statusHint: st?.configured ? "已有密钥 · 留空保持原值不变,输入新值则覆盖" : "尚未配置密钥 · 输入新值保存",
      placeholder: "输入新密钥…（留空=保持原值,Enter 确定,Esc 取消）",
      onCommit: async (text) => {
        const failure = this.#keyFailure(text);
        if (failure) { this.app.toast(failure); this.#rebuild(); this.app.redraw(); return; }
        const v = text.trim();
        if (v === "") { this.app.toast("未输入新密钥,保持原值不变"); this.#rebuild(); this.app.redraw(); return; }
        // Like the web editor, keep the typed value only in this write-only
        // draft. #save persists settings first, then writes the credential.
        this.pendingProbeKeys.set(route, v);
        if (!this.#profile(route)?.apiKeyEnv) this.#draftProfile(route).apiKeyEnv = ref;
        this.app.toast(`密钥待保存到 ${ref} · 可先用于自动发现`);
        this.#rebuild();
        this.app.redraw();
      },
    });
    this.app.overlay = popup;
    this.app.focus(popup.input);
    this.app.redraw();
  }
  #openAddProvider() {
    if (!this.writable) { this.app.toast("模型配置为只读"); return; }
    const configured = new Set(this.routes);
    const entries = this.directory.filter((entry) => entry.settingsNs && !configured.has(entry.provider));
    this.addItems = [
      ...entries.map((entry) => ({ entry, label: entry.displayName || entry.provider })),
      { custom: true, label: "自定义提供方" },
    ];
    this.addCursor = 0;
    this.addMode = true;
    this.mode = "list";
    this.#rebuild();
    this.app.redraw();
  }
  #editHeader(route) {
    const popup = new EditPopup(this.app, {
      title: '公开请求头（明文保存，禁止凭据）', masked: true, value: '',
      statusHint: 'X-Title / HTTP-Referer / X-OpenRouter-Title / OpenAI-Organization / OpenAI-Project / Anthropic-Beta / OpenAI-Beta',
      placeholder: '例如 X-Title: Client · 只填 X-Title: 恢复继承',
      onCommit: text => {
        if (!text) return;
        let header;
        try { header = parseHeader(text); } catch (e) { this.app.toast(e.message); return; }
        const draft = this.#draftProfile(route);
        const name = publicHeaders(this.#profile(route).headers).find(k => k.toLowerCase() === header.key) ?? header.key;
        if (header.value) (draft.headers ??= {})[name] = header.value;
        else unsetConfigAt(draft, ['headers', name]);
        this.#pruneEmptyDraft(route);
        this.app.toast(`${name} 已更新，请保存配置`);
        this.#rebuild(); this.app.redraw();
      },
    });
    this.app.overlay = popup; this.app.focus(popup.input);
  }
  #issue(route) {
    const profile = this.#profile(route);
    const declared = this.#entry(route)?.declared === true || this.draftRoute === route;
    if (!route.trim()) return '供应商路由名不能为空';
    if (this.draftRoute === route && !ROUTE_PATTERN.test(route)) return '新供应商路由名格式无效';
    if (profile.displayName !== undefined && !String(profile.displayName).trim()) return '显示名不能为空';
    if (profile.baseURL !== undefined && !String(profile.baseURL).trim()) return 'baseURL 不能为空';
    const stored = this.#storedProfile(route);
    if (profile.baseURL && profile.baseURL !== stored?.baseURL && !safeEndpoint(profile.baseURL)) return '地址需使用不含凭据、参数或片段的 HTTP(S) URL';
    if (profile.apiKeyEnv !== undefined && !KEY_REF_OK.test(profile.apiKeyEnv)) return '密钥引用无效';
    if (profile.api && !this.#protocols(route).includes(profile.api) && this.#fields(route)?.get('api')?.values.length) return 'Host 不支持此协议';
    if (declared && !profile.api) return '自定义提供方必须选择 API 协议';
    if (declared && !String(profile.baseURL ?? '').trim()) return '自定义提供方必须填写 baseURL';
    if (declared && !profile.models?.length) return '自定义提供方至少需要一个模型';
    for (const model of profile.models ?? []) {
      if (!String(model.id ?? '').trim()) return '有未填写 id 的模型';
      if (model.reasoningEfforts) {
        const levels = Object.entries(model.reasoningEfforts).filter(([level]) => level !== 'off');
        if (levels.some(([, wire]) => typeof wire !== 'string' || wire.length === 0)) return '非 off 思考强度必须填写 wire 值';
        if (!levels.length) return '自定义思考能力至少需要一种非 off 强度';
      }
    }
    return providerIssue(profile, this.#fields(route));
  }
  #copy(route) {
    if (this.#dirty()) { this.app.toast('请先保存或放弃当前修改'); return; }
    const p = this.#profile(route);
    // Copy only known public capabilities. Do not carry the endpoint, headers,
    // credential references, plugin-specific metadata or arbitrary templates.
    const copy = {};
    for (const key of ['api', 'defaultInput', 'reasoning', 'defaultContextWindow', 'defaultMaxTokens', 'cacheRetention', 'transport', 'timeoutMs', 'websocketConnectTimeoutMs', 'streamIdleTimeoutMs', 'maxRequestImages', 'maxRequestImageBytes', 'imageOffloadCountQuantum', 'requestImageBudgetCount', 'requestImagePixelBudget', 'requestImageMaxDimension', 'requestImageMaxBytes']) {
      if (p[key] != null) copy[key] = p[key];
    }
    const capabilities = owner => Object.fromEntries(Object.entries(owner.compat ?? {}).filter(([key, value]) => typeof value === 'boolean' || ['thinkingFormat', 'promptCacheKeyMode', 'cacheControlFormat'].includes(key)));
    if (p.compat) copy.compat = capabilities(p);
    copy.models = (p.models ?? []).map(({ id, name, contextWindow, maxTokens, input, reasoningEfforts, compat }) => ({ id, name, contextWindow, maxTokens, input, reasoningEfforts, ...(compat ? { compat: capabilities({ compat }) } : {}) }));
    this.#addCustomProvider(cloneConfig(copy));
    this.app.toast('已复制模型与能力，请填写新地址和密钥');
  }
  #addCustomProvider(template = {}) {
    let name = "new-provider", i = 2;
    while (this.routes.includes(name) || this.#entry(name) || this.#cleanupRouteReserved(name) || this.pendingCredentialCleanups.has(deriveKeyRef(name))) name = `new-provider-${i++}`;
    this.providers[name] = { api: this.#protocols(name)[0], defaultInput: [...DEFAULT_INPUT_MODALITIES], models: [], ...template };
    this.configuredDirectory.add(name);
    this.draftRoute = name;
    this.addMode = false;
    this.#syncRoutes();
    this.sel = this.routes.indexOf(name);
    this.mode = "form";
    this.formIdx = 0;
    this.sub = null;
    this.modelsSel = -1;
    this.#rebuild();
    this.app.redraw();
  }
  #addDirectoryProvider(entry) {
    if (!entry || !this.namespaceViews.has(entry.settingsNs)) {
      this.app.toast("该提供方的设置 namespace 当前不可用");
      return;
    }
    this.configuredDirectory.add(entry.provider);
    if (entry.settingsNs === "llm-pi-ai") {
      this.providers[entry.provider] ??= {};
      this.inheritedProviders[entry.provider] = {};
      this.materializeRoutes.add(entry.provider);
    } else {
      const view = this.namespaceViews.get(entry.settingsNs);
      const stored = configAt(view?.user, entry.settingsPath);
      this.externalDrafts.set(entry.provider, cloneConfig(stored ?? {}));
      if (stored !== undefined && entry.settingsPath.length > 0) this.externalUserConfigured.add(entry.provider);
      this.externalInherited.set(entry.provider, mergeConfig(withoutOwned(configAt(view?.value, entry.settingsPath), stored), configAt(view?.base, entry.settingsPath)));
      this.externalSnapshots.set(entry.provider, JSON.stringify(this.externalDrafts.get(entry.provider)));
      this.externalHostSnapshots.set(entry.provider, JSON.stringify(this.externalDrafts.get(entry.provider)));
    }
    this.addMode = false;
    this.#syncRoutes();
    this.sel = this.routes.indexOf(entry.provider);
    this.mode = "form";
    this.formIdx = 0;
    this.modelsSel = -1;
    this.sub = null;
    this.#rebuild();
    this.app.redraw();
  }
  #activateAddItem() {
    const item = this.addItems[this.addCursor];
    if (!item) return;
    if (item.custom) this.#addCustomProvider();
    else this.#addDirectoryProvider(item.entry);
  }
  #activateItem() {
    if (this.mode === "list") {
      if (this.sel === this.routes.length) { this.#openAddProvider(); return; }
      this.addMode = false;
      this.mode = "form";
      this.formIdx = 0;
      this.modelsSel = -1;
      this.#rebuild();
      this.app.redraw();
      return;
    }
    // form (or the 模型管理 sub-buffer — same item kinds, different source)
    const items = this.sub != null ? this.subItems : this.formItems;
    const idx = this.sub != null ? this.sub.cursor : this.formIdx;
    const it = items[idx];
    if (!it) return;
    const route = this.#route();
    const effective = this.#profile(route);
    const settingsMutation = it.kind === "field" || it.kind === "choice" || it.kind === "key"
      || (it.kind === "button" && /保存配置|删除供应商|取消配置提供方|添加模型|删除选中模型|恢复 Host 内置模型目录|清除 API 密钥|复制为自定义|公开请求头/.test(it.label));
    if (!this.writable && settingsMutation) { this.app.toast("模型配置为只读"); return; }
    if (it.kind === "field") {
      if (it.option) {
        this.#startEdit(it.label, it.stored ?? '', text => {
          let value;
          try { value = optionNumber(text, it.option); } catch (e) { this.app.toast(e.message); return; }
          if (value !== it.stored) this.#updateOption(route, it, value);
        });
        return;
      }
      // Enter always opens the standalone edit buffer; Tab (handled in onKey)
      // cycles a field that declares cycle options, and the buffer itself
      // offers every completion as an autocomplete hint
      this.#startEdit(it.label, it.value, (text) => {
        if (it.key === "api" && text.trim() && !this.#protocols(route).includes(text.trim())) { this.app.toast('此协议不受支持'); return; }
        if (it.key === 'baseURL' && text.trim() && text.trim() !== it.value && !safeEndpoint(text.trim())) { this.app.toast('请输入不带凭据、参数或片段的 HTTP(S) 地址'); return; }
        if (it.key === "reasoning" && text.trim() && !THINKING_LEVELS.includes(text.trim())) { this.app.toast(`思考强度 ${text.trim()} 不受支持`); return; }
        if (it.numeric) {
          const candidate = text.trim() === "" ? undefined : Number(text);
          if (candidate !== undefined && (!Number.isInteger(candidate) || candidate <= 0)) { this.app.toast("请输入正整数"); return; }
        }
        if (it.key !== "route" && text.trim() === String(it.value ?? "").trim()) return;
        const p = this.#draftProfile(route);
        if (it.key === "route") {
          const t = text.trim();
          if (!ROUTE_PATTERN.test(t)) { this.app.toast("路由名须以小写字母开头，只能包含小写字母、数字和单连字符"); return; }
          if (t !== route && (this.routes.includes(t) || this.#entry(t))) { this.app.toast(`路由 ${t} 已存在`); return; }
          if (t !== route && (this.#cleanupRouteReserved(t) || this.pendingCredentialCleanups.has(deriveKeyRef(t)))) {
            this.app.toast(`路由 ${t} 的托管密钥仍待处理，请先完成清理`);
            return;
          }
          if (t !== route) {
            const profile = this.providers[route];
            const oldDerivedRef = deriveKeyRef(route);
            this.providers[t] = profile;
            delete this.providers[route];
            if (profile.apiKeyEnv === oldDerivedRef) profile.apiKeyEnv = deriveKeyRef(t);
            if (this.pendingProbeKeys.has(route)) {
              this.pendingProbeKeys.set(t, this.pendingProbeKeys.get(route));
              this.pendingProbeKeys.delete(route);
            }
            this.draftRoute = t;
            this.#syncRoutes();
            this.sel = this.routes.indexOf(t);
          }
        } else if (it.numeric) {
          const n = text.trim() === "" ? undefined : Number(text);
          if (it.key.startsWith("model.")) {
            const [, mi, field] = it.key.split(".");
            const model = this.#models(route, { mutable: true })[Number(mi)];
            if (n === undefined) delete model[field];
            else model[field] = n;
          } else if (n === undefined) delete p[it.key];
          else p[it.key] = n;
        } else if (it.key.startsWith("model.")) {
          const [, mi, field, detail] = it.key.split(".");
          const model = this.#models(route, { mutable: true })[Number(mi)];
          if (field === "reasoning") {
            if (!model.reasoningEfforts || model.reasoningEfforts === false) model.reasoningEfforts = {};
            const value = text.trim();
            if (!value) delete model.reasoningEfforts[detail];
            else if (value === "null") {
              if (detail !== "off") { this.app.toast("只有 off 强度可以使用 null"); return; }
              model.reasoningEfforts[detail] = null;
            } else model.reasoningEfforts[detail] = value;
          } else if (field === "compat") {
            model.compat ??= {};
            const value = text.trim();
            if (!value) delete model.compat[detail];
            else if (detail === "supportsReasoningEffort") {
              if (value !== "true" && value !== "false") { this.app.toast("请输入 true 或 false,或留空删除"); return; }
              model.compat[detail] = value === "true";
            } else {
              if (!it.completions.includes(value)) { this.app.toast("请选择有效的 thinkingFormat"); return; }
              model.compat[detail] = value;
            }
            if (Object.keys(model.compat).length === 0) delete model.compat;
          } else {
            const value = text.trim();
            if (!value && field !== "id") delete model[field];
            else model[field] = value;
          }
        } else if (it.key.startsWith("compat.")) {
          const field = it.key.slice("compat.".length);
          p.compat ??= {};
          const value = text.trim();
          if (!value) delete p.compat[field];
          else if (field === "supportsReasoningEffort") {
            if (value !== "true" && value !== "false") { this.app.toast("请输入 true 或 false,或留空删除"); return; }
            p.compat[field] = value === "true";
          } else {
            if (!it.completions.includes(value)) { this.app.toast("请选择有效的 thinkingFormat"); return; }
            p.compat[field] = value;
          }
          if (Object.keys(p.compat).length === 0) delete p.compat;
        } else {
          const value = text.trim();
          if (!value) delete p[it.key];
          else p[it.key] = value;
          if (it.key === "api") this.#stripCompat(route);
        }
        this.#pruneEmptyDraft(route);
      }, it.completions);
      return;
    }
    if (it.kind === "choice") {
      if (it.option) {
        const next = it.cycle[(it.cycle.indexOf(it.stored) + 1) % it.cycle.length];
        if (it.key === 'retryPolicy.mode' && next === undefined) {
          this.#confirmDelete('恢复继承将清除本层重试次数与退避策略，继续？', () => {
            delete this.#draftProfile(route).retryPolicy;
            this.#pruneEmptyDraft(route);
            this.#rebuild(); this.app.redraw();
          });
          return;
        }
        this.#updateOption(route, it, next);
      } else if (it.key.startsWith("defaultInput.")) {
        const modality = it.key.slice("defaultInput.".length);
        const set = new Set(effective.defaultInput ?? DEFAULT_INPUT_MODALITIES);
        if (set.has(modality)) {
          if (set.size === 1) { this.app.toast("defaultInput 至少需要一种模态"); return; }
          set.delete(modality);
        } else set.add(modality);
        this.#draftProfile(route).defaultInput = INPUT_MODALITIES.filter((item) => set.has(item));
      } else if (it.key.startsWith("model.")) {
        const [, mi, field, detail] = it.key.split(".");
        if (field === "input") {
          const current = this.#models(route)[Number(mi)];
          if (current.input?.includes(detail) && current.input.length === 1) { this.app.toast("模型输入能力至少需要一种模态"); return; }
        }
        const model = this.#models(route, { mutable: true })[Number(mi)];
        if (field === "reasoningMode") {
          const next = it.value === "继承" ? "关闭" : it.value === "关闭" ? "自定义" : "继承";
          if (next === "继承") delete model.reasoningEfforts;
          else if (next === "关闭") model.reasoningEfforts = false;
          else model.reasoningEfforts = { medium: "medium" };
        } else if (field === "inputMode") {
          if (it.value === "继承") model.input = [...DEFAULT_INPUT_MODALITIES];
          else delete model.input;
        } else if (field === "input") {
          const set = new Set(model.input);
          if (set.has(detail)) set.delete(detail);
          else set.add(detail);
          model.input = INPUT_MODALITIES.filter((item) => set.has(item));
        }
      }
      this.#rebuild(); this.app.redraw(); return;
    }
    if (it.kind === "model") {
      this.modelsSel = this.modelsSel === it.idx ? -1 : it.idx;
      this.#rebuild();
      this.app.redraw();
      return;
    }
    if (it.kind === "button" || it.kind === "key") {
      it.action();
      this.app.redraw();
      return;
    }
  }
  #resetModels() {
    const route = this.#route();
    if (!route) return;
    if (!this.writable) { this.app.toast("模型配置为只读"); return; }
    const profile = this.#draftProfile(route);
    delete profile.models;
    this.modelsSel = -1;
    this.app.toast("已恢复 Host 内置模型目录（保存后生效）");
    this.#rebuild();
    this.app.redraw();
  }
  #addModel() {
    const route = this.#route();
    if (!route) return;
    const models = this.#models(route, { mutable: true });
    models.push({ id: "" });
    this.modelsSel = models.length - 1;
    this.#rebuild();
    this.app.redraw();
  }
  #deleteModel() {
    const route = this.#route();
    if (!route || this.modelsSel < 0) { this.app.toast("先选中一个模型"); return; }
    const model = this.#models(route)[this.modelsSel];
    this.#confirmDelete(`删除模型 ${model?.name || model?.id || "（未命名）"}？`, () => {
      this.#models(route, { mutable: true }).splice(this.modelsSel, 1);
      this.modelsSel = -1;
      this.#rebuild(); this.app.redraw();
    });
  }
  async #setDefaultModel() {
    const route = this.#route();
    if (!route) return;
    const m = this.#models(route)[this.modelsSel];
    if (!m?.id) { this.app.toast("先选中一个模型"); return; }
    if (!this.app.currentSession) { this.app.toast("先打开一个会话"); return; }
    try {
      await this.app.api.call("session.selectModel", { sessionId: this.app.currentSession, provider: route, model: m.id });
      if (typeof this.app.updateModel === "function") await this.app.updateModel();
      this.app.toast(`已切换 ${route}/${m.id}，后续 Agent/Subagent 默认使用此模型`);
    } catch (e) { this.app.toast(`切换失败: ${e.message}`); }
  }
  async #save({ savePendingKeys = true, confirmedStrip = false } = {}) {
    if (!this.writable) { this.app.toast("模型配置为只读"); return false; }
    const route = this.#route();
    const draft = this.externalDrafts.get(route) ?? this.providers[route];
    const targets = this.externalDrafts.has(route) ? [draft] : Object.values(this.providers);
    const hasStashedCompat = targets
      .some(item => item && [item, ...(item.models ?? [])].some(owner => this.compatStash.has(owner)));
    if (!confirmedStrip && hasStashedCompat) {
      this.#confirmDelete('将清除协议不兼容项。取消并切回原协议可恢复。', () => this.#save({ savePendingKeys, confirmedStrip: true }));
      return false;
    }
    // Official/non-pi providers own their own settings namespace. Save their
    // minimal profile ops there, then persist the write-only credential using
    // the same two-step posture as the WebUI.
    if (route && this.externalDrafts.has(route)) return this.#saveExternal(route, { savePendingKeys });
    const persisted = JSON.parse(this.hostSnapshot);
    for (const [route, profile] of Object.entries(this.providers)) {
      // An empty profile is meaningful for a Host catalog route: it activates
      // the provider while inheriting protocol, endpoint, and models.
      if (!Object.hasOwn(persisted, route) && Object.keys(profile).length === 0 && !this.pendingProbeKeys.has(route) && !this.materializeRoutes.has(route)) delete this.providers[route];
    }
    for (const [route, profile] of Object.entries(this.providers)) {
      // Only changed user fields are written, but required fields can come
      // from a deployment's inherited profile. Never validate unrelated rows.
      if (JSON.stringify(profile) === JSON.stringify(persisted[route])) continue;
      const issue = this.#issue(route);
      if (issue) { this.app.toast(`保存失败:${route} 的${issue}`); return false; }
    }
    let settingsChanged = false;
    const confirmed = JSON.parse(this.savedSnapshot);
    if (JSON.stringify(this.providers) !== this.hostSnapshot || this.materializeRoutes.size > 0) {
      try {
        const wholeRoutes = new Set([...(this.draftRoute ? [this.draftRoute] : []), ...this.materializeRoutes]);
        const ops = providerOps(JSON.parse(this.hostSnapshot), this.providers, wholeRoutes);
        const res = await this.app.api.call("settings.mutate", {
          ns: "llm-pi-ai",
          ops,
          expectedRevision: this.revision,
        });
        this.revision = res?.revision ?? this.revision;
        this.draftRoute = null;
        this.materializeRoutes.clear();
        this.hostSnapshot = JSON.stringify(this.providers);
        for (const target of targets) this.#clearCompatStash(target);
        this.initialConfiguredDirectory = new Set(this.configuredDirectory);
        settingsChanged = true;
      } catch (e) { this.app.toast(`保存失败: ${this.#saveError(e)}`); return false; }
    }
    for (const route of new Set([...Object.keys(confirmed), ...Object.keys(this.providers)])) {
      if (this.pendingProbeKeys.has(route)) continue;
      if (Object.hasOwn(this.providers, route)) confirmed[route] = this.providers[route];
      else delete confirmed[route];
    }
    this.savedSnapshot = JSON.stringify(confirmed);
    try {
      if (savePendingKeys) {
        for (const [route, value] of [...this.pendingProbeKeys]) {
          const ref = this.#keyRef(route);
          await this.app.api.call("credentials.set", { ref, value });
          this.pendingProbeKeys.delete(route);
          if (Object.hasOwn(this.providers, route)) confirmed[route] = this.providers[route];
          else delete confirmed[route];
          this.savedSnapshot = JSON.stringify(confirmed);
        }
      }
      await this.#refreshKeys();
      this.#rebuild(); this.app.redraw();
      this.app.toast(settingsChanged
        ? `已保存 ${Object.keys(this.providers).length} 个供应商`
        : savePendingKeys ? "API 密钥已保存" : "配置未变化");
      return true;
    } catch (e) {
      await this.#refreshKeys();
      this.app.toast(`${settingsChanged ? "供应商已保存；" : ""}API 密钥保存失败，请检查凭据存储权限`);
      return false;
    }
  }
  #clearCompatStash(draft) {
    for (const owner of [draft, ...(draft.models ?? [])]) this.compatStash.delete(owner);
  }
  #saveError(error) {
    if (/revision|conflict/i.test(String(error?.message))) return 'Host 配置版本已更新 (revision conflict)，请重新加载后再试';
    return '请检查配置和设置写入权限';
  }
  async #saveExternal(route, { savePendingKeys = true } = {}) {
    const entry = this.#entry(route);
    const draft = this.externalDrafts.get(route) ?? {};
    const hostSnapshot = this.externalHostSnapshots.get(route) ?? "{}";
    const savedSnapshot = this.externalSnapshots.get(route) ?? "{}";
    for (const model of draft.models ?? []) {
      if (!String(model.id ?? "").trim()) { this.app.toast(`保存失败:${route} 有未填写 id 的模型`); return false; }
      for (const field of ["contextWindow", "maxTokens"]) {
        if (model[field] !== undefined && (!Number.isInteger(model[field]) || model[field] <= 0)) {
          this.app.toast(`保存失败:${route}/${model.id} 的 ${field} 必须是正整数`); return false;
        }
      }
    }
    let settingsChanged = false;
    if (JSON.stringify(draft) !== hostSnapshot) {
      const issue = this.#issue(route);
      if (issue) { this.app.toast(`保存失败: ${issue}`); return false; }
      try {
        const ops = profileOps(entry.settingsPath, JSON.parse(hostSnapshot), draft);
        if (ops.length > 0) {
          const res = await this.app.api.call("settings.mutate", {
            ns: entry.settingsNs,
            ops,
            expectedRevision: this.revisions.get(entry.settingsNs) ?? 0,
          });
          this.revisions.set(entry.settingsNs, res?.revision ?? this.revisions.get(entry.settingsNs) ?? 0);
        }
        this.externalHostSnapshots.set(route, JSON.stringify(draft));
        this.#clearCompatStash(draft);
        settingsChanged = true;
      } catch (e) { this.app.toast(`保存失败: ${this.#saveError(e)}`); return false; }
    }
    try {
      if (savePendingKeys && this.pendingProbeKeys.has(route)) {
        await this.app.api.call("credentials.set", { ref: this.#keyRef(route), value: this.pendingProbeKeys.get(route) });
        this.pendingProbeKeys.delete(route);
      }
      this.externalSnapshots.set(route, JSON.stringify(draft));
      this.initialConfiguredDirectory.add(route);
      await this.#refreshKeys();
      this.#rebuild(); this.app.redraw();
      this.app.toast(settingsChanged ? `已保存 ${entry.displayName || route}` : savePendingKeys ? "API 密钥已保存" : "配置未变化");
      return true;
    } catch (e) {
      // Profile changes already confirmed by Host remain the host snapshot, but
      // the fully successful save point waits for the credential write.
      this.externalSnapshots.set(route, savedSnapshot);
      await this.#refreshKeys();
      this.app.toast(`${settingsChanged ? "供应商已保存；" : ""}API 密钥保存失败，请检查凭据存储权限`);
      return false;
    }
  }
  #dirty() {
    if (JSON.stringify(this.providers) !== this.savedSnapshot || this.materializeRoutes.size > 0 || this.pendingProbeKeys.size > 0) return true;
    for (const [route, draft] of this.externalDrafts) if (JSON.stringify(draft) !== (this.externalSnapshots.get(route) ?? "{}")) return true;
    return false;
  }
  /** Throw away the in-memory edits and restore the last fully successful state. */
  async #discard() {
    // Compensate any external namespace whose profile write succeeded before a
    // credential write failed, mirroring the pi-ai rollback below.
    for (const [route, hostSnapshot] of this.externalHostSnapshots) {
      const savedSnapshot = this.externalSnapshots.get(route) ?? "{}";
      if (hostSnapshot === savedSnapshot) continue;
      const entry = this.#entry(route);
      try {
        const ops = profileOps(entry.settingsPath, JSON.parse(hostSnapshot), JSON.parse(savedSnapshot));
        if (ops.length > 0) {
          const res = await this.app.api.call("settings.mutate", {
            ns: entry.settingsNs,
            ops,
            expectedRevision: this.revisions.get(entry.settingsNs) ?? 0,
          });
          this.revisions.set(entry.settingsNs, res?.revision ?? this.revisions.get(entry.settingsNs) ?? 0);
        }
        this.externalHostSnapshots.set(route, savedSnapshot);
      } catch (e) {
        this.app.toast(`放弃修改失败: ${this.#saveError(e)}`);
        return false;
      }
    }
    if (this.hostSnapshot !== this.savedSnapshot) {
      try {
        const target = JSON.parse(this.savedSnapshot);
        const ops = providerOps(JSON.parse(this.hostSnapshot), target);
        if (ops.length > 0) {
          const res = await this.app.api.call("settings.mutate", { ns: "llm-pi-ai", ops, expectedRevision: this.revision });
          this.revision = res?.revision ?? this.revision;
        }
        this.hostSnapshot = this.savedSnapshot;
      } catch (e) {
        this.app.toast(`放弃修改失败: ${this.#saveError(e)}`);
        return false;
      }
    }
    this.providers = JSON.parse(this.savedSnapshot);
    this.compatStash = new WeakMap();
    // External namespaces are normally credential-only edits; restore their
    // fully successful in-memory save points as well. (A compensated Host
    // rollback is only needed for the legacy pi-ai partial-save path above.)
    for (const [route, snapshot] of this.externalSnapshots) {
      this.externalDrafts.set(route, JSON.parse(snapshot));
      this.externalHostSnapshots.set(route, snapshot);
    }
    this.configuredDirectory = new Set(this.initialConfiguredDirectory);
    this.materializeRoutes.clear();
    this.pendingProbeKeys.clear();
    this.#syncRoutes();
    this.draftRoute = null;
    this.addMode = false;
    this.modelsSel = -1;
    this.sub = null;
    this.sel = this.routes.length === 0 ? 0 : Math.min(this.sel, this.routes.length - 1);
    this.#rebuild();
    this.app.redraw();
    return true;
  }
  /** Leave the provider form for another level. With unsaved changes this asks
   *  保存/不保存/取消 first; a failed save keeps the user on the form. */
  #leaveForm(after) {
    if (!this.#dirty()) { after(); return; }
    const w = Math.min(64, this.app.screen.w - 8);
    const popup = new Popup({
      x: Math.floor((this.app.screen.w - w) / 2), y: Math.floor((this.app.screen.h - 10) / 2),
      w, h: 10, title: "未保存的修改",
      lines: [
        [{ t: " 供应商配置有未保存的修改。", fg: K.TXT }],
        [{ t: " 返回供应商选择之前,要保存吗?", fg: K.TXT }],
      ],
      buttons: [
        { label: "💾 保存并返回", action: "save" },
        { label: "不保存", action: "discard" },
        { label: "取消", action: "cancel" },
      ],
      onAction: async (btn) => {
        this.app.closeOverlay();
        this.app.focus(this.app.fullBuffer ?? this.app.chat);
        if (btn?.action === "cancel") return;      // stay on the form
        if (btn?.action === "save") {
          const ok = await this.#save();
          if (!ok) return;                          // save failed: stay (toast shown)
        } else if (btn?.action === "discard") {
          if (!await this.#discard()) return;
        } else {
          return;                                   // Esc = __cancel__
        }
        after();
      },
    });
    this.app.overlay = popup;
    this.app.focus(popup);
    this.app.redraw();
  }
  #confirmDelete(prompt, action) {
    const w = Math.max(18, Math.min(60, this.app.screen.w - 4));
    this.app.overlay = new Popup({
      x: Math.max(0, Math.floor((this.app.screen.w - w) / 2)), y: Math.max(0, Math.floor(this.app.screen.h / 2) - 3),
      w, h: Math.min(7, this.app.screen.h), title: "确认删除",
      lines: [[{ t: " " + prompt, fg: K.WARN }]],
      buttons: [{ label: "取消", action: "cancel" }, { label: "删除", action: "delete" }],
      onAction: (btn) => { this.app.closeOverlay(); if (btn?.action === "delete") return action(); },
    });
    this.app.redraw();
  }
  async #unconfigureExternalProvider() {
    const route = this.#route();
    const entry = this.#entry(route);
    if (!route || !entry || entry.settingsNs === "llm-pi-ai" || entry.settingsPath.length === 0 || !this.externalUserConfigured.has(route)) return;
    if (this.#dirty()) { this.app.toast("请先保存或放弃其他修改，再取消配置提供方"); return; }
    this.#confirmDelete(`取消配置 ${entry.displayName || route}？这会移除该提供方的用户层设置，但不会清除全局 API 密钥。`, async () => {
      try {
        const res = await this.app.api.call("settings.mutate", {
          ns: entry.settingsNs,
          ops: [{ op: "unset", path: entry.settingsPath }],
          expectedRevision: this.revisions.get(entry.settingsNs) ?? 0,
        });
        this.revisions.set(entry.settingsNs, res?.revision ?? this.revisions.get(entry.settingsNs) ?? 0);
      } catch (e) { this.app.toast(`取消配置失败: ${e.message}`); return; }
      this.externalUserConfigured.delete(route);
      this.externalDrafts.set(route, {});
      this.externalSnapshots.set(route, "{}");
      this.externalHostSnapshots.set(route, "{}");
      this.externalInherited.set(route, {});
      this.configuredDirectory.delete(route);
      this.initialConfiguredDirectory.delete(route);
      this.pendingProbeKeys.delete(route);
      this.#syncRoutes();
      this.sel = this.routes.length === 0 ? 0 : Math.min(this.sel, this.routes.length - 1);
      this.modelsSel = -1; this.sub = null;
      await this.#refreshKeys();
      this.app.toast(`已取消配置 ${entry.displayName || route}；全局 API 密钥未改变`);
      this.#rebuild(); this.app.redraw();
    });
  }
  async #deleteProvider() {
    const route = this.#route();
    if (!route) return;
    if (this.#dirty()) { this.app.toast("请先保存或放弃其他修改，再删除供应商"); return; }
    this.#confirmDelete(`删除供应商 ${route}？此操作会立即保存。`, async () => {
      const profile = this.#profile(route);
      const ref = this.#keyRef(route);
      const managedCredential = profile.apiKeyEnv === deriveKeyRef(route)
        && this.keyStatus?.[ref]?.configured === true
        && this.keyStatus[ref].writable === true;
      if (managedCredential) {
        // Journal first. If the process exits after the Host mutation but before
        // credentials.unset, the next ModelPanel load can safely finish it.
        this.pendingCredentialCleanups.set(ref, { route, error: "等待确认供应商删除", reconcile: true });
        if (!this.#persistCredentialCleanups()) {
          this.pendingCredentialCleanups.delete(ref);
          this.app.toast("删除失败: 无法记录托管密钥清理任务");
          return;
        }
      }
      let providerState = null;
      try {
        const res = await this.app.api.call("settings.mutate", {
          ns: "llm-pi-ai",
          ops: [{ op: "unset", path: ["providers", route] }],
          expectedRevision: this.revision,
        });
        this.revision = res?.revision ?? this.revision;
        providerState = this.#providerStateFromProfiles(res?.value?.providers ?? Object.fromEntries(
          Object.entries(this.resolvedProviders).filter(([candidate]) => candidate !== route),
        ));
      } catch (e) {
        const conflict = e?.code === "settings-conflict";
        if (managedCredential && conflict) {
          const task = this.pendingCredentialCleanups.get(ref);
          this.pendingCredentialCleanups.delete(ref);
          if (!this.#persistCredentialCleanups()) this.pendingCredentialCleanups.set(ref, task);
          this.app.toast(`删除失败: ${e.message}`);
          this.#rebuild();
          this.app.redraw();
          return;
        }
        if (!managedCredential) {
          this.app.toast(`删除失败: ${e.message}`);
          return;
        }
        this.pendingCredentialCleanups.set(ref, { route, error: `等待核对删除结果: ${String(e?.message ?? e).slice(0, 500)}`, reconcile: true });
        this.#persistCredentialCleanups();
        try {
          providerState = this.#providerStateFromDescription(await this.app.api.call("settings.describe"));
        } catch {}
        if (providerState === null) {
          const failure = { ref, route, error: this.pendingCredentialCleanups.get(ref).error, reconcile: true };
          this.app.toast(`删除结果待核对: ${e.message}`);
          this.#showCredentialCleanupFailure(failure);
          this.#rebuild();
          this.app.redraw();
          return;
        }
        if (providerState.routes.has(route)) {
          if (providerState.refs.has(ref)) {
            const task = this.pendingCredentialCleanups.get(ref);
            this.pendingCredentialCleanups.delete(ref);
            if (!this.#persistCredentialCleanups()) this.pendingCredentialCleanups.set(ref, task);
            this.app.toast(`删除失败: ${e.message}`);
          } else {
            const failure = { ref, route, error: `路由 ${route} 仍存在，无法自动确认旧密钥可清理`, reconcile: true };
            this.pendingCredentialCleanups.set(ref, { route, error: failure.error, reconcile: true });
            this.#persistCredentialCleanups();
            this.app.toast(`删除结果待核对: ${e.message}`);
            this.#showCredentialCleanupFailure(failure);
          }
          this.#rebuild();
          this.app.redraw();
          return;
        }
      }
      delete this.providers[route];
      delete this.resolvedProviders[route];
      delete this.inheritedProviders[route];
      this.configuredDirectory.delete(route);
      this.initialConfiguredDirectory.delete(route);
      this.materializeRoutes.delete(route);
      this.pendingProbeKeys.delete(route);
      this.#syncRoutes();
      this.sel = this.routes.length === 0 ? 0 : Math.min(this.sel, this.routes.length - 1);
      this.modelsSel = -1;
      this.savedSnapshot = JSON.stringify(this.providers);
      this.hostSnapshot = this.savedSnapshot;
      const cleanup = managedCredential
        ? await this.#retryPendingCredentialCleanups({ onlyRef: ref, notify: false, providerState })
        : { completed: [], failed: [] };
      await this.#refreshKeys();
      if (cleanup.failed.length > 0) {
        this.app.toast(`供应商已删除；托管密钥待清理: ${cleanup.failed[0].error}`);
        this.#showCredentialCleanupFailure(cleanup.failed[0]);
      } else {
        this.app.toast(`已删除供应商 ${route}`);
      }
      this.#rebuild(); this.app.redraw();
    });
  }
  async #scan() {
    const route = this.#route();
    if (!route) return;
    const p = this.#profile(route);
    const entry = this.#entry(route);
    const declared = entry?.declared === true || this.draftRoute === route;
    if (declared && p.api === "anthropic-messages" && !this.#fields(route)?.get('api')?.values.includes(p.api)) {
      this.app.toast("anthropic-messages 不支持自动列出模型，请手动添加模型 ID");
      return;
    }
    const base = String(p.baseURL ?? "").replace(/\/+$/, "");
    if (base && !safeEndpoint(base)) { this.app.toast('模型发现需要不含凭据、参数或片段的 HTTP(S) 地址'); return; }
    // Discovery may attach stored headers and credentials, even if the user
    // supplied a one-shot draft key. Never redirect those to a draft endpoint.
    const previous = this.#storedProfile(route);
    const inherited = this.externalInherited.get(route) ?? this.inheritedProviders[route];
    const previousBase = String(previous?.baseURL ?? inherited?.baseURL ?? '').replace(/\/+$/, '');
    if (route !== this.draftRoute && base !== previousBase) {
      this.app.toast('端点已更改。为保护已存凭据，请先检查并保存新地址再发现模型');
      return;
    }
    const scan = this.scanRequest = Symbol();
    this.scanning = true;
    this.scanMode = true;
    this.scanItems = [];
    this.scanCursor = 0;
    this.#rebuild();
    this.app.redraw();
    try {
      // The Host owns protocol handling and stored credentials. Keeping the
      // request on this path avoids exposing secrets or weakening TLS locally.
      const res = await this.app.api.call("llm.discoverModels", {
        settingsNs: this.#namespace(route),
        provider: route,
        ...(p.api ? { api: p.api } : {}),
        ...(base ? { baseURL: base } : {}),
        ...(this.pendingProbeKeys.has(route) ? { apiKey: this.pendingProbeKeys.get(route) } : {}),
      });
      if (this.scanRequest !== scan || this.#route() !== route) return;
      const seen = new Set();
      this.scanItems = (res?.models ?? []).flatMap((entry) => {
        if (!entry || typeof entry !== "object") return [];
        const id = String(entry.id ?? "").trim();
        if (!id || seen.has(id)) return [];
        seen.add(id);
        return [{
          id,
          ...(typeof entry.name === "string" && entry.name ? { name: entry.name } : {}),
          ...(Number.isInteger(entry.contextWindow) && entry.contextWindow > 0 ? { contextWindow: entry.contextWindow } : {}),
          ...(Number.isInteger(entry.maxTokens) && entry.maxTokens > 0 ? { maxTokens: entry.maxTokens } : {}),
        }];
      });
      this.scanSel = new Set(this.scanItems.map((model) => model.id));
      if (this.scanItems.length === 0) this.app.toast("扫描完成:未发现模型");
      else this.app.toast(`发现 ${this.scanItems.length} 个模型,空格勾选,Enter 添加`);
    } catch (e) {
      if (this.scanRequest !== scan || this.#route() !== route) return;
      this.app.toast(`扫描失败:${discoveryMessage(e)}`);
      this.scanMode = false;
    }
    this.scanning = false;
    this.#rebuild();
    this.app.redraw();
  }
  #scanCommit() {
    const route = this.#route();
    if (!route) return;
    if (!this.writable) { this.scanMode = false; this.app.toast("模型配置为只读，未添加发现结果"); this.#rebuild(); this.app.redraw(); return; }
    const existing = new Set(this.#models(route).map((m) => m.id));
    const selected = this.scanItems.filter((model) => this.scanSel.has(model.id) && !existing.has(model.id));
    let added = 0;
    for (const m of selected) {
      this.#models(route, { mutable: true }).push({
        id: m.id,
        ...(m.name != null ? { name: m.name } : {}),
        ...(m.contextWindow != null ? { contextWindow: m.contextWindow } : {}),
        ...(m.maxTokens != null ? { maxTokens: m.maxTokens } : {}),
      });
      added++;
    }
    this.scanMode = false;
    this.app.toast(`已添加 ${added} 个模型（保存后生效）`);
    this.#rebuild();
    this.app.redraw();
  }
  onKey(ev) {
    if (ev.type !== "key") return false;
    if (ev.name === "char" && ev.key === "c" && !ev.ctrl && this.pendingCredentialCleanups.size > 0) {
      const [ref, task] = this.pendingCredentialCleanups.entries().next().value;
      this.#showCredentialCleanupFailure({ ref, ...task });
      return true;
    }
    if (this.addMode) {
      if (ev.name === "escape") { this.addMode = false; this.#rebuild(); this.app.redraw(); return true; }
      if (ev.name === "up" || (ev.name === "char" && ev.key === "k" && !ev.ctrl)) {
        this.addCursor = wrapIndex(this.addCursor - 1, this.addItems.length); this.#rebuild(); this.app.redraw(); return true;
      }
      if (ev.name === "down" || (ev.name === "char" && ev.key === "j" && !ev.ctrl)) {
        this.addCursor = wrapIndex(this.addCursor + 1, this.addItems.length); this.#rebuild(); this.app.redraw(); return true;
      }
      if (ev.name === "enter") { this.#activateAddItem(); return true; }
      return false;
    }
    if (this.scanMode) {
      if (ev.name === "escape") { this.scanMode = false; this.scanning = false; this.scanRequest = null; this.#rebuild(); return true; }
      if (ev.name === "up") { this.scanCursor = wrapIndex(this.scanCursor - 1, this.scanItems.length); this.#rebuild(); this.app.redraw(); return true; }
      if (ev.name === "down") { this.scanCursor = wrapIndex(this.scanCursor + 1, this.scanItems.length); this.#rebuild(); this.app.redraw(); return true; }
      if (ev.name === "char" && ev.key === " " && !ev.ctrl) {
        const m = this.scanItems[this.scanCursor];
        if (m) { if (this.scanSel.has(m.id)) this.scanSel.delete(m.id); else this.scanSel.add(m.id); }
        this.#rebuild();
        this.app.redraw();
        return true;
      }
      if (ev.name === "enter") { if (!this.scanning) this.#scanCommit(); return true; }
      return false;
    }
    if (this.sub != null) {
      // inside the 模型管理 sub-buffer: ↑/↓ walk its rows; Esc returns
      if (ev.name === 'tab' && this.subItems[this.sub.cursor]?.kind === 'choice') { this.#activateItem(); return true; }
      if (ev.name === "escape") { this.sub = null; this.#rebuild(); return true; }
      if (ev.name === "up" || (ev.name === "char" && ev.key === "k" && !ev.ctrl)) {
        this.sub.cursor = wrapIndex(this.sub.cursor - 1, this.#subItems().length);
        this.#rebuild();
        this.app.redraw();
        return true;
      }
      if (ev.name === "down" || (ev.name === "char" && ev.key === "j" && !ev.ctrl)) {
        this.sub.cursor = wrapIndex(this.sub.cursor + 1, this.#subItems().length);
        this.#rebuild();
        this.app.redraw();
        return true;
      }
      if (ev.name === "enter") { this.#activateItem(); return true; }
      return false;
    }
    // Esc returns ONLY to the upper window, level by level: scan → the
    // 模型管理 sub-buffer → the provider form → the provider list; from the
    // list it exits the page. Leaving the form with unsaved edits asks first.
    if (ev.name === "escape") {
      if (this.mode === "form") {
        this.#leaveForm(() => { this.mode = "list"; this.sub = null; this.#rebuild(); this.app.redraw(); });
        return true;
      }
      return false; // list level: App closes the full-screen buffer on the unhandled Escape
    }
    // dual-focus navigation: ↑/↓ move the cursor INSIDE the focused region —
    // the provider column in list focus, the option rows in form focus.
    // → enters the form, ← returns to the list.
    if (ev.name === "up" || (ev.name === "char" && ev.key === "k" && !ev.ctrl)) {
      if (this.mode === "list") this.sel = wrapIndex(this.sel - 1, this.routes.length + 1);
      else this.formIdx = wrapIndex(this.formIdx - 1, this.formItems.length);
      this.#rebuild();
      this.app.redraw();
      return true;
    }
    if (ev.name === "down" || (ev.name === "char" && ev.key === "j" && !ev.ctrl)) {
      if (this.mode === "list") this.sel = wrapIndex(this.sel + 1, this.routes.length + 1);
      else this.formIdx = wrapIndex(this.formIdx + 1, this.formItems.length);
      this.#rebuild();
      this.app.redraw();
      return true;
    }
    // Tab in the form cycles a field that declares cycle options (the api
    // protocol: tab-selection like the web's <select>); on any other field it
    // walks to the next form item. Otherwise (list focus) it behaves like →.
    if (ev.name === "tab" && this.mode === "form" && this.sub == null) {
      const it = this.formItems[this.formIdx];
      if (it?.cycle?.length && !this.writable) { this.app.toast("模型配置为只读"); return true; }
      if (it?.option) { this.#activateItem(); return true; }
      if (it?.cycle?.length) {
        const cur = String(it.value ?? "");
        const idx = it.cycle.indexOf(cur);
        const value = it.cycle[(idx + 1) % it.cycle.length];
        const profile = this.#draftProfile(this.#route());
        if ((it.key === "api" || it.key === "reasoning") && value === "") delete profile[it.key];
        else profile[it.key] = value;
        if (it.key === "api") this.#stripCompat(this.#route());
      } else if (this.formItems.length > 0) {
        this.formIdx = wrapIndex(this.formIdx + 1, this.formItems.length);
      }
      this.#rebuild();
      this.app.redraw();
      return true;
    }
    if (ev.name === "right" || (ev.name === "char" && ev.key === "l" && !ev.ctrl) || ev.name === "tab") {
      if (this.#route() != null && this.mode !== "form") { this.mode = "form"; this.#rebuild(); }
      this.app.redraw();
      return true;
    }
    if (ev.name === "enter") { this.#activateItem(); return true; }
    if (ev.name === "left" || (ev.name === "char" && ev.key === "h" && !ev.ctrl) || ev.name === "backtab") {
      if (this.mode === "form") {
        this.#leaveForm(() => { this.mode = "list"; this.sub = null; this.#rebuild(); this.app.redraw(); });
      }
      this.app.redraw();
      return true;
    }
    return false;
  }
  onMouse(ev) {
    if (ev.kind === 'wheel-up' || ev.kind === 'wheel-down') {
      const view = this.listView.inside(ev.x, ev.y) ? this.listView : this.formView;
      view.scroll(ev.kind === 'wheel-up' ? -3 : 3);
      return true;
    }
    if (ev.kind !== "press" || ev.button !== 0) return false;
    if (this.listView.inside(ev.x, ev.y)) {
      const idx = ev.y - this.listView.y + this.listView.scrollY;
      if (idx >= 0 && idx <= this.routes.length) {
        // one click = select AND open (same as Enter). Switching away from a
        // form with unsaved edits asks first, like every other exit path.
        if (this.mode === "form") {
          if (idx === this.sel) return true; // already editing this provider
          if (idx === this.routes.length) {
            this.#leaveForm(() => this.#openAddProvider());
          } else {
            this.#leaveForm(() => {
              this.sel = idx;
              this.mode = "form";
              this.formIdx = 0;
              this.modelsSel = -1;
              this.sub = null;
              this.#rebuild();
              this.app.redraw();
            });
          }
          return true;
        }
        this.sel = idx;
        this.#activateItem();
        return true;
      }
      return false;
    }
    if (!this.formView.inside(ev.x, ev.y)) return false;
    const line = ev.y - this.formView.y + this.formView.scrollY;
    const target = this.formClickMap[line];
    if (!target) return true;
    if (target.type === "add" && this.addMode) {
      this.addCursor = target.index;
      this.#activateAddItem();
      return true;
    }
    if (target.type === "cleanup") {
      const task = this.pendingCredentialCleanups.get(target.ref);
      if (task) this.#showCredentialCleanupFailure({ ref: target.ref, ...task });
      return true;
    }
    if (target.type === "scan") {
      const m = this.scanItems[target.index];
      if (!m) return false;
      this.scanCursor = target.index;
      if (this.scanSel.has(m.id)) this.scanSel.delete(m.id); else this.scanSel.add(m.id);
      this.#rebuild();
      this.app.redraw();
      return true;
    }
    if (target.type === "item" && target.sub && this.sub != null) {
      this.sub.cursor = target.index;
      this.#activateItem();
      return true;
    }
    if (target.type === "item" && !target.sub && this.sub == null && target.index < this.formItems.length) {
      this.formIdx = target.index;
      this.mode = "form";
      this.#activateItem();
      return true;
    }
    return false;
  }
}

function flattenJson(value, path, out, depth = 0) {
  if (depth === 0 && path.length === 0 && value !== null && typeof value === "object") {
    for (const k of Object.keys(value)) flattenJson(value[k], [k], out, 1);
    return;
  }
  if (depth > 6) { out.push({ path, value: value === null ? null : String(value).slice(0, 80), type: typeof value }); return; }
  if (value !== null && typeof value === "object") {
    out.push({ path, value, type: Array.isArray(value) ? "array" : "object" });
    for (const k of Object.keys(value)) {
      flattenJson(value[k], [...path, k], out, depth + 1);
    }
  } else {
    out.push({ path, value, type: value === null ? "null" : typeof value });
  }
}

function applyOps(base, ops) {
  const value = JSON.parse(JSON.stringify(base ?? {}));
  for (const op of ops) {
    if (op.op === "set") {
      let cur = value;
      for (let i = 0; i < op.path.length - 1; i++) {
        cur[op.path[i]] ??= {};
        cur = cur[op.path[i]];
      }
      cur[op.path[op.path.length - 1]] = op.value;
    } else if (op.op === "unset") {
      let cur = value;
      for (let i = 0; i < op.path.length - 1; i++) {
        if (typeof cur[op.path[i]] !== "object" || cur[op.path[i]] === null) break;
        cur = cur[op.path[i]];
      }
      delete cur[op.path[op.path.length - 1]];
    }
  }
  return value;
}

function parseScalar(s) {
  const t = s.trim();
  if (t === "true") return true;
  if (t === "false") return false;
  if (t === "null" || t === "") return null;
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  return s;
}

// ---- Subagent panel ----

export class SubagentPanel extends Widget {
  constructor(app) {
    super({ x: 30, y: 0, w: app.screen.w - 30, h: app.screen.h - 1 });
    this.app = app;
    this.parentId = null;
    this.entries = [];
    this.selIdx = 0;
    this.log = [];
    this.list = new ScrollView();
    this.view = new ScrollView({ autoScroll: true });
    this.input = new Input({ h: 1, placeholder: '给选中子代理发消息…（continuable）', onEnter: (v) => this.send(v) });
    this.relayout(this.x, this.y, this.w, this.h);
  }
  relayout(x, y, w, h) {
    this.x = x; this.y = y; this.w = w; this.h = h;
    const listW = Math.min(30, Math.floor(w / 3));
    this.list.x = x; this.list.y = y + 1; this.list.w = listW; this.list.h = h - 3;
    this.view.x = x + listW + 1; this.view.y = y + 1; this.view.w = w - listW - 2; this.view.h = h - 3;
    this.input.x = x + listW + 1; this.input.y = y + h - 2; this.input.w = w - listW - 2;
  }
  async load(parentId) {
    const token = (this.loadToken ?? 0) + 1;
    this.loadToken = token;
    this.parentId = parentId;
    try {
      const res = await this.app.api.call("subagent.list", { parentSessionId: parentId });
      if (this.parentId !== parentId || this.loadToken !== token) return;
      this.entries = res.entries ?? [];
      this.parentAvailable = res.parentAvailable;
    } catch (e) {
      this.entries = [];
      this.app.toast(`子代理列表失败: ${e.message}`);
    }
    this.selIdx = 0;
    this.#rebuildList();
    await this.selectChild(0);
  }
  #rebuildList() {
    const lines = this.entries.length === 0
      ? [[{ t: "（当前会话没有子代理）", fg: K.FAINT }], [{ t: "子代理由 agent 的 subagent 工具创建", fg: K.FAINT }]]
      : this.entries.map((e) => [
        { t: `${e.activity === "running" ? "●" : "○"} `, fg: e.activity === "running" ? K.OK : K.FAINT },
        { t: truncate(e.label ?? e.id.slice(0, 8), 22), fg: K.TXT, bold: true },
        { t: " " + e.mode, fg: K.DIM },
      ]);
    this.list.setLines(lines);
    this.list.reveal(this.selIdx);
  }
  async selectChild(i) {
    if (i < 0 || i >= this.entries.length) { this.view.setLines([[{ t: "选择左侧子代理查看历史", fg: K.FAINT }]]); this.selIdx = Math.max(0, i); return; }
    this.selIdx = i;
    this.list.reveal(i);
    const parentId = this.parentId;
    const child = this.entries[i];
    this.view.setLines([[{ t: `加载 ${child.id.slice(0, 8)} 历史…`, fg: K.DIM }]]);
    try {
      const h = await this.app.api.call("subagent.history", {
        parentSessionId: parentId,
        childSessionId: child.id,
        mode: child.mode,
        maxMessages: 100,
      });
      if (this.parentId !== parentId || this.entries[this.selIdx]?.id !== child.id) return;
      const projections = h.projections?.values ?? h.projections ?? {};
      const identity = projections.subagent;
      const timing = projections.subagentTiming;
      const elapsed = (timing?.settledMs ?? 0) + (timing?.active ? Math.max(0, Date.now() - timing.active.since) : 0);
      const lines = [[{ t: `${identity?.label ?? child.label ?? child.id} — ${h.events.length} 事件${elapsed ? ` · ${fmtMs(elapsed)}` : ""}`, fg: K.ACCENT, bold: true }], [{ t: `模式 ${identity?.mode ?? child.mode}${timing?.active ? " · ●运行中" : ""}`, fg: K.DIM }]];
      const goal = projections.goal?.goal ?? projections.goal;
      if (goal?.objective) lines.push([{ t: `目标: ${truncate(goal.objective, this.view.w - 10)} · ${goal.phase ?? "active"}`, fg: K.WARN }]);
      const todos = projections.todos ?? [];
      if (todos.length) lines.push([{ t: `任务: ${todos.filter((t) => t.status === "completed").length}/${todos.length} 完成`, fg: K.DIM }]);
      lines.push([{ t: "" }]);
      for (const { event } of h.events.slice(-200)) {
        const d = event.data ?? {};
        let summary = "";
        switch (event.type) {
          case "user/message": summary = "❯ " + String(partsText(d.content)).slice(0, 90); break;
          case "assistant/message": summary = "◉ " + String(partsText(d.message?.content)).slice(0, 90); break;
          case "assistant/chunk": {
            const ch = d.chunk ?? {};
            if (ch.type === "text-delta") summary = "▸ " + String(ch.delta ?? ch.text ?? "").slice(0, 90);
            else if (ch.type === "block-start") summary = `▸ [${ch.blockType}]`;
            else summary = "▸ …";
            break;
          }
          case "tool/call": summary = `⚙ ${d.name ?? "tool"} ${String(d.arguments ?? "").slice(0, 60)}`; break;
          case "tool/result": summary = "↳ 结果 " + String(partsText(d.message?.content)).slice(0, 60); break;
          case "step/start": summary = `— step ${d.step ?? ""}`; break;
          case "step/end": summary = "— step end"; break;
          default: summary = event.type;
        }
        lines.push([{ t: `#${event.seq}`, fg: K.FAINT }, { t: "  " + truncate(summary, this.view.w - 14), fg: K.TXT }]);
      }
      this.view.setLines(lines);
    } catch (e) {
      this.view.setLines([[{ t: `历史加载失败: ${e.message}`, fg: K.ERR }]]);
    }
    this.app.redraw();
  }
  async send(text) {
    const child = this.entries[this.selIdx];
    if (!child) { this.app.toast("先选择子代理"); return; }
    try {
      await this.app.api.call("subagent.prompt", {
        parentSessionId: this.parentId,
        childSessionId: child.id,
        mode: "continuable",
        content: [{ type: "text", text }],
        clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
      this.app.toast(`已发送给 ${child.id.slice(0, 8)}`);
    } catch (e) { this.app.toast(`发送失败: ${e.message}`); }
  }
  async interrupt() {
    const child = this.entries[this.selIdx];
    if (!child) return;
    try {
      await this.app.api.call("subagent.interrupt", { parentSessionId: this.parentId, childSessionId: child.id, mode: "continuable" });
      this.app.toast("已请求中断");
      this.load(this.parentId);
    } catch (e) { this.app.toast(`中断失败: ${e.message}`); }
  }
  render(screen) {
    const mid = this.view.x - 1;
    splitSurface(screen, this, mid, ' 子代理', ' 点击选择 · x 中断 · Esc 返回');
    this.list.rowBg = i => this.entries.length && i === this.selIdx ? T.MENUSEL : undefined;
    this.list.render(screen);
    this.view.render(screen);
    this.input.bg = T.PANEL;
    this.input.render(screen);
  }
  onMouse(ev) {
    if (this.list.inside(ev.x, ev.y)) {
      if (ev.kind === "press" && ev.button === 0) {
        const idx = ev.y - this.list.y + this.list.scrollY;
        if (idx >= 0 && idx < this.entries.length) { this.selectChild(idx); return true; }
      }
      return this.list.onMouse(ev);
    }
    if (this.input.inside(ev.x, ev.y)) return this.input.onMouse(ev);
    return this.view.onMouse(ev);
  }
  onKey(ev) {
    if (ev.type === "text") { this.input.insert(ev.text); this.app.redraw(); return true; }
    if (ev.type !== "key") return false;
    if (ev.name === "escape") { this.app.closeFullBuffer?.() ?? this.app.setMode?.("chat"); return true; }
    if (ev.name === "char" && ev.key === "x" && !ev.ctrl) { this.interrupt(); return true; }
    if (ev.name === "char" && ev.key === "r" && !ev.ctrl) { this.selectChild(this.selIdx); return true; }
    if (ev.name === "up" || ev.name === "down") {
      if (this.entries.length === 0) return false;
      const next = wrapIndex(this.selIdx + (ev.name === "up" ? -1 : 1), this.entries.length);
      this.selectChild(next);
      return true;
    }
    if (this.input.onKey(ev)) { this.app.redraw(); return true; }
    return false;
  }
}

function partsText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const texts = [];
  const walk = (arr) => {
    for (const p of arr) {
      if (!p || typeof p !== "object") continue;
      if (p.type === "text" && typeof p.text === "string") texts.push(p.text);
      else if (Array.isArray(p.content)) walk(p.content);
    }
  };
  walk(content);
  return texts.join(" ");
}

// ---- Skills panel ----

export class SkillsPanel extends Widget {
  constructor(app) {
    super({ x: 30, y: 0, w: app.screen.w - 30, h: app.screen.h - 1 });
    this.app = app;
    this.skills = [];
    this.selIdx = 0;
    this.list = new ScrollView();
    this.detail = new ScrollView();
    this.relayout(this.x, this.y, this.w, this.h);
  }
  relayout(x, y, w, h) {
    this.x = x; this.y = y; this.w = w; this.h = h;
    const listW = Math.min(30, Math.floor(w / 3));
    Object.assign(this.list, { x, y: y + 1, w: listW, h: h - 2 });
    Object.assign(this.detail, { x: x + listW + 1, y: y + 1, w: w - listW - 2, h: h - 2 });
    if (this.listHeight !== h) this.list.reveal(this.selIdx);
    this.listHeight = h;
  }
  async load() {
    const sessionId = this.app.currentSession;
    try {
      const r = await this.app.api.call("skill.list", { sessionId });
      if (sessionId !== this.app.currentSession) return;
      this.skills = r.skills ?? [];
    } catch (e) {
      this.skills = [];
      this.app.toast(`技能加载失败: ${e.message}`);
    }
    this.select(0);
  }
  select(i) {
    this.selIdx = Math.max(0, Math.min(this.skills.length - 1, i));
    this.list.setLines(this.skills.map((k) => [
      { t: k.modelInvocable ? "⚡" : "  ", fg: k.modelInvocable ? K.WARN : K.FAINT },
      { t: " " + truncate(k.name, 26), fg: K.TXT, bold: true },
    ]));
    this.list.reveal(this.selIdx);
    const k = this.skills[this.selIdx];
    if (!k) { this.detail.setLines([[{ t: "（本会话没有可用技能）", fg: K.FAINT }]]); this.app.redraw(); return; }
    const lines = [];
    lines.push([{ t: k.name, fg: K.ACCENT, bold: true, underline: true }]);
    if (k.modelInvocable) lines.push([{ t: "⚡ 模型可主动调用", fg: K.WARN }]);
    lines.push([{ t: "" }]);
    for (const ln of renderMd(k.description ?? "", this.detail.w - 2)) lines.push(ln);
    if (k.whenToUse) {
      lines.push([{ t: "" }, { t: "何时使用:", fg: K.DIM, underline: true }]);
      for (const ln of renderMd(k.whenToUse, this.detail.w - 2)) lines.push(ln);
    }
    lines.push([{ t: "" }, { t: "按 c 复制技能名 · Esc 返回", fg: K.FAINT }]);
    this.detail.setLines(lines);
    this.app.redraw();
  }
  render(screen) {
    splitSurface(screen, this, this.detail.x - 1, ` 技能 (${this.skills.length})`, ' ↑↓ 选择 · 点击查看详情 · Esc 返回');
    this.list.rowBg = i => i === this.selIdx ? T.MENUSEL : undefined;
    this.list.rowFg = i => i === this.selIdx ? T.SELFG : undefined;
    this.list.render(screen);
    this.detail.render(screen);
  }
  onMouse(ev) {
    if (this.list.inside(ev.x, ev.y)) {
      if (ev.kind === "press" && ev.button === 0) {
        const idx = ev.y - this.list.y + this.list.scrollY;
        if (idx >= 0 && idx < this.skills.length) { this.select(idx); return true; }
      }
      return this.list.onMouse(ev);
    }
    return this.detail.onMouse(ev);
  }
  onKey(ev) {
    if (ev.type !== "key") return false;
    if (ev.name === "escape") { this.app.closeFullBuffer?.() ?? this.app.setMode?.("chat"); return true; }
    if (ev.name === "up" || ev.name === "down") {
      if (this.skills.length === 0) return false;
      const next = wrapIndex(this.selIdx + (ev.name === "up" ? -1 : 1), this.skills.length);
      this.select(next);
      return true;
    }
    if (ev.name === "char" && ev.key === "c" && !ev.ctrl && this.skills[this.selIdx]) {
      this.app.copyText(this.skills[this.selIdx].name);
      return true;
    }
    return false;
  }
}

/** Open a scrollable detail Popup over `returnTo` (restored as app.overlay on
 *  Escape/q). `lines` may be raw string lines or styled segment arrays. */
function openDetailPopup(app, returnTo, title, lines) {
  const w = Math.max(40, Math.min(110, app.screen.w - 4));
  const h = Math.max(12, Math.min(36, app.screen.h - 4));
  const pop = new Popup({
    x: Math.max(0, Math.floor((app.screen.w - w) / 2)),
    y: Math.max(0, Math.floor((app.screen.h - h) / 2)),
    w, h, title, lines: [], buttons: [], scrollable: true,
    onAction: () => { app.overlay = returnTo; app.redraw(); },
  });
  for (const line of (lines ?? [])) {
    pop.lines.push(Array.isArray(line) ? line.map((seg) => ({ ...seg })) : [{ t: String(line), fg: K.TXT }]);
  }
  const base = pop.onKey.bind(pop);
  pop.onKey = (ev) => {
    if (ev.type === "key" && (ev.name === "escape" || (ev.name === "char" && ev.key === "q" && !ev.ctrl))) {
      app.overlay = returnTo; app.redraw(); return true;
    }
    return base(ev);
  };
  app.overlay = pop;
  app.redraw();
  return pop;
}

/** Pretty, bounded JSON-ish summary of an entry for the detail popup. */
function detailText(value) {
  const s = prettyJson(JSON.stringify(value));
  return (s ?? JSON.stringify(value, null, 2) ?? String(value)).slice(0, 6000);
}

/** Message-source badge: ● direct prompt (user) · ◇ injected context
 *  (plugin: cron/inject/skill…) · ◆ goal continuation round · ● unknown. */
export function sourceBadge(kind) {
  return kind === "user" ? "●" : kind === "plugin" ? "◇" : kind === "goal" ? "◆" : "●";
}
export function sourceGroup(kind) {
  return kind === "user" ? "排队提问" : kind === "plugin" ? "注入上下文" : kind === "goal" ? "目标延续" : "排队提问";
}
/** 徽标图例（页脚小字）。 */
export function sourceLegend() {
  return "● 提问 · ◇ 注入 · ◆ 目标轮";
}

// ---- SubagentPage (main-area pane 子代理): single-column subagent list ----

export class SubagentPage extends Widget {
  constructor(app) {
    super({ x: 0, y: 1, w: app.screen.w, h: Math.max(2, app.screen.h - 1) });
    this.app = app;
    this.entries = [];
    this.error = null;
    this.loading = false;
    this.sel = 0;
    this.rows = [];       // { kind:"header"|"item", item? } flattened selectable view
    this.selector = [];   // entry indices selectable in order
    this.view = new ScrollView({ x: this.x, y: this.y, w: this.w, h: this.h, showScrollbar: true });
    this.loadToken = 0;
    this.inputMode = false;
    this.input = new Input({
      x: this.x, y: this.y + this.h - 1, w: this.w, h: 1,
      placeholder: "给选中子代理发消息…（continuable · i 聚焦 · Esc 回列表）",
      onEnter: (v) => this.send(v),
    });
  }
  relayout(x, y, w, h) {
    this.x = x; this.y = y; this.w = w; this.h = h;
    this.view.x = x; this.view.y = y; this.view.w = w; this.view.h = Math.max(0, h - 2);
    this.input.x = x; this.input.y = y + h - 1; this.input.w = w;
  }
  onActivate() { this.ensureLoaded(); }
  ensureLoaded() {
    if (this.loading || (this.entries.length > 0 && this.error == null)) return;
    this.load();
  }
  /** Live refresh (frame injection), throttled to one call per second. */
  reload() {
    const now = Date.now();
    if (this.loading) return;
    if (this.lastReloadAt != null && now - this.lastReloadAt < 1000) return;
    this.lastReloadAt = now;
    this.load();
  }
  async load() {
    const token = ++this.loadToken;
    this.loading = true;
    this.error = null;
    try {
      const res = await this.app.api.call("subagent.list", { parentSessionId: this.app.currentSession });
      if (token !== this.loadToken) return;
      this.entries = res.items ?? res.entries ?? [];
    } catch (e) {
      if (token !== this.loadToken) return;
      this.entries = [];
      this.error = e.message;
      this.app.toast(`子代理加载失败: ${e.message}`);
    }
    this.loading = false;
    this.sel = 0;
    this.#rebuild();
    this.app.redraw();
  }
  #parentOf(e) { return e.parentSessionId ?? e.parentId ?? e.parent ?? null; }
  #statusOf(e) {
    return e.activity ?? e.state ?? e.status ?? (e.done ? "inactive" : "idle");
  }
  #elapsedMs(e) {
    if (e.elapsed != null) return e.elapsed;
    if (e.duration != null) return e.duration;
    if (typeof e.settledMs === "number") return e.settledMs;
    if (typeof e.timing?.settledMs === "number") return e.timing.settledMs;
    if (typeof e.startedAt === "number" && typeof e.finishedAt === "number") return e.finishedAt - e.startedAt;
    if (typeof e.startedAt === "number") return Date.now() - e.startedAt;
    return null;
  }
  #modelOf(e) {
    if (typeof e.model === "string") return e.model;
    if (e.model?.id) return `${e.model.provider ? e.model.provider + "/" : ""}${e.model.id}`;
    if (typeof e.modelId === "string") return e.modelId;
    return null;
  }
  #tokensOf(e) {
    const t = e.tokenUsage ?? e.tokens ?? e.tokenCount;
    if (t == null) return null;
    const total = typeof t === "object" ? (t.total ?? t.input + (t.output ?? 0) ?? null) : t;
    return total == null ? null : total;
  }
  #exitReason(e) {
    return e.exitReason ?? e.stoppedReason ?? e.reason ?? e.error?.message ?? null;
  }
  #shortId(e, w) {
    const label = e.label ?? e.sessionId ?? e.id;
    return truncate(String(label ?? "子代理"), w);
  }
  #rebuild() {
    const w = Math.max(20, this.w - 2);
    const rows = [], selector = [];
    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i];
      const parent = this.#parentOf(e);
      if (parent != null) {
        const prev = i > 0 ? this.#parentOf(this.entries[i - 1]) : undefined;
        if (prev !== parent) rows.push({ kind: "header", text: `▼ 父会话 ${truncate(String(parent), 30)} / 子代理` });
      } else if (i === 0) {
        rows.push({ kind: "header", text: "▼ 父会话 / 子代理" });
      }
      const running = this.#statusOf(e) === "running";
      const model = this.#modelOf(e);
      const elapsed = this.#elapsedMs(e);
      const tokens = this.#tokensOf(e);
      const exit = this.#exitReason(e);
      const idw = Math.max(10, w - 14);
      let line = `${running ? "●" : "○"} ${this.#shortId(e, idw)}`;
      if (model) line += ` · ${truncate(String(model), 18)}`;
      if (elapsed != null) line += ` · ${fmtDuration(elapsed)}`;
      if (tokens != null) line += ` · ${tokens} tok`;
      if (exit) line += ` · ${truncate(String(exit), 22)}`;
      rows.push({ kind: "item", item: e, index: i, text: line, running });
      selector.push(i);
    }
    if (this.entries.length === 0) {
      rows.push({ kind: "empty", text: this.error ? ` 子代理加载失败: ${this.error}` : " 暂无子代理" });
    }
    this.rows = rows;
    this.selector = selector;
    if (this.sel >= selector.length) this.sel = Math.max(0, selector.length - 1);
  }
  render(screen) {
    screen.fillRect(this.x, this.y, this.x + this.w - 1, this.y + this.h - 1, " ", { bg: T.BG });
    if (this.entries.length === 0 && !this.loading) {
      const msg = this.error ? `子代理加载失败: ${this.error}` : "暂无子代理";
      screen.text(this.x + 1, this.y + 1, truncate(msg, this.w - 2), { fg: this.error ? K.ERR : K.FAINT });
      return;
    }
    // Render rows through the shared ScrollView so scrolling works.
    this.view.setLines(this.rows.map((row) => {
      if (row.kind === "header") return [{ t: row.text, fg: K.ACCENT, bold: true }];
      if (row.kind === "empty") return [{ t: row.text, fg: row.text.startsWith("子代理加载失败") ? K.ERR : K.FAINT }];
      const sel = this.selector[this.sel] === row.index;
      const fg = sel ? T.SELFG : row.running ? K.OK : K.TXT;
      return [{ t: row.text, fg, bold: sel }];
    }));
    const selected = this.rows.findIndex(row => row.kind === 'item' && row.index === this.selector[this.sel]);
    this.view.rowBg = i => i === selected ? T.MENUSEL : undefined;
    if (this.lastSelection !== selected) this.view.reveal(selected);
    this.lastSelection = selected;
    this.view.render(screen);
    screen.fillRect(this.x, this.y + this.h - 2, this.x + this.w - 1, this.y + this.h - 1, " ", { bg: this.inputMode ? T.BG2 : T.BG });
    screen.text(this.x + 1, this.y + this.h - 2, truncate(' ↑↓ 选择 · Enter 详情 · r 刷新 · i 给子代理发消息 · q/Esc 返回聊天', this.w - 2), { fg: T.DIM });
    this.input.render(screen);
  }
  /** Continuable message to the selected subagent (original panel parity). */
  async send(text) {
    const child = this.entries[this.selector[this.sel]];
    if (!child) { this.app.toast("先选择子代理"); return; }
    try {
      await this.app.api.call("subagent.prompt", {
        parentSessionId: this.app.currentSession,
        childSessionId: child.id,
        mode: "continuable",
        content: [{ type: "text", text }],
        clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
      this.app.toast(`已发送给 ${child.id.slice(0, 8)}`);
      this.input.setValue("");
      this.reload();
    } catch (e) { this.app.toast(`发送失败: ${e.message}`); }
  }
  openDetail() {
    const e = this.entries[this.selector[this.sel]];
    if (!e) return;
    openDetailPopup(this.app, this.app.overlay, "子代理详情", detailText(e).split("\n"));
  }
  onKey(ev) {
    if (ev.type !== "key") return false;
    if (this.inputMode) {
      if (ev.name === "escape") { this.inputMode = false; this.input.setValue(""); this.app.redraw(); return true; }
      this.input.onKey(ev);
      return true;
    }
    if (ev.name === "char" && (ev.key === "i" || ev.key === "I") && !ev.ctrl) { this.inputMode = true; this.app.redraw(); return true; }
    if (ev.name === "tab") { this.inputMode = true; this.app.redraw(); return true; }
    if (ev.name === "char" && ev.key === "r" && !ev.ctrl) { this.load(); return true; }
    if (ev.name === "up" || ev.name === "down") {
      if (this.selector.length === 0) return false;
      const next = wrapIndex(this.sel + (ev.name === "up" ? -1 : 1), this.selector.length);
      this.sel = next;
      this.app.redraw();
      return true;
    }
    if (ev.name === "enter") { this.openDetail(); return true; }
    if (ev.name === "pgup") { this.view.scroll(-this.view.h); this.app.redraw(); return true; }
    if (ev.name === "pgdn") { this.view.scroll(this.view.h); this.app.redraw(); return true; }
    return false;
  }
  onMouse(ev) {
    if (ev.kind === "press" && ev.button === 0) {
      if (!this.view.inside(ev.x, ev.y)) return true;
      const line = ev.y - this.view.y + this.view.scrollY;
      const row = this.rows[line];
      if (row?.kind === "item") {
        this.sel = this.selector.indexOf(row.index);
        this.openDetail();
      }
      return true;
    }
    return this.view.onMouse(ev);
  }
}

// ---- TasksPage (main-area pane 后台任务): background jobs + queue, source-kind badges ----

export class TasksPage extends Widget {
  constructor(app) {
    super({ x: 0, y: 1, w: app.screen.w, h: Math.max(2, app.screen.h - 1) });
    this.app = app;
    this.sel = 0;
    this.groups = [];
    this.selector = [];
    this.view = new ScrollView({ x: this.x, y: this.y, w: this.w, h: this.h, showScrollbar: true });
  }
  relayout(x, y, w, h) {
    this.x = x; this.y = y; this.w = w; this.h = h;
    this.view.x = x; this.view.y = y; this.view.w = w; this.view.h = h;
  }
  onActivate() { this.#rebuild(); }
  /** One normalized entry: queue item or job. */
  #entries() {
    const out = [];
    for (const item of (this.app.queueItems ?? [])) {
      const src = item?.source?.kind ?? item?.message?.source?.kind ?? "unknown";
      out.push({ kind: "queue", badge: this.#badgeFor(src), group: this.#groupFor(src), src, item, text: this.#queueSummary(item) });
    }
    for (const job of (this.app.jobs ?? [])) {
      const src = job?.source?.kind ?? "unknown";
      out.push({ kind: "job", badge: this.#badgeFor(src), group: this.#groupFor(src), src, job, text: this.#jobSummary(job) });
    }
    return out;
  }
  #badgeFor(src) { return sourceBadge(src); }
  #groupFor(src) { return sourceGroup(src); }
  #queueSummary(item) {
    const text = partsText(item?.message?.content).replace(/\s+/g, " ").trim();
    return truncate(text || item?.id || "（无文本）", 56);
  }
  #jobSummary(job) {
    let s = truncate(job?.label ?? job?.kind ?? "任务", 56);
    if (job?.status) s += ` · ${job.status}`;
    return s;
  }
  #durationMs(entry) {
    const e = entry.kind === "job" ? entry.job : entry.item;
    if (e?.elapsed != null) return e.elapsed;
    if (e?.duration != null) return e.duration;
    if (typeof e?.startedAt === "number" && typeof e?.finishedAt === "number") return e.finishedAt - e.startedAt;
    if (typeof e?.startedAt === "number") return Date.now() - e.startedAt;
    return null;
  }
  #hasLogTail(entry) {
    const e = entry.kind === "job" ? entry.job : entry.item;
    return !!(e?.logTail ?? e?.tail ?? e?.result);
  }
  #exitCode(entry) {
    const e = entry.kind === "job" ? entry.job : entry.item;
    return e?.exitCode ?? e?.code ?? (e?.status === "failed" ? 1 : null);
  }
  #rebuild() {
    const entries = this.#entries();
    const groupOrder = [{ name: "排队提问", badge: "●" }, { name: "注入上下文", badge: "◇" }, { name: "目标延续", badge: "◆" }];
    const rows = [], selector = [];
    for (const g of groupOrder) {
      const members = entries.filter((e) => e.group === g.name);
      if (members.length === 0) continue;
      rows.push({ kind: "header", text: `${g.badge} ${g.name}（${members.length}）` });
      for (const entry of members) {
        const srcTag = entry.src === "unknown" ? " (unknown source)" : "";
        let text = `${entry.badge} ${entry.text}${srcTag}`;
        const dur = this.#durationMs(entry);
        if (dur != null) text += ` · ${fmtDuration(dur)}`;
        const code = this.#exitCode(entry);
        if (code != null) text += ` · exit ${code}`;
        if (this.#hasLogTail(entry)) text += " …";
        rows.push({ kind: "item", entry, text, index: selector.length });
        selector.push(entries.indexOf(entry));
      }
    }
    if (rows.length === 0) rows.push({ kind: "empty", text: " 暂无后台任务或排队命令" });
    this.groups = rows;
    this.selector = selector;
    if (this.sel >= selector.length) this.sel = Math.max(0, selector.length - 1);
  }
  render(screen) {
    screen.fillRect(this.x, this.y, this.x + this.w - 1, this.y + this.h - 1, " ", { bg: T.BG });
    this.view.h = Math.max(0, this.h - 1);
    this.view.setLines(this.groups.map((row) => {
      if (row.kind === "header") return [{ t: row.text, fg: K.ACCENT, bold: true }];
      if (row.kind === "empty") return [{ t: row.text, fg: K.FAINT }];
      const sel = this.selector[this.sel] === row.index;
      return [{ t: row.text, fg: sel ? T.SELFG : K.TXT, bold: sel }];
    }));
    const selected = this.groups.findIndex(row => row.index != null && row.index === this.selector[this.sel]);
    this.view.rowBg = i => i === selected ? T.MENUSEL : undefined;
    if (this.lastSelection !== selected) this.view.reveal(selected);
    this.lastSelection = selected;
    this.view.render(screen);
    screen.text(this.x + 1, this.y + this.h - 1, truncate(' ↑↓ 选择 · Enter 详情 · q/Esc 返回聊天', this.w - 2), { fg: T.DIM });
  }
  openDetail() {
    const rowIdx = this.selector[this.sel];
    const entry = this.#entries()[rowIdx];
    if (!entry) return;
    const raw = entry.kind === "job" ? entry.job : entry.item;
    openDetailPopup(this.app, this.app.overlay, "任务详情", detailText(raw).split("\n"));
  }
  onKey(ev) {
    if (ev.type !== "key") return false;
    if (ev.name === "up" || ev.name === "down") {
      if (this.selector.length === 0) return false;
      this.sel = wrapIndex(this.sel + (ev.name === "up" ? -1 : 1), this.selector.length);
      this.app.redraw();
      return true;
    }
    if (ev.name === "enter") { this.openDetail(); return true; }
    if (ev.name === "pgup") { this.view.scroll(-this.view.h); this.app.redraw(); return true; }
    if (ev.name === "pgdn") { this.view.scroll(this.view.h); this.app.redraw(); return true; }
    return false;
  }
  onMouse(ev) {
    if (ev.type === "mouse" && ev.kind === "press" && ev.button === 0) {
      if (!this.view.inside(ev.x, ev.y)) return true;
      const line = ev.y - this.view.y + this.view.scrollY;
      const row = this.groups[line];
      if (row?.kind === "item") { this.sel = this.selector.indexOf(row.index); this.openDetail(); }
      return true;
    }
    return this.view.onMouse(ev);
  }
}

// ---- 文件/改动 (workspace change feed) ----

/** Status of one observed change, in the order the badge table below reads. */
const CHANGE_BADGE = { changed: "M", modified: "M", created: "A", added: "A", deleted: "D", removed: "D" };
const CHANGE_COLOR = { changed: "WARN", modified: "WARN", created: "OK", added: "OK", deleted: "ERR", removed: "ERR" };

/** One relative display path for an absolute Host path (falls back to the
 *  absolute path when the session workspace does not contain it). */
function relativeTo(root, path) {
  if (typeof root !== "string" || root === "" || typeof path !== "string") return path;
  const base = root.endsWith("/") ? root : `${root}/`;
  return path.startsWith(base) ? path.slice(base.length) : path;
}

/** Unified-diff / old-vs-new segments in the TUI's existing diff styling. */
function diffSegs(width, { patch = null, oldText = null, newText = null } = {}) {
  const out = [];
  if (typeof patch === "string" && patch !== "") {
    for (const line of parseUnifiedPatch(patch)) {
      const text = truncate(line.text, width);
      if (line.kind === "add") out.push([{ t: " + ", fg: K.OK }, { t: text, fg: T.GREENG }]);
      else if (line.kind === "del") out.push([{ t: " - ", fg: K.ERR }, { t: text, fg: T.PINK }]);
      else if (line.kind === "hunk") out.push([{ t: "   " }, { t: text, fg: K.ACCENT }]);
      else if (line.kind === "meta") out.push([{ t: "   " }, { t: text, fg: K.FAINT }]);
      else out.push([{ t: "   " }, { t: text, fg: K.DIM }]);
    }
    return out;
  }
  if (oldText == null && newText == null) return out;
  const before = String(oldText ?? "").split("\n");
  const after = String(newText ?? "").split("\n");
  const max = Math.max(before.length, after.length);
  for (let i = 0; i < Math.min(max, 400); i++) {
    const o = before[i], n = after[i];
    if (o === n) { out.push([{ t: "   " }, { t: truncate(o ?? "", width), fg: K.DIM }]); continue; }
    if (o !== undefined) out.push([{ t: " - ", fg: K.ERR }, { t: truncate(o, width), fg: T.PINK }]);
    if (n !== undefined) out.push([{ t: " + ", fg: K.OK }, { t: truncate(n, width), fg: T.GREENG }]);
  }
  return out;
}

/**
 * 「文件/改动」: the main-window tab fed by the Host's `workspaceFiles/changes`
 * Remote stream.
 *
 * The live contract (probed on 0.1.5-rc.2) is an OBSERVATION feed, not a diff:
 * the Host reports `{kind:"ready"}` and then `{kind:"change",
 * change:{absolutePath, version}|{absolutePath, absent:true}}` for every
 * instrumented filesystem write inside the session workspace. So this page
 * accumulates one row per touched path with the status the Host's own frames
 * imply (first observation 改动, re-observation after an absent notice 新增,
 * absent 删除) and keeps `insertions`/`deletions`/`patch` whenever a payload
 * happens to carry them. Enter reads the file's content through
 * `workspaceFiles/read` (paged), `r` re-subscribes and re-stats every row.
 * A hostile frame never throws — it is ignored.
 */
export class ChangesPage extends Widget {
  constructor(app) {
    super({ x: 0, y: 1, w: app.screen.w, h: Math.max(2, app.screen.h - 1) });
    this.app = app;
    this.entries = new Map();   // absolute path -> record
    this.order = [];            // absolute paths, most recent first
    this.sel = 0;
    this.watch = null;
    this.watching = null;
    this.notice = null;
    this.detail = null;         // { path, segs, scroll, offset, eof, loading, error }
    this.view = new ScrollView({ x: this.x, y: this.y, w: this.w, h: this.h, showScrollbar: true });
  }
  relayout(x, y, w, h) {
    this.x = x; this.y = y; this.w = w; this.h = h;
    this.view.x = x; this.view.y = y; this.view.w = w; this.view.h = h;
  }
  /** Opening the tab subscribes the feed; leaving it keeps the rows. */
  onActivate() { this.ensureWatch(); }
  root() {
    const id = this.app.currentSession;
    return this.app.sessions?.find((s) => s.sessionId === id)?.cwd ?? null;
  }
  close() {
    try { this.watch?.close?.(); } catch { /* already closed */ }
    this.watch = null;
    this.watching = null;
  }
  /** Subscribe (or re-subscribe) the Host change feed for the active session. */
  ensureWatch(force = false) {
    const id = this.app.currentSession ?? null;
    if (!force && this.watch && this.watching === id) return;
    this.close();
    this.watching = id;
    this.notice = null;
    if (!id) { this.notice = "先打开一个会话：改动流按会话的工作区订阅"; return; }
    const files = this.app.files;
    if (files?.usable !== true) {
      // Protocol detection may still be in flight at boot: wait for its answer
      // instead of claiming the surface is missing.
      const api = files?.app?.api ?? this.app.api;
      if (api?.protocol == null && typeof api?.detectProtocol === "function") {
        this.notice = "正在探测 Host 协议…";
        void api.detectProtocol().then(() => { if (this.watching === id) this.ensureWatch(true); }).catch(() => {});
        return;
      }
      this.notice = "Host 文件接口不可用（旧版 Host）：改动流需要 dsh 0.1.5";
      return;
    }
    this.watch = files.watchChanges(id, {
      onFrame: (frame) => this.onFrame(frame),
      onError: (error) => { this.notice = `改动流中断: ${error?.message ?? "unknown"}`; this.watch = null; this.app.redraw(); },
      onUnavailable: (reason) => { this.notice = `改动流不可用（${reason}）`; this.watch = null; this.app.redraw(); },
    });
  }
  /** One raw `workspaceFiles/changes` frame -> one accumulated row. */
  onFrame(frame) {
    const change = parseChangeFrame(frame);
    if (change === null) return;                    // `ready` or a hostile frame
    const previous = this.entries.get(change.path);
    const status = change.status
      ?? (change.absent ? "deleted" : previous === undefined ? "changed" : previous.status === "deleted" ? "created" : "modified");
    const record = {
      path: change.path,
      rel: relativeTo(this.root(), change.path),
      status,
      version: change.version,
      insertions: change.insertions ?? previous?.insertions,
      deletions: change.deletions ?? previous?.deletions,
      patch: change.patch ?? previous?.patch,
      bytes: previous?.bytes ?? null,
      at: Date.now(),
    };
    this.entries.set(change.path, record);
    this.order = [change.path, ...this.order.filter((p) => p !== change.path)];
    if (this.sel >= this.order.length) this.sel = Math.max(0, this.order.length - 1);
    this.app.redraw();
    // Size/version refresh is a follow-up, never a render-path request.
    if (!change.absent) {
      void this.app.files.stat(change.path).then((result) => {
        if (!result.ok) return;
        const size = result.value?.bytes;
        if (Number.isFinite(size)) { record.bytes = size; this.app.redraw(); }
      }).catch(() => {});
    }
  }
  /** `r`: re-subscribe the feed and re-stat every known path. */
  async refresh() {
    this.ensureWatch(true);
    this.notice = null;
    for (const path of [...this.order]) {
      const record = this.entries.get(path);
      if (!record) continue;
      const result = await this.app.files.stat(path);
      if (result.ok) {
        record.status = record.status === "deleted" ? "created" : record.status;
        record.version = result.value?.version ?? record.version;
        record.bytes = Number.isFinite(result.value?.bytes) ? result.value.bytes : record.bytes;
      } else if (result.missing) {
        record.status = "deleted";
      }
    }
    this.app.redraw();
  }
  /** Enter: read the file through the Host (paged) and render patch + content. */
  async openDetail() {
    const record = this.entry();
    if (!record) return;
    this.detail = { path: record.path, rel: record.rel, offset: 1, eof: false, loading: true, error: null, text: null, patch: record.patch ?? null };
    this.app.redraw();
    const page = await this.app.files.readText(record.path, { offset: 1, limit: 500 });
    if (!this.detail || this.detail.path !== record.path) return;
    this.detail.loading = false;
    if (page.ok) {
      this.detail.text = page.value.text;
      this.detail.offset = (page.value.offset ?? 1) + (page.value.lines ?? 0);
      this.detail.eof = page.value.eof !== false;
    } else {
      this.detail.error = page.missing ? "Host 上没有该文件（可能已删除）" : (page.error?.message ?? "Host 读取失败");
    }
    this.app.redraw();
  }
  /** Paged loading for a long file (detail view `PgDn`/`J` at the end). */
  async loadMore() {
    const detail = this.detail;
    if (!detail || detail.loading || detail.eof || detail.error) return;
    detail.loading = true;
    this.app.redraw();
    const page = await this.app.files.readText(detail.path, { offset: detail.offset, limit: 500 });
    if (this.detail !== detail) return;
    detail.loading = false;
    if (page.ok) {
      detail.text = `${detail.text ?? ""}${detail.text ? "\n" : ""}${page.value.text}`;
      detail.offset = (page.value.offset ?? detail.offset) + (page.value.lines ?? 0);
      detail.eof = page.value.eof !== false;
    } else {
      detail.eof = true;
      detail.error = page.error?.message ?? "Host 读取失败";
    }
    this.app.redraw();
  }
  entry() { return this.entries.get(this.order[this.sel]) ?? null; }
  #rows() {
    const rows = [];
    const width = Math.max(20, this.w - 6);
    if (this.order.length === 0) {
      rows.push([{ t: "  尚未观察到文件改动", fg: K.FAINT }]);
      rows.push([{ t: "  Host 只上报会话工作区内的插入式文件操作（write/edit 工具等）；r 重新订阅", fg: K.FAINT }]);
      return rows;
    }
    this.order.forEach((path, idx) => {
      const record = this.entries.get(path);
      if (!record) return;
      const selected = idx === this.sel;
      const fg = selected ? T.SELFG : K.TXT;
      const bg = selected ? T.MENUSEL : -1;
      const badge = CHANGE_BADGE[record.status] ?? "?";
      const counts = Number.isFinite(record.insertions) || Number.isFinite(record.deletions)
        ? ` +${record.insertions ?? 0}/-${record.deletions ?? 0}`
        : "";
      const size = Number.isFinite(record.bytes) ? ` · ${bytesLabel(record.bytes)}` : "";
      rows.push([
        { t: ` ${badge} `, fg: K[CHANGE_COLOR[record.status] ?? "WARN"], bg, bold: true },
        { t: truncate(`${record.rel}${counts}${size}`, width - 4), fg, bg, bold: selected },
      ]);
    });
    return rows;
  }
  #detailRows() {
    const detail = this.detail;
    const width = Math.max(20, this.w - 8);
    const rows = [];
    const badge = CHANGE_BADGE[this.entry()?.status] ?? "?";
    rows.push([{ t: `${badge} ${detail.rel}`, fg: K.ACCENT, bold: true, underline: true }]);
    rows.push([{ t: "" }]);
    if (detail.loading && detail.text === null) rows.push([{ t: "  读取中…", fg: K.FAINT }]);
    if (detail.error) rows.push([{ t: `  ${detail.error}`, fg: K.ERR }]);
    if (detail.patch) {
      rows.push([{ t: "  Host 提供的改动", fg: K.DIM }]);
      rows.push(...diffSegs(width, { patch: detail.patch }));
      rows.push([{ t: "" }]);
    }
    if (detail.text !== null) {
      rows.push([{ t: "  文件内容（Host 读取）", fg: K.DIM }]);
      const lines = detail.text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        rows.push([{ t: `${String(i + 1).padStart(4)} `, fg: K.FAINT }, { t: truncate(lines[i], width), fg: K.TXT }]);
      }
      rows.push([{ t: detail.eof ? "  （文件末尾）" : "  …PgDn 继续读取", fg: K.FAINT }]);
    }
    return rows;
  }
  render(screen) {
    screen.fillRect(this.x, this.y, this.x + this.w - 1, this.y + this.h - 1, " ", { bg: T.BG });
    const title = this.detail
      ? ` 文件/改动 · ${this.detail.rel}`
      : ` 文件/改动（${this.order.length}）${this.watching ? ` · 会话 ${String(this.watching).slice(0, 8)}` : ""}${this.watch ? " · 已订阅 Host 改动流" : ""}`;
    screen.text(this.x + 1, this.y, truncate(title, this.w - 2), { fg: T.ACCENT, attrs: 1 });
    this.view.y = this.y + 1;
    this.view.h = Math.max(0, this.h - (this.notice ? 3 : 2));
    this.view.rowBg = i => !this.detail && this.order.length && i === this.sel ? T.MENUSEL : undefined;
    this.view.setLines(this.detail ? this.#detailRows() : this.#rows());
    this.view.render(screen);
    if (this.notice) screen.text(this.x + 1, this.y + this.h - 2, truncate(` ${this.notice}`, this.w - 2), { fg: K.WARN });
    const foot = this.detail
      ? " j/k 滚动 · PgDn 加载更多 · h 返回列表 · q/Esc 返回聊天"
      : " ↑↓ 选择 · Enter 查看内容/diff · r 刷新 · q/Esc 返回聊天";
    screen.text(this.x + 1, this.y + this.h - 1, truncate(foot, this.w - 2), { fg: T.DIM });
  }
  onKey(ev) {
    if (ev.type !== "key") return false;
    if (this.detail) {
      // q/Esc are the App's "back to chat" keys for every pane; the detail view
      // closes with h/Backspace so both levels stay reachable.
      if (ev.name === "backspace" || (ev.name === "char" && ev.key === "h")) { this.detail = null; this.app.redraw(); return true; }
      if (ev.name === "down" || (ev.name === "char" && ev.key === "j")) { this.view.scroll(1); this.app.redraw(); return true; }
      if (ev.name === "up" || (ev.name === "char" && ev.key === "k")) { this.view.scroll(-1); this.app.redraw(); return true; }
      if (ev.name === "pgdn") {
        // Already at the last rendered line: pull the next Host page instead.
        if (!this.view.scroll(this.view.h)) void this.loadMore();
        this.app.redraw();
        return true;
      }
      if (ev.name === "pgup") { this.view.scroll(-this.view.h); this.app.redraw(); return true; }
      if (ev.name === "char" && ev.key === "g") { this.view.scroll(-this.view.lines.length); this.app.redraw(); return true; }
      if (ev.name === "char" && ev.key === "G") { this.view.scroll(this.view.lines.length); this.app.redraw(); return true; }
      return false;
    }
    if (ev.name === "up" || ev.name === "down") {
      if (this.order.length === 0) return false;
      this.sel = wrapIndex(this.sel + (ev.name === "up" ? -1 : 1), this.order.length);
      this.view.reveal(this.sel);
      this.app.redraw();
      return true;
    }
    if (ev.name === "enter") { void this.openDetail(); return true; }
    if (ev.name === "char" && ev.key === "r") { void this.refresh(); return true; }
    if (ev.name === "pgup") { this.view.scroll(-this.view.h); this.app.redraw(); return true; }
    if (ev.name === "pgdn") { this.view.scroll(this.view.h); this.app.redraw(); return true; }
    return false;
  }
  onMouse(ev) {
    if (ev.type === "mouse" && ev.kind === "press" && ev.button === 0) {
      if (this.detail || !this.view.inside(ev.x, ev.y)) return true;
      const line = ev.y - this.view.y + this.view.scrollY;
      if (line >= 0 && line < this.order.length) { this.sel = line; void this.openDetail(); }
      return true;
    }
    return this.view.onMouse(ev);
  }
}
