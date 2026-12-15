import { constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';

// Client budgets, not promises about the (possibly more restrictive) Host.
export const CHUNK_BYTES = 512 * 1024;
export const MAX_READ_BYTES = 32 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 256 * 1024 * 1024;
export const MAX_ENCODED_BYTES = 8 * 1024 * 1024;

function failure(code, message) { return Object.assign(new Error(message), { code }); }
function changed() { return failure('file-changed', '文件在读取过程中发生变化，请重试'); }

export function transferFailure(error, signal) {
  if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'cancelled') {
    error = failure('aborted', '已取消文件传输');
  }
  const missing = ['workspace-file/not-found', 'workspace-file/not-regular-file', 'ENOENT'].includes(error?.code);
  return { ok: false, missing, error };
}

function unwrap(result) {
  if (!result?.ok) throw result?.error ?? failure('protocol', 'Host 未返回传输结果');
  return result.value;
}

export function checkSize(size, limit) {
  if (size == null) return;
  if (!Number.isSafeInteger(size) || size < 0) throw failure('protocol', '文件大小无效');
  if (size > limit) throw failure('too-large', `文件过大（${size} bytes，限制 ${limit} bytes）`);
}

function localInfo(path, info) {
  if (!info.isFile()) throw failure('not-file', '只能读取普通文件');
  return { absolutePath: path, bytes: info.size, version: `${info.dev}:${info.ino}:${info.mtimeMs}:${info.ctimeMs}` };
}

// Keep only one window in flight. Each retry opens a fresh source; no chunk or
// staged receipt can be reused across versions or Sessions.
export async function openSource({ path, local, metadata, read, signal, limit, onProgress }) {
  signal?.throwIfAborted();
  const info = local ? localInfo(path, await stat(path)) : unwrap(await metadata(signal));
  signal?.throwIfAborted();
  if (!info) throw failure('protocol', 'Host 未返回文件大小信息');
  checkSize(info.bytes, limit);
  let total = info.bytes ?? null, version = info.version;
  const report = (phase, loaded) => {
    signal?.throwIfAborted();
    onProgress?.({ phase, loaded, total });
    signal?.throwIfAborted();
  };
  report('reading', 0);
  async function* chunks(phase = 'reading') {
    let offset = 0, handle;
    try {
      signal?.throwIfAborted();
      if (local) {
        handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
        if (localInfo(path, await handle.stat()).version !== version) throw changed();
      }
      for (;;) {
        signal?.throwIfAborted();
        const length = Math.min(CHUNK_BYTES, Math.max(1, (total ?? limit) - offset));
        let data, eof;
        if (handle) {
          const buffer = Buffer.allocUnsafe(length);
          const { bytesRead } = await handle.read(buffer, 0, length, offset);
          data = buffer.subarray(0, bytesRead);
          eof = offset + bytesRead >= total;
          if (eof && localInfo(path, await handle.stat()).version !== version) throw changed();
        } else {
          const page = unwrap(await read({ offset, length, signal }));
          if (page.offset !== undefined && page.offset !== offset) throw failure('protocol', 'Host 返回了错误的文件偏移量');
          checkSize(page.bytes, limit);
          version ??= page.version;
          total ??= page.bytes ?? null;
          if ((page.version != null && page.version !== version) || (page.bytes != null && page.bytes !== total)) throw changed();
          data = page.data;
          eof = page.eof ?? (total === null ? data.length < length : offset + data.length >= total);
        }
        if (data.length > length || (!data.length && !eof)) throw failure('protocol', 'Host 返回的分块长度无效');
        offset += data.length;
        checkSize(offset, limit);
        if (total !== null && (offset > total || (eof && offset !== total))) throw changed();
        if (eof) total ??= offset;
        report(phase, offset);
        if (data.length) yield data;
        if (eof) break;
      }
    } finally { await handle?.close(); }
  }
  return { info, chunks, report };
}

export async function collect(source) {
  const pages = [];
  for await (const page of source.chunks()) pages.push(page);
  const data = pages.length === 1 ? pages[0] : Buffer.concat(pages);
  return { ...source.info, data, offset: 0, bytes: data.length, eof: true };
}

// DSH 0.3 raw uploads use HTTP JSON results, *not* a Typert envelope. Do not
// replay a failed POST over the encoded RPC: the Host might have accepted it.
export async function streamUpload(api, source, { sessionId, name, signal }) {
  const params = new URLSearchParams({ sessionId });
  if (name) params.set('name', name);
  let loaded = 0, readError, complete = false;
  async function* body() {
    try {
      for await (const page of source.chunks('uploading')) {
        loaded += page.length;
        yield page;
      }
      complete = true;
    } catch (error) { readError = error; throw error; }
  }
  const stream = body();
  try {
    const result = await api.request(`/api/session/uploadFileBinary?${params}`, {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' },
      body: stream, duplex: 'half', signal, timeoutMs: 300_000,
    }, response => response.json());
    const value = unwrap(result);
    if (!complete || (value?.file?.bytes != null && value.file.bytes !== loaded)) {
      throw failure('protocol', 'Host 上传回执与传输大小不一致');
    }
    return { value, loaded };
  } catch (error) {
    // Fetch wraps source errors in TypeError; preserve the actionable cause.
    throw readError ?? error;
  } finally { await stream.return(); }
}
