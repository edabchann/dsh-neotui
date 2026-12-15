// Invoked only by provider-cache-live.py with an isolated Host and fixture.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { Api } from '../src/api.js';
import { App } from '../src/views.js';
import { ModelPanel } from '../src/panels.js';
import { Screen } from '../src/screen.js';

const { port, token, stub, protocol } = JSON.parse(readFileSync(0, 'utf8'));
assert.ok(Number.isInteger(port) && Number.isInteger(stub));
const api = new Api({ base: `http://127.0.0.1:${port}`, token });
const app = new App({ api, screen: new Screen(140, 36), term: { output: { write() {} } }, log() {} });
async function until(predicate, message) {
  for (let i = 0; i < 100; i++) {
    const value = await predicate();
    if (value) return value;
    await delay(100);
  }
  throw new Error(message);
}
const ns = async () => (await api.call('settings.describe')).namespaces.find(n => n.ns === 'llm-pi-ai');
try {
  assert.equal(await api.detectProtocol(), protocol);
  const { revision } = await ns();
  const provider = 'mock-gw', model = 'test-chat';
  const gateway = { api: 'openai-completions', apiKeyEnv: 'EXAMPLE_TEST_KEY', baseURL: `http://127.0.0.1:${stub}/v1`,
    models: [{ id: model }], compat: { supportsUsageInStreaming: true } };
  await api.call('credentials.set', { ref: gateway.apiKeyEnv, value: 'stub-only' });
  await api.call('settings.mutate', { ns: 'llm-pi-ai', expectedRevision: revision, ops: [
    { op: 'set', path: ['providers', provider], value: gateway },
    { op: 'set', path: ['providers', 'mock-google'], value: { api: 'google-generative-ai', baseURL: gateway.baseURL, models: [{ id: 'test-google' }] } },
  ] });
  const panel = new ModelPanel(app);
  await panel.load();
  const key = name => panel.onKey({ type: 'key', name });
  panel.sel = panel.routes.indexOf(provider);
  assert.ok(panel.sel >= 0);
  key('enter');
  const choose = (field, value) => {
    for (let i = 0; i < 6; i++) {
      panel.formIdx = panel.formItems.findIndex(it => it.key === field);
      assert.ok(panel.formIdx >= 0, `missing ${field}`);
      if (panel.formItems[panel.formIdx].value === value) return;
      key('tab');
    }
    assert.fail(`unreachable ${field}`);
  };
  choose('cacheRetention', 'short');
  if (api.current) choose('compat.promptCacheKeyMode', 'enabled');
  else assert.ok(!panel.formItems.some(it => it.key === 'compat.promptCacheKeyMode'));
  panel.formIdx = panel.formItems.findIndex(it => it.label.includes('高级设置'));
  assert.ok(panel.formIdx >= 0); key('enter');
  choose('transport', 'sse');
  panel.formIdx = panel.formItems.findIndex(it => it.label.includes('保存配置'));
  assert.ok(panel.formIdx >= 0); key('enter');
  const saved = await until(async () => {
    const route = (await ns()).user.providers[provider];
    return route.cacheRetention === 'short' && route;
  }, 'provider form did not save');
  assert.equal(saved.compat.supportsUsageInStreaming, true);
  assert.equal(saved.transport, 'sse');
  assert.equal(saved.compat.promptCacheKeyMode, api.current ? 'enabled' : undefined);
  console.log('PASS Host schema, Google alongside Chat, form save and reload');

  const { sessionId } = await api.call('session.create', { cwd: process.cwd() });
  await api.call('session.selectModel', { sessionId, provider, model });
  await api.call('session.prompt', { sessionId, mode: 'queue', content: [{ type: 'text', text: 'test' }] });
  const { projections } = await until(async () => {
    const item = (await api.call('session.list')).items.find(row => row.sessionId === sessionId);
    return !item?.running && item?.projections?.values?.tokenUsage?.cacheReadTokens > 0 && item;
  }, 'fixture stream did not settle');
  app.currentSession = app.chat.sessionId = sessionId;
  app.currentModel = { provider, model };
  app.chat.lastSeq = projections.asOfSeq;
  app.projections = projections.values;
  app.chat.send('/cache');
  const cache = app.fullBuffer;
  await until(() => !cache.request && cache.expected, 'cache snapshot did not load');
  assert.ok(cache.complete, cache.notice);
  assert.equal(cache.summary.current.hit, 0.75);
  assert.equal(cache.summary.current.input, 100);
  assert.equal(cache.summary.current.total, 110);
  assert.equal(cache.expected.fields.cacheRetention, 'short');
  app.renderFrame();
  assert.match(app.screen.prev.map(row => row.map(cell => cell.ch).join('')).join('\n'), /75\.0%/);
  app.closeFullBuffer();
  console.log('PASS /cache reads durable usage: 75 cached / 100 input, 110 total');
} finally {
  api.close();
}
