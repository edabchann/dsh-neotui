import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EditPopup, SettingsPanel } from '../src/panels.js';
import { Screen } from '../src/screen.js';
import { ChatView } from '../src/views.js';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'neotui-rc-privacy-'));
  const keys = ['DSH_HOME', 'DSH_TUI_INCOGNITO', 'DSH_TUI_DEBUG_CLICK', 'DSH_TUI_USER_PREFIX'];
  const env = keys.map(key => [key, process.env[key]]);
  Object.assign(process.env, { DSH_HOME: home, DSH_TUI_USER_PREFIX: 'fixture', DSH_TUI_INCOGNITO: '0', DSH_TUI_DEBUG_CLICK: '1' });
  t.after(() => {
    for (const [key, value] of env) {
      if (value == null) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });
  return { home, screen: new Screen(140, 32), sessions: [], todos: [], projections: {},
    redraw() {}, toast(message) { this.notice = message; }, feedbackMap: new Map(), api: {} };
}

test('generic settings cannot display or overwrite provider headers even without a secrets list', async t => {
  const app = fixture(t);
  const route = { enabled: true, headers: { Authorization: 'PRIVATE_VALUE', 'X-Title': 'PRIVATE_TITLE' },
    models: [{ id: 'demo', headers: { 'Private-Name': 'PRIVATE_MODEL' } }] };
  const edits = [];
  app.api.call = async (method, payload) => {
    if (method === 'settings.describe') return { writable: true, namespaces: [
      { ns: 'llm-pi-ai', value: { providers: { gw: route } } },
      { ns: 'adapter', value: { Headers: { 'Private-Name': 'PRIVATE_ADAPTER' } } },
    ] };
    assert.equal(method, 'settings.mutate');
    edits.push(...payload.ops);
  };
  const panel = new SettingsPanel(app);
  await panel.load();
  for (const [ns, count] of [['adapter', 1], ['llm-pi-ai', 2]]) {
    panel.selectNs(panel.namespaces.findIndex(n => n.ns === ns));
    panel.render(app.screen);
    const output = app.screen.cells.map(row => row.map(cell => cell.ch).join('')).join('\n');
    assert.doesNotMatch(output + JSON.stringify(panel.rows), /PRIVATE_|Private-Name|Authorization|X-Title/);
    assert.match(output, /已隐藏/);
    const indices = panel.rows.flatMap(({ path }, idx) => path.at(-1).toLowerCase() === 'headers' ? [idx] : []);
    assert.equal(indices.length, count);
    for (const idx of indices) {
      panel.onMouse({ type: 'mouse', kind: 'press', button: 0, x: panel.tree.x + 1, y: panel.tree.y + idx });
      assert.equal(panel.editing, false);
      panel.onKey({ type: 'key', name: 'enter' });
      assert.equal(panel.editing, false);
      assert.match(app.notice, /只读/);
      assert.deepEqual(panel.pendingOps, []);
    }
  }
  panel.rowCursor = panel.rows.findIndex(row => row.path.at(-1) === 'enabled');
  panel.onKey({ type: 'key', name: 'enter' });
  await panel.save();
  assert.deepEqual(edits, [{ op: 'set', path: ['providers', 'gw', 'enabled'], value: false }]);
  assert.equal(route.headers.Authorization, 'PRIVATE_VALUE');
});

test('masked editor suppresses completion queries and both clipboard bindings without altering input', t => {
  const app = fixture(t);
  const queries = [], copies = [];
  app.files = { usable: true, peekRefs(query) { queries.push(query); return null; },
    async references(query) { queries.push(query); return { ok: false }; } };
  app.copyText = value => copies.push(value);
  app.inputBindingFor = ev => ev.key === 'y' ? { id: 'copyInput' } : null;
  const popup = new EditPopup(app, { title: '测试', masked: true, value: '' });
  for (const value of ['fake/path', '@fake']) {
    popup.input.setValue(value);
    popup.onKey({ type: 'key', name: 'tab' });
    for (const key of ['c', 'y']) {
      popup.input.selStart = 0; popup.input.selEnd = value.length;
      popup.onKey({ type: 'key', name: 'char', key, ctrl: true, shift: true });
    }
    assert.equal(popup.input.value, value);
  }
  assert.deepEqual(queries, []);
  assert.deepEqual(copies, []);
  const plain = new EditPopup(app, { title: '普通输入', value: 'docs/file' });
  plain.onKey({ type: 'key', name: 'tab' });
  plain.input.selStart = 0; plain.input.selEnd = 4;
  plain.onKey({ type: 'key', name: 'char', key: 'y', ctrl: true });
  assert.ok(queries.includes('docs/file'));
  assert.deepEqual(copies, ['docs']);
});

test('click debug traces keep useful geometry but no displayed content or line metadata', t => {
  const app = fixture(t);
  const chat = new ChatView({ app, x: 0, y: 1, w: 80, h: 24 });
  chat.nodes = [{ kind: 'assistant', id: 'PRIVATE_ID', streaming: false, blocks: [
    { kind: 'tool', name: 'bash', args: { command: 'PRIVATE_COMMAND' }, result: 'PRIVATE_RESULT', done: true, view: null },
  ] }];
  chat.bashMode = 'expanded';
  chat.resize(0, 1, 80, 24);
  const index = chat.lines.findIndex(row => row.some(seg => seg.t.includes('bash')));
  assert.ok(index >= 0);
  chat.lineMap[index] = { ...chat.lineMap[index], extra: 'PRIVATE_MARK' };
  chat.lines[index].unshift({ t: 'PRIVATE_TEXT' });
  const click = () => {
    for (const kind of ['press', 'release']) chat.onMouse({ type: 'mouse', kind, button: 0, x: 2, y: chat.view.y + index });
  };
  click();
  const log = () => readFileSync(join(app.home, 'tui-click-debug.log'), 'utf8');
  const trace = log();
  assert.match(trace, /press screenY=\d+ screenX=2/);
  assert.match(trace, /toggle nodeIdx=0 blockIdx=0/);
  assert.match(trace, /after scrollY=\d+/);
  assert.doesNotMatch(trace, /PRIVATE_|mark=|topText=|text=/i);
  process.env.DSH_TUI_INCOGNITO = '1';
  click();
  assert.equal(log(), trace);
});
