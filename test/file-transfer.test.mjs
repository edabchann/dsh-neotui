import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { setImmediate as tick } from 'node:timers/promises';
import { Api, PROTOCOL_030 } from '../src/api.js';
import { HostFiles, MAX_UPLOAD_BYTES } from '../src/host-files.js';
import { UploadPicker } from '../src/file-picker.js';
import { ImageCache } from '../src/files/image.js';
import { CHUNK_BYTES } from '../src/files/transfer.js';
import { Screen } from '../src/screen.js';

function fixture(api) {
  const app = {
    api, currentSession: 'active', localHost: false,
    sessions: [{ sessionId: 'duplicate', cwd: '/ws/' }, { sessionId: 'active', cwd: '/ws' }, { sessionId: 'nested', cwd: '/ws/src' }],
    screen: new Screen(110, 32), term: { kitty: true }, redraw() {}, toast() {}, focus() {},
  };
  app.files = new HostFiles(app);
  return app;
}

test('0.3 upload streams ordered windows from the owning scope to the active Session, with a fresh stream on retry', async () => {
  const bytes = Buffer.alloc(CHUNK_BYTES + 4, 255);
  bytes.writeUInt32BE(0x00112233, CHUNK_BYTES);
  const info = { absolutePath: '/ws/src/a', version: 'v', bytes: bytes.length };
  const windows = [], progress = [];
  let attempts = 0;
  const api = new Api({ protocol: PROTOCOL_030, fetchImpl: async (url, init) => {
    if (typeof init.body === 'string') {
      const { method, payload: { args } } = JSON.parse(init.body);
      assert.equal(args.workspaceFileScopeId, 'nested');
      assert.equal(args.path, info.absolutePath);
      if (method === 'workspaceFiles/stat') return Response.json({ type: 'server-response', result: { ok: true, value: info } });
      assert.equal(method, 'workspaceFiles/readBytes');
      const { offset, length } = args.options.range;
      windows.push([offset, length]);
      const data = bytes.subarray(offset, offset + length);
      const form = new FormData();
      form.set('data', new Blob([data]));
      form.set('metadata', JSON.stringify({ type: 'server-response', attachments: [{ path: ['data'], codec: 'bytes', part: 'data' }],
        result: { ok: true, value: { ...info, data: null, offset, eof: offset + length >= bytes.length } } }));
      return new Response(form);
    }
    assert.equal(windows.length, attempts * 2, 'data must not be prebuffered before the POST');
    const route = new URL(url);
    assert.equal(route.pathname, '/api/session/uploadFileBinary');
    assert.equal(route.searchParams.get('sessionId'), 'active');
    assert.equal(route.searchParams.get('name'), 'a & 我.txt');
    assert.equal(init.method, 'POST');
    assert.equal(init.duplex, 'half');
    assert.equal(init.headers['content-type'], 'application/octet-stream');
    const chunks = [];
    for await (const part of init.body) chunks.push(part);
    assert.deepEqual(Buffer.concat(chunks), bytes);
    attempts++;
    if (attempts === 1) return new Response(null, { status: 503 });
    return Response.json({ ok: true, value: { receiptId: 'r', file: { attachmentId: 'a', bytes: bytes.length } } });
  } });
  const { files } = fixture(api);
  assert.equal(files.scope(null, '/ws/a'), 'active');
  assert.equal(files.scope(null, '/ws/src/../a'), 'active');
  assert.equal(files.scope('explicit', '/ws/src/a'), 'explicit');
  const first = await files.uploadAttachment(info.absolutePath, 'a & 我.txt');
  assert.equal(first.error?.status, 503, first.error?.message);
  assert.equal(attempts, 1);
  const second = await files.uploadAttachment(info.absolutePath, 'a & 我.txt', { onProgress: p => progress.push(p) });
  assert.equal(second.value?.receiptId, 'r', second.error?.message);
  assert.deepEqual(windows, [[0, CHUNK_BYTES], [CHUNK_BYTES, 4], [0, CHUNK_BYTES], [CHUNK_BYTES, 4]]);
  assert.deepEqual(progress.map(p => [p.phase, p.loaded]), [['reading', 0], ['uploading', CHUNK_BYTES], ['uploading', bytes.length], ['done', bytes.length]]);
  assert.ok(progress.every(p => p.total === bytes.length));
});

test('stat enforces upload and read limits before POST or byte reads, including an explicit source scope', async () => {
  const calls = [];
  const { files } = fixture({ modern: true, current: true,
    async callModern(wire, args) { calls.push([wire, args.workspaceFileScopeId]); return { bytes: MAX_UPLOAD_BYTES + 1 }; },
    async request() { calls.push('POST'); },
  });
  const result = await files.uploadAttachment('/ws/src/a', 'a', { sessionId: 'active', sourceSessionId: 'duplicate' });
  assert.equal(result.error.code, 'too-large');
  assert.equal((await files.readAll('/ws/src/a', { sessionId: 'active', maxBytes: 16 })).error.code, 'too-large');
  assert.deepEqual(calls, [['workspaceFiles/stat', 'duplicate'], ['workspaceFiles/stat', 'active']]);
});

test('cancellation stops further reads and rejects late receipts; a changed version cannot be spliced into a transfer', async () => {
  let reads = 0;
  const controller = new AbortController();
  const { files } = fixture({ modern: true, current: true,
    async callModern(method, args, options) {
      if (method === 'workspaceFiles/stat') return { version: 'v1', bytes: 6 };
      reads++;
      const { offset } = args.options.range;
      if (reads === 1) assert.equal(options.signal, controller.signal);
      return { version: offset ? 'v2' : 'v1', data: Buffer.from('abc'), offset, eof: offset > 0 };
    },
    async request(path, { body }) {
      for await (const part of body) assert.equal(part.length, 3);
      return { ok: true, value: { receiptId: 'ignored' } };
    },
  });
  const result = await files.uploadAttachment('a', 'a', { signal: controller.signal,
    onProgress({ loaded }) { if (loaded) controller.abort(); } });
  assert.equal(result.error.code, 'aborted');
  assert.equal((await files.readAll('a', { signal: controller.signal })).error.code, 'aborted');
  assert.equal(reads, 1);
  assert.equal((await files.readAll('a', { maxBytes: 10 })).error.code, 'file-changed');
  assert.equal(reads, 3);
});

test('a Host miss never reads the local namesake; only an explicit Local selection sends local bytes', async () => {
  const path = fileURLToPath(import.meta.url);
  let posts = 0;
  const { files } = fixture({ modern: true, current: true,
    async callModern() { throw Object.assign(new Error('gone'), { code: 'workspace-file/not-found' }); },
    async request(route, { body }) {
      posts++;
      const bytes = [];
      for await (const chunk of body) bytes.push(chunk);
      assert.match(Buffer.concat(bytes).toString(), /^import test from/);
      return { ok: true, value: { receiptId: 'local' } };
    },
  });
  assert.equal((await files.uploadAttachment(path, 'file')).missing, true);
  assert.equal(posts, 0);
  const upload = await files.uploadAttachment(path, 'file', { source: 'local' });
  assert.equal(upload.value?.receiptId, 'local', upload.error?.message);
  assert.equal(posts, 1);
});

test('raw uploads require completed bytes and a receipt, and surface a 200 Host rejection without RPC fallback', async () => {
  let response = { ok: false, error: { code: 'denied', message: 'refused' } };
  const { files } = fixture({ modern: true, current: true,
    async callModern(wire) {
      if (wire === 'workspaceFiles/stat') return { bytes: 0 };
      assert.equal(wire, 'workspaceFiles/readBytes');
      return { offset: 0, bytes: 0, data: new Uint8Array(), eof: true };
    },
    async request(route, { body }) {
      for await (const _ of body) assert.fail('empty file has no body chunks');
      return response;
    },
  });
  assert.equal((await files.uploadAttachment('empty')).error.code, 'denied');
  response = { ok: true, value: { file: { bytes: 0 } } };
  assert.equal((await files.uploadAttachment('empty')).error.code, 'protocol');
  response.value.receiptId = 'r';
  assert.equal((await files.uploadAttachment('empty')).value.bytes, 0);
});

test('0.3 watches nested changes and same-size edits, skips dependency folders, closes all subscriptions', async () => {
  const watches = new Map(), frames = [], closed = [];
  let version = 'v1', truncated = false;
  const { files } = fixture({ modern: true, current: true,
    subscribeRemote(wire, { path }, handlers) {
      watches.set(path, handlers);
      queueMicrotask(() => handlers.onItem({ kind: 'ready' }));
      return { close() { closed.push(path); } };
    },
    async callModern(wire, { path }) {
      if (wire === 'workspaceFiles/stat') return { version, bytes: 1 };
      if (path === '/ws') return { entries: ['src', '.git', 'node_modules'].map(name => ({ name, type: 'directory' })) };
      return { entries: truncated ? [] : [{ type: 'file', name: 'a', size: 1 }], truncated };
    },
  });
  const sub = files.watchChanges('active', { onFrame: frame => frames.push(frame.change) });
  await tick();
  assert.deepEqual([...watches.keys()], ['/ws', '/ws/src']);
  version = 'v2';
  const push = () => watches.get('/ws/src').onItem({ kind: 'change', change: { absolutePath: '/ws/src' } });
  push(); push();
  await tick();
  truncated = true;
  push();
  await tick();
  sub.close();
  push();
  await tick();
  assert.deepEqual(frames, [{ absolutePath: '/ws/src/a', status: 'modified' }]);
  assert.deepEqual(closed, ['/ws', '/ws/src']);
});

test('picker keeps Host/Local distinct even on namespace failure, never exposes a Local path as a Host row', async () => {
  const app = fixture({ modern: true, async callModern() { throw Object.assign(new Error('unavailable'), { code: 'gateway/lookup-not-found' }); } });
  const picker = new UploadPicker(app, { startPath: process.cwd() });
  await tick();
  assert.equal(app.files.usable, false);
  picker.render(app.screen);
  assert.match(app.screen.toPlain(), /\[Host\]/);
  assert.equal(picker.all.length, 0);
  picker.onKey({ type: 'key', ctrl: true, key: 'l' });
  picker.render(app.screen);
  assert.match(app.screen.toPlain(), /\[Local\]/);
  assert.ok(picker.all.length);
  assert.ok(picker.all.every(row => row.source === 'local'));
  picker.switchSource();
  assert.equal(picker.all.length, 0);
  picker.imagePreview = { path: fileURLToPath(import.meta.url), key: 'host' };
  assert.equal(picker.kittyTransmit(), '', 'no fallback disk read when preview bytes are missing');
});

test('image conversion cache reuses the same bytes but invalidates a same-length image edit', async () => {
  const images = new ImageCache();
  let count = 0;
  const convert = async data => { count++; await tick(); return data; };
  const get = value => images.get(Buffer.from(value), { format: 'GIF', width: 1, height: 1 }, undefined, convert);
  const first = await get('abc');
  assert.equal(await get('abc'), first);
  assert.notEqual((await get('abd')).key, first.key);
  assert.equal(count, 2);
});
