// One submission belongs to the session that created it. Never ask the UI
// for a session, a mode or an attachment after the first await.
import { open, stat, readdir } from 'node:fs/promises';
import { resolve, basename, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';

export const MEDIA_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
export const IMAGE_EXT = /\.(png|jpe?g|webp|gif)$/i;
export function* mentions(text) {
  for (const match of text.matchAll(/(?<![\p{L}\p{N}_.@])@(?:"([^"\n]+)"|'([^'\n]+)'|((?:\\ |[^\s@"'])+))/gu)) {
    const path = match[1] ?? match[2] ?? match[3].replaceAll('\\ ', ' ');
    yield { path, start: match.index, end: match.index + match[0].length, mediaType: MEDIA_TYPES[IMAGE_EXT.exec(path)?.[1]?.toLowerCase()] };
  }
}

export function buildPromptParts(text, { readFile } = {}) {
  const parts = [], images = [], errors = [];
  let last = 0;
  for (const { path, start, end, mediaType } of mentions(text)) {
    if (!mediaType) continue;
    try {
      const data = readFile(path);
      if (data == null) throw new Error('文件不存在');
      parts.push({ type: 'text', text: text.slice(last, start) }, { type: 'image', mediaType, data, name: basename(path) });
      images.push(path);
      last = end;
    } catch (e) { errors.push(`${path}: ${e.message}`); }
  }
  parts.push({ type: 'text', text: text.slice(last) });
  return { parts, images, errors };
}

async function localBytes(path, limit, truncate) {
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || (!truncate && info.size > limit)) throw new Error('文件不可读或过大');
    const data = Buffer.alloc(Math.min(info.size, limit));
    const { bytesRead } = await file.read(data);
    return data.subarray(0, bytesRead);
  } finally { await file.close(); }
}

function referencedValue(result, path) {
  if (result?.ok && result.value != null) return result.value;
  // An ordinary @name need not denote a file. Transport, permission and
  // cancellation errors are not evidence that an intended reference is absent.
  if (result?.missing && result.error?.code !== 'workspace-file/not-regular-file') return null;
  throw new Error(`引用读取失败: ${path} · ${result?.error?.message || 'Host 文件不可用'}`);
}

async function prepare(job, files) {
  const { text, sessionId, cwd, local, hosted } = job;
  const images = new Map(), blocks = [], seen = new Set();
  const opts = { sessionId };
  for (const { path, mediaType } of mentions(text)) {
    if (seen.has(path)) continue;
    seen.add(path);
    if (seen.size > 64) throw new Error('一次最多引用 64 个文件');
    if (hosted && !isAbsolute(path) && !path.startsWith('~/') && !isAbsolute(cwd ?? '')) {
      throw new Error('尚未取得 Host 会话工作目录，请刷新会话后重试');
    }
    const full = path.startsWith('~/') ? (local ? resolve(homedir(), path.slice(2)) : path) : isAbsolute(path) ? path : resolve(cwd, path);
    try {
      if (mediaType) {
        const data = hosted ? (await files.readAll(full, opts)).value?.data : local ? await localBytes(full, 32 << 20, false) : null;
        if (data) images.set(path, data.toString('base64'));
        continue;
      }
      if (!hosted && !local) continue;
      const isDir = hosted ? await files.isDirectory(full, opts) : (await stat(full)).isDirectory();
      let body;
      if (isDir) {
        const entries = hosted ? referencedValue(await files.list(full, opts), path)?.map(row => row.name) : await readdir(full);
        body = entries?.slice(0, 200).join('\n');
      } else {
        body = hosted ? referencedValue(await files.readText(full, { ...opts, offset: 1, limit: 800 }), path)?.text : (await localBytes(full, 32768, true)).toString('utf8');
      }
      if (body != null) blocks.push({ type: 'text', text: `\n<@${path} ${isDir ? '目录' : '文件'}内容>\n${body}`.slice(0, 8192) });
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  const { parts, errors } = buildPromptParts(text, { readFile: path => images.get(path) });
  if (errors.length) throw new Error(`图片读取失败: ${errors.join('；')}`);
  parts.push(...blocks, ...job.images.map(({ data, name, mediaType }) => ({ type: 'image', data, name, mediaType })),
    ...job.attachments.filter(a => a.receiptId).map(a => ({ type: 'file', receiptId: a.receiptId })));
  return parts.filter(p => p.type !== 'text' || p.text.trim());
}

export class Outbox {
  jobs = new Map();
  #tails = new Map();
  constructor(app) { this.app = app; }
  forSession(id) { return [...this.jobs.values()].filter(job => job.sessionId === id); }
  submit({ sessionId, text, mode, images, attachments }) {
    const { sessions, files, api, localHost } = this.app;
    const hosted = api.modern === true || files?.usable === true;
    const job = {
      sessionId, text, mode, requestId: randomUUID(), created: Date.now(),
      cwd: sessions?.find(s => s.sessionId === sessionId)?.cwd || (hosted ? undefined : process.cwd()),
      local: localHost !== false && !hosted, hosted,
      images: images.slice(), attachments: attachments.slice(),
    };
    this.jobs.set(job.requestId, job);
    return this.#schedule(job);
  }
  retry(job) {
    if (!this.jobs.has(job.requestId) || job.state !== 'failed') return;
    // A retry after a lost acknowledgement must have exactly the same id AND
    // bytes, including referenced files that may have changed in the meantime.
    if (job.hosted && !job.payload && !job.cwd) job.cwd = this.app.sessions?.find(s => s.sessionId === job.sessionId)?.cwd;
    return this.#schedule(job);
  }
  discard(job) {
    if (job.state !== 'failed') return false;
    return this.jobs.delete(job.requestId);
  }
  #schedule(job) {
    job.state = 'queued';
    const { sessionId } = job;
    const next = (this.#tails.get(sessionId) ?? Promise.resolve()).then(() => this.#send(job));
    this.#tails.set(sessionId, next);
    next.finally(() => { if (this.#tails.get(sessionId) === next) this.#tails.delete(sessionId); });
    return next;
  }
  async #send(job) {
    const { sessionId, requestId, mode } = job;
    try {
      job.state = 'preparing'; this.app.redraw?.();
      job.payload ??= { sessionId, requestId, mode, content: await prepare(job, this.app.files), clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
      if (!job.payload.content.length) throw new Error('消息没有可发送的内容');
      job.state = 'sending'; this.app.redraw?.();
      const result = await this.app.api.call('session.prompt', job.payload);
      this.jobs.delete(requestId);
      job.state = 'sent';
      if (result?.command?.text) this.app.toast(result.command.text);
      else if (this.app.currentSession === sessionId) this.app.toast('✓ 已送达');
    } catch (err) {
      job.uncertain = job.state === 'sending' && (!err.code || ['transport','timeout','aborted','cancelled','protocol'].includes(err.code) || err.status >= 500);
      job.state = 'failed';
      job.error = err.message;
      this.app.toast(`发送${job.uncertain ? '结果未知' : '失败'} · ${sessionId.slice(0, 8)}：${job.error} · /outbox`);
    } finally { this.app.redraw?.(); }
    return job;
  }
}

export const jobLabel = job => ({ queued: '排队中', preparing: '准备附件', sending: '正在发送', failed: job.uncertain ? '回执未知' : '发送失败' })[job.state];
