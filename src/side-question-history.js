import { createHash, randomUUID } from "node:crypto";
import { clearHistory, loadLocalState, privacySettings, saveLocalState, tuiConfigFile } from "./config.js";

const STORAGE_KEY = "results";
const DEFAULT_LIMIT = 20;
const memories = new Map();
const persistedScopes = new Set();

function hostScope(host) {
  return host == null || host === "default"
    ? "default"
    : createHash("sha256").update(String(host)).digest("hex").slice(0, 32);
}

function validEntry(value) {
  if (!value || typeof value !== "object") return false;
  return typeof value.id === "string" && typeof value.question === "string" &&
    typeof value.answer === "string" && Number.isFinite(value.createdAt) &&
    value.question.length > 0 && value.answer.length > 0;
}

function normalize(items, limit) {
  if (!Array.isArray(items)) return [];
  const seen = new Set();
  const clean = [];
  for (const item of items) {
    if (!validEntry(item) || seen.has(item.id)) continue;
    seen.add(item.id);
    clean.push({
      id: item.id,
      question: item.question.slice(0, 32000),
      answer: item.answer.slice(0, 131072),
      createdAt: item.createdAt,
    });
    if (clean.length >= limit) break;
  }
  return clean;
}

/** Side-question results are memory-only unless the privacy switch opts in. */
export class SideQuestionHistory {
  constructor({ limit = DEFAULT_LIMIT, host = "default" } = {}) {
    this.limit = Math.max(1, Math.trunc(limit) || DEFAULT_LIMIT);
    this.host = hostScope(host);
  }
  get scopeKey() { return `${tuiConfigFile()}\0${this.host}`; }

  get memory() { return memories.get(`${tuiConfigFile()}\0${this.host}`) ?? []; }
  set memory(value) { memories.set(`${tuiConfigFile()}\0${this.host}`, value); }
  #storageKey() { return this.host === "default" ? STORAGE_KEY : `${STORAGE_KEY}:${this.host}`; }

  #settings() {
    return privacySettings();
  }

  #persistent() {
    const settings = this.#settings();
    return !settings.incognito && settings.sideQuestionHistory === true;
  }

  list() {
    const settings = this.#settings();
    if (settings.incognito) return [];
    if (!this.#persistent()) {
      // A history object that was previously persistent must stop exposing its
      // disk-backed entries immediately when the privacy switch is disabled;
      // a fresh default-memory object still retains its in-process results.
      if (persistedScopes.has(this.scopeKey)) { this.memory = []; return []; }
      return this.memory.map(item => ({ ...item }));
    }
    persistedScopes.add(this.scopeKey);
    const persisted = normalize(loadLocalState("sideQuestionHistory", this.#storageKey(), []), this.limit);
    const merged = normalize([...this.memory, ...persisted], this.limit);
    this.memory = merged;
    return merged.map(item => ({ ...item }));
  }

  add(question, answer) {
    if (this.#settings().incognito) return null;
    const q = String(question ?? "").trim().slice(0, 32000);
    const a = String(answer ?? "").trim().slice(0, 131072);
    if (!q || !a) return null;
    const entry = { id: randomUUID(), question: q, answer: a, createdAt: Date.now() };
    this.memory = normalize([entry, ...this.memory], this.limit);
    if (this.#persistent()) {
      persistedScopes.add(this.scopeKey);
      saveLocalState("sideQuestionHistory", this.#storageKey(), previous =>
        normalize([entry, ...normalize(previous, this.limit)], this.limit));
    }
    return { ...entry };
  }

  clear() {
    this.memory = [];
    return clearHistory("sideQuestionHistory");
  }
}

export const sideQuestionHistory = new SideQuestionHistory();

/** Keep persisted and in-memory result sets separate for each attached Host. */
export function sideQuestionHistoryFor(host) {
  return new SideQuestionHistory({ host });
}

/** Clear in-process results when the user explicitly clears local history. */
export function clearSideQuestionMemory(host) {
  const prefix = `${tuiConfigFile()}\0`;
  if (host !== undefined) {
    memories.delete(`${prefix}${hostScope(host)}`);
    return;
  }
  for (const key of memories.keys()) if (key.startsWith(prefix)) memories.delete(key);
}
