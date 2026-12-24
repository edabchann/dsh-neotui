import test from 'node:test';
import assert from 'node:assert/strict';
import { CompatPanel, COMPAT_PROBES, diagnosticError, probeCompat, redactDiagnosticError } from '../src/compat-panel.js';
import { ChatView } from '../src/views.js';
import { Screen } from '../src/screen.js';
import { SLASH_COMMANDS } from '../src/commands.js';

const flush = () => new Promise(resolve => setImmediate(resolve));

test('compat probes are read-only metadata calls and never model prompts', () => {
  assert.deepEqual(COMPAT_PROBES.map(probe => probe.id), [
    'host.describe', 'session.list', 'workspace.list', 'settings.describe', 'llm.models',
  ]);
  assert.ok(COMPAT_PROBES.every(probe => ['host.describe', 'session.list', 'workspace.list', 'settings.describe', 'llm.models'].includes(probe.id)));
  assert.ok(SLASH_COMMANDS.some(command => command.name === '/compat'));
  assert.ok(SLASH_COMMANDS.some(command => command.name === '/diagnose'));
});

test('diagnostic errors redact tokens, cookies, headers, URLs and control bytes', () => {
  const error = new Error('Bearer sk-secret-123 cookie=abc; authorization: "xyz" https://example.invalid/api?token=leak\u001b[2J');
  const text = redactDiagnosticError(error);
  assert.doesNotMatch(text, /sk-secret|abc|xyz|leak|example\.invalid|\x1b/);
  assert.ok(text.length <= 180);
  assert.match(diagnosticError(Object.assign(new Error('connection failed'), { code: 'transport', status: 503 })), /^transport:/);
});

test('probeCompat detects version and records bounded statuses without retaining values', async () => {
  const calls = [];
  const api = {
    protocol: null,
    async detectProtocol() { this.protocol = '0.1.5'; return this.protocol; },
    async call(method, payload, options) {
      calls.push({ method, payload, options });
      if (method === 'host.describe') return { dshVersion: 'v0.4.2', provider: 'secret-provider', model: 'secret-model' };
      if (method === 'session.list') return { sessions: [{ prompt: 'must not retain' }] };
      if (method === 'workspace.list') throw Object.assign(new Error('Bearer sk-hidden'), { code: 'gateway/lookup-not-found', status: 404 });
      if (method === 'settings.describe') throw Object.assign(new Error('cookie=hidden'), { code: 'http', status: 500 });
      return { groups: [{ id: 'secret-provider', models: [{ id: 'secret-model' }] }] };
    },
  };
  const result = await probeCompat(api);
  assert.equal(result.version, '0.4.2');
  assert.equal(result.protocol, '0.1.5');
  assert.deepEqual(result.probes.map(item => [item.id, item.status]), [
    ['host.describe', 'ok'], ['session.list', 'ok'], ['workspace.list', 'unsupported'],
    ['settings.describe', 'error'], ['llm.models', 'ok'],
  ]);
  assert.doesNotMatch(JSON.stringify(result), /secret-provider|secret-model|must not retain|sk-hidden|hidden/);
  assert.deepEqual(calls.map(call => call.method), COMPAT_PROBES.map(probe => probe.id));
  assert.ok(calls.every(call => call.payload && Object.keys(call.payload).length === 0));
  assert.ok(calls.every(call => call.options?.signal));
});

test('ChatView routes /compat and /diagnose to the read-only panel', async () => {
  const opened = [];
  const app = {
    screen: new Screen(72, 16),
    api: { protocol: '0.3', async detectProtocol() { return '0.3'; }, async call() { return {}; } },
    openFullBuffer(panel) { opened.push(panel); },
    redraw() {},
  };
  const chat = Object.create(ChatView.prototype);
  chat.app = app;
  chat.send('/compat');
  chat.send('/diagnose');
  assert.equal(opened.length, 2);
  assert.ok(opened.every(panel => panel instanceof CompatPanel));
  opened.forEach(panel => panel.dispose());
});

test('CompatPanel renders read-only status and supports refresh/scroll/close', async () => {
  const app = {
    screen: new Screen(72, 16),
    dshVersion: '0.4.2',
    dshSource: 'Host',
    redraw() { this.redraws = (this.redraws ?? 0) + 1; },
    closeFullBuffer() { this.closed = true; },
    api: {
      protocol: '0.3',
      async detectProtocol() { return '0.3'; },
      async call(method) {
        if (method === 'host.describe') return { runtimeVersion: '0.4.2' };
        if (method === 'workspace.list') return { items: [] };
        if (method === 'settings.describe') return { writable: false };
        if (method === 'llm.models') return { groups: [] };
        return { sessions: [] };
      },
    },
  };
  const panel = new CompatPanel(app);
  panel.relayout(0, 0, 72, 16);
  await panel.load();
  const screen = app.screen;
  panel.render(screen);
  const text = screen.toPlain();
  const compact = text.replace(/\s+/g, '');
  assert.match(compact, /兼容性诊断/);
  assert.match(compact, /DSH版本0\.4\.2/);
  assert.match(compact, /协议0\.3/);
  assert.match(compact, /API功能探测/);
  assert.match(compact, /会话列表接口/);
  panel.onKey({ type: 'key', name: 'pagedown' });
  panel.onKey({ type: 'key', name: 'pageup' });
  panel.onKey({ type: 'key', name: 'char', key: 'r' });
  await flush();
  panel.onKey({ type: 'key', name: 'escape' });
  assert.equal(app.closed, true);
  assert.equal(panel.closed, true);
});
