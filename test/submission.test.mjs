import test from 'node:test';
import assert from 'node:assert/strict';
import { App } from '../src/views.js';
import { Screen } from '../src/screen.js';
import { stageUploads, retryUpload } from '../src/state/uploads.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'neotui-outbox-'));
const tick = () => new Promise(resolve => setImmediate(resolve));
const enter = { type: 'key', name: 'enter' };
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
async function fixture(send, options = {}) {
  const api = { current: true, modern: true, call: async (method, p) => {
    if (method === 'session.prompt') return send(p);
    if (method === 'session.history') return options.history?.(p) ?? { events: [] };
    return { items: [] };
  } };
  const app = new App({ screen: new Screen(100,30), term: {}, log() {}, api });
  app.sessions = ['A','B'].map(sessionId => ({ sessionId, cwd: '/' + sessionId }));
  await app.openSession('A');
  return app;
}
test('slow reference resolution, fast session switch and delayed ACK do not mix messages or attachments', async () => {
  const started = deferred(), read = deferred(), ack = deferred(), sent = [];
  const app = await fixture(request => { sent.push(request); return ack.promise; });
  app.files.isDirectory = async (path, opts) => { started.resolve({ path, opts }); return read.promise; };
  app.files.readText = async () => ({ ok: true, value: { text: 'from A' } });
  app.chat.attachments.push({ receiptId:'a' });
  const run = app.chat.send('read @"notes file.txt"');
  assert.deepEqual(await started.promise, { path:'/A/notes file.txt', opts:{sessionId:'A'} });
  await app.openSession('B');
  app.chat.attachments.push({ receiptId:'b' });
  read.resolve(false); await tick();
  assert.equal(sent[0].sessionId,'A');
  assert.deepEqual(sent[0].content.at(-1),{ type:'file', receiptId:'a' });
  assert.match(sent[0].content[1].text,/from A/);
  ack.resolve({}); await run;
  assert.deepEqual(app.chat.attachments,[{receiptId:'b'}]);
});
test('pending uploads are scoped and Enter preserves input until ready; attachments alone are sendable', async () => {
  const upload = deferred(), requests = [];
  const app = await fixture(req => { requests.push(req); return {}; });
  app.files.uploadAttachment = async (path, name, opts) => { assert.equal(opts.sessionId, 'A'); return upload.promise; };
  const pending = stageUploads(app,[{name:'a.txt',path:'/A/a.txt'}]);
  app.chat.input.setValue('typing'); app.chat.input.onKey(enter);
  assert.equal(app.chat.input.value,'typing');
  await app.openSession('B'); upload.resolve({ok:true,value:{receiptId:'receipt'}}); await pending;
  assert.equal(app.chat.attachments.length,0);
  await app.openSession('A'); assert.equal(app.chat.input.value,'typing');
  app.chat.input.setValue(''); app.chat.input.onKey(enter); await tick();
  assert.deepEqual(requests[0].content,[{type:'file',receiptId:'receipt'}]);
});
test('cancelling a resolved Host upload blocks silent text-only sends until retry', async () => {
  const requests = [], upload = deferred();
  const app = await fixture(req => { requests.push(req); return {}; });
  app.files.uploadAttachment = () => upload.promise;
  const pending = stageUploads(app, [{ name: 'note.txt', path: '/A/note.txt' }]);
  const [item] = app.chat.attachments;
  item.controller.abort();
  upload.resolve({ ok: false, error: { code: 'cancelled' } });
  await pending;
  assert.equal(item.binary, true);
  assert.equal(item.error, '已取消');
  app.chat.input.setValue('check this'); app.chat.input.onKey(enter); await tick();
  assert.equal(requests.length, 0);
  assert.equal(app.chat.input.value, 'check this');
  app.files.uploadAttachment = async () => ({ ok: true, value: { receiptId: 'retried' } });
  await retryUpload(app, item);
  app.chat.input.onKey(enter); await tick();
  assert.equal(requests[0].content.at(-1).receiptId, 'retried');
});

test('failed prompts keep their payload, retry reuses the original request without touching newer edits', async () => {
  const attempts = [];
  const app = await fixture(req => { attempts.push(req); if (attempts.length === 1) throw Error('lost acknowledgement'); return {}; });
  app.chat.input.setValue('one'); app.chat.input.onKey(enter); await tick();
  const [job] = app.outbox.forSession('A'); assert.equal(job.uncertain,true);
  app.chat.input.setValue('two'); app.chat.send('/outbox');
  await app.overlay.restore(job); assert.equal(app.chat.input.value,'two');
  await app.outbox.retry(job); assert.equal(app.outbox.jobs.size,0);
  assert.strictEqual(attempts[0], attempts[1]); assert.ok(attempts[0].requestId);
  assert.equal(app.chat.input.value,'two');
});
test('draft restores cursor and undo state immediately and never overwrites edits after a slow history reply',async()=>{
  const history = deferred();
  const app = await fixture(()=>({}), { history: ({sessionId})=>sessionId === 'B' ? history.promise : {events:[]} });
  app.chat.input.insert('hello');app.chat.input.cursor=2;
  const pending = app.openSession('B');
  assert.equal(app.chat.input.undoStack.length,0);
  app.chat.input.insert('new'); history.resolve({events:[]});await pending;
  assert.equal(app.chat.input.value,'new');
  await app.openSession('A');assert.equal(app.chat.input.cursor,2);assert.equal(app.chat.input.value,'hello');
});
test('same-session prompts keep order; another session does not wait on the first one', async () => {
  const gate = deferred(), order = [];
  const app = await fixture(req => { order.push(req.content[0].text); return order.length === 1 ? gate.promise : {}; });
  const a = app.chat.send('a'), b = app.chat.send('b'); await tick();
  await app.openSession('B'); await app.chat.send('c'); assert.deepEqual(order,['a','c']);
  gate.resolve({}); await Promise.all([a,b]); assert.deepEqual(order,['a','c','b']);
});
