import { Widget, wrapIndex } from './widgets.js';
import { T } from './theme.js';
import { truncate } from './text.js';
import { jobLabel } from './state/outbox.js';

export class OutboxPanel extends Widget {
  constructor(app) { super({ x: 0, y: 0, w: app.screen.w, h: app.screen.h }); this.app = app; this.sel = 0; }
  items() { return [...this.app.chat.outbox.jobs.values()]; }
  #select(items, index) {
    this.sel = Math.max(0, Math.min(items.length - 1, index));
    const id = items[this.sel]?.requestId;
    if (id !== this.selectedId) this.armed = null;
    this.selectedId = id;
  }
  render(screen) {
    const items = this.items();
    const index = items.findIndex(job => job.requestId === this.selectedId);
    this.#select(items, index < 0 ? this.sel : index);
    const w = Math.min(96, screen.w >= 10 ? screen.w - 2 : screen.w), h = Math.min(screen.h, 16);
    const x = Math.floor((screen.w - w) / 2), y = Math.floor((screen.h - h) / 2);
    Object.assign(this, { x, y, w, h });
    this.rowIds = [];
    screen.fillRect(x,y,x+w-1,y+h-1,' ',{bg:T.BG2});
    screen.box(x,y,x+w-1,y+h-1,{fg:T.ACCENT,bg:T.BG2},truncate(`发件箱 · ${items.length}`,w-5));
    if (h < 4 || w < 6) return;
    const line = (i, text, fg = T.TXT) => screen.text(x+2,y+i,truncate(text,w-4),{fg});
    if (!items.length) line(h > 4 ? 2 : 1, '全部消息已送达', T.FAINT);
    const count = Math.max(1, h - 5);
    const start = Math.max(0, this.sel - count + 1);
    items.slice(start,start+count).forEach((j,i) => {
      const selected = start+i === this.sel;
      this.rowIds.push(j.requestId);
      if (selected) screen.hline(x+1, x+w-2, y+i+1, ' ', { bg:T.MENUSEL });
      line(i+1, `${selected?'›':' '} ${j.sessionId.slice(0,8)} · ${jobLabel(j)} · ${j.text.replace(/\s+/g,' ') || '仅附件'}`, selected ? T.SELFG : T.TXT);
    });
    const job = items[this.sel];
    if (h >= 6 && job?.error) line(h-4, job.error, T.ERR);
    if (h >= 5 && job?.uncertain) line(h-3,'回执未知，请先核对是否已送达。重试将复用请求 ID。',T.WARN);
    screen.hline(x+1, x+w-2, y+h-2, ' ', { bg:T.PANEL });
    line(h-2, this.armed ? '再按一次相同按键确认操作' : 'j/k 选择 · r 重试 · e 取回编辑 · d 丢弃 · Esc 关闭', T.DIM);
  }
  onMouse(ev) {
    if (!this.inside(ev.x, ev.y)) return true;
    if (ev.kind === 'wheel-up' || ev.kind === 'wheel-down') return this.onKey({ name: ev.kind === 'wheel-up' ? 'up' : 'down' });
    if (ev.kind === 'press' && ev.button === 0 && ev.x > this.x && ev.x < this.x + this.w - 1) {
      this.armed = null;
      // A job can finish between drawing and clicking. Never select a different job by stale index.
      const id = this.rowIds?.[ev.y - this.y - 1];
      const items = this.items();
      const index = id == null ? -1 : items.findIndex(job => job.requestId === id);
      if (index >= 0) this.#select(items, index);
    }
    return true;
  }
  onKey(ev) {
    const key = ev.type === 'text' ? ev.text : ev.name === 'char' ? ev.key : ev.name;
    // Acknowledgements can reorder the live Map between frames. Commands must
    // target the selected request, never a replacement at its former index.
    const items = this.items(), index = items.findIndex(job => job.requestId === this.selectedId);
    const job = items[index];
    const confirm = this.armed === job?.requestId + key;
    this.armed = null;
    if (key === 'escape' || key === 'q') this.app.closeOverlay();
    else if (items.length && ['j','k','up','down'].includes(key)) {
      const from = index < 0 ? this.sel : index;
      this.#select(items, wrapIndex(from + (key === 'up' || key === 'k' ? -1 : 1), items.length));
    }
    else if (job?.state === 'failed' && ['d','e','r'].includes(key)) {
      if (!confirm && (key === 'd' || job.uncertain)) this.armed = job.requestId + key;
      else if (key === 'r') void this.app.chat.outbox.retry(job);
      else if (key === 'd') this.app.chat.outbox.discard(job);
      else void this.restore(job);
    }
    this.app.redraw(); return true;
  }
  async restore(job) {
    const { app } = this;
    if (app.currentSession !== job.sessionId) await app.openSession(job.sessionId);
    if (app.currentSession !== job.sessionId || app.overlay !== this) return;
    const { chat } = app;
    if (chat.input.value || chat.attachments.length) return app.toast('请先处理当前草稿，未覆盖输入');
    if (!chat.outbox.discard(job)) return;
    chat.attachments.push(...job.attachments); chat.clipboardImages.push(...job.images);
    chat.input.setValue(job.text);
    app.closeOverlay(); app.focus(chat.input); app.redraw();
  }
}
