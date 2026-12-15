import { Popup } from './widgets.js';
import { graphemes, strWidth, truncate } from './text.js';
import { loadTuiConfig } from './config.js';

function wrap(value, width) {
  const lines = ['']; let cols = 0;
  for (const ch of graphemes(value)) {
    const n = strWidth(ch);
    if (ch === '\n' || cols+n > width) { lines.push(''); cols = 0; }
    if (ch !== '\n') { lines[lines.length-1] += ch; cols += n; }
  }
  return lines;
}

export async function askSideQuestion(app, question) {
  const q = String(question ?? '').trim();
  if (!q) return app.toast('/btw <问题> — 请输入问题');
  const selection = app.api.modelSelectionFor?.(app.currentSession) ?? app.currentModel;
  const config = loadTuiConfig().btw ?? {};
  const controller = new AbortController();
  const context = app.chat.nodes.filter(n => n.kind === 'user' || n.kind === 'assistant')
    .slice(-6).flatMap(n => n.kind === 'user' && n.text != null ? [n.text]
      : n.blocks?.filter(b => (b.kind ?? b.type) === 'text').map(b => b.text) ?? []).join('\n').slice(-6000);
  const w = Math.max(8,Math.min(88, app.screen.w-4)), h = Math.max(5,Math.min(24,app.screen.h-4));
  let origin = '未配置';
  if (config.mode === 'direct') { try { origin = new URL(config.baseURL).origin; } catch {} }
  const route = config.mode === 'direct' ? `直连 ${origin}` : `Host ${config.provider ?? selection?.provider ?? ''}`;
  const title = `${route} · ${config.model ?? selection?.model ?? '当前模型'} · ${truncate(q,24)}`;
  const popup = new Popup({ w, h, x: Math.floor((app.screen.w-w)/2), y: Math.floor((app.screen.h-h)/2),
    title: `侧问 · Esc 取消 · ${title}`, lines: ['正在等待回答…'], scrollable: true,
    onAction: () => { if (app.overlay === popup) { app.closeOverlay(); app.focus(app.chat); } } });
  let buffer = '', timer;
  popup.dispose = () => { clearTimeout(timer); controller.abort(); };
  app.overlay?.dispose?.(); app.overlay = popup; app.focus(popup); app.redraw();
  function draw() {
    timer = null;
    if (app.overlay !== popup) return;
    const follow = popup.scrollY === popup.maxScroll();
    popup.lines = wrap(buffer, w-4);
    if (follow) popup.scrollY = popup.maxScroll();
    app.redraw();
  }
  try {
    const result = await app.sideQuestionRunner(q, context, { selection, llm: app.llm, config, signal: controller.signal,
      onDelta: text => { buffer += text; timer ??= setTimeout(draw, 60); } });
    if (controller.signal.aborted || app.overlay !== popup) return;
    buffer = result.answer ?? `侧问失败: ${result.err ?? '无返回'}`;
  } catch (e) { buffer = `侧问失败: ${e.message}`; }
  finally { clearTimeout(timer); }
  if (app.overlay !== popup) return;
  popup.title = `侧问 · ↑↓ 滚动 · Esc 关闭 · ${title}`;
  draw(); popup.scrollY = 0;
}
