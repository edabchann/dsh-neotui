// Keep mutable upload targets stable even if a different session is visible.
// Persist only explicitly enabled text; never serialize attachment data/receipts.
import { createHash } from 'node:crypto';
import { loadLocalState, saveLocalState, loadTuiConfig, promptHistory } from '../config.js';

export function localKey(app, id) {
  return createHash('sha256').update(JSON.stringify([app.localHost ? 'local' : app.api.base, id])).digest('hex');
}

export class DraftStore {
  #all = new Map();
  #timer;
  constructor(app) { this.app = app; }
  key(id) { return localKey(this.app, id); }
  get(id) {
    if (!this.#all.has(id)) {
      const text = loadLocalState('drafts', this.key(id), '');
      this.#all.set(id, { value: text, attachments: [], clipboardImages: [], undoStack: [], redoStack: [], atomicMarks: [], history: [] });
    }
    return this.#all.get(id);
  }
  hasAttachments() { return [...this.#all.values()].some(d => d.attachments.length); }
  hasUnsavedText() {
    for (const [id,d] of this.#all) {
      if (d.value && loadLocalState('drafts',this.key(id),'') !== d.value) return true;
    }
    return false;
  }
  cwd(id) { return this.app.sessions.find(s => s.sessionId === id)?.cwd ?? this.app.launchCwd ?? process.cwd(); }
  workspace(id) {
    const ws = this.app.workspaceItems?.find(w => w.sessionIds?.includes(id));
    return this.key(ws?.workspaceId ?? this.cwd(id));
  }
  save(id, chat) {
    if (!id) return;
    const { input } = chat;
    const draft = this.get(id);
    for (const key of ['value', 'cursor', 'undoStack', 'redoStack', 'atomicMarks', 'pendingPaste', 'pasteMark', 'selStart', 'selEnd', 'history']) draft[key] = input[key];
    draft.attachments = chat.attachments;
    draft.clipboardImages = chat.clipboardImages;
    if (draft.dirty) this.persist(id, input.value);
  }
  clearHistory({ cancelDraftWrites = false } = {}) {
    // History preferences are independent of the debounced plain-text draft.
    // Only explicit draft erasure or a policy change invalidates that write.
    if (cancelDraftWrites) clearTimeout(this.#timer);
    for (const draft of this.#all.values()) {
      draft.history = [];
      if (cancelDraftWrites) draft.dirty = false;
    }
  }
  changed(id, value) {
    if (!id || this.restoring || !loadTuiConfig().privacy?.persistDrafts) return;
    this.get(id).dirty = true;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.persist(id, value), 450);
    this.#timer.unref?.();
  }
  persist(id, value) {
    clearTimeout(this.#timer);
    if (saveLocalState('drafts', this.key(id), value)) this.get(id).dirty = false;
  }
  restore(id, chat) {
    const draft = this.get(id);
    const { input } = chat;
    chat.attachments = draft.attachments;
    chat.clipboardImages = draft.clipboardImages;
    input.fileRoot = this.cwd(id);
    input.fileCands = []; input.atCands = []; input.histIdx = -1;
    this.restoring = true;
    try { input.setValue(draft.value); } finally { this.restoring = false; }
    if (draft.cursor !== undefined) input.cursor = draft.cursor;
    for (const key of ['undoStack', 'redoStack', 'atomicMarks', 'pendingPaste', 'pasteMark', 'selStart', 'selEnd']) input[key] = draft[key] ?? null;
    input.history = promptHistory(this.workspace(id)).reverse();
  }
  release() {
    clearTimeout(this.#timer);
    for (const draft of this.#all.values()) for (const item of draft.attachments) item.controller?.abort();
    this.#all.clear();
  }
}
