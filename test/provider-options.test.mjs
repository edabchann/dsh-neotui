import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ModelPanel } from '../src/panels.js';
import { providerFields, parseHeader } from '../src/provider-options.js';

const APIs = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'];
const gateway = { api: APIs[0], baseURL: 'https://example.invalid/v1', models: [{ id: 'a' }] };
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixtureSchema(apis = APIs) {
  const refs = {};
  let next = 0;
  const ref = node => { refs[++next] = node; return next; };
  const object = dict => ref({ type: 'object', dict });
  const literal = value => ref({ type: 'const', value });
  const choice = values => ref({ type: 'union', list: values.map(literal) });
  const quantity = (min, max, fallback) => ref({ type: 'number', meta: { min, max, default: fallback } });
  const bool = ref({ type: 'boolean' });
  const compat = object({ supportsLongCacheRetention: bool, supportsDeveloperRole: bool, supportsStore: bool,
    supportsStrictMode: bool, promptCacheKeyMode: choice(['auto', 'enabled', 'disabled']) });
  const backoff = object({ initialDelayMs: quantity(1, 5000, 500), maxDelayMs: quantity(1, 10000, 10000), jitterRatio: quantity(0, 1, 0.1) });
  const retryPolicy = ref({ type: 'union', list: [object({ mode: literal('normal'), maxRetries: quantity(0, 10), backoff }), object({ mode: literal('always'), backoff })] });
  const profile = object({ api: choice(apis), compat, retryPolicy,
    models: ref({ type: 'array', inner: object({ compat }) }), cacheRetention: choice(['short', 'long', 'none']),
    transport: choice(['sse', 'auto']), timeoutMs: quantity(0), maxRequestImages: quantity(1, 100, 50),
    imageOffloadCountQuantum: quantity(1), maxRequestImageBytes: quantity(1), requestImageBudgetCount: quantity(1),
    headers: ref({ type: 'dict', inner: ref({ type: 'string' }) }) });
  return { uid: object({ providers: ref({ type: 'dict', inner: profile }) }), refs };
}

async function editor({ user = gateway, base, others, schema = fixtureSchema(), writable = true, discovery, mutate } = {}) {
  const calls = [];
  const app = { screen: { w: 120, h: 45 }, toast(t) { this.message = t; }, focus() {}, redraw() {}, closeOverlay() { this.overlay = null; },
    api: { current: true, async call(method, payload) {
      calls.push([method, structuredClone(payload)]);
      if (method === 'settings.describe') return { writable, namespaces: [{ ns: 'llm-pi-ai', schema, revision: 4,
        user: { providers: { gw: user, ...others } }, base: { providers: { gw: base } }, value: { providers: { gw: { ...base, ...user }, ...others } } }] };
      if (method === 'llm.providers') return { providers: [{ provider: 'gw', settingsNs: 'llm-pi-ai', declared: true, settingsPath: ['providers', 'gw'] }] };
      if (method === 'settings.mutate') return mutate ? mutate(payload) : { revision: 5 };
      if (method === 'llm.discoverModels') return discovery?.(payload) ?? { models: [] };
      return {};
    } } };
  const panel = new ModelPanel(app); await panel.load();
  const press = name => panel.onKey({ type: 'key', name });
  press('enter');
  const rows = () => panel.sub ? panel.subItems : panel.formItems;
  const select = (match, key = 'enter') => {
    const index = rows().findIndex(it => typeof match === 'string' ? it.key === match : match.test(it.label));
    assert.notEqual(index, -1, String(match));
    if (panel.sub) panel.sub.cursor = index; else panel.formIdx = index;
    press(key);
  };
  const edit = (field, text) => { select(field); app.overlay.input.setValue(text); app.overlay.onKey({ type: 'key', name: 'enter' }); };
  const save = async () => { select(/保存配置/); await tick(); };
  return { app, panel, calls, rows, select, press, edit, save, writes: () => calls.filter(([m]) => m === 'settings.mutate').map(([,p]) => p) };
}

test('effective inherited protocol, endpoint and models validate; unrelated routes are untouched', async () => {
  const { panel, select, save, writes } = await editor({ base: gateway, user: {}, others: { google: { api: APIs[3] }, future: { api: 'future-protocol' } } });
  select('cacheRetention'); await save();
  assert.deepEqual(writes(), [{ ns: 'llm-pi-ai', expectedRevision: 4, ops: [{ op: 'set', path: ['providers', 'gw', 'cacheRetention'], value: 'short' }] }]);
  assert.deepEqual(panel.providers.gw, { cacheRetention: 'short' });
});

test('protocol options use the connected schema, not a hard-coded local version', async () => {
  const apis = ['google-generative-ai', 'future-protocol'];
  const schema = fixtureSchema(apis);
  const fields = providerFields(schema, ['providers', 'gw']);
  assert.deepEqual(fields.get('retryPolicy.mode').values, ['normal', 'always']);
  assert.deepEqual(fields.get('api').values, apis);
  const { rows, panel, select, save, writes } = await editor({ schema, user: { ...gateway, api: apis[0] } });
  assert.deepEqual(rows().find(it => it.key === 'api').cycle, apis);
  assert.equal(rows().some(it => it.key === 'compat.supportsLongCacheRetention'), false);
  select(/高级设置/); assert.ok(rows().some(it => it.key === 'compat.supportsStrictMode'));
  select('api', 'tab'); assert.equal(panel.providers.gw.api, apis[1]); await save();
  assert.deepEqual(writes()[0].ops, [{ op: 'set', path: ['providers', 'gw', 'api'], value: apis[1] }]);
});

test('protocol round trip restores provider and model fields; destructive save needs confirmation', async () => {
  const user = { ...gateway, compat: { supportsStore: true, supportsDeveloperRole: false }, models: [{ id: 'a', compat: { promptCacheKeyMode: 'enabled', supportsStore: false } }] };
  const { panel, select, press, save, writes, app } = await editor({ user });
  select('api', 'tab'); assert.deepEqual(panel.providers.gw.compat, { supportsDeveloperRole: false });
  assert.deepEqual(panel.providers.gw.models[0].compat, { promptCacheKeyMode: 'enabled' });
  press('tab'); press('tab'); press('tab');
  assert.deepEqual(panel.providers.gw, user);
  select('api', 'tab'); await save(); assert.equal(writes().length, 0);
  await app.overlay.onAction({ action: 'cancel' }); assert.equal(writes().length, 0);
  await save(); await app.overlay.onAction({ action: 'delete' });
  assert.equal(writes().length, 1);
  assert.equal(writes()[0].ops.some(op => JSON.stringify(op).includes('supportsStore')), false);
});

test('model-level cache keys use copy-on-write, restore inheritance and never write model cacheRetention', async () => {
  const base = { ...gateway, compat: { promptCacheKeyMode: 'enabled' } };
  const { panel, rows, select, press, save, writes } = await editor({ user: {}, base });
  select(/模型管理/); panel.sub.cursor = rows().findIndex(it => it.kind === 'model'); press('enter');
  assert.equal(rows().some(it => it.key === 'model.0.cacheRetention'), false);
  const mode = 'model.0.compat.promptCacheKeyMode';
  assert.equal(rows().find(it => it.key === mode).value, '继承 (enabled)');
  select(mode, 'tab'); assert.equal(panel.providers.gw.models[0].compat.promptCacheKeyMode, 'auto');
  assert.equal(base.models[0].compat, undefined);
  press('tab'); press('tab'); press('tab'); assert.deepEqual(panel.providers.gw, {});
  select(mode); press('escape'); await save();
  assert.deepEqual(writes()[0].ops, [{ op: 'set', path: ['providers', 'gw', 'models'], value: [{ id: 'a', compat: { promptCacheKeyMode: 'auto' } }] }]);
});

test('network, retry, image budgets and compat are typed; validation runs locally before mutation', async () => {
  const { app, panel, rows, select, edit, save, writes } = await editor();
  select(/高级设置/); select('transport', 'tab'); edit('timeoutMs', '0');
  assert.equal(rows().some(it => it.key === 'requestImageMaxDimension'), false);
  edit('retryPolicy.maxRetries', '0'); edit('retryPolicy.backoff.jitterRatio', '1.1');
  assert.match(app.message, /0–1/); edit('retryPolicy.backoff.jitterRatio', '0.25');
  edit('retryPolicy.backoff.maxDelayMs', '10'); await save(); assert.match(app.message, /重试初始等待/);
  edit('retryPolicy.backoff.initialDelayMs', '1'); edit('maxRequestImages', '1'); edit('imageOffloadCountQuantum', '2');
  select(/本地校验/); assert.match(app.message, /卸载图片/);
  edit('imageOffloadCountQuantum', '1'); edit('maxRequestImageBytes', '100'); edit('requestImageBudgetCount', '26');
  await save(); assert.match(app.message, /图片总预算/); assert.equal(writes().length, 0);
  edit('requestImageBudgetCount', '25'); select('compat.supportsStore'); select('compat.supportsStore');
  await save(); assert.equal(writes().length, 1); const draft = panel.providers.gw;
  assert.equal(draft.transport, 'sse'); assert.equal(draft.timeoutMs, 0); assert.equal(draft.compat.supportsStore, false);
  assert.deepEqual(draft.retryPolicy, { mode: 'normal', maxRetries: 0, backoff: { initialDelayMs: 1, maxDelayMs: 10, jitterRatio: 0.25 } });
});

test('public headers are write-only, reject secret or injected values and never resend sibling credentials', async () => {
  const headers = { Authorization: 'sensitive', 'X-Title': 'old-title' };
  const { app, panel, rows, select, edit, save, writes } = await editor({ user: { ...gateway, headers } });
  select(/高级设置/); select('headers');
  assert.equal(app.overlay.input.value, ''); assert.equal(app.overlay.masked, true);
  assert.doesNotMatch(JSON.stringify(rows()), /sensitive|old-title/);
  app.overlay.onKey({ type: 'key', name: 'escape' });
  for (const text of ['Authorization: sensitive', 'X-Title: sk-sensitive', 'X-Title: OK\r\nInjected: 1', 'HTTP-Referer: https://test.invalid/?key=token']) assert.throws(() => parseHeader(text));
  edit('headers', 'X-Title: new-title'); await save();
  assert.deepEqual(writes()[0].ops, [{ op: 'set', path: ['providers', 'gw', 'headers', 'X-Title'], value: 'new-title' }]);
  edit('headers', 'x-title:'); await save();
  assert.deepEqual(writes()[1].ops, [{ op: 'unset', path: ['providers', 'gw', 'headers', 'X-Title'] }]);
  assert.equal(panel.providers.gw.headers.Authorization, 'sensitive');
});

test('copy is a detached unsaved draft without destination, headers, credential or plugin secrets', async () => {
  const user = { ...gateway, headers: { Authorization: 'private' }, apiKeyEnv: 'PRIVATE_KEY', compat: { chatTemplateArgs: { credential: 'private' }, supportsStrictMode: true } };
  const { panel, select, writes } = await editor({ user });
  select(/复制为自定义/); const target = panel.providers[panel.draftRoute];
  assert.equal(target.baseURL, undefined); assert.equal(target.headers, undefined); assert.equal(target.apiKeyEnv, undefined);
  assert.doesNotMatch(JSON.stringify(target), /private/i); assert.deepEqual(target.models, gateway.models);
  target.models[0].id = 'other'; assert.equal(panel.providers.gw.models[0].id, 'a'); assert.equal(writes().length, 0);
});

test('read-only schema options cannot be edited, including keyboard shortcuts and copy', async () => {
  const { panel, select, app, writes } = await editor({ writable: false });
  select(/高级设置/); select('transport', 'tab'); select('headers'); select('timeoutMs'); select(/复制为自定义/);
  assert.match(app.message, /只读/); assert.equal(app.overlay, undefined);
  assert.deepEqual(panel.providers, { gw: gateway }); assert.equal(writes().length, 0);
});

test('schema-supported Anthropic discovery and failed saves never echo raw upstream messages', async () => {
  const { app, select, save, calls, press } = await editor({ user: { ...gateway, api: APIs[2] },
    discovery: () => { throw new Error('401 private'); }, mutate: () => { throw new Error('revision conflict private'); } });
  select(/模型管理/); select(/自动发现/); await tick();
  assert.equal(calls.filter(([m]) => m === 'llm.discoverModels').length, 1);
  assert.match(app.message, /认证/); assert.doesNotMatch(app.message, /private/);
  press('escape'); select('cacheRetention'); await save();
  assert.match(app.message, /revision conflict/); assert.doesNotMatch(app.message, /private/);
});

test('a changed endpoint cannot receive previously stored credentials during unsaved discovery', async () => {
  const { app, select, save, calls, press, edit } = await editor({ user: { ...gateway, apiKeyEnv: 'STORED_KEY' } });
  edit('baseURL', 'https://next.invalid'); select(/模型管理/); select(/自动发现/); await tick();
  assert.match(app.message, /已存凭据/);
  assert.equal(calls.some(([method]) => method === 'llm.discoverModels'), false);
  press('escape'); await save(); select(/模型管理/); select(/自动发现/); await tick();
  assert.equal(calls.find(([method]) => method === 'llm.discoverModels')[1].baseURL, 'https://next.invalid');
});
