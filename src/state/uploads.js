import { randomUUID } from 'node:crypto';
import { IMAGE_EXT, MEDIA_TYPES } from './outbox.js';

export function stageUploads(app, picked, sessionId = app.currentSession) {
  const draft = app.drafts.get(sessionId);
  if (app.currentSession === sessionId) {
    draft.attachments = app.chat.attachments;
    draft.clipboardImages = app.chat.clipboardImages;
  }
  const batch = picked.map(file => ({ ...file, id: randomUUID(), sessionId, pending: true, phase: 'queued' }));
  draft.attachments.push(...batch);
  app.chat.inputChanged();
  return runBatch(app, draft, batch, sessionId);
}

export function retryUpload(app, item) {
  if (item.pending || !item.binary || !item.path) return;
  item.pending = true;
  return runBatch(app, app.drafts.get(item.sessionId), [item], item.sessionId);
}

async function runBatch(app, draft, batch, sessionId) {
  const { files } = app;
  let images = 0, hosted = 0, meta = 0;
  for (const item of batch) {
    if (!draft.attachments.includes(item)) continue;
    const controller = new AbortController();
    item.controller = controller;
    item.phase = 'reading'; item.percent = 0;
    const opts = { sessionId, signal: controller.signal, source: item.source, sourceSessionId: item.sourceSessionId,
      onProgress({ phase, loaded, total }) {
        item.phase = phase;
        item.percent = total ? Math.floor(100 * loaded / total) : null;
        if (app.currentSession === sessionId) app.redraw();
      } };
    try {
      const image = IMAGE_EXT.exec(item.path);
      const result = image ? await files.readAll(item.path, { ...opts, sessionId: item.sourceSessionId ?? sessionId })
        : await files.uploadAttachment(item.path, item.name, opts);
      if (!draft.attachments.includes(item)) continue;
      // HostFiles can resolve with {ok:false} instead of rejecting on abort.
      // A cancelled row must remain retryable and block text-only submission.
      controller.signal.throwIfAborted();
      if (!result.ok) throw new Error(result.error?.message ?? 'Host 附件接口不可用');
      delete item.binary; delete item.error;
      if (image) {
        const bytes = result.value.data;
        Object.assign(item, { mediaType: MEDIA_TYPES[image[1].toLowerCase()], data: bytes.toString('base64'), bytes: bytes.length });
        draft.clipboardImages.push(item); images++;
      } else {
        Object.assign(item, result.value, { name: result.value.name || item.name, hosted: true }); hosted++;
      }
    } catch (err) {
      if (!draft.attachments.includes(item)) continue;
      item.binary = true;
      item.error = controller.signal.aborted ? '已取消' : err.message;
      if (!app.api.modern && app.localHost !== false) item.bytes ??= files.statLocal?.(item.path)?.bytes;
      meta++;
    } finally {
      item.pending = false; delete item.controller;
      if (app.currentSession === sessionId) app.chat.inputChanged();
    }
  }
  if (app.currentSession !== sessionId) return;
  const status = [images && `${images} 个图片附件`, hosted && `${hosted} 个 Host 附件（可发送）`, meta && `${meta} 个仅元数据（Ctrl+O 查看原因或重试）`].filter(Boolean);
  if (status.length) app.toast(status.join('；'));
}
