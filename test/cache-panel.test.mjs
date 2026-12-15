import test from 'node:test';
import assert from 'node:assert/strict';
import { cacheExpectation, cacheFact, cacheStats, projectedCacheStats, summarizeCache } from '../src/cache-model.js';
import { CachePanel } from '../src/cache-panel.js';
import { Screen } from '../src/screen.js';
import { setTheme, themeName, T } from '../src/theme.js';

const usage = (read = 70, uncached = 20, write = 10) => ({ inputTokens: uncached, outputTokens: 30, cacheReadTokens: read, cacheWriteTokens: write });
const event = (seq, sample = usage(), provider = 'gw', model = 'm') => ({
  type: 'assistant/message', seq, data: { turn: 1, step: seq, usage: sample,
    message: { source: { kind: 'model', provider, model }, content: ['DO_NOT_KEEP'] } },
});
const summary = events => summarizeCache(events.map(cacheFact).filter(Boolean));
const key = (panel, k) => panel.onKey({ type: 'key', name: 'char', key: k });
const lines = panel => panel.lines.map(l => l.text).join('\n');
const flush = () => new Promise(resolve => setImmediate(resolve));
function setup(call, opts = {}) {
  const calls = [];
  const app = { currentSession: 's', sessionEpoch: 1, screen: new Screen(90, 28), redraw() {},
    closeFullBuffer() { this.closed = true; }, ...opts,
    api: { call(method, args, options) { calls.push({ method, args, options }); return call(method, args, options); } } };
  const panel = new CachePanel(app);
  return { panel, app, calls };
}

test('cacheStats: use disjoint buckets for usage, but legacy projection input is already inclusive', () => {
  const expected = { read: 70, write: 10, uncached: 20, input: 100, output: 30, total: 130, hit: 0.7 };
  assert.deepEqual(cacheStats(usage()), expected);
  assert.deepEqual(projectedCacheStats({ ...usage(), inputTokens: 100 }), expected);
  assert.deepEqual(projectedCacheStats({ ...usage(), uncachedInputTokens: 20 }), expected);
  assert.equal(cacheStats(usage(0, 10, 0)).hit, 0);
  assert.equal(cacheStats(usage(0, 0, 0)).hit, null);
  assert.equal(cacheStats({ ...usage(), totalTokens: 999 }).hit, null);
  assert.equal(cacheStats({ ...usage(), cacheReadTokens: -1 }).read, null);
  assert.equal(cacheStats({ ...usage(), inputTokens: Number.MAX_SAFE_INTEGER }).input, null);
});

test('pi-ai omitted cache counters stay unknown; total minus output supports a measured denominator', () => {
  const omitted = { inputTokens: 10, outputTokens: 10, totalTokens: 20 };
  assert.deepEqual(cacheStats(omitted), { input: 10, output: 10, total: 20, uncached: 10, read: null, write: null, hit: null });
  const exact = cacheStats({ ...omitted, totalTokens: 60, cacheReadTokens: 40 });
  assert.equal(exact.write, null);
  assert.equal(exact.hit, 0.8);
  const s = summary([event(10), event(11, omitted), event(12, null)]);
  assert.equal(s.current.hit, null);
  assert.equal(s.all.hit, null);
  assert.equal(s.all.read, null);
  assert.equal(s.all.sampleHit, 0.7);
  assert.equal(s.all.measured, 1);
  assert.equal(s.all.count, 3);
});

test('durable settlements take final usage chunk, replace duplicate slots and count retries once', () => {
  const stream = [usage(10), usage(25)].map(sample => ({ type: 'chunk', chunk: { type: 'usage', usage: sample } }));
  const data = { turn: 1, step: 3, stream };
  const events = [
    { type: 'assistant/live-chunk', seq: 1, data: { chunk: { type: 'usage', usage: usage(300) } } },
    { type: 'assistant/attempt', seq: 2, data },
    { type: 'llm/retry-started', seq: 3, data },
    { type: 'assistant/attempt', seq: 4, data },
    { type: 'assistant/message', seq: 5, data: { ...data, usage: usage(75), message: event(5).data.message } },
  ];
  const s = summary(events);
  assert.equal(s.all.count, 2);
  assert.equal(s.all.read, 100);
  assert.equal(s.rows[0].provider, null);
  assert.equal(s.rows[1].provider, 'gw');
  assert.equal(s.routes.length, 2);
  assert.doesNotMatch(JSON.stringify(s), /DO_NOT_KEEP|stream/);
});

test('periods weight hits by input, group by route, mark drops around successful compactions', () => {
  const events = Array.from({ length: 60 }, (_, i) => event(i, usage(90, 10, 0)));
  events.push({ type: 'compaction/start', seq: 60 }, { type: 'compaction/summary', seq: 61, data: { usage: usage(100000) } },
    { type: 'compaction/end', seq: 62, data: {} }, event(63, usage(0, 200, 0)));
  const s = summary(events);
  assert.equal(s.current.hit, 0);
  assert.equal(s.recent10.hit, 810 / 1100);
  assert.equal(s.recent50.hit, 4410 / 5100);
  assert.equal(s.all.hit, 5400 / 6200);
  assert.equal(s.routes[0].count, 61);
  assert.deepEqual(s.drops, [{ seq: 63, before: 0.9, after: 0, afterCompaction: true }]);
  assert.equal(s.compactions.length, 1);
  assert.equal(s.compactions[0].after, 0);
  const other = summary([event(1), event(2, null), event(3, usage(0)), event(4), event(5, usage(0), 'other')]);
  assert.equal(other.drops.length, 0, 'never bridge unknown data or route changes');
  assert.equal(other.routes.length, 2);
});

test('cache settings: model overrides win, incompatible flags and confidential fields are never displayed', () => {
  const profile = { api: 'openai-completions', cacheRetention: 'long', headers: { authorization: 'DO_NOT_KEEP' },
    compat: { promptCacheKeyMode: 'disabled', supportsLongCacheRetention: true, supportsCacheControlOnTools: true },
    modelOverrides: { m: { compat: { promptCacheKeyMode: 'enabled', supportsLongCacheRetention: false } } } };
  const namespaces = [{ ns: 'llm-pi-ai', value: { providers: { gw: profile } } }];
  const expected = cacheExpectation(namespaces, 'gw', 'm');
  assert.deepEqual(expected.fields, { cacheRetention: 'long', promptCacheKeyMode: 'enabled', supportsLongCacheRetention: false });
  assert.deepEqual(expected.overrides, ['promptCacheKeyMode', 'supportsLongCacheRetention']);
  assert.doesNotMatch(JSON.stringify(expected), /DO_NOT_KEEP/);
  assert.equal(cacheExpectation(namespaces, 'else', 'm'), null);
  profile.models = [{ id: 'm', compat: { promptCacheKeyMode: 'auto' } }];
  assert.equal(cacheExpectation(namespaces, 'gw', 'm').fields.promptCacheKeyMode, 'auto');
});

test('CachePanel fetches only a single fresh page until requested, deduplicates overlaps and redacts errors', async () => {
  const pages = [
    { events: [{ event: event(7) }, event(6)], hasMore: true },
    { events: [event(5), event(6)], hasMore: true },
    { events: [event(2)], hasMore: false },
  ];
  const { panel, calls } = setup(() => pages.shift(), { chat: { sessionId: 's', lastSeq: 7 } });
  await panel.load();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, { sessionId: 's', throughSeq: 7, maxMessages: 80 });
  assert.equal(panel.complete, false);
  key(panel, 'm'); await flush();
  assert.deepEqual(calls[1].args, { sessionId: 's', beforeSeq: 6, maxMessages: 80 });
  assert.equal(panel.summary.all.count, 3);
  key(panel, 'a'); await flush();
  assert.equal(panel.complete, true);
  assert.deepEqual(panel.summary.rows.map(r => r.seq), [2, 5, 6, 7]);
  assert.doesNotMatch(JSON.stringify(panel.facts), /DO_NOT_KEEP/);
  assert.ok(calls.every(c => c.method === 'session.history'));
});

test('CachePanel empty session, page bounds, non-advancing cursors and aborted continuations', async () => {
  const empty = setup(() => ({ events: [], hasMore: false }), { chat: { sessionId: 's', lastSeq: -1 } });
  await empty.panel.load();
  assert.equal(empty.calls[0].args.throughSeq, -1);
  assert.equal(empty.panel.complete, true);
  const stalled = setup(() => ({ events: [event(6)], hasMore: true }));
  await stalled.panel.load(); await stalled.panel.loadMore(true);
  assert.match(stalled.panel.notice, /未前进/);
  assert.equal(stalled.panel.complete, false);
  const bounded = setup((_, request) => ({ events: [event((request.beforeSeq ?? 80) - 1)], hasMore: true }));
  await bounded.panel.load(); await bounded.panel.loadMore(true);
  assert.equal(bounded.calls.length, 30);
  assert.equal(bounded.panel.limited, true);
  const large = setup(() => ({ events: Array(20001), hasMore: true }));
  await large.panel.load();
  assert.equal(large.panel.limited, true);
  const broken = setup(() => { throw new Error('DO_NOT_KEEP'); });
  await broken.panel.load();
  assert.match(broken.panel.notice, /失败/);
  assert.doesNotMatch(broken.panel.notice, /DO_NOT_KEEP/);
});

test('CachePanel stop, close, refresh and session changes cannot merge a stale response', async () => {
  const pending = [];
  const { panel, app, calls } = setup(() => new Promise(resolve => pending.push(resolve)));
  const first = panel.load();
  const second = panel.load();
  await first;
  assert.ok(calls[0].options.signal.aborted);
  pending[1]({ events: [event(9)], hasMore: true });
  await second;
  pending[0]({ events: [event(90)], hasMore: false });
  const more = panel.loadMore(true);
  key(panel, 's'); await more;
  assert.ok(calls[2].options.signal.aborted);
  assert.equal(panel.summary.rows[0].seq, 9);
  const stale = panel.loadMore();
  app.sessionEpoch++;
  pending[3]({ events: [event(1)], hasMore: false }); await stale;
  panel.render(app.screen);
  assert.equal(panel.summary.rows.length, 0);
  const closed = setup(() => new Promise(() => {}), { currentModel: { provider: 'gw', model: 'm' } });
  const start = closed.panel.load();
  key(closed.panel, 'q'); await start;
  assert.equal(closed.app.closed, true);
  assert.ok(closed.calls.every(c => c.options.signal.aborted));
});

test('CachePanel shows separate projection, historical evidence and config; supports narrow screens, themes and mouse', async () => {
  const { panel, app, calls } = setup(method => method === 'settings.describe'
    ? { namespaces: [{ ns: 'llm-pi-ai', value: { providers: { gw: { api: 'openai-completions', headers: { auth: 'DO_NOT_KEEP' },
      compat: { promptCacheKeyMode: 'enabled' } } } } }] }
    : { events: [event(4, { inputTokens: 10, outputTokens: 10, totalTokens: 20 }, 'gw\x1b[2J')], hasMore: false },
  { currentModel: { provider: 'gw', model: 'm' }, projections: { tokenUsage: { uncachedInputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 } } });
  await panel.load();
  assert.match(lines(panel), /Host 全会话汇总/);
  assert.match(lines(panel), /投影命中 0.0%/);
  assert.equal(panel.summary.current.hit, null);
  assert.deepEqual(calls.map(c => c.method).sort(), ['session.history', 'settings.describe']);
  const previous = themeName();
  try {
    for (const theme of ['light', 'dark']) {
      setTheme(theme);
      for (const width of [1, 19, 42, 104]) {
        const screen = new Screen(width, 10);
        panel.relayout(0, 0, width, 10);
        panel.render(screen);
        assert.equal(screen.cells[1][0].bg, T.SELBG);
      }
    }
  } finally { setTheme(previous); }
  panel.onKey({ type: 'key', name: 'pagedown' });
  assert.ok(panel.scroll > 0);
  panel.onKey({ type: 'key', name: 'pageup' });
  assert.equal(panel.scroll, 0);
  panel.onMouse({ kind: 'wheel-down', x: 3, y: 3 });
  assert.equal(panel.scroll, 3);
  panel.onMouse({ kind: 'press', button: 0, x: 100, y: 1 });
  assert.equal(panel.tab, 3);
  assert.match(lines(panel), /enabled/);
  assert.match(lines(panel), /无法证明/);
  assert.match(lines(panel), /未披露/);
  assert.doesNotMatch(lines(panel), /\x1b|DO_NOT_KEEP/);
  panel.onKey({ type: 'key', name: 'tab', shift: true });
  assert.equal(panel.tab, 2);
  panel.onKey({ type: 'text', text: '2' });
  assert.equal(panel.tab, 1);
});
