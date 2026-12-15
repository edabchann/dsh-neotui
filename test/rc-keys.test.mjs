import assert from 'node:assert/strict';
import test from 'node:test';

// A regular file cannot contain a user profile. Keep the fixture off disk.
process.env.DSH_HOME = import.meta.filename;
process.env.DSH_TUI_INCOGNITO = '1';
const { App, Screen } = await import('../src/index.js');

function fixture() {
  const app = new App({ screen: new Screen(110, 30), term: { output: { write() {} } },
    api: { async call() { return {}; }, async rpcCall() { return {}; } } });
  app.redraw = () => {};
  app.currentSession = app.chat.sessionId = 'one';
  app.sessions = [{ sessionId: 'one', blank: true }];
  app.focus(app.chat);
  return app;
}
const ctrl = key => ({ type: 'key', name: 'char', key, ctrl: true });

test('App Ctrl+R chooses the welcome logo or the selected transcript block menu', () => {
  const app = fixture();
  app.onEvent(ctrl('r'));
  assert.match(app.overlay.title, /logo/i);
  app.onEvent({ type: 'key', name: 'escape' });
  app.sessions[0].blank = false;
  app.chat.nodes = [{ kind: 'user', id: 'q', text: 'question' }];
  app.chat.resize(0, 1, 100, 24);
  app.chat.queueRebuild();
  app.chat.flushRebuild();
  app.chat.blockSel = 0;
  app.onEvent(ctrl('r'));
  assert.equal(app.overlay, null);
  assert.ok(app.menu.items.some(it => it.label === '复制消息'));
});

test('App Ctrl+R belongs to the focused sidebar even with an empty transcript', () => {
  const app = fixture();
  app.sidebar.setData([{ workspaceId: 'w', title: 'Work', path: '/w', sessionIds: ['one'] }], app.sessions, [], app.currentSession);
  app.focus(app.sidebar);
  app.sidebar.sel = 1;
  app.onEvent(ctrl('r'));
  assert.equal(app.overlay, null);
  assert.ok(app.menu.items.some(it => it.label === '复制会话 ID'));
});

test('App control prefixes accept single terminal text and extended keys with case intact', () => {
  for (const [event, action] of [
    [{ type: 'text', text: 's' }, 'startSearch'],
    [{ type: 'text', text: 'a' }, 'showPermissionPicker'],
    [{ type: 'text', text: 'G' }, 'editExternal'],
    [{ type: 'key', name: 'char', key: 'g', shift: true }, 'editExternal'],
    [{ type: 'key', name: 'char', key: '/', shift: true }, 'showHelp'],
  ]) {
    const app = fixture();
    let calls = 0;
    app[action] = () => { calls++; };
    app.onEvent(ctrl(' '));
    app.onEvent(event);
    assert.equal(calls, 1, action);
    assert.equal(app.overlay, null);
  }
});

test('App control prefixes ignore paste, multiple characters, modifiers and other pages', () => {
  const app = fixture();
  app.startSearch = app.editExternal = () => assert.fail('not a single registered prefix');
  app.onEvent(ctrl(' '));
  const panel = app.overlay;
  for (const event of [{ type: 'paste', text: 's' }, { type: 'text', text: 'ss' },
    { type: 'text', text: 'g' }, ctrl('s'), { type: 'key', name: 'char', key: 's', alt: true }]) {
    app.onEvent(event);
    assert.equal(app.overlay, panel);
  }
  app.onEvent({ type: 'key', name: 'tab' });
  app.onEvent({ type: 'text', text: 's' });
  assert.equal(panel.page, 1);
  assert.equal(app.overlay, panel);
});
