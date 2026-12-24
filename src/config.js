// config.js — TUI-local config (display name/prefix etc.), persisted as JSON
// next to the theme file: $DSH_HOME/tui-config.json (or XDG config dir).
import { createHash } from "node:crypto";
import { unlinkSync } from "node:fs";
import { join, dirname } from "node:path";
import { userInfo } from "node:os";
import { DEFAULT_KEYBINDINGS, normalizeKeyBinding, validateKeySpec } from "./keybindings.js";
import { readObject, writeObject, withLocalLock } from "./privacy-store.js";

export { DEFAULT_KEYBINDINGS };

export function tuiConfigFile() {
  const base = process.env.DSH_HOME ?? (process.env.XDG_CONFIG_HOME ?? join(process.env.HOME ?? ".", ".config"));
  return join(base, "tui-config.json");
}

let cache = { file: null, data: null, at: 0 };

/** Read the TUI config ({} when absent); cached for 1s per file path. */
export function loadTuiConfig() {
  const now = Date.now();
  const file = tuiConfigFile();
  if (cache.file === file && cache.data && now - cache.at < 1000) return cache.data;
  let data;
  try {
    data = readObject(file);
  } catch {
    data = {};
  }
  cache = { file, data, at: now };
  return data;
}

// Always merge with the on-disk version, not the one-second display cache.
function updateConfig(change) {
  const file = tuiConfigFile();
  return withLocalLock(file, () => {
    const cfg = change(readObject(file));
    if (!cfg) return false;
    writeObject(file, cfg);
    reloadTuiConfig();
    return true;
  });
}

/** Merge a patch into the TUI config and write it back. Returns success. */
export function saveTuiConfig(patch) {
  return updateConfig((cfg) => ({ ...cfg, ...patch }));
}

let OS_USERNAME = null;
function osUsername() {
  if (OS_USERNAME !== null) return OS_USERNAME;
  try { OS_USERNAME = userInfo().username; } catch { OS_USERNAME = ""; }
  return OS_USERNAME;
}

/** Effective display name: config → env → OS login → fallback. */
export function userName() {
  const cfg = loadTuiConfig();
  return cfg.userPrefix
    || process.env.DSH_TUI_USER_PREFIX
    || osUsername()
    || process.env.USER
    || process.env.LOGNAME
    || "user";
}

/** "user > " style prefix for the user's own messages. */
export function userPrefix() {
  return `${userName()} > `;
}

export function busyEnter() {
  return loadTuiConfig().busyEnter === "steer" ? "steer" : "queue";
}

/** 前缀键字符表（leader/面板首屏与窗格子表共用）。可在 tui-config.json 的
 *  prefixKeys 段覆盖单键（如 { "rewind": "R" }）；非法字符回退默认。 */
const PREFIX_KEY_DEFAULTS = {
  search: "s", model: "m", theme: "d", history: "h", rewind: "r",
  config: "c", help: "?", editor: "G", permission: "a", panes: "p",
};
export function prefixKeys() {
  const raw = loadTuiConfig().prefixKeys ?? {};
  const out = { ...PREFIX_KEY_DEFAULTS };
  for (const [k, v] of Object.entries(raw)) {
    if (k in out && typeof v === "string" && v.length === 1) out[k] = v;
  }
  return out;
}

const privacyDefaults = {
  promptHistory: true, searchHistory: true, sideQuestionHistory: false, perWorkspace: false,
  incognito: false, persistDrafts: false,
};

function effectivePrivacy(cfg) {
  const settings = { ...privacyDefaults };
  for (const key of Object.keys(settings)) {
    if (typeof cfg.privacy?.[key] === "boolean") settings[key] = cfg.privacy[key];
  }
  if (process.env.DSH_TUI_INCOGNITO === "1") settings.incognito = true;
  return settings;
}

export function privacySettings() {
  try { return effectivePrivacy(readObject(tuiConfigFile())); }
  catch { return { ...privacyDefaults, incognito: true }; }
}

export function savePrivacySettings(patch) {
  if (!patch || !Object.entries(patch).every(([k, v]) => Object.hasOwn(privacyDefaults, k) && typeof v === "boolean")) return false;
  return updateConfig((cfg) => ({ ...cfg, privacy: { ...cfg.privacy, ...patch } }));
}

// Never import shared history into a workspace, nor expose local paths as keys.
function historyScope(cfg, workspace, create = false) {
  if (!effectivePrivacy(cfg).perWorkspace) return cfg;
  const id = createHash("sha256").update(workspace || process.cwd()).digest("hex");
  if (create) {
    cfg.workspaceHistory ??= {};
    cfg.workspaceHistory[id] ??= {};
  }
  return cfg.workspaceHistory?.[id];
}

function historyItems(scope, key) {
  const raw = scope?.[key];
  if (!Array.isArray(raw)) return [];
  const items = raw.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim());
  return key === "promptHistory" ? items.slice(0, 50) : items.slice(-20);
}

function readHistory(key, workspace) {
  try {
    const cfg = readObject(tuiConfigFile());
    const settings = effectivePrivacy(cfg);
    if (settings.incognito || !settings[key]) return [];
    return historyItems(historyScope(cfg, workspace), key);
  } catch { return []; }
}

function remember(key, text, workspace) {
  const value = String(text ?? "").trim();
  if (!value || process.env.DSH_TUI_INCOGNITO === "1") return null;
  let next;
  const saved = updateConfig((cfg) => {
    const settings = effectivePrivacy(cfg);
    if (settings.incognito || !settings[key]) return null;
    const scope = historyScope(cfg, workspace, true);
    const previous = historyItems(scope, key).filter((item) => item !== value);
    next = key === "promptHistory" ? [value, ...previous].slice(0, 50) : [...previous, value].slice(-20);
    scope[key] = next;
    return cfg;
  });
  return saved ? next : null;
}

// Prompt picker is newest-first; the search Input walks backwards from the end.
export function promptHistory(workspace) { return readHistory("promptHistory", workspace); }
export function rememberPrompt(text, workspace) {
  return remember("promptHistory", text, workspace) ?? promptHistory(workspace);
}
export function searchHistory(workspace) { return readHistory("searchHistory", workspace); }
export function rememberSearchQuery(query, workspace) {
  return !!remember("searchHistory", query, workspace);
}

const localKinds = new Set(["drafts", "layout", "sessions", "sideQuestionHistory"]);
function stateFile(kind) { return join(dirname(tuiConfigFile()), `tui-${kind}.json`); }
function allowed(kind, settings) {
  return localKinds.has(kind) && !settings.incognito && (kind === "drafts" ? settings.persistDrafts
    : kind === "sideQuestionHistory" ? settings.sideQuestionHistory : true);
}

/** Pass null as key for the complete snapshot. Drafts are text only, opt-in. */
export function loadLocalState(kind, key, fallback = null) {
  if (!allowed(kind, privacySettings())) return fallback;
  try {
    const values = readObject(stateFile(kind));
    if (kind === "drafts") {
      for (const k of Object.keys(values)) if (typeof values[k] !== "string") delete values[k];
    }
    if (key === null) return values;
    return Object.hasOwn(values, key) ? values[key] : fallback;
  } catch { return fallback; }
}

/** A synchronous updater receives the latest value (or null) under the lock.
 *  Return null to delete, undefined to abort. Never use keys as file paths. */
export function saveLocalState(kind, key, value) {
  if (typeof key !== "string" || !key || !allowed(kind, privacySettings())) return false;
  return withLocalLock(tuiConfigFile(), () => {
    if (!allowed(kind, privacySettings())) return false;
    const file = stateFile(kind);
    const values = readObject(file);
    const next = typeof value === "function" ? value(Object.hasOwn(values, key) ? values[key] : null) : value;
    if (next === undefined || typeof next?.then === "function") return false;
    if (next === null || (kind === "drafts" && next === "")) {
      if (!Object.hasOwn(values, key)) return true;
      delete values[key];
      writeObject(file, values);
    } else {
      if (kind === "drafts" && typeof next !== "string") return false;
      writeObject(file, { ...values, [key]: next });
    }
    return true;
  });
}

/** Explicit erasure is allowed even with recording disabled. When workspace
 *  is omitted, include inactive scopes; session drafts have no workspace key. */
export function clearHistory(kind = "all", workspace) {
  if (!["all", "prompt", "search", "drafts", "sideQuestionHistory"].includes(kind)) return false;
  if (["drafts", "sideQuestionHistory"].includes(kind) && workspace !== undefined) return false;
  return withLocalLock(tuiConfigFile(), () => {
    if (["all", "prompt", "search"].includes(kind)) {
      const file = tuiConfigFile();
      const cfg = readObject(file);
      const scopes = workspace === undefined ? [cfg, ...Object.values(cfg.workspaceHistory ?? {})] : [historyScope(cfg, workspace)];
      for (const scope of scopes) {
        if (kind !== "search") delete scope?.promptHistory;
        if (kind !== "prompt") delete scope?.searchHistory;
      }
      if (kind === "all" && workspace === undefined) delete cfg.workspaceHistory;
      writeObject(file, cfg);
      reloadTuiConfig();
    }
    if (workspace === undefined && (kind === "all" || kind === "drafts" || kind === "sideQuestionHistory")) {
      const kinds = kind === "all" ? ["drafts", "sideQuestionHistory"] : [kind];
      for (const localKind of kinds) {
        try { unlinkSync(stateFile(localKind)); }
        catch (e) { if (e.code !== "ENOENT") throw e; }
      }
    }
    return true;
  });
}

/** Pre-registry one-slot defaults that would silently kill the new two-slot
 *  bindings (e.g. an old sessionFilter "/" override removes Ctrl+F). */
const LEGACY_KEY_VALUES = {
  sessionFilter: { mode: "normal", key: "/" },
  skills: { mode: "normal", key: "Ctrl+K" },
};

/** Split one legacy two-slot binding into two directional functions.
 *  pre-0.4.x pane focus was a single homeSwitch with key/key2; a stored
 *  custom remap now powers panePrev/paneNext independently. */
function splitLegacyHomeSwitch(stored) {
  const n = normalizeKeyBinding(stored);
  if (!n.key || !n.key2 || !validateKeySpec(n.key).ok || !validateKeySpec(n.key2).ok) return null;
  return {
    panePrev: { mode: n.mode, key: n.key, key2: "" },
    paneNext: { mode: n.mode, key: n.key2, key2: "" },
  };
}

/** Effective two-slot keybindings: defaults merged per id with user overrides. */
export function keyBindings() {
  const stored = loadTuiConfig().keyBindings ?? {};
  const overrides = { ...stored };
  if (stored.homeSwitch && !Object.hasOwn(stored, "panePrev") && !Object.hasOwn(stored, "paneNext")) {
    Object.assign(overrides, splitLegacyHomeSwitch(stored.homeSwitch) ?? {});
  }
  const merged = {};
  for (const id of Object.keys(DEFAULT_KEYBINDINGS)) {
    const def = DEFAULT_KEYBINDINGS[id];
    const raw = overrides[id];
    if (!raw) { merged[id] = { ...def }; continue; }
    const normalized = normalizeKeyBinding(raw);
    // A saved legacy default value maps back onto the current defaults so
    // remapped chords (Ctrl+F, Ctrl+Left/Right, Ctrl+H) keep working.
    const legacy = LEGACY_KEY_VALUES[id];
    if (legacy && !Object.hasOwn(raw, "key2") && normalized.mode === legacy.mode && normalized.key === legacy.key) {
      merged[id] = { ...def };
      continue;
    }
    if (!normalized.key || !validateKeySpec(normalized.key).ok) { merged[id] = { ...def }; continue; }
    const key2 = Object.hasOwn(raw, "key2")
      ? (normalized.key2 && validateKeySpec(normalized.key2).ok ? normalized.key2 : "")
      : def.key2;
    merged[id] = { mode: normalized.mode, key: normalized.key, key2 };
  }
  return merged;
}
export function setKeyBinding(id, value) {
  if (!Object.hasOwn(DEFAULT_KEYBINDINGS, id)) return false;
  const normalized = normalizeKeyBinding(value);
  if (!normalized.key || !validateKeySpec(normalized.key).ok) return false;
  if (normalized.key2 && !validateKeySpec(normalized.key2).ok) return false;
  return updateConfig((cfg) => ({ ...cfg, keyBindings: { ...cfg.keyBindings, [id]: normalized } }));
}
export function resetKeyBinding(id) {
  return updateConfig((cfg) => {
    delete cfg.keyBindings?.[id];
    return cfg;
  });
}

/** Drop the 1s read cache so an external editor's changes apply immediately. */
export function reloadTuiConfig() { cache = { file: null, data: null, at: 0 }; }

/** Fold defaults (settings → 默认展开/折叠): think/tool blocks and the
 *  todo list, with the shipped defaults when nothing is configured. */
export function foldDefaults() {
  const fd = loadTuiConfig().foldDefaults ?? {};
  return {
    think: fd.think !== false,      // think blocks default expanded
    bash: fd.bash === true,         // tool blocks default collapsed
    todos: fd.todos !== false,      // todo list default visible
  };
}
