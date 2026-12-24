import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { resolve } from "node:path";

export const DEEPSEEK_CHAT_IMPORT_MAX_BYTES = 5 * 1024 * 1024 * 1024;
const IMPORT_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_NDJSON_LINE_BYTES = 4 * 1024 * 1024;
const MAX_NDJSON_RESPONSE_BYTES = 32 * 1024 * 1024;
const UPLOAD_PATH = "/api/deepseek-chat-import/archive";
const ARCHIVE_SIGNATURES = [
  Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  Buffer.from([0x50, 0x4b, 0x05, 0x06]),
  Buffer.from([0x50, 0x4b, 0x07, 0x08]),
];
const IMPORT_FAILURES = new Set([
  "too-large", "unreadable-archive", "missing-manifest", "missing-index", "unsupported-version",
  "no-conversations", "workspace-not-found", "busy", "signed-out", "no-chat-account",
  "account-request-failed", "export-failed", "export-timeout", "download-failed", "staging-failed",
]);

export class DeepseekChatImportError extends Error {
  constructor(code, message = "DeepSeek chat import failed") {
    super(message);
    this.name = "DeepseekChatImportError";
    this.code = code;
  }
}

/**
 * Upload one local DeepSeek export ZIP through the authenticated Host API.
 * The file is streamed without being logged or copied into a second buffer.
 * @param {import('./api.js').Api} api - Authenticated API instance with request().
 * @param {string} workspaceId - Existing destination Workspace id.
 * @param {string} filePath - Local path to a regular, non-symlink ZIP file.
 * @param {{signal?: AbortSignal, onProgress?: (progress: object) => void}} [options] - Cancellation and progress callback.
 * @returns {Promise<object>} The Host's validated import summary.
 * @throws {DeepseekChatImportError} For local-file or Host protocol failures.
 */
export async function importDeepseekChatArchive(api, workspaceId, filePath, { signal, onProgress } = {}) {
  if (!api || typeof api.request !== "function") throw new DeepseekChatImportError("arguments", "An authenticated API is required");
  if (typeof workspaceId !== "string" || workspaceId.length === 0) {
    throw new DeepseekChatImportError("arguments", "A Workspace id is required");
  }
  if (typeof filePath !== "string" || filePath.length === 0) {
    throw new DeepseekChatImportError("arguments", "A local ZIP path is required");
  }
  if (onProgress !== undefined && typeof onProgress !== "function") {
    throw new DeepseekChatImportError("arguments", "onProgress must be a function");
  }
  signal?.throwIfAborted();

  const path = resolve(filePath);
  let file;
  try {
    const link = await lstat(path);
    if (link.isSymbolicLink() || !link.isFile()) {
      throw new DeepseekChatImportError("invalid-file", "The selected path must be a regular ZIP file, not a symlink or directory");
    }
    // O_NOFOLLOW closes the lstat/open race on platforms that provide it.
    file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const info = await file.stat();
    if (!info.isFile()) throw new DeepseekChatImportError("invalid-file", "The selected path is not a regular file");
    if (!Number.isSafeInteger(info.size) || info.size < 22) {
      throw new DeepseekChatImportError("invalid-zip", "The selected file is too small to be a ZIP archive");
    }
    if (info.size > DEEPSEEK_CHAT_IMPORT_MAX_BYTES) {
      throw new DeepseekChatImportError("too-large", "The selected ZIP exceeds the 5 GiB local upload limit");
    }
    signal?.throwIfAborted();

    const signature = Buffer.alloc(4);
    const { bytesRead } = await file.read(signature, 0, signature.length, 0);
    if (bytesRead !== signature.length || !ARCHIVE_SIGNATURES.some(candidate => candidate.equals(signature))) {
      throw new DeepseekChatImportError("invalid-zip", "The selected file does not have a recognized ZIP signature");
    }

    const pathAndWorkspace = `${UPLOAD_PATH}?workspaceId=${encodeURIComponent(workspaceId)}`;
    const body = uploadBody(file, info.size, { signal, onProgress });
    try {
      return await api.request(pathAndWorkspace, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body,
        duplex: "half",
        signal,
        timeoutMs: IMPORT_TIMEOUT_MS,
      }, response => readImportResponse(response, workspaceId, onProgress, signal));
    } finally {
      await body.return?.();
    }
  } catch (error) {
    if (error instanceof DeepseekChatImportError) throw error;
    if (signal?.aborted) throw signal.reason ?? new DeepseekChatImportError("cancelled", "Import cancelled");
    // Do not echo filesystem paths, request URLs, response bodies, or archive content.
    throw new DeepseekChatImportError("transport", "Could not complete the DeepSeek chat import request");
  } finally {
    await file?.close().catch(() => {});
  }
}

async function* uploadBody(file, size, { signal, onProgress }) {
  const chunk = Buffer.allocUnsafe(64 * 1024);
  let loaded = 0;
  while (loaded < size) {
    signal?.throwIfAborted();
    const wanted = Math.min(chunk.length, size - loaded);
    const { bytesRead } = await file.read(chunk, 0, wanted, loaded);
    if (bytesRead <= 0) throw new DeepseekChatImportError("file-changed", "The selected ZIP changed during upload");
    loaded += bytesRead;
    onProgress?.({ phase: "uploading", loaded, total: size });
    // Each yielded chunk owns its bytes; subsequent reads cannot mutate it.
    yield Buffer.from(chunk.subarray(0, bytesRead));
  }
  const extra = Buffer.alloc(1);
  const { bytesRead } = await file.read(extra, 0, 1, size);
  if (bytesRead !== 0) throw new DeepseekChatImportError("file-changed", "The selected ZIP changed during upload");
}

async function readImportResponse(response, workspaceId, onProgress, signal) {
  const mediaType = response?.headers?.get?.("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "application/x-ndjson") {
    await response?.body?.cancel?.().catch(() => {});
    throw new DeepseekChatImportError("protocol", "Host returned an unexpected import response type");
  }
  if (!response.body?.getReader) throw new DeepseekChatImportError("protocol", "Host returned no NDJSON response stream");

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const state = { outcome: undefined, total: undefined, done: -1, progressSeen: false };
  let pending = Buffer.alloc(0);
  let received = 0;
  let complete = false;
  try {
    while (true) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) throw new DeepseekChatImportError("protocol", "Host returned an invalid NDJSON chunk");
      received += value.byteLength;
      if (received > MAX_NDJSON_RESPONSE_BYTES) throw new DeepseekChatImportError("protocol", "Host import response exceeded its size limit");

      let start = 0;
      for (let index = 0; index < value.length; index++) {
        if (value[index] !== 0x0a) continue;
        const bytes = pending.length === 0
          ? Buffer.from(value.subarray(start, index))
          : Buffer.concat([pending, value.subarray(start, index)]);
        pending = Buffer.alloc(0);
        processLine(bytes, decoder, state, workspaceId, onProgress);
        start = index + 1;
      }
      if (start < value.length) {
        pending = pending.length === 0
          ? Buffer.from(value.subarray(start))
          : Buffer.concat([pending, value.subarray(start)]);
      }
      if (pending.length > MAX_NDJSON_LINE_BYTES) throw new DeepseekChatImportError("protocol", "Host import response line exceeded its size limit");
    }
    if (pending.length > 0) processLine(pending, decoder, state, workspaceId, onProgress);
    if (state.outcome === undefined) {
      throw new DeepseekChatImportError("protocol", "Host ended the import response without a complete result");
    }
    complete = true;
    return state.outcome;
  } catch (error) {
    if (error instanceof DeepseekChatImportError) throw error;
    if (signal?.aborted) throw signal.reason ?? new DeepseekChatImportError("cancelled", "Import cancelled");
    throw new DeepseekChatImportError("protocol", "Host returned malformed NDJSON");
  } finally {
    if (!complete) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function processLine(bytes, decoder, state, workspaceId, onProgress) {
  if (bytes.length > MAX_NDJSON_LINE_BYTES) throw new DeepseekChatImportError("protocol", "Host import response line exceeded its size limit");
  if (bytes.at(-1) === 0x0d) bytes = bytes.subarray(0, -1);
  if (bytes.length === 0) throw new DeepseekChatImportError("protocol", "Host returned an empty NDJSON line");
  let line;
  try { line = JSON.parse(decoder.decode(bytes)); }
  catch { throw new DeepseekChatImportError("protocol", "Host returned malformed NDJSON"); }
  if (!isRecord(line) || state.outcome !== undefined) throw new DeepseekChatImportError("protocol", "Host returned an invalid import sequence");

  if (line.type === "progress") {
    if (!exactKeys(line, ["type", "done", "total"])
      || !isCount(line.done) || !isCount(line.total) || line.total === 0 || line.done > line.total
      || (state.total !== undefined && line.total !== state.total)
      || line.done < state.done
      || (!state.progressSeen && line.done !== 0)) {
      throw new DeepseekChatImportError("protocol", "Host returned invalid import progress");
    }
    state.progressSeen = true;
    state.total = line.total;
    state.done = line.done;
    onProgress?.({ phase: "importing", done: line.done, total: line.total });
    return;
  }
  if (line.type !== "outcome" || !exactKeys(line, ["type", "outcome"])) {
    throw new DeepseekChatImportError("protocol", "Host returned an invalid import result");
  }
  const outcome = line.outcome;
  if (!isRecord(outcome)) throw new DeepseekChatImportError("protocol", "Host returned an invalid import result");
  if (outcome.ok === false) {
    if (!exactKeys(outcome, ["ok", "error"]) || !isRecord(outcome.error)
      || !exactKeys(outcome.error, ["reason", "message"])
      || !IMPORT_FAILURES.has(outcome.error.reason) || typeof outcome.error.message !== "string") {
      throw new DeepseekChatImportError("protocol", "Host returned an invalid import failure");
    }
    throw new DeepseekChatImportError(outcome.error.reason, `Host rejected the DeepSeek import (${outcome.error.reason})`);
  }
  if (!state.progressSeen || outcome.ok !== true || !exactKeys(outcome, ["ok", "value"])) {
    throw new DeepseekChatImportError("protocol", "Host returned an invalid import result");
  }
  validateImportSummary(outcome.value, workspaceId);
  state.outcome = outcome.value;
}

function validateImportSummary(value, workspaceId) {
  if (!isRecord(value) || !exactKeys(value, ["workspaceId", "workspacePath", "sessionIds", "conversationCount", "omittedByLimit", "skipped"])
    || value.workspaceId !== workspaceId || typeof value.workspacePath !== "string"
    || !Array.isArray(value.sessionIds) || value.sessionIds.some(id => typeof id !== "string")
    || new Set(value.sessionIds).size !== value.sessionIds.length
    || !isCount(value.conversationCount) || !isCount(value.omittedByLimit)
    || !Array.isArray(value.skipped) || value.skipped.some(item => !isRecord(item)
      || !exactKeys(item, ["conversationId", "title", "reason"])
      || typeof item.conversationId !== "string" || (item.title !== null && typeof item.title !== "string")
      || typeof item.reason !== "string")) {
    throw new DeepseekChatImportError("protocol", "Host returned an invalid import summary");
  }
}

function exactKeys(value, keys) {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}
