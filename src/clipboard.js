import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setImmediate as yieldTurn } from 'node:timers/promises';

const execute = promisify(execFile);
const MAX_BYTES = 32 * 1024 * 1024;
const TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

// Both native helpers write binary data directly to stdout. Never interpolate
// clipboard content in a command, resolve pasted file URLs or use tmp files.
const MAC_IMAGE = `
ObjC.import('AppKit');
function run() {
  const board = $.NSPasteboard.generalPasteboard;
  for (const type of ['public.png', 'public.jpeg', 'org.webmproject.webp', 'com.compuserve.gif', 'public.tiff']) {
    let data = board.dataForType($(type));
    if (!data || !data.length) continue;
    if (type === 'public.tiff') {
      const image = $.NSBitmapImageRep.imageRepWithData(data);
      data = image.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
    }
    if (data && data.length) $.NSFileHandle.fileHandleWithStandardOutput.writeData(data);
    return;
  }
}`;

const WINDOWS_IMAGE = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$image = [System.Windows.Forms.Clipboard]::GetImage()
if ($null -ne $image) {
  $bytes = [System.IO.MemoryStream]::new()
  try {
    $image.Save($bytes, [System.Drawing.Imaging.ImageFormat]::Png)
    $bytes.WriteTo([Console]::OpenStandardOutput())
  } finally { $bytes.Dispose(); $image.Dispose() }
}`;

function mediaTypeOf(data) {
  if (data.toString('latin1', 0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png';
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (/^GIF8[79]a$/.test(data.toString('latin1', 0, 6))) return 'image/gif';
  if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function tooLarge() {
  return Object.assign(new Error('剪贴板图片过大'), { code: 'too-large' });
}

/** Read a local clipboard image once, on an explicit paste action. `run` is
 * an asynchronous execFile-compatible runner. The deadline spans all probes. */
export async function clipboardImage({ signal, timeoutMs = 4000, maxBytes = MAX_BYTES,
  platform = process.platform, env = process.env, run = execute } = {}) {
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new RangeError('剪贴板读取限制无效');
  }
  const limit = Math.min(MAX_BYTES, maxBytes);
  const controller = new AbortController();
  const deadline = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const timer = setTimeout(() => controller.abort(new DOMException('读取剪贴板超时', 'TimeoutError')), Math.min(timeoutMs, 30_000));
  async function command(program, args, maxBuffer = limit) {
    deadline.throwIfAborted();
    try {
      const result = await run(program, args, { encoding: 'buffer', signal: deadline, maxBuffer,
        killSignal: 'SIGKILL', windowsHide: true, env });
      deadline.throwIfAborted();
      if (result?.status) return null;
      const stdout = result?.stdout ?? result;
      if (!stdout?.length) return null;
      if (Buffer.byteLength(stdout) > maxBuffer) throw tooLarge();
      return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
    } catch (error) {
      deadline.throwIfAborted();
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw tooLarge();
      if (error.code === 'ENOENT' || typeof error.code === 'number') return null;
      throw error;
    }
  }
  async function desktopImage(wayland) {
    const program = wayland ? 'wl-paste' : 'xclip';
    const xclip = type => ['-selection', 'clipboard', '-t', type, '-o'];
    const listing = await command(program, wayland ? ['--list-types'] : xclip('TARGETS'), 64 * 1024);
    // Each line is one target. A MIME parameter or unrelated text containing
    // an image type is not an offer of that exact target.
    const types = listing?.toString('utf8').split(/\r?\n/).map(type => type.trim());
    const type = TYPES.find(type => types?.includes(type));
    if (!type) return null;
    return command(program, wayland ? ['--no-newline', '--type', type] : xclip(type));
  }
  try {
    let data;
    if (platform === 'darwin') data = await command('osascript', ['-l', 'JavaScript', '-e', MAC_IMAGE]);
    else if (platform === 'win32') data = await command('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', WINDOWS_IMAGE]);
    else {
      if (env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === 'wayland' || !env.DISPLAY) data = await desktopImage(true);
      if (!data && env.DISPLAY) data = await desktopImage(false);
    }
    if (!data) return null;
    const mediaType = mediaTypeOf(data);
    if (!mediaType) return null;
    // Encode in multiples of three so the individual chunks have no padding.
    const chunks = [], stride = 3 * 256 * 1024;
    for (let offset = 0; offset < data.length; offset += stride) {
      if (offset) await yieldTurn();
      deadline.throwIfAborted();
      chunks.push(data.toString('base64', offset, offset + stride));
    }
    const ext = mediaType === 'image/jpeg' ? 'jpg' : mediaType.slice(6);
    return { mediaType, name: `clipboard-${Date.now()}.${ext}`, bytes: data.length, data: chunks.join('') };
  } finally { clearTimeout(timer); }
}
