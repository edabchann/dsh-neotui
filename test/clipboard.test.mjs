import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { clipboardImage } from '../src/clipboard.js';
import { ImagePopup } from '../src/panels.js';

const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8S0AAAAASUVORK5CYII=', 'base64');

test('Wayland uses a single exact image target; sniff bytes rather than trusting the owner', async () => {
  const calls = [];
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xee, 0x00]);
  const image = await clipboardImage({ platform: 'linux', env: { WAYLAND_DISPLAY: 'wl0' },
    run: async (cmd, args, opts) => {
      calls.push([cmd, ...args]);
      assert.equal(opts.encoding, 'buffer');
      assert.ok(opts.signal instanceof AbortSignal);
      return { stdout: args[0] === '--list-types' ? 'text/plain\nimage/png\nimage/jpeg\n' : jpeg };
    },
  });
  assert.deepEqual(calls, [['wl-paste', '--list-types'], ['wl-paste', '--no-newline', '--type', 'image/png']]);
  assert.equal(image.mediaType, 'image/jpeg');
  assert.equal(image.bytes, jpeg.length);
  assert.match(image.name, /\.jpg$/);
  assert.deepEqual(Buffer.from(image.data, 'base64'), jpeg);
});

test('X11 falls back to xclip on missing wl-paste and supports WebP without reading pasted file URLs', async () => {
  const calls = [];
  const image = await clipboardImage({ platform: 'linux', env: { WAYLAND_DISPLAY: 'wl0', DISPLAY: ':0' },
    run: async (cmd, args) => {
      if (cmd === 'wl-paste') throw Object.assign(new Error('unavailable'), { code: 'ENOENT' });
      calls.push([cmd, ...args]);
      return args.includes('TARGETS') ? 'text/uri-list\nimage/webp\n' : Buffer.from('RIFF1234WEBP');
    },
  });
  assert.equal(image.mediaType, 'image/webp');
  assert.deepEqual(calls, ['TARGETS', 'image/webp'].map(type => ['xclip', '-selection', 'clipboard', '-t', type, '-o']));
  assert.equal(await clipboardImage({ platform: 'linux', env: { DISPLAY: ':0' }, run: async () => 'text/uri-list' }), null);
});

test('native macOS and Windows helpers pass image bytes via stdout and nothing through a shell', async () => {
  for (const [platform, command, helper] of [['darwin', 'osascript', 'NSPasteboard'], ['win32', 'powershell.exe', 'GetImage']]) {
    const image = await clipboardImage({ platform, run: async (cmd, args, opts) => {
      assert.equal(cmd, command);
      assert.ok(args.at(-1).includes(helper));
      assert.equal(opts.shell, undefined);
      return { stdout: png };
    } });
    assert.equal(image.mediaType, 'image/png');
    assert.equal(image.data, png.toString('base64'));
  }
});

test('no payload command is started without an explicit supported clipboard target', async () => {
  for (const listing of ['', 'text/plain\ntext/uri-list', 'image/tiff\nimage/svg+xml', 'text/plain; note=image/png\nx image/gif']) {
    const calls = [];
    const image = await clipboardImage({ platform: 'linux', env: { WAYLAND_DISPLAY: 'test' },
      run: async (program, args) => { calls.push([program, ...args]); return listing; },
    });
    assert.equal(image, null);
    assert.deepEqual(calls, [['wl-paste', '--list-types']]);
  }
});

test('cancellation during target discovery prevents both the payload read and X11 fallback', async () => {
  const controller = new AbortController();
  const listing = Promise.withResolvers();
  const calls = [];
  const pending = clipboardImage({ platform: 'linux', env: { WAYLAND_DISPLAY: 'test', DISPLAY: ':test' }, signal: controller.signal,
    run: async (program, args) => { calls.push([program, ...args]); return listing.promise; },
  });
  controller.abort();
  listing.resolve('image/png'); // completed even though the caller no longer wants the data
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(calls, [['wl-paste', '--list-types']]);
});

test('cancellation after both probes still interrupts chunked encoding', async () => {
  const controller = new AbortController();
  const signals = [];
  const pending = clipboardImage({ platform: 'linux', env: { DISPLAY: ':test' }, signal: controller.signal,
    run: async (_cmd, args, opts) => {
      signals.push(opts.signal);
      if (args.includes('TARGETS')) return 'image/gif';
      setImmediate(() => controller.abort());
      return Buffer.concat([gif, Buffer.alloc(1 << 20)]);
    },
  });
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(signals.length, 2);
  assert.equal(signals[0], signals[1]);
  assert.ok(signals[0].aborted);
});

test('invalid limits never start a helper; size is checked in bytes including maxBuffer errors', async () => {
  for (const options of [{ timeoutMs: 0 }, { timeoutMs: Infinity }, { maxBytes: -1 }, { maxBytes: 1.5 }]) {
    await assert.rejects(clipboardImage({ ...options, run: async () => assert.fail('unexpected probe') }), RangeError);
  }
  const exact = await clipboardImage({ platform: 'darwin', maxBytes: png.length, run: async (_cmd, _args, opts) => {
    assert.equal(opts.maxBuffer, png.length);
    return png;
  } });
  assert.equal(exact.bytes, png.length);
  await assert.rejects(clipboardImage({ platform: 'win32', maxBytes: 2, run: async () => '图' }), { code: 'too-large' });
  await assert.rejects(clipboardImage({ platform: 'darwin', maxBytes: Number.MAX_SAFE_INTEGER, run: async (_cmd, _args, opts) => {
    assert.equal(opts.maxBuffer, 32 * 1024 * 1024);
    throw Object.assign(new Error('overflow'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
  } }), { code: 'too-large' });
});

test('a reported image type never overrides unsupported or malformed signatures', async () => {
  for (const data of [Buffer.from('GIF8Aa'), Buffer.from('\xc7IF89a', 'latin1'), Buffer.from('RIFF1234WAVE'), Buffer.from('<svg/>')]) {
    const image = await clipboardImage({ platform: 'linux', env: { DISPLAY: ':test' },
      run: async (_cmd, args) => args.includes('TARGETS') ? 'image/png' : data,
    });
    assert.equal(image, null);
  }
});

test('clipboard enforces one deadline, aborts active subprocesses and rejects excessive or non-image output', async () => {
  const run = async (_cmd, _args, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  await assert.rejects(clipboardImage({ run, timeoutMs: 10 }), { name: 'TimeoutError' });
  const controller = new AbortController();
  const pending = clipboardImage({ run, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await assert.rejects(clipboardImage({ signal: controller.signal, run: async () => assert.fail() }), { name: 'AbortError' });
  await assert.rejects(clipboardImage({ platform: 'darwin', maxBytes: gif.length - 1, run: async () => gif }), { code: 'too-large' });
  assert.equal(await clipboardImage({ platform: 'win32', run: async () => 'text' }), null);
});

test('large clipboard data yields to the UI while encoding without introducing base64 padding', async () => {
  const data = Buffer.concat([gif, Buffer.alloc(1 << 20, 7)]);
  let yielded = false;
  setImmediate(() => { yielded = true; });
  const image = await clipboardImage({ platform: 'darwin', run: async () => data });
  assert.equal(yielded, true);
  assert.equal(image.mediaType, 'image/gif');
  assert.equal(image.data, data.toString('base64'));
});

test('gallery switches discard late responses and send only cached PNGs to Kitty once per placement', async t => {
  const old = process.env.KITTY_WINDOW_ID;
  process.env.KITTY_WINDOW_ID = '1';
  t.after(() => { if (old === undefined) delete process.env.KITTY_WINDOW_ID; else process.env.KITTY_WINDOW_ID = old; });
  const request = Promise.withResolvers();
  const app = { term: { kitty: true }, screen: { w: 100, h: 30 }, api: { call: () => request.promise }, redraw() {}, closeOverlay() {} };
  const refs = [{ attachmentId: 'slow' }, { data: png.toString('base64'), name: 'new.png' }];
  const popup = new ImagePopup({ app, ref: refs[0], refs, sessionId: 's' });
  popup.onKey({ type: 'key', name: 'right' });
  assert.equal(popup.kittyTransmit(), '');
  await tick();
  assert.ok(popup.kittyTransmit().includes(png.toString('base64')));
  assert.equal(popup.kittyTransmit(), '');
  request.resolve({ data: gif.toString('base64') });
  await tick();
  assert.deepEqual(popup.data, png);
  assert.equal(popup.pixelWidth, 1);
  assert.equal(popup.pixelHeight, 1);
  popup.closePreview();
  assert.equal(popup.loading.signal.aborted, true);
});

test('non-Kitty gallery passes original bytes to async symbol preview and ignores a result after close', async () => {
  const pending = Promise.withResolvers();
  let received, signal;
  class Preview extends ImagePopup {
    tryChafa(input, controller) { received = input; signal = controller; return pending.promise; }
  }
  const app = { term: { kitty: false }, screen: { w: 100, h: 30 }, redraw() {}, closeOverlay() {} };
  const popup = new Preview({ app, ref: { data: gif.toString('base64') } });
  assert.deepEqual(received, gif);
  const original = popup.lines;
  popup.closePreview();
  assert.equal(signal.aborted, true);
  pending.resolve('old image');
  await tick();
  assert.equal(popup.lines, original);
});
