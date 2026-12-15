// A bounded, read-only snapshot of durable main-session model requests.
import { Widget, wrapIndex } from './widgets.js';
import { T } from './theme.js';
import { graphemes, graphemeWidth, strWidth, truncate, pad } from './text.js';
import { cacheFact, cacheExpectation, summarizeCache, projectedCacheStats } from './cache-model.js';

const PAGE_SIZE = 80, PAGE_LIMIT = 30, EVENT_LIMIT = 20000;
const tabs = ['概览', '请求', '模型', '配置'];
const percent = n => n == null ? '—' : `${(100 * n).toFixed(1)}%`;
const number = n => n == null ? '—' : String(n);
const route = item => `${item.provider ?? '未知供应商'} / ${item.model ?? '未知模型'}`;
const short = n => n == null ? '—' : n >= 1e9 ? `${(n / 1e9).toFixed(1)}G` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${(n / 1e3).toFixed(1)}k` : String(n);
const chart = n => {
  if (n == null) return ' '.repeat(15);
  const cells = Math.round(n * 15);
  return '━'.repeat(cells) + '┄'.repeat(15 - cells);
};

// The compatibility session.history endpoint may ignore transport abort. Stop
// waiting immediately on disposal, consume late failures, never start page N+1.
async function read(api, method, request, signal) {
  signal.throwIfAborted();
  let stop;
  const cancelled = new Promise((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
  });
  try { return await Promise.race([api.call(method, request, { signal }), cancelled]); }
  finally { signal.removeEventListener('abort', stop); }
}

export class CachePanel extends Widget {
  constructor(app) {
    super({ w: app.screen.w, h: app.screen.h });
    this.app = app;
    this.sessionId = app.currentSession;
    this.epoch = app.sessionEpoch;
    this.tab = this.scroll = 0;
    this.facts = [];
    this.summary = summarizeCache([]);
    this.host = null;
    this.lines = [];
    this.notice = '';
  }

  get active() {
    return !this.closed && this.app.currentSession === this.sessionId && this.epoch === this.app.sessionEpoch;
  }
  get height() { return Math.max(1, this.h - 4); }
  get maxScroll() { return Math.max(0, this.lines.length - this.height); }
  relayout(x, y, w, h) {
    const changed = this.w !== w;
    Object.assign(this, { x, y, w, h });
    if (changed) this.#build();
    this.scroll = Math.min(this.scroll, this.maxScroll);
  }
  dispose() {
    this.closed = true;
    this.request?.abort();
    this.settings?.abort();
    this.facts = [];
    this.lines = [];
    this.summary = summarizeCache([]);
    this.expected = null;
    this.host = null;
  }

  async load() {
    if (!this.active) return;
    this.request?.abort();
    this.settings?.abort();
    this.facts = [];
    this.summary = summarizeCache([]);
    this.scroll = this.pageCount = this.eventCount = 0;
    this.complete = this.limited = false;
    this.beforeSeq = this.expected = this.host = null;
    this.notice = this.sessionId ? '' : '请先打开会话';
    if (!this.sessionId) { this.#refresh(); return; }
    const projection = this.app.projections?.tokenUsage ?? this.app.tokenUsage;
    if (projection) this.host = projectedCacheStats(projection);
    this.#build();
    const { provider, model } = this.app.currentModel ?? {};
    this.settings = new AbortController();
    const { signal } = this.settings;
    const settings = provider ? read(this.app.api, 'settings.describe', {}, signal).then(result => {
      if (!signal.aborted && this.active) {
        this.expected = cacheExpectation(result?.namespaces, provider, model);
        this.#refresh();
      }
    }).catch(() => {}) : null;
    await Promise.all([this.loadMore(), settings]);
  }

  async loadMore(all = false) {
    if (!this.active || !this.sessionId || this.complete || this.limited || (this.request && !this.request.signal.aborted)) return;
    this.request = new AbortController();
    const { signal } = this.request;
    this.notice = '';
    try {
      do {
        this.app.redraw();
        const request = { sessionId: this.sessionId, maxMessages: PAGE_SIZE };
        if (this.beforeSeq != null) request.beforeSeq = this.beforeSeq;
        else {
          const chat = this.app.chat;
          // Inclusive durable snapshot, never lastSeq + 1 (past the Host cut).
          if (chat?.sessionId === this.sessionId && Number.isSafeInteger(chat.lastSeq) && chat.lastSeq >= -1) request.throughSeq = chat.lastSeq;
        }
        const page = await read(this.app.api, 'session.history', request, signal);
        if (signal.aborted || !this.active) return;
        if (!Array.isArray(page?.events)) throw new Error();
        if (page.events.length > EVENT_LIMIT - this.eventCount) { this.limited = true; break; }
        // Collapse overlap at page boundaries and reject a stuck cursor. Empty
        // continuations can also be swallowed Host errors, never claim success.
        const events = new Map();
        for (const record of page.events) {
          const event = record?.event ?? record;
          const seq = event?.seq;
          if (!Number.isSafeInteger(seq) || seq < 0) throw new Error();
          if (this.beforeSeq == null || seq < this.beforeSeq) events.set(seq, event);
        }
        if (!events.size && (this.pageCount || page.hasMore || request.throughSeq >= 0)) {
          this.notice = '历史分页未前进 · 结果不完整 · r 重试';
          break;
        }
        const ordered = [...events.values()].sort((a, b) => a.seq - b.seq);
        this.facts = ordered.map(cacheFact).filter(Boolean).concat(this.facts);
        this.beforeSeq = ordered[0]?.seq;
        this.eventCount += ordered.length;
        this.pageCount++;
        this.complete = !page.hasMore;
        this.limited = !this.complete && (this.pageCount >= PAGE_LIMIT || this.eventCount >= EVENT_LIMIT);
      } while (all && this.active && !this.limited && !this.complete);
    } catch {
      if (!signal.aborted && this.active) this.notice = '历史读取失败 · 结果不完整 · r 重试';
    } finally {
      if (this.active && this.request?.signal === signal) {
        this.request = null;
        this.summary = summarizeCache(this.facts);
        this.#refresh();
      }
    }
  }

  #refresh() {
    this.#build();
    this.scroll = Math.min(this.scroll, this.maxScroll);
    this.app.redraw();
  }

  #build() {
    const { rows, routes, drops, compactions, current, recent10, recent50, all } = this.summary;
    const narrow = this.w < 64;
    this.lines = [];
    const line = (text, color = 'TXT', header = false) => {
      // On a small terminal, keep the second half of a setting, explanation
      // or metric reachable by scrolling rather than hiding it in an ellipsis.
      if (narrow && this.w >= 16 && text.length * 2 >= this.w) {
        let part = '', used = 0;
        for (const g of graphemes(text)) {
          const width = graphemeWidth(g);
          if (used + width >= this.w) {
            this.lines.push({ text: part, color, header });
            part = ''; used = 0;
          }
          part += g; used += width;
        }
        text = part;
      }
      this.lines.push({ text, color, header });
    };
    const section = text => line(text, 'ACCENT', true);
    const stats = (label, value) => {
      const sample = value.hit == null && value.sampleHit != null ? `样本 ${percent(value.sampleHit)}` : percent(value.hit);
      const coverage = `${value.measured}/${value.count}`;
      line(`${pad(label, 9)} ${sample}  ${this.w >= 72 ? `${chart(value.hit ?? value.sampleHit)}  ` : ''}可算 ${coverage}`, 'BOLD');
      const input = `输入 ${number(value.input)}  未缓存 ${number(value.uncached)}`;
      const cached = `读 ${number(value.read)}  写 ${number(value.write)}`;
      if (strWidth(input + cached) + 6 <= this.w) line(`${input}   ${cached}`, 'DIM');
      else { line(input, 'DIM'); line(cached, 'DIM'); }
    };
    if (this.tab === 0) {
      section('命中率 · 按输入量加权');
      stats('本次', current);
      stats('最近 10', recent10);
      stats('最近 50', recent50);
      stats(this.complete ? '全会话' : '已载入', all);
      if (!this.complete && !this.limited && this.sessionId) line('a 扫描全会话 · m 多载入一页', 'ACCENT');
      if (!rows.length) line('暂无已结算的模型请求', 'DIM');
      line('— 表示未知或无输入，不代表零命中。', 'DIM');
      line('样本仅含读取量和输入量均可确认的请求。', 'DIM');
      if (this.host) {
        const host = this.host;
        section('Host 全会话汇总 · 打开时快照');
        line(`输入 ${number(host.input)}  未缓存 ${number(host.uncached)}`);
        line(`读 ${number(host.read)}  写 ${number(host.write)}`);
        line(`输出 ${number(host.output)}  总计 ${number(host.total)}`);
        line(`投影命中 ${percent(host.hit)} · 缺省可归零`, 'DIM');
        line('历史未披露的缓存量仍按未知处理。', 'DIM');
      }
      section(`相邻请求突降 ${drops.length} · 压缩 ${compactions.length}`);
      line('同供应商和模型下降 ≥25 个百分点，仅提示相关性。', 'DIM');
      for (const drop of drops.slice().reverse()) {
        line(`#${drop.seq}  ${percent(drop.before)} → ${percent(drop.after)}${drop.afterCompaction ? ' · 压缩后' : ''}`, 'WARN');
      }
      for (const marker of compactions.slice().reverse()) {
        line(`#${marker.seq} 压缩${marker.failed ? '失败' : '前后'}  ${percent(marker.before)} → ${percent(marker.after)}`, 'PURPLE');
      }
    } else if (this.tab === 1) {
      section('请求 · 新到旧 · # 为事件序号');
      for (const row of rows.slice().reverse()) {
        const s = row.stats;
        line(`#${row.seq}  ${percent(s.hit)}${row.afterCompaction ? ' · 压缩后' : ''}  ${route(row)}`, 'BOLD');
        if (!row.reported) line('未上报用量', 'WARN');
        else {
          const input = `输入 ${number(s.input)}  未缓存 ${number(s.uncached)}`;
          const details = `读 ${number(s.read)}  写 ${number(s.write)}  出 ${number(s.output)}`;
          if (narrow || input.length + details.length + 18 > this.w) { line(input, 'DIM'); line(details, 'DIM'); }
          else line(`${input}   ${details}`, 'DIM');
        }
      }
    } else if (this.tab === 2) {
      section('供应商 / 模型 · 按已结算请求数排序');
      for (const item of routes) {
        line(route(item), 'ACCENT');
        stats(`${item.count} 次`, item);
      }
      if (routes.some(r => !r.provider || !r.model)) line('来源缺失的请求不会归到当前模型。', 'DIM');
    } else {
      section('配置预期 · 当前模型，非历史请求');
      const config = this.expected;
      if (!config) line('未取得当前模型的显式缓存设置', 'DIM');
      else {
        const { fields, api, overrides } = config;
        line(route(config), 'BOLD');
        line(`协议 ${api ?? '目录决定或未知'}`);
        for (const [key, title] of Object.entries({ cacheRetention: '缓存保留', promptCacheKeyMode: '缓存键',
          supportsLongCacheRetention: '长期缓存能力', cacheControlFormat: '标记格式', supportsCacheControlOnTools: '工具定义标记' })) {
          if (!(key in fields) && key !== 'cacheRetention') continue;
          const value = fields[key];
          const display = typeof value === 'boolean' ? (value ? '是' : '否') : value ?? '继承';
          line(`${title}  ${display}${overrides.includes(key) ? ' · 模型覆盖' : ''}`);
        }
        if (fields.cacheRetention === 'none') line('配置要求关闭提示缓存。', 'WARN');
        else if (api?.startsWith('openai-')) {
          const mode = fields.promptCacheKeyMode;
          line(mode === 'disabled' ? '预期不发送缓存键。' : mode === 'enabled' ? '预期在缓存开启时发送缓存键。' : '缓存键发送取决于协议和网关默认值。', 'DIM');
        }
      }
      section('实际证据 · 最近已结算请求');
      const last = rows.at(-1);
      if (last) {
        line(route(last), 'BOLD');
        line(`读取 ${number(last.stats.read)}  写入 ${number(last.stats.write)}`);
        line(last.stats.read === null ? '未披露缓存读取，不能认定零命中。' : last.stats.read === 0 ? '上报读取量为零。' : '用量记录确认存在缓存读取。', 'DIM');
      } else line('暂无结算记录', 'DIM');
      line('历史无法证明实际发送了 prompt_cache_key。', 'DIM');
      line('前缀、路由和保留时间也可能影响命中。', 'DIM');
    }
    if (!rows.length && (this.tab === 1 || this.tab === 2)) line('暂无已结算请求', 'DIM');
  }

  #select(tab) {
    this.tab = wrapIndex(tab, tabs.length);
    this.scroll = 0;
    this.#refresh();
  }
  #move(d) {
    this.scroll = Math.max(0, Math.min(this.maxScroll, this.scroll + d));
    this.app.redraw();
  }
  onKey(ev) {
    const key = ev.type === 'text' ? ev.text : ev.name === 'char' ? (ev.shift ? ev.key.toUpperCase() : ev.key) : ev.name;
    if (ev.alt || ev.ctrl) return false;
    if (key === 'q' || key === 'escape') { this.dispose(); this.app.closeFullBuffer(); return true; }
    if (!this.active) return false;
    switch (key) {
      case 'tab': this.#select(this.tab + (ev.shift ? -1 : 1)); break;
      case 'h': case 'left': this.#select(this.tab - 1); break;
      case 'l': case 'right': this.#select(this.tab + 1); break;
      case '1': case '2': case '3': case '4': this.#select(Number(key) - 1); break;
      case 'j': case 'down': this.#move(1); break;
      case 'k': case 'up': this.#move(-1); break;
      case 'pageup': case 'pgup': this.#move(-this.height); break;
      case 'pagedown': case 'pgdn': this.#move(this.height); break;
      case 'g': case 'home': this.#move(-Infinity); break;
      case 'G': case 'end': this.#move(Infinity); break;
      case 'm': void this.loadMore(); break;
      case 'a': void this.loadMore(true); break;
      case 'r': void this.load(); break;
      case 's': this.request?.abort(); break;
      default: return false;
    }
    return true;
  }
  onMouse(ev) {
    if (!this.active || !this.inside(ev.x, ev.y)) return false;
    if (ev.kind === 'wheel-up' || ev.kind === 'wheel-down') this.#move(ev.kind === 'wheel-up' ? -3 : 3);
    else if (ev.kind === 'press' && ev.button === 0 && ev.y === this.y + 1) {
      this.#select(Math.min(tabs.length - 1, Math.floor((ev.x - this.x) / this.tabWidth)));
    } else return false;
    return true;
  }
  get tabWidth() { return Math.max(1, Math.floor(this.w / tabs.length)); }
  render(screen) {
    const { x, y, w, h } = this;
    if (!this.visible || w < 1 || h < 1) return;
    screen.fillRect(x, y, x + w - 1, y + h - 1, ' ', { bg: T.BG });
    const draw = (i, text, fg, bg = T.BG, bold = false, left = 0, width = w) => {
      const size = Math.min(width, w - left);
      if (i >= h || size < 1) return;
      screen.hline(x + left, x + left + size - 1, y + i, ' ', { bg });
      screen.text(x + left, y + i, truncate(text, size), { fg, bg, attrs: bold ? 1 : 0 });
    };
    if (!this.active) { this.dispose(); draw(0, '会话已变更 · q 返回', T.WARN); return; }
    const all = this.summary.all;
    draw(0, ` 缓存诊断  ${this.complete ? '全会话' : '部分'}快照 · ${all.count} 次  输入 ${short(all.input)}  命中 ${percent(all.hit)}`, T.ACCENT, T.STATUSBG, true);
    tabs.forEach((title, i) => {
      const active = i === this.tab;
      const left = i * this.tabWidth;
      draw(1, this.tabWidth >= 7 ? ` ${i + 1} ${title}` : title, active ? T.SELFG : T.DIM,
        active ? T.SELBG : T.PANEL, active, left, i === tabs.length - 1 ? w - left : this.tabWidth);
    });
    const status = this.notice || (this.request ? ` 正在读取 · ${this.pageCount} 页 · s 停止` : this.limited ? ' 达到扫描上限 · 非全会话' :
      ` ${this.pageCount ?? 0} 页 · ${this.eventCount ?? 0} 条事件${this.complete ? ' · 快照' : ` · m 加载 · a 扫描至多 ${PAGE_LIMIT} 页`}`);
    draw(2, status, this.notice || this.limited ? T.WARN : T.DIM, T.BG2);
    for (let i = 0; i < this.height && i + 3 < h - 1; i++) {
      const row = this.lines[i + this.scroll];
      if (row) draw(i + 3, ` ${row.text}`, T[row.color], row.header ? T.PANEL : T.BG, row.header);
    }
    if (h > 3) draw(h - 1, w < 48 ? ' q退出 Tab切换 r刷新 j/k滚动' : ' q/Esc 返回  Tab 切换  j/k 滚动  r 刷新  m 更多  a 全部  s 停止', T.DIM, T.STATUSBG);
  }
}
