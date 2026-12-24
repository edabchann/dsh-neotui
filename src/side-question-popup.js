import { Popup, Input, Widget, wrapIndex } from './widgets.js';
import { Picker } from './panels.js';
import { graphemes, strWidth, truncate } from './text.js';
import { loadTuiConfig } from './config.js';
import { sideQuestionHistoryFor } from './side-question-history.js';
import { T } from './theme.js';

function wrap(value, width) {
  const lines = ['']; let cols = 0;
  for (const ch of graphemes(value)) {
    const n = strWidth(ch);
    if (ch === '\n' || cols + n > width) { lines.push(''); cols = 0; }
    if (ch !== '\n') { lines[lines.length - 1] += ch; cols += n; }
  }
  return lines;
}

function hostKey(app) {
  if (app.localHost) return 'local';
  return String(app.api?.base ?? 'unknown-host');
}

class ContextPreview extends Widget {
  constructor({ app, text, label, w, h, onConfirm, onCancel }) {
    super({ x: Math.max(0, Math.floor((app.screen.w - w) / 2)), y: Math.max(0, Math.floor((app.screen.h - h) / 2)), w, h });
    this.app = app; this.label = label; this.onConfirm = onConfirm; this.onCancel = onCancel;
    this.input = new Input({ x: this.x + 1, y: this.y + 2, w: this.w - 2, h: this.h - 5, multi: true, maxLines: Math.max(1, this.h - 5), prompt: '' });
    this.input.setValue(String(text ?? '').slice(-6000));
  }
  render(screen) {
    screen.fillRect(this.x, this.y, this.x + this.w - 1, this.y + this.h - 1, ' ', { bg: T.BG2 });
    screen.box(this.x, this.y, this.x + this.w - 1, this.y + this.h - 1, { fg: T.ACCENT, bg: T.BG2 }, '侧问上下文预览/编辑');
    screen.text(this.x + 2, this.y + 1, truncate(`${this.label} · 将发送给所选模型`, this.w - 4), { fg: T.DIM });
    Object.assign(this.input, { x: this.x + 1, y: this.y + 2, w: this.w - 2, maxLines: Math.max(1, this.h - 5) });
    this.input.render(screen);
    screen.text(this.x + 2, this.y + this.h - 2, truncate('Ctrl+Enter 确认发送 · Esc 取消', this.w - 4), { fg: T.ACCENT });
  }
  onKey(ev) {
    if (ev.type === 'key' && ev.name === 'escape') { this.onCancel?.(); return true; }
    if (ev.type === 'key' && ev.name === 'enter' && ev.ctrl) { this.onConfirm?.(this.input.value); return true; }
    if (ev.type === 'key' && ev.name === 'enter' && !ev.shift && !ev.ctrl) { this.input.insert('\n'); return true; }
    return this.input.onKey(ev);
  }
  onMouse(ev) { return this.input.onMouse(ev); }
}

class HistoryPicker extends Picker {
  constructor(opts) {
    super(opts);
    this.chosen = [];
    this.onCompare = opts.onCompare;
  }
  onKey(ev) {
    const ch = ev.type === 'text' ? String(ev.text ?? '').toLowerCase()
      : ev.name === 'char' && !ev.ctrl && !ev.alt ? String(ev.key ?? '').toLowerCase() : '';
    if (ch === ' ' || (ev.type === 'key' && ev.name === 'space')) {
      const item = this.filtered()[this.sel];
      if (item) {
        const id = item.entry.id;
        if (this.chosen.includes(id)) this.chosen = this.chosen.filter(value => value !== id);
        else if (this.chosen.length < 2) this.chosen.push(id);
        return true;
      }
    }
    if (ch === 'c' && this.chosen.length === 2) { this.onCompare?.(this.chosen); return true; }
    return super.onKey(ev);
  }
  render(screen) {
    const items = this.items;
    this.items = items.map(item => ({ ...item, label: `${this.chosen.includes(item.entry.id) ? '[✓] ' : '[ ] '}${item.label}` }));
    super.render(screen);
    this.items = items;
  }
}

class ComparePopup extends Popup {
  constructor(opts) { super(opts); this.entries = opts.entries; this.active = 0; this.rebuild(); }
  rebuild() {
    const narrow = this.w < 58;
    const left = this.entries[this.active];
    const right = this.entries[1 - this.active];
    const columnWidth = narrow ? this.w - 4 : Math.max(12, Math.floor((this.w - 6) / 2));
    const leftLines = wrap(`Q: ${left.question}\n\n${left.answer}`, columnWidth);
    const rightLines = wrap(`Q: ${right.question}\n\n${right.answer}`, columnWidth);
    const height = Math.max(leftLines.length, rightLines.length);
    this.lines = narrow
      ? [`[${this.active + 1}/2] ${new Date(left.createdAt).toLocaleString()}`, ...leftLines]
      : Array.from({ length: height }, (_, i) => `${leftLines[i] ?? ''}  │  ${rightLines[i] ?? ''}`);
    this.title = narrow ? `历史对比 · Tab 切换 · ${truncate(left.question, 24)}` : '历史结果对比 · 左右并排';
    this.scrollY = Math.min(this.scrollY, this.maxScroll());
  }
  onKey(ev) {
    if (ev.type === 'key' && (ev.name === 'tab' || ev.name === 'right' || ev.name === 'left')) {
      this.active = 1 - this.active; this.rebuild(); return true;
    }
    const handled = super.onKey(ev);
    return handled;
  }
}

/** /btw requests are single-shot, explicitly routed and never submit a turn. */
export async function askSideQuestion(app, question) {
  let raw = String(question ?? '').trim();
  const history = sideQuestionHistoryFor(hostKey(app));
  const historyOnly = raw === 'history';
  if (historyOnly) raw = '';
  let wantContext = false;
  if (raw === '--context' || raw.startsWith('--context ')) {
    wantContext = true;
    raw = raw.slice('--context'.length).trim();
  }
  if (!raw && !historyOnly) {
    app.toast('/btw <问题> 或 /btw --context <问题>；/btw history 查看本机记录');
    return;
  }
  const q = raw;
  const selection = app.api.modelSelectionFor?.(app.currentSession) ?? app.currentModel;
  const config = loadTuiConfig().btw ?? {};
  const candidates = () => app.contextCandidates?.() ?? app.chat.contextCandidates?.() ?? [];
  const w = Math.max(8, Math.min(88, app.screen.w - 4));
  const h = Math.max(5, Math.min(24, app.screen.h - 4));
  let origin = '未配置';
  if (config.mode === 'direct') { try { origin = new URL(config.baseURL).origin; } catch {} }
  const route = config.mode === 'direct' ? `直连第三方 · ${origin}` : `直连 Host · ${config.provider ?? selection?.provider ?? ''}`;
  const title = `${route} · ${config.model ?? selection?.model ?? '当前模型'} · ${truncate(q, 24)}`;
  let buffer = '', timer, generation = 0, activeController = null;
  let historyView = false;
  let popup;
  const showPopup = () => { app.overlay = popup; app.focus(popup); app.redraw(); };
  popup = new Popup({ w, h, x: Math.floor((app.screen.w - w) / 2), y: Math.floor((app.screen.h - h) / 2),
    title: `侧问 · Esc 取消 · ${title}`, lines: ['等待选择上下文…'], scrollable: true,
    onAction: button => {
      if (button?.action === 'insert') {
        if (app.overlay === popup) app.closeOverlay();
        app.insertDraft?.(buffer); return;
      }
      if (button?.action === 'context') { openContextPicker(); return; }
      if (button?.action === 'history') { openHistory(); return; }
      if (app.overlay === popup) { app.closeOverlay(); app.focus(app.chat); }
    } });
  popup.dispose = () => { clearTimeout(timer); generation++; activeController?.abort(); };
  app.overlay?.dispose?.(); showPopup();

  function draw() {
    timer = null;
    if (app.overlay !== popup) return;
    const follow = popup.scrollY === popup.maxScroll();
    popup.lines = wrap(buffer, w - 4);
    if (follow) popup.scrollY = popup.maxScroll();
    app.redraw();
  }
  function updateButtons(answerReady = true) {
    if (historyView) {
      popup.buttons = answerReady ? [{ label: '插入草稿 (i)', action: 'insert' }, { label: '返回历史 (h)', action: 'history' }] : [{ label: '返回历史 (h)', action: 'history' }];
      return;
    }
    popup.buttons = [
      ...(answerReady ? [{ label: '插入草稿 (i)', action: 'insert' }] : []),
      { label: '选择上下文 (c)', action: 'context' },
      ...(history.list().length ? [{ label: `历史 ${history.list().length} (h)`, action: 'history' }] : []),
    ];
    popup.btnIdx = 0;
  }
  async function request(contextValue = '', explicitContext = false, contextLabel = '未附加上下文') {
    const current = ++generation;
    activeController?.abort();
    activeController = new AbortController();
    const signal = activeController.signal;
    buffer = '';
    popup.lines = ['正在等待回答…']; popup.buttons = [];
    popup.title = `侧问 · ${contextLabel} · ${title}`; draw();
    try {
      const requestConfig = { ...config, includeContext: explicitContext && Boolean(contextValue) };
      const result = await app.sideQuestionRunner(q, contextValue, { selection, llm: app.llm, config: requestConfig, signal,
        onDelta: text => { if (current === generation && app.overlay === popup) { buffer += text; timer ??= setTimeout(draw, 60); } } });
      if (current !== generation || signal.aborted || app.overlay !== popup) return;
      buffer = result.answer ?? `侧问失败: ${result.err ?? '无返回'}`;
      if (result.answer) history.add(q, result.answer);
      updateButtons(Boolean(result.answer));
    } catch (e) {
      if (current !== generation || app.overlay !== popup) return;
      buffer = `侧问失败: ${e.message}`; updateButtons(false);
    } finally { clearTimeout(timer); }
    if (current !== generation || app.overlay !== popup) return;
    popup.title = `侧问 · 不自动发送 · ${contextLabel} · ${title}`; draw(); popup.scrollY = 0;
  }
  function openContextPicker() {
    const items = candidates();
    const picker = new Picker({
      x: Math.max(0, Math.floor((app.screen.w - Math.min(70, app.screen.w - 4)) / 2)), y: Math.max(0, Math.floor((app.screen.h - Math.min(18, app.screen.h - 4)) / 2)),
      w: Math.min(70, app.screen.w - 4), h: Math.min(18, app.screen.h - 4), title: '选择侧问上下文（选中后才会发送 · 尚未发送）', items,
      onPick: item => {
        if (!item) return;
        const preview = new ContextPreview({ app, text: item.text, label: item.label, w: Math.max(8, Math.min(88, app.screen.w - 2)), h: Math.max(6, Math.min(24, app.screen.h - 2)),
          onConfirm: text => { showPopup(); void request(text, Boolean(text.trim()), item.label); },
          onCancel: () => { showPopup(); } });
        app.overlay = preview; app.focus(preview); app.redraw();
      }, onCancel: showPopup,
    });
    app.overlay = picker; app.focus(picker); app.redraw();
  }
  function openHistory() {
    const items = history.list();
    if (!items.length) { app.toast?.('暂无此 Host 的侧问结果历史'); return; }
    activeController?.abort(); generation++;
    const picker = new HistoryPicker({
      x: Math.max(0, Math.floor((app.screen.w - Math.min(76, app.screen.w - 4)) / 2)), y: Math.max(0, Math.floor((app.screen.h - Math.min(20, app.screen.h - 4)) / 2)),
      w: Math.min(76, app.screen.w - 4), h: Math.min(20, app.screen.h - 4), title: '侧问历史 · 空格选两项，c 比较 · 本机只读',
      items: items.map(item => ({ label: item.question, hint: new Date(item.createdAt).toLocaleString(), keywords: item.answer.slice(0, 400), entry: item })),
      onPick: item => {
        if (!item?.entry) return;
        buffer = item.entry.answer; historyView = true;
        popup.title = `历史结果 · 不会发送或自动插入 · ${truncate(item.entry.question, 32)}`;
        updateButtons(true); showPopup(); draw(); popup.scrollY = 0;
      }, onCompare: ids => {
        const selected = ids.map(id => items.find(item => item.id === id)).filter(Boolean);
        if (selected.length !== 2) return;
        const compare = new ComparePopup({ x: Math.max(0, Math.floor((app.screen.w - Math.min(88, app.screen.w - 2)) / 2)), y: Math.max(0, Math.floor((app.screen.h - Math.min(26, app.screen.h - 2)) / 2)),
          w: Math.min(88, app.screen.w - 2), h: Math.min(26, app.screen.h - 2), entries: selected, lines: [], scrollable: true,
          buttons: [{ label: '返回历史 (Esc)', action: 'back' }, { label: '插入当前侧 (i)', action: 'insert' }],
          onAction: button => {
            if (button?.action === 'insert') { buffer = selected[0].answer; showPopup(); updateButtons(true); draw(); popup.scrollY = 0; return; }
            app.overlay = picker; app.focus(picker); app.redraw();
          } });
        const old = compare.onKey.bind(compare);
        compare.onKey = ev => {
          if (ev.type === 'text' && String(ev.text).toLowerCase() === 'i') { compare.onAction?.({ action: 'insert' }); return true; }
          return old(ev);
        };
        app.overlay = compare; app.focus(compare); app.redraw();
      }, onCancel: showPopup,
    });
    app.overlay = picker; app.focus(picker); app.redraw();
  }

  popup.onKey = function (ev) {
    if (ev.type === 'key' && ev.name === 'escape') {
      if (app.overlay === popup) { app.closeOverlay(); app.focus(app.chat); }
      return true;
    }
    const ch = ev.type === 'text' ? String(ev.text).toLowerCase() : ev.name === 'char' && !ev.ctrl && !ev.alt ? String(ev.key).toLowerCase() : '';
    if (ch === 'h') { openHistory(); return true; }
    if (ch === 'c') { openContextPicker(); return true; }
    if (ch === 'i' && popup.buttons.some(button => button.action === 'insert')) { app.insertDraft?.(buffer); app.closeOverlay(); return true; }
    return Popup.prototype.onKey.call(this, ev);
  };

  if (historyOnly) openHistory();
  else if (wantContext) openContextPicker();
  else await request('', false);
}
