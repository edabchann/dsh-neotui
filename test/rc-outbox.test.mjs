import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App } from '../src/views.js';
import { Screen } from '../src/screen.js';
import { OutboxPanel } from '../src/outbox-panel.js';

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'neotui-rc-outbox-'));
const key = text => ({ type: 'text', text });
function fixture(other = async () => ({ items: [] })) {
  const sent = [];
  const api = { base: 'http://test.invalid', modern: true, current: true, async call(method, payload) {
    if (method === 'session.history') return { events: [] };
    if (method === 'session.prompt') { sent.push(payload); return {}; }
    return other(method, payload);
  } };
  const app = new App({ screen: new Screen(100, 24), term: {}, api, log() {} });
  app.sessions = [{ sessionId: 'A', cwd: '/project/A' }];
  return { app, sent };
}

test('first session binding retains text typed before a session was ready without sending it', async () => {
  for (const saved of ['', 'already saved']) {
    const { app, sent } = fixture();
    app.drafts.get('A').value = saved;
    const input = app.chat.input;
    app.focus(input);
    input.insert('early text');
    input.onKey({ type: 'key', name: 'enter' });
    assert.equal(input.value, 'early text');
    await app.openSession('A');
    assert.equal(input.value, saved ? `${saved}\nearly text` : 'early text');
    if (saved) {
      assert.notEqual(app.focused, input);
      input.onKey({ type: 'key', name: 'char', key: 'z', ctrl: true });
      assert.equal(input.value, saved);
    }
    await app.openSession('B');
    assert.equal(input.value, '');
    assert.equal(sent.length, 0);
  }
});

test('before binding a session, refuse uploads but keep the two-stage paste intact', async () => {
  const { app } = fixture();
  app.showFilePicker();
  assert.equal(app.overlay, null);
  assert.equal(app.chat.pasteClipboardImage(), true);
  assert.equal(app.chat.attachments.length, 0);
  app.drafts.get('A').value = 'saved';
  const paste = { type: 'paste', text: 'first\nsecond' };
  app.chat.input.onKey(paste);
  await app.openSession('A');
  app.chat.input.onKey(paste);
  assert.equal(app.chat.input.value, `saved\n${paste.text}`);
});

test('retry and discard follow the rendered request across acknowledgements', () => {
  const { app } = fixture();
  const jobs = app.outbox.jobs, retried = [];
  app.outbox.retry = job => retried.push(job.requestId);
  for (const id of ['a', 'b', 'c']) jobs.set(id, { requestId: id, sessionId: id, text: id, state: 'failed' });
  const panel = new OutboxPanel(app);
  panel.render(app.screen);
  panel.onKey(key('j'));
  panel.render(app.screen);
  jobs.delete('a'); // The selected b is now at 0, while the previous frame showed it at 1.
  panel.onKey(key('r'));
  assert.deepEqual(retried, ['b']);
  panel.render(app.screen);
  assert.equal(panel.sel, 0);
  panel.onKey(key('d'));
  jobs.delete('b');
  panel.onKey(key('r'));
  assert.deepEqual(retried, ['b']);
  panel.render(app.screen);
  panel.onKey(key('d'));
  assert.ok(jobs.has('c'));
});

test('session creation waits for a post-create list before resolving a relative mention', async () => {
  let finish, reads = 0, path;
  const oldList = new Promise(resolve => { finish = resolve; });
  const { app, sent } = fixture(async method => {
    if (method === 'session.create') return { sessionId: 'B' };
    if (method === 'session.list') return ++reads === 1 ? oldList : { items: [{ sessionId: 'B', cwd: '/host/work' }] };
    return { items: [] };
  });
  await app.openSession('A');
  const polling = app.refreshSessions();
  const creating = app.newSessionIn({ workspaceId: 'work' });
  await new Promise(resolve => setImmediate(resolve));
  finish({ items: app.sessions });
  await Promise.all([polling, creating]);
  assert.equal(reads, 2);
  app.files.isDirectory = async () => false;
  app.files.readText = async file => { path = file; return { ok: true, value: { text: 'body' } }; };
  await app.chat.send('read @README');
  assert.equal(path, '/host/work/README');
  assert.equal(sent[0].sessionId, 'B');
});

test('unknown Host cwd never uses client cwd; retry stays with the original session', async () => {
  const { app, sent } = fixture();
  await app.openSession('B');
  let path;
  app.files.isDirectory = async () => false;
  app.files.readText = async file => { path = file; return { ok: true, value: { text: 'body' } }; };
  const job = await app.chat.send('read @README');
  assert.equal(job.state, 'failed');
  assert.equal(path, undefined);
  assert.equal(sent.length, 0);
  app.sessions.push({ sessionId: 'B', cwd: '/host/B' });
  await app.openSession('A');
  await app.outbox.retry(job);
  assert.equal(path, '/host/B/README');
  assert.equal(sent[0].sessionId, 'B');
});

test('cancelled reads and denied listings keep jobs for retry, ordinary @names remain text', async () => {
  const { app, sent } = fixture();
  await app.openSession('A');
  app.files.isDirectory = async path => path.endsWith('/dir');
  app.files.readText = async () => ({ ok: false, error: { code: 'cancelled' } });
  app.files.list = async () => ({ ok: false, error: { code: 'denied' } });
  for (const text of ['read @design.md', 'list @dir']) {
    const job = await app.chat.send(text);
    assert.equal(job.state, 'failed');
    assert.equal(job.uncertain, false);
    assert.equal(job.payload, undefined);
    assert.equal(app.outbox.jobs.get(job.requestId), job);
  }
  assert.equal(sent.length, 0);
  app.files.readText = async () => ({ ok: false, missing: true, error: { code: 'workspace-file/not-found' } });
  await app.chat.send('hello @name');
  assert.deepEqual(sent[0].content, [{ type: 'text', text: 'hello @name' }]);
});
