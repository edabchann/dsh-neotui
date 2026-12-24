import { Widget, Input } from './widgets.js';
import { T } from './theme.js';
import { truncate } from './text.js';
import { formatConnectionSummary, latencyLabel } from './terminal-capabilities.js';

export function connectionLabel(app) {
  const { attempt, retryAt } = app.connectionInfo ?? {};
  const ms = app.api.latencyMs;
  switch (app.connState) {
    case 'connected': return `● 已连接${Number.isFinite(ms) ? ` ${ms}ms · ${latencyLabel(ms)}` : ''}`;
    case 'auth-failed': return '⚠ 认证失效 /connect';
    case 'connecting': return '◌ 正在连接';
    case 'reconnecting': return `◐ 重连 ${attempt ?? 1}${retryAt ? ` · ${Math.max(0,Math.ceil((retryAt-Date.now())/1000))}s` : ''}`;
    case 'degraded': case 'polling': return '⚠ 部分离线 · 轮询';
    default: return '○ 离线 /connect';
  }
}

export class ConnectionPanel extends Widget {
  constructor(app) {
    super();
    this.app = app;
    this.input = new Input({ h:1, prompt:'令牌 › ', masked:true, placeholder:'留空保留当前令牌' });
    this.layout(app.screen);
  }
  layout(screen) {
    const w = Math.min(80, screen.w >= 18 ? screen.w-2 : screen.w), h = Math.min(screen.h, 10);
    const x = Math.floor((screen.w-w)/2), y = Math.floor((screen.h-h)/2);
    Object.assign(this,{x,y,w,h});
    Object.assign(this.input,{x:x+2,y:y+Math.max(0,Math.min(6,h-3)),w:Math.max(1,w-4),bg:T.PANEL});
  }
  dispose() { this.input.setValue(''); this.input.undoStack = []; this.input.redoStack = []; }
  render(s) {
    this.layout(s);
    const {x,y,w,h,app} = this;
    s.fillRect(x,y,x+w-1,y+h-1,' ',{bg:T.BG2});
    if (w < 14 || h < 4) { s.text(x,y,truncate('连接管理 · 请扩大终端',w),{fg:T.ACCENT}); return; }
    s.box(x,y,x+w-1,y+h-1,{fg:T.ACCENT,bg:T.BG2},'连接管理');
    const row = (i,text,fg=T.TXT)=>s.text(x+2,y+i,truncate(text,w-4),{fg});
    let address; try { address = new URL(app.api.base).origin; } catch { address = 'Host'; }
    if (h >= 5) row(1,`${address}  ${connectionLabel(app)}`, T.ACCENT);
    if (h >= 7) row(2,`工作区：${app.localHost ? '允许本机访问' : '远端 Host（本地 Git 已禁用）'}`);
    if (h >= 6) row(h === 6 ? 2 : 3,'重连会取消当前请求，未确认送达的消息请在 /outbox 中核对。',T.WARN);
    if (h >= 8) row(4,app.connectionSummary ? formatConnectionSummary(app.connectionSummary) : '新令牌仅在本次运行生效，不写入历史。',app.connectionSummary ? T.OK : T.DIM);
    this.input.render(s);
    row(h-2,'Enter 重新连接 · Esc 返回',T.DIM);
  }
  onMouse(ev) {
    if (this.w >= 14 && this.h >= 4 && this.input.inside(ev.x,ev.y)) this.input.onMouse(ev);
    return true;
  }
  onKey(ev) {
    if (ev.name === 'escape') this.app.closeOverlay();
    else if (ev.name === 'enter') {
      const token = this.input.value.trim() || undefined;
      this.app.closeOverlay();
      this.app.api.reconnect?.({ token });
      this.app.toast('正在重连…');
      void this.app.refreshSessions();
    } else if (ev.type === 'paste') this.input.insert(ev.text.trim());
    else this.input.onKey(ev);
    return true;
  }
}
