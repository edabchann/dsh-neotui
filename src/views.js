import { applyEvent, nodeForEvents, countDispatch, forEachDispatch, DISPATCH_MAX_DEPTH, DISPATCH_MAX_NODES, DISPATCH_RENDER_LINES } from './state/events.js';
export { nodeForEvents } from './state/events.js';
import { SidebarTree } from './sidebar.js';
import { SLASH_COMMANDS, isLocalCommand } from './commands.js';
// views.js — App composition: session list + chat timeline + approvals + status.
import { Screen } from "./screen.js";
import { renderMd, C } from "./md.js";
import { truncate, strWidth, pad, bars, fmtDuration, fmtClock, fmtDateTime, graphemes, graphemeWidth, takeGraphemes, bytesLabel, prettyJson, looksLikeJson } from "./text.js";
import { readFileSync, appendFileSync, mkdirSync, existsSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from 'node:crypto';
import { spawnSync } from "node:child_process";
import { runSideQuestion } from './side-question.mjs';
import { askSideQuestion } from './side-question-popup.js';
import { ConnectionPanel, connectionLabel } from './connection-panel.js';
import { CompatPanel } from './compat-panel.js';
import { DiffPanel } from './diff.js';
import { exportSession as saveSession, ExportPanel } from './session-export.js';
import { AgentPanel } from './agent-panel.js';
import { openTaskConsole } from './task-console.js';
import { ToolJournal } from './tool-journal.js';
import { projectedCacheStats } from './cache-model.js';
import { CachePanel } from './cache-panel.js';
import { SessionLibrary, SessionLibraryState } from './session-library.js';
import { AdvancedSearchPanel } from './search-panel.js';
import { clipboardImage } from './clipboard.js';
import { Leader, leaderGroups } from './leader.js';
import { PrivacyPanel } from './privacy.js';
import { NotificationCenter } from './notifications.js';
import { WindowViews, exchange, dividerAt, partition, readLayout, storeLayout, storeNamedLayout, listNamedLayouts, deleteNamedLayout } from './state/windows.js';
import { environmentForWorkspace, setEnvironmentMainDirectory } from './workspace-environments.js';
import { join, basename, dirname } from "node:path";
import { tmpdir, homedir } from "node:os";
import { Widget, ScrollView, Input, Popup, Menu, StatusBar, wrapIndex } from "./widgets.js";
import { UploadPicker } from "./file-picker.js";
import { HostFiles } from "./host-files.js";
import { DraftStore } from './state/drafts.js';
import { Outbox, jobLabel } from './state/outbox.js';
export { buildPromptParts } from './state/outbox.js';
import { OutboxPanel } from './outbox-panel.js';
import { stageUploads, retryUpload } from './state/uploads.js';
import { privacySettings } from './config.js';
import { ConnectionHistory, formatConnectionSummary } from './terminal-capabilities.js';
import { userPrefix, saveTuiConfig, loadTuiConfig, userName, busyEnter, foldDefaults, keyBindings, tuiConfigFile, reloadTuiConfig, searchHistory, rememberSearchQuery, promptHistory, rememberPrompt, prefixKeys } from "./config.js";
import { bindingMatchFor, matchKeyBinding, CHAT_BINDING_ORDER, KEYBINDING_ORDER, INPUT_BINDING_ORDER, INPUT_EDIT_BINDING_ORDER } from "./keybindings.js";
export { userPrefix, saveTuiConfig, loadTuiConfig, userName, busyEnter, foldDefaults, promptHistory, rememberPrompt } from "./config.js";
import {
  Picker, buildCommandPalette, buildModelPicker, buildModePicker, buildPermissionPicker,
  modeName, permName, WorkspacePanel, TrajectoryPanel, DirPicker, AttachmentPanel,
  ImagePopup, kittyCapable, GoalPanel, SettingsPanel,
  SkillsPanel, ControlPanel, QueuePanel, ModelPanel, fmtMs, ThemePickerBuffer,
  SubagentPage, TasksPage, ChangesPage,
} from "./panels.js";

import { T, themeName, cycleTheme } from "./theme.js";
import { LOGO_COLS, LOGO_ROWS, LOGO_PALETTE, LOGO_GRID } from "./logo.js";
import { ASCII_LOGO_COLS, ASCII_LOGO_ROWS, ASCII_LOGO_RAMP, ASCII_LOGO_PALETTE, ASCII_LOGO_GRID } from "./ascii-logo.js";
// Live theme accessor: K.K.DIM etc. resolve against the active palette at render time.
const K = new Proxy({}, { get(_k, key) { return T[key]; } });

/** Case-insensitive spans mapped back to original graphemes. Lowercasing may
 *  expand one grapheme (notably U+0130), so raw folded string offsets are not
 *  safe source offsets. */
function caseInsensitiveParts(text, query) {
  const source = graphemes(String(text ?? ""));
  const needle = graphemes(String(query ?? "")).map((g) => g.toLowerCase()).join("");
  if (!needle) return [{ t: source.join(""), hit: false }];
  let folded = "";
  const owner = [];
  source.forEach((g, index) => {
    const lower = g.toLowerCase();
    folded += lower;
    // String#indexOf offsets are UTF-16 code-unit offsets.
    for (let i = 0; i < lower.length; i++) owner.push(index);
  });
  const parts = [];
  let cursor = 0, from = 0;
  while (from <= folded.length - needle.length) {
    const at = folded.indexOf(needle, from);
    if (at < 0) break;
    from = at + Math.max(1, needle.length);
    const start = owner[at], end = owner[at + needle.length - 1] + 1;
    if (start == null || end == null || start < cursor) continue;
    if (start > cursor) parts.push({ t: source.slice(cursor, start).join(""), hit: false });
    parts.push({ t: source.slice(start, end).join(""), hit: true });
    cursor = end;
  }
  if (cursor < source.length) parts.push({ t: source.slice(cursor).join(""), hit: false });
  return parts.length ? parts : [{ t: source.join(""), hit: false }];
}

/** Non-overlapping query matches as source-grapheme index ranges [{start,end}],
 *  sorted ascending. `cap` bounds the scanned prefix so a megabyte tool result
 *  cannot stall a frame; matches beyond the cap simply stay unhighlighted. */
function caseInsensitiveRanges(text, query, cap = Infinity) {
  const source = graphemes(String(text ?? ""));
  const needle = graphemes(String(query ?? "")).map((g) => g.toLowerCase()).join("");
  if (!needle) return [];
  const n = Math.min(source.length, Math.max(0, cap));
  let folded = "", owner = [];
  for (let i = 0; i < n; i++) {
    const lower = source[i].toLowerCase();
    folded += lower;
    for (let j = 0; j < lower.length; j++) owner.push(i);
  }
  const ranges = [];
  let from = 0, cursor = 0;
  while (from <= folded.length - needle.length) {
    const at = folded.indexOf(needle, from);
    if (at < 0) break;
    from = at + Math.max(1, needle.length);
    const start = owner[at], end = owner[at + needle.length - 1] + 1;
    if (start == null || end == null || start < cursor) continue;
    ranges.push({ start, end });
    cursor = end;
  }
  return ranges;
}

/** Like wrapDisplayText but each line carries the source-grapheme index range
 *  it came from, so a match spanning a wrap boundary can be split across lines. */
function wrapDisplayTextWithOffsets(value, width) {
  const out = [];
  let index = 0;
  for (const raw of String(value ?? "").split("\n")) {
    if (!raw) { out.push({ text: "", start: index, end: index }); index += 1; continue; }
    let line = "", used = 0, start = index;
    for (const g of graphemes(raw)) {
      const gw = graphemeWidth(g);
      if (line && used + gw > width) { out.push({ text: line, start, end: index }); line = ""; used = 0; start = index; }
      line += g; used += gw; index += 1;
    }
    out.push({ text: line, start, end: index });
    index += 1; // the newline grapheme between raw lines
  }
  return out;
}

/** Heuristic: does the string carry raw binary payload (NUL bytes or a large
 *  share of control characters)? Such results are metadata-only, never dumped. */
function isLikelyBinary(text) {
  const s = String(text ?? "");
  if (!s) return false;
  const n = Math.min(s.length, 8192);
  let control = 0;
  for (let i = 0; i < n; i++) {
    const c = s.charCodeAt(i);
    if (c === 0) return true;
    if (c < 32 && c !== 9 && c !== 10 && c !== 13) control++;
  }
  return n > 0 && control / n > 0.1;
}

/** Extract the Host spill-file path from a truncated tool-output notice. */
function spillPathFromText(text) {
  const s = String(text ?? "");
  const patterns = [
    /full output[^\n]*?([^\s\]]+)\s*\]/i,   // [output truncated; full output: /path]
    /stored at:\s*(\S+)/i,                  // Full grep result stored at: /path
    /spill[^\n]*?\bat:\s*(\S+)/i,           // … spilled to: /path
  ];
  for (const re of patterns) {
    const m = s.match(re);
    if (!m) continue;
    const path = m[1].replace(/[\]),;]+$/, "");
    if (path.length > 1) return path;
  }
  return null;
}

export const TUI_VERSION = (() => {
  try { return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version; }
  catch { return "unknown"; }
})();
function releaseVersion(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().replace(/^v/, '');
  return RELEASE_PATTERN.test(value) ? value : null;
}

// Standalone fallback means exactly the CLI on PATH, not a dependency of
// this checkout or the DSH installation that happened to spawn our shell.
export function installedDshVersion(run = spawnSync) {
  try {
    const result = run('dsh', ['--version'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] });
    if (result.status === 0) return releaseVersion(result.stdout) ?? 'unknown';
  } catch {}
  return 'unknown';
}

async function latestNpmVersion(name) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}/latest`, {
      headers: { accept: "application/json" }, signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.json();
    if (typeof body?.version !== "string" || !body.version) throw new Error("缺少版本号");
    return body.version;
  } finally { clearTimeout(timer); }
}

const RELEASE_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** Semver comparison for update checks. Returns null for an unparseable value,
 * otherwise -1/0/1 for left older/equal/newer than right. In particular, a
 * locally newer build must never be advertised as "可更新" to an older npm tag. */
function compareSemver(left, right) {
  const parse = (value) => {
    const match = RELEASE_PATTERN.exec(String(value ?? '').replace(/^v/, ''));
    if (!match) return null;
    return { core: match.slice(1, 4).map(Number), pre: match[4]?.split(".") ?? [] };
  };
  const a = parse(left), b = parse(right);
  if (!a || !b) return null;
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i] ? 1 : -1;
  if (a.pre.length === 0 || b.pre.length === 0) return a.pre.length === b.pre.length ? 0 : a.pre.length === 0 ? 1 : -1;
  const n = Math.max(a.pre.length, b.pre.length);
  for (let i = 0; i < n; i++) {
    if (a.pre[i] === undefined || b.pre[i] === undefined) return a.pre[i] === b.pre[i] ? 0 : a.pre[i] === undefined ? -1 : 1;
    if (a.pre[i] === b.pre[i]) continue;
    const ai = /^\d+$/.test(a.pre[i]), bi = /^\d+$/.test(b.pre[i]);
    if (ai && bi) return Number(a.pre[i]) > Number(b.pre[i]) ? 1 : -1;
    if (ai !== bi) return ai ? -1 : 1;
    return a.pre[i] > b.pre[i] ? 1 : -1;
  }
  return 0;
}

// ---- Boot splash (retro game-launcher animation) ----

const SPLASH_WHITE = 0xffffff;
const SPLASH_BLACK = 0x000000;
const SPLASH_BLUE = 0x2b5bd7;   // DEEPSEEK wordmark color on white
const SPLASH_INK = 0x14181d;    // caution-lines ink
const SPLASH_HINT = 0x2f3540;   // bottom hint ink
/** Classic four-line healthy-gaming warning, one sentence per line. */
const SPLASH_LINES = [
  "抵制不良游戏，拒绝盗版游戏。",
  "注意自我保护，谨防受骗上当。",
  "适度游戏益脑，沉迷游戏伤身。",
  "合理安排时间，享受健康生活。",
];
// 5x6 pixel glyphs rendered with half-blocks (3 terminal rows per letter);
// "█" full, "▀" upper half, "▄" lower half — pure-TUI, no image protocol.
const SPLASH_GLYPHS = {
  D: ["11110", "10001", "10001", "10001", "10001", "11110"],
  E: ["11111", "10000", "11110", "10000", "10000", "11111"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000"],
  S: ["01111", "10000", "01110", "00001", "00001", "11110"],
  K: ["10001", "10010", "10100", "11000", "10100", "10001"],
};

function lerpColor(a, b, t) {
  const ar = (a >> 16) & 255, ag = (a >> 8) & 255, ab = a & 255;
  const br = (b >> 16) & 255, bg2 = (b >> 8) & 255, bb = b & 255;
  return ((Math.round(ar + (br - ar) * t) << 16) | (Math.round(ag + (bg2 - ag) * t) << 8) | Math.round(ab + (bb - ab) * t)) >>> 0;
}

// ---- Welcome brand wordmarks (TUI-drawn half-block letters) ----

/** 5x7 pixel font for the welcome brand lines (7 pixel rows = 4 terminal
 *  rows with ▀/▄ half-blocks, the last row single-half). */
const BRAND_GLYPHS = {
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  D: ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"], // 工-style serif I
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
};

/** Draw a half-block wordmark (5-wide glyphs, 6-col advance). `bandX`
 *  (nullable) places a diagonal shimmer sweep: pixels near the band mix
 *  toward white, tilted ~0.7 cols/row. */
function drawHalfBlockWordmark(screen, x0, y0, word, color, bandX, bg) {
  const mix = (col, px, py) => {
    if (bandX == null) return col;
    const d = Math.abs((px + py * 0.6) - bandX);
    if (d > 2.5) return col;
    return lerpColor(col, 0xffffff, ((2.5 - d) / 2.5) * 0.7);
  };
  let cx = x0;
  for (const ch of word) {
    if (ch === " ") { cx += 5; continue; }
    const rows = BRAND_GLYPHS[ch] ?? ["00000", "00000", "00000", "00000", "00000", "00000", "00000"];
    for (let pr = 0; pr < 7; pr += 2) {
      const topBits = rows[pr], botBits = rows[pr + 1] ?? "00000";
      const y = y0 + pr / 2;
      for (let px = 0; px < 5; px++) {
        const t = topBits[px] === "1", b = botBits[px] === "1";
        if (!t && !b) continue;
        const fc = mix(color, cx + px, y);
        if (t && b) screen.put(cx + px, y, "▀", { fg: fc, bg: fc });
        else if (t) screen.put(cx + px, y, "▀", { fg: fc, bg });
        else screen.put(cx + px, y, "▄", { fg: fc, bg });
      }
    }
    cx += 6;
  }
  return cx - x0 - 1;
}

/** One frame of the opt-in boot animation. Phases are driven by opaque
 *  numbers so the renderer stays pure and testable:
 *   diffuse 0..1  white circle expanding from the screen center over black;
 *   lineAlpha[4]  per-line opacity of the healthy-gaming warning;
 *   wordAlpha 0..1  DEEPSEEK wordmark crossfading in;
 *   blink  show/hide the 按任意键进入游戏 prompt (toggling = blinking). */
export function drawBootSplash(screen, { diffuse = 0, lineAlpha = [0, 0, 0, 0], wordAlpha = 0, blink = false } = {}) {
  const w = screen.w, h = screen.h;
  const p = Math.max(0, Math.min(1, diffuse));
  const cx = (w - 1) / 2, cy = (h - 1) / 2;
  const maxR = Math.hypot(cx, cy * 2);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const r = Math.hypot(x - cx, (y - cy) * 2);
      screen.put(x, y, " ", { bg: p >= 1 || r <= maxR * p ? SPLASH_WHITE : SPLASH_BLACK });
    }
  }
  const inkFor = (a) => lerpColor(SPLASH_WHITE, SPLASH_INK, Math.max(0, Math.min(1, a)));
  for (let i = 0; i < SPLASH_LINES.length; i++) {
    const a = Math.max(0, Math.min(1, lineAlpha[i] ?? 0));
    if (a <= 0) continue;
    const spaced = [...SPLASH_LINES[i]].join(" ");
    const x = Math.max(0, Math.floor((w - strWidth(spaced)) / 2));
    const y = Math.max(1, Math.floor(h / 2) - 4 + i);
    screen.text(x, y, spaced, { fg: inkFor(a), attrs: 1 });
  }
  if (wordAlpha > 0 && w >= 20) {
    const word = "DEEPSEEK";
    const ink = lerpColor(SPLASH_WHITE, SPLASH_BLUE, Math.max(0, Math.min(1, wordAlpha)));
    if (w >= 52) {
      const glyphW = 6, totalW = word.length * glyphW - 1;
      const x0 = Math.max(0, Math.floor((w - totalW) / 2));
      const y0 = Math.max(0, Math.floor(h / 2));
      for (let li = 0; li < word.length; li++) {
        const rows = SPLASH_GLYPHS[word[li]] ?? ["00000", "00000", "00000", "00000", "00000", "00000"];
        for (let pr = 0; pr < 6; pr += 2) {
          const top = rows[pr], bottom = rows[pr + 1];
          const y = y0 + pr / 2;
          for (let px2 = 0; px2 < 5; px2++) {
            const t = top[px2] === "1", b = bottom[px2] === "1";
            const x = x0 + li * glyphW + px2;
            if (t && b) screen.text(x, y, "█", { fg: ink });
            else if (t) screen.text(x, y, "▀", { fg: ink, bg: SPLASH_WHITE });
            else if (b) screen.text(x, y, "▄", { fg: ink, bg: SPLASH_WHITE });
          }
        }
      }
    } else {
      screen.text(Math.max(0, Math.floor((w - word.length) / 2)), Math.max(1, Math.floor(h / 2)), word, { fg: ink, attrs: 1 });
    }
  }
  if (blink && (p >= 1 || wordAlpha > 0)) {
    const hint = "按任意键进入游戏";
    screen.text(Math.max(0, Math.floor((w - strWidth(hint)) / 2)), Math.max(1, h - 2), hint, { fg: lerpColor(SPLASH_WHITE, SPLASH_HINT, 1), attrs: 1 });
  }
}

// ---- Tool card renderers (host-computed view models) ----

function renderToolCard(view, width, expanded) {
  const card = view?.card ? view : (view?.view ?? {});
  const lines = [];
  const title = truncate(card.title ?? card.name ?? "tool", width - 4);
  lines.push([
    { t: "▸ ", fg: K.ACCENT, bold: true },
    { t: title, fg: K.TXT, bold: true },
  ]);
  const pushText = (label, text, fg) => {
    const segs = [{ t: label, fg: K.DIM }];
    // JSON-looking values (workflow / generic tool payloads) get pretty-printed.
    const content = looksLikeJson(text) ? (prettyJson(text) ?? String(text ?? "")) : String(text ?? "");
    for (const ln of content.split("\n")) {
      lines.push([...segs, { t: truncate(ln, width - 6 - strWidth(label)), fg: fg ?? K.TXT }]);
      if (lines.length > 40) break;
    }
  };
  switch (card.card) {
    case "terminal": {
      const cmd = card.command ?? title;
      lines.push([{ t: `  ${card.cwd ? `${card.cwd} ` : ""}$ ${truncate(cmd, width - 8)}`, fg: K.ACCENT, code: true }]);
      const output = String(card.output ?? "");
      const rows = output.split("\n");
      const cap = expanded ? 200 : 8;
      for (const row of rows.slice(0, cap)) lines.push([{ t: "  " + truncate(row, width - 4), fg: K.TXT, code: true }]);
      if (rows.length > cap) lines.push([{ t: expanded
        ? `  …其余 ${rows.length - cap} 行超过详情上限`
        : `  …隐藏 ${rows.length - cap} 行（点击展开）`, fg: K.FAINT }]);
      // Keep terminal cards visually neutral at high tool-call frequency: a
      // non-zero exit is still explicit text, but no longer introduces a red
      // block/label that dominates the transcript.
      if (card.signal) lines.push([{ t: `  signal ${card.signal}`, fg: K.WARN, bold: true }]);
      else if (card.exitCode != null) lines.push([{ t: `  exit ${card.exitCode}`, fg: card.exitCode === 0 ? K.OK : K.WARN, bold: card.exitCode !== 0 }]);
      else if (card.running) lines.push([{ t: "  ● 运行中", fg: K.WARN }]);
      break;
    }
    case "read": {
      if (card.label) lines.push([{ t: `  ${truncate(card.label, width - 4)}${card.lang ? ` · ${card.lang}` : ""}`, fg: K.ACCENT, underline: true }]);
      const rows = card.lines ?? [];
      const cap = expanded ? 200 : 8;
      for (const row of rows.slice(0, cap)) lines.push([{ t: `${String(row.number ?? "").padStart(5)} │ `, fg: K.FAINT }, { t: truncate(row.text ?? "", width - 10), fg: K.TXT, code: true }]);
      if (rows.length > cap) lines.push([{ t: `  …隐藏 ${rows.length - cap} 行`, fg: K.FAINT }]);
      if (card.totalLines != null) lines.push([{ t: `  显示 ${rows.length}/${card.totalLines} 行`, fg: K.DIM }]);
      break;
    }
    case "search": {
      if (card.kind === "paths") {
        for (const path of (card.paths ?? []).slice(0, expanded ? 200 : 8)) lines.push([{ t: "  • " + truncate(path, width - 6), fg: K.TXT }]);
      } else if (card.kind === "matches") {
        for (const file of card.files ?? []) {
          lines.push([{ t: "  " + truncate(file.path ?? "", width - 4), fg: K.ACCENT, underline: true }]);
          for (const match of (file.matches ?? []).slice(0, expanded ? 100 : 4)) lines.push([{ t: `   ${match.lineNumber ?? "?"}: `, fg: K.FAINT }, { t: truncate(match.line ?? "", width - 10), fg: K.TXT }]);
        }
      }
      lines.push([{ t: `  ${card.truncated ? `显示部分结果 / 共 ${card.total}` : `共 ${card.total ?? 0} 项`}`, fg: card.truncated ? K.WARN : K.DIM }]);
      if (card.recovery) pushText("  恢复: ", card.recovery, K.ACCENT);
      break;
    }
    case "web": {
      if (card.kind === "fetch") {
        lines.push([{ t: `  ${card.statusCode ?? "?"} ${truncate(card.url ?? "", width - 10)}`, fg: (card.statusCode ?? 500) < 400 ? K.OK : K.ERR, link: card.url }]);
      } else {
        if (card.answer) pushText("  ", card.answer);
        for (const source of (card.sources ?? []).slice(0, expanded ? 30 : 6)) {
          lines.push([{ t: "  ↗ ", fg: K.ACCENT }, { t: truncate(source.title ?? source.url ?? "来源", width - 6), fg: K.LINK, link: source.url }]);
          if (source.snippet && expanded) lines.push([{ t: "    " + truncate(source.snippet, width - 6), fg: K.DIM }]);
        }
      }
      if (card.truncated) lines.push([{ t: "  ⚠ 结果已截断", fg: K.WARN }]);
      break;
    }
    case "diff": {
      for (const d of card.diffs ?? []) {
        lines.push([{ t: "  " + truncate(d.path ?? "", width - 6), fg: K.ACCENT, underline: true }]);
        if (d.oldText == null) {
          lines.push([{ t: "  + 新建文件", fg: K.OK }]);
        } else if (d.newText == null) {
          lines.push([{ t: "  - 删除文件", fg: K.ERR }]);
        }
        const oldLines = (d.oldText ?? "").split("\n");
        const newLines = (d.newText ?? "").split("\n");
        // simple LCS-less side-by-side fallback: unified-ish diff
        if (!expanded && (oldLines.length + newLines.length) > 6) {
          lines.push([{ t: `  ─ ${oldLines.length} 行改动（点击展开）`, fg: K.FAINT }]);
        } else {
          const max = Math.max(oldLines.length, newLines.length);
          for (let i = 0; i < Math.min(max, expanded ? 200 : 6); i++) {
            const o = oldLines[i], n = newLines[i];
            if (o === n) {
              lines.push([{ t: "   ", fg: K.FAINT }, { t: truncate(o ?? "", width - 8), fg: K.DIM }]);
            } else {
              if (o !== undefined) lines.push([{ t: " - ", fg: K.ERR }, { t: truncate(o, width - 8), fg: T.PINK }]);
              if (n !== undefined) lines.push([{ t: " + ", fg: K.OK }, { t: truncate(n, width - 8), fg: T.GREENG }]);
            }
            if (lines.length > 60) break;
          }
        }
      }
      break;
    }
    default: {
      // generic card: preserve presenter-authored content (plan review and
      // rich generic tool results) before falling back to text-like fields.
      for (const block of card.content ?? []) {
        if (block?.type === "text" && block.text) pushText("  ", block.text);
      }
      for (const key of ["output", "text", "stdout", "stderr", "result", "detail", "message", "summary"]) {
        if (card[key] !== undefined) {
          pushText(`  ${key}: `, card[key]);
          break;
        }
      }
      // section lists
      for (const sec of card.sections ?? []) {
        if (sec?.label) lines.push([{ t: `  ${sec.label}`, fg: K.ACCENT, bold: true }]);
        for (const row of sec?.rows ?? sec?.items ?? []) {
          const raw = typeof row === "string" ? row : row?.text ?? row?.label ?? JSON.stringify(row);
          const r = looksLikeJson(raw) ? (prettyJson(raw) ?? raw) : raw;
          lines.push([{ t: "   " + truncate(r, width - 7), fg: K.TXT }]);
        }
      }
      if (card.exitCode !== undefined && card.exitCode !== 0) {
        lines.push([{ t: `  exit: ${card.exitCode}`, fg: K.ERR }]);
      }
      break;
    }
  }
  return lines;
}

function jsonPreview(args, width, expanded) {
  let s;
  try { s = JSON.stringify(JSON.parse(args ?? "{}"), null, 2); } catch { s = String(args ?? ""); }
  const lines = s.split("\n");
  const cap = expanded ? 30 : 4;
  const out = lines.slice(0, cap).map((l) => [{ t: "  " + truncate(l, width - 4), fg: K.DIM, code: true }]);
  if (lines.length > cap) out.push([{ t: `  …参数共 ${lines.length} 行（展开更多）`, fg: K.FAINT }]);
  return out;
}

function diffText(oldText, newText, width) {
  const lines = [];
  const o = (oldText ?? "").split("\n"), n = (newText ?? "").split("\n");
  const max = Math.max(o.length, n.length);
  for (let i = 0; i < Math.min(max, 120); i++) {
    const a = o[i], b = n[i];
    if (a === b) lines.push([{ t: "  " + truncate(a ?? "", width - 4), fg: K.DIM }]);
    else {
      if (a !== undefined) lines.push([{ t: "- " + truncate(a, width - 4), fg: T.RED }]);
      if (b !== undefined) lines.push([{ t: "+ " + truncate(b, width - 4), fg: T.GREEN }]);
    }
  }
  return lines;
}

// Live-update cadences. The `session/follow` stream is the primary transcript
// path; the tail poll stays as a slow reconciliation net while it is healthy and
// keeps its original per-tick cadence when it is not (legacy host, dead mux).
const FOLLOW_SAFETY_POLL_MS = 15000;
// Render entries contain wrapped terminal lines and click mappings. Keep a
// bounded LRU so memory does not grow with the full loaded conversation.
const CHAT_RENDER_CACHE_LIMIT = 1200;
// session.list costs ~100ms per call: refresh the sidebar fast while the user is
// actually working in the 会话列表 window, and at the long-standing ~5s otherwise.
// (0.1.5 forwards no workspace event, so there is no push to lean on.)
const LIST_REFRESH_FOCUSED_MS = 2000;
const LIST_REFRESH_MS = 5000;

/** Read a supported clipboard image using the Wayland provider. */
export function clipboardImageFromWayland(run = spawnSync) {
  const types = run("wl-paste", ["--list-types"], { encoding: "utf8" });
  if (types.status !== 0) return null;
  const mediaType = String(types.stdout ?? "").split(/\r?\n/).find((type) => ["image/png", "image/jpeg", "image/webp", "image/gif"].includes(type));
  if (!mediaType) return null;
  const image = run("wl-paste", ["--no-newline", "--type", mediaType], { encoding: null, maxBuffer: 32 * 1024 * 1024 });
  if (image.status !== 0 || !image.stdout?.length) return null;
  const b = image.stdout;
  // Some Wayland owners advertise image/png but return their native JPEG;
  // trust magic bytes so the Host/model receives a truthful media type.
  const actual = b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 ? "image/png"
    : b[0] === 0xff && b[1] === 0xd8 ? "image/jpeg"
    : b.slice(0, 4).toString() === "RIFF" && b.slice(8, 12).toString() === "WEBP" ? "image/webp"
    : b.slice(0, 3).toString() === "GIF" ? "image/gif" : mediaType;
  const ext = actual === "image/jpeg" ? "jpg" : actual.slice("image/".length);
  return { mediaType: actual, data: b.toString("base64"), name: `clipboard-${Date.now()}.${ext}`, bytes: b.length };
}

// ---- ChatView ----

export class ChatView extends Widget {
  constructor(opts) {
    super(opts);
    this.app = opts.app;
    this.sessionId = null;
    this.title = "";
    this.nodes = [];
    this.lines = [];
    this.expanded = new Set();   // node indexes (user-message full text)
    this.collapsedBlocks = new Set(); // per-block COLLAPSE (default expanded): `${realIdx}:${bi}`
    const fd = foldDefaults();
    this.thinkMode = fd.think ? "expanded" : "collapsed";   // t toggles
    this.bashMode = fd.bash ? "expanded" : "collapsed";     // b toggles
    this.todosVisible = fd.todos;                           // Shift+T toggles
    this.running = false;
    this.hasMore = false;
    this.loadingOlder = false;
    this.polling = false;      // one tail poll in flight at a time
    this.pollSlow = false;     // >4000 fresh events: back the tick off to 2s
    this.pollAt = 0;           // last tail-poll attempt (safety-net gate)
    this.lastSeq = null;       // THE live cursor: highest applied durable seq
    this.streamCursor = null;  // {attemptId, nextIndex}: applied assistant-stream chunks
    this.minSeq = null;
    this.earliestTime = null;  // earliest loaded event time ≈ session start
    this.view = new ScrollView({
      x: this.x, y: this.y, w: this.w, h: this.h - 2,
      autoScroll: true, title: "",
      onClick: (y, ev) => this.#clickLine(y, ev),
    });
    this.input = new Input({
      x: this.x, y: this.y + this.h - 2, w: this.w, h: 1,
      multi: true, maxLines: 6, app: this.app, commands: SLASH_COMMANDS,
      bg: T.PANEL,
      placeholder: "输入消息…",
      onEnter: (v) => this.send(v),
      allowEmptyEnter: () => this.clipboardImages.length > 0 || this.attachments.some(a => a.receiptId || a.pending),
      onChange: () => { this.inputChanged(); this.app.drafts?.changed(this.sessionId, this.input.value); },
    });
    this.outbox = this.app.outbox ??= new Outbox(this.app);
    this.input.manageHistory = true;
    this.input.beforeEnter = value => {
      if (isLocalCommand(value.trim())) return true;
      if (!this.sessionId) { this.app.toast('会话尚未就绪，已保留输入'); return false; }
      if (this.app.lastMainLeaf && this.app.lastMainLeaf.sessionId !== this.sessionId) { this.app.toast('窗口会话尚未就绪'); return false; }
      if (this.attachments.some(item => item.pending)) { this.app.toast('正在上传，请稍后发送 · Ctrl+O 管理'); return false; }
      if (this.attachments.some(item => item.binary)) { this.app.toast('有附件未能上传 · Ctrl+O 重试或移除，输入已保留'); return false; }
      return true;
    };
    this.contextNode = null;
    this.rebuildQueued = false;
    this.cache = new Map();   // node render cache: key → { lines, marks }
    this.cardRanges = [];     // absolute line ranges of card-backed message blocks
    this.pressY = null;
    this.pressInfo = null;  // hit identity locked at press time
    this.pressCtx = null;
    this.pressX = null;
    this.selStart = null;
    this.selEnd = null;
    this.selAnchor = null;
    this.selFocus = null;
    // Mouse selection is permanently free/character-based. Keyboard selection
    // has its own Vim-like read-only cursor modes.
    this.blockItems = [];
    this.blockSel = -1;
    this.cursorMode = "block"; // block | normal | visual | visual-line
    this.cursor = { line: 0, col: 0 };
    this.visualAnchor = null;
    this.bindingPending = null; // in-progress two-press chord ({id, slot, part})
    this.clipboardImages = [];
    this.attachments = [];
    this.stepState = { step: null }; // step/start tracking for the mux merge path
  }

  /** Find the human-readable command/arguments paired to a pending approval. */
  toolCommandForCall(callId) {
    if (!callId) return null;
    for (let ni = this.nodes.length - 1; ni >= 0; ni--) {
      const block = this.nodes[ni]?.blocks?.find((b) => b.kind === "tool" && b.callId === callId);
      if (!block) continue;
      try {
        const args = JSON.parse(block.args ?? "{}");
        if (typeof args.command === "string") return args.command;
        return JSON.stringify(args, null, 2);
      } catch { return block.args ?? null; }
    }
    return null;
  }

  /** Queue a rebuild; flushed on the next frame render (throttles streaming). */
  /**
   * THE cursor guard shared by every live source.
   *
   * Both the `session/follow` stream and the polling safety net hand their
   * records to this one function, which accepts a record only when its durable
   * `event.seq` strictly advances `this.lastSeq`. An event delivered by both
   * sources — or re-delivered after a reconnect — is therefore applied at most
   * once, no matter which source wins the race, and an out-of-order seq can
   * never rewind the transcript.
   *
   * Records WITHOUT a seq are process-local assistant-stream chunks: their
   * identity is the attempt's dense `stream.index` (carried by the wire client),
   * guarded here against re-delivery by a second cursor. `open()` resets that
   * cursor with the transcript, because a rebuilt transcript needs the replayed
   * baseline again.
   * @returns {object[]} the accepted subset (empty when nothing is new)
   */
  acceptRecords(records) {
    const accepted = [];
    for (const record of records ?? []) {
      const seq = record?.event?.seq;
      if (Number.isFinite(seq)) {
        if (seq <= (this.lastSeq ?? -1)) continue;
        this.lastSeq = seq;
        accepted.push(record);
        continue;
      }
      const stream = record?.stream;
      if (stream !== undefined && typeof stream.attemptId === "string" && Number.isFinite(stream.index)) {
        const cursor = this.streamCursor;
        if (cursor !== null && cursor.attemptId === stream.attemptId) {
          if (stream.index < cursor.nextIndex) continue; // duplicate / stale chunk
          cursor.nextIndex = stream.index + 1;
        } else {
          this.streamCursor = { attemptId: stream.attemptId, nextIndex: stream.index + 1 };
        }
      }
      accepted.push(record);
    }
    return accepted;
  }

  /** Merge freshly arrived events (follow stream / mux frames) into the tail
   *  INCREMENTALLY — each event mutates this.nodes directly via the same
   *  applyEvent the full-window re-derivation uses, so a lone reasoning-delta
   *  appends to the existing block instead of wiping it (the old "shows then
   *  deleted" bug). Always routed through acceptRecords: this is the one place
   *  a live record may touch the transcript.
   *  @returns {number} how many records were accepted (0 = all duplicates). */
  mergeEvents(entries) {
    const fresh = this.acceptRecords(entries);
    if (fresh.length === 0) return 0;
    const beforeDiving = this.divingHeight();
    for (const { event, view } of fresh) {
      applyEvent(this.nodes, event, view, this.app.log, this.stepState);
    }
    this.running = this.nodes.some((n) => (n.kind === "assistant" || n.kind === "turn-progress") && n.streaming);
    if (beforeDiving !== this.divingHeight()) this.inputChanged();
    this.queueRebuild();
    return fresh.length;
  }

  /**
   * Safety-net gate for the tail poll. While the `session/follow` stream is
   * healthy for the open session it is the primary live path, so the poll only
   * reconciles on a slow cadence; whenever the stream is unavailable
   * (legacy host, unreachable mux, stream error) the ORIGINAL per-tick cadence
   * is preserved untouched.
   */
  pollTailTick(now = Date.now()) {
    if (!this.sessionId || this.polling) return;
    const api = this.app.api;
    const followed = api?.followActive === true && api?.followSessionId === this.sessionId;
    if (followed && now - this.pollAt < FOLLOW_SAFETY_POLL_MS) return;
    void this.pollTail();
  }

  /** Poll the tail of the open session (safety net under the follow stream). */
  async pollTail() {
    if (!this.sessionId || this.polling) return;
    const sessionId = this.sessionId;
    const epoch = this.app.sessionEpoch;
    this.polling = true;
    this.pollAt = Date.now();
    try {
      const hist = await this.app.api.call("session.history", { sessionId, maxMessages: 1 });
      if (this.sessionId !== sessionId || this.app.sessionEpoch !== epoch) { this.polling = false; return; }
      const events = hist.events ?? [];
      // Same guard as the follow stream: an event already applied live is not
      // "fresh" here, so the safety net can never double-apply one.
      const fresh = this.acceptRecords(events);
      if (fresh.length === 0) { this.polling = false; return; }
      if (fresh.length > 4000) this.pollSlow = true;
      this.syncTail(events);
    } catch {
      // transient poll failure — next tick retries
    }
    this.polling = false;
  }

  /** Idempotently re-derive the tail node(s) from the complete last message.
   *  Dedup by message id so already-loaded nodes are updated, never duplicated. */
  /** Track the earliest event time ever loaded — the session's start time
   *  (converges to the true start as older pages load). */
  #noteEarliest(events) {
    let t = Infinity;
    for (const e of events ?? []) {
      const et = e?.event?.time;
      if (typeof et === "number" && et < t) t = et;
    }
    if (t !== Infinity && (this.earliestTime == null || t < this.earliestTime)) this.earliestTime = t;
  }

  syncTail(events) {
    const maxSeq = events[events.length - 1]?.event?.seq ?? 0;
    if (maxSeq <= (this.lastSyncedSeq ?? -1)) return;
    this.lastSyncedSeq = maxSeq;
    this.#noteEarliest(events);
    const nodes = nodeForEvents(events, this.app.log);
    const lastAssistant = [...nodes].reverse().find((n) => n.kind === "assistant");
    if (!lastAssistant) {
      // Only user messages arrived (assistant hasn't replied yet): add new ones.
      for (const n of nodes) {
        if (n.kind === "user" && n.id && !this.nodes.some((x) => x.id === n.id)) {
          this.nodes.push(n);
          this.expanded.add(this.nodes.length - 1);
        }
      }
      this.queueRebuild();
      this.app.redraw();
      return;
    }
    // Preserve per-block start timestamps across re-derivations so the think
    // running-time counter keeps counting from the real block start, not from
    // whichever poll first saw the block-start event.
    const inheritStarts = (oldBlocks, newBlocks) => {
      for (let bi = 0; bi < (newBlocks ?? []).length; bi++) {
        const nb = newBlocks[bi];
        if (nb && nb.startedAt === undefined) {
          nb.startedAt = oldBlocks?.[bi]?.startedAt ?? Date.now();
        }
      }
    };
    // Already-loaded assistant (finalized turns carry a message id)?
    const byId = lastAssistant.id ? [...this.nodes].reverse().find((n) => n.kind === "assistant" && n.id === lastAssistant.id) : null;
    if (byId) {
      inheritStarts(byId.blocks, lastAssistant.blocks);
      byId.blocks = lastAssistant.blocks;
      byId.streaming = lastAssistant.streaming;
      byId.finalized = !lastAssistant.streaming;
    } else {
      const mine = this.nodes[this.nodes.length - 1];
      if (mine?.kind === "assistant" && mine.streaming) {
        // active streaming turn: replace blocks by position
        inheritStarts(mine.blocks, lastAssistant.blocks);
        mine.blocks = lastAssistant.blocks;
        mine.images = lastAssistant.images ?? mine.images;
        mine.id = lastAssistant.id ?? mine.id;
        mine.streaming = lastAssistant.streaming;
        mine.finalized = !lastAssistant.streaming;
      } else {
        // new turn: push only nodes that are not already present (dedup by id)
        for (const n of nodes) {
          if (n.kind !== "user" && n.kind !== "assistant") continue;
          const dup = n.id && this.nodes.some((x) => x.id === n.id);
          if (!dup) {
            this.nodes.push(n);
            this.expanded.add(this.nodes.length - 1);
          }
        }
      }
    }
    this.running = this.nodes.some((n) => (n.kind === "assistant" || n.kind === "turn-progress") && n.streaming);
    this.queueRebuild();
    this.app.redraw();
  }

  jumpToNode(idx) {
    this.flushRebuild(); // lineMap must reflect the current nodes array
    if (idx < 0 || idx >= this.nodes.length) return false;
    for (let li = 0; li < this.lineMap.length; li++) {
      if (this.lineMap[li]?.nodeIdx === idx) {
        this.view.anchorLock = null; this.view.follow = false; this.view.scrollY = Math.max(0, li - 2);
        const block = this.blockItems.findIndex((item) => item.nodeIdx === idx);
        if (block >= 0) { this.blockSel = block; this.cursor = { line: this.blockItems[block].headerLine, col: 0 }; }
        this.app.redraw();
        return true;
      }
    }
    return false; // node exists but is outside the rendered tail window
  }

  queueRebuild() { this.rebuildQueued = true; }
  flushRebuild() {
    if (this.rebuildQueued) {
      this.rebuildQueued = false;
      this.#rebuild();
    }
  }

  /** Height of the collapsible todo block: one framed row per visible task,
   *  capped at six items. Short lists must not reserve blank body rows. */
  todoHeight() {
    const todos = this.app.todos;
    const subagent = this.app.projections.subagent;
    const subagentRows = subagent ? 1 : 0;
    if (!todos || todos.length === 0) return subagentRows;
    // Header + actual body rows + footer. Folded retains only the frame.
    return subagentRows + (this.todosVisible ? Math.min(todos.length, 6) + 2 : 2);
  }

  divingNode() { return this.nodes.findLast(node => node.kind === 'turn-progress') ?? null; }
  divingHeight() { return this.divingNode() ? 1 : 0; }

  inputChanged() {
    // Multi-line input grew/shrunk → reflow view vs input, keep the tail visible.
    // Every fixed bottom surface must be deducted from the transcript viewport.
    const th = this.todoHeight(), dh = this.divingHeight(), ah = this.attachments.length ? 1 : 0;
    const ih = Math.min(this.input.height(), Math.max(1, this.h - th - dh - ah - 2));
    const prevIh = this.input.h;
    this.input.h = ih;
    this.view.h = Math.max(1, this.h - ih - th - dh - ah - 1);
    this.input.y = this.y + this.h - ih;
    if (ih !== prevIh) this.app.layout();
    this.app.redraw();
  }

  resize(x, y, w, h) {
    const reflow = this.view.w !== w || !this.lines.length || this.renderedNodes !== this.nodes;
    this.x = x; this.y = y; this.w = w; this.h = h;
    this.input.w = w;
    const th = this.todoHeight(), dh = this.divingHeight(), ah = this.attachments.length ? 1 : 0;
    const ih = Math.min(this.input.height(), Math.max(1, h - th - dh - ah - 2));
    this.input.h = ih;
    this.view.x = x; this.view.y = y; this.view.w = w; this.view.h = Math.max(1, h - ih - th - dh - ah - 1);
    this.input.x = x; this.input.y = y + h - ih; this.input.w = w;
    if (!reflow) {
      this.view.scrollY = this.view.follow ? this.view.maxScroll() : Math.min(this.view.scrollY, this.view.maxScroll());
      return;
    }
    this.cache.clear();
    this.#rebuild();
  }

  async open(sessionId, epoch = this.app.sessionEpoch, maxMessages = 80) {
    this.sessionId = sessionId;
    this.nodes = [];
    const cwd = this.app.sessions?.find((s) => s.sessionId === sessionId)?.cwd;
    if (cwd) this.input.fileRoot = cwd; // file-path completion base
    this.blockSel = -1;
    this.cursorMode = "block";
    this.visualAnchor = null;
    this.expanded.clear();
    this.collapsedBlocks.clear();
    this.hasMore = false;
    this.minSeq = null;
    this.cache.clear();
    this.lastSeq = this.streamCursor = null;
    this.earliestTime = null; this.stepState = { step:null };
    this.input.commands = SLASH_COMMANDS;
    this.title = this.app.sessions?.find(s => s.sessionId === sessionId)?.projections?.values?.title ?? '';
    this.selStart = this.selEnd = this.selAnchor = this.selFocus = null;
    this.#rebuild();
    this.app.setStatus(`加载会话 ${sessionId.slice(0, 8)}…`);
    try {
      const hist = await this.app.api.call("session.history", { sessionId, maxMessages });
      if (this.sessionId !== sessionId || this.app.sessionEpoch !== epoch) return;
      this.minSeq = hist.events[0]?.event?.seq ?? null;
      this.lastSeq = hist.events[hist.events.length - 1]?.event?.seq ?? null;
      this.lastSyncedSeq = -1;
      this.streamCursor = null; // a rebuilt transcript needs the baseline replay again
      this.pollSlow = false;
      this.hasMore = hist.hasMore;
      this.#noteEarliest(hist.events);
      this.nodes = nodeForEvents(hist.events, this.app.log);
      this.title = hist.projections?.values?.title ?? this.title;
      if (hist.projections?.values) {
        this.app.projections = { ...this.app.projections, ...hist.projections.values };
      }
    } catch (e) {
      if (this.sessionId !== sessionId || this.app.sessionEpoch !== epoch) return;
      this.nodes = [{ kind: "system", text: `加载失败: ${e.message}` }];
    }
    // Host command directory feeds the / candidate bar (web parity): the Host
    // is the source of truth for slash commands; TUI-local commands stay as
    // fallback for names the Host does not declare.
    if (typeof this.app.api?.rpcCall === "function") void (async () => {
      try {
        const host = await this.app.api.rpcCall("commands/list", { agentId: sessionId });
        if (this.sessionId === sessionId && this.app.sessionEpoch === epoch && Array.isArray(host)) {
          const hostNames = new Set(host.map((c) => "/" + c.name));
          this.input.commands = [
            ...host.map((c) => ({ name: "/" + c.name, desc: c.description ?? "", hint: c.input?.hint })),
            ...SLASH_COMMANDS.filter((c) => !hostNames.has(c.name)),
          ];
          if (this.input.value.startsWith("/") && !this.input.value.includes(" ")) this.inputChanged();
        }
      } catch { /* directory is best-effort; local commands remain */ }
    })();
    if (this.sessionId !== sessionId || this.app.sessionEpoch !== epoch) return;
    this.inputChanged();
    this.#rebuild();
    // Jump to the LIVE tail (the newest content) on open — the view would
    // otherwise sit at the top showing the oldest turns.
    this.view.anchorLock = null; this.view.scrollY = this.view.maxScroll();
    this.view.follow = true;
  }

  async loadOlder(onDone = null, maxMessages = 20) {
    if (!this.hasMore || this.loadingOlder || this.minSeq == null) { if (!this.hasMore) this.app.toast("已加载到会话开头"); if (onDone) queueMicrotask(onDone); return; }
    const sessionId = this.sessionId;
    const epoch = this.app.sessionEpoch;
    this.loadingOlder = true;
    const oldTop = this.view.scrollY;
    const oldLength = this.lines.length;
    this.app.setStatus("加载更早记录…");
    try {
      const hist = await this.app.api.call("session.history", { sessionId, beforeSeq: this.minSeq, maxMessages });
      if (this.sessionId !== sessionId || this.app.sessionEpoch !== epoch) { this.loadingOlder = false; return; }
      if (hist.events.length === 0) { this.hasMore = false; }
      else {
        const previousMinSeq = this.minSeq;
        this.minSeq = hist.events[0]?.event?.seq ?? this.minSeq;
        // A malformed/stale page that does not move the cursor must not leave
        // the UI claiming that more history can be loaded forever.
        this.hasMore = hist.hasMore && this.minSeq < previousMinSeq;
        this.#noteEarliest(hist.events);
        const more = nodeForEvents(hist.events, this.app.log);
        const shift = more.length;
        if (shift > 0) {
          const shiftedExpanded = new Set();
          for (const key of this.expanded) {
            if (typeof key === "number") shiftedExpanded.add(key + shift);
            else if (typeof key === "string" && /^(\d+):(\d+)$/.test(key)) {
              const [, ni, bi] = /^(\d+):(\d+)$/.exec(key); shiftedExpanded.add(`${Number(ni) + shift}:${bi}`);
            } else shiftedExpanded.add(key); // dispatch ids are stable callIds
          }
          const shiftedCollapsed = new Set();
          for (const key of this.collapsedBlocks) {
            const match = /^(\d+):(\d+)$/.exec(String(key));
            shiftedCollapsed.add(match ? `${Number(match[1]) + shift}:${match[2]}` : key);
          }
          this.expanded = shiftedExpanded;
          this.collapsedBlocks = shiftedCollapsed;
          this.cache.clear();
        }
        this.nodes = [...more, ...this.nodes];
      }
    } catch (e) {
      this.app.toast(`加载更早失败: ${e.message}`);
    }
    this.loadingOlder = false;
    this.#rebuild();
    // Prepending history must preserve the previously visible logical row.
    // Without this compensation the viewport remains at numeric row 0 and the
    // newly loaded page appears not to load at all.
    const addedLines = Math.max(0, this.lines.length - oldLength);
    if (addedLines > 0) { this.view.follow = false; this.view.anchorLock = null; this.view.scrollY = Math.min(this.view.maxScroll(), oldTop + addedLines); }
    // Always break the history-load Promise continuation before navigation.
    // This also prevents a synchronous API test double from building an
    // unbounded PromiseRejectCallback chain.
    if (onDone) queueMicrotask(onDone);
  }

  /** [ / ] — jump the viewport to the END of the previous (dir -1) or next
   *  (dir +1) user question. `previous` walks to the question entirely above
   *  the viewport top (loading older history first when needed); `next` walks
   *  to the first question that starts below the viewport top. */
  #jumpQuestion(dir, allowLoad = true) {
    this.flushRebuild(); // lineMap must reflect the current nodes array
    const top = this.view.scrollY;
    const qs = [];
    for (let li = 0; li < this.lineMap.length; li++) {
      const i = this.lineMap[li]?.nodeIdx;
      if (this.nodes[i]?.kind !== 'user') continue;
      if (qs.at(-1)?.i === i) qs.at(-1).last = li;
      else qs.push({i,first:li,last:li});
    }
    let target = null;
    if (dir < 0) {
      for (let k = qs.length - 1; k >= 0; k--) {
        if (qs[k].last < top) { target = qs[k]; break; }
      }
      if (!target && allowLoad && this.hasMore && this.minSeq != null) {
        // One key press loads at most one history page. The old callback called
        // #jumpQuestion again with loading still enabled; if a page contained
        // no user question, an already-resolved mocked/local history Promise
        // could recurse synchronously through every page and overflow the stack.
        void this.loadOlder(() => this.#jumpQuestion(-1, false));
        return true;
      }
    } else {
      target = qs.find((q) => q.first > top) ?? null;
    }
    if (!target) {
      this.app.toast(dir < 0 ? "已到最早的问题" : "已到最后的问题");
      return false;
    }
    // the question's last CONTENT line (skip trailing blank separator rows);
    // put it ~3 rows into the viewport, never above the question's own start
    let end = target.last;
    while (end > target.first && !(this.lines[end] ?? []).some((g) => g.t.trim() !== "")) end--;
    this.view.anchorLock = null;
    this.view.follow = false;
    this.view.scrollY = Math.max(0, Math.max(target.first, end - 3));
    this.app.redraw();
    return true;
  }

  onFrame(frame) {
    if (frame.sessionId && frame.sessionId !== this.sessionId) return;
    switch (frame.type) {
      case "session/event": {
        this.mergeEvents([frame]);
        break;
      }
      case "session/title": this.title = frame.title ?? this.title; this.queueRebuild(); break;
      case "session/jobs": {
        if (!this.app.api?.current) this.running = (frame.jobs ?? []).some((j) => j.status === "running");
        this.app.setJobs(frame.jobs ?? [], frame.sessionId);
        break;
      }
      case "session/subscribed": {
        if (this.minSeq == null) this.minSeq = frame.lastSeq;
        break;
      }
    }
  }

  pasteClipboardImage(fallback) {
    const acceptsImage = this.app.currentModel?.input?.includes?.("image") || this.app.currentModel?.input == null;
    if (!acceptsImage || fallback?.text) return false;
    const sessionId = this.sessionId;
    if (!sessionId) { this.app.toast('请等会话就绪后再粘贴图片'); return true; }
    const { attachments, clipboardImages } = this;
    const controller = new AbortController();
    const item = { pending:true, controller, id:`clip-${Date.now()}-${attachments.length}`, name:'剪贴板', source:'clipboard' };
    attachments.push(item); this.inputChanged();
    void clipboardImage({signal:controller.signal}).then(image=>{
      if (!image || controller.signal.aborted) return;
      Object.assign(item,image,{pending:false}); clipboardImages.push(item);
    }).catch(error=>{ item.failed = true; if (!controller.signal.aborted && this.sessionId === sessionId) this.app.toast(`剪贴板读取失败: ${error.message}`); })
      .finally(()=>{
        const i=attachments.indexOf(item);
        if (item.pending && i>=0) attachments.splice(i,1);
        if (this.sessionId !== sessionId) return;
        if (i>=0 && item.pending && !item.failed && !controller.signal.aborted) this.app.toast('剪贴板中没有可读取的图片');
        this.inputChanged();
      });
    return true;
  }

  send(text) {
    const trimmed = text.trim();
    if (trimmed === '/connect') { this.app.overlay = new ConnectionPanel(this.app); this.app.redraw(); return; }
    if (trimmed === '/compat' || trimmed === '/diagnose') {
      const panel = new CompatPanel(this.app);
      this.app.openFullBuffer(panel);
      void panel.load();
      return;
    }
    if (trimmed === '/diff') { this.app.showDiffBuffer(); return; }
    if (trimmed === '/agents' || trimmed === '/monitor') { this.app.showAgentTree(trimmed === '/monitor'); return; }
    if (trimmed === '/activity') { openTaskConsole(this.app); return; }
    if (trimmed === '/export') { this.app.showExport(); return; }
    if (trimmed === '/tools') { this.app.openFullBuffer(new ToolJournal(this.app)); return; }
    if (trimmed === '/cache') { this.app.showCache(); return; }
    if (/^\/layout(?:\s|$)/.test(trimmed)) { this.app.layoutCommand(trimmed.slice('/layout'.length).trim().split(/\s+/).filter(Boolean)); return; }
    if (trimmed === '/sessions') { this.app.showLibrary(); return; }
    if (trimmed === '/previous') { void this.app.sessionLibrary.switchPrevious(); return; }
    if (trimmed === '/search') { this.app.showAdvancedSearch(); return; }
    if (trimmed === '/commands') { this.app.showCommands(); return; }
    if (trimmed === '/leader') { this.app.showLeader(); return; }
    if (trimmed === '/privacy') { this.app.showPrivacy(); return; }
    if (trimmed === '/notifications') { this.app.notifications.open(); return; }
    if (trimmed === '/outbox') { this.app.overlay = new OutboxPanel(this.app); this.app.redraw(); return; }
    if (!this.sessionId) return;
    if (trimmed && !trimmed.startsWith('/')) {
      const policy = privacySettings();
      if (!policy?.incognito && policy?.promptHistory !== false) {
        rememberPrompt(trimmed, this.app.drafts?.workspace(this.sessionId));
        this.input.history = [...this.input.history.filter(x => x !== trimmed), trimmed].slice(-50);
      } else this.input.history = [];
    }
    if (trimmed === "/reload") { this.app.softReload(); return; }
    if (trimmed === "/rewind") { this.app.showRewindPicker(); return; }
    if (/^\/btw(?:\s|$)/.test(trimmed)) { void this.app.sideQuestion(trimmed.slice(4).trim()); return; }
    if (trimmed === "/restart") { this.app.restartApp(); return; }
    if (trimmed === "/model") { this.app.overlay = buildModelPicker(this.app); this.app.redraw(); return; }
    if (trimmed === "/theme") { this.app.showThemePicker(); return; }
    if (trimmed === "/permission") { this.app.showPermissionPicker(); return; }
    if (trimmed === "/goal") { this.app.showGoal(); return; }
    if (this.attachments.some(item => item.pending)) { this.app.toast('附件上传中'); return; }
    if (this.attachments.some(item => item.binary)) { this.app.toast('附件上传失败，请先移除或重试'); return; }
    if (!trimmed && !this.clipboardImages.length && !this.attachments.some(a => a.receiptId)) return;
    const images = this.clipboardImages.splice(0);
    const attachments = this.attachments.splice(0);
    const task = this.outbox.submit({ sessionId: this.sessionId, text: trimmed,
      mode: this.running ? busyEnter() : 'queue', images, attachments });
    this.inputChanged();
    return task;
  }

  /** File-based click diagnostics (DSH_TUI_DEBUG_CLICK=1). Log geometry and
   *  numeric indices only, never transcript text or arbitrary hit metadata. */
  #clickLog(msg) {
    try {
      if (privacySettings().incognito || process.env.DSH_TUI_DEBUG_CLICK !== '1') return;
      const dir = process.env.DSH_HOME ?? join(process.env.HOME ?? ".", ".dsh");
      mkdirSync(dir, { recursive: true });
      appendFileSync(join(dir, "tui-click-debug.log"), `${new Date().toISOString()} ${msg}\n`, {mode:0o600});
    } catch {}
  }

  #clickLine(y, ev) {
    // NO flush here: the click maps against the exact frame the user saw.
    // Flushing would re-derive the streaming tail (the chunk-stream and the
    // poll snapshot produce DIFFERENT block structures) and make y point at a
    // different block — the source of the 5–6 line offsets.
    return this.#toggleAt(this.lineMap?.[y]);
  }

  /** Anchor context for a click: the clicked block's header line + its
   *  viewport row (primary anchor) and the viewport-top identity + offset
   *  (fallback for deep clicks). Captured at PRESS time so the stream cannot
   *  shift the hit identity between press and release (the 4-line mystery:
   *  the rendered frame and the hit test were consistent, but the identity
   *  was re-resolved at release against a stream that had moved). */
  #anchorCtx(info, pressY = null, pressX = null) {
    const lineKey = (m) => (m ? `${m.nodeIdx}:${m.blockIdx ?? "n"}` : null);
    const topKey = lineKey(this.lineMap[this.view.scrollY]) ?? null;
    let topFirst = -1;
    if (topKey !== null) {
      for (let i = 0; i < this.lineMap.length; i++) {
        if (lineKey(this.lineMap[i]) === topKey) { topFirst = i; break; }
      }
    }
    const topOffset = topFirst >= 0 ? this.view.scrollY - topFirst : 0;
    const match = info?.blockIdx !== null
      ? (m) => m?.nodeIdx === info?.nodeIdx && m?.blockIdx === info?.blockIdx
      : (m) => m?.nodeIdx === info?.nodeIdx;
    const firstNonEmpty = (m) => {
      for (let i = 0; i < this.lineMap.length; i++) {
        if (m(this.lineMap[i]) && (this.lines[i] ?? []).some((g) => g.t.trim() !== "")) return i;
      }
      return -1;
    };
    const preHeaderIdx = info ? firstNonEmpty(match) : -1;
    const preHeaderRow = preHeaderIdx >= 0 ? preHeaderIdx - this.view.scrollY : null;
    const pressRow = pressY !== null && pressY !== undefined && pressY >= 0 ? pressY - this.view.scrollY : null;
    // the segment under the cursor at PRESS time (code-block [复制] hit test):
    // re-resolving it at release would let a streaming rebuild move the line
    const pressSeg = pressY !== null && pressY !== undefined && pressY >= 0 ? this.#segAtLine(pressY, pressX) : null;
    // press-time BLOCK signature: the streaming tail re-derives between press
    // and release (syncTail replaces the block objects), so the positional
    // nodeIdx:blockIdx key can drift; the signature lets release re-locate
    // the same block by content instead.
    let pressSig = null;
    if (info && info.blockIdx !== null) {
      const b = this.nodes[info.nodeIdx]?.blocks?.[info.blockIdx];
      if (b) pressSig = {
        nodeId: this.nodes[info.nodeIdx]?.id ?? null,
        kind: b.kind,
        prefix: String(b.text ?? b.args ?? "").slice(0, 40),
      };
    }
    return { lineKey, topKey, topFirst, topOffset, match, firstNonEmpty, preHeaderIdx, preHeaderRow, pressY, pressRow, pressX, pressSeg, pressSig };
  }

  /** The line-segment under a screen x on a rendered line (for the code
   *  block's [复制] button hit test). */
  #segAtLine(y, x) {
    const line = this.lines[y];
    if (!line || x == null || x < 0) return null;
    let px = this.view.x;
    for (const g of line) {
      const w = strWidth(g.t ?? "");
      if (x >= px && x < px + w) return g;
      px += w;
    }
    return null;
  }

  /** Toggle the block/node under a line-mark, then re-anchor the viewport.
   *  `info` must be the mark of the frame the user clicked on; `ctx` its
   *  press-time anchor context. */
  #toggleAt(info, ctx = null) {
    if (!info) return false;
    if (info.imgIdx !== undefined) {
      const node = this.nodes[info.nodeIdx];
      const ref = node?.images?.[info.imgIdx];
      if (ref) { this.app.openImage(ref, { all: node.images, index: info.imgIdx }); return true; }
    }
    let node = this.nodes[info.nodeIdx];
    if (!node) return false;
    const { lineKey, topKey, topFirst, topOffset, match, firstNonEmpty, preHeaderIdx, preHeaderRow, pressY, pressRow, pressX, pressSeg, pressSig } = ctx ?? this.#anchorCtx(info);
    // code block [复制] button: copy the raw code, no toggle (hit identity
    // and segment locked at press time)
    if (pressSeg?.copyCode) {
      this.app.copyText(pressSeg.copyCode);
      this.app.toast("已复制代码块");
      return true;
    }
    // The stream re-derives between press and release: if the positional
    // block no longer matches the press-time signature, re-locate the SAME
    // block by kind + content prefix (node id when the node carries one).
    if (pressSig && info.blockIdx !== null) {
      const cur = node.blocks?.[info.blockIdx];
      const same = cur && cur.kind === pressSig.kind && String(cur.text ?? cur.args ?? "").slice(0, 40) === pressSig.prefix;
      if (!same) {
        let found = null;
        for (let ni = 0; ni < this.nodes.length && !found; ni++) {
          const n = this.nodes[ni];
          if (pressSig.nodeId && n?.id && n.id !== pressSig.nodeId) continue;
          for (let bi = 0; bi < (n?.blocks ?? []).length; bi++) {
            const b = n.blocks[bi];
            if (b.kind === pressSig.kind && String(b.text ?? b.args ?? "").slice(0, 40) === pressSig.prefix) {
              found = { nodeIdx: ni, blockIdx: bi };
              break;
            }
          }
        }
        if (found) {
          info = { ...info, ...found };
          node = this.nodes[found.nodeIdx];
        }
      }
    }
    // formal text blocks are NOT collapsible: clicking them is a no-op
    if (node.kind === "assistant" && info.blockIdx !== null && node.blocks[info.blockIdx]?.kind === "text") {
      return true;
    }
    let collapsing = false;
    if (process.env.DSH_TUI_DEBUG_CLICK) {
      this.#clickLog(`toggle nodeIdx=${info.nodeIdx} blockIdx=${info.blockIdx} preHeaderRow=${preHeaderRow} topOffset=${topOffset}`);
    }
    const reanchor = () => {
      // Fixed-height folds keep the buffer size UNCHANGED (the collapsed
      // block pads its recorded height with ghost rows), so nothing below
      // the fold can move — the anchor is only a safety net now.
      // primary anchor: the clicked block's header stays at its pre-click
      // viewport row (zero shift) — only when the header was ON-SCREEN.
      if (preHeaderRow !== null && preHeaderRow >= 0 && preHeaderIdx >= 0) {
        const h2 = firstNonEmpty(match);
        if (h2 >= 0) {
          const sy = h2 - preHeaderRow;
          this.view.scrollY = Math.max(0, sy);
          if (sy > this.view.maxScroll()) this.view.anchorLock = sy;
          return;
        }
      }
      // fallback (deep content click): restore the viewport-top position
      if (topKey === null || topFirst < 0) return;
      let first = -1, last = -1;
      for (let i = 0; i < this.lineMap.length; i++) {
        if (lineKey(this.lineMap[i]) !== topKey) continue;
        if (first < 0) first = i;
        last = i;
      }
      if (first < 0) return;
      const target = Math.min(first + topOffset, last);
      this.view.scrollY = Math.max(0, target);
      if (target > this.view.maxScroll()) this.view.anchorLock = target;
    };
    // never park the viewport on a blank separator row — it reads as a
    // spurious offset right after the click. Ghost rows of a fixed-height
    // fold are INTENTIONAL blanks (marked with a blockIdx) — leave them.
    const nudge = () => {
      while (
        this.view.scrollY < this.lineMap.length - 1 &&
        !(this.lines[this.view.scrollY] ?? []).some((g) => g.t.trim() !== "") &&
        (this.lineMap[this.view.scrollY]?.blockIdx ?? null) === null
      ) this.view.scrollY++;
    };
    // interacting with a block = reading mode: stop following the stream
    this.view.follow = false;
    // Nested code-dispatch fold: the subCallId is stable across re-derivations,
    // so a click toggles that exact sub-call regardless of stream movement.
    if (info.dispatchId != null) {
      const dkey = `disp:${info.dispatchId}`;
      if (this.expanded.has(dkey)) this.expanded.delete(dkey);
      else this.expanded.add(dkey);
      this.#rebuild();
      reanchor(); nudge();
      return true;
    }
    if (node.kind === "assistant" && info.blockIdx !== null) {
      const b = node.blocks[info.blockIdx];
      if (b && (b.kind === "tool" || b.kind === "reasoning" || b.kind === "other" || b.kind === "text")) {
        const key = `${info.nodeIdx}:${info.blockIdx}`;
        if (b.kind === "reasoning") {
          // clean two-state override: expand ⇄ collapse (never a no-op click)
          const open = this.expanded.has(key) || (!this.collapsedBlocks.has(key) && this.thinkMode === "expanded");
          collapsing = open;
          if (open) { this.expanded.delete(key); this.collapsedBlocks.add(key); }
          else { this.collapsedBlocks.delete(key); this.expanded.add(key); }
        } else if (b.kind === "tool") {
          // same two-state override, driven by bashMode: in all-collapsed
          // mode (b) a click expands this block alone; a second click folds
          // it again — never a no-op.
          const open = this.expanded.has(key) || (this.bashMode !== "collapsed" && !this.collapsedBlocks.has(key));
          collapsing = open;
          if (open) { this.expanded.delete(key); this.collapsedBlocks.add(key); }
          else { this.collapsedBlocks.delete(key); this.expanded.add(key); }
        } else {
          collapsing = !this.collapsedBlocks.has(key);
          if (this.collapsedBlocks.has(key)) this.collapsedBlocks.delete(key);
          else this.collapsedBlocks.add(key);
        }
        this.#rebuild();
        reanchor(); nudge();
        if (process.env.DSH_TUI_DEBUG_CLICK) {
          this.#clickLog(`after scrollY=${this.view.scrollY}`);
        }
        return true;
      }
    }
    // Node-level folds: user messages plus the notice/context cards that
    // explicitly render [点击展开]/[点击折叠]. They all use the same stable
    // node index key, so clicking any marked row (header, preview, or hint)
    // toggles the exact card the user saw.
    if (["assistant", "user", "context", "goal-round", "subagent-receipt"].includes(node.kind)) {
      if (this.expanded.has(info.nodeIdx)) this.expanded.delete(info.nodeIdx);
      else this.expanded.add(info.nodeIdx);
      this.#rebuild();
      reanchor(); nudge();
      return true;
    }
    return false;
  }

  #rebuild() {
    const oldBlock = this.blockItems?.[this.blockSel] ?? null;
    const oldIdentity = oldBlock ? `${oldBlock.nodeKey}:${oldBlock.blockIdx ?? "n"}:${oldBlock.kind}:${oldBlock.codeIndex ?? "-"}` : null;
    const w = Math.max(20, this.view.w - 2);
    let lines = [];
    const lineMap = [];
    this.cardRanges = [];
    const mark = (nodeIdx, blockIdx = null, dispatchId = null) => lineMap.push(dispatchId != null ? { nodeIdx, blockIdx, dispatchId } : { nodeIdx, blockIdx });
    const markImg = (nodeIdx, imgIdx) => lineMap.push({ nodeIdx, imgIdx });
    // session.history already pages the dataset. Never tail-slice the loaded
    // nodes here: that made prepended pages immediately disappear again and
    // created a permanent visual ceiling around the newest 150 nodes.
    const skipCount = 0;
    const nodes = this.nodes;
    const theme = themeName(), prefix = userPrefix();
    lines.push([{ t: truncate(this.title || this.sessionId?.slice(0, 8) || "", w - 2), fg: K.DIM }]);
    mark(-1);
    if (this.hasMore) { lines.push([{ t: "▲ 更早的记录", fg: K.FAINT }]); mark(-1); }
    if (skipCount > 0) { lines.push([{ t: `… 更早 ${skipCount} 条记录（PgUp 加载）`, fg: K.FAINT }]); mark(-1); }

    for (let ni = 0; ni < nodes.length; ni++) {
      const node = nodes[ni];
      const realIdx = ni + skipCount;
      // node-level render cache: only the streaming tail (and toggled nodes) re-render
      const expKey = this.expanded.has(realIdx) ? "1" : "0";
      const blockKeys = node.kind === "assistant" && node.blocks
        ? node.blocks.map((b, bi) => {
          const key = `${realIdx}:${bi}`;
          if (this.collapsedBlocks.has(key)) return "c";
          if (this.expanded.has(key)) return "e";
          return ".";
        }).join("")
        : "";
      // Expanded sub-dispatch folds must invalidate the render cache too (their
      // callIds are stable, so the key is just the sorted list of expanded ids).
      const dispKey = (() => {
        if (node.kind !== "assistant" || !node.blocks) return "";
        const ids = [];
        forEachDispatch(node, (c) => { if (this.expanded.has(`disp:${c.callId}`)) ids.push(c.callId); });
        return ids.sort().join(",");
      })();
      const ckey = `${realIdx}|${w}|${expKey}|${blockKeys}|${dispKey}|${this.thinkMode}|${this.bashMode}|${node.streaming ? "s" : "f"}|${theme}|${node.step ?? "-"}|${prefix}|${node.turnMs ?? "-"}`;
      // Streaming nodes re-render every frame: their text grows without any
      // change to the cache key, so caching them freezes the live think/tool/text.
      // The LAST node re-renders too while a turn runs — its ticking 🕐 timer
      // must not be baked into a cached entry.
      const hit = (node.streaming || (this.running && realIdx === this.nodes.length - 1)) ? undefined : this.cache.get(ckey);
      if (hit) {
        // Map insertion order is the LRU order. Refresh a hit before copying it.
        this.cache.delete(ckey);
        this.cache.set(ckey, hit);
        for (const [rs, re, bg] of hit.cards ?? []) {
          this.cardRanges.push([lines.length + rs, lines.length + re, bg]);
        }
        for (const ln of hit.lines) lines.push(ln);
        for (const mk of hit.marks) lineMap.push(mk);
        continue;
      }
      const cacheStart = lines.length;
      const markStart = lineMap.length;
      const nodeCards = []; // relative card ranges: [relStart, relEnd, bg]
      // Begin a block card: every line pushed until endCard() carries bgName's
      // background (pi-style per-block blocks), and a blank line separates cards.
      let openCard = null;
      const beginCard = (bgName) => { openCard = { start: lines.length, bg: T[bgName] }; };
      const endCard = () => {
        if (openCard === null) return;
        const card = openCard;
        openCard = null;
        const end = lines.length - 1;
        if (end >= card.start) {
          for (let li = card.start; li <= end; li++) {
            lines[li] = lines[li].map((g) => ({ ...g, bg: g.bg ?? card.bg }));
          }
          nodeCards.push([card.start - cacheStart, end - cacheStart, card.bg]);
          this.cardRanges.push([card.start, end, card.bg]);
        }
      };
      const sep = () => { endCard(); lines.push([{ t: "" }]); mark(realIdx); };
      const renderNode = () => {
        switch (node.kind) {
        case "title": lines.push([{ t: "✦ " + truncate(node.text, w - 4), fg: K.DIM, italic: true }]); mark(realIdx); break;
        case "system": lines.push([{ t: truncate(node.text, w - 2), fg: K.WARN }]); mark(realIdx); break;
        case "turn-progress": break; // rendered as a fixed transcript-bottom status row
        case "retry": lines.push([{ t: `  ↻ ${node.status === "started" ? "正在重试" : `准备重试${node.delayMs ? `（${fmtDuration(node.delayMs)} 后）` : ""}`}：${truncate(node.text, w - 20)}`, fg: K.WARN, bold: node.status === "started" }]); mark(realIdx); break;
        case "command": lines.push([{ t: `  ${node.status === "running" ? "…" : node.status === "error" ? "✗" : "✓"} ${node.text}${node.detail ? ` — ${truncate(node.detail, w - strWidth(node.text) - 10)}` : ""}`, fg: node.status === "error" ? K.ERR : node.status === "success" ? K.OK : K.DIM }]); mark(realIdx); break;
        case "steering": lines.push([{ t: "  ↪ 已追加到当前回合 > ", fg: K.ACCENT, bold: true }, { t: truncate(node.text, w - 22), fg: K.TXT }]); mark(realIdx); break;
        case "turn-error": lines.push([{ t: `  ✗ ${node.text}${node.code ? ` (${node.code})` : ""}`, fg: K.ERR, bold: true }]); mark(realIdx); break;
        case "turn-max-tokens": lines.push([{ t: `  ⚠ ${node.text}`, fg: T.WARN, bold: true }]); mark(realIdx); break;
        case "goal-round":
        case "subagent-receipt":
        case "context": {
          const isExp = this.expanded.has(realIdx);
          const text = node.text ?? "";
          const summary = node.source?.summary;
          const label = node.kind === "goal-round" ? `🎯 目标续轮 ${node.source?.round ?? ""}`
            : node.kind === "subagent-receipt" ? (node.source?.kind === "subagent-settled" ? "◇ 子代理状态" : "◇ 子代理回执")
            : `ℹ 上下文 · ${node.source?.kind ?? "注入"}`;
          beginCard(node.kind === "goal-round" ? "THINKBG" : "CARD");
          lines.push([{ t: `  ${label}${summary ? ` — ${truncate(summary, w - strWidth(label) - 8)}` : ""}`, fg: node.kind === "subagent-receipt" ? T.PURPLE : K.DIM, bold: true }]);
          mark(realIdx);
          if (node.source?.form !== "notice" || isExp) {
            for (const ln of renderMd(isExp ? text : truncateText(text, 600), Math.max(10, w - 4))) {
              lines.push([{ t: "  " }, ...ln]); mark(realIdx);
            }
          } else if (text && !summary) {
            lines.push([{ t: "  " + truncate(text.replace(/\s+/g, " "), w - 4), fg: K.FAINT }]); mark(realIdx);
          }
          if (text.length > 600 || node.source?.form === "notice") {
            lines.push([{ t: isExp ? "  [点击折叠]" : "  [点击展开]", fg: K.FAINT }]); mark(realIdx);
          }
          sep();
          break;
        }
        case "user": {
          const isExp = this.expanded.has(realIdx);
          const text = node.text ?? "";
          const shown = isExp ? text : text.slice(0, 2000);
          beginCard("USERBG");
          // First line carries the customizable "name > " marker and the
          // message text starts on that same line (no blank first row).
          const pw = strWidth(prefix);
          // The user's own submitted text keeps its line breaks verbatim
          // (what they typed is what they see); only the width wraps.
          const md = renderMd(shown, Math.max(10, w - 4 - pw), null, { hardBreaks: true });
          if (md.length === 0) {
            lines.push([{ t: "  " + prefix, fg: K.OK, bold: true }]);
            mark(realIdx);
          } else {
            lines.push([{ t: "  " + prefix, fg: K.OK, bold: true }, ...md[0]]);
            mark(realIdx);
            for (const ln of md.slice(1)) { lines.push([{ t: "  " + " ".repeat(pw) }, ...ln]); mark(realIdx); }
          }
          if (!isExp && text.length > 2000) { lines.push([{ t: "  …", fg: K.FAINT }]); mark(realIdx); }
          if (node.images) {
            for (let ii = 0; ii < node.images.length; ii++) {
              const img = node.images[ii];
              lines.push([{ t: "  ▣ " + truncate(img.name ?? img.attachmentId ?? "image", w - 12) + (img.width ? ` (${img.width}×${img.height})` : "") + " — 点击查看", fg: T.PURPLE }]);
              markImg(realIdx, ii);
            }
          }
          sep();
          break;
        }
        case "assistant": {
          const blocks = node.blocks ?? [];
          // No separate "◌ 生成中…" marker line: it vanished at finalization,
          // snapping the pinned view by 1 line. Streaming state is already
          // visible via the block "…" suffixes and the live timers.
          if (blocks.length === 0) { lines.push([{ t: "  …", fg: K.FAINT }]); mark(realIdx); break; }
          for (let bi = 0; bi < blocks.length; bi++) {
            const b = blocks[bi];
            const stepTag = node.step != null ? ` (step ${node.step})` : "";
            if (b.kind === "reasoning") {
              const key = `${realIdx}:${bi}`;
              const manuallyCollapsed = this.collapsedBlocks.has(key);
              const manuallyExpanded = this.expanded.has(key);
              const open = manuallyExpanded || (!manuallyCollapsed && this.thinkMode === "expanded");
              beginCard("THINKBG");
              // Live blocks tick (已经过…); finished blocks freeze at their
              // total (已完成,耗时…). Snapshot-derived blocks may lack a
              // per-block start (the history projection has no block-start):
              // show a plain 已完成 then — never a bogus ticking timer.
              let timing = "";
              if (b.streaming) {
                timing = ` 已经过 ${fmtDuration(Date.now() - (b.startedAt ?? Date.now()))}`;
              } else if (b.startedAt !== undefined && b.endedAt !== undefined) {
                timing = ` 已完成,耗时 ${fmtDuration(b.endedAt - b.startedAt)}`;
              } else if (b.endedAt !== undefined) {
                timing = " 已完成";
              }
              const thinkMeta = `${stepTag}（${b.text?.length ?? 0} 字）${timing}`;
              lines.push([{ t: "💭 思考" + (b.streaming ? "…" : "") + thinkMeta + (open ? " [t 折叠]" : " [t 展开]"), fg: K.FAINT }]);
              mark(realIdx, bi);
              if (open) {
                // Expanded = the WHOLE reasoning (no hidden remainder).
                for (const ln of renderMd(b.text ?? "", w - 4)) { lines.push([{ t: "  " }, ...ln]); mark(realIdx, bi); }
              } else {
                // collapsed: three-line preview
                for (const ln of renderMd(truncateText(b.text, 400), w - 4).slice(0, 3)) {
                  lines.push([{ t: "  " }, ...ln.map((g) => ({ ...g, fg: K.FAINT }))]);
                  mark(realIdx, bi);
                }
              }
              sep();
            } else if (b.kind === "tool") {
              const key = `${realIdx}:${bi}`;
              const open = this.expanded.has(key) || (this.bashMode !== "collapsed" && !this.collapsedBlocks.has(key));
              const cardView = b.resultView ?? b.view;
              const exitCode = cardView?.exitCode;
              const signal = cardView?.signal;
              // A tool only TICKS while its turn is live. A finalized turn
              // whose result never matched (orphan) must freeze at 无结果 —
              // otherwise the timer runs forever ("timing chaos").
              const running = b.result == null && !b.done && node.streaming;
              // An ORPHAN = a finalized tool call whose result is absent from
              // the history (context compaction prunes old tool results, or
              // the result event never matched). It is NOT a failure and NOT
              // "the tool output nothing" — label it 结果未保留 to say what
              // it actually is.
              const orphan = b.result == null && !b.done && !node.streaming;
              // An orphan renders neutral (◌, TOOLBG), never the red ✗ of a
              // failed exit code.
              const stopped = !running && (b.stopped || signal === "SIGTERM" || signal === "SIGINT");
              const failed = !orphan && !stopped && (b.isError || signal || (exitCode !== undefined && exitCode !== 0));
              // High-frequency tool calls need a quiet hierarchy: the same
              // neutral gray CARD used by ordinary output marks the clickable
              // range; green is reserved for the formal assistant output below.
              // Failed tools remain explicit text but never paint a red block.
              const status = "CARD";
              const glyph = running ? "⏳" : failed ? "!" : stopped ? "⏸" : orphan ? "◌" : "✓";
              const card = cardView ? renderToolCard(cardView, w, open) : [];
              beginCard(status);
              let timing = "";
              if (running) {
                timing = ` 已经过 ${fmtDuration(Date.now() - (b.startedAt ?? Date.now()))}`;
              } else if (b.startedAt !== undefined && b.endedAt !== undefined) {
                // orphan note: the tool's own end timestamp was pruned WITH
                // its result, so endedAt here is the step-end stamp — the
                // duration is an upper bound, shown as ≤.
                timing = ` ${failed ? "失败" : stopped ? "已停止" : orphan ? "结果未保留" : "已完成"},耗时 ${orphan ? "≤" : ""}${fmtDuration(b.endedAt - b.startedAt)}`;
              } else if (orphan) {
                timing = " 结果未保留";
              }
              lines.push([
                { t: open ? "▾ " : "▸ ", fg: K.ACCENT },
                { t: ` ${b.name ?? "tool"}`, fg: K.TXT, bold: true },
                { t: ` ${glyph}`, fg: failed ? K.WARN : running ? K.DIM : K.OK },
                { t: stepTag + timing, fg: K.DIM },
                { t: open ? " [b 折叠]" : " [b 展开]", fg: K.FAINT },
              ]);
              mark(realIdx, bi);
              if (!open) {
                const summary = toolSummary(b);
                if (summary) {
                  lines.push([{ t: "  " + truncate(summary, w - 6), fg: K.FAINT }]);
                  mark(realIdx, bi);
                }
              }
              if (open) {
                for (const ln of card) { lines.push(ln); mark(realIdx, bi); }
                if (b.args) {
                  for (const ln of jsonPreview(b.args, w, open)) { lines.push(ln); mark(realIdx, bi); }
                }
                if (b.result != null) {
                  lines.push([{ t: "  结果:", fg: K.DIM, underline: true }]);
                  mark(realIdx, bi);
                  if (isLikelyBinary(b.result)) {
                    // Raw bytes never belong in the transcript: show metadata
                    // only (Host has no generic binary content block).
                    const bytes = Buffer.byteLength(b.result, "utf8");
                    lines.push([{ t: `  ⚠ 二进制数据（${bytesLabel(bytes) || `${bytes} bytes`}）· 仅显示元数据，不渲染原始字节`, fg: K.WARN }]);
                    mark(realIdx, bi);
                  } else {
                    // Raw JSON dumps (e.g. workflow results) render pretty-printed
                    // and code-styled instead of one unreadable minified line.
                    const pretty = looksLikeJson(b.result) ? prettyJson(b.result) : null;
                    const rl = truncateText(pretty ?? b.result, 4000).split("\n");
                    for (const r of rl.slice(0, 30)) { lines.push([{ t: "  " + truncate(r, w - 4), fg: K.DIM, ...(pretty ? { code: true } : {}) }]); mark(realIdx, bi); }
                    if (rl.length > 30) { lines.push([{ t: `  …共 ${rl.length} 行`, fg: K.FAINT }]); mark(realIdx, bi); }
                  }
                  const spill = spillPathFromText(b.result);
                  if (spill) {
                    lines.push([{ t: "  ⚠ 完整输出已保存到文件（r 菜单可打开/复制/预览）", fg: K.WARN }]);
                    lines.push([{ t: "  " + truncate(spill, w - 6), fg: K.ACCENT }]);
                    mark(realIdx, bi);
                  }
                } else if (orphan) {
                  // explain the ambiguous state instead of a bare 无结果
                  lines.push([{ t: "  结果未保留：该工具调用的结果不在当前会话历史中（上下文压缩会修剪早期工具结果），并非执行失败或输出为空。", fg: K.FAINT }]);
                  mark(realIdx, bi);
                }
                // Nested code-dispatch sub-calls: a compact, independently
                // foldable tree. Default folded (one summary line); clicking a
                // header expands that sub-call in place without moving its kin.
                const subCalls = Array.isArray(b.subCalls) ? b.subCalls : [];
                if (subCalls.length) {
                  lines.push([{ t: `  ─ 子调度 ${countDispatch(b)} 项`, fg: K.FAINT }]);
                  mark(realIdx, bi);
                  const budget = { nodes: 0, lines: 0 };
                  const renderDispatches = (children, depth) => {
                    if (depth > DISPATCH_MAX_DEPTH) return;
                    for (const c of children) {
                      if (budget.nodes >= DISPATCH_MAX_NODES || budget.lines >= DISPATCH_RENDER_LINES) {
                        lines.push([{ t: "  …子调度过多（已截断）", fg: K.FAINT }]);
                        mark(realIdx, bi);
                        return;
                      }
                      budget.nodes++;
                      const dkey = `disp:${c.callId}`;
                      const dOpen = this.expanded.has(dkey);
                      const indent = "  ".repeat(Math.min(depth, DISPATCH_MAX_DEPTH) + 1);
                      const running = c.result == null && c.endedAt == null;
                      const glyph = dOpen ? "▾" : "▸";
                      const status = running ? "⏳" : c.isError ? "✗" : "✓";
                      let timing = "";
                      if (c.startedAt !== undefined && c.endedAt !== undefined) {
                        timing = ` 已完成,耗时 ${fmtDuration(c.endedAt - c.startedAt)}`;
                      }
                      lines.push([
                        { t: indent + glyph + " ", fg: K.ACCENT },
                        { t: c.name ?? "subtool", fg: K.TXT, bold: true },
                        { t: ` ${status}`, fg: running ? K.WARN : c.isError ? K.ERR : K.OK },
                        { t: timing, fg: K.DIM },
                        { t: dOpen ? " [b 折叠]" : " [b 展开]", fg: K.FAINT },
                      ]);
                      mark(realIdx, bi, c.callId);
                      budget.lines++;
                      if (!dOpen) {
                        const summary = toolSummary(c);
                        if (summary) {
                          lines.push([{ t: indent + "  " + truncate(summary, Math.max(8, w - 4 - strWidth(indent + "  "))), fg: K.FAINT }]);
                          mark(realIdx, bi, c.callId);
                          budget.lines++;
                        }
                      } else {
                        if (c.args) {
                          for (const ln of jsonPreview(c.args, w, true)) {
                            lines.push([{ t: indent + "  " }, ...ln.map((g) => ({ ...g }))]);
                            mark(realIdx, bi, c.callId);
                            budget.lines++;
                          }
                        }
                        if (c.result != null && c.result !== "") {
                          lines.push([{ t: indent + "  结果:", fg: K.DIM, underline: true }]);
                          mark(realIdx, bi, c.callId);
                          budget.lines++;
                          const rl = c.result.split("\n");
                          for (const r of rl.slice(0, 20)) {
                            lines.push([{ t: indent + "  " + truncate(r, Math.max(8, w - 4 - strWidth(indent + "  "))), fg: K.DIM }]);
                            mark(realIdx, bi, c.callId);
                            budget.lines++;
                          }
                          if (rl.length > 20) {
                            lines.push([{ t: indent + `  …共 ${rl.length} 行`, fg: K.FAINT }]);
                            mark(realIdx, bi, c.callId);
                            budget.lines++;
                          }
                        }
                        renderDispatches(c.subCalls ?? [], depth + 1);
                      }
                    }
                  };
                  renderDispatches(subCalls, 0);
                }
              }
              sep();
            } else if (b.kind === "other") {
              beginCard("THINKBG");
              lines.push([{ t: "  " + stepTag + truncate(b.text, w - 4 - strWidth(stepTag)), fg: K.DIM }]);
              mark(realIdx, bi);
              sep();
            } else {
              // Swap the previous visual priority: completed assistant output
              // gets the restrained green background, while high-frequency
              // tool cards use neutral gray only to reveal their click range.
              beginCard("TOOLOK");
              // FORMAL text output is NOT collapsible — the user's message
              // content must stay readable; only think/tool blocks fold.
              // A neutral assistant glyph identifies model output without
              // pretending every provider/model has the DeepSeek whale brand.
              // Code blocks inside render as boxes with a [复制] button.
              const key = `${realIdx}:${bi}`;
              const text = b.text ?? "";
              const mdW = Math.max(10, w - 6 - strWidth(stepTag));
              const sink = { codeBlocks: [] };
              const md = renderMd(text, mdW, sink);
              const assistantMark = { t: "  ◆", fg: K.ACCENT, bold: true };
              const step = { t: stepTag || " ", fg: K.FAINT };
              if (md.length > 0) {
                // When the message STARTS with a code box, the whale+step
                // marker gets its own line so the box's top border keeps the
                // same indent as its content rows (corners over bars, not
                // shifted right by the marker).
                const firstIsBoxTop = md[0].some((g) => g.copyCode);
                if (firstIsBoxTop) {
                  lines.push([assistantMark, step]);
                  mark(realIdx, bi);
                  for (const ln of md) { lines.push([{ t: "  " }, ...ln]); mark(realIdx, bi); }
                } else {
                  lines.push([assistantMark, step, ...md[0]]);
                  mark(realIdx, bi);
                  for (const ln of md.slice(1)) { lines.push([{ t: "  " }, ...ln]); mark(realIdx, bi); }
                }
              } else {
                lines.push([assistantMark, step]);
                mark(realIdx, bi);
              }
              sep();
            }
          }
          if (node.turnMetrics) {
            const m = node.turnMetrics;
            const bits = [];
            if (m.turnMs != null) bits.push(`用时 ${(m.turnMs / 1000).toFixed(1)}s`);
            if (m.ttftMs != null) bits.push(`TTFT ${(m.ttftMs / 1000).toFixed(1)}s`);
            if (m.decodeMs != null) bits.push(`解码 ${(m.decodeMs / 1000).toFixed(1)}s`);
            if (m.tokens != null) bits.push(`输出 ${m.tokens} tok`);
            if (m.tokPerSec != null) bits.push(`${Math.round(m.tokPerSec)} tok/s`);
            if (bits.length) {
              lines.push([{ t: `  ⌁ ${bits.join(" · ")}`, fg: K.FAINT }]);
              mark(realIdx, Math.max(0, blocks.length - 1));
            }
          }
          if (node.images) {
            for (let ii = 0; ii < node.images.length; ii++) {
              const img = node.images[ii];
              beginCard("CARD");
              lines.push([{ t: "  ▣ " + truncate(img.name ?? img.attachmentId ?? "image", w - 12) + (img.width ? ` (${img.width}×${img.height})` : "") + " — 点击查看", fg: T.PURPLE }]);
              markImg(realIdx, ii);
              sep();
            }
          }
          break;
        }
        default:
          lines.push([{ t: "  " + truncate(JSON.stringify(node).slice(0, 100), w - 4), fg: K.FAINT }]);
          mark(realIdx);
      }
      }
      renderNode();
      endCard();
      lines.push([{ t: "" }]);
      mark(realIdx);
      if (!node.streaming) this.cache.set(ckey, {
        lines: lines.slice(cacheStart),
        marks: lineMap.slice(markStart),
        cards: nodeCards,
      });
      // Avoid a sequential scan evicting every single hit once the 401st
      // node is loaded. Keep one layout per loaded node plus a small margin.
      while (this.cache.size > CHAT_RENDER_CACHE_LIMIT) this.cache.delete(this.cache.keys().next().value);
    }
    const q = this.app.searchQuery;
    if (q) {
      const target = this.app.searchQueryTarget ?? null;
      lines = lines.map((ln, li) => {
        // A jumped-to result highlights only its own block; an in-conversation
        // find (no target) highlights the whole transcript.
        if (target != null) {
          const mark = lineMap[li];
          const node = mark?.nodeIdx != null ? this.nodes[mark.nodeIdx] : null;
          if (this.#nodeKey(node ?? undefined) !== target.nodeKey || (target.blockIdx != null && mark?.blockIdx !== target.blockIdx)) return ln;
        }
        return ln.flatMap((seg) => {
          if (!seg.t) return [seg];
          return caseInsensitiveParts(seg.t, q).map((part) => part.hit
            ? { ...seg, t: part.t, bg: T.WARN, fg: T.SELFG }
            : { ...seg, t: part.t });
        });
      });
    }
    this.renderedNodes = this.nodes;
    this.lines = lines;
    this.lineMap = lineMap;
    this.#rebuildBlockItems(oldIdentity);
    if (process.env.DSH_TUI_DEBUG_CLICK && lineMap.length !== lines.length) {
      this.#clickLog(`INVARIANT BROKEN: lines=${lines.length} lineMap=${lineMap.length}`);
    }
    this.view.setLines(lines);
  }

  /** Stable identity of a derived node (message id, or seq+kind fallback). */
  #nodeKey(node) {
    if (!node) return null;
    return node.id ?? `seq:${node.firstSeq ?? "?"}:${node.kind}`;
  }

  #rebuildBlockItems(oldIdentity = null) {
    const items = [];    const nonBlank = (line) => (this.lines[line] ?? []).some((seg) => (seg.t ?? "").trim() !== "");
    const keyOf = (mark) => {
      if (!mark || mark.nodeIdx == null || mark.nodeIdx < 0) return null;
      if (mark.imgIdx !== undefined) return `${mark.nodeIdx}:img:${mark.imgIdx}`;
      if (mark.dispatchId != null) return `${mark.nodeIdx}:${mark.blockIdx}:dispatch:${mark.dispatchId}`;
      return `${mark.nodeIdx}:${mark.blockIdx ?? "node"}`;
    };
    for (let start = 0; start < this.lineMap.length;) {
      const key = keyOf(this.lineMap[start]);
      if (key === null) { start++; continue; }
      let end = start + 1;
      while (end < this.lineMap.length && keyOf(this.lineMap[end]) === key) end++;
      const mark = this.lineMap[start];
      const node = this.nodes[mark.nodeIdx];
      let first = -1, last = -1;
      for (let line = start; line < end; line++) if (nonBlank(line)) { if (first < 0) first = line; last = line; }
      if (first >= 0 && node) {
        const block = mark.blockIdx != null ? node.blocks?.[mark.blockIdx] : null;
        const baseKind = mark.imgIdx !== undefined ? "image" : mark.dispatchId != null ? "tool" : block?.kind ?? node.kind;
        const nodeKey = this.#nodeKey(node);
        const base = { first, last, headerLine: first, nodeIdx: mark.nodeIdx, nodeKey, blockIdx: mark.blockIdx ?? null, kind: baseKind, foldable: false, code: null };
        if (block?.kind === "reasoning" || block?.kind === "tool" || mark.dispatchId != null) base.foldable = true;
        else if (!block && ["user", "context", "goal-round", "subagent-receipt"].includes(node.kind)) base.foldable = true;
        if (block?.kind === "text") {
          const ranges = [];
          let codeIndex = 0;
          for (let line = first; line <= last; line++) {
            const codeSeg = (this.lines[line] ?? []).find((seg) => seg.codeBlock || seg.copyCode);
            const meta = codeSeg?.codeBlock;
            if (!meta) continue;
            const prev = ranges.at(-1);
            if (prev?.meta === meta && line === prev.last + 1) prev.last = line;
            else ranges.push({ first: line, last: line, meta, codeIndex: codeIndex++ });
          }
          let cursor = first;
          for (const range of ranges) {
            let proseEnd = range.first - 1;
            while (proseEnd >= cursor && !nonBlank(proseEnd)) proseEnd--;
            if (proseEnd >= cursor) items.push({ ...base, first: cursor, last: proseEnd, headerLine: cursor, kind: "text" });
            items.push({ ...base, first: range.first, last: range.last, headerLine: range.first, kind: "code", codeIndex: range.codeIndex, code: { text: range.meta.text ?? "", lang: range.meta.lang ?? "text" } });
            cursor = range.last + 1;
          }
          while (cursor <= last && !nonBlank(cursor)) cursor++;
          if (cursor <= last) items.push({ ...base, first: cursor, last, headerLine: cursor, kind: "text" });
          if (ranges.length === 0) items.push(base);
        } else items.push(base);
      }
      start = end;
    }
    this.blockItems = items;
    let next = oldIdentity == null ? -1 : items.findIndex((item) => `${item.nodeKey}:${item.blockIdx ?? "n"}:${item.kind}:${item.codeIndex ?? "-"}` === oldIdentity);
    if (next < 0) {
      // New/opened sessions land on the latest textual conversation block,
      // not on an incidental retry/status/image row after it.
      for (let i = items.length - 1; i >= 0; i--) {
        if (["text", "code", "user"].includes(items[i].kind)) { next = i; break; }
      }
      if (next < 0) next = items.length - 1;
    }
    this.blockSel = next;
    const selected = items[next];
    if (selected && this.cursorMode === "block") this.cursor = { line: selected.headerLine, col: Math.max(0, strWidth(this.#lineText(selected.headerLine)) - 1) };
  }

  #lineText(line) { return (this.lines[line] ?? []).map((seg) => seg.t ?? "").join(""); }

  #scrollToTranscriptLine(line) {
    this.view.follow = false;
    this.view.anchorLock = null;
    if (line < this.view.scrollY) this.view.scrollY = line;
    else if (line >= this.view.scrollY + this.view.h) this.view.scrollY = Math.max(0, line - this.view.h + 1);
  }

  #moveBlock(delta) {
    if (this.blockItems.length === 0) return false;
    // Bounded, Vim-style: the block cursor stops at the ends instead of
    // wrapping. Wrapping from the newest block to the oldest felt like a jump,
    // not navigation.
    const base = this.blockSel < 0 ? (delta > 0 ? -1 : 0) : this.blockSel;
    const next = base + delta;
    if (next < 0 || next >= this.blockItems.length) return true;
    this.blockSel = next;
    const item = this.blockItems[this.blockSel];
    this.cursor = { line: item.headerLine, col: 0 };
    if (this.cursorMode !== "block") this.#syncKeyboardSelection();
    this.#scrollToTranscriptLine(item.headerLine);
    this.app.redraw();
    return true;
  }

  #syncKeyboardSelection() {
    if (this.cursorMode !== "visual" && this.cursorMode !== "visual-line") {
      this.selStart = this.selEnd = null;
      this.selAnchor = this.selFocus = null;
      return;
    }
    const anchor = this.visualAnchor ?? this.cursor;
    let a = { ...anchor }, b = { ...this.cursor };
    if (this.cursorMode === "visual-line") {
      a.col = 0;
      b.col = Math.max(0, strWidth(this.#lineText(b.line)) - 1);
    }
    this.selAnchor = a; this.selFocus = b;
    this.selStart = Math.min(a.line, b.line); this.selEnd = Math.max(a.line, b.line);
  }

  #cursorStops(line = this.cursor.line) {
    const chars = graphemes(this.#lineText(line));
    const stops = [];
    let col = 0;
    for (const char of chars) { stops.push({ char, col, width: Math.max(1, graphemeWidth(char)) }); col += graphemeWidth(char); }
    if (stops.length === 0) stops.push({ char: "", col: 0, width: 1 });
    return stops;
  }

  #cursorStopIndex(stops = this.#cursorStops()) {
    let index = 0;
    for (let i = 0; i < stops.length; i++) { if (stops[i].col <= this.cursor.col) index = i; else break; }
    return index;
  }

  #moveCursorHorizontal(delta) {
    const stops = this.#cursorStops();
    const index = Math.max(0, Math.min(stops.length - 1, this.#cursorStopIndex(stops) + delta));
    this.cursor.col = stops[index].col;
    this.#syncKeyboardSelection(); this.app.redraw(); return true;
  }

  #wordMotion(kind) {
    const stops = this.#cursorStops();
    let pos = this.#cursorStopIndex(stops);
    const word = (entry) => /[\p{L}\p{N}_]/u.test(entry?.char ?? "");
    if (kind === "w") { while (pos < stops.length && word(stops[pos])) pos++; while (pos < stops.length && !word(stops[pos])) pos++; }
    else if (kind === "b") { pos = Math.max(0, pos - 1); while (pos > 0 && !word(stops[pos])) pos--; while (pos > 0 && word(stops[pos - 1])) pos--; }
    else { while (pos + 1 < stops.length && !word(stops[pos])) pos++; while (pos + 1 < stops.length && word(stops[pos + 1])) pos++; }
    this.cursor.col = stops[Math.max(0, Math.min(stops.length - 1, pos))].col;
    this.#syncKeyboardSelection(); this.app.redraw(); return true;
  }

  #selectedTranscriptText() {
    if (this.cursorMode === "block" || this.cursorMode === "normal") {
      const item = this.blockItems[this.blockSel];
      if (!item) return "";
      if (item.kind === "code") return item.code?.text ?? "";
      const node = this.nodes[item.nodeIdx];
      const block = item.blockIdx != null ? node?.blocks?.[item.blockIdx] : null;
      if (block) return [block.text ?? block.args ?? "", block.kind === "tool" && block.result != null ? block.result : ""].filter(Boolean).join("\n");
      return node?.text ?? "";
    }
    const a = this.selAnchor, b = this.selFocus;
    if (!a || !b) return "";
    const first = a.line < b.line || (a.line === b.line && a.col <= b.col) ? a : b;
    const last = first === a ? b : a;
    const cut = (text, from, to) => { let out = "", col = 0; for (const g of graphemes(text)) { const next = col + graphemeWidth(g); if (next > from && col <= to) out += g; col = next; } return out; };
    return this.lines.slice(first.line, last.line + 1).map((line, index, all) => cut(line.map((seg) => seg.t ?? "").join(""), index === 0 ? first.col : 0, index === all.length - 1 ? last.col : Infinity)).join("\n");
  }

  /** Explicit, local-only context choices for /btw. The selected transcript
   * text keeps its existing block/visual semantics; this method merely exposes
   * named, bounded views of it for the side-question picker. */
  contextCandidates() {
    this.flushRebuild();
    const asText = (value) => {
      if (value == null) return "";
      if (typeof value === "string") return value;
      try { return JSON.stringify(value); } catch { return ""; }
    };
    const cap = (value) => asText(value).slice(-6000);
    const out = [{ id: "none", label: "不附带上下文", hint: "仅发送侧问", text: "" }];
    const add = (id, label, text, hint = "") => {
      const value = cap(text);
      if (!value) return;
      out.push({ id, label, hint: hint || `${value.length} 字`, text: value });
    };

    const recent = this.nodes.filter((n) => n.kind === "user" || n.kind === "assistant")
      .slice(-6).flatMap((n) => n.kind === "user" && n.text != null ? [n.text]
        : n.blocks?.filter((b) => (b.kind ?? b.type) === "text").map((b) => b.text) ?? [])
      .join("\n");
    add("recent", "最近对话", recent.slice(-6000));

    const item = this.blockItems[this.blockSel];
    const node = item ? this.nodes[item.nodeIdx] : null;
    const block = item?.blockIdx != null ? node?.blocks?.[item.blockIdx] : null;
    const nodeText = node?.kind === "user" && node.text != null
      ? node.text
      : (node?.blocks ?? []).filter((b) => (b.kind ?? b.type) === "text").map((b) => b.text ?? "").join("\n");
    add("current", "当前消息", nodeText, node?.kind === "assistant" ? "助手消息" : "用户消息");

    const hasSelection = (this.cursorMode === "visual" || this.cursorMode === "visual-line")
      || (this.selStart != null && this.selEnd != null && this.selEnd > this.selStart);
    if (hasSelection) add("selection", "当前选区", this.#selectedTranscriptText(), "显式选区");

    const tool = (block?.kind === "tool" ? block : this.nodes.slice().reverse()
      .flatMap((n) => n.blocks ?? []).find((b) => b?.kind === "tool" && b.result != null));
    const toolResult = tool?.result;
    if (!isLikelyBinary(toolResult)) add("tool", "工具结果", toolResult, tool?.name ? `工具 · ${tool.name}` : "工具输出");
    return out;
  }

  #yankTranscript() {
    const text = this.#selectedTranscriptText();
    if (!text) { this.app.toast("未选中可复制内容"); return true; }
    this.app.copyText(text);
    this.app.toast((this.cursorMode === "block" || this.cursorMode === "normal") ? (this.blockItems[this.blockSel]?.kind === "code" ? "已复制代码块" : "已复制正文块") : "已复制选区");
    if (this.cursorMode === "visual" || this.cursorMode === "visual-line") { this.cursorMode = "normal"; this.visualAnchor = null; this.selStart = this.selEnd = null; this.selAnchor = this.selFocus = null; }
    return true;
  }

  #toggleSelectedBlock() {
    const item = this.blockItems[this.blockSel];
    if (!item?.foldable) return false;
    return this.#toggleAt({ nodeIdx: item.nodeIdx, blockIdx: item.blockIdx });
  }
  foldAll(open) {
    this.thinkMode = this.bashMode = open ? 'expanded' : 'collapsed';
    this.expanded.clear(); this.collapsedBlocks.clear();
    for (const item of this.blockItems) {
      if (!item.foldable) continue;
      const key = item.blockIdx == null ? item.nodeIdx : `${item.nodeIdx}:${item.blockIdx}`;
      (open ? this.expanded : this.collapsedBlocks).add(key);
    }
    this.queueRebuild(); this.app.redraw();
  }

  /** Absolute file paths mentioned in tool args/results (deduped, capped). */
  #pathCandidatesIn(...texts) {
    const seen = new Set();
    const candidates = [];
    for (const s of texts) {
      if (s == null) continue;
      const flat = typeof s === "object" ? JSON.stringify(s) : String(s ?? "");
      for (const m of flat.matchAll(/(?:^|[\s"'`:=(])(\/[^\s"'`,;)\]]+)/g)) {
        const p = m[1]?.replace(/[),.;]+$/, "");
        if (p && !seen.has(p)) { seen.add(p); candidates.push(p); }
        if (candidates.length >= 24) break;
      }
    }
    return candidates;
  }

  /** The subset the HOST can see, from cache only (the menu opens in the same
   *  keystroke; #fillMenuPaths adds late answers). A path only this machine has
   *  is never offered — the preview would show the wrong file. */
  #existingPathsCached(candidates) {
    const files = this.app?.files;
    const out = [];
    for (const p of candidates) {
      if (out.length >= 3) break;
      if (files?.peekStat(p)) { out.push(p); continue; }
      if (files?.usable !== true && this.app.localHost !== false && !this.app.api?.modern && existsSync(p)) out.push(p);
    }
    return out;
  }

  /** Ask the Host about the remaining candidates and grow the open menu when
   *  the answers land (a remote stat takes a round trip). */
  async #fillMenuPaths(menu, candidates, shown, spill) {
    const files = this.app?.files;
    if (!files?.usable) return;
    for (const p of candidates) {
      if (shown.has(p)) continue;
      const host = await files.stat(p);
      if (!host.ok || !host.value) continue;
      shown.add(p);
      if (this.app.menu !== menu) return;   // the user closed or replaced it
      menu.items.push({ label: `文件预览: ${basename(p)}`, action: () => this.app.openWorkspaceFile(p) });
      menu.h = menu.items.length + 2;
      this.app.redraw();
    }
    if (spill && !shown.has(spill)) {
      const host = await files.stat(spill);
      if (!host.ok) return;
      if (!menu.items.some((entry) => entry.label === "TUI 内预览完整输出")) {
        if (this.app.menu !== menu) return;
        menu.items.splice(Math.max(0, menu.items.findIndex((entry) => entry.label === "复制完整输出路径") + 1), 0,
          { label: "TUI 内预览完整输出", action: () => void this.#openSpillPreview(spill) });
        menu.h = menu.items.length + 2;
        this.app.redraw();
      }
    }
  }

  /** Open a Host spill file: the gateway's host.openPath works from anywhere
   *  (the path is host-local); when the TUI runs on the same machine a local
   *  OS opener is the fallback. */
  async #openSpillPath(path) {
    const toast = (msg) => this.app.toast(msg);
    try {
      await this.app.api.call("host.openPath", { path });
      toast(`已请求打开完整输出文件: ${path}`);
      return;
    } catch (error) {
      this.app.log("host.openPath failed:", error?.message ?? error);
    }
    // The path belongs to the HOST: ask it whether the entry exists, and only
    // fall back to a local OS opener when this terminal really shares that disk.
    const files = this.app?.files;
    const host = files?.usable ? await files.stat(path) : { ok: false };
    const onLocalDisk = files?.usable !== true && this.app.localHost !== false && !this.app.api?.modern && existsSync(path);
    if (!host.ok && !onLocalDisk) { toast(`完整输出路径: ${path}`); return; }
    const cmd = process.platform === "win32" ? ["cmd", ["/c", "start", "", path]] : process.platform === "darwin" ? ["open", [path]] : ["xdg-open", [path]];
    const run = spawnSync(cmd[0], cmd[1], { detached: true, stdio: "ignore" });
    if (run.status === 0 || run.error == null) { toast(`已打开完整输出文件: ${path}`); return; }
    toast(`打开失败（${run.error?.message ?? run.status}）；可用 Ctrl+R 复制路径`);
  }

  /** Read the Host spill file into a scrollable in-TUI viewer. The truncation
   *  notice the TUI renders comes from the HOST's report, so its full text must
   *  be read through the Host too — a remote TUI has no such local file. */
  async #openSpillPreview(path) {
    const MAX = 256 * 1024, MAX_LINES = 500;
    let text = null;
    const files = this.app?.files;
    const host = files?.usable ? await files.readText(path, { offset: 1, limit: MAX_LINES + 1 }) : { ok: false };
    if (host.ok) {
      text = host.value?.text ?? "";
    } else if (files?.usable !== true && this.app.localHost !== false && !this.app.api?.modern) {
      // Legacy host: keep the old local read (same machine deployments).
      try { text = readFileSync(path, "utf8"); } catch (error) { this.app.toast(`读取完整输出失败: ${error.message}`); return; }
    } else if (host.missing) {
      this.app.toast(`读取完整输出失败: Host 上没有 ${basename(path)}`);
      return;
    } else {
      this.app.toast(`读取完整输出失败: ${host.error?.message ?? "Host 文件接口不可用"}`);
      return;
    }
    const truncated = text.length > MAX;
    if (truncated) text = text.slice(0, MAX);
    const rawLines = text.split("\n");
    const cut = rawLines.length > MAX_LINES;
    const width = Math.min(96, Math.max(40, this.app.screen.w - 6));
    const lines = rawLines.slice(0, MAX_LINES).map((ln) => truncate(ln, width - 6));
    if (truncated || cut) lines.push("…预览截断（完整内容见文件）");
    const h = Math.min(20, Math.max(8, Math.min(lines.length + 4, this.app.screen.h - 4)));
    const popup = new Popup({
      x: Math.max(0, Math.floor((this.app.screen.w - width) / 2)),
      y: Math.max(0, Math.floor((this.app.screen.h - h) / 2)),
      w: width, h,
      title: `完整输出 · ${path.split(/[\\/]/).pop()} · ↑↓/PgUp/PgDn 滚动 · Esc 关闭`,
      lines, scrollable: true, buttons: [],
      onAction: () => { this.app.overlay = null; this.app.focus(this); this.app.redraw(); },
    });
    this.app.overlay = popup;
    this.app.focus(popup);
    this.app.redraw();
  }

  #openSelectedContextMenu() {
    const item = this.blockItems[this.blockSel];
    if (!item) return false;
    const info = { nodeIdx: item.nodeIdx, blockIdx: item.blockIdx };
    const node = this.nodes[item.nodeIdx];
    const entries = [{ label: "复制消息", action: () => this.app.copyText(this.#selectedTranscriptText()) }];
    if (item.foldable) entries.push({ label: "展开 / 折叠", action: () => this.#toggleAt(info) });
    if (node?.id) entries.push({ label: "转跳轨迹", action: () => this.app.jumpToTrajectoryNode(item.nodeIdx) });
    entries.push({ label: "加载更早记录", action: () => this.loadOlder() });
    if (node?.lastSeq != null || node?.firstSeq != null) {
      // Web parity: branch the session from this message onward.
      const atSeq = node.lastSeq ?? node.firstSeq;
      entries.push({ label: "从此消息之后分叉", action: () => void this.app.forkSession({ sessionId: this.sessionId }, atSeq) });
    }
    if (node?.kind === "turn-max-tokens") {
      // Web parity: a cut-off turn suggests sending “继续” to resume.
      entries.push({ label: "草稿填入『继续』", action: () => {
        if (this.app.chat.input.value) { this.app.toast("输入框已有草稿，可自行追加『继续』"); return; }
        this.app.chat.input.setValue("继续");
        this.app.focus(this.app.chat.input);
        this.app.redraw();
      } });
    }
    // File mentions in tool args/results open directly in the workspace preview.
    const fileBlock = item.blockIdx != null ? node?.blocks?.[item.blockIdx] : null;
    const candidates = this.#pathCandidatesIn(fileBlock?.args, fileBlock?.result);
    const shown = new Set();
    for (const p of this.#existingPathsCached(candidates)) {
      shown.add(p);
      entries.push({ label: `文件预览: ${basename(p)}`, action: () => this.app.openWorkspaceFile(p) });
    }
    // Host spill recovery: the truncated tool output names its full file.
    const spillBlock = item.blockIdx != null ? node?.blocks?.[item.blockIdx] : null;
    const spill = spillPathFromText(spillBlock?.result ?? spillBlock?.text ?? node?.text ?? "");
    let spillShown = false;
    if (spill) {
      entries.push({ label: "打开完整输出文件", action: () => void this.#openSpillPath(spill) });
      entries.push({ label: "复制完整输出路径", action: () => this.app.copyText(spill) });
      // The entry itself lives on the HOST: only the Host can say it exists.
      const files = this.app?.files;
      spillShown = Boolean(files?.peekStat(spill)) || (files?.usable !== true && this.app.localHost !== false && !this.app.api?.modern && existsSync(spill));
      if (spillShown) entries.push({ label: "TUI 内预览完整输出", action: () => void this.#openSpillPreview(spill) });
    }
    this.app.openMenu(entries, { x: this.view.x + 2, y: this.view.y + Math.max(0, item.headerLine - this.view.scrollY) });
    const menu = this.app.menu;
    if (menu && (candidates.length > shown.size || (spill && !spillShown))) {
      void this.#fillMenuPaths(menu, candidates, shown, spill && !spillShown ? spill : null);
    }
    return true;
  }

  /** Blank session: logo + brand/version rows + a bottom mode hint. The 4-mode
   *  inline list is gone: mode selection lives in the F9 picker buffer, which
   *  also supports custom presets (web parity: self-made modes encouraged). */
  #renderWelcome(screen) {
    const x = this.view.x;
    const cx = x + Math.max(0, Math.floor((this.view.w - 40) / 2));
    const h = this.view.h, top = this.view.y + 1;
    this.welcomeActions = [];
    // 40x19 half-block logo, per mode: preset (bundled), custom (JSON file)
    // or none (title only). Centered on the 40-col block.
    this.welcomeVersionRows = [];
    // the logo only fits when the view is tall enough for its own grid;
    // otherwise the welcome falls back to the plain text brand lines.
    const needRows = this.app.logoMode === "none" ? 0
      : this.app.logoStyle === "ascii" && this.app.logoMode !== "custom" ? ASCII_LOGO_ROWS
      : this.app.logoMode === "custom" ? (this.app.logoData?.grid?.length ?? LOGO_ROWS)
      : (this.app.logoStyle === "ascii" ? ASCII_LOGO_ROWS : LOGO_ROWS);
    const logoH = this.view.w >= 62 && h >= needRows + 6 ? this.#renderWelcomeLogo(screen, cx, top) : 0;
    const logoDrawn = logoH > 0;
    // Brand lines: TUI-drawn half-block wordmarks (like the splash), each with
    // its clickable version/update row on the right; the diagonal shimmer
    // sweeps across every ~4s. Falls back to spaced text on short/narrow views.
    const brandY = top + (logoDrawn ? logoH + 1 : 0);
    const dsh = this.app.dshVersion && this.app.dshVersion !== 'unknown'
      ? `${this.app.dshSource ?? 'Host'} v${this.app.dshVersion}` : '版本未知';
    const tui = TUI_VERSION === 'unknown' ? '版本未知' : `v${TUI_VERSION}`;
     // Keep the brand wordmarks stable when a development version string grows;
     // the right-side version row truncates independently instead of forcing a
     // visual downgrade to the spaced fallback.
     const useWordmarks = h >= (logoH > 0 ? logoH + 13 : 32) && this.view.w >= 62;
    if (useWordmarks) {
       // The band traverses the actual centered wordmark span, including the
       // trailing I even when the sidebar consumes part of the terminal width.
       const bandX = this.app.brandShimmer >= 0
         ? (x + Math.floor((this.view.w - 58) / 2) + 8 + this.app.brandShimmer * 50)
         : null;
      const glow = lerpColor(T.HEADING, 0xffffff, 0.18);
      const w1Y = brandY;
       // Center the wordmark itself. Version labels live on the following row;
       // constraining the logo by their width made long dev versions shift the
       // final I off the shimmer's visible sweep.
       const wordX = (width) => x + Math.max(0, Math.floor((this.view.w - width) / 2));
      drawHalfBlockWordmark(screen, wordX(47, dsh), w1Y, "DEEPSEEK", glow, bandX, T.BG);
      this.#putVersionRight(screen, w1Y + 1, "dsh", dsh, T.HEADING, true);
      const w2Y = w1Y + 4;
      const glide = T.FAINT; // dark enough for the white glint to pop
      drawHalfBlockWordmark(screen, wordX(58, tui), w2Y, "DSH NEOTUI", glide, bandX, T.BG);
      this.#putVersionRight(screen, w2Y + 1, "tui", tui, T.FAINT, false);
      // Update/check notices live at the bottom (only when not latest).
      this.#putUpdateHints(screen, top, h);
    } else {
      const versionLine = (name, version, key, fg, bold, yy) => {
        const spaced = [...name].join(" ");
        const text = strWidth(spaced) + 2 + strWidth(version) <= this.view.w ? `${spaced}  ${version}`
          : strWidth(name) + 2 + strWidth(version) <= this.view.w ? `${name}  ${version}` : truncate(version, this.view.w);
        const tx = x + Math.max(0, Math.floor((this.view.w - strWidth(text)) / 2));
        if (yy < top + h) screen.text(tx, yy, text, { fg, attrs: bold ? 1 : 0 });
        this.welcomeVersionRows[yy] = { key, x1: tx, x2: tx + strWidth(text) - 1 };
      };
      versionLine("DEEPSEEK HARNESS", dsh, "dsh", T.HEADING, true, brandY);
      versionLine("DSH NEOTUI", tui, "tui", T.FAINT, false, brandY + 1);
      this.#putUpdateHints(screen, top, h);
    }
    if (this.app.currentSession == null || h < 4) return;
    const preset = this.app.sessions.find(s => s.sessionId === this.app.currentSession)?.agentPreset;
    const kb = keyBindings();
    const normal = this.app.focused === this;
    const leader = loadTuiConfig().leaderKey;
    const help = ['Shift+/', 'Shift+?'].includes(kb.help.key) ? '?' : kb.help.key;
    // Keep each shortcut with its label. Click targets follow the actual cells.
    const row = (y, parts, fg) => {
      while (parts.length > 1 && strWidth(parts.map(([t]) => t).join(' · ')) > this.view.w) parts.pop();
      const text = truncate(parts.map(([t]) => t).join(' · '), this.view.w);
      let left = x + Math.max(0, Math.floor((this.view.w - strWidth(text)) / 2));
      screen.text(left, y, text, { fg, attrs: fg === T.WARN ? 1 : 0 });
      for (const [label, action] of parts) {
        const right = Math.min(x + this.view.w, left + strWidth(label));
        if (action) this.welcomeActions.push({ y, left, right, action });
        left = right + 3;
      }
    };
    const actions = [[`模式: ${preset ? modeName(preset) : '未指定'}`, 'mode']];
    if (normal) actions.push([`${kb.modePicker.key} 切换`, 'mode'], [`${kb.logoPicker.key} Logo`, 'logo']);
    row(top + h - 2, actions, T.WARN);
    if (h < 6) return;
    const guide = this.app.focused === this.input ? ['Enter 发送', 'Ctrl+J 换行', this.input.cmdOpen ? 'Esc 关闭候选' : 'Esc 返回正文']
      : this.app.focused === this.app.sidebar ? ['Tab 切换窗口', 'Enter 打开会话', `${help} 帮助`]
      : [`${kb.insert.key} 输入`, `${!leader || leader === ' ' ? 'Space' : leader} 导航`, ': 命令', `${help} 帮助`];
    row(top + h - 1, guide.map(t => [t]), T.DIM);
  }

  /** The welcome mascot for the current logo mode/style. Pixel style renders
   *  40x19 2x2 quadrant blocks (80x38 effective); ascii style renders the
   *  52x24 character grid (aspect-true for 1:2 terminal cells). Returns the
   *  drawn height in rows (0 = not drawn). */
  #renderWelcomeLogo(screen, cx, top) {
    if (this.app.logoMode === "none") return 0;
    const hr = this.view.y + this.view.h;
    if (this.app.logoStyle === "ascii" && this.app.logoMode !== "custom") {
      for (let r = 0; r < ASCII_LOGO_ROWS && top + r < hr; r++) {
        for (let c = 0; c < ASCII_LOGO_COLS; c++) {
          const i = (r * ASCII_LOGO_COLS + c) * 4;
          // empty cell = ramp 0 AND color 0; ramp 0 with a color = the '.' glyph
          const ci = parseInt(ASCII_LOGO_GRID.slice(i, i + 2), 16);
          const pi = parseInt(ASCII_LOGO_GRID.slice(i + 2, i + 4), 16);
          if (ci === 0 && pi === 0) continue;
          screen.put(cx - Math.floor((ASCII_LOGO_COLS - LOGO_COLS) / 2) + c, top + r,
            ASCII_LOGO_RAMP[ci], { fg: pi ? parseInt(ASCII_LOGO_PALETTE[pi - 1], 16) : T.FAINT, attrs: 1 });
        }
      }
      return ASCII_LOGO_ROWS;
    }
    const custom = this.app.logoMode === "custom";
    let pal, grid, quadrant = !custom;
    if (custom) {
      if (!this.app.logoData) {
        if (this.app.logoPath) {
          try { this.app.logoData = this.app.loadCustomLogo(this.app.logoPath); }
          catch { this.app.logoData = null; } // invalid file → title-only
        }
        if (!this.app.logoData) return false;
      }
      pal = this.app.logoData.palette; grid = this.app.logoData.grid;
      quadrant = this.app.logoData.quadrant !== false;
    } else {
      pal = LOGO_PALETTE; grid = LOGO_GRID;
    }
    // mask → glyph: bits tl/tr/bl/br (quadrant blocks render width 1).
    const GL = [" ", "▘", "▝", "▀", "▖", "▌", "▞", "▛", "▗", "▚", "▐", "▜", "▄", "▙", "▟", "█"];
    const rows = custom ? grid.length : LOGO_ROWS;
    const cols = custom ? (grid[0]?.length ?? LOGO_COLS) : LOGO_COLS;
    for (let r = 0; r < rows && top + r < hr; r++) {
      for (let c = 0; c < cols; c++) {
        let kind, mask, fi, bi;
        if (quadrant) {
          const cell = custom ? grid[r]?.[c] : null;
          if (cell) { kind = cell.length === 4 ? cell[0] : 0; mask = cell.length === 4 ? cell[1] : cell[0]; fi = cell.length === 4 ? cell[2] : cell[1]; bi = cell.length === 4 ? cell[3] : cell[2]; }
          else {
            // each cell = 4 bytes (type,mask,fg,bg) = 8 hex chars; type 0 =
            // quadrant (low nibble character quads, high nibble 2nd-color
            // quads), type 1 = braille (mouth region, 2x4 dots)
            const i = (r * LOGO_COLS + c) * 8;
            kind = parseInt(grid.slice(i, i + 2), 16);
            mask = parseInt(grid.slice(i + 2, i + 4), 16);
            fi = parseInt(grid.slice(i + 4, i + 6), 16);
            bi = parseInt(grid.slice(i + 6, i + 8), 16);
          }
          if (kind === 0 && mask === 0 && fi === 0 && bi === 0) continue;
          const fgc = fi ? (custom ? pal[fi] : parseInt(pal[fi - 1], 16)) : null;
          const bgc = bi ? (custom ? pal[bi] : parseInt(pal[bi - 1], 16)) : null;
          if (kind === 1) {
            // braille mouth cell: 8 dots (2 cols x 4 rows), fg/bg pair
            screen.put(cx + c, top + r, String.fromCharCode(0x2800 | (mask & 0xff)),
              { fg: fgc ?? T.BG, bg: bgc ?? T.BG });
            continue;
          }
          if (kind === 2) {
            // half-block: one cell = one full-width pixel pair (top/bottom)
            screen.put(cx + c, top + r, "▀", { fg: fgc ?? T.BG, bg: bgc ?? T.BG });
            continue;
          }
          const fm = mask & 0x0f, cm = (mask >> 4) & 0x0f;
          if (fm === 0) continue;
          if (fm === 0x0f && bgc != null) {
            // full cell: second-color quads render as glyph bg → true 2×2.
            const glyph = GL[(~cm) & 0x0f];
            screen.put(cx + c, top + r, glyph, { fg: fgc ?? T.BG, bg: bgc });
          } else {
            // partial: character quads in fg over the transparent background.
            screen.put(cx + c, top + r, GL[fm], { fg: fgc ?? T.BG, bg: T.BG });
          }
        } else {
          const cell = custom ? grid[r][c] : null;
          let topIdx, botIdx;
          if (cell) { topIdx = cell[0]; botIdx = cell[1]; }
          else {
            const i = (r * LOGO_COLS + c) * 4;
            topIdx = parseInt(grid.slice(i, i + 2), 16);
            botIdx = parseInt(grid.slice(i + 2, i + 4), 16);
          }
          const emptyT = custom ? topIdx < 0 : topIdx === 0;
          const emptyB = custom ? botIdx < 0 : botIdx === 0;
          if (emptyT && emptyB) continue;
          const pal32 = (pi) => (custom ? pal[pi] : parseInt(pal[pi], 16));
          const tcol = emptyT ? null : pal32(custom ? topIdx : topIdx - 1);
          const bcol = emptyB ? null : pal32(custom ? botIdx : botIdx - 1);
          const fgc = tcol ?? bcol ?? T.BG;
          const bgc = bcol ?? T.BG;
          screen.put(cx + c, top + r, tcol != null ? "▀" : "▄", { fg: fgc, bg: bgc });
        }
      }
    }
    return LOGO_ROWS;
  }

  /** Bottom update notices: only shown when a product has a pending update
   *  (or a failed/ongoing check) — "已是最新" stays quiet. Clickable. */
  #putUpdateHints(screen, top, h) {
    this.welcomeUpdateRows = [];
    const names = { dsh: this.app.dshLabel, tui: "dsh-neotui" };
    const parts = [];
    for (const key of ["dsh", "tui"]) {
      const check = this.app.versionChecks?.[key];
      if (!check) continue;
      if (check.state === "update") parts.push({ key, text: `${names[key]} 可更新 ${check.latest}` });
      else if (check.state === "error") parts.push({ key, text: `${names[key]} 检查失败（点击重试）` });
      else if (check.state === "checking") parts.push({ key, text: `${names[key]} 检查中…` });
    }
    if (!parts.length) return;
    const row = top + h - 3;
    this.welcomeUpdateRow = row;
    const full = parts.map((p) => p.text).join(" · ");
    const tx = this.view.x + Math.max(0, Math.floor((this.view.w - strWidth(full)) / 2));
    let at = tx;
    for (const p of parts) {
      if (row < top + h) screen.text(at, row, p.text, { fg: T.WARN, attrs: 1 });
      this.welcomeUpdateRows.push({ key: p.key, x1: at, x2: at + strWidth(p.text) - 1 });
      at += strWidth(p.text) + 3;
    }
  }

  /** Right-aligned version row for the wordmark brand lines (clickable check;
   *  update notices themselves live at the bottom of the welcome). */
  #putVersionRight(screen, y, key, text, fg, bold) {
    const tx = this.view.x + Math.max(0, this.view.w - strWidth(text) - 2);
    if (y < this.view.y + this.view.h) screen.text(tx, y, text, { fg, attrs: bold ? 1 : 0 });
    this.welcomeVersionRows[y] = { key, x1: tx, x2: tx + strWidth(text) - 1 };
  }

  render(screen) {
    // Blank session: show the welcome + mode prompt instead of empty chat.
    const isBlank = this.app.sessions.find((s) => s.sessionId === this.sessionId)?.blank ?? false;
    if (!this.input.value) {
      const kb = keyBindings();
      const editing = this.app.focused === this.input;
      this.input.placeholder = !editing ? `按 ${kb.insert.key} 或点击这里输入消息`
        : isBlank && !this.nodes.length ? `输入消息…  ${kb.expandInput.key} 展开 · ↑/↓ 历史 · Tab 补全`
        : `输入消息…  Enter 发送 · Ctrl+J 换行 · ${kb.expandInput.key} 展开 · ↑/↓ 历史 · Tab 补全`;
    }
    if (this.nodes.length === 0 && isBlank) {
      this.#renderWelcome(screen);
      this.#renderAttachments(screen);
      this.input.render(screen);
      this.#renderCmdBar(screen);
      return;
    }
    this.welcomeActions = this.welcomeVersionRows = this.welcomeUpdateRows = null;
    // per-block card backgrounds (pi-style): fill each block's rows with its bg
    if (this.cardRanges.length) {
      const y0 = this.view.y;
      const top = this.view.scrollY;
      const bottom = this.view.scrollY + this.view.h - 1;
      for (const [a, b, bg] of this.cardRanges) {
        const va = Math.max(a, top);
        const vb = Math.min(b, bottom);
        if (vb >= va) {
          screen.fillRect(this.view.x, y0 + (va - top), this.view.x + this.view.w - 2, y0 + (vb - top), " ", { bg });
        }
      }
    }
    // A focused atomic code box advertises its keyboard action. The source
    // line is restored immediately so cache/render data stays immutable.
    const selectedBlock = this.app.focused === this ? this.blockItems[this.blockSel] : null;
    let savedCodeLine = null;
    let codeCaretCol = null;
    if (selectedBlock?.kind === "code" && this.cursorMode === "normal") {
      savedCodeLine = this.lines[selectedBlock.headerLine];
      // Width-neutral swap: [按y复制] replaces [复制] padded to the exact
      // reserved field, so the right corner/border never shifts.
      this.lines[selectedBlock.headerLine] = savedCodeLine.map((seg) => seg.copyCode ? { ...seg, t: pad("[按y复制]", strWidth(seg.t ?? "")), fg: T.SELFG, bg: T.ACCENT } : seg);
      let col = 0;
      for (const seg of this.lines[selectedBlock.headerLine]) { col += strWidth(seg.t ?? ""); if (seg.copyCode) { codeCaretCol = col; break; } }
    }
    this.view.render(screen);
    if (savedCodeLine) this.lines[selectedBlock.headerLine] = savedCodeLine;
    // Block mode has a two-cell gutter marker; cursor modes draw a one-cell
    // caret to the right of the current grapheme/code atom.
    if (this.app.focused === this && selectedBlock) {
      if (this.cursorMode === "block") {
        const row = selectedBlock.headerLine - this.view.scrollY;
        if (row >= 0 && row < this.view.h) screen.text(this.view.x, this.view.y + row, "=>", { fg: T.SELFG, bg: T.ACCENT, attrs: 1 });
      } else {
        const caretLine = selectedBlock.kind === "code" && this.cursorMode === "normal" ? selectedBlock.headerLine : this.cursor.line;
        const row = caretLine - this.view.scrollY;
        if (row >= 0 && row < this.view.h) {
          const stops = this.#cursorStops(caretLine);
          const stop = stops[this.#cursorStopIndex(stops)];
          const codeCol = selectedBlock.kind === "code" ? Math.min(this.view.w - 2, codeCaretCol ?? 0) : this.cursor.col + (stop?.width ?? 1);
          screen.put(this.view.x + Math.max(0, Math.min(this.view.w - 2, codeCol)), this.view.y + row, "|", { fg: T.SELFG, bg: T.ACCENT, attrs: 1 });
        }
      }
    }
    this.#renderDiving(screen);
    if (this.selStart !== null && this.selEnd !== null) {
      const y0 = Math.max(this.view.scrollY, this.selStart);
      const y1 = Math.min(this.view.scrollY + this.view.h - 1, this.selEnd);
      if (y1 >= y0) {
        for (let line = y0; line <= y1; line++) {
          let x0 = this.view.x, x1 = this.view.x + this.view.w - 2;
          if (this.selAnchor && this.selFocus) {
            const a = this.selAnchor, b = this.selFocus;
            const first = a.line < b.line || (a.line === b.line && a.col <= b.col) ? a : b;
            const last = first === a ? b : a;
            if (line === first.line) x0 = this.view.x + first.col;
            if (line === last.line) x1 = this.view.x + Math.max(last.col, line === first.line ? first.col : 0);
          }
          screen.invertRect(x0, this.view.y + (line - this.view.scrollY), x1, this.view.y + (line - this.view.scrollY));
        }
      }
    }
    this.#renderTodos(screen);
    this.#renderAttachments(screen);
    this.input.render(screen);
    this.#renderCmdBar(screen);
  }

  #renderAttachments(screen) {
    if (!this.attachments.length) return;
    const text = this.attachments.map(a => `${a.pending ? `↑${a.percent ?? '…'}%` : a.binary ? '不可发送' : a.mediaType ? '󰋩' : '󰈔'} ${a.name}`).join('  ·  ');
    const y = Math.max(this.view.y, this.input.y - 1);
    screen.fillRect(this.x, y, this.x + this.w - 1, y, " ", { bg: T.BG2 });
    screen.text(this.x + 1, y, truncate(text, Math.max(1, this.w - 25)), { fg: T.PURPLE, bg: T.BG2, bold: true });
    screen.text(Math.max(this.x + 1, this.x + this.w - 22), y, "Ctrl+O 附件管理器", { fg: K.FAINT, bg: T.BG2 });
  }

  /** / command candidate bar above the input (↑/↓ cycle, Tab completes);
   *  also shows file-path completion candidates. */
  #renderCmdBar(screen) {
    const inp = this.input;
    this.commandMenu = null;
    if (!inp.cmdOpen && inp.fileCands.length === 0 && inp.atCands.length === 0) return;
    if (inp.cmdOpen && inp.cmds.length > 0) { this.#renderCmdBarCommands(screen); return; }
    // file completion hint line
    const n = 1;
    const w = Math.min(this.view.w, 44);
    const y0 = Math.max(this.view.y, inp.y - n - 1);
    screen.fillRect(this.x, y0, this.x + w - 1, y0 + n - 1, " ", { bg: T.BG2 });
    const cands = inp.atCands.length ? inp.atCands : inp.fileCands;
    const shown = cands.slice(0, 6).map((n) => n.startsWith("@") ? n : n).join("  ");
    screen.text(this.x + 1, y0, `▸ ${truncate(shown, w - 3)}`, { fg: T.SELFG, bg: T.BG2 });
    return;
  }

  #renderCmdBarCommands(screen) {
    const inp = this.input;
    if (!inp.cmdOpen || inp.cmds.length === 0) return;
    const n = Math.min(inp.cmds.length, 6, inp.y - this.view.y - 1);
    const w = Math.min(this.view.w, 58);
    if (n < 1 || w < 5) return;
    const y0 = inp.y - n - 1;
    const first = Math.max(0, inp.cmdIdx - n + 1);
    this.commandMenu = { first, y0, w, n, cmds: inp.cmds };
    screen.fillRect(this.x, y0, this.x + w - 1, y0 + n - 1, " ", { bg: T.BG2 });
    for (let i = 0; i < n; i++) {
      const c = inp.cmds[first + i];
      const sel = first + i === inp.cmdIdx;
      const bg = sel ? T.MENUSEL : T.BG2;
      if (sel) screen.fillRect(this.x, y0 + i, this.x + w - 1, y0 + i, ' ', { bg });
      screen.text(this.x + 1, y0 + i, truncate(`${sel ? "▸" : " "} ${c.name}`, w - 2), { fg: sel ? T.SELFG : T.TXT, bg, attrs: sel ? 1 : 0 });
      // Host commands carry an input hint (web ghost-hint parity): shown in the
      // bar so the argument shape is visible before Tab completes the name.
      const col = strWidth(c.name) + 4;
      if (col < w - 1) screen.text(this.x + col, y0 + i, truncate(`${c.hint ? c.hint + " · " : ""}${c.desc ?? ""}`, w - col - 1), { fg: sel ? T.SELFG : c.hint ? T.ACCENT : T.DIM, bg });
    }
  }

  #renderDiving(screen) {
    const node = this.divingNode();
    if (!node) return;
    const elapsed = Math.max(0, (node.endedAt ?? Date.now()) - node.startedAt);
    const text = node.streaming ? ` ◷ Deep diving · 已经进行 ${fmtDuration(elapsed)}` : node.incomplete ? " ◷ Deep diving · 上一回合计时已恢复" : ` ◷ Deep diving · 总耗时 ${fmtDuration(elapsed)}`;
    const y = this.view.y + this.view.h;
    screen.fillRect(this.x, y, this.x + this.w - 1, y, " ", { bg: T.BG2 });
    screen.text(this.x, y, truncate(text, this.w), { fg: node.streaming ? T.WARN : T.DIM, bg: T.BG2, bold: node.streaming });
  }

  /** Collapsible todo block between the view and the input (Shift+T toggles). */
  #renderTodos(screen) {
    const th = this.todoHeight();
    if (th === 0) return;
    const todos = this.app.todos ?? [];
    const subagent = this.app.projections.subagent;
    const y = this.input.y - th - 1;
    screen.fillRect(this.x, y, this.x + this.w - 1, y + th - 1, " ", { bg: T.STATUSBG });
    let row = y;
    if (subagent) {
      const timing = this.app.projections.subagentTiming;
      const ms = (timing?.settledMs ?? 0) + (timing?.active ? Math.max(0, Date.now() - timing.active.since) : 0);
      screen.text(this.x, row++, ` ◇ 子代理 · ${subagent.label ?? subagent.mode}${ms ? ` · ${fmtDuration(ms)}` : ""}`, { fg: T.PURPLE, bg: T.STATUSBG, bold: true });
    }
    if (!todos.length) return;
    const done = todos.filter((t) => t.status === "completed").length;
    const active = todos.filter((t) => t.status === "in_progress").length;
    const progress = todos.length ? ` · ${done}/${todos.length} 完成${active ? ` · ${active} 进行中` : ""}` : "";
    const title = ` ${this.todosVisible ? "▾" : "▸"} TASKS${progress} · Shift+T ${this.todosVisible ? "最小化" : "展开"} `;
    const inner = Math.max(2, this.w - 2); // identical geometry to markdown code boxes
    const header = truncate(title, inner - 2);
    const left = Math.max(1, inner - strWidth(header) - 1);
    screen.fillRect(this.x, row, this.x + this.w - 1, y + th - 1, " ", { bg: T.PANEL });
    // Place borders at absolute cells (rather than one mixed-width string).
    // This is the framebuffer equivalent of the code-block segmented rows and
    // prevents a wide title glyph from shifting or swallowing the right edge.
    screen.hline(this.x, this.x + this.w - 1, row, "─", { fg: T.BORDER2, bg: T.PANEL });
    screen.put(this.x, row, "┌", { fg: T.BORDER2, bg: T.PANEL });
    screen.text(this.x + 1 + left, row, header, { fg: T.ACCENT, bg: T.PANEL, bold: true });
    screen.put(this.x + this.w - 1, row, "┐", { fg: T.BORDER2, bg: T.PANEL });
    if (!this.todosVisible) {
      screen.hline(this.x, this.x + this.w - 1, row + 1, "─", { fg: T.BORDER2, bg: T.PANEL });
      screen.put(this.x, row + 1, "└", { fg: T.BORDER2, bg: T.PANEL }); screen.put(this.x + this.w - 1, row + 1, "┘", { fg: T.BORDER2, bg: T.PANEL });
      return;
    }
    row++;
    const bottom = y + th - 1;
    for (let i = 0; i < bottom - row; i++) {
      const t = todos[i];
      const body = t ? `${t.status === "completed" ? "✓" : t.status === "in_progress" ? "◉" : "○"} ${t.content ?? String(t)}` : "";
      const shown = truncate(body, Math.max(1, inner - 2));
      const color = t?.status === "completed" ? T.FAINT : t?.status === "in_progress" ? T.WARN : T.DIM;
      screen.put(this.x, row + i, "│", { fg: T.BORDER2, bg: T.PANEL });
      screen.text(this.x + 2, row + i, shown, { fg: color, bg: T.PANEL, bold: t?.status === "in_progress" });
      screen.put(this.x + this.w - 1, row + i, "│", { fg: T.BORDER2, bg: T.PANEL });
    }
    screen.hline(this.x, this.x + this.w - 1, bottom, "─", { fg: T.BORDER2, bg: T.PANEL });
    screen.put(this.x, bottom, "└", { fg: T.BORDER2, bg: T.PANEL }); screen.put(this.x + this.w - 1, bottom, "┘", { fg: T.BORDER2, bg: T.PANEL });
  }

  onMouse(ev) {
    const menu = this.commandMenu;
    if (menu && this.input.cmdOpen && menu.cmds === this.input.cmds && ev.x >= this.x && ev.x < this.x + menu.w && ev.y >= menu.y0 && ev.y < menu.y0 + menu.n) {
      // Match Tab: complete the command, never submit from a pointer event.
      if (ev.kind === 'press' && ev.button === 0) {
        this.input.cmdIdx = menu.first + ev.y - menu.y0;
        this.input.onKey({ type: 'key', name: 'tab' });
      } else if (ev.kind === 'wheel-up' || ev.kind === 'wheel-down') {
        this.input.onKey({ type: 'key', name: ev.kind === 'wheel-up' ? 'up' : 'down' });
      }
      return true;
    }
    if (this.input.inside(ev.x, ev.y)) {
      // INSERT mode is keyboard-only; only position the cursor if already there.
      if (this.app.focused === this.input) return this.input.onMouse(ev);
      return true;
    }
    if (this.view.inside(ev.x, ev.y)) {
      // clicks act, but never exit INSERT mode — Esc is the only way out
      if (this.app.focused !== this.app.chat?.input) this.app.focus(this);
      // Welcome-screen clicks: version rows check updates; the mode hint opens
      // the custom-mode-friendly picker buffer.
      if (this.nodes.length === 0 && ev.kind === "press" && ev.button === 0) {
        const versionHit = this.welcomeVersionRows?.[ev.y];
        if (versionHit && ev.x >= versionHit.x1 && ev.x <= versionHit.x2) { this.app.checkUpdates(versionHit.key, true); return true; }
        const updateHit = this.welcomeUpdateRows?.find((r) => ev.y === this.welcomeUpdateRow && ev.x >= r.x1 && ev.x <= r.x2);
        if (updateHit) { this.app.checkUpdates(updateHit.key, true); return true; }
        const hit = this.welcomeActions?.find(r => ev.y === r.y && ev.x >= r.left && ev.x < r.right);
        if (hit) {
          if (hit.action === 'logo') this.app.showLogoPicker();
          else this.app.showModePicker();
          return true;
        }
      }
      if (ev.kind === "wheel-up" && this.view.scrollY <= 3 && this.hasMore) { void this.loadOlder(); return true; }
      if (ev.kind === "press" && ev.button === 0) {
        this.pressY = ev.y - this.view.y + this.view.scrollY;
        // LOCK the hit identity at press time: the stream keeps growing
        // between press and release, so resolving the block at release would
        // toggle a block a few lines away from the one the user saw.
        this.pressInfo = this.lineMap?.[this.pressY] ?? null;
        this.pressX = ev.x;
        this.selAnchor = { line: this.pressY, col: Math.max(0, ev.x - this.view.x) };
        this.selFocus = null;
        this.pressCtx = this.pressInfo ? this.#anchorCtx(this.pressInfo, this.pressY, ev.x) : null;
        if (process.env.DSH_TUI_DEBUG_CLICK) {
          this.#clickLog(`press screenY=${ev.y} screenX=${ev.x} lineIdx=${this.pressY} scrollY=${this.view.scrollY} viewY=${this.view.y} viewH=${this.view.h} assumedH=${this.app.screen?.h} assumedW=${this.app.screen?.w} ttyRows=${process.stdout.rows} ttyCols=${process.stdout.columns} inputY=${this.input.y} inputH=${this.input.h} todoH=${this.todoHeight()} footerH=${this.app.footerHeight?.() ?? "?"}`);
        }
        return true;
      }
      if (ev.kind === "drag" && ev.button === 0 && this.pressY !== null) {
        const y = ev.y - this.view.y + this.view.scrollY;
        if (Math.abs(y - this.pressY) >= 1 || Math.abs(ev.x - (this.pressX ?? ev.x)) >= 1) {
          // Selection remains line-oriented, but horizontal motion on one line
          // must still enter selection mode instead of toggling that block.
          this.selStart = Math.min(this.pressY, y);
          this.selEnd = Math.max(this.pressY, y);
          this.selFocus = { line: y, col: Math.max(0, Math.min(this.view.w - 2, ev.x - this.view.x)) };
          this.app.redraw();
        }
        return true;
      }
      if (ev.kind === "release" && ev.button === 0 && this.pressY !== null) {
        const wasPress = this.pressY;
        this.pressY = null;
        if (this.selStart !== null && this.selEnd !== null) {
          this.pressInfo = null; this.pressCtx = null;
          const rows = this.selEnd - this.selStart + 1;
          let text;
          if (this.selAnchor && this.selFocus) {
            const a = this.selAnchor, b = this.selFocus;
            const first = a.line < b.line || (a.line === b.line && a.col <= b.col) ? a : b;
            const last = first === a ? b : a;
            const cut = (s, from, to) => { let out = "", col = 0; for (const g of graphemes(s)) { const next = col + graphemeWidth(g); if (next > from && col <= to) out += g; col = next; } return out; };
            text = this.lines.slice(first.line, last.line + 1).map((l, i, all) => { const s = l.map((g) => g.t).join(""); return cut(s, i === 0 ? first.col : 0, i === all.length - 1 ? last.col : Infinity); }).join("\n");
          } else text = this.lines.slice(this.selStart, this.selEnd + 1).map((l) => l.map((g) => g.t).join("")).join("\n");
          this.selStart = this.selEnd = null; this.selAnchor = this.selFocus = null;
          this.app.copyText(text);
          this.app.toast(`已复制 ${rows} 行`);
          return true;
        }
        this.selStart = this.selEnd = null; this.selAnchor = this.selFocus = null;
        this.#toggleAt(this.pressInfo, this.pressCtx);
        this.pressInfo = null;
        this.pressCtx = null;
        return true;
      }
      if (ev.kind === "press" && ev.button === 2) {
        // map against the frame the user saw — no flush (see #clickLine)
        const y = ev.y - this.view.y + this.view.scrollY;
        const info = this.lineMap?.[y];
        if (info) {
          const node = this.nodes[info.nodeIdx];
          const items = [
            { label: "复制消息", action: () => this.app.copyNode(info.nodeIdx) },
          ];
          const clickedBlock = node?.kind === "assistant" && info.blockIdx !== null ? node.blocks[info.blockIdx] : null;
          if (clickedBlock?.kind !== "text") {
            items.push({ label: "展开 / 折叠", action: () => this.#toggleAt(info) });
          }
          if (node?.id) {
            items.push({ label: "转跳轨迹", action: () => this.app.jumpToTrajectoryNode(info.nodeIdx) });
          }
          if (node?.kind === "assistant" && node.id) {
            const fb = this.app.feedbackMap.get(node.id);
            const cur = fb?.rating === "positive" ? " ✓已好评" : fb?.rating === "negative" ? " ✓已差评" : "";
            items.push({ label: "👍 好评" + cur, action: () => this.app.feedback(node.id, "positive") });
            items.push({ label: "👎 差评" + cur, action: () => this.app.feedback(node.id, "negative") });
            if (fb) items.push({ label: "删除反馈", action: () => this.app.deleteFeedback(node.id) });
          }
          items.push({ label: "加载更早记录", action: () => this.loadOlder() });
          this.app.openMenu(items, ev);
        }
        return true;
      }
      return this.view.onMouse(ev);
    }
    return false;
  }

  /** Match one event against the editable transcript bindings. Two-press
   *  chords arm `bindingPending`; any other key disarms it. */
  #matchChatBinding(ev) {
    if (ev.type !== "key" || this.app.focused !== this) { this.bindingPending = null; return null; }
    const bindings = keyBindings();
    for (const id of CHAT_BINDING_ORDER) {
      const spec = bindings[id];
      if (!spec || spec.mode === "insert") continue;
      const pending = this.bindingPending?.id === id ? this.bindingPending : null;
      const hit = matchKeyBinding(ev, spec, pending);
      if (hit?.kind === "pending") {
        this.bindingPending = { id, slot: hit.slot, part: hit.part };
        this.app.toast("再按一次完成组合键");
        return null;
      }
      if (hit?.kind === "full") { this.bindingPending = null; return { id }; }
    }
    this.bindingPending = null;
    return null;
  }

  onKey(ev) {
    if (ev.type === "text" || ev.type === "paste") {
      // In cursor/Visual modes text is never inserted into the transcript or
      // silently redirected to INSERT. Only explicit i enters the input editor.
      if (this.cursorMode !== "block") return true;
      this.app.focus(this.input);
      this.input.insert(ev.text);
      return true;
    }
    if (ev.type !== "key") return false;
    if (this.app.focused === this.input) return false;
    if (ev.ctrl && ev.name === 'char' && ['u','d'].includes(ev.key)) {
      this.view.scroll(Math.max(1,Math.floor(this.view.h/2))*(ev.key === 'u'?-1:1)); this.app.redraw(); return true;
    }
    if (ev.ctrl && (ev.name === "up" || ev.name === "down")) { this.view.scroll(ev.name === "up" ? -3 : 3); this.app.redraw(); return true; }
    if (ev.name === "up" || ev.name === "down") return this.#moveBlock(ev.name === "up" ? -1 : 1);
    if (ev.name === "pgup") { if (this.view.scrollY <= this.view.h) { void this.loadOlder(); return true; } return this.view.scroll(-this.view.h); }
    if (ev.name === "pgdn") return this.view.scroll(this.view.h);
    // Editable transcript bindings (two slots each): think/tools/insert/
    // top/bottom/prevQuestion/nextQuestion/sessionFilter.
    const chatHit = this.#matchChatBinding(ev);
    if (chatHit?.id === "top") {
      this.blockSel = 0; const item = this.blockItems[0]; if (item) { this.cursor = { line: item.headerLine, col: 0 }; this.#scrollToTranscriptLine(item.headerLine); } return true;
    }
    if (chatHit?.id === "bottom") {
      if (this.blockItems.length === 0) return true;
      // Vim G: the newest block gets the cursor, and its header lands at the
      // bottom of the viewport so the arrow is always visible with the tail.
      this.blockSel = this.blockItems.length - 1;
      const item = this.blockItems[this.blockSel];
      this.cursor = { line: item.headerLine, col: 0 };
      this.view.follow = false; this.view.anchorLock = null;
      this.view.scrollY = Math.max(0, Math.min(this.view.maxScroll(), item.headerLine - Math.max(1, this.view.h - 2)));
      this.app.redraw(); return true;
    }
    if (chatHit?.id === "prevQuestion" || chatHit?.id === "nextQuestion") return this.#jumpQuestion(chatHit.id === "prevQuestion" ? -1 : 1);
    if (chatHit?.id === "insert") { this.app.focus(this.input); return true; }
    if (chatHit?.id === "sessionFilter") { this.app.startSearch(); return true; }
    if (chatHit?.id === "think" && this.cursorMode === "block") {
      this.thinkMode = this.thinkMode === "collapsed" ? "expanded" : "collapsed";
      this.expanded.clear();
      this.collapsedBlocks.clear();
      this.app.toast(this.thinkMode === "expanded" ? "思考块：全部展开" : "思考块：折叠（t 切换）");
      this.queueRebuild();
      return true;
    }
    if (chatHit?.id === "tools" && this.cursorMode === "block") {
      this.bashMode = this.bashMode === "collapsed" ? "expanded" : "collapsed";
      this.expanded.clear();
      this.collapsedBlocks.clear();
      this.app.toast(this.bashMode === "collapsed" ? "工具块：折叠（b 展开）" : "工具块：展开（b 折叠）");
      this.queueRebuild();
      return true;
    }
    if (ev.name === "char" && ev.key === "t" && ev.shift && !ev.ctrl && !ev.alt && this.cursorMode === "block") {
      const wasPinned = this.view.follow || this.view.scrollY >= this.view.maxScroll();
      const oldMax = this.view.maxScroll();
      this.todosVisible = !this.todosVisible;
      this.app.toast(this.todosVisible ? "任务块：已展开（Shift+T 最小化）" : "任务块：已最小化（Shift+T 展开）");
      this.inputChanged();
      // Re-anchor immediately: tail readers stay at the tail; readers higher
      // in history keep the same visible transcript row without a manual nudge.
      if (wasPinned) { this.view.scrollY = this.view.maxScroll(); this.view.follow = true; }
      else this.view.scrollY = Math.max(0, Math.min(this.view.maxScroll(), this.view.scrollY + (this.view.maxScroll() - oldMax)));
      this.app.redraw();
      return true;
    }
    if (ev.name === "escape" && this.app.searchQuery) { this.app.searchQuery = null; this.app.searchQueryTarget = null; this.queueRebuild(); return true; }
    if (ev.name === "escape" && this.cursorMode !== "block") { this.cursorMode = "block"; this.visualAnchor = null; this.#syncKeyboardSelection(); this.app.redraw(); return true; }
    if (ev.name === "escape" && this.selStart !== null) { this.selStart = this.selEnd = null; this.selAnchor = this.selFocus = null; this.app.redraw(); return true; }
    if (ev.name === "enter" && this.blockItems[this.blockSel]) { this.cursorMode = "normal"; const item = this.blockItems[this.blockSel]; this.cursor = { line: item.headerLine, col: Math.max(0, strWidth(this.#lineText(item.headerLine)) - 1) }; this.app.redraw(); return true; }
    if (ev.name === "char" && ev.key === "j" && !ev.ctrl && !ev.alt) return this.#moveBlock(1);
    if (ev.name === "char" && ev.key === "k" && !ev.ctrl && !ev.alt) return this.#moveBlock(-1);
    if (ev.name === "char" && ev.key === "h" && !ev.ctrl && !ev.alt && this.cursorMode !== "block") { if (this.cursorMode === "normal" && this.blockItems[this.blockSel]?.kind === "code") return true; return this.#moveCursorHorizontal(-1); }
    if (ev.name === "char" && ev.key === "l" && !ev.ctrl && !ev.alt && this.cursorMode !== "block") { if (this.cursorMode === "normal" && this.blockItems[this.blockSel]?.kind === "code") return true; return this.#moveCursorHorizontal(1); }
    if (ev.name === "char" && ["w", "b", "e"].includes(ev.key) && !ev.ctrl && !ev.alt && this.cursorMode !== "block") { if (this.cursorMode === "normal" && this.blockItems[this.blockSel]?.kind === "code") return true; return this.#wordMotion(ev.key); }
    if (ev.name === "char" && ev.key === "0" && !ev.ctrl && !ev.alt && this.cursorMode !== "block") { this.cursor.col = 0; this.#syncKeyboardSelection(); this.app.redraw(); return true; }
    if (ev.name === "char" && ev.key === "$" && !ev.ctrl && !ev.alt && this.cursorMode !== "block") { const stops = this.#cursorStops(); this.cursor.col = stops[stops.length - 1].col; this.#syncKeyboardSelection(); this.app.redraw(); return true; }
    if (ev.name === "char" && ev.key === "v" && !ev.ctrl && !ev.alt) { this.cursorMode = ev.shift ? "visual-line" : "visual"; this.visualAnchor = { ...this.cursor }; this.#syncKeyboardSelection(); this.app.toast(ev.shift ? "VISUAL LINE（只读）" : "VISUAL（只读）"); return true; }
    if (ev.name === "char" && ev.key === "y" && !ev.ctrl && !ev.alt) return this.#yankTranscript();
    if (ev.name === "char" && ev.key === "c" && ev.ctrl && ev.shift) return this.#yankTranscript();
    if (ev.name === "char" && ev.key === " " && !ev.ctrl && !ev.alt) { this.#toggleSelectedBlock(); return true; }
    if (ev.name === "char" && ev.key === "r" && ev.ctrl) return this.#openSelectedContextMenu();
    return false;
  }
}

function toolSummary(b) {
  // Prefer the human description of what the tool did (the agent's `description`
  // argument), then the host card title, then the raw command — mirrors the web.
  // File tools get a path-based summary so read/edit collapse as concisely as bash.
  if (b.args) {
    try {
      const a = JSON.parse(b.args);
      if (typeof a === "object" && a !== null) {
        const desc = a.description ?? a.summary ?? a.title ?? a.query ?? a.content ?? a.name;
        if (desc) return String(desc).slice(0, 120);
        if (a.file_path) return `read ${String(a.file_path)}`.slice(0, 120);
        if (a.path && a.command) return `${a.command} ${String(a.path)}`.slice(0, 120);
        if (a.path) return String(a.path).slice(0, 120);
        return a.command ?? null;
      }
      return String(a).slice(0, 120);
    } catch {
      return String(b.args).slice(0, 120);
    }
  }
  if (b.resultView?.title) return b.resultView.title;
  if (b.view?.title) return b.view.title;
  if (b.view?.view?.title) return b.view.view.title;
  return null;
}

function fmtTokens(n) {
  if (n == null || isNaN(n)) return "—";
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "k";
  return String(Math.round(n));
}

// StatusBar renders the right side from the end. Keep whole metrics instead
// of half a number, and leave room for the hit rate even on a narrow split.
function usageStatus(app, width) {
  const { contextPressure: ctx, sessionStats: stats } = app.projections;
  const usage = app.projections.tokenUsage ?? app.tokenUsage;
  const left = [], right = [];
  let available = width - 2;
  const add = (side, t, fg = T.DIM, bold = false) => {
    const size = strWidth(t);
    if (size > available) return false;
    available -= size;
    side.push({ t, fg, bg: T.STATUSBG, bold });
    return true;
  };
  const hit = [], chat = app.chat;
  const below = chat.lines.length - 1 - (chat.view.scrollY + chat.view.h);
  const notice = !chat.view.follow && below > 0 ? ` ↓${below} 条新内容 · G 跟随 ` : '';
  const reserveNotice = () => {
    if (!notice) return;
    const t = strWidth(notice) <= available ? notice : ` ↓${below} · G `;
    if (add(left, t, T.SELFG, true)) left.at(-1).bg = T.ACCENT;
  };
  if (usage) {
    const { hit: ratio, input, output, total, read, write } = projectedCacheStats(usage);
    if (add(hit, ` 命中${ratio == null ? '—' : Math.round(100 * ratio) + '%'} `, T.ACCENT, true)) hit[0].action = 'cache';
    reserveNotice();
    const reserve = ctx?.contextWindow ? 11 : 0;
    available -= reserve;
    add(right, ` 共 ${fmtTokens(total)} `, T.BOLD, true);
    const counts = [];
    add(counts, ` 缓存读 ${fmtTokens(read)} `, T.ACCENT);
    add(counts, ` 缓存写 ${fmtTokens(write)} `);
    const io = [];
    add(io, ` 入 ${fmtTokens(input)} `);
    add(io, ` 出 ${fmtTokens(output)} `, T.OK);
    right.unshift(...io, ...counts);
    available += reserve;
  } else reserveNotice();
  if (ctx?.contextWindow) {
    const ratio = ctx.pressureTokens / ctx.contextWindow;
    const pct = Math.round(100 * ratio), color = pct > 90 ? T.ERR : pct > 60 ? T.WARN : T.OK;
    const brief = ` ctx ${pct}% `;
    const detail = brief + `${fmtTokens(ctx.pressureTokens)}/${fmtTokens(ctx.contextWindow)} `;
    if (available >= strWidth(detail) + 22) add(left, ` ${bars(Array(10).fill(ratio), 10)} `, color);
    if (!add(left, detail, color)) add(left, brief, color);
  }
  const clock = [];
  add(clock, ` ${fmtClock(Date.now())} `);
  if (stats?.steps) add(right, ` ⚙${stats.steps}步 `, T.FAINT);
  if (stats?.turns) add(right, ` ${stats.turns}回合 `, T.FAINT);
  if (stats?.ttftMs && stats.ttftSteps) add(right, ` 首响${Math.round(stats.ttftMs / stats.ttftSteps)}ms `, T.FAINT);
  if (stats?.decodeMs && stats.decodeTokens) add(right, ` 解码${Math.round(1000 * stats.decodeTokens / stats.decodeMs)}tok/s `, T.FAINT);
  const cwd = app.currentSession ? app.sessions.find(s => s.sessionId === app.currentSession)?.cwd : process.cwd();
  if (cwd && available > 4) add(left, ` ${truncate(cwd, available - 2)} `, T.FAINT);
  return { left: [...left, ...clock], right: [...right, ...hit] };
}

function truncateText(s, n) {
  s = String(s ?? "");
  return s.length > n ? s.slice(0, n) + "\n…(截断)" : s;
}

function wrapDisplayText(value, width) {
  const out = [];
  for (const raw of String(value ?? "").split("\n")) {
    if (!raw) { out.push(""); continue; }
    let line = "", used = 0;
    for (const g of graphemes(raw)) {
      const gw = graphemeWidth(g);
      if (line && used + gw > width) { out.push(line); line = ""; used = 0; }
      line += g; used += gw;
    }
    out.push(line);
  }
  return out;
}

// ---- Question popup ----

export class QuestionPopup extends Popup {
  constructor({ app, frame }) {
    const questions = frame.questions ?? [];
    const planReview = questions.length === 1 && questions[0]?.intent?.kind === "plan-review";
    super({
      title: planReview ? "✎ 计划审阅" : "❓ 需要你的回答",
      lines: [],
      buttons: [],
    });
    this.app = app;
    this.frame = frame;
    this.questions = questions;
    this.planReview = planReview;
    this.detailScrollY = 0;
    this.detailPage = 1;
    this.optionRows = [];
    this.optionHitboxes = [];
    this.questionIdx = 0;
    this.drafts = questions.map(() => ({ selected: [], custom: "", skipped: false }));
    this.selIdx = 0;
    this.customEditing = false;
    this.customCursor = 0;
    this.onAction = (btn) => { if (btn.action === "__cancel__") this.#cancel(); };
    this.#layout();
  }

  #layout() {
    const { w, h } = this.app.screen;
    const q = this.questions[this.questionIdx] ?? {};
    this.w = Math.min(this.planReview ? 96 : 92, Math.max(1, w - 2));
    const wrap = (value, inset) => wrapDisplayText(value, Math.max(1, this.w - inset));
    this.doc = [
      { text: `▎ ${q.header ?? `问题 ${this.questionIdx + 1}/${this.questions.length}`}`, fg: K.ACCENT, bold: true },
      ...wrap(q.question, 4).map(text => ({ text, fg: K.TXT })),
      ...(q.detail ? wrap(q.detail, 4).map(text => ({ text, fg: K.DIM })) : []),
    ];
    this.descriptions = (q.options ?? []).map(o => o.description ? wrap(o.description, 10) : []);
    const actions = this.descriptions.reduce((sum, lines) => sum + 1 + lines.length, this.planReview ? 0 : 5);
    this.h = Math.min(Math.max(1, h <= 8 ? h : h - 2), Math.max(10, this.doc.length + actions + 3));
    this.x = Math.floor((w - this.w) / 2);
    this.y = Math.floor((h - this.h) / 2);
    this.layoutWidth = w; this.layoutHeight = h;
    this.optionHitboxes = [];
  }

  render(screen) {
    if (this.layoutWidth !== this.app.screen.w || this.layoutHeight !== this.app.screen.h) this.#layout();
    super.render(screen);
    const q = this.questions[this.questionIdx];
    if (!q || this.h < 5 || this.w < 10) return;
    const draft = this.drafts[this.questionIdx];
    const opts = q.options ?? [];
    const rows = [];
    const add = (index, text, fg, indent = 2) => rows.push({ index, text, fg, indent });
    const label = (i, text, fg) => add(i, ` ${this.selIdx === i ? '▸' : ' '} ${text}`, fg);
    for (let i = 0; i < opts.length; i++) {
      const chosen = draft.selected.includes(opts[i].label);
      const glyph = q.multiSelect ? (chosen ? '☑' : '☐') : (chosen ? '●' : '○');
      label(i, `${glyph} ${opts[i].label}`, K.TXT);
      for (const text of this.descriptions[i]) add(i, text, K.DIM, 7);
    }
    if (!this.planReview) {
      label(opts.length, '✎ 输入自己的回答', K.ACCENT);
      const chars = Array.from(draft.custom);
      if (this.customEditing) chars.splice(this.customCursor, 0, '▏');
      const lines = wrapDisplayText(chars.join('') || '在此输入…', Math.max(1, this.w - 10));
      const cursor = this.customEditing ? Math.max(0, lines.findIndex(l => l.includes('▏'))) : lines.length - 1;
      const start = Math.max(0, cursor - Math.min(5, this.h - 5));
      lines.slice(start, start + 6).forEach((line, i) => add(opts.length, `${i ? '  ' : '> '}${line}`, this.customEditing ? K.TXT : K.FAINT, 4));
      label(opts.length + 1, '↷ 跳过此问题', K.DIM);
    }
    // Reserve space for both the question and the focused answer. A long list
    // must never paint over the bottom border or keep stale click targets.
    const capacity = Math.min(rows.length, Math.max(1, this.h - 6));
    // A selected answer can be taller than its entire list viewport. Make its
    // full text reachable through the same scrolling area as long questions.
    const selected = opts[this.selIdx];
    const extra = selected && (this.descriptions[this.selIdx].length >= capacity || strWidth(selected.label) > this.w - 10);
    const doc = extra ? this.doc.concat(
      wrapDisplayText(`${selected.label}\n${selected.description ?? ''}`, Math.max(1, this.w - 4)).map(text => ({ text, fg: K.DIM }))
    ) : this.doc;
    const actionTop = this.y + this.h - 1 - capacity;
    const room = actionTop - this.y - 2;
    const maxScroll = Math.max(0, doc.length - room);
    this.detailScrollY = Math.max(0, Math.min(this.detailScrollY, maxScroll)); this.detailPage = room; this.detailTotal = doc.length;
    let ly = this.y + 1;
    for (const line of doc.slice(this.detailScrollY, this.detailScrollY + room)) screen.text(this.x + 2, ly++, truncate(line.text, this.w - 4), { fg: line.fg, bg: T.BG2, attrs: line.bold ? 1 : 0 });
    const progress = maxScroll ? ` · PgUp/Dn ${this.detailScrollY + 1}-${Math.min(doc.length, this.detailScrollY + room)}/${doc.length}` : '';
    screen.hline(this.x + 1, this.x + this.w - 2, actionTop - 1, '─', { fg: T.BORDER2, bg: T.BG2 });
    screen.text(this.x + 2, actionTop - 1, truncate(` ↑/↓ 选择 ${this.selIdx + 1}/${opts.length + (this.planReview ? 0 : 2)}${progress} `, this.w - 4), { fg: K.ACCENT, bg: T.BG2 });
    this.optionRows = []; this.optionHitboxes = [];
    const active = rows.findIndex(r => r.index === this.selIdx && (!this.customEditing || r.text.includes('▏')));
    const first = Math.max(0, Math.min(active, rows.length - capacity));
    ly = actionTop;
    for (const { index, text, fg, indent } of rows.slice(first, first + capacity)) {
      const selected = index === this.selIdx, bg = selected ? T.MENUSEL : T.BG2;
      const shown = truncate(text, this.w - indent - 2);
      if (selected) screen.fillRect(this.x + 1, ly, this.x + this.w - 2, ly, ' ', { bg });
      screen.text(this.x + indent, ly, shown, { fg: selected ? T.SELFG : fg, bg });
      // Deliberately limit submission to the label, not highlighted padding.
      if (indent === 2) {
        this.optionRows[index] = ly;
        this.optionHitboxes[index] = { x1: this.x + 2, x2: this.x + 1 + strWidth(shown), y1: ly, y2: ly };
      }
      ly++;
    }
  }

  #choose(i) {
    const q = this.questions[this.questionIdx];
    const option = q?.options?.[i];
    if (!option) return;
    const draft = this.drafts[this.questionIdx];
    if (q.multiSelect) {
      draft.selected = draft.selected.includes(option.label) ? draft.selected.filter((v) => v !== option.label) : [...draft.selected, option.label];
    } else {
      draft.selected = [option.label]; draft.custom = "";
    }
  }

  onMouse(ev) {
    if (ev.kind === "wheel-up" || ev.kind === "wheel-down") {
      const max=Math.max(0,(this.detailTotal??0)-(this.detailPage??1));
      this.detailScrollY = Math.max(0,Math.min(max,this.detailScrollY + (ev.kind === "wheel-up" ? -3 : 3)));
      this.app.redraw(); return true;
    }
    if (ev.kind === "press" && ev.button === 0) {
      const q = this.questions[this.questionIdx];
      for (let i = 0; i < (q?.options?.length ?? 0); i++) {
        const box=this.optionHitboxes[i];
        if (box && ev.x>=box.x1 && ev.x<=box.x2 && ev.y>=box.y1 && ev.y<=box.y2) {
          this.selIdx = i; this.customEditing = false; this.#choose(i);
          if (!q.multiSelect) this.#continueCurrent();
          return true;
        }
      }
      const count=q?.options?.length??0,customBox=this.optionHitboxes[count];
      if(customBox&&ev.x>=customBox.x1&&ev.x<=customBox.x2&&ev.y===customBox.y1){this.selIdx=count;this.customEditing=true;this.customCursor=Array.from(this.drafts[this.questionIdx].custom).length;this.drafts[this.questionIdx].selected=[];this.app.redraw();return true;}
      const skipBox=this.optionHitboxes[count+1];if(skipBox&&ev.x>=skipBox.x1&&ev.x<=skipBox.x2&&ev.y===skipBox.y1){this.selIdx=count+1;this.#skipCurrent();return true;}
    }
    return super.onMouse(ev);
  }

  onKey(ev) {
    const q = this.questions[this.questionIdx];
    const draft = this.drafts[this.questionIdx];
    const count = q?.options?.length ?? 0;
    const choices = count + (this.planReview ? 0 : 2);
    if (ev.type === "text") { if(this.customEditing||this.selIdx===count){this.customEditing=true;draft.selected=[];const chars=Array.from(draft.custom);chars.splice(this.customCursor,0,...Array.from(ev.text));draft.custom=chars.join("");this.customCursor+=Array.from(ev.text).length;draft.skipped=false;return true;} return false; }
    if (ev.type !== "key") return false;
    if (this.customEditing && ev.name === 'home') { this.customCursor = 0; return true; }
    if (this.customEditing && ev.name === 'end') { this.customCursor = Array.from(draft.custom).length; return true; }
    if (["pageup", "pagedown", "pgup", "pgdn", "home", "end"].includes(ev.name)) {
      const total=this.detailTotal??0,max=Math.max(0,total-this.detailPage);
      if (ev.name === "pageup" || ev.name === 'pgup') this.detailScrollY = Math.max(0, this.detailScrollY - this.detailPage);
      else if (ev.name === "pagedown" || ev.name === 'pgdn') this.detailScrollY = Math.min(max, this.detailScrollY + this.detailPage);
      else if (ev.name === "home") this.detailScrollY = 0;
      else this.detailScrollY = max;
      this.app.redraw(); return true;
    }
    if(!this.customEditing&&ev.ctrl&&ev.name==="up"){this.detailScrollY=Math.max(0,this.detailScrollY-this.detailPage);return true;}
    if(!this.customEditing&&ev.ctrl&&ev.name==="down"){this.detailScrollY=Math.min(Math.max(0,(this.detailTotal??0)-this.detailPage),this.detailScrollY+this.detailPage);return true;}
    if(this.customEditing&&ev.name==="left"){this.customCursor=Math.max(0,this.customCursor-1);return true;}
    if(this.customEditing&&ev.name==="right"){this.customCursor=Math.min(Array.from(draft.custom).length,this.customCursor+1);return true;}
    if (ev.name === "up") { this.customEditing=false;this.selIdx = wrapIndex(this.selIdx - 1, choices); return true; }
    if (ev.name === "down") { this.customEditing=false;this.selIdx = wrapIndex(this.selIdx + 1, choices); return true; }
    if (ev.name === "char" && ev.key === " " && count && this.selIdx<count) { this.#choose(this.selIdx); return true; }
    if (ev.name === "backspace" && this.customEditing && this.customCursor>0) {const chars=Array.from(draft.custom);chars.splice(this.customCursor-1,1);draft.custom=chars.join("");this.customCursor--;return true;}
    if(ev.name==="delete"&&this.customEditing){const chars=Array.from(draft.custom);if(this.customCursor<chars.length){chars.splice(this.customCursor,1);draft.custom=chars.join("");}return true;}
    if (ev.name === "enter") {
      if(!this.planReview&&this.selIdx===count+1){this.#skipCurrent();return true;}
      if(!this.planReview&&this.selIdx===count&&!this.customEditing){this.customEditing=true;this.customCursor=Array.from(draft.custom).length;draft.selected=[];return true;}
      if(this.customEditing){if(!draft.custom.trim()){this.app.toast("请输入自己的回答");return true;}this.#continueCurrent();return true;}
      if (count && draft.selected.length === 0 && !draft.custom) this.#choose(this.selIdx);
      this.#continueCurrent(); return true;
    }
    if (ev.name === "escape") { this.#cancel(); return true; }
    return super.onKey(ev);
  }

  #skipCurrent() {
    this.drafts[this.questionIdx] = { selected: [], custom: "", skipped: true };
    this.#advanceOrSubmit();
  }

  #continueCurrent() {
    const d = this.drafts[this.questionIdx];
    if (!d.skipped && d.selected.length === 0 && !d.custom.trim()) { this.app.toast("请先选择或输入答案，也可选择跳过"); return; }
    this.#advanceOrSubmit();
  }

  #advanceOrSubmit() {
    if (this.questionIdx < this.questions.length - 1) { this.questionIdx++; this.selIdx = 0; this.customEditing=false;this.customCursor=0;this.detailScrollY = 0; this.#layout(); this.app.redraw(); return; }
    this.#submit();
  }

  #cancel() {
    this.app.api.cancelResponse(this.frame.rpcId).catch((e) => this.app.toast(`取消失败: ${e.message}`));
    if (typeof this.app.finishPrompt === "function") this.app.finishPrompt();
    else this.app.closePopup();
  }

  #submit() {
    const answers = this.questions.map((q, i) => {
      const d = this.drafts[i];
      const custom = d.custom.trim();
      return { id: q.id, selected: custom && !q.multiSelect ? [] : d.selected, ...(custom ? { custom } : {}) };
    });
    this.app.api.respond(this.frame.rpcId, { sessionId: this.frame.sessionId, answer: { answers } }).catch((e) => this.app.toast(`回答失败: ${e.message}`));
    if (typeof this.app.finishPrompt === "function") this.app.finishPrompt();
    else this.app.closePopup();
  }
}

// ---- Approval popup ----

export class ApprovalPopup extends Popup {
  constructor({ app, frame }) {
    const maxW = Math.max(12, app.screen.w - 2);
    const w = Math.min(72, maxW);
    const command = app.chat?.toolCommandForCall?.(frame.callId) ?? null;
    const wrap=(value,width)=>{const out=[];for(const raw of String(value??"").split("\n")){const gs=graphemes(raw);let line="",used=0;for(const g of gs){const gw=graphemeWidth(g);if(used+gw>width&&line){out.push(line);line="";used=0;}line+=g;used+=gw;}out.push(line);}return out;};
    const reason=frame.reason ?? `工具 ${frame.toolName ?? "tool"} 请求越权执行`;
    const lines = [[{t:" 请求原因",fg:K.DIM,underline:true}],...wrap(reason,w-6).map(line=>[{t:`  ${line}`,fg:K.WARN}])];
    if (command) lines.push([{ t: " 将执行", fg: K.DIM, underline: true }], ...wrap(command,w-6).map((line) => [{ t: "  " + line, fg: K.TXT }]));
    lines.push([{t:" 导航：↑/↓ 逐行 · PgUp/PgDn 翻页 · 滚轮 · ←/→ 选择",fg:K.FAINT}]);
    super({
      x: Math.max(0, Math.floor((app.screen.w - w) / 2)), y: Math.max(0, Math.floor((app.screen.h - Math.min(app.screen.h - 2, Math.max(10, Math.min(24, lines.length + 4)))) / 2)),
      w, h: Math.min(app.screen.h - 2, Math.max(10, Math.min(24, lines.length + 4))), title: "⚠ 工具需要授权 · 可滚动",
      lines,
      buttons: [
        { label: "允许一次", action: "allowed-once" },
        { label: "拒绝", action: "rejected" },
      ],
      scrollable: true,
    });
    this.app = app;
    this.frame = frame;
    this.btnIdx = 1; // fail-safe default: Enter rejects unless user chooses allow
    this.onAction = (btn) => this.#answer(btn);
  }
  #answer(btn) {
    if (btn.action === "__cancel__") btn = this.buttons[1];
    const value = { sessionId: this.frame.sessionId, approvalId: this.frame.approvalId, outcome: btn.action };
    this.app.api.respond(this.frame.rpcId, value).catch((e) => this.app.toast(`审批失败: ${e.message}`));
    if (typeof this.app.finishPrompt === "function") this.app.finishPrompt();
    else this.app.closePopup();
  }
  onKey(ev) {
    // Plain y/n arrive as text events in terminals without CSI-u/kitty support.
    if (ev.type === "text") {
      const ch = String(ev.text ?? "").trim().toLowerCase();
      if (ch === "y") { this.#answer(this.buttons[0]); return true; }
      if (ch === "n") { this.#answer(this.buttons[1]); return true; }
      return false;
    }
    if (ev.type !== "key") return false;
    if (ev.name === "char" && (ev.key === "y" || ev.key === "Y") && !ev.ctrl && !ev.alt) { this.#answer(this.buttons[0]); return true; }
    if (ev.name === "char" && (ev.key === "n" || ev.key === "N") && !ev.ctrl && !ev.alt) { this.#answer(this.buttons[1]); return true; }
    return super.onKey(ev);
  }
}

// ---- App ----

export class App {
  #workspacePicker = null; // Ctrl+W 工作区选择小 buffer（用于重命名行取选中项）
  #splitDrag = null;       // { node, axis, rect } — dragging a split divider
  constructor({ screen, term, api, base, log, localHost, llm, embeddedVersion, versionFetcher = latestNpmVersion, launcherAnime = false }) {
    this.screen = screen;
    this.term = term;
    this.api = api;
    this.localHost = localHost ?? !api?.base;
    this.llm = llm;
    this.log = log ?? (() => {});
    // Host-backed file access (list/stat/read/readAll + @-mention candidates and
    // the workspace change feed). Every file the UI shows is read from the HOST
    // the TUI is attached to; the local disk is only a fallback for paths that
    // are genuinely local (the $EDITOR draft, the tui config file).
    this.files = new HostFiles(this);
    this.versionFetcher = versionFetcher;
    this.launcherAnime = launcherAnime; // opt-in boot animation (--launcher-anime)
    // Welcome logo mode: "preset" (bundled mascot), "custom" (JSON file) or
    // "none" (title only). Persisted in the tui config file.
    const logoCfg = loadTuiConfig().logo ?? {};
    this.logoMode = ["preset", "custom", "none"].includes(logoCfg.mode) ? logoCfg.mode : "none"; // mascot off by default; Ctrl+R re-enables
    this.logoStyle = logoCfg.style === "ascii" ? "ascii" : "pixel"; // pixel = quadrant blocks
    this.logoPath = logoCfg.path ?? null;
    this.logoData = null;       // decoded custom logo: { palette, grid }
    this.logoLoadError = null;
    this.brandShimmer = -1;     // welcome wordmark diagonal sweep phase (-1 = idle)
    this.sideQuestionRunner = runSideQuestion;
    this.brandSweep0 = -1;
    this.brandShimmerNext = null;
    this.popup = null;
    this.activePrompt = null;
    this.promptQueue = [];
    this.menu = null;
    this.toastMsg = null;
    this.toastUntil = 0;
    this.interruptConfirm = null;
    this.lastIntegrityPaint = Date.now();
    this.jobs = [];
    this.jobsBySession = new Map(); // sessionId → latest session/jobs snapshot
    this.subagentStatsBySession = new Map();
    this.projectionsBySession = new Map();
    this.queueBySession = new Map();
    this.ctrlCUntil = null;         // NORMAL-mode double-Ctrl+C exit window
    this.lastSec = 0;               // status-bar clock second pulse
    this.focused = null;
    this.provider = "";
    this.model = "";
    this.currentModel = null;   // session-scoped { provider, model, reasoningEffort }
    this.sessionEpoch = 0;
    this.refreshSessionsSeq = 0;
    this.lastListRefresh = 0;   // pollTick: adaptive sidebar refresh clock
    this.lastPollFocus = null;  // pollTick: focus-window transition detection
    this.searchSeq = 0;
    this.connState = "connecting";
    this.connectionHistory = new ConnectionHistory(this.connState);
    this.connectionSummary = null;
    this.tokenUsage = null;
    this.sessions = [];
    this.currentSession = null;
    this.dshVersion = releaseVersion(embeddedVersion) ?? 'unknown';
    this.dshSource = 'Host';
    this.versionChecks = {
      dsh: { state: "idle", latest: null },
      tui: { state: "idle", latest: null },
    };
    this.searchActive = false;
    this.overlay = null;       // Picker / Popup / ImagePopup modal
    this.fullBuffer = null;    // full-screen panel buffer (workspace/settings/models/subagent/skills)
    this.mainTab = "chat";     // main-area tab: chat | trajectory | subagent | tasks (Shift+Tab cycles)
    this.mode = "chat";        // chat | trajectory (legacy mirror of mainTab)
    this.focusedWindow = "main"; // focused window: list (会话列表) | main (主窗口); Tab/Ctrl+Left+Right switch
    this.winTree = null;         // split window tree (built lazily on the first split)
    this.windowViews = new WindowViews(this,nodeForEvents);
    this.focusedLeaf = null;     // current leaf node of winTree
    this.lastMainLeaf = null;    // Tab: list ↔ last focused main window
    this.pendingPrefix = null;   // nvim-style pending layer (prefix tables)
    this.prefixTimeoutMs = 2000; // pending-layer timeout (tests may override)
    this.subagentPane = null;  // lazy SubagentPage (tab 子代理)
    this.tasksPane = null;     // lazy TasksPage (tab 后台任务)
    this.sidebarWanted = true;
    this.sidebarVisible = true; // auto-collapses on narrow terminals
    this.tooSmall = false;
    this.sidebarWidth = 30;     // draggable divider: the session pane's column width
    this.draggingDivider = false;
    this.inputDrag = false;     // mouse drag-selection inside the input is active
    this.feedbackMap = new Map(); // messageId → {rating, version}
    this.drafts = new DraftStore(this);
    this.sessionLibrary = new SessionLibraryState(this);
    this.notifications = new NotificationCenter(this);
    this.searchQuery = null;        // active find-in-conversation term (highlight)
    this.searchQueryTarget = null;  // optional { nodeKey, blockIdx } result scope
    this.queueItems = [];
    this.findQuery = null;        // term being typed in the find picker
    this.projections = {};     // goal/todos/plan/sessionStats/contextPressure/…
    this.workspacePanel = null;
    this.trajectoryPanel = null;
    this.settingsPanel = null;
    this.modelPanel = null;
    this.subagentPanel = null;
    this.skillsPanel = null;

    this.sidebar = new SidebarTree(this);
    this.sidebar.w = this.sidebarWidth;
    this.sidebar.h = screen.h - 1;
    this.searchInput = new Input({ x: 0, y: 0, w: this.sidebarWidth, h: 1, prompt: "/ ", placeholder: "输入跨会话全文查询，Enter 执行…" });
    this.searchState = null;
    this.chat = new ChatView({ x: this.sidebarWidth, y: 0, w: screen.w - this.sidebarWidth, h: screen.h - 1, app: this });
    this.status = new StatusBar({ x: 0, y: screen.h - 1, w: screen.w, h: 1 });
    this.focus(this.chat);
    this.layout();
  }

  footerHeight() {
    // Constant 3 rows: the jobs summary row is always present, so jobs
    // arriving/completing in the background never reflow the layout.
    return 3;
  }

  layout() {
    this.tooSmall = this.screen.w < 20 || this.screen.h < 6;
    this.sidebarVisible = this.sidebarWanted && this.screen.w >= 50;
    if (this.sidebarVisible) this.sidebarWidth = Math.max(14, Math.min(this.sidebarWidth, this.screen.w - 20));
    const x = this.sidebarVisible ? this.sidebarWidth : 0;
    const w = Math.max(1, this.screen.w - x);
    const footerH = Math.min(this.footerHeight(), Math.max(1, this.screen.h - 2));
    const mainH = Math.max(1, this.screen.h - 1 - footerH);
    this.sidebar.x = 0; this.sidebar.y = 0; this.sidebar.w = this.sidebarWidth; this.sidebar.h = this.screen.h - 1;
    this.searchInput.w = this.sidebarWidth;
    const rect = this.#activeRect();
    this.chat.resize(rect.x, rect.y, rect.w, rect.h);
    // The active main-area pane (trajectory/subagent/tasks) sits in exactly the
    // rect the ChatView occupies; non-active panes keep their last geometry.
    const pane = this.paneWidget();
    if (pane?.relayout) pane.relayout(rect.x, rect.y, rect.w, rect.h);
    if (this.fullBuffer?.relayout) this.fullBuffer.relayout(0, 0, this.screen.w, this.screen.h);
    this.status.y = this.screen.h - footerH;
    this.status.h = footerH;
    this.status.w = this.screen.w;
  }

  resize(w, h) {
    this.screen.resize(w, h);
    this.layout();
    // Re-anchor the search preview to the active block: the old previewScroll
    // was measured against the old width/height and may now point past the
    // wrapped content or into a blank region.
    const state = this.searchState;
    if (state && !state.loading && state.phase === "results" && !state.helpVisible) this.#updateSearchPreview();
    if (state?.helpVisible) {
      const maxScroll = Math.max(0, this.#searchHelpLines().length - Math.max(1, this.screen.h - 5));
      state.helpScroll = Math.max(0, Math.min(maxScroll, state.helpScroll ?? 0));
    }
    this.redraw();
  }

  toggleChatTrajectory() {
    if (!this.currentSession) { this.toast("先打开一个会话"); return; }
    this.setTab(this.mainTab === "trajectory" ? "chat" : "trajectory");
  }

  /** The main-area content rect — the exact rect the ChatView occupies. */
  mainAreaRect() {
    const x = this.sidebarVisible ? this.sidebarWidth : 0;
    const w = Math.max(1, this.screen.w - x);
    const footerH = Math.min(this.footerHeight(), Math.max(1, this.screen.h - 2));
    const mainH = Math.max(1, this.screen.h - 1 - footerH);
    return { x, y: 1, w, h: mainH };
  }

  /** The currently-active non-chat pane widget (null when the chat tab is
   *  active). Does NOT construct — panes are only grown by setTab(). */
  paneWidget() {
    if (this.mainTab === "trajectory") return this.trajectoryPanel;
    if (this.mainTab === "subagent") return this.subagentPane;
    if (this.mainTab === "tasks") return this.tasksPane;
    if (this.mainTab === "changes") return this.changesPane;
    return null;
  }
  ensureTrajectoryPane() {
    if (!this.trajectoryPanel) this.trajectoryPanel = new TrajectoryPanel(this);
    return this.trajectoryPanel;
  }
  ensureSubagentPane() {
    if (!this.subagentPane) this.subagentPane = new SubagentPage(this);
    return this.subagentPane;
  }
  ensureTasksPane() {
    if (!this.tasksPane) this.tasksPane = new TasksPage(this);
    return this.tasksPane;
  }
  ensureChangesPane() {
    if (!this.changesPane) this.changesPane = new ChangesPage(this);
    return this.changesPane;
  }

  /** Set the main-area tab (chat | trajectory | subagent | tasks | changes) and focus
   *  the main window. Non-chat panes are lazy-grown and seeded on first entry;
   *  re-entry (including a cycle back) keeps their live state. */
  setTab(which) {
    if (this.lastMainLeaf) this.lastMainLeaf.mainTab = which;
    this.mainTab = which;
    this.mode = which === "trajectory" ? "trajectory" : "chat";
    this.focusedWindow = "main";
    let pane = null;
    if (which === "trajectory") {
      pane = this.ensureTrajectoryPane();
      if (this.currentSession) pane.load(this.currentSession);
    } else if (which === "subagent") {
      pane = this.ensureSubagentPane();
      pane.onActivate?.();
    } else if (which === "tasks") {
      pane = this.ensureTasksPane();
      pane.onActivate?.();
    } else if (which === "changes") {
      pane = this.ensureChangesPane();
      pane.onActivate?.();
    }
    this.layout();
    if (pane) this.focus(pane);
    else this.focus(this.chat);
    this.redraw();
  }

  /** Window stops: list (会话列表) + main (主窗口). The list stop is omitted
   *  when the sidebar is hidden. */
  windowStops() {
    return this.sidebarVisible ? ["list", "main"] : ["main"];
  }

  /** tmux-style window focus over the 2-stop ring (list ↔ main, wrap). The
   *  list stop is omitted when the sidebar is hidden. */
  focusWindow(delta) {
    if (!this.winTree) {
      const stops = this.windowStops();
      const idx = stops.indexOf(this.focusedWindow);
      const next = stops[wrapIndex(Math.max(0, idx) + delta, stops.length)];
      this.setFocusedWindow(next);
      return true;
    }
    const leaves = this.#leaves();
    const idx = leaves.indexOf(this.focusedLeaf ?? (this.focusedWindow === "list" ? this.#leafList() : this.#mainLeaves()[0]));
    const next = leaves[wrapIndex(Math.max(0, idx) + delta, leaves.length)];
    this.#focusLeaf(next);
    return true;
  }

  /** Focus the given window. "list" focuses the session list; "main" focuses
   *  whatever the active tab hosts (chat or the active pane). */
  setFocusedWindow(which) {
    if (this.winTree) {
      if (which === "list") this.#focusLeaf(this.#leafList());
      else this.#focusLeaf(this.lastMainLeaf ?? this.#mainLeaves()[0] ?? this.focusedLeaf);
      return;
    }
    this.focusedWindow = which;
    if (which === "list") {
      this.focus(this.sidebar);
    } else {
      const pane = this.paneWidget();
      if (pane) this.focus(pane);
      else this.focus(this.chat);
    }
    this.redraw();
  }

  /** Cycle the main-window tab:
   *  chat → trajectory → subagent → tasks → changes → chat.
   *  Tabs are always reachable regardless of an open session. */
  cycleTab(delta) {
    const tabs = ["chat", "trajectory", "subagent", "tasks", "changes"];
    const idx = tabs.indexOf(this.mainTab);
    const next = tabs[wrapIndex(Math.max(0, idx) + delta, tabs.length)];
    this.setTab(next);
    return true;
  }

  // ---- Window split tree + prefix layers ----

  /** Lazy window tree: built when the first split happens (list + one main). */
  #ensureWinTree() {
    if (this.winTree) return;
    const main = { type: "leaf", kind: "main", id: "m1", sessionId: this.currentSession, mainTab: this.mainTab };
    const list = { type: "leaf", kind: "list", id: "list" };
    this.winTree = { type: "split", dir: "right", a: list, b: main };
    this.focusedLeaf = this.focusedWindow === "list" ? list : main;
    this.lastMainLeaf = main;
  }
  /** Leaves in visual order (left→right, top→bottom). */
  #leaves(node = this.winTree) {
    if (!node) return [];
    if (node.type === "leaf") return [node];
    const l = this.#leaves(node.a), r = this.#leaves(node.b);
    return (node.dir === "left" || node.dir === "up") ? [...r, ...l] : [...l, ...r];
  }
  #mainLeaves() { return this.#leaves().filter((l) => l.kind === "main"); }
  #leafList(node = this.winTree) { return this.#leaves(node).find((l) => l.kind === "list"); }
  #contains(node, target) {
    if (!node || node.type === "leaf") return node === target;
    return this.#contains(node.a, target) || this.#contains(node.b, target);
  }
  #leafDepth(node, target, d = 0) {
    if (node.type === "leaf") return d;
    if (this.#contains(node.a, target) || this.#contains(node.b, target)) {
      return this.#leafDepth(this.#contains(node.a, target) ? node.a : node.b, target, d + 1);
    }
    return d;
  }
  /** Replace leaf with a node in the tree (mutating). */
  #replaceLeaf(leaf, withNode, node = this.winTree) {
    if (!node || node.type === "leaf") return;
    if (node.a === leaf) { node.a = withNode; return; }
    if (node.b === leaf) { node.b = withNode; return; }
    if (this.#contains(node.a, leaf)) this.#replaceLeaf(leaf, withNode, node.a);
    else if (this.#contains(node.b, leaf)) this.#replaceLeaf(leaf, withNode, node.b);
  }
  /** Prune the parent split of target; returns the new root. */
  #prune(node, target) {
    if (node.type !== "split") return node;
    if (node.a === target) return node.b;
    if (node.b === target) return node.a;
    if (this.#contains(node.a, target)) return { ...node, a: this.#prune(node.a, target) };
    if (this.#contains(node.b, target)) return { ...node, b: this.#prune(node.b, target) };
    return node;
  }
  #layoutLeaves() {
    const area = this.mainAreaRect();
    const layout = partition(this.winTree, area, this.zoomWindow ? this.lastMainLeaf : null);
    if ([...layout.panes.values()].some(r => r.w < 24 || r.h < 7)) return partition(this.winTree, area, this.lastMainLeaf);
    return layout;
  }
  #activeRect() {
    const rect = this.#layoutLeaves().panes.get(this.lastMainLeaf);
    if (!rect || !this.winTree || rect.h < 3) return this.mainAreaRect();
    return { ...rect, y:rect.y+1, h:rect.h-1 };
  }
  swapWindow() {
    const leaves = this.#mainLeaves();
    if (leaves.length < 2) return this.toast('请先分屏');
    const next = leaves[(leaves.indexOf(this.lastMainLeaf)+1)%leaves.length];
    exchange(this.winTree, this.lastMainLeaf, next);
    this.layout(); this.redraw();
  }
  zoomPane() {
    if (this.mainLeafCount()<2) return this.toast('请先分屏');
    this.zoomWindow = !this.zoomWindow; this.layout(); this.redraw();
  }
  saveLayout() {
    this.toast(storeLayout(this) ? '窗口布局已保存 · p o 恢复' : '无法保存布局，请检查隐私设置');
  }
  saveCurrentLayout() { return storeLayout(this); }
  saveNamedLayout(name) { return storeNamedLayout(this, name); }
  deleteNamedLayout(name) { return deleteNamedLayout(this, name); }
  layoutRestoreStatus() {
    return {
      drafts: Boolean(this.drafts?.hasUnsavedText?.()),
      attachments: Boolean(this.chat?.attachments?.length || this.drafts?.hasAttachments?.()),
      outbox: this.outbox?.jobs?.size ?? 0,
    };
  }
  layoutCommand(command = []) {
    const [action, ...rest] = command;
    const name = rest.join(" ").trim();
    if (action === "list") {
      const items = listNamedLayouts(this);
      if (!items.length) { this.toast("当前 Host/路径范围暂无命名布局"); return; }
      this.overlay = new Picker({
        x: Math.max(0, Math.floor((this.screen.w - Math.min(76, this.screen.w - 4)) / 2)),
        y: Math.max(0, Math.floor((this.screen.h - Math.min(20, this.screen.h - 4)) / 2)),
        w: Math.min(76, this.screen.w - 4), h: Math.min(20, this.screen.h - 4),
        title: "命名布局 · Enter 恢复 · d 删除",
        items: items.map(item => ({ label: item.name, hint: new Date(item.savedAt).toLocaleString(), name: item.name })),
        onCancel: () => this.closeOverlay(),
        onPick: item => { this.closeOverlay(); if (item?.name) void this.restoreLayout(item.name); },
      });
      this.focus(this.overlay); this.redraw(); return;
    }
    if (action === "status") {
      const status = this.layoutRestoreStatus();
      const named = listNamedLayouts(this).length;
      this.toast(`布局 ${named} 个 · 草稿${status.drafts ? "待处理" : "干净"} · 附件 ${status.attachments ? "待处理" : "无"} · 发件箱 ${status.outbox}`);
      return;
    }
    if (action === "delete") {
      if (!name) { this.toast("用法：/layout delete <名称>"); return; }
      this.toast(deleteNamedLayout(this, name) ? `已删除布局：${name}` : "删除布局失败或名称不存在"); return;
    }
    if (action === "save") {
      if (!name) { this.toast("用法：/layout save <名称>"); return; }
      this.toast(storeNamedLayout(this, name) ? `已保存布局：${name}` : "保存布局失败或名称无效"); return;
    }
    if (action === "session") {
      if (!name) { this.toast("用法：/layout session <名称>"); return; }
      const status = this.layoutRestoreStatus();
      if (status.attachments || status.outbox) { this.toast("仍有附件或发件箱任务，先处理后再切换会话"); return; }
      const saved = readLayout(this, name);
      if (!saved?.current || !this.sessions.some(session => session.sessionId === saved.current)) { this.toast("布局的当前会话不存在"); return; }
      void this.openSession(saved.current); return;
    }
    if (action === "open") {
      if (!name) { this.toast("用法：/layout open <名称>"); return; }
      void this.restoreLayout(name); return;
    }
    if (command.length) { this.toast("用法：/layout [save|open|list|delete|session|status] [名称]"); return; }
    void this.restoreLayout();
  }
  async restoreLayout(name = undefined) {
    const status = this.layoutRestoreStatus();
    if (status.attachments || status.outbox) { this.toast("附件或发件箱任务尚未处理，已取消布局恢复"); return false; }
    const saved=readLayout(this, name);
    if (!saved) { this.toast('没有可恢复的本地布局'); return false; }
    this.zoomWindow=false; this.winTree=saved.tree;
    this.sidebarWanted=saved.sidebar!==false;
    if (Number.isFinite(saved.width)) this.sidebarWidth=saved.width;
    this.lastMainLeaf=this.focusedLeaf=this.#mainLeaves().find(l=>l.sessionId===saved.current) ?? null;
    this.layout();
    await this.openSession(saved.current);
    if (this.currentSession===saved.current) this.setTab(this.lastMainLeaf?.mainTab ?? 'chat');
    // `openSession()` intentionally follows the live tail. Restore an explicitly
    // parked position only after the opening history page has established the
    // current line geometry; follow=true continues to mean “stay at the tail”.
    for (const leaf of this.#mainLeaves()) {
      if (leaf === this.lastMainLeaf || leaf.follow !== false) continue;
      leaf.scroll = Math.max(0, Number(leaf.scroll) || 0);
      if (leaf.sessionId === this.currentSession) {
        this.chat.view.follow = false;
        this.chat.view.anchorLock = null;
        this.chat.view.scrollY = Math.min(this.chat.view.maxScroll(), leaf.scroll);
      }
    }
    for (const leaf of this.#mainLeaves()) this.windowViews.refresh(leaf,Date.now());
    if (status.drafts) this.toast("布局已恢复 · 未保存草稿仍保留在原会话窗口");
    return true;
  }

  splitWindow(dir) {
    this.#ensureWinTree();
    this.zoomWindow = false;
    const leaf = this.focusedLeaf ?? (this.focusedWindow === "list" ? this.#leafList() : this.#mainLeaves()[0]);
    if (!leaf) { this.toast("请先打开一个会话"); return false; }
    if (this.#leaves().length >= 8) { this.toast("窗口已达上限 (8)"); return false; }
    if (this.#leafDepth(this.winTree, leaf) >= 4) { this.toast("分屏嵌套已达深度上限 (4)"); return false; }
    const r = this.#layoutLeaves().panes.get(leaf);
    if (!r || leaf.kind !== 'main') { this.toast('请先聚焦主窗口'); return false; }
    if ((dir === "right" || dir === "left") && r.w < 40 * 2 + 1) { this.toast("空间不足：分屏后各窗口需 ≥40 列"); return false; }
    if ((dir === "up" || dir === "down") && r.h < 12 * 2 + 1) { this.toast("空间不足：分屏后各窗口需 ≥12 行"); return false; }
    const newLeaf = { type: "leaf", kind: "main", id: `m${Date.now()}`, sessionId: null, mainTab: "chat" };
    const node = { type: "split", dir, a: leaf, b: newLeaf, ratio: 0.5 };
    this.#replaceLeaf(leaf, node);
    this.windowViews.park(leaf);
    this.focusedLeaf = newLeaf;
    this.lastMainLeaf = newLeaf;
    this.focusedWindow = "main";
    void this.#adoptBlankSession(newLeaf);
    this.layout();
    this.redraw();
    return true;
  }
  /** Close the focused main window (p c). Never deletes the session; if no
   *  main window remains, a fresh blank-session main window appears. */
  closeWindow() {
    if (!this.winTree) { this.toast("还没有可分屏窗口"); return false; }
    const leaf = this.focusedLeaf ?? (this.focusedWindow === "list" ? this.#leafList() : this.#mainLeaves()[0]);
    if (!leaf || leaf.kind === "list") { this.toast("不能关闭会话列表"); return false; }
    const closedSession = leaf.sessionId;
    this.winTree = this.#prune(this.winTree, leaf);
    const mains = this.#mainLeaves();
    if (mains.length === 0) {
      const blank = { type: "leaf", kind: "main", id: `m${Date.now()}`, sessionId: null, mainTab: "chat" };
      const list = this.#leafList();
      this.winTree = list ? { type: "split", dir: "right", a: list, b: blank } : blank;
      this.focusedLeaf = blank;
      this.lastMainLeaf = blank;
      void this.#adoptBlankSession(blank);
    } else {
      this.#focusLeaf(mains[0]);
    }
    this.toast(closedSession ? `已关闭窗口（会话保留在侧栏）` : "已关闭窗口");
    this.layout();
    this.redraw();
    return true;
  }
  /** A blank session for a new window (reuse drafts like newSessionIn). */
  async #adoptBlankSession(leaf) {
    try {
      const used = new Set(this.#mainLeaves().map(l => l.sessionId));
      const blanks = this.sessions.filter((s) => s.blank && !s.running && s.sessionId !== this.currentSession && !used.has(s.sessionId));
      const cwd = this.sessions.find(s=>s.sessionId===this.currentSession)?.cwd ?? this.launchCwd ?? process.cwd();
      const blank = blanks.find((s) => s.cwd === cwd);
      const { sessionId } = blank ?? await this.api.call("session.create", { cwd });
      if (typeof sessionId !== "string" || !sessionId) throw new Error("Host 未返回会话 ID");
      if (!this.#contains(this.winTree,leaf) || leaf.sessionId) return;
      leaf.sessionId = sessionId;
      if (leaf === this.lastMainLeaf && leaf.sessionId === sessionId) {
        if (!this.sessions.some(s => s.sessionId === sessionId)) this.sessions.push({ sessionId, cwd });
        void this.openSession(sessionId);
        this.setTab('chat');
      } else this.windowViews.refresh(leaf,Date.now());
      await this.refreshSessions({ fresh: !blank });
    } catch (e) {
      if (!this.#contains(this.winTree,leaf) || leaf.sessionId) return;
      const other = this.#mainLeaves().find(l => l !== leaf && l.sessionId);
      if (other) {
        this.winTree = this.#prune(this.winTree, leaf);
        if (leaf === this.lastMainLeaf) this.#focusLeaf(other);
      } else if (leaf === this.lastMainLeaf) leaf.sessionId = this.currentSession;
      this.layout(); this.toast(`新建会话失败: ${e.message}`);
    }
  }
  /** Focus the given leaf (tree-aware). */
  #focusLeaf(leaf) {
    if (!leaf) return;
    if (leaf.kind === 'main' && this.lastMainLeaf !== leaf) this.windowViews.park(this.lastMainLeaf);
    this.focusedLeaf = leaf;
    if (leaf.kind === "list") {
      this.focusedWindow = "list";
      this.focus(this.sidebar);
    } else {
      this.focusedWindow = "main";
      this.lastMainLeaf = leaf;
      const tab = leaf.mainTab ?? "chat";
      if (leaf.sessionId && leaf.sessionId !== this.chat.sessionId) void this.openSession(leaf.sessionId);
      if (tab !== this.mainTab) this.setTab(tab);
      else { const pane = this.paneWidget(); this.focus(pane ?? this.chat); }
      this.layout();
    }
    this.redraw();
  }

  #hitSplitSeparator(x, y) { return dividerAt(this.#layoutLeaves(),x,y); }

  /** Prefix rows for the panel reference page — THE SAME table the engine
   *  dispatches (single source of truth; chars from prefixKeys config). */
  prefixRowsData() {
    const k = prefixKeys();
    const t = this.#prefixTables().main;
    const meta = [
      ["search", "跨会话全文搜索", "Ctrl+F 已释放"],
      ["history", "输入历史搜索（可筛选）", "最近 50 条提问"],
      ["rewind", "回退（分支会话 + 原消息回填）", "/rewind"],
      ["model", "切换模型", "Ctrl+M 已释放"],
      ["theme", "配色主题", "/theme"],
      ["permission", "权限模式（沙箱 + 审批）", "F8 已释放"],
      ["config", "打开配置文件（改 prefixKeys 前缀键）", "Ctrl+K"],
      ["help", "帮助（按场景）", "Shift+/ 或前缀 ?"],
      ["editor", "外部编辑器编辑输入", "$VISUAL · 非零退出保留原稿"],
      ["panes", "窗格/分屏子表", "p r/l/u/n/c（NORMAL 亦可用）"],
    ];
    return meta
      .filter(([action]) => t.entries[k[action]])
      .map(([action, desc, hint]) => [k[action], desc, hint, () => { this.closeOverlay(); t.entries[k[action]](); }]);
  }

  /** Public window-tree inspection (tests/diagnostics). */
  splitLeaves() { return this.#leaves(); }
  mainLeafCount() { return this.#mainLeaves().length; }

  get dshLabel() { return `DSH ${this.dshSource}`; }

  resolveDshVersion(host, local = installedDshVersion) {
    const version = releaseVersion(host?.dshVersion ?? host?.runtimeVersion ?? host?.version);
    if (version) {
      this.dshVersion = version;
      this.dshSource = 'Host';
    } else if (this.dshVersion === 'unknown') {
      this.dshVersion = local();
      this.dshSource = '本机 CLI';
    }
  }

  async checkUpdates(target = null, notify = false) {
    const specs = {
      dsh: { package: "@deepseek-ai/dsh", current: this.dshVersion, label: this.dshLabel },
      tui: { package: "dsh-neotui", current: TUI_VERSION, label: "dsh-neotui" },
    };
    const keys = target ? [target] : Object.keys(specs);
    await Promise.all(keys.map(async (key) => {
      const spec = specs[key];
      if (!spec) return;
      if (spec.current === 'unknown') {
        if (notify) this.toast('当前版本未知，无法检查更新');
        return;
      }
      this.versionChecks[key] = { state: "checking", latest: null };
      this.redraw();
      try {
        const latest = await this.versionFetcher(spec.package);
        const comparison = compareSemver(spec.current, latest);
        const state = comparison === null ? (latest === spec.current ? "current" : "update") : comparison < 0 ? "update" : "current";
        this.versionChecks[key] = { state, latest };
        if (notify) this.toast(state === "current" ? `${spec.label} 已是最新版本 ${spec.current}` : `${spec.label} 可更新: ${spec.current} → ${latest}`);
      } catch (error) {
        this.versionChecks[key] = { state: "error", latest: null };
        if (notify) this.toast(`${spec.label} 更新检查失败: ${error.message}`);
      }
      this.redraw();
    }));
  }

  /** Chat → trajectory: open the trajectory panel at the step containing a
   *  chat node (right-click menu), loading older steps on demand. */
  async jumpToTrajectoryNode(nodeIdx) {
    if (!this.currentSession) { this.toast("先打开一个会话"); return; }
    const node = this.chat.nodes[nodeIdx];
    if (!node) { this.toast("消息不存在"); return; }
    if (!this.trajectoryPanel) this.trajectoryPanel = new TrajectoryPanel(this);
    this.setMode("trajectory"); // also kicks load(currentSession)
    await this.trajectoryPanel.focusMessage(node.id ?? null);
  }

  /** Trajectory → chat: switch back to the chat view scrolled at the message
   *  the step belongs to (right-click menu). */
  jumpToChatStep(si) {
    const step = this.trajectoryPanel?.steps?.[si];
    if (!step) { this.toast("该步骤不可用"); return; }
    let messageId = null;
    for (const e of step.events) {
      const d = e.data ?? {};
      const id = d.id ?? d.message?.id;
      if (id) { messageId = id; break; }
    }
    if (!messageId) { this.toast("该步骤没有关联消息 ID"); return; }
    this.setMode("chat");
    const idx = this.chat.nodes.findIndex((n) => n.id === messageId);
    if (idx >= 0 && this.chat.jumpToNode(idx)) {
      this.toast(`已转跳到消息 ${messageId.slice(0, 8)}`);
    } else {
      this.toast(idx >= 0 ? "该消息在更早的记录中（PgUp 加载后再试）" : "对应消息不在已加载的对话窗口");
    }
  }

  toggleSidebar() {
    this.sidebarWanted = !this.sidebarWanted;
    this.layout();
    this.toast(this.sidebarVisible ? "侧栏显示（Ctrl+B 隐藏）" : (this.sidebarWanted ? "终端较窄，侧栏已自动隐藏" : "侧栏隐藏（Ctrl+B 恢复）"));
    if (this.sidebarVisible) this.focus(this.sidebar);
    else this.focus(this.chat);
    this.redraw();
  }

  focus(w) {
    this.focused = w;
    if (this.sidebar) this.sidebar.focused = w === this.sidebar;
    if (this.chat?.input) this.chat.inputActive = w === this.chat.input;
    // The focused window follows what is actually focused: the session list when
    // the sidebar is focused, the main window for chat / its input / the active
    // tab's pane. Overlays (modal) never change the focused window.
    if (w === this.sidebar) {
      this.focusedWindow = 'list';
      if (this.winTree) this.focusedLeaf = this.#leafList();
    } else if (w === this.chat || w === this.chat?.input || w === this.paneWidget()) {
      this.focusedWindow = 'main';
      if (this.lastMainLeaf) this.focusedLeaf = this.lastMainLeaf;
    }
  }

  openMenu(items, ev) {
    const w = Math.max(16, Math.min(40, ...items.map((i) => strWidth(i.label) + 6)));
    const h = items.length + 2;
    const x = Math.max(0, Math.min(ev.x, this.screen.w - w));
    const y = Math.max(0, Math.min(ev.y, this.screen.h - h - 1));
    this.menu = new Menu({ x, y, w, h, items, onAction: (it) => { this.menu = null; if (it) it.action?.(); this.redraw(); } });
    this.redraw();
  }

  closePopup() { this.popup = null; this.#showNextPrompt(); this.redraw(); }

  #promptKey(type, frame) {
    return `${type}:${frame.__rpcId ?? frame.rpcId ?? frame.approvalId ?? frame.questions?.map((q) => q.id).join("|") ?? frame.sessionId}`;
  }

  #enqueuePrompt(type, frame) {
    const key = this.#promptKey(type, frame);
    if (this.activePrompt?.key === key || this.promptQueue.some((p) => p.key === key)) return;
    this.promptQueue.push({ type, frame, key });
    this.#showNextPrompt();
  }

  #showNextPrompt() {
    if (this.activePrompt || this.popup) return;
    const next = this.promptQueue.shift();
    if (!next) return;
    this.activePrompt = next;
    const frame = { ...next.frame, rpcId: next.frame.__rpcId ?? next.frame.rpcId };
    this.popup = next.type === "approval/requested" ? new ApprovalPopup({ app: this, frame }) : new QuestionPopup({ app: this, frame });
    this.redraw();
  }

  finishPrompt() {
    this.activePrompt = null;
    this.popup = null;
    this.#showNextPrompt();
    this.redraw();
  }

  #dismissPrompt(frame) {
    const rpcId = frame.questionRpcId ?? frame.__rpcId ?? frame.rpcId;
    const approvalId = frame.approvalId;
    const match = (p) => (rpcId && (p.frame.__rpcId ?? p.frame.rpcId) === rpcId) || (approvalId && p.frame.approvalId === approvalId);
    if (this.activePrompt && match(this.activePrompt)) { this.activePrompt = null; this.popup = null; }
    this.promptQueue = this.promptQueue.filter((p) => !match(p));
    this.#showNextPrompt();
  }

  toast(msg) {
    this.toastMsg = msg;
    this.toastUntil = Date.now() + 3000;
    this.redraw();
  }

  setStatus(msg) { this.statusMsg = msg; this.redraw(); }
  /** Live-frame fan-out into the active main-area pane. The subagent pane
   *  reloads (throttled); the tasks pane repaints (it reads live data). */
  notifyPaneLive(kind) {
    if (kind === "subagent" && this.mainTab === "subagent") {
      const page = this.subagentPane;
      if (page && typeof page.reload === "function") page.reload();
    } else if (kind === "tasks" && this.mainTab === "tasks") {
      this.redraw();
    }
  }

  setJobs(jobs, sessionId = null) {
    // snapshot buffered per session: the mux baseline arrives at connect
    // time, possibly before the chat opens that session
    if (sessionId != null) this.jobsBySession.set(sessionId, jobs);
    if (sessionId == null || sessionId === this.currentSession) this.jobs = jobs;
    this.layout();
    this.redraw();
  }

  #startPolling() {
    // Self-rescheduling so the interval actually tracks run state (a fixed
    // setInterval would freeze at the idle 1500ms forever).
    const tick = () => {
      const delay = this.pollTick();
      this.pollTimer = setTimeout(tick, delay);
    };
    this.pollTimer = setTimeout(tick, 500);
  }

  /** session.list is expensive (~100ms) and 0.1.5 forwards no workspace event,
   *  so the list refreshes on a timer: fast while the 会话列表 window holds
   *  focus, otherwise the long-standing ~5s. */
  listRefreshMs() { return this.focusedWindow === "list" ? LIST_REFRESH_FOCUSED_MS : LIST_REFRESH_MS; }

  /**
   * One polling tick. The live transcript rides `session/follow`, so this only
   * gates the tail-poll safety net (ChatView.pollTailTick) and drives the
   * adaptive session-list refresh; entering the 会话列表 window refreshes at
   * once, because that is the moment the user actually reads it.
   * @returns {number} delay (ms) until the next tick.
   */
  pollTick(now = Date.now()) {
    this.chat.pollTailTick(now);
    if (this.winTree && !this.fullBuffer && !this.searchActive) for (const leaf of this.#mainLeaves()) this.windowViews.refresh(leaf,now);
    const enteredList = this.focusedWindow === "list" && this.lastPollFocus !== "list";
    this.lastPollFocus = this.focusedWindow;
    if (enteredList || now - this.lastListRefresh >= this.listRefreshMs()) {
      this.lastListRefresh = now;
      this.refreshSessions();
      this.refreshSubagentStats();
      this.notifyPaneLive("subagent");
    }
    return this.chat.pollSlow ? 2000 : (this.chat.running ? 500 : 1500);
  }

  async init({ resume, cwd } = {}) {
    this.launchCwd = cwd;
    // On a single-socket operator connection, workspace.list itself opens the
    // mux. Install handlers before the first read so the baseline isn't lost.
    this.api.onFrame = (frame) => this.#onFrame(frame);
    this.api.onHostFrame = (frame) => this.#onHostFrame(frame);
    this.api.onStateChange = (s, info) => {
      const prev = this.connState;
      const summary = this.connectionHistory.update(s, info);
      this.connState = s; this.connectionInfo = info; this.redraw();
      this.connectionSummary = summary ?? this.connectionHistory.last;
      if (s === 'connected' && !['connected','connecting'].includes(prev)) {
        const message = formatConnectionSummary(summary) || '已恢复连接';
        this.toast(message);
        this.term?.notify?.('DSH TUI', message);
        void this.refreshSessions();
      }
    };
    let host;
    try {
      host = await this.api.call("host.describe");
      this.provider = host.provider ?? "";
      this.model = host.model ?? "";
    } catch (e) { this.log(`[app] host.describe: ${e.message}`); }
    this.resolveDshVersion(host);
    if (loadTuiConfig().checkUpdates !== false && !privacySettings().incognito) void this.checkUpdates();
    await this.refreshSessions();
    this.endWorkspaceFollow = this.api.followWorkspaces?.(snapshot => {
      this.workspaceSnapshot = snapshot;
      if (!snapshot) return;
      this.workspaceItems = snapshot.items;
      this.archivedSessionIds = snapshot.archivedSessionIds;
      this.sidebar.setData(this.workspaceItems, this.sessions, this.archivedSessionIds, this.currentSession);
      this.redraw();
    });
    // A /restart handoff carries the session to reopen: resume it instead of
    // minting a fresh blank session (which was leaking a stray "new session"
    // into 未分组 on every restart).
    const resumeId = process.env.DSH_TUI_RESUME_SESSION;
    if (resume) {
      await this.openSession(resume);
    } else if (resumeId && this.sessions.some((s) => s.sessionId === resumeId)) {
      await this.openSession(resumeId);
      const scroll = Number(process.env.DSH_TUI_RESUME_SCROLL);
      if (Number.isFinite(scroll)) { this.chat.view.follow = process.env.DSH_TUI_RESUME_FOLLOW === "1"; this.chat.view.scrollY = this.chat.view.follow ? this.chat.view.maxScroll() : Math.max(0, Math.min(this.chat.view.maxScroll(), scroll)); }
    } else if (!this.currentSession && loadTuiConfig().restoreLayout === true && await this.restoreLayout()) {
      // Explicit --session and /restart take precedence over saved layouts.
    } else if (!this.currentSession) {
      // Open on a blank session at the launch directory (reusing an existing
      // draft when available) so the blank-session homepage shows immediately
      // instead of a fully empty chat area.
      await this.newSessionIn(null);
    }
    this.api.connectMux();
    this.api.connectHost();
    this.#startPolling();
    // WezTerm ships with enable_kitty_keyboard = false: the terminal ignores
    // our CSI > 1u request AND the CSI ? u query, so Shift+Enter arrives as a
    // plain CR (indistinguishable from Enter). Detect the dead query and say
    // so once, instead of letting Shift+Enter silently submit.
    if (this.term?.kitty && !this.term?.kittyActive) {
      setTimeout(() => {
        if (!this.term?.kittyActive) {
          this.toast("终端未开启 kitty 键盘协议：Shift+Enter 换行不可用（可用 Ctrl+J）。WezTerm 请在配置中设置 enable_kitty_keyboard = true 后重启终端");
        }
      }, 1500);
    }
  }

  refreshSessions({ fresh = false } = {}) {
    // A slow Host must still get to publish its answer before the next poll.
    // But a read that began before session.create cannot establish the new
    // session's cwd. Queue one post-mutation read, sharing it across waiters.
    if (fresh && this.sessionsInFlight) return this.sessionsInFlight.then(() => this.refreshSessions());
    return this.sessionsInFlight ??= this.#readSessions().finally(() => { this.sessionsInFlight = null; });
  }

  async #readSessions() {
    const seq = ++this.refreshSessionsSeq;
    try {
      const [list, workspaces] = await Promise.all([
        this.api.call("session.list"),
        this.workspaceSnapshot ?? this.api.call("workspace.list").catch((error) => {
          // 0.1.5 removed workspace/list; its replacement (workspace/follow) may
          // still be missing on a stripped host. Sessions then render ungrouped.
          this.api.degrade?.("workspace-list", `工作区分组不可用（${error?.message ?? error}），保留上次结果`);
          return { items: this.workspaceItems, archivedSessionIds: this.archivedSessionIds };
        }),
      ]);
      if (seq !== this.refreshSessionsSeq) return;
      this.sessions = [...list.items].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
      if (this.currentSession) this.term?.setTitle?.(this.titleOf());
      this.notifications.onSessions(this.sessions);
      this.workspaceItems = (this.workspaceSnapshot ?? workspaces).items ?? [];
      this.archivedSessionIds = (this.workspaceSnapshot ?? workspaces).archivedSessionIds ?? [];
      this.sidebar.setData(this.workspaceItems, this.sessions, this.archivedSessionIds, this.currentSession);
      this.redraw();
    } catch (e) {
      this.toast(`会话列表加载失败: ${e.message}`);
    }
  }

  /** Frame injection entry (tests & external callers): routes through the
   *  private handler so the live fan-out is exercised exactly like the wire. */
  deliverFrame(frame) { this.#onFrame(frame); }

  #onFrame(frame) {
    this.injectFrame(frame);
  }

  /** Public entry for frame injection (scripted tests, future RPC). */
  injectFrame(frame) {
    if (frame.type === "session/event" && frame.sessionId === this.interruptConfirm?.sessionId && frame.event?.type === "turn/start") this.interruptConfirm = null;
    this.notifications.onFrame(frame);
    switch (frame.type) {
      case "question/requested":
      case "approval/requested": {
        this.#enqueuePrompt(frame.type, frame);
        break;
      }
      case "session/event":
      case "session/title":
      case "session/subscribed":
      case "session/queue":
        if (frame.type === "session/queue" && frame.sessionId) this.queueBySession.set(frame.sessionId, frame.items ?? []);
        if (this.chat.sessionId === frame.sessionId) {
          if (frame.type === "session/queue") {
            this.queueItems = frame.items ?? [];
            if (this.overlay instanceof QueuePanel) this.overlay.syncItems(this.queueItems);
            this.notifyPaneLive("tasks");
          }
          this.chat.onFrame(frame);
        }
        // refresh list on title updates
        if (frame.type === "session/title") {
          if (frame.sessionId === this.currentSession && typeof frame.title === "string") this.term?.setTitle?.(frame.title);
          this.refreshSessions();
        }
        break;
      case "session/jobs":
        // buffer every session's snapshot even before it is opened (the
        // connect-time baseline would otherwise be dropped by the filter
        // below and the footer would stick at "0已完成")
        this.setJobs(frame.jobs ?? [], frame.sessionId ?? null);
        this.notifyPaneLive("tasks");
        if (this.chat.sessionId === frame.sessionId) this.chat.onFrame(frame);
        break;
      case "session/projection": {
        if (frame.sessionId) {
          const cached = { ...(this.projectionsBySession.get(frame.sessionId) ?? {}) };
          cached[frame.key] = frame.value;
          this.projectionsBySession.set(frame.sessionId, cached);
          if (frame.sessionId === this.currentSession && frame.key === "title" && typeof frame.value === "string") this.term?.setTitle?.(frame.value);
        }
        if (frame.sessionId && frame.sessionId !== this.currentSession) break;
        this.projections[frame.key] = frame.value;
        if (frame.key === "tokenUsage") this.tokenUsage = frame.value;
        // Every bottom dock projection can change the transcript viewport.
        // Reflow immediately so the tail remains reachable above fixed docks.
        if (["todos", "goal", "subagent"].includes(frame.key)) this.chat.inputChanged();
        if (["todos", "goal"].includes(frame.key) && this.overlay instanceof GoalPanel) this.overlay.sync();
        if (frame.key === "subagent") this.notifyPaneLive("subagent");
        break;
      }
      case "approval/resolved":
      case "question/resolved":
        this.#dismissPrompt(frame);
        this.log(`[frame] ${frame.type}`);
        break;
      case "stream/error":
        this.log(`[frame] ${frame.type}`);
        this.toast(`实时流错误: ${frame.message ?? frame.error?.message ?? "未知错误"}`);
        break;
      default:
        this.log(`[frame] unknown: ${frame.type}`);
    }
    this.redraw();
  }

  /** Public entry for host-frame injection (scripted tests). */
  hostFrame(frame) { this.#onHostFrame(frame); }

  #onHostFrame(frame) {
    if (frame.type === "host/session-status" && frame.sessionId === this.interruptConfirm?.sessionId && !frame.running) this.interruptConfirm = null;
    this.notifications.onFrame(frame);
    if (frame.type === "host/session-added" || frame.type === "host/session-removed") {
      this.refreshSessions();
    } else if (frame.type === "host/session-status") {
      const session = this.sessions.find((s) => s.sessionId === frame.sessionId);
      if (session) session.running = frame.running;
      if (frame.sessionId === this.currentSession) this.chat.running = frame.running || this.chat.nodes.some((n) => n.kind === "turn-progress" && n.streaming);
      this.sidebar.setData(this.workspaceItems ?? [], this.sessions, this.archivedSessionIds ?? [], this.currentSession);
    } else if (["host/workspace-changed", "host/workspace-removed", "host/workspace-order-changed", "host/archived-sessions-changed"].includes(frame.type)) {
      // Other clients (or the daemon itself) mutate workspaces / archives;
      // refresh immediately instead of waiting for the next poll tick.
      this.refreshSessions();
    } else if (frame.type === "host/agent-error") {
      const title = this.sessions.find((s) => s.sessionId === frame.sessionId)?.projections?.values?.title ?? frame.sessionId.slice(0, 8);
      this.toast(`会话出错（${title}）: ${frame.message}`);
    } else if (frame.type === "stream/error") {
      this.toast(`实时流错误: ${frame.error?.message ?? frame.message ?? "未知错误"}`);
    }
    this.redraw();
  }

  sessionMenu(item, ev) {
    const s = item.data;
    this.openMenu([
      { label: "打开", action: () => this.openSession(s.sessionId) },
      { label: this.sessionLibrary.get(s.sessionId).pinned ? '取消置顶' : '置顶', action: () => this.sessionLibrary.togglePin(s.sessionId) },
      { label: this.sessionLibrary.get(s.sessionId).starred ? '取消收藏' : '收藏', action: () => this.sessionLibrary.toggleStar(s.sessionId) },
      { label: "重命名", action: () => this.renameSession(s) },
      { label: "上移", action: () => this.moveSession(s, -1) },
      { label: "下移", action: () => this.moveSession(s, 1) },
      { label: s.running ? "停止运行" : "继续对话", action: () => s.running ? this.cancelSession(s) : this.openSession(s.sessionId) },
      { label: "复制会话 ID", action: () => this.copyText(s.sessionId) },
      { label: "分叉会话", action: () => this.forkSession(s) },
      { label: "导出日志 (zip)", action: () => this.exportSession(s) },
      { label: "归档会话…", action: () => this.archiveSession(s) },
      { label: "新建会话", action: () => this.newSession() },
    ], ev);
  }

  /** Move a session up/down within its workspace (durable display order). */
  async moveSession(sess, delta) {
    const ws = this.workspaceItems?.find((w) => (w.sessionIds ?? []).includes(sess.sessionId));
    if (!ws) { this.toast("该会话不在工作区内"); return; }
    const ids = ws.sessionIds;
    const idx = ids.indexOf(sess.sessionId);
    if (idx < 0) return;
    const target = idx + delta;
    if (target < 0 || target >= ids.length) return;
    // insert before ids[target] for up; before ids[target+1] (or append) for down
    const beforeSessionId = delta === -1 ? ids[target] : (target + 1 < ids.length ? ids[target + 1] : undefined);
    try {
      await this.api.call("workspace.insertSessionBefore", {
        workspaceId: ws.workspaceId, sessionId: sess.sessionId,
        ...(beforeSessionId !== undefined ? { beforeSessionId } : {}),
      });
      await this.refreshSessions();
    } catch (e) { this.toast(`移动失败: ${e.message}`); }
  }

  /** Move a workspace up/down in the durable display order. */
  async moveWorkspace(node, delta) {
    const ws = this.workspaceItems?.find((w) => w.workspaceId === node.workspaceId);
    if (!ws || !this.workspaceItems) { this.toast("找不到工作区"); return; }
    const ids = this.workspaceItems.map((w) => w.workspaceId);
    const idx = ids.indexOf(ws.workspaceId);
    if (idx < 0) return;
    const target = idx + delta;
    if (target < 0 || target >= ids.length) return;
    const beforeWorkspaceId = delta === -1 ? ids[target] : (target + 1 < ids.length ? ids[target + 1] : undefined);
    try {
      await this.api.call("workspace.insertBefore", {
        workspaceId: ws.workspaceId,
        ...(beforeWorkspaceId !== undefined ? { beforeWorkspaceId } : {}),
      });
      await this.refreshSessions();
    } catch (e) { this.toast(`移动工作区失败: ${e.message}`); }
  }

  /** Yazi-style folder picker → workspace.create. */
  addWorkspace() {
    const session = this.sessions.find((s) => s.sessionId === this.currentSession);
    const picker = new UploadPicker(this, {
      startPath: session?.cwd ?? process.cwd(), selectDirectories: true,
      onPickDirectory: async (path) => {
        try { await this.api.call("workspace.create", { path }); await this.refreshSessions(); this.overlay = null; this.focus(this.chat); this.toast(`已添加工作区: ${path}`); }
        catch (e) { this.overlay = picker; this.focus(picker); this.toast(`添加失败: ${e.message}`); }
        this.redraw();
      },
      onCancel: () => { this.overlay = null; this.focus(this.chat); this.redraw(); },
    });
    this.overlay = picker; this.focus(picker); this.redraw();
  }

  renameSession(s) {
    this.closeOverlay();
    const input = new Input({ x: 2, y: this.screen.h - 3, w: this.screen.w - 4, h: 1, prompt: "标题: ", allowEmptyEnter: true, onEnter: () => this.#commitRename(s, input) });
    input.setValue(s.projections?.values?.title ?? "", { select: true });
    this.renameInput = input;
    this.popup = new Popup({
      x: 1, y: this.screen.h - 4, w: this.screen.w - 2, h: 3, title: "重命名会话",
      lines: [], buttons: [{ label: "保存", action: "save" }, { label: "取消", action: "cancel" }],
      onAction: (btn) => {
        if (btn.action === "save") this.#commitRename(s, input);
        else this.#closeRename();
      },
    });
    this.focus(input);
    this.redraw();
  }

  #commitRename(s, input) {
    const title = input.value.trim();
    if (title === "") { this.toast("标题不能为空"); return; }
    this.api.call("session.rename", { sessionId: s.sessionId, title })
      .then(() => { if (this.renameInput === input) this.#closeRename(); this.refreshSessions(); })
      .catch((e) => this.toast(`重命名失败: ${e.message}`));
  }

  #closeRename() {
    this.popup = null;
    this.renameInput = null;
    this.#showNextPrompt();
    this.focus(this.chat);
    this.redraw();
  }

  archiveSession(session) {
    this.closeOverlay();
    const popup = new Popup({ x: Math.max(1, Math.floor(this.screen.w / 2) - 30), y: Math.max(1, Math.floor(this.screen.h / 2) - 3), w: Math.min(60, this.screen.w - 2), h: 7, title: "归档会话", lines: [[{ t: " 会话将从工作区和未分组列表隐藏；日志不会删除。", fg: T.TXT }]], buttons: [{ label: "取消", action: "cancel" }, { label: "确认归档", action: "archive" }], onAction: (btn) => {
      if (btn.action !== "archive") { this.closeOverlay(); return; }
      this.api.call("workspace.archiveSession", { sessionId: session.sessionId }).then(() => { this.closeOverlay(); this.toast("会话已归档"); this.refreshSessions(); }).catch((e) => this.toast(`归档失败: ${e.message}`));
    } });
    this.overlay = popup; this.focus(popup); this.redraw();
  }

  deleteWorkspace(group) {
    this.closeOverlay();
    const popup = new Popup({
      x: Math.max(1, Math.floor(this.screen.w / 2) - 34), y: Math.max(1, Math.floor(this.screen.h / 2) - 4), w: Math.min(68, this.screen.w - 2), h: 8,
      title: "删除工作区注册", lines: [
        [{ t: ` 删除“${truncate(group.title, 42)}”？`, fg: T.WARN, bold: true }],
        [{ t: " 仅移除 TUI/WebUI 中的工作区注册。", fg: T.TXT }],
        [{ t: " 目录、用户文件和会话日志不会删除；会话将进入“未分组”。", fg: T.FAINT }],
      ], buttons: [{ label: "取消", action: "cancel" }, { label: "确认删除", action: "delete" }],
      onAction: (btn) => {
        if (btn.action !== "delete") { this.closeOverlay(); return; }
        this.api.call("workspace.delete", { workspaceId: group.workspaceId })
          .then(() => { this.closeOverlay(); this.toast("工作区注册已删除，文件和会话均已保留"); this.refreshSessions(); })
          .catch((e) => this.toast(`删除工作区失败: ${e.message}`));
      },
    });
    this.overlay = popup; this.focus(popup); this.redraw();
  }

  renameWorkspace(group) {
    this.closeOverlay();
    const input = new Input({ x: 2, y: this.screen.h - 3, w: this.screen.w - 4, h: 1, prompt: "工作区: ", allowEmptyEnter: true, onEnter: () => this.#commitWorkspaceRename(group, input) });
    input.setValue(group.title, { select: true });
    this.renameInput = input;
    this.focus(input);
    this.popup = new Popup({
      x: 1, y: this.screen.h - 4, w: this.screen.w - 2, h: 3, title: "重命名工作区",
      lines: [], buttons: [{ label: "保存", action: "save" }, { label: "取消", action: "cancel" }],
      onAction: (btn) => {
        if (btn.action === "save") this.#commitWorkspaceRename(group, input);
        else this.#closeRename();
      },
    });
    this.redraw();
  }

  #commitWorkspaceRename(group, input) {
    const title = input.value.trim();
    if (title === "") { this.toast("标题不能为空"); return; }
    this.api.call("workspace.rename", { workspaceId: group.workspaceId, title })
      .then(() => { if (this.renameInput === input) this.#closeRename(); this.refreshSessions(); })
      .catch((e) => this.toast(`重命名失败: ${e.message}`));
  }

  contextCandidates() { return this.chat?.contextCandidates?.() ?? []; }
  sideQuestion(question) { return askSideQuestion(this, question); }

  /** Insert untrusted side-question output into the local draft only. This
   * never submits, calls the Host, or replaces an existing draft. */
  insertDraft(text) {
    const input = this.chat?.input;
    const value = String(text ?? "").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").slice(0, 131072);
    if (!input || !value) { this.toast("侧问没有可插入内容"); return false; }
    input.insert(value);
    this.focus(input);
    this.redraw();
    return true;
  }

  showDiffBuffer() {
    const localRoot = this.localHost ? this.sessions.find(s => s.sessionId === this.currentSession)?.cwd : null;
    const panel = new DiffPanel(this, { localRoot });
    this.openFullBuffer(panel); void panel.load();
  }

  /** Scenario help: `?` (Shift+/) routes by the focused pane; the prefix
   *  page's `?` reuses the focus recorded when the panel opened. Scrollable
   *  buffer, Esc returns to the source pane. */
  showHelp(forceFocus = null) {
    const focusTarget = forceFocus ?? this.focused;
    const scenario = focusTarget === this.sidebar ? "sidebar" : (focusTarget === this.chat || focusTarget === this.chat.input) ? "chat" : "global";
    const lines = [];
    const pushTitle = (t) => lines.push([{ t: " " + t, fg: T.PURPLE, bg: T.PANEL, bold: true }]);
    const pushRow = (a, d) => lines.push([{ t: `  ${a}`, fg: T.ACCENT, bg: T.PANEL, bold: true }, { t: ` ${d}`, fg: T.TXT, bg: T.PANEL }]);
    const kb = keyBindings();
    if (scenario === "sidebar") {
      pushTitle("会话树（侧栏）帮助");
      pushRow("↑/↓", "选择会话 / 分组       Enter 打开（组=折叠/展开）");
      pushRow("Space", "组: 折叠/展开并回到组顶点");
      pushRow("p", "会话预览卡片（纯开关，焦点不离开；↑↓ 跟随）");
      pushRow("Tab", "切换侧栏与主窗口");
      pushRow("h j k l", "收起或回组 / 下一项 / 上一项 / 展开       gg / G 首尾");
      pushRow("Ctrl+R", "会话菜单（重命名/移动/归档/删除/分叉/导出）");
      pushRow("[ / ]", "把会话移入上一/下一分组");
      pushRow("n", "新建会话（优先复用空白草稿）");
      pushRow("Ctrl+O", "附件管理器 / 文件选择器");
    } else if (scenario === "chat") {
      pushTitle("对话场景帮助");
      pushRow(`${kb.insert.key} / Esc`, "进入输入 / 回到 NORMAL；Enter 发送，Ctrl+J 换行");
      const leader = loadTuiConfig().leaderKey;
      pushRow(`${!leader || leader === ' ' ? 'Space' : leader} / :`, `快捷导航 / 模糊命令面板；${kb.panel.key} 控制面板`);
      pushRow("gg / G", "跳到首个 / 最新正文块；j/k 移动块，Ctrl+U/D 翻半页");
      pushRow("/ · n / N", "会话内搜索、下一个 / 上一个；Esc 清除高亮");
      pushRow("za / zM / zR", "切换当前折叠 / 全部折叠 / 展开");
      pushRow("p r/l/u/n", "右/左/上/下分屏；p x 交换，p z 最大化，p c 关闭");
      pushRow("p s / p o", "保存 / 恢复布局；Tab 轮转焦点；- 返回搜索或上一会话");
      pushRow("[ / ]", "上一 / 下一提问的终点       Ctrl+E 步跳");
      pushRow("t / b", "全部思考块 / 工具块 展开折叠");
      pushRow("v / Shift+V", "选字符 / 选行；y 复制块或选区（OSC 52）");
      pushRow("Ctrl+R", "块菜单（复制/展开/分叉/文件预览）");
      pushRow("Ctrl+B", "侧栏显示/隐藏");
      pushRow(`?`, `本帮助（${scenario}场景）      双击 Ctrl+C 退出`);
      pushTitle("对话中的常用命令");
      for (const c of SLASH_COMMANDS) pushRow(c.name, `${c.hint ?? ''} ${c.desc}`);
      pushRow("", "Tab：输入中补全路径 / /命令（候选栏 ↑↓ 循环）");
    } else {
      pushTitle("全局约定");
      pushRow("Esc 层级", "输入 → 关命令栏 → 面板；NORMAL Esc 中断回合，INSERT 不打断");
      pushRow("Ctrl+Space", "控制面板 → 前缀页（首屏）");
      pushTitle("前缀键（Ctrl+Space 后按）");
      for (const [k, d, hint] of this.prefixRowsData()) pushRow(k, `${d}${hint ? " · " + hint : ""}`);
      pushRow("Ctrl+P / F9", "命令目录 / 模式选择       Ctrl+G 目标 · Shift+Tab 循环标签");
      pushRow("Ctrl+K / Ctrl+H", "编辑配置 / 上一个标签");
      pushRow("双击 Ctrl+C / Ctrl+Q", "退出 TUI");
      pushRow("? / 前缀页 ?", "本帮助（按场景）");
    }
    const h = Math.min(Math.max(8, lines.length + 2), Math.max(10, this.screen.h - 4));
    const popup = new Popup({
      x: Math.max(0, Math.floor((this.screen.w - Math.min(78, this.screen.w - 4)) / 2)),
      y: Math.max(0, Math.floor(this.screen.h / 2) - Math.floor(h / 2)),
      w: Math.min(78, this.screen.w - 4), h,
      title: `${scenario === "sidebar" ? "侧栏" : scenario === "chat" ? "对话" : "全局"}帮助 · ↑↓ 滚动 · Esc 返回`,
      lines, scrollable: true, buttons: [],
      onAction: () => { this.overlay = null; this.focus(focusTarget ?? this.chat); this.redraw(); },
    });
    this.overlay = popup; this.focus(popup); this.redraw();
  }

  /** External editor for the input draft (Claude-Code Ctrl+G parity, prefix e):
   *  $VISUAL/$EDITOR edits the current draft in a temp file; a clean exit
   *  refills the input, a non-zero exit (:cq) keeps the original draft,
   *  and clearing the file abandons the edit. */
  editExternal() {
    const input = this.chat.input;
    const editor = process.env.VISUAL || process.env.EDITOR || "";
    if (!editor) { this.toast("未设置 $VISUAL/$EDITOR，无法打开外部编辑器"); return; }
    const tmp = join(tmpdir(), `dsh-tui-draft-${randomUUID()}.txt`);
    try { writeFileSync(tmp, input.value, {encoding:'utf8',flag:'wx',mode:0o600}); } catch (e) { this.toast(`草稿写入失败: ${e.message}`); return; }
    const runner = this.externalEditRunner ?? ((file) => {
      const [cmd,...args] = editor.trim().split(/\s+/);
      this.term?.stop?.();
      try {
        const res = spawnSync(cmd, [...args,file], { stdio: 'inherit' });
        if (res.error) throw res.error;
        return res.status ?? 1;
      } finally { this.term?.start?.(); this.screen.prev=null; this.redraw(); }
    });
    let status = 0;
    try { status = Number(runner(tmp) ?? 0); } catch (e) { status = 1; this.toast(`编辑器失败: ${e.message}`); }
    let content = null;
    try { content = readFileSync(tmp, "utf8"); } catch {}
    try { unlinkSync(tmp); } catch {}
    if (status !== 0) { this.toast("编辑器非零退出（:cq）；保留原稿"); return; }
    if (content == null || content.trim() === "") { this.toast("内容为空：放弃编辑"); return; }
    const old = input.value;
    input.setValue(content.replace(/\n$/, ""));
    if (input.value === old) this.toast("内容未变化");
    else { this.focus(input); this.toast("已从外部编辑器回填"); }
    this.redraw();
  }

  /** Input-history search: filterable picker over the last ~50 typed prompts
   *  (persisted), Enter refills the input. Reached from the prefix page (h). */
  showHistorySearch() {
    const merged = [];
    const seen = new Set();
    for (const t of [...this.chat.input.history.slice().reverse(), ...promptHistory(this.drafts.workspace(this.currentSession))]) {
      const s = String(t ?? "").trim();
      if (!s || seen.has(s)) continue;
      seen.add(s); merged.push(s);
    }
    if (!merged.length) { this.toast("还没有输入历史"); return; }
    const items = merged.slice(0, 50).map((t) => ({ label: truncate(t.replace(/\s+/g, " "), 56), hint: "回车填入输入框", text: t }));
    const w = Math.max(1, Math.min(76, this.screen.w - 4)), ph = Math.max(1, Math.min(14, this.screen.h - 4));
    this.overlay = new Picker({
      x: Math.floor((this.screen.w - w) / 2), y: Math.floor((this.screen.h - ph) / 2),
      w, h: ph, title: "输入历史（输入过滤 / ↑↓ 选择 / Esc 取消）",
      items,
      onPick: (it) => {
        this.closeOverlay();
        const input = this.chat.input;
        input.setValue(it.text);
        this.focus(input);
        this.redraw();
      },
      onCancel: () => this.closeOverlay(),
    });
    this.redraw();
  }

  /** Rewind: pick a previous user message, fork the session before that turn,
   *  reopen the branch and put the original message back into the input.
   *  Reached from /rewind (deliberately not a double-Esc global). */
  showRewindPicker() {
    const nodes = this.chat.nodes ?? [];
    const messages = [];
    for (const node of nodes) {
      if (node?.kind !== "user" || node.firstSeq == null) continue;
      const text = (node.blocks ?? []).filter((b) => b?.type === "text").map((b) => b.text ?? "").join("").trim();
      if (!text) continue;
      messages.push({ seq: node.firstSeq, text });
    }
    if (!messages.length) { this.toast("当前会话没有可回退的用户提问"); return; }
    const items = [...messages].reverse().map((m, i) => ({
      label: `${String(messages.length - i).padStart(2, " ")} ${truncate(m.text.replace(/\s+/g, " "), 40)}`,
      hint: `第 ${m.seq} 步`,
      seq: m.seq, text: m.text,
    }));
    const w = Math.max(1, Math.min(76, this.screen.w - 4)), ph = Math.max(1, Math.min(14, this.screen.h - 4));
    this.overlay = new Picker({
      x: Math.floor((this.screen.w - w) / 2), y: Math.floor((this.screen.h - ph) / 2),
      w, h: ph, title: "回退到…（Esc 取消）",
      items,
      onPick: (it) => this.#confirmRewind(it),
      onCancel: () => this.closeOverlay(),
    });
    this.redraw();
  }

  #confirmRewind(it) {
    const title = "确认真回溯？";
    const lines = [`将回退到这条提问所属回合开始之前，并创建分支会话：`, "", `  ${truncate(it.text, Math.min(56, this.screen.w - 10))}`, "", "原消息会放回输入框供修改重发（原会话不变）。"];
    const popup = new Popup({
      x: Math.max(0, Math.floor((this.screen.w - Math.min(72, this.screen.w - 4)) / 2)),
      y: Math.max(0, Math.floor(this.screen.h / 2) - 4), w: Math.min(72, this.screen.w - 4), h: lines.length + 3,
      title, lines, buttons: [{ label: "是 (y)", action: "yes" }, { label: "否 (n)", action: "no" }],
      onAction: (b) => {
        this.closeOverlay();
        if (b?.action === "yes") void this.#executeRewind(it);
        else this.redraw();
      },
    });
    this.overlay = popup; this.focus(popup); this.redraw();
  }

  async #executeRewind(it) {
    const s = this.sessions.find((x) => x.sessionId === this.currentSession);
    if (!s) return;
    if (it.seq <= 1) { this.toast("第一条消息不能作为回退边界"); return; }
    if (this.chat.running || s.running) { this.cancelSession({ sessionId: s.sessionId }); this.toast("已请求中断当前回合…"); await new Promise((r) => setTimeout(r, 600)); }
    try {
      const { sessionId } = await this.api.call("session.fork", { sessionId: s.sessionId, atSeq: it.seq - 1 });
      await this.refreshSessions();
      this.openSession(sessionId);
      const input = this.chat.input;
      if (!input.value) { input.setValue(it.text); this.focus(input); }
      this.toast(`已回退并分支: ${sessionId.slice(0, 8)}；原消息已回到输入框`);
    } catch (e) { this.toast(`回退失败: ${e.message}`); }
  }

  async forkSession(s, atSeq = null) {
    try {
      const { sessionId } = await this.api.call("session.fork", { sessionId: s.sessionId, ...(atSeq != null ? { atSeq } : {}) });
      await this.refreshSessions();
      this.openSession(sessionId);
      this.toast(atSeq != null ? `已分叉到该消息之后: ${sessionId.slice(0, 8)}` : `已分叉: ${sessionId.slice(0, 8)}`);
    } catch (e) { this.toast(`分叉失败: ${e.message}`); }
  }

  async loadFeedback(sessionId = this.currentSession, epoch = this.sessionEpoch) {
    if (!sessionId) return;
    try {
      const res = await this.api.rpcCall("messageFeedback/list", { request: { sessionId } });
      if (sessionId !== this.currentSession || epoch !== this.sessionEpoch) return;
      this.feedbackMap = new Map();
      for (const item of res?.value?.items ?? res?.items ?? []) this.feedbackMap.set(item.messageId, item);
    } catch { this.feedbackMap = new Map(); }
  }

  async feedback(messageId, rating) {
    const existing = this.feedbackMap?.get(messageId);
    try {
      const res = await this.api.rpcCall("messageFeedback/put", {
        request: {
          sessionId: this.currentSession, messageId, rating,
          ifVersion: existing?.version ?? null,
        },
      });
      if (res?.ok === false) {
        this.toast(`反馈失败: ${res.error?.code ?? res.error?.message ?? "unknown"}`);
        return;
      }
      const item = res?.value ?? res;
      this.feedbackMap = this.feedbackMap ?? new Map();
      this.feedbackMap.set(messageId, item);
      this.toast(rating === "positive" ? "已记录 👍" : "已记录 👎");
    } catch (e) { this.toast(`反馈失败: ${e.message}`); }
  }

  async deleteFeedback(messageId) {
    const existing = this.feedbackMap?.get(messageId);
    if (!existing) return;
    try {
      const res = await this.api.rpcCall("messageFeedback/delete", {
        request: { sessionId: this.currentSession, messageId, ifVersion: existing.version },
      });
      if (res?.ok === false) {
        this.toast(`删除反馈失败: ${res.error?.code ?? res.error?.message ?? "unknown"}`);
        return;
      }
      this.feedbackMap.delete(messageId);
      this.toast("已删除反馈");
    } catch (e) { this.toast(`删除反馈失败: ${e.message}`); }
  }

  findInConversation() {
    if (!this.chat.nodes.length) { this.toast("没有会话内容"); return; }
    this.findQuery = null;
    const items = [];
    this.chat.nodes.forEach((node, i) => {
      let text = "";
      if (node.kind === "user") text = node.text ?? node.blocks?.filter(b=>b.type==='text').map(b=>b.text).join(' ') ?? '';
      else if (node.kind === "assistant") {
        text = (node.blocks ?? []).map(b => b.text ?? (b.name ? `[${b.name}]` : '')).join(' ');
      }
      if (text.trim()) items.push({ label: truncate(text.replace(/\s+/g, " "), 60), hint: node.kind, idx: i, keywords: text });
    });
    const w = Math.min(70, this.screen.w - 4), h = Math.min(20, this.screen.h - 4);
    let picker;
    picker = new Picker({
      x: Math.floor((this.screen.w - w) / 2), y: Math.floor((this.screen.h - h) / 2),
      w, h, title: "会话内搜索", items,
      onCancel: () => this.closeOverlay(),
      onPick: (it) => { this.searchQuery = picker.query || null; this.searchQueryTarget = null; this.findResults = picker.filtered().map(i=>i.idx); this.findIndex=this.findResults.indexOf(it.idx); this.closeOverlay(); this.chat.jumpToNode(it.idx); this.chat.queueRebuild(); },
    });
    this.overlay = picker;
    this.redraw();
  }

  showExport() {
    const session = this.sessions.find(s => s.sessionId === this.currentSession);
    if (!session) return this.toast('请先选择会话');
    this.overlay = new ExportPanel(this, session); this.redraw();
  }

  async exportSession(s, format = 'zip', options = {}) {
    this.toast("导出中…");
    try {
      const file = await saveSession(this, s, format, options);
      this.toast(`已导出至本机 → ${file}`);
    } catch (e) { this.toast(`导出失败: ${e.message}`); }
  }

  async cancelSession(s) {
    await this.api.call("session.cancel", { sessionId: s.sessionId }).catch((e) => this.toast(e.message));
    this.refreshSessions();
  }

  /** Session-scoped two-press Esc cancellation. */
  #interruptIfRunning() {
    if (!this.currentSession) return false;
    const running = this.chat.running || !!this.sessions.find((s) => s.sessionId === this.currentSession)?.running;
    if (!running) return false;
    const now = Date.now();
    const pending = this.interruptConfirm;
    if (pending && pending.sessionId === this.currentSession && pending.epoch === this.sessionEpoch && now < pending.until) {
      this.interruptConfirm = null;
      this.cancelSession({ sessionId: pending.sessionId });
      this.toast("已请求中断当前回合");
      return true;
    }
    this.interruptConfirm = { sessionId: this.currentSession, epoch: this.sessionEpoch, until: now + 2500 };
    this.toastMsg = null;
    this.redraw();
    return true;
  }

  async newSessionIn(group = null) {
    const epoch = this.sessionEpoch, leaf = this.lastMainLeaf;
    const request = this.creatingSession = Symbol();
    const current = () => this.creatingSession === request && this.sessionEpoch === epoch && this.lastMainLeaf === leaf;
    // Reuse an existing empty draft instead of minting a fresh blank session on
    // every "new session" click (this is how the meaningless blank sessions pile
    // up). Prefer a draft at the same directory (e.g. the launch cwd on open).
    const occupied = new Set(this.#mainLeaves().map(l => l.sessionId));
    const blanks = this.sessions.filter((s) => s.blank && !s.running && s.sessionId !== this.currentSession && !occupied.has(s.sessionId));
    const cwd = group?.path ?? this.launchCwd ?? this.sessions.find(s => s.sessionId === this.currentSession)?.cwd ?? process.cwd();
    const blank = blanks.find((s) => s.cwd === cwd);
    if (blank && (group?.workspaceId == null || this.#sessionInWorkspace(blank.sessionId, group.workspaceId))) {
      await this.refreshSessions();
      if (!current()) return;
      await this.openSession(blank.sessionId);
      this.toast("已打开空白会话（复用草稿）");
      return;
    }
    this.toast("创建会话…");
    try {
      const payload = group?.workspaceId != null
        ? { workspaceId: group.workspaceId }
        : { cwd };
      const { sessionId } = await this.api.call("session.create", payload);
      if (typeof sessionId !== "string" || !sessionId) throw new Error("Host 未返回会话 ID");
      await this.refreshSessions({ fresh: true });
      if (!current()) return;
      await this.openSession(sessionId);
    } catch (e) { this.toast(`创建失败: ${e.message}`); }
  }

  #sessionInWorkspace(sessionId, workspaceId) {
    const ws = this.workspaceItems?.find((w) => w.workspaceId === workspaceId);
    return ws?.sessionIds?.includes(sessionId) ?? false;
  }

  async newSession() { return this.newSessionIn(null); }

  async openSession(sessionId) {
    if (typeof sessionId !== "string" || !sessionId) { this.toast("无法打开会话：缺少会话 ID"); return; }
    if (this.fullBuffer instanceof CachePanel) this.closeFullBuffer();
    if (this.lastMainLeaf && this.lastMainLeaf.sessionId !== sessionId) {
      const existing = this.#mainLeaves().find(l=>l.sessionId === sessionId);
      if (existing) {
        this.windowViews.park(this.lastMainLeaf);
        this.lastMainLeaf = existing;
        if (this.focusedWindow !== 'list') this.focusedLeaf = existing;
        this.layout();
      } else Object.assign(this.lastMainLeaf,{sessionId,scroll:0,follow:true});
    }
    const epoch = ++this.sessionEpoch;
    this.interruptConfirm = null;
    // Draft mirror: park the current session's unsubmitted text under its id
    // so switching back restores exactly what was being typed (web parity).
    const prevId = this.currentSession;
    if (prevId && prevId !== sessionId) this.drafts.save(prevId, this.chat);
    if (sessionId !== this.currentSession && !this.searchActive) {
      // A scoped result highlight belongs to the session it was opened from;
      // ordinary sidebar/session switches must not leak it into another chat.
      this.searchQuery = null;
      this.searchQueryTarget = null;
      this.findResults = null;
    }
    this.currentSession = sessionId;
    this.term?.setTitle?.(this.titleOf());
    if (prevId !== sessionId) {
      // Input may arrive while the first session is still being created. Keep
      // those edits, but never copy the previous session's draft on a switch.
      const { input } = this.chat;
      const early = !prevId && !this.chat.sessionId && input.value;
      const { pendingPaste, pasteMark } = input;
      this.chat.sessionId = sessionId;
      this.drafts.restore(sessionId, this.chat);
      if (early) {
        const offset = input.value ? graphemes(input.value).length + 1 : 0;
        if (input.value) {
          // Append as one undoable edit. Leave INSERT so a pending Enter cannot
          // send the combination before the user has seen the restored text.
          input.cursor = offset - 1;
          input.insert(`\n${early}`);
          if (this.focused === input) this.focus(this.chat);
          this.toast('已将启动时输入追加到原草稿，请检查后再发送 · 可撤销');
        } else input.setValue(early);
        if (pendingPaste && pasteMark) {
          input.pendingPaste = pendingPaste;
          input.pasteMark = { start: offset + pasteMark.start, end: offset + pasteMark.end };
        }
      }
    }
    this.projections = { ...(this.projectionsBySession.get(sessionId) ?? {}) };
    this.tokenUsage = this.projections.tokenUsage ?? null;
    this.currentModel = null;
    this.feedbackMap = new Map();
    this.queueItems = this.queueBySession.get(sessionId) ?? [];
    // apply the buffered jobs snapshot; if this session's connect-time
    // baseline was never seen, reconnect the mux to re-fetch it (the host
    // re-pushes the full snapshot on every fresh mux connection)
    const snap = this.jobsBySession.get(sessionId);
    this.jobs = snap ?? [];
    if (this.api.current) {
      this.chat.running = this.sessions.find(s => s.sessionId === sessionId)?.running === true;
    } else if (snap !== undefined) {
      this.chat.running = snap.some((j) => j.status === "running");
    } else if (this.api.connected && typeof this.api.refreshMux === "function") {
      this.api.refreshMux();
    }
    await this.chat.open(sessionId, epoch);
    if (epoch !== this.sessionEpoch || sessionId !== this.currentSession) return;
    if (this.lastMainLeaf?.sessionId === sessionId && this.lastMainLeaf.follow === false) {
      this.chat.view.follow = false;
      this.chat.view.scrollY = Math.min(this.chat.view.maxScroll(),this.lastMainLeaf.scroll ?? 0);
    }
    // Live transcript: the durable `session/follow` stream replaces the tail
    // poll as the primary path. Every switch/resume/reload funnels through here,
    // so an older subscription is always replaced — and a stale open (epoch
    // already superseded) never reaches this line, so it can never re-point the
    // stream at a session the UI has left. `restart` re-snapshots the same
    // session: the fresh baseline replays an in-flight attempt into the
    // transcript this open just rebuilt.
    this.api.followSession?.(sessionId, { restart: true });
    this.sessionLibrary?.visit(sessionId);
    // A sidebar Enter intentionally preserves sidebar focus, but every
    // session-scoped panel must immediately follow the newly opened session.
    if (this.mainTab === "trajectory" && this.trajectoryPanel) await this.trajectoryPanel.load(sessionId);
    else if (this.fullBuffer && this.fullBuffer === this.subagentPanel) this.subagentPanel.load(sessionId);
    else if (this.fullBuffer && this.fullBuffer === this.skillsPanel) this.skillsPanel.load?.(sessionId);
    if (epoch !== this.sessionEpoch || sessionId !== this.currentSession) return;
    this.loadFeedback(sessionId, epoch);
    this.updateModel(sessionId, epoch);
    this.refreshSubagentStats(sessionId);
    this.redraw();
  }

  /** Read the session's own model selection (provider/model/reasoning effort). */
  async updateModel(sessionId = this.currentSession, epoch = this.sessionEpoch) {
    if (!sessionId) { this.currentModel = null; return; }
    try {
      const res = await this.api.call("session.models", { sessionId });
      if (sessionId !== this.currentSession || epoch !== this.sessionEpoch) return;
      this.currentModel = res.current ?? null;
      try {
        const settings = await this.api.call("settings.describe");
        if (sessionId !== this.currentSession || epoch !== this.sessionEpoch) return;
        const providers = settings.namespaces?.find((ns) => ns.ns === "llm-pi-ai")?.value?.providers ?? {};
        const profile = providers[this.currentModel?.provider];
        const model = profile?.models?.find((entry) => entry.id === this.currentModel?.model);
        if (this.currentModel && model?.input) this.currentModel.input = [...model.input];
      } catch {}
    } catch { if (sessionId === this.currentSession && epoch === this.sessionEpoch) this.currentModel = null; }
  }

  copyText(text) {
    // OSC 52 clipboard write
    const b64 = Buffer.from(text).toString("base64");
    this.term.output.write(`\x1b]52;c;${b64}\x07`);
    this.toast("已复制到剪贴板（若终端支持 OSC 52）");
  }

  copyNode(nodeIdx) {
    const node = this.chat.nodes[nodeIdx];
    if (!node) return;
    const text = node.kind === "user" ? node.text : node.blocks?.map((b) => b.text ?? "").join("\n");
    this.copyText(text ?? "");
  }

  setMode(mode) {
    // Trajectory requires an open session (tab-click / chat-toggle path); the
    // tab cycle (cycleTab) reaches trajectory regardless.
    if (mode === "trajectory" && !this.currentSession) {
      this.toast("先打开一个会话");
      this.setTab("chat");
      return;
    }
    this.setTab(mode);
  }

  panelForMode() { return this.paneWidget(); }

  /** Full-screen modal buffers replace the old tab-page modes: they coexist
   *  with the sidebar/chat/trajectory pane focus instead of fighting it. */
  openFullBuffer(panel) {
    if (!panel) return;
    if (this.fullBuffer && this.fullBuffer !== panel) { this.fullBuffer.cancel?.(); this.fullBuffer.dispose?.(); }
    this.fullBuffer = panel;
    panel.relayout(0, 0, this.screen.w, this.screen.h);
    this.focus(panel);
    this.redraw();
  }
  closeFullBuffer() {
    if (!this.fullBuffer) return true;
    this.fullBuffer.cancel?.(); this.fullBuffer.dispose?.();
    this.fullBuffer = null;
    this.focus(this.chat);
    this.layout();
    this.redraw();
    return true;
  }
  /** Ctrl+W: small workspace picker — choose the current session's workspace
   *  (move), rename it, or add a new one from a path. */
  showWorkspacePicker() {
    const items = [];
    for (const workspace of (this.workspaceItems ?? [])) {
      items.push({
        label: truncate(workspace.title ?? workspace.path ?? workspace.workspaceId, 40),
        hint: workspace.path ?? "",
        workspace,
      });
      const environment = environmentForWorkspace(this.workspaceSnapshot, workspace.workspaceId);
      if (environment?.resources?.length > 1) {
        items.push({
          label: "  📁 管理目录资源…",
          hint: `${environment.resources.length} 个目录 · 只影响未来新会话`,
          workspace,
          directories: true,
        });
      }
    }
    items.push({ label: "✎ 重命名当前工作区…", hint: "选中后重命名所选工作区", rename: true });
    items.push({ label: "+ 新建工作区…", hint: "输入路径", create: true });
    const w = Math.max(1, Math.min(72, this.screen.w - 4)), ph = Math.max(1, Math.min(14, this.screen.h - 4));
    this.overlay = new Picker({
      x: Math.floor((this.screen.w - w) / 2), y: Math.floor((this.screen.h - ph) / 2),
      w, h: ph, title: "工作区 · Enter 选择/执行 · Esc 关闭",
      items,
      onPick: (it) => {
        const picker = this.overlay;
        this.closeOverlay();
        if (it.create) { this.addWorkspace(); return; }
        if (it.rename) { const ws = picker?.items?.[picker.sel]?.workspace; this.#beginWorkspaceRename(ws); return; }
        if (it.directories) { this.#showWorkspaceDirectories(it.workspace); return; }
        if (it.workspace) void this.#moveCurrentToWorkspace(it.workspace);
      },
      onCancel: () => this.closeOverlay(),
    });
    // remember selection index for the rename row
    this.#workspacePicker = this.overlay;
    this.focus(this.overlay);
    this.redraw();
  }
  #showWorkspaceDirectories(workspace) {
    const environment = environmentForWorkspace(this.workspaceSnapshot, workspace?.workspaceId);
    const resources = environment?.resources?.filter(resource => resource?.kind === "dir" && typeof resource.path === "string") ?? [];
    if (!resources.length) { this.toast("当前 Host 未提供此工作区的目录环境"); return; }
    const currentPath = workspace.path;
    const items = resources.map((resource, index) => ({
      label: `${index === 0 ? "★ 主目录" : "目录"} · ${resource.path}`,
      hint: resource.path === currentPath ? "当前" : "设为新会话主目录",
      path: resource.path,
    }));
    const width = Math.max(1, Math.min(88, this.screen.w - 4));
    const height = Math.max(1, Math.min(18, this.screen.h - 4));
    const picker = new Picker({
      x: Math.floor((this.screen.w - width) / 2), y: Math.floor((this.screen.h - height) / 2),
      w: width, h: height,
      title: `工作区目录 · ${truncate(workspace.title ?? workspace.path ?? workspace.workspaceId, 36)}`,
      items,
      onPick: item => {
        this.overlay = null; this.focus(this.chat); this.redraw();
        if (item?.path && item.path !== currentPath) void this.#setWorkspaceMainDirectory(workspace, environment, item.path);
      },
      onCancel: () => { this.overlay = null; this.focus(this.chat); this.redraw(); },
    });
    this.overlay = picker; this.focus(picker); this.redraw();
  }
  async #setWorkspaceMainDirectory(workspace, environment, path) {
    try {
      await setEnvironmentMainDirectory(this.api, environment, path);
      // workspace/follow is authoritative; refresh is a fallback for stripped
      // Hosts whose snapshot was supplied without a live subscription.
      await this.refreshSessions();
      this.toast(`新会话主目录已切换: ${path}`);
    } catch (error) { this.toast(`切换工作区主目录失败: ${error?.message ?? error}`); }
  }
  /** Move the current session into a workspace (append at its end). */
  async #moveCurrentToWorkspace(ws) {
    if (!this.currentSession) { this.toast("先打开一个会话"); return; }
    if ((ws.sessionIds ?? []).includes(this.currentSession)) { this.toast("当前会话已在该工作区"); return; }
    try {
      await this.api.call("workspace.insertSessionBefore", { workspaceId: ws.workspaceId, sessionId: this.currentSession });
      await this.refreshSessions();
      this.toast(`已移动到工作区: ${truncate(ws.title ?? ws.path ?? ws.workspaceId, 20)}`);
    } catch (e) { this.toast(`移动失败: ${e.message}`); }
  }
  /** Begin the inline rename of a workspace (reuses the existing rename UI). */
  #beginWorkspaceRename(ws) {
    const group = this.sidebar.groups.find((g) => g.workspaceId === ws?.workspaceId) ?? null;
    if (!group) { this.toast("未找到该工作区"); return; }
    // the existing rename flow is driven by the sidebar group; reuse its input
    const input = new Input({ x: this.sidebar.x + 2, y: 1, w: this.sidebar.w - 4, h: 1, prompt: "新标题: ", allowEmptyEnter: true, onEnter: () => this.#commitWorkspaceRename(group, input), onKey: (ev) => { if (ev?.name === "escape") { this.#closeRename(); return true; } return Input.prototype?.onKey ? false : false; } });
    input.value = group.title ?? "";
    input.cursor = graphemes(input.value).length;
    this.renameInput = input;
    this.redraw();
  }

  showWorkspaceBuffer() { if (!this.workspacePanel) this.workspacePanel = new WorkspacePanel(this); this.openFullBuffer(this.workspacePanel); this.workspacePanel.load(); }
  /** Open a local file path in the workspace panel's preview pane. */
  openWorkspaceFile(path) {
    if (!this.workspacePanel) this.workspacePanel = new WorkspacePanel(this);
    if (this.fullBuffer !== this.workspacePanel) { this.openFullBuffer(this.workspacePanel); this.workspacePanel.load(); }
    this.workspacePanel.previewFile(path);
    this.focus(this.workspacePanel);
    this.redraw();
  }
  showSettingsBuffer() { if (!this.settingsPanel) this.settingsPanel = new SettingsPanel(this); this.openFullBuffer(this.settingsPanel); this.settingsPanel.load(); }
  showModelsBuffer() { if (!this.modelPanel) this.modelPanel = new ModelPanel(this); this.openFullBuffer(this.modelPanel); this.modelPanel.load(); }
  showSubagentBuffer() { this.setTab("subagent"); }
  showAgentTree(monitor = false) {
    const panel = this.subagentPanel ??= new AgentPanel(this);
    this.openFullBuffer(panel); void panel.load(this.currentSession, monitor ? 'monitor' : 'tree');
  }
  onPrivacyChange({ key, kind, draftPolicyChanged = false } = { kind: 'all' }) {
    const cancelDraftWrites = draftPolicyChanged || key === 'incognito' || key === 'persistDrafts' || kind === 'drafts' || kind === 'all';
    this.drafts.clearHistory({ cancelDraftWrites });
    PrivacyPanel.refreshHistory(this, this.drafts.workspace(this.currentSession));
    this.sidebar.setData(this.workspaceItems ?? [], this.sessions, this.archivedSessionIds ?? [], this.currentSession);
  }
  showPrivacy() { this.overlay=new PrivacyPanel(this,this.drafts.workspace(this.currentSession)); this.redraw(); }
  showCache() {
    if (!this.currentSession) { this.toast('请先打开会话'); return; }
    const panel = new CachePanel(this);
    this.openFullBuffer(panel);
    void panel.load().catch(() => { if (this.fullBuffer === panel) this.toast('无法读取缓存用量'); });
  }
  showLeader() { this.overlay=new Leader(this); this.redraw(); }
  showLibrary() { this.overlay = new SessionLibrary(this); this.redraw(); }
  showCommands() {
    const palette = buildCommandPalette(this);
    for (const entry of SLASH_COMMANDS.filter(e=>!e.hint && !['/compact','/plan','/feedback','/commands'].includes(e.name))) {
      palette.items.push({ label:entry.desc, hint:entry.name, keywords:entry.name, action:()=>this.chat.send(entry.name) });
    }
    for (const [group,[name,entries]] of Object.entries(leaderGroups(this))) {
      if (typeof entries==='function') continue;
      const prefix = loadTuiConfig().leaderKey || 'Space';
      for (const [key,[label,action]] of Object.entries(entries)) palette.items.push({label:`${name} · ${label}`,hint:`${prefix} ${group} ${key}`,action});
    }
    this.overlay=palette; this.redraw();
  }
  showAdvancedSearch() {
    this.advancedSearchPanel ??= new AdvancedSearchPanel(this);
    this.openFullBuffer(this.advancedSearchPanel);
  }
  async jumpToSearchResult(hit, panel) {
    if (this.fullBuffer !== panel) return;
    this.closeFullBuffer();
    this.searchReturn = panel;
    await this.#jumpSearchResult({ kind:'match', session:{sessionId:hit.sessionId},
      match:{...hit,nodeIdx:0}, query:hit.match });
  }
  showSkillsBuffer() {
    if (!this.currentSession) { this.toast("先打开一个会话"); return; }
    if (!this.skillsPanel) this.skillsPanel = new SkillsPanel(this);
    this.openFullBuffer(this.skillsPanel); this.skillsPanel.load();
  }

  closeOverlay() {
    const previous = this.overlay;
    previous?.dispose?.(); this.overlay = null;
    if (previous && this.focused === previous) this.focus(this.fullBuffer ?? this.paneWidget() ?? this.chat);
    this.redraw();
  }

  openSessionPicker() {
    const w = Math.min(70, this.screen.w - 4), h = Math.min(20, this.screen.h - 4);
    this.overlay = new Picker({
      x: Math.floor((this.screen.w - w) / 2), y: Math.floor((this.screen.h - h) / 2),
      w, h, title: "打开会话",
      items: this.sessions.map((ss) => ({
        label: ss.projections?.values?.title ?? ss.sessionId.slice(0, 8),
        hint: ss.origin === "subagent" ? "子代理" : ss.cwd ?? "",
        action: () => this.openSession(ss.sessionId),
        keywords: ss.sessionId,
      })),
      onCancel: () => this.closeOverlay(),
      onPick: (it) => { this.overlay = null; it.action(); this.redraw(); },
    });
    this.redraw();
  }

  renameCurrent() {
    const s = this.sessions.find((x) => x.sessionId === this.currentSession);
    if (s) this.renameSession(s);
    else this.toast("先打开一个会话");
  }

  showJobs() { this.setTab("tasks"); }
  async refreshSubagentStats(sessionId = this.currentSession) {
    if (!sessionId) return;
    try {
      const res = await this.api.call("subagent.list", { parentSessionId: sessionId });
      const entries = (res.entries ?? res.items ?? []).filter((entry) => entry.kind !== "diagnostic");
      const stats = { running: entries.filter((entry) => entry.activity === "running").length, completed: entries.filter((entry) => entry.activity === "inactive").length, total: entries.length };
      this.subagentStatsBySession.set(sessionId, stats);
      this.notifications.onAgents(sessionId,entries);
      if (sessionId === this.currentSession) this.redraw();
    } catch {}
  }
  showQueue() { this.setTab("tasks"); }
  showGoal() { this.overlay = new GoalPanel(this); this.focus(this.overlay); this.redraw(); }
  showModePicker() { this.overlay = buildModePicker(this); this.redraw(); }
  showThemePicker() { this.overlay = new ThemePickerBuffer(this); this.redraw(); }

  /** Welcome-logo picker (Ctrl+R / 控制面板): preset, custom file, or none. */
  showLogoPicker() {
    const mark = (m) => (this.logoMode === m ? "● " : "○ ");
    const items = [
      { label: `${mark("preset")}预设`, hint: "DeepSeek 吉祥物（内置）", action: "preset" },
      { label: `${mark("custom")}自定义…`, hint: `选择 JSON 文件（当前: ${this.logoPath ?? "—"}）`, action: "custom" },
      { label: `${mark("none")}关闭`, hint: "不显示 logo，仅保留品牌字标", action: "none" },
      { label: `${this.logoStyle === "ascii" ? "◉" : "○"} 字符样式`, hint: this.logoStyle === "ascii" ? "当前: ASCII 52×24（回车切回像素）" : "当前: 像素 80×38（回车切换为字符画）", action: "style" },
    ];
    const pick = async (action) => {
      if (action === "preset" || action === "none") {
        this.logoMode = action;
        this.logoData = null;
        this.logoLoadError = null;
        saveTuiConfig({ logo: { mode: action, path: action === "preset" ? null : this.logoPath, style: this.logoStyle } });
        this.closeOverlay();
        this.redraw();
      } else if (action === "style") {
        this.logoStyle = this.logoStyle === "ascii" ? "pixel" : "ascii";
        saveTuiConfig({ logo: { mode: this.logoMode, path: this.logoPath, style: this.logoStyle } });
        this.closeOverlay();
        this.redraw();
      } else if (action === "custom") {
        // Reuse the shared Ctrl+O / 新建工作区 picker (UploadPicker) in its
        // single-select mode — same UI, same navigation, one file only.
        const dir = this.logoPath ? dirname(this.logoPath) : process.cwd();
        const picker = new UploadPicker(this, {
          source: 'local',
          startPath: dir,
          single: true,
          onPickFile: (path) => this.#applyCustomLogo(path),
          onCancel: () => { this.overlay = null; this.focus(this.chat); this.redraw(); },
        });
        this.overlay = picker; this.focus(picker); this.redraw();
      }
    };
    const w = Math.max(1, Math.min(66, this.screen.w - 4)), ph = Math.max(1, Math.min(12, this.screen.h - 4));
    this.overlay = new Picker({
      x: Math.floor((this.screen.w - w) / 2), y: Math.floor((this.screen.h - ph) / 2),
      w, h: ph, title: `欢迎页 logo（${keyBindings().logoPicker.key}）`,
      items,
      onPick: (it) => void pick(it.action),
      onCancel: () => this.closeOverlay(),
    });
    this.redraw();
  }

  /** Load + validate a custom logo JSON ({ palette, grid }, 40x19) and switch
   *  to it. Accepted schema mirrors the generator's logo-data.json; palette
   *  entries may be [r,g,b] arrays or "#rrggbb"/"rrggbb" strings. Returns the
   *  normalized data or throws with a user-facing message. */
  loadCustomLogo(path) {
    const data = JSON.parse(readFileSync(path, "utf8"));
    const pal = data?.palette, grid = data?.grid;
    const rows = grid?.length, cols = grid?.[0]?.length;
    if (!Array.isArray(pal) || !Array.isArray(grid) || (rows !== LOGO_ROWS && rows !== 19)
      || grid.some((row) => !Array.isArray(row) || row.length !== cols)
      || (cols !== LOGO_COLS && cols !== 40)
      || pal.length < 1 || pal.length > 65535) {
      throw new Error(`需要 { palette:[…], grid:[...] } 且为 58×27 或 40×19（得到 ${rows ?? "?"}×${cols ?? "?"}）`);
    }
    const norm = pal.map((c) => {
      if (Array.isArray(c) && c.length >= 3) return ((c[0] << 16) | (c[1] << 8) | c[2]) >>> 0;
      if (typeof c === "string") return parseInt(c.replace("#", ""), 16);
      return NaN;
    });
    if (norm.some((c) => Number.isNaN(c) || c < 0 || c > 0xffffff)) throw new Error("调色板条目必须是 [r,g,b] 或 #rrggbb");
    // Cells: [top, bottom] = half-block (legacy) or [mask, fg, bg] = quadrant.
    const fmt = grid[0][0]?.length === 3 ? "quadrant" : "half";
    for (const row of grid) {
      for (const cell of row) {
        if (!Array.isArray(cell) || !Number.isInteger(cell[0])) throw new Error("grid 单元必须是数组");
        if (fmt === "quadrant") {
          if (cell.length !== 3 || cell[0] < 0 || cell[0] > 0xff || cell[1] < -1 || cell[2] < -1
            || cell[1] >= norm.length || cell[2] >= norm.length) {
            throw new Error("quadrant 单元必须是 [maskByte, fg, bg] 且索引在调色板范围内（mask 低四位=角色象限，高四位=第二色象限）");
          }
        } else {
          if (cell.length !== 2 || cell[0] < -1 || cell[1] < -1
            || cell[0] >= norm.length || cell[1] >= norm.length || !Number.isInteger(cell[1])) {
            throw new Error("half 单元必须是 [top, bottom] 且索引在调色板范围内");
          }
        }
      }
    }
    return { palette: norm, grid, quadrant: fmt === "quadrant" };
  }

  #applyCustomLogo(path) {
    try {
      this.logoData = this.loadCustomLogo(path);
      this.logoMode = "custom";
      this.logoPath = path;
      this.logoLoadError = null;
      saveTuiConfig({ logo: { mode: "custom", path, style: this.logoStyle } });
      this.closeOverlay();
      this.redraw();
      this.toast("自定义 logo 已应用");
    } catch (e) {
      this.toast(`logo 文件无效: ${e.message}`);
    }
  }

  /** /reload: in-place soft reload — fresh session list, fresh chat history,
   *  panels rebuilt, screen re-rendered. No process churn, no terminal
   *  handoff (the old process-restart approach leaked mouse bytes into the
   *  boot of the new instance). */
  async softReload() {
    if (this.activePrompt || this.promptQueue.length) { this.toast('请先处理待答复的审批或问题'); return; }
    this.closeOverlay();
    this.menu = null;
    this.popup = null;
    for (const p of [this.workspacePanel, this.trajectoryPanel, this.settingsPanel, this.modelPanel, this.subagentPanel, this.skillsPanel, this.subagentPane, this.tasksPane]) {
      if (p?.dispose) { try { p.dispose(); } catch {} }
    }
    this.workspacePanel = this.trajectoryPanel = this.settingsPanel = this.modelPanel = this.subagentPanel = this.skillsPanel = null;
    this.subagentPane = this.tasksPane = null;
    this.chat.cache.clear();
    this.chat.nodes = [];
    this.chat.collapsedBlocks.clear();
    this.chat.expanded.clear();
    this.chat.queueRebuild();
    this.chat.view.anchorLock = null;
    this.mainTab = "chat";
    this.mode = "chat";
    this.focusedWindow = "main";
    this.focus(this.chat);
    this.toast("正在重新加载…");
    await this.refreshSessions();
    if (this.currentSession) await this.openSession(this.currentSession);
    else await this.newSessionIn(null);
    this.layout();
    this.redraw();
    this.toast("已重新加载会话与界面");
  }

  /** /restart: replace this process, keeping the same foreground terminal
   *  owner. Spawning and exiting would give the terminal back to the shell. */
  async restartApp() {
    if (this.activePrompt || this.promptQueue.length || this.outbox.jobs.size || this.chat.attachments.length || this.drafts.hasAttachments()) {
      this.toast('请先处理审批、发件箱和附件，再重启'); return;
    }
    this.drafts.save(this.currentSession,this.chat);
    if (this.drafts.hasUnsavedText()) {
      this.toast('还有未保存的草稿，已取消重启；请先处理草稿'); return;
    }
    if (typeof process.execve !== 'function') {
      this.toast('当前 Node 不支持原地重启，请退出后手动启动'); return;
    }
    if (loadTuiConfig().restoreLayout === true && this.currentSession) storeLayout(this);
    try { this.term?.stop?.(); } catch {}
    try {
      const argv = [process.execPath, ...process.argv.slice(1)];
      // hand the CURRENT session to the new instance so it reopens it instead
      // of minting a fresh blank session (the "strange new session" in 未分组)
      const env = { ...process.env, DSH_TUI_RESTART_HANDOFF: "1", DSH_TUI_RESUME_SESSION: this.currentSession ?? "", DSH_TUI_RESUME_SCROLL: String(this.chat?.view?.scrollY ?? 0), DSH_TUI_RESUME_FOLLOW: this.chat?.view?.follow ? "1" : "0" };
      const explicit = argv.indexOf('--session');
      if (explicit >= 0) argv.splice(explicit,2);
      process.execve(process.execPath,argv,env);
    } catch (e) {
      this.term?.start?.();
      this.screen.prev = null;
      this.toast(`重启失败: ${e.message}（请手动重启）`);
      return;
    }
  }

  /** Ctrl+E: fzf-style quick jump to a step — type to fuzzy-filter the step
   *  list, Enter opens the trajectory window around the picked step. */
  async quickJumpStep() {
    if (!this.currentSession) { this.toast("先打开一个会话"); return; }
    if (!this.trajectoryPanel) this.trajectoryPanel = new TrajectoryPanel(this);
    const tp = this.trajectoryPanel;
    if (tp.sessionId !== this.currentSession || tp.steps.length === 0) {
      this.setStatus("加载步骤列表…");
      await tp.load(this.currentSession);
      this.setStatus("");
    }
    const total = tp.stats?.steps ?? (tp.steps[tp.steps.length - 1]?.step ?? tp.steps.length);
    const items = [...tp.steps].reverse().map((st) => {
      const si = tp.steps.indexOf(st);
      const tools = [...new Set(st.events.filter((e) => e.type === "tool/call").map((e) => e.data?.name))];
      const t0 = st.events[0]?.time, t1 = st.events[st.events.length - 1]?.time;
      const dur = t0 && t1 ? fmtMs(t1 - t0) : "—";
      const userMsg = st.events.find((e) => e.type === "user/message")?.data?.content?.[0]?.text ?? "";
      return {
        label: `step ${st.step}  ${dur}  ${tools.slice(0, 3).join(",") || "纯文本"}  ${truncate(String(userMsg), 24)}`,
        hint: `${st.events.length} 事件`,
        keywords: `step ${st.step} ${tools.join(" ")} ${userMsg}`,
        stepIdx: si,
      };
    });
    const w = Math.min(76, this.screen.w - 8), h = Math.min(20, this.screen.h - 4);
    this.overlay = new Picker({
      x: Math.floor((this.screen.w - w) / 2), y: Math.floor((this.screen.h - h) / 2),
      w, h, title: `步骤转跳（step 1–${total} · Ctrl+E）— 输入过滤,回车定位`,
      items,
      onCancel: () => this.closeOverlay(),
      onPick: (it) => {
        this.closeOverlay();
        this.setMode("trajectory");
        this.trajectoryPanel.jumpToStep(it.stepIdx);
      },
    });
    this.redraw();
  }

  /** Select one of the four agent presets (modes). */
  async selectPreset(id) {
    if (!this.currentSession) { this.toast("先打开一个会话"); return; }
    const sess = this.sessions.find((s) => s.sessionId === this.currentSession);
    if (sess && !sess.blank) {
      this.toast(`当前会话已开始（模式固定）；已设为新会话默认`);
      this.setDefaultPreset(id);
      return;
    }
    try {
      await this.api.call("agentPreset.select", { sessionId: this.currentSession, agentPreset: id });
      if (sess) sess.agentPreset = id;
      this.toast(`模式已切换: ${modeName(id)}`);
      this.redraw();
      this.refreshSessions();
    } catch (e) {
      if (e.code === "agent-preset-locked") { this.toast("会话已开始，模式固定；已设为新会话默认"); this.setDefaultPreset(id); }
      else this.toast(`切换失败: ${e.message}`);
    }
  }

  async setDefaultPreset(id) {
    try {
      const d = await this.api.call("settings.describe");
      const ns = (d.namespaces ?? []).find((n) => n.ns === "agent-presets");
      if (!ns) { this.toast("此部署不支持设置默认模式"); return; }
      await this.api.call("settings.mutate", { ns: "agent-presets", ops: [{ op: "set", path: ["default"], value: id }], expectedRevision: ns.revision });
      this.toast(`新会话默认模式: ${modeName(id)}`);
    } catch (e) { this.toast(`设置默认模式失败: ${e.message}`); }
  }

  /** Switch the current session's permission preset (three-way). */
  switchPermission(preset) {
    if (!this.currentSession) { this.toast("先打开一个会话"); return; }
    const current = this.projections.permissions?.currentValue;
    if (preset === current) return;
    if (preset === "danger-full-access") {
      const w = Math.min(64, this.screen.w - 4);
      this.overlay = new Popup({
        x: Math.floor((this.screen.w - w) / 2), y: Math.floor(this.screen.h / 2) - 3,
        w, h: 7, title: "确认启用完全访问？",
        lines: ["", "  减少确认步骤，可直接执行敏感操作、文件修改或外部命令。"],
        buttons: [{ label: "取消", action: "cancel" }, { label: "启用", action: "confirm" }],
        onAction: (btn) => {
          this.closeOverlay();
          if (btn.action === "confirm") this.doSwitchPermission(preset);
        },
      });
      this.redraw();
      return;
    }
    this.doSwitchPermission(preset);
  }

  async doSwitchPermission(preset) {
    try {
      // dsh ≥0.1.1 requires an explicit images array on command execution.
      const res = await this.api.rpcCall("commands/execute", { agentId: this.currentSession, line: `/permission ${preset}`, images: [] });
      const text = res?.result?.text ?? "";
      this.toast(`权限已切换: ${text || permName(preset)}`);
    } catch (e) { this.toast(`权限切换失败: ${e.message}`); }
  }

  /** F8: cycle read-only → workspace-write → danger-full-access. */
  rotatePermission() {
    const order = ["read-only", "workspace-write", "danger-full-access"];
    const cur = this.projections.permissions?.currentValue;
    const idx = order.indexOf(cur);
    const next = order[(idx + 1) % order.length];
    this.switchPermission(next);
  }

  inputBindingFor(ev) {
    return bindingMatchFor(ev, keyBindings(), true, INPUT_EDIT_BINDING_ORDER);
  }

  inputShellBindingFor(ev) {
    return bindingMatchFor(ev, keyBindings(), true, INPUT_BINDING_ORDER);
  }

  /** Execute an editable global binding (two slots per id). */
  #runBinding(id, slot) {
    switch (id) {
      case "sessionFilter": this.startSearch(); this.redraw(); return true;
      case "panel":
        this.focusBeforePanel = this.focused; // prefix ? 帮助回到此场景
        this.overlay = new ControlPanel(this, { startPage: 0 });
        this.redraw();
        return true;
      case "help": this.showHelp(); return true;
      case "panePrev": this.focusWindow(-1); return true;
      case "paneNext": this.focusWindow(1); return true;
      case "tabNext": this.#tabCycle(1); return true;
      case "tabPrev": this.#tabCycle(-1); return true;
      case "permissionRotate": this.rotatePermission(); return true;
      case "editConfig": this.editConfigFile(); return true;
      case "quit": this.stop(); return true;
      case "model": this.overlay = buildModelPicker(this); this.redraw(); return true;
      case "trajectory": this.setTab("trajectory"); return true;
      case "workspace": this.showWorkspacePicker(); return true;
      case "settings": this.showSettingsBuffer(); return true;
      case "subagent": this.setTab("subagent"); return true;
      case "skills": this.showSkillsBuffer(); return true;
      case "goal": this.showGoal(); return true;
      case "jobs": this.setTab("tasks"); return true;
      case "queue": this.setTab("tasks"); return true;
      case "busyEnter": {
        const next = busyEnter() === "queue" ? "steer" : "queue";
        saveTuiConfig({ busyEnter: next });
        this.toast(`运行中 Enter：${next === "steer" ? "追加到当前回合" : "加入队列"}`);
        return true;
      }
      case "attachments": this.overlay = new AttachmentPanel(this); this.focus(this.overlay); this.redraw(); return true;
      case "stepJump": this.quickJumpStep(); return true;
      case "sidebar": this.toggleSidebar(); return true;
      case "addWorkspace": this.addWorkspace(); return true;
      case "commandPalette": this.overlay = new ControlPanel(this, { startPage: 2 }); this.redraw(); return true;
      case "modePicker": this.showModePicker(); return true;
      case "themePicker": this.showThemePicker(); return true;
      case "logoPicker":
        // The welcome screen shares Ctrl+R with the focused pane's context menu.
        if (this.focused !== this.chat || this.chat.nodes.length) return false;
        this.showLogoPicker(); return true;
      default: return false;
    }
  }

  /** Ctrl+K: open tui-config.json in $EDITOR (default editor). The terminal is
   *  restored around the editor, then re-entered; the config cache is dropped
   *  so the new bindings apply immediately. */
  async editConfigFile() {
    const file = tuiConfigFile();
    const before = privacySettings();
    const editor = process.env.EDITOR || process.env.VISUAL || "vi";
    this.toast(`在 ${editor} 中打开 ${file}…`);
    this.redraw();
    await new Promise((r) => setTimeout(r, 150));
    try { this.term?.stop?.(); } catch {}
    try { this.spawnEditor(file, editor); } catch (e) { this.toast(`编辑器启动失败: ${e.message}`); }
    try { this.term?.start?.(); } catch {}
    reloadTuiConfig();
    const after = privacySettings();
    this.onPrivacyChange({ draftPolicyChanged: before.incognito !== after.incognito || before.persistDrafts !== after.persistDrafts });
    this.layout(); this.redraw();
    this.toast("配置编辑完成；快捷键已重新加载");
  }
  spawnEditor(file, editor) {
    const [cmd, ...args] = String(editor).split(/\s+/).filter(Boolean);
    spawnSync(cmd, [...args, file], { stdio: "inherit" });
  }

  showFilePicker() {
    const session = this.sessions.find((s) => s.sessionId === this.currentSession);
    const owner = this.currentSession;
    if (!owner) { this.toast('请等会话就绪后再选择附件'); return; }
    this.overlay = new UploadPicker(this, { startPath: session?.cwd ?? process.cwd(), onUpload: (files) => {
      this.overlay = null; this.focus(this.chat.input);
      void stageUploads(this, files, owner);
    }, onCancel: () => { this.overlay=null; this.focus(this.chat.input); this.redraw(); } });
    this.focus(this.overlay); this.redraw();
  }

  retryUpload(item) { return retryUpload(this, item); }

  openImage(ref, opts = {}) {
    this.overlay = new ImagePopup({ app: this, ref, sessionId: this.currentSession, refs: opts.all, index: opts.index ?? 0, returnTo: opts.returnTo ?? null });
    this.redraw();
  }

  get goalData() { return this.projections.goal; }
  get todos() { return this.projections.todos; }
  get goalText() {
    const g = this.projections.goal?.goal ?? this.projections.goal;
    return typeof g === "string" ? g : (g?.objective ?? null);
  }

  #modeTabs() {
    // Main-window tab strip: 对话 | 轨迹 | 子代理 | 后台任务 | 文件/改动
    // (Shift+Tab / Ctrl+H / Ctrl+L cycle).
    return [
      ["chat", "对话"],
      ["trajectory", "轨迹"],
      ["subagent", "子代理"],
      ["tasks", "后台任务"],
      ["changes", "文件/改动"],
    ];
  }

  #renderSplitOverlay(s) { this.windowViews.paint(s,this.#layoutLeaves()); }

  #renderTabBar(s) {
    const x = this.sidebarVisible ? this.sidebarWidth : 0;
    const w = this.screen.w - x;
    s.fillRect(x, 0, x + w - 1, 0, " ", { bg: T.PANEL });
    const tabs = [...this.#modeTabs()];
    let tx = x;
    for (const [id, label] of tabs) {
      const sel = id === this.mainTab;
      const seg = ` ${label} `;
      // The active tab stays highlighted even while the list window is focused;
      // the strip simply indicates which tab would be active in the main window.
      const fg = sel ? T.SELFG : T.DIM;
      const bg = sel ? T.ACCENT : T.PANEL;
      s.text(tx, 0, seg, { fg, bg, attrs: sel ? 1 : 0 });
      tx += strWidth(seg);
    }
    // Flow the key hint right after the tabs: it never overlaps the sidebar,
    // and clips at the right edge on narrow mains (Screen.text truncates).
    const hint = this.#inInsertMode() ? "" : " Shift+Tab 切标签 · Tab/Ctrl+←→ 切窗口 ";
    s.text(tx, 0, truncate(hint, Math.max(0, x + w - tx)), { fg: T.FAINT, bg: T.PANEL });
    tx += strWidth(hint);
    if (this.currentSession == null) s.text(tx + 1, 0, "未选会话", { fg: T.FAINT, bg: T.PANEL });
  }

  #clickTab(px) {
    const x = this.sidebarVisible ? this.sidebarWidth : 0;
    const tabs = [...this.#modeTabs()];
    let tx = x;
    for (const [id, label] of tabs) {
      const seg = ` ${label} `;
      if (px >= tx && px < tx + strWidth(seg)) {
        this.setMode(id);
        return true;
      }
      tx += strWidth(seg);
    }
    return false;
  }

  /** Whether an editor (INSERT) surface owns the keyboard: the chat input or a
   *  pane's own message input (subagent/tasks inputMode). */
  #inInsertMode() {
    if (this.focused === this.chat?.input) return true;
    return this.focused?.inputMode === true;
  }

  /** Structural window/tab keys (NORMAL mode only; see dispatch). Returns true
   *  when handled so the key never reaches a binding or the focused widget.
   *  Ctrl+Left/Right (panePrev/paneNext) are editable bindings and route through
   *  the binding matcher to focusWindow; here we only own Tab/Backtab. */
  #handleStructuralKey(ev) {
    if (ev.type !== "key") return false;
    if (this.#inInsertMode()) return false; // INSERT keeps editor semantics
    if (ev.name === "tab" && !ev.ctrl && !ev.alt) {
      // Toggle focused window: list ↔ main (fast toggle, same as the cycle).
      if (this.sidebarVisible) this.focusWindow(1);
      else this.setFocusedWindow("main");
      return true;
    }
    if (ev.name === "backtab" && !ev.ctrl && !ev.alt) {
      // Cycle the main-window tabs. From the list window, focus main first.
      if (this.focusedWindow !== "main") this.setFocusedWindow("main");
      this.cycleTab(1);
      return true;
    }
    return false;
  }

  /** Tab cycling shared by Shift+Tab (structural) and Ctrl+H/L bindings:
   *  from the list window, focus the main window first. */
  #tabCycle(delta) {
    if (this.focusedWindow !== "main") this.setFocusedWindow("main");
    this.cycleTab(delta);
    return true;
  }

  // ---- chained prefix layers (nvim-style pending keys) ----

  /** Generic pending-layer tables. The p table is the first user; future
   *  g/z tables register here too. Entries: (ev) => run. */
  #prefixTables() {
    const k = prefixKeys();
    return {
      // 主表：Ctrl+Space 面板首屏与 NORMAL 前缀层共用（同一张表，同一语义）
      main: {
        hint: `${k.search}=搜索 ${k.model}=模型 ${k.theme}=主题 ${k.history}=历史 ${k.rewind}=回退 ${k.config}=配置 ${k.help}=帮助 ${k.editor}=编辑 ${k.permission}=权限 ${k.panes}=窗格 · Esc 取消`,
        entries: {
          [k.search]: () => { this.closeOverlay(); this.startSearch(); this.redraw(); },
          [k.model]: () => { this.closeOverlay(); this.overlay = buildModelPicker(this); this.redraw(); },
          [k.theme]: () => { this.closeOverlay(); this.showThemePicker(); },
          [k.history]: () => { this.closeOverlay(); this.showHistorySearch(); },
          [k.rewind]: () => { this.closeOverlay(); this.showRewindPicker(); },
          [k.config]: () => { this.closeOverlay(); this.editConfigFile(); },
          [k.help]: () => { this.closeOverlay(); this.showHelp(this.focusBeforePanel ?? null); },
          [k.editor]: () => { this.closeOverlay(); this.editExternal(); },
          [k.permission]: () => { this.closeOverlay(); this.showPermissionPicker(); },
          [k.panes]: () => { this.closeOverlay(); this.armPrefix("p"); },
        },
      },
      z: {
        hint:'z · a 切换选中块 · M 折叠全部 · R 展开全部',
        entries:{ a:()=>this.chat.onKey({type:'key',name:'char',key:' '}), M:()=>this.chat.foldAll(false), R:()=>this.chat.foldAll(true) },
      },
      p: {
        hint: "p · r/l/u/n 分屏 c 关闭 x 交换 z 最大化 s 保存 o 恢复 · Esc 取消",
        entries: {
          r: () => this.splitWindow("right"),
          l: () => this.splitWindow("left"),
          u: () => this.splitWindow("up"),
          n: () => this.splitWindow("down"),
          c: () => this.closeWindow(),
          x: () => this.swapWindow(), z: () => this.zoomPane(),
          s: () => this.saveLayout(), o: () => void this.restoreLayout(),
        },
      },
    };
  }
  /** Arm a pending layer programmatically (e.g. the panel chaining into p). */
  armPrefix(key) {
    const table = this.#prefixTables()[key];
    if (!table) return false;
    this.pendingPrefix = { table, key, timer: null };
    this.pendingPrefix.timer = setTimeout(() => {
      if (this.pendingPrefix?.key === key) this.#cancelPrefix();
    }, this.prefixTimeoutMs);
    this.redraw();
    return true;
  }
  #handlePrefixKey(ev) {
    if (this.searchActive || this.#inInsertMode()) return false;
    if (ev.type==='text' && ev.text?.length===1) ev={ ...ev, type:'key', name:'char', key:ev.text.toLowerCase(), shift:ev.text!==ev.text.toLowerCase() };
    if (ev.type !== 'key') return false;
    const key = ev.shift && ev.key ? ev.key.toUpperCase() : ev.key;
    const pending = this.pendingPrefix;
    if (pending) {
      if (ev.name === "escape") { this.#cancelPrefix(); return true; }
      const entry = pending.table.entries[key];
      if (entry) { this.#cancelPrefix(); entry(ev); return true; }
      this.#cancelPrefix(`已取消 ${pending.key} 前缀`);
      return true;
    }
    if (this.focused === this.chat && ev.name==='char' && !ev.ctrl && !ev.alt) {
      if (key === ':' || ev.text === ':') { this.showCommands(); return true; }
      const leader = loadTuiConfig().leaderKey;
      if (!ev.shift && (leader ? key === leader : key === ' ' || key === ';')) { this.showLeader(); return true; }
      if (key === 'z') return this.armPrefix('z');
      if (key === '/' && !ev.shift) { this.findInConversation(); return true; }
      if (key === '-' && this.searchReturn) { this.showAdvancedSearch(); this.searchReturn=null; return true; }
      if (key === '-') { void this.sessionLibrary.switchPrevious(); return true; }
      if ((key==='n'||key==='N') && this.searchQuery && this.findResults?.length) {
        this.findIndex=wrapIndex(this.findIndex+(key==='n'?1:-1),this.findResults.length);
        this.chat.jumpToNode(this.findResults[this.findIndex]); return true;
      }
    }
    // Arm only from a main window, not in INSERT (list window: p = preview).
    if (ev.name === "char" && ev.key === "p" && !ev.ctrl && !ev.alt && !ev.shift
        && this.focusedWindow === "main" && !this.#inInsertMode()) {
      this.armPrefix("p");
      return true;
    }
    return false;
  }
  #cancelPrefix(message = "") {
    if (!this.pendingPrefix) return;
    if (this.pendingPrefix.timer) clearTimeout(this.pendingPrefix.timer);
    this.pendingPrefix = null;
    if (message) this.toast(message);
    this.redraw();
  }

  // ---- dispatch ----

  onEvent(ev) {
    if (ev.type === "resize") { this.resize(ev.w, ev.h); return; }
    // SSH/PTYs may coalesce an entire chord in one read. Decode only
    // unambiguous NORMAL sequences, never paste, IME input or dialog answers.
    if (ev.type === 'text' && this.focused === this.chat && !this.pendingPrefix &&
        !this.overlay && !this.menu && !this.popup && !this.searchActive && !this.splashWaiting &&
        (/^(?:gg|z[aMR]|p[rluncxzso])$/.test(ev.text) ||
          (/^[ ;]..$/.test(ev.text) && typeof leaderGroups(this)[ev.text[1]]?.[1]?.[ev.text[2]]?.[1] === 'function')) &&
        (!/^[ ;]/.test(ev.text) || !loadTuiConfig().leaderKey || ev.text[0] === loadTuiConfig().leaderKey)) {
      for (const text of ev.text) this.onEvent({type:'text',text});
      return;
    }
    // Retro launcher splash: every key/mouse press enters the game. Events
    // are swallowed while the blinking 按任意键提示 is on screen.
    if (this.splashWaiting) {
      if (ev.type === "key" || ev.type === "text" || ev.type === "paste" || ev.type === "mouse") {
        this.splashWaiting = false;
        this.screen.prev = null; // force a full repaint of the real UI
        this.redraw();
      }
      return;
    }
    if (this.interruptConfirm) {
      const pending = this.interruptConfirm;
      const running = pending.sessionId === this.currentSession && pending.epoch === this.sessionEpoch &&
        (this.chat.running || !!this.sessions.find((s) => s.sessionId === pending.sessionId)?.running);
      if (!running || Date.now() >= pending.until || this.popup || this.overlay || this.menu || this.fullBuffer || this.searchActive || this.renameInput) {
        this.interruptConfirm = null;
        this.redraw();
      } else if (ev.type === "key" && ev.name === "escape") {
        this.#interruptIfRunning();
        return;
      } else if (ev.type !== "resize") {
        this.interruptConfirm = null;
        this.redraw();
      }
    }
    if (this.swallowRelease && ev.type === "mouse" && ev.kind === "release") {
      this.swallowRelease = false;
      return; // a press just closed an overlay; eat its matching release
    }
    // Motion/drag may occur between the closing press and its release under
    // SGR 1003; retain the latch until that release instead of leaking through.
    if (this.swallowRelease && ev.type === "mouse") return;
    this.swallowRelease = false;
    // The rename/workspace inline editor owns the keyboard while it is open,
    // so typed text reaches the input (the popup below only handles buttons).
    if (this.renameInput) {
      if (ev.type === "key" && ev.name === "escape") { this.#closeRename(); return; }
      if (ev.type === "key" || ev.type === "text") { this.renameInput.onKey(ev); }
      this.redraw();
      return;
    }
    if (this.popup) {
      const before = this.popup;
      if (ev.type === "key" || ev.type === "text") this.popup.onKey(ev);
      else if (ev.type === "mouse") {
        this.popup.onMouse(ev);
        if (ev.kind === "press" && this.popup !== before) this.swallowRelease = true;
      }
      this.redraw();
      return;
    }
    if (this.menu) {
      const before = this.menu;
      if (ev.type === "key") { this.menu.onKey(ev); this.redraw(); return; }
      if (ev.type === "mouse") {
        if (ev.kind === "press" && ev.button === 0 && !this.menu.inside(ev.x, ev.y)) {
          this.menu = null; this.swallowRelease = true; this.redraw(); return;
        }
        if (ev.kind === "press" && ev.button === 2) {
          if (this.menu.inside(ev.x, ev.y)) { this.redraw(); return; } // right-click on the menu itself: keep it open
          // OS-style: a right-click anywhere else closes the current menu and
          // the SAME press falls through to open a fresh menu at the new spot.
          this.menu = null;
          this.swallowRelease = true;
          this.redraw();
          // fall through to the normal mouse routing below
        } else {
          this.menu.onMouse(ev);
          if (ev.kind === "press" && this.menu !== before) this.swallowRelease = true;
          this.redraw();
          return;
        }
      } else {
        this.redraw();
        return;
      }
    }
    if (this.overlay) {
      const before = this.overlay;
      if (ev.type === "key" || ev.type === "text" || ev.type === 'paste') this.overlay.onKey(ev);
      else if (ev.type === "mouse") {
        // Buffers are modal: outside clicks are swallowed, never treated as
        // implicit Escape. Every Buffer exits only through its advertised key
        // or explicit in-buffer action.
        if (ev.kind === "press" && ev.button === 0 && !this.overlay.inside(ev.x, ev.y)) {
          this.swallowRelease = true;
        } else {
          this.overlay.onMouse(ev);
          if (ev.kind === "press" && this.overlay !== before) this.swallowRelease = true;
        }
      }
      this.redraw();
      return;
    }
    // The search buffer is a modal full-screen surface: mouse events are
    // handled by it exclusively and must never leak into the panes beneath.
    if (this.searchActive && ev.type === "mouse") {
      this.#onSearchMouse(ev);
      this.redraw();
      return;
    }
    // Full-screen panel buffers (workspace/settings/models/subagent/skills)
    // are modal surfaces over the main area. Pane cycling (Ctrl+Left/Right)
    // works again the moment Esc closes the buffer.
    if (this.fullBuffer) {
      if (ev.type === "mouse") {
        if (this.fullBuffer.onMouse?.(ev)) this.redraw();
      } else {
        const handled = this.fullBuffer.onKey?.(ev);
        // Panels exit level by level; when the top level declines Escape the
        // App closes the buffer, restoring the main area's pane focus.
        if (ev.type === "key" && ev.name === "escape" && !handled) this.closeFullBuffer();
        else this.redraw();
      }
      return;
    }

    // A split awaiting creation has no target. Keep the previous draft frozen
    // until the Host assigns an id, while still allowing focus and close.
    const awaiting = this.lastMainLeaf && !this.lastMainLeaf.sessionId && this.focused !== this.sidebar;
    if (awaiting && ev.type !== 'mouse' && !this.pendingPrefix && ev.key !== 'p' && ev.text !== 'p' &&
        ev.name !== 'tab' && !(ev.ctrl && ['left','right','q','c'].includes(ev.key ?? ev.name))) {
      this.toast('窗口会话正在创建，暂不能输入'); return;
    }
    if (this.#handlePrefixKey(ev)) return;
    if (ev.type === 'mouse' && ev.kind === 'press' && ev.button === 0 && ev.y === this.status.y + 1 && !awaiting) {
      const hit = this.status.rows[1]?.right?.at(-1);
      if (hit?.action === 'cache' && ev.x >= this.screen.w - strWidth(hit.t) && ev.x < this.screen.w) {
        this.showCache(); return;
      }
    }
    // A legacy terminal sends a literal question mark, not a Shift+/ event.
    if (!this.searchActive && (this.focused === this.chat || this.focused === this.sidebar) &&
        ((ev.type === 'text' && ev.text === '?') || (ev.type === 'key' && ev.key === '?' && !ev.ctrl && !ev.alt))) {
      const help = keyBindings().help;
      if (help.mode !== 'insert' && [help.key, help.key2].some(k => ['?', 'Shift+?', 'Shift+/'].includes(k))) {
        this.showHelp(); return;
      }
    }
    // tab bar clicks (row 0 of the main area)
    if (ev.type === "mouse" && ev.kind === "press" && ev.button === 0 && ev.y === 0 && ev.x >= (this.sidebarVisible ? this.sidebarWidth : 0)) {
      if (this.#clickTab(ev.x)) { this.redraw(); return; }
    }
    // mouse routes by position (click = focus + dispatch)
    if (this.mainTab !== "chat") {
      const panel = this.paneWidget();
      if (panel && this.focused === panel) {
        // The pane owns keyboard while it is focused. Intercept the pane-level
        // close (q / Esc) and insert (i) keys BEFORE delegating — the panes'
        // own close handlers would close an overlay; here they switch back to
        // the chat tab. Tab/Shift+Tab (window/tab layer) and Ctrl+Left/Right
        // (panePrev/paneNext) never leak into a pane: they fall through to the
        // global shortcuts below and are switched at the window/tab layer.
        if (ev.type === "key") {
          if (ev.name === "escape" || (ev.name === "char" && ev.key === "q" && !ev.ctrl)) {
            this.setTab("chat");
            this.redraw();
            return;
          }
          if (bindingMatchFor(ev, keyBindings(), false, ["insert"])?.id === "insert") {
            // In the 子代理 pane, i belongs to the pane (focus its message
            // input); elsewhere i returns to chat and focuses the input.
            if (this.mainTab !== "subagent") {
              this.setTab("chat");
              this.focus(this.chat.input);
              this.redraw();
              return;
            }
          }
        } else if (ev.type === "text" && graphemes(ev.text).length === 1) {
          // Legacy terminals deliver q/i as text; mirror the key intercepts.
          const t = graphemes(ev.text)[0].toLowerCase();
          if (t === "q") { this.setTab("chat"); this.redraw(); return; }
          if (t === "i") { this.setTab("chat"); this.focus(this.chat.input); this.redraw(); return; }
        }
        const handled = ev.type === "key" || ev.type === "text" || ev.type === "paste" ? panel.onKey(ev) : panel.onMouse(ev);
        if (handled) { this.redraw(); return; }
        // A visible panel owns non-global text/paste even when it declines
        // the event; never leak it into the hidden chat/Input behind it.
        if (ev.type === "text" || ev.type === "paste") { this.redraw(); return; }
        // unhandled key events fall through to global shortcuts
      } else if (ev.type === "mouse" && this.sidebarVisible && this.sidebar.inside(ev.x, ev.y)) {
        if (this.focused !== this.chat.input) this.focus(this.sidebar); // INSERT exits only via Esc
        if (this.sidebar.onMouse(ev)) this.redraw();
        return;
      }
    }
    if (ev.type === "mouse") {
      // input drag-selection: the gesture continues across motion events
      // even when the pointer leaves the input area
      if (ev.kind === "release" && ev.button === 0 && this.inputDrag) {
        this.inputDrag = false;
        if (this.chat.input.onMouse(ev)) this.redraw();
        return;
      }
      // Split-window divider drag: press within ±1 of a split separator.
      if (this.winTree && ev.kind === "press" && ev.button === 0 && !this.draggingDivider) {
        const sep = this.#hitSplitSeparator(ev.x, ev.y);
        if (sep) { this.#splitDrag = sep; this.redraw(); return; }
      }
      if (this.#splitDrag) {
        const sd = this.#splitDrag;
        if (ev.kind === "drag" && ev.button === 0) {
          const { node, rect } = sd;
          const horizontal = node.dir === "right" || node.dir === "left";
          const span = horizontal ? Math.max(2, rect.w - 1) : Math.max(2, rect.h - 1);
          const pos = horizontal ? (ev.x - rect.x) : (ev.y - rect.y);
          node.ratio = Math.min(0.8, Math.max(0.2, sd.reverse ? 1-pos/span : pos/span));
          this.layout(); this.redraw();
          return;
        }
        if (ev.kind === "release" && ev.button === 0) { this.#splitDrag = null; this.redraw(); return; }
      }
      // Draggable sidebar divider: press on the boundary column (±1) starts a
      // resize; drag events (motion flag) update the width live.
      const divX = this.sidebarVisible ? this.sidebarWidth : -1;
      const onDivider = divX >= 0 && ev.y >= 1 && ev.x >= divX - 1 && ev.x <= divX + 1;
      if (ev.kind === "press" && ev.button === 0 && onDivider) {
        this.draggingDivider = true;
        this.redraw();
        return;
      }
      if (this.draggingDivider) {
        if (ev.kind === "drag" && ev.button === 0) {
          const nw = Math.max(14, Math.min(ev.x, Math.floor(this.screen.w * 0.6)));
          if (nw !== this.sidebarWidth) { this.sidebarWidth = nw; this.layout(); this.redraw(); }
          return;
        }
        if (ev.kind === "release" && ev.button === 0) { this.draggingDivider = false; this.redraw(); return; }
      }
      if (this.winTree && !ev.motion) {
        for (const [leaf,r] of this.#layoutLeaves().panes) {
          if (leaf===this.lastMainLeaf || ev.x<r.x || ev.y<r.y || ev.x>=r.x+r.w || ev.y>=r.y+r.h) continue;
          if (ev.kind === 'press' && ev.button === 0) this.#focusLeaf(leaf);
          if (ev.kind === 'wheel-up' || ev.kind === 'wheel-down') this.windowViews.scroll(leaf,ev.kind === 'wheel-up' ? 3 : -3);
          return;
        }
      }
      if (awaiting && ev.x >= (this.sidebarVisible ? this.sidebarWidth : 0)) return;
      // Pure mouse motion must never change focus/mode (vim-style: INSERT is
      // keyboard-only). It reaches just the already-focused widget (drag select).
      if (ev.motion) {
        if (this.inputDrag) {
          if (this.chat.input.onMouse(ev)) this.redraw();
          return;
        }
        if (this.focused?.onMouse?.(ev)) this.redraw();
        return;
      }
      if (this.sidebarVisible && this.sidebar.inside(ev.x, ev.y)) {
        if (this.focused !== this.chat.input) this.focus(this.sidebar); // INSERT exits only via Esc
        if (this.sidebar.onMouse(ev)) this.redraw();
      } else if (this.chat.input.inside(ev.x, ev.y)) {
        // A direct click follows ordinary editor expectations and enters input;
        // keyboard-only users can still use the optional i/Esc Vim flow.
        if (ev.kind === "press" && ev.button === 0) {
          this.focus(this.chat.input);
          this.inputDrag = true;
          if (this.chat.input.onMouse(ev)) this.redraw();
        } else if (ev.kind === "release" && ev.button === 0) {
          this.inputDrag = false;
          if (this.chat.input.onMouse(ev)) this.redraw();
        } else if (this.focused === this.chat.input) {
          if (this.chat.input.onMouse(ev)) this.redraw();
        }
      } else if (this.chat.inside(ev.x, ev.y)) {
        if (this.focused !== this.chat.input) this.focus(this.chat); // INSERT exits only via Esc
        if (this.chat.onMouse(ev)) this.redraw();
      } else if (this.focused?.onMouse?.(ev)) {
        this.redraw();
      }
      return;
    }
    // Bracketed paste is its own event, not a key event. Handle it before the
    // key-only router; nesting this branch below `ev.type === "key"` made image
    // paste permanently unreachable.
    if (ev.type === "paste" && this.focused === this.chat.input) {
      if (!this.chat.pasteClipboardImage(ev)) this.chat.input.onKey(ev);
      this.redraw();
      return;
    }
    // global keys
    if (ev.type === "key") {
      // INSERT mode: Esc exits, everything else goes to the input for editing.
      // Global shortcuts (Ctrl+P, Ctrl+B, F7, …) are disabled here so plain
      // typing and Ctrl+J / Shift+Enter newlines behave like a normal editor.
      if (this.focused === this.chat.input) {
        const inputShell = this.inputShellBindingFor(ev);
        if (ev.name === "escape" || inputShell?.id === "leaveInsert") {
          // Esc closes the open / command candidate bar first, then exits
          // insert — Esc is the ONLY way out of insert mode.
          if (this.chat.input.cmdOpen) { this.chat.input.cmdOpen = false; this.redraw(); return; }
          // Esc only exits editing. A second, NORMAL-mode Esc may cancel.
          this.focus(this.chat);
          this.toast(this.chat.running ? "已退出输入；NORMAL 下 Esc 可中断当前回合" : "已退出输入（i 重新进入）");
        } else if (inputShell?.id === "insertFilePicker") {
          this.showFilePicker();
        } else if (inputShell?.id === "pasteImage") {
          if (!this.chat.pasteClipboardImage()) this.chat.input.onKey(ev);
        } else {
          this.chat.input.onKey(ev);
        }
        this.redraw();
        return;
      }
      if (this.searchActive) {
        this.#onSearchKey(ev);
        this.redraw();
        return;
      }
      // Ctrl+Shift+R forces a full repaint without colliding with Ctrl+L tab navigation.
      if (ev.ctrl && ev.shift && ev.name === "char" && ev.key?.toLowerCase() === "r") {
        this.forceFullRedraw();
        this.toast("终端已完整重绘");
        return;
      }
      // Structural window/tab keys (NORMAL mode only — INSERT keeps editor
      // semantics: Tab still completes in the input, Ctrl+Left/Right are editor
      // motions). Tab toggles the focused window (list ↔ main); Backtab cycles
      // the main-window tabs (chat → trajectory → subagent → tasks). Ctrl+Left/
      // Right (panePrev/paneNext) are editable bindings matched below and also
      // switch the focused window.
      if (this.#handleStructuralKey(ev)) return;
      // Editable global bindings: two slots per function, resolved by the
      // keybindings registry (tui-config.json keyBindings.<id>).
      const hit = bindingMatchFor(ev, keyBindings(), false, KEYBINDING_ORDER);
      if (hit && this.#runBinding(hit.id, hit.slot)) return;
      if (bindingMatchFor(ev, keyBindings(), false, ["copySelection"])?.id === "copySelection") {
        if (this.focused === this.chat) this.chat.onKey(ev);
        else this.toast("请先在正文中选择要复制的内容");
        this.redraw(); return;
      }
      if (bindingMatchFor(ev, keyBindings(), false, ["quitDouble"])?.id === "quitDouble") {
        // NORMAL-mode Ctrl+C: two presses within the toast window exit the
        // process; the first press just warns (insert mode owns Ctrl+C for
        // clearing the input).
        if (this.focused === this.chat?.input) return false;
        const now = Date.now();
        if (this.ctrlCUntil != null && now < this.ctrlCUntil) { this.stop(); return; }
        this.ctrlCUntil = now + 3000;
        this.toast("再按一次 Ctrl+C 退出 TUI");
        return;
      }
      if (ev.name === "escape") {
        // Selection/search modes retain first refusal; interruption uses a
        // separate second Esc press and never fires directly from key one.
        if (this.focused === this.chat && (this.searchQuery || this.chat.cursorMode !== 'block' || this.chat.selStart != null)) {
          this.chat.onKey(ev); this.redraw(); return;
        }
        if (this.#interruptIfRunning()) return;
        if (this.focused === this.sidebar) { this.setFocusedWindow("main"); this.focus(this.chat); this.redraw(); }
        else if (this.mainTab !== "chat") this.setTab("chat");
        return;
      }
    }
    // nvim-style normal mode: single chars are shortcuts (chat first, then the
    // focused pane). Multi-char text (paste/IME) still types into the input.
    if ((ev.type === "text" || ev.type === "paste") && this.focused !== this.chat.input) {
      if (this.searchActive) {
        this.#onSearchKey(ev);
        this.redraw();
        return;
      }
      if (graphemes(ev.text).length === 1) {
        // Legacy terminals deliver Shift+letter and Space as text. Route to
        // the focused pane first — a focused sidebar must never mutate the
        // hidden chat behind it — then fall back to transcript NORMAL keys.
        const text = graphemes(ev.text)[0];
        const asKey = {
          type: "key", name: "char",
          key: text.toLowerCase(), text,
          ctrl: false, alt: false, shift: text !== text.toLowerCase(),
        };
        if (this.focused && this.focused !== this.chat && this.focused !== this.chat.input && this.focused.onKey?.(asKey)) { this.redraw(); return; }
        if (this.chat.onKey(asKey)) { this.redraw(); return; }
        if (this.focused && this.focused !== this.chat.input && this.focused.onKey?.(asKey)) { this.redraw(); return; }
        this.toast("按 i 进入输入");
        return;
      }
      this.focus(this.chat.input);
      this.chat.input.onKey(ev);
      this.redraw();
      return;
    }
    // focused widget
    if (this.focused) {
      const handled = ev.type === "mouse" ? this.focused.onMouse?.(ev) : this.focused.onKey?.(ev);
      if (handled) this.redraw();
    }
  }

  startSearch() {
    this.searchSeq++;
    this.searchActive = true;
    this.searchInput.manageHistory = true;
    this.searchInput.history = searchHistory(this.drafts.workspace(this.currentSession));
    this.searchInput.histIdx = -1;
    this.searchInput.setValue("");
    this.searchState = { phase: "input", query: "", rows: [], selected: 0, collapsed: new Set(), typeFold: new Set(), preview: [], previewScroll: 0, loading: false, hasMore: false, fallback: false, fallbackError: null, sort: "relevance", helpVisible: false, helpScroll: 0 };
    this.focus(this.searchInput);
    this.redraw();
  }

  #searchWorkspaceFor(sessionId) {
    const ws = (this.workspaceItems ?? []).find((item) => (item.sessionIds ?? []).includes(sessionId));
    return ws ? { key: ws.workspaceId ?? ws.id ?? ws.path, title: ws.title ?? ws.name ?? ws.path ?? "工作区" } : { key: "ungrouped", title: "未分组" };
  }

  #searchBlockText(node, block = null) {
    if (!block) return String(node?.text ?? "");
    const fields = [block.name, block.text, block.args, block.result];
    return fields.filter((value) => value != null && value !== "").map((value) => {
      if (typeof value === "string") return value;
      // Structured fields pretty-print so search previews stay readable too;
      // the match scan runs on the same text, keeping highlighting consistent.
      try { return prettyJson(JSON.stringify(value)) ?? JSON.stringify(value); } catch { return String(value); }
    }).join("\n");
  }

  #mergeHistoryEvents(older, newer) {
    const bySeq = new Map();
    for (const wrapped of [...(older ?? []), ...(newer ?? [])]) {
      const seq = wrapped?.event?.seq;
      if (seq == null) continue;
      bySeq.set(seq, wrapped);
    }
    return [...bySeq.values()].sort((a, b) => a.event.seq - b.event.seq);
  }

  /** Resolve one Host search hit into session-level matches. `deep` pages back
   *  toward the FTS hit; fallback scans stay on the single tail page. */
  async #resolveSearchSession(sessionId, snippet, lower, seq, state, { deep = true } = {}) {
    let history;
    try { history = await this.api.call("session.history", { sessionId, maxMessages: 80 }); }
    catch { history = { events: [], hasMore: false }; }
    if (seq !== this.searchSeq || !this.searchActive || this.searchState !== state) return null;
    let allEvents = this.#mergeHistoryEvents([], history.events);
    const contains = (list) => list.some((node) => node.kind === "assistant" ? (node.blocks ?? []).some((block) => this.#searchBlockText(node, block).toLowerCase().includes(lower)) : this.#searchBlockText(node).toLowerCase().includes(lower));
    let resolved = contains(nodeForEvents(allEvents, this.log));
    // Probe each bounded page independently, then derive the accumulated
    // window once. Rebuilding an ever-growing history on every page made a
    // deep search quadratic while adding no useful precision.
    for (let page = 0; deep && !resolved && history.hasMore && page < 40; page++) {
      const beforeSeq = allEvents[0]?.event?.seq;
      if (beforeSeq == null) break;
      let older;
      try { older = await this.api.call("session.history", { sessionId, beforeSeq, maxMessages: 80 }); }
      catch (error) {
        // The Host index already succeeded. A history-page failure only makes
        // this hit approximate; it must not masquerade as an unavailable index
        // and discard every other resolved candidate via the global fallback.
        this.log("search history page failed:", sessionId, error?.message ?? error);
        history = { ...history, hasMore: false };
        break;
      }
      if (seq !== this.searchSeq || !this.searchActive || this.searchState !== state) return null;
      const merged = this.#mergeHistoryEvents(older.events, allEvents);
      const newBeforeSeq = merged[0]?.event?.seq;
      if (!older.events?.length || newBeforeSeq == null || newBeforeSeq >= beforeSeq) { history = { ...history, hasMore: false }; break; }
      resolved = contains(nodeForEvents(older.events, this.log));
      allEvents = merged; history = { ...older, events: allEvents };
    }
    const nodes = nodeForEvents(allEvents, this.log);
    const matches = [];
    for (let ni = 0; ni < nodes.length; ni++) {
      const node = nodes[ni];
      if (node.kind === "assistant") {
        for (let bi = 0; bi < (node.blocks ?? []).length; bi++) {
          const block = node.blocks[bi], text = this.#searchBlockText(node, block);
          if (text.toLowerCase().includes(lower)) matches.push({ nodeIdx: ni, blockIdx: bi, kind: block.kind, text, seq: node.firstSeq ?? node.lastSeq });
        }
      } else {
        const text = this.#searchBlockText(node);
        if (text.toLowerCase().includes(lower)) matches.push({ nodeIdx: ni, blockIdx: null, kind: node.kind, text, seq: node.firstSeq ?? node.lastSeq });
      }
    }
    if (!matches.length && deep) matches.push({ nodeIdx: -1, blockIdx: null, kind: "snippet", text: snippet ?? "", seq: null, approximate: true });
    const session = this.sessions.find((item) => item.sessionId === sessionId);
    const projections = history.projections?.values ?? {};
    // Sessions absent from the sidebar list still sort correctly: the tail
    // page's newest event time is a faithful proxy for "最近更新".
    const lastEvent = allEvents.length ? Math.max(...allEvents.map((entry) => Number(entry?.event?.time) || 0)) : 0;
    const updatedAt = session?.updatedAt ?? lastEvent ?? projections.updatedAt ?? projections.lastUpdatedAt ?? projections.updated ?? 0;
    return { sessionId, title: session?.projections?.values?.title ?? projections.title ?? sessionId.slice(0, 8), updatedAt, snippet: snippet ?? "", nodes, matches, hasMore: history.hasMore, beforeSeq: allEvents[0]?.event?.seq ?? null };
  }

  /** Bounded local scan over loaded sessions when the Host FTS index is absent. */
  async #localSearchFallback(query, lower, seq, state) {
    const groups = new Map();
    const candidates = (this.sessions ?? []).filter((session) => !session.blank).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, 20);
    state.progress = { done: 0, found: 0, total: candidates.length, label: "本地扫描（无 Host 索引）" };
    this.redraw();
    for (let rank = 0; rank < candidates.length; rank++) {
      const session = candidates[rank];
      state.progress = { ...state.progress, label: this.#searchTitleFor(session.sessionId) };
      this.redraw();
      const entry = await this.#resolveSearchSession(session.sessionId, "", lower, seq, state, { deep: false });
      if (entry === null) return null;
      entry.rank = rank;
      state.progress.done++;
      if (entry.matches.length === 0) continue;
      state.progress.found++;
      const ws = this.#searchWorkspaceFor(session.sessionId);
      if (!groups.has(ws.key)) groups.set(ws.key, { ...ws, sessions: [] });
      groups.get(ws.key).sessions.push(entry);
      this.redraw();
    }
    return [...groups.values()];
  }

  async #executeSearch() {
    const state = this.searchState;
    const query = this.searchInput.value.trim();
    if (!state || !query || state.loading) { if (!query) this.toast("请输入搜索内容"); return; }
    rememberSearchQuery(query, this.drafts.workspace(this.currentSession));
    this.searchInput.history = searchHistory(this.drafts.workspace(this.currentSession)); this.searchInput.histIdx = -1;
    state.loading = true; state.error = null; state.fallback = false; state.fallbackError = null; state.progress = { done: 0, total: 0, label: "" }; state.phase = "results"; state.query = query; state.rows = []; state.preview = []; state.selected = 0; this.searchClick = null; this.focus(this); this.redraw();
    const seq = ++this.searchSeq;
    const lower = query.toLowerCase();
    try {
      const result = await this.api.call("session.search", { query });
      if (seq !== this.searchSeq || !this.searchActive || this.searchState !== state) return;
      const groups = new Map();
      // Defensive dedupe keeps row identities, fold state and selection keys
      // stable even if a Host implementation repeats one session candidate.
      const seenSessions = new Set();
      const hits = (Array.isArray(result.items) ? result.items : []).filter((hit) => {
        if (typeof hit?.sessionId !== "string" || !hit.sessionId || seenSessions.has(hit.sessionId)) return false;
        seenSessions.add(hit.sessionId);
        return true;
      });
      state.progress = { done: 0, total: hits.length, label: "搜索完成，开始解析候选会话" };
      this.redraw();
      for (let rank = 0; rank < hits.length; rank++) {
        const hit = hits[rank];
        state.progress = { ...state.progress, label: this.#searchTitleFor(hit.sessionId) };
        this.redraw();
        const entry = await this.#resolveSearchSession(hit.sessionId, hit.snippet ?? "", lower, seq, state, { deep: true });
        if (entry === null) return;
        entry.rank = rank;
        state.progress.done++;
        const ws = this.#searchWorkspaceFor(hit.sessionId);
        if (!groups.has(ws.key)) groups.set(ws.key, { ...ws, sessions: [] });
        groups.get(ws.key).sessions.push(entry);
        this.redraw();
      }
      if (seq !== this.searchSeq || !this.searchActive || this.searchState !== state) return;
      state.groups = [...groups.values()]; state.hasMore = !!result.hasMore; state.loading = false; state.progress = null; this.#flattenSearchRows();
    } catch (error) {
      if (seq !== this.searchSeq || !this.searchActive || this.searchState !== state) return;
      // Deployments without @deepseek-ai/dsh-session-query reject session.search.
      // Degrade to a bounded local scan over the already-loaded sessions.
      const groups = await this.#localSearchFallback(query, lower, seq, state);
      if (groups === null) return;
      state.groups = groups; state.hasMore = false; state.loading = false; state.fallback = true; state.fallbackError = error.message; state.progress = null;
      this.#flattenSearchRows();
      this.toast("Host 搜索索引不可用；已改用本地有界扫描");
    }
    if (seq === this.searchSeq && this.searchState === state) this.redraw();
  }

  #searchTitleFor(sessionId) {
    const session = this.sessions.find((item) => item.sessionId === sessionId);
    return session?.projections?.values?.title ?? sessionId.slice(0, 8);
  }

  #searchSortLabel(sort) { return { relevance: "相关度", recent: "最近更新", matches: "命中数" }[sort] ?? "相关度"; }
  #searchSessionComparator(sort) {
    const rank = (entry) => entry.rank ?? Number.MAX_SAFE_INTEGER;
    if (sort === "recent") return (a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || rank(a) - rank(b);
    if (sort === "matches") return (a, b) => (b.matches?.length ?? 0) - (a.matches?.length ?? 0) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || rank(a) - rank(b);
    return (a, b) => rank(a) - rank(b);
  }

  #flattenSearchRows() {
    const state = this.searchState; if (!state) return;
    const selectedKey = state.rows?.[state.selected]?.key ?? null;
    const compare = this.#searchSessionComparator(state.sort);
    const groups = (state.groups ?? []).map((group) => ({ ...group, sessions: [...group.sessions].sort(compare) }));
    groups.sort((a, b) => compare(a.sessions[0] ?? {}, b.sessions[0] ?? {}));
    const rows = [];
    for (const group of groups) {
      rows.push({ kind: "workspace", key: `w:${group.key}`, group });
      if (state.collapsed.has(`w:${group.key}`)) continue;
      for (const session of group.sessions) {
        rows.push({ kind: "session", key: `s:${session.sessionId}`, session, group });
        if (state.collapsed.has(`s:${session.sessionId}`)) continue;
        // Newest matches first: the freshest hit is usually the relevant one.
        for (let mi = session.matches.length - 1; mi >= 0; mi--) {
          const match = session.matches[mi];
          if (state.typeFold.has(match.kind)) continue;
          rows.push({ kind: "match", key: `m:${session.sessionId}:${mi}`, session, group, match, matchIndex: mi });
        }
      }
    }
    state.rows = rows;
    const kept = selectedKey == null ? -1 : rows.findIndex((row) => row.key === selectedKey);
    state.selected = kept >= 0 ? kept : Math.min(state.selected, Math.max(0, rows.length - 1));
    this.#updateSearchPreview();
  }

  #searchSplit() {
    // Keep both panes usable. On genuinely narrow terminals the left result
    // tree takes half the surface instead of consuming the entire preview.
    const w = this.screen.w;
    return Math.max(8, Math.min(Math.max(24, Math.floor(w * 0.36)), 48, w - 16));
  }

  /** Flattened single-line label for a match row (cached per match). */
  #searchRowLabel(row) {
    row.match._flat ??= row.match.text.replace(/\s+/g, " ");
    return row.match._flat;
  }

  /** Wrapped preview lines with source offsets, cached per item per width so a
   *  megabyte block is wrapped once per selection/resize, not once per frame. */
  #searchItemWrap(item, width) {
    const cached = item._wrap;
    if (cached && cached.width === width) return cached.lines;
    const lines = wrapDisplayTextWithOffsets(item.text || "（空）", width);
    item._wrap = { width, lines };
    return lines;
  }

  /** Query ranges for one preview item, cached; cap bounds the scan so huge
   *  tool results never stall a frame (matches past the cap stay plain). */
  #searchItemRanges(item, query) {
    if (item._ranges && item._ranges.query === query) return item._ranges.ranges;
    const ranges = caseInsensitiveRanges(item.text || "（空）", query, 200000);
    item._ranges = { query, ranges };
    return ranges;
  }

  #putSearchSeg(s, px, y, t, limitX, style) {
    const avail = limitX - px;
    if (avail <= 0 || !t) return px;
    const tt = strWidth(t) > avail ? truncate(t, avail) : t;
    s.text(px, y, tt, style);
    return px + strWidth(tt);
  }

  /** Paint wrapped lines with cross-wrap highlighting: `lines` are
   *  {text,start,end} and `ranges` are source-grapheme [start,end) matches,
   *  so a query spanning a wrap boundary lights up on both lines. */
  #paintSearchLines(s, x, y, lines, ranges, width, style) {
    let pi = 0, py = y;
    for (const line of lines) {
      const lg = graphemes(line.text);
      let px = x, local = 0;
      while (pi < ranges.length && ranges[pi].end <= line.start) pi++;
      for (let k = pi; k < ranges.length && ranges[k].start < line.end; k++) {
        const r = ranges[k];
        // Convert source-grapheme range to line-local indices.
        const a = Math.max(r.start, line.start) - line.start;
        const b = Math.min(r.end, line.end) - line.start;
        if (a > local) px = this.#putSearchSeg(s, px, py, lg.slice(local, a).join(""), x + width, style);
        px = this.#putSearchSeg(s, px, py, lg.slice(a, b).join(""), x + width, { ...style, bg: T.WARN, fg: T.SELFG });
        local = b;
      }
      px = this.#putSearchSeg(s, px, py, lg.slice(local).join(""), x + width, style);
      py++;
    }
  }

  #searchRowPrefix(row, selected, width) {
    const desired = `    ${selected ? "=>" : "  "} [${row.match.kind}] `;
    if (strWidth(desired) + 1 <= width) return desired;
    if (width >= 4) return selected ? " => " : "    ";
    return selected && width >= 2 ? "> " : "";
  }

  #searchPreviewPrefix(item) {
    const desired = `${item.active ? "=>" : "  "} [${item.kind}] `;
    const available = Math.max(0, this.screen.w - this.#searchSplit() - 4);
    if (strWidth(desired) + 3 <= available) return desired;
    return available >= 4 ? (item.active ? "=> " : "   ") : "";
  }

  #searchPreviewPrefixWidth(state = this.searchState) {
    let width = 0;
    for (const item of state?.preview ?? []) {
      if (!state.typeFold.has(item.kind)) width = Math.max(width, strWidth(this.#searchPreviewPrefix(item)));
    }
    return width;
  }

  #searchPreviewMetrics(state = this.searchState) {
    const width = Math.max(1, this.screen.w - this.#searchSplit() - 4 - this.#searchPreviewPrefixWidth(state));
    let lines = 0;
    for (const item of state?.preview ?? []) {
      if (state.typeFold.has(item.kind)) continue;
      lines += this.#searchItemWrap(item, width).length;
    }
    const viewHeight = Math.max(1, this.screen.h - 5);
    return { width, viewHeight, maxScroll: Math.max(0, lines - viewHeight) };
  }

  #scrollSearchPreview(delta) {
    const state = this.searchState; if (!state) return;
    const { maxScroll } = this.#searchPreviewMetrics(state);
    state.previewScroll = Math.max(0, Math.min(maxScroll, state.previewScroll + delta));
  }

  #updateSearchPreview() {
    const state = this.searchState; const row = state?.rows[state.selected]; if (!state) return;
    if (row?.kind === "match" && row.match.nodeIdx >= 0) {
      const from = Math.max(0, row.match.nodeIdx - 2), to = Math.min(row.session.nodes.length, row.match.nodeIdx + 3);
      state.preview = row.session.nodes.slice(from, to).flatMap((node, offset) => node.kind === "assistant" ? (node.blocks ?? []).map((block) => ({ kind: block.kind, text: this.#searchBlockText(node, block), active: from + offset === row.match.nodeIdx && block === node.blocks?.[row.match.blockIdx] })) : [{ kind: node.kind, text: this.#searchBlockText(node), active: from + offset === row.match.nodeIdx }]);
    } else if (row?.session) state.preview = [{ kind: "text", text: row.session.snippet }];
    else state.preview = [];
    // Follow the selection: the active block's first wrapped line scrolls into
    // view even when the neighbouring blocks are long. Manual Ctrl+↑/↓ keeps
    // working afterwards; the next selection change re-follows.
    state.previewScroll = 0;
    const activeIdx = state.preview.findIndex((item) => item.active);
    if (activeIdx >= 0) {
      const { width, viewHeight, maxScroll } = this.#searchPreviewMetrics(state);
      let logical = 0;
      for (let i = 0; i < state.preview.length; i++) {
        const item = state.preview[i];
        if (state.typeFold.has(item.kind)) continue;
        const h = this.#searchItemWrap(item, width).length;
        if (i === activeIdx) { state.previewScroll = Math.min(maxScroll, Math.max(0, Math.min(logical, logical + h - viewHeight))); break; }
        logical += h;
      }
    }
  }

  async #jumpSearchResult(row) {
    if (!row?.session) return;
    const sessionId = row.session.sessionId;
    const query = row.query ?? this.searchState?.query ?? "";
    const jumpSeq = ++this.searchSeq;
    this.searchActive = false; this.searchState = null;
    await this.openSession(sessionId);
    // The user may have started another search while the session was loading.
    // Never let this stale jump steal its focus or apply an old highlight.
    if (jumpSeq !== this.searchSeq || this.searchActive || this.currentSession !== sessionId) return;
    this.setMode("chat"); this.focus(this.chat);
    if (row.kind === "match" && row.match.approximate) {
      this.toast("Host 找到该会话，但在解析预算内未定位到精确正文；已打开会话尾部");
    } else if (row.kind === "match" && row.match.nodeIdx >= 0) {
      const targetSeq = row.match.seq;
      const findIndex = () => {
        const byId = this.chat.nodes.findIndex(node => row.match.callId ?
          node.blocks?.some(b => b.callId === row.match.callId) : (row.match.messageId && node.id === row.match.messageId));
        if (byId >= 0) return byId;
        if (targetSeq == null && (row.match.callId || row.match.messageId)) return -1;
        return targetSeq == null ? row.match.nodeIdx : this.chat.nodes.findIndex(node => node.firstSeq <= targetSeq && node.lastSeq >= targetSeq);
      };
      let index = findIndex();
      // Search may have resolved up to forty 80-message pages; use the same
      // page size and budget while opening the target conversation.
      for (let i = 0; index < 0 && this.chat.hasMore && i < 40; i++) {
        await this.chat.loadOlder(null, 80);
        if (jumpSeq !== this.searchSeq || this.searchActive || this.currentSession !== sessionId) return;
        index = findIndex();
      }
      if (index >= 0) {
        this.chat.jumpToNode(index);
        const tool = row.match.callId ? this.chat.nodes[index].blocks?.findIndex(b => b.callId === row.match.callId) : -1;
        const blockIdx = tool >= 0 ? tool : row.match.blockIdx;
        const block = this.chat.blockItems.findIndex((item) => item.nodeIdx === index && (blockIdx == null || item.blockIdx === blockIdx) && (row.match.kind !== "code" || item.kind === "code"));
        if (block >= 0) {
          const item = this.chat.blockItems[block]; this.chat.blockSel = block; this.chat.cursorMode = "block"; this.chat.cursor = { line: item.headerLine, col: 0 }; this.chat.view.scrollY = Math.max(0, item.headerLine - 2);
          this.searchQuery = query || null;
          this.searchQueryTarget = { nodeKey: item.nodeKey, blockIdx: item.blockIdx }; // exact matched block
          this.chat.queueRebuild();
        } else {
          this.toast("已定位到消息，但匹配块当前不可见");
        }
      } else {
        this.toast("在历史加载预算内未能定位该匹配；已打开会话尾部");
      }
    }
    this.redraw();
  }

  #searchHelpLines() {
    return [
      ["查询与退出", "Enter 执行查询/打开匹配；/ 返回编辑；Esc 关闭帮助或退出搜索"],
      ["查询历史", "编辑阶段 ↑/↓ 回溯最近 20 条持久化查询"],
      ["结果导航", "↑/↓ 逐项选择；PgUp/PgDn 翻页；Home/End 跳到首尾"],
      ["树形折叠", "Space 或 Enter 折叠/展开工作区、会话"],
      ["类型折叠", "t 切换思考匹配；b 切换工具匹配"],
      ["排序", "s 循环：相关度 → 最近更新 → 命中数，并保留当前项"],
      ["预览滚动", "Ctrl+↑/↓ 每次 3 行；Ctrl+PgUp/PgDn 整页滚动"],
      ["命中显示", "结果与预览高亮查询词；会话内匹配按最新优先"],
      ["跳转高亮", "Enter 打开匹配后只高亮对应正文块；Esc 清除"],
      ["索引范围", "Host 索引覆盖 user/assistant；工具、参数、结果和思考在候选会话内补充匹配"],
      ["降级搜索", "Host 索引不可用时，本地扫描最近更新的 20 个非空会话近期历史"],
      ["结果上限", "Host 候选被截断时会提示缩小查询；仅摘要结果会明确标注"],
      ["查询长度", "查询会去除首尾空白；空查询不会执行或写入历史"],
      ["帮助导航", "Shift+/（?）切换帮助；↑/↓、PgUp/PgDn、Home/End 滚动"],
      ["关闭帮助", "再次按 Shift+/ 或 Esc 返回搜索"],
      ["鼠标", "点击结果行选中、双击跳转或折叠；滚轮按位置滚动列表/预览/帮助页；点击查询行回到输入"],
      ["提示", "帮助打开时不会触发搜索、排序、折叠或跳转"],
    ];
  }

  /** List geometry shared by the renderer and the mouse hit-test so a click
   *  always lands on the row the user saw. */
  #searchListLayout(state) {
    let y0 = 3;
    if (state.error) y0++;
    if (state.fallback) y0++;
    if (state.hasMore && state.rows.length) y0++;
    const available = Math.max(1, this.screen.h - y0 - 2);
    const scroll = Math.max(0, Math.min(Math.max(0, state.rows.length - available), state.selected - Math.floor(available / 2)));
    return { y0, available, scroll };
  }

  #onSearchMouse(ev) {
    const state = this.searchState; if (!state) return;
    if (ev.kind === "press" && ev.button === 0 && ev.y === 1 && !state.helpVisible) {
      // Clicking the query row re-enters the input phase (results → / → query).
      if (state.phase !== "input") { state.phase = "input"; this.searchInput.setValue(state.query); }
      this.focus(this.searchInput);
      return;
    }
    if (ev.kind === "wheel-up" || ev.kind === "wheel-down") {
      const delta = ev.kind === "wheel-up" ? -1 : 1;
      if (state.helpVisible) {
        const maxScroll = Math.max(0, this.#searchHelpLines().length - Math.max(1, this.screen.h - 5));
        state.helpScroll = Math.max(0, Math.min(maxScroll, state.helpScroll + delta * 3));
        return;
      }
      if (state.phase !== "results" || state.loading) return;
      if (ev.x > this.#searchSplit()) { this.#scrollSearchPreview(delta * 3); return; }
      if (state.rows.length) { state.selected = wrapIndex(state.selected + delta, state.rows.length); this.#updateSearchPreview(); }
      return;
    }
    if (ev.kind !== "press" || ev.button !== 0 || state.helpVisible || state.loading || state.phase !== "results") return;
    const split = this.#searchSplit();
    if (ev.x > split || ev.y <= 2) return; // preview pane: wheel-only; title rows: no action
    const { y0, available, scroll } = this.#searchListLayout(state);
    const index = scroll + (ev.y - y0);
    if (index < 0 || index >= state.rows.length) return;
    const row = state.rows[index];
    const now = Date.now();
    const click = this.searchClick;
    if (click && click.index === index && now - click.at < 400) {
      // Double-click: jump to the match, or toggle a workspace/session fold.
      this.searchClick = null;
      if (row.kind === "match") void this.#jumpSearchResult(row);
      else { if (state.collapsed.has(row.key)) state.collapsed.delete(row.key); else state.collapsed.add(row.key); this.#flattenSearchRows(); }
      return;
    }
    this.searchClick = { index, at: now };
    if (index === state.selected) return;
    state.selected = index;
    this.#updateSearchPreview();
  }

  #onSearchKey(ev) {
    const state = this.searchState; if (!state) return;
    const helpKey = (ev.type === "text" && ev.text === "?") || (ev.type === "key" && ev.name === "char" && (ev.key === "?" || ev.key === "/" && ev.shift) && !ev.ctrl && !ev.alt);
    if (helpKey) {
      state.helpVisible = !state.helpVisible; state.helpScroll = 0;
      this.focus(state.helpVisible ? this : state.phase === "input" ? this.searchInput : this);
      return;
    }
    if (ev.type === "key" && ev.name === "escape") {
      if (state.helpVisible) { state.helpVisible = false; state.helpScroll = 0; this.focus(state.phase === "input" ? this.searchInput : this); return; }
      this.searchSeq++; this.searchActive = false; this.searchState = null; this.focus(this.chat); this.layout(); return;
    }
    if (state.helpVisible) {
      if (ev.type !== "key") return;
      const viewHeight = Math.max(1, this.screen.h - 5), maxScroll = Math.max(0, this.#searchHelpLines().length - viewHeight);
      const page = Math.max(1, viewHeight - 1);
      if (ev.name === "up" || ev.name === "down" || ev.name === "pgup" || ev.name === "pgdn" || ev.name === "home" || ev.name === "end") {
        const next = ev.name === "up" ? state.helpScroll - 1 : ev.name === "down" ? state.helpScroll + 1 : ev.name === "pgup" ? state.helpScroll - page : ev.name === "pgdn" ? state.helpScroll + page : ev.name === "home" ? 0 : maxScroll;
        state.helpScroll = Math.max(0, Math.min(maxScroll, next));
      }
      return;
    }
    if (state.phase === "input") {
      if (ev.type === "key" && ev.name === "enter") { void this.#executeSearch(); return; }
      this.searchInput.onKey(ev); return;
    }
    if (ev.type === "text" && graphemes(ev.text ?? "").length === 1) {
      const text = graphemes(ev.text)[0];
      ev = { type: "key", name: "char", key: text.toLowerCase(), text, ctrl: false, alt: false, shift: text !== text.toLowerCase() };
    }
    if (ev.type !== "key") return;
    if (ev.name === "char" && ev.key === "/" && !ev.ctrl) { state.phase = "input"; this.searchInput.setValue(state.query); this.focus(this.searchInput); return; }
    if (ev.ctrl && (ev.name === "up" || ev.name === "down")) { this.#scrollSearchPreview(ev.name === "up" ? -3 : 3); return; }
    if (ev.ctrl && (ev.name === "pgup" || ev.name === "pgdn")) { const page = Math.max(1, this.screen.h - 5); this.#scrollSearchPreview(ev.name === "pgup" ? -page : page); return; }
    if (ev.name === "pgup" || ev.name === "pgdn" || ev.name === "home" || ev.name === "end") {
      if (state.rows.length === 0) return;
      const page = Math.max(1, this.screen.h - 7);
      const next = ev.name === "pgup" ? state.selected - page : ev.name === "pgdn" ? state.selected + page : ev.name === "home" ? 0 : state.rows.length - 1;
      state.selected = Math.max(0, Math.min(state.rows.length - 1, next));
      this.#updateSearchPreview();
      return;
    }
    if ((ev.name === "up" || ev.name === "down") && state.rows.length) { state.selected = wrapIndex(state.selected + (ev.name === "up" ? -1 : 1), state.rows.length); this.#updateSearchPreview(); return; }
    const row = state.rows[state.selected];
    if (ev.name === "char" && ev.key === " " && !ev.ctrl && row && row.kind !== "match") { const key = row.key; if (state.collapsed.has(key)) state.collapsed.delete(key); else state.collapsed.add(key); this.#flattenSearchRows(); return; }
    if (ev.name === "char" && ev.key === "s" && !ev.ctrl && !ev.shift) {
      const sorts = ["relevance", "recent", "matches"];
      state.sort = sorts[(sorts.indexOf(state.sort) + 1) % sorts.length];
      this.#flattenSearchRows();
      this.toast(`搜索排序：${this.#searchSortLabel(state.sort)}`);
      return;
    }
    if (ev.name === "char" && (ev.key === "t" || ev.key === "b") && !ev.ctrl && !ev.shift) { const kind = ev.key === "t" ? "reasoning" : "tool"; if (state.typeFold.has(kind)) state.typeFold.delete(kind); else state.typeFold.add(kind); this.#flattenSearchRows(); return; }
    if (ev.name === "enter" && row) { if (row.kind === "match") void this.#jumpSearchResult(row); else { if (state.collapsed.has(row.key)) state.collapsed.delete(row.key); else state.collapsed.add(row.key); this.#flattenSearchRows(); } }
  }

  #renderSearchHelp(s, state) {
    const lines = this.#searchHelpLines();
    s.text(2, 1, "搜索帮助", { fg: K.ACCENT, attrs: 1 });
    if (s.w >= 44) s.text(s.w - 31, 1, "Shift+/ 或 Esc 返回", { fg: K.FAINT });
    const available = Math.max(1, s.h - 5), maxScroll = Math.max(0, lines.length - available);
    state.helpScroll = Math.max(0, Math.min(maxScroll, state.helpScroll ?? 0));
    let y = 3;
    for (const [title, detail] of lines.slice(state.helpScroll, state.helpScroll + available)) {
      const prefix = `${title}  `, prefixW = strWidth(prefix);
      s.text(2, y, prefix, { fg: K.ACCENT, attrs: 1 });
      s.text(2 + prefixW, y++, truncate(detail, Math.max(0, s.w - prefixW - 5)), { fg: K.TXT });
    }
    if (maxScroll > 0) s.text(Math.max(2, s.w - 22), s.h - 2, `帮助 ${state.helpScroll + 1}-${Math.min(lines.length, state.helpScroll + available)}/${lines.length}`, { fg: K.FAINT });
  }

  #renderSearchBuffer(s) {
    const state = this.searchState; if (!state) return;
    s.fillRect(0, 0, s.w - 1, s.h - 1, " ", { bg: T.BG });
    const split = this.#searchSplit();
    s.box(0, 0, s.w - 1, s.h - 1, { fg: T.BORDER2, bg: T.BG }, " 跨会话搜索 · Shift+/ 帮助 ");
    if (state.helpVisible) { this.#renderSearchHelp(s, state); return; }
    s.vline(split, 1, s.h - 2, "│", { fg: T.BORDER2 });
    this.searchInput.x = 2; this.searchInput.y = 1; this.searchInput.w = Math.max(8, s.w - 4); this.searchInput.render(s);
    let y = 3;
    if (state.phase === "input") {
      for (const group of this.sidebar.groups) { if (y >= s.h - 2) break; s.text(2, y++, truncate(`▾ ${group.title} (${group.sessions.length})`, split - 3), { fg: K.DIM }); for (const session of group.sessions) { if (y >= s.h - 2) break; s.text(4, y++, truncate(session.projections?.values?.title ?? session.sessionId.slice(0, 8), split - 5), { fg: K.FAINT }); } }
      return;
    }
    s.text(2, 2, `排序: ${this.#searchSortLabel(state.sort)}（s 切换）`, { fg: K.FAINT });
    if (state.loading) {
      const p = state.progress;
      if (p && p.total > 0) {
        s.text(2, y, `正在解析候选会话 ${Math.min(p.done + 1, p.total)}/${p.total} · ${truncate(p.label, Math.max(10, split - 22))}…`, { fg: K.ACCENT });
        const count = p.found == null ? `已解析 ${p.done} 个候选` : `已扫描 ${p.done} 个会话 · 命中 ${p.found} 个`;
        s.text(2, y + 1, `${count} · Esc 可随时取消`, { fg: K.FAINT });
      } else {
        s.text(2, y, "正在搜索 Host 索引…", { fg: K.ACCENT });
      }
      return;
    }
    if (state.error) s.text(2, y++, `搜索失败: ${truncate(state.error, split - 8)}`, { fg: K.ERR });
    if (state.fallback) s.text(2, y++, `Host 搜索索引不可用：已本地扫描最近 20 个会话的近期历史（${truncate(String(state.fallbackError ?? ""), Math.max(8, split - 30))}）`, { fg: K.WARN });
    if (state.hasMore && state.rows.length) s.text(2, y++, "Host 候选已截断，请缩小查询", { fg: K.WARN });
    const { available, scroll } = this.#searchListLayout(state);
    for (let i = 0; i < available; i++) {
      const index = scroll + i, row = state.rows[index]; if (!row) break;
      const selected = index === state.selected, folded = state.collapsed.has(row.key);
      const style = { fg: selected ? T.SELFG : row.kind === "match" ? K.TXT : K.DIM, bg: selected ? T.MENUSEL : T.BG, attrs: selected ? 1 : 0 };
      if (selected) s.fillRect(1, y + i, split - 1, y + i, ' ', { bg: T.MENUSEL });
      if (row.kind === "workspace") s.text(1, y + i, truncate(`${folded ? "▸" : "▾"} ${row.group.title}`, split - 2), style);
      else if (row.kind === "session") s.text(1, y + i, truncate(`  ${folded ? "▸" : "▾"} ${row.session.title} (${row.session.matches.length})`, split - 2), style);
      else {
        const rowWidth = Math.max(0, split - 2);
        const prefix = this.#searchRowPrefix(row, selected, rowWidth);
        const prefixW = strWidth(prefix);
        s.text(1, y + i, prefix, style);
        const flat = row.match.approximate ? `（仅摘要）${this.#searchRowLabel(row)}` : this.#searchRowLabel(row);
        const lineWidth = Math.max(1, rowWidth - prefixW);
        // Only the visible window is scanned/highlighted: a multi-megabyte
        // block label stays O(width) instead of O(text) per frame.
        const source = takeGraphemes(flat, lineWidth + 1);
        const ranges = caseInsensitiveRanges(source, state.query);
        this.#paintSearchLines(s, 1 + prefixW, y + i, [{ text: source, start: 0, end: graphemes(source).length }], ranges, lineWidth, style);
      }
    }
    let py = 3, logical = 0;
    for (const item of state.preview) {
      if (state.typeFold.has(item.kind)) continue;
      const prefix = this.#searchPreviewPrefix(item);
      const prefixW = strWidth(prefix);
      const width = Math.max(1, s.w - split - 4 - prefixW);
      const wrapped = this.#searchItemWrap(item, width);
      const ranges = this.#searchItemRanges(item, state.query);
      const itemStart = logical;
      logical += wrapped.length;
      const from = Math.max(0, state.previewScroll - itemStart);
      const to = Math.min(wrapped.length, from + Math.max(0, s.h - 2 - py));
      for (let i = from; i < to; i++) {
        const style = { fg: item.active ? T.ACCENT : K.TXT, attrs: item.active ? 1 : 0 };
        s.text(split + 2, py, prefix, style);
        this.#paintSearchLines(s, split + 2 + prefixW, py, [wrapped[i]], ranges, width, style);
        py++;
      }
      if (py >= s.h - 2) break;
    }
    if (!state.rows.length) s.text(2, y, state.error ? `搜索失败: ${state.error}` : state.fallback ? "本地扫描没有匹配（仅最近 20 个会话的近期历史）" : state.hasMore ? "结果超过 Host 上限，请缩小查询" : "没有匹配", { fg: state.error ? K.BAD : K.FAINT });
  }

  redraw() {
    this.dirty = true;
  }

  forceFullRedraw() {
    if (!this.term?.output?.write) return false;
    this.screen.prev = null;
    this.term.output.write("\x1b[2J\x1b[H");
    this.renderFrame();
    this.dirty = false;
    this.lastIntegrityPaint = Date.now();
    return true;
  }

  // ---- main loop ----

  /** DeepSeek-style boot splash: white background, DEEPSEEK wordmark fading
   *  in, pulsing 启动中 dot, then dissolve into the theme background.
   *  Opt-in meme: enable with --launcher-anime / DSH_TUI_LAUNCHER_ANIME=1;
   *  DSH_TUI_NO_SPLASH=1 always wins. */
  playSplash() {
    if (!this.launcherAnime) return;
    if (process.env.DSH_TUI_NO_SPLASH === "1") return;
    if (!this.term?.output?.write) return;
    const w = this.screen.w, h = this.screen.h;
    if (w < 30 || h < 12) return;
    const wait = (ms) => { if (this.splashDelay ?? 30) { const sab = new Int32Array(new SharedArrayBuffer(4)); Atomics.wait(sab, 0, 0, ms); } };
    const frames = (steps, dur, draw) => {
      for (let i = 0; i < steps; i++) {
        draw(i / Math.max(1, steps - 1), i);
        this.term.output.write(this.screen.render() + "\x1b[?25l");
        wait(dur);
      }
    };
    const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
    const clamp01 = (t) => Math.max(0, Math.min(1, t));
    // 1s: white circle diffuses from the screen center over pure black.
    frames(25, this.splashDelay ?? 40, (t) => drawBootSplash(this.screen, { diffuse: ease(t) }));
    // 2s: the four healthy-gaming lines fade in one sentence at a time.
    frames(40, this.splashDelay ?? 50, (t) => {
      const lineAlpha = [];
      for (let i = 0; i < SPLASH_LINES.length; i++) lineAlpha.push(ease(clamp01((t - i * 0.25) / 0.25)));
      drawBootSplash(this.screen, { diffuse: 1, lineAlpha });
    });
    // 2s: lines dissolve out while DEEPSEEK fades in (crossfade).
    frames(40, this.splashDelay ?? 50, (t) => drawBootSplash(this.screen, {
      diffuse: 1, lineAlpha: SPLASH_LINES.map(() => 1 - t), wordAlpha: ease(t),
    }));
    // Wait for any key: blinking prompt at the bottom; the tick loop toggles it.
    this.splashWaiting = true;
    this.splashBlink = true;
    this.splashBlinkAt = Date.now();
    drawBootSplash(this.screen, { diffuse: 1, wordAlpha: 1, blink: this.splashBlink });
    this.term.output.write(this.screen.render() + "\x1b[?25l");
  }

  run() {
    this.playSplash();
    const tick = () => {
      try {
        this.tickWelcomeShimmer(Date.now());
        const now = Date.now();
        if (this.interruptConfirm && now >= this.interruptConfirm.until) { this.interruptConfirm = null; this.dirty = true; }
        // A sibling process sharing the PTY cannot be intercepted here. Repair
        // the physical screen periodically without diffing against stale cells.
        if (now - this.lastIntegrityPaint >= 10000) {
          this.screen.prev = null;
          this.lastIntegrityPaint = now;
          this.dirty = true;
        }
        // While the splash waits for a key, only the blinking prompt is
        // repainted — the real UI must not render underneath it.
        if (this.splashWaiting) {
          const now = Date.now();
          if (now - (this.splashBlinkAt ?? 0) >= 400) {
            this.splashBlinkAt = now;
            this.splashBlink = !this.splashBlink;
            drawBootSplash(this.screen, { diffuse: 1, wordAlpha: 1, blink: this.splashBlink });
            this.term?.output?.write?.(this.screen.render() + "\x1b[?25l");
          }
          this.timer = setTimeout(tick, 33);
          return;
        }
        if (this.dirty) {
          this.dirty = false;
          this.renderFrame();
        }
        if (this.toastMsg && Date.now() > this.toastUntil) { this.toastMsg = null; this.dirty = true; }
        // the status-bar clock ticks once per second; while a turn runs the
        // chat's live timers (已经过 / 🕐) tick with it
        const sec = Math.floor(Date.now() / 1000);
        if (sec !== this.lastSec) {
          this.lastSec = sec;
          if (this.chat.running) this.chat.queueRebuild();
          this.dirty = true;
        }
      } catch (e) {
        if (!privacySettings().incognito) this.log("render error (kept running):", e?.name ?? 'error');
        // stderr is invisible under the alt screen — record the stack where
        // it can be read, then flush whatever composed before the throw so
        // the terminal never sits frozen on the previous frame.
        try {
          if (!privacySettings().incognito) {
            const dir = process.env.DSH_HOME ?? join(process.env.HOME ?? ".", ".dsh");
            mkdirSync(dir, { recursive: true });
            const frames = String(e?.stack ?? '').split('\n').filter(line=>/^\s+at /.test(line)).slice(0,20);
            appendFileSync(join(dir, 'tui-error.log'), `${new Date().toISOString()} render\n${frames.join('\n')}\n`, {mode:0o600});
          }
        } catch {}
        try { this.term?.output?.write?.(this.screen.render()); } catch {}
        this.dirty = true;
      }
      this.timer = setTimeout(tick, 33);
    };
    tick();
  }

  /** Welcome brand shimmer: a diagonal sweep across the wordmarks (~0.85s every
   *  ~3.5s) while a tall blank welcome is on screen. Separated from the tick
   *  loop so tests can drive it with fake timestamps. */
  tickWelcomeShimmer(now) {
    const logoH = this.logoStyle === "ascii" ? ASCII_LOGO_ROWS : this.logoMode === "none" ? 0 : LOGO_ROWS;
    const welcomeUp = this.chat.nodes.length === 0
      && (this.sessions.find((s) => s.sessionId === this.currentSession)?.blank ?? false)
      && this.chat.view.h >= logoH + 13 && this.chat.view.w >= 62;
    if (!welcomeUp) {
      if (this.brandSweep0 >= 0 || this.brandShimmer >= 0) { this.brandSweep0 = -1; this.brandShimmer = -1; }
      return;
    }
    if (this.brandSweep0 >= 0) {
      // 900ms so the very last tick reaches phase ~1.0 (the band's far end).
      if (now - this.brandSweep0 > 900) { this.brandSweep0 = -1; this.brandShimmer = -1; this.dirty = true; }
      else {
        const p = (now - this.brandSweep0) / 900;
        if (p !== this.brandShimmer) { this.brandShimmer = p; this.dirty = true; }
      }
    } else {
      if (this.brandShimmerNext == null) this.brandShimmerNext = now + 1500;
      if (now >= this.brandShimmerNext) {
        this.brandSweep0 = now; this.brandShimmer = 0; this.brandShimmerNext = now + 3500; this.dirty = true;
      }
    }
  }

  /** Force one render (also used by the scripted test harness). */
  renderFrame() {
    this.chat.flushRebuild();
    const s = this.screen;
    s.clear(-1, T.BG);
    if (this.tooSmall) {
      const msg = "终端过小，至少需要 20×6";
      s.text(Math.max(0, Math.floor((s.w - strWidth(msg)) / 2)), Math.max(0, Math.floor(s.h / 2)), truncate(msg, s.w), { fg: T.WARN });
      this.term.output.write(s.render() + "\x1b[?25l");
      return;
    }
    if (this.searchActive && this.searchState) {
      this.#renderSearchBuffer(s);
      if (this.popup) this.popup.render(s);
      this.term.output.write(s.render() + "\x1b[?25l");
      return;
    }
    // Full-screen panel buffer: covers the whole surface; Esc returns to the
    // main area where pane focus (Ctrl+Left/Right) works again.
    if (this.fullBuffer) {
      this.fullBuffer.relayout(0, 0, s.w, s.h);
      this.fullBuffer.render(s);
      if (this.menu) this.menu.render(s);
      if (this.overlay) this.overlay.render(s);
      this.#renderToast(s);
      if (this.popup) this.popup.render(s);
      this.term.output.write(s.render() + "\x1b[?25l");
      return;
    }
    this.#renderTabBar(s);
    if (this.sidebarVisible) {
      this.sidebar.y = 0; this.sidebar.h = s.h - 1;
      this.sidebar.render(s);
      s.put(this.sidebar.w - 1, 0, "│", { fg: T.BORDER });
      for (let y = 1; y < s.h - 1; y++) s.put(this.sidebar.w - 1, y, "│", { fg: T.BORDER });
    }
    const modePanel = this.panelForMode();
    if (modePanel) {
      // The active pane occupies exactly the chat-area rect; ensure it is
      // relaid there (it may have diverged after the last resize).
      const r = this.#activeRect();
      if (modePanel.relayout) modePanel.relayout(r.x, r.y, r.w, r.h);
      modePanel.render(s);
    } else this.chat.render(s);
    if (this.winTree) this.#renderSplitOverlay(s);

    // footer: multi-row powerline-style status
    const t = this.titleOf();
    const cur = this.sessions.find((x) => x.sessionId === this.currentSession);
    const ws = this.sessions.length
      ? (this.projections?.values?.title ? "" : "")
      : "";
    const footerH = this.footerHeight();
    const rows = [];
    // ── row 0: identity ──
    const row0 = { left: [], right: [] };
    // Editing-mode badge first (near the input at the bottom): INSERT is loud,
    // NORMAL is subtle — the user's eyes are at the input line, not the top.
    const editing = this.focused === this.chat?.input;
    row0.left.push({ t: editing ? " INSERT " : " NORMAL ", fg: editing ? T.OK : T.FAINT, bg: T.STATUSBG, bold: editing });
    // Ctrl+Space (command panel) earns the prime spot right after the mode
    // badge — the shortcut every session needs to discover first.
    const panelKey = keyBindings().panel.key;
    row0.left.push({ t: editing ? " Esc 返回 " : ` ${panelKey} 面板 `, fg: T.DIM, bg: T.STATUSBG });
    if (this.pendingPrefix) row0.left.push({ t: ` ${this.pendingPrefix.table.hint} `, fg: 0x000000, bg: T.WARN, bold: true });
    if (this.notifications.unread) row0.left.push({t:` ✦${this.notifications.unread} `,fg:T.WARN,bg:T.STATUSBG});
    // Left badge: the session's permission/mode (e.g. "工作区写入/创造模式"),
    // which is far more meaningful than a static "工作区" label.
    const perm = this.projections.permissions?.currentValue;
    const preset = this.sessions.find((s) => s.sessionId === this.currentSession)?.agentPreset;
    const badge = perm && preset ? `${permName(perm)}/${modeName(preset)}`
      : perm ? permName(perm) : preset ? modeName(preset) : cur ? "模式未指定" : "未选会话";
    row0.left.push({ t: ` ${badge} `, fg: T.SELFG, bg: T.ACCENT, bold: true });
    const rawGoal = this.goalData?.goal ?? this.goalData;
    if (rawGoal && !["complete", "completed", "cleared"].includes(rawGoal.phase)) {
      row0.left.push({ t: ` 🎯 ${truncate(rawGoal.objective ?? "目标", 14)} · Ctrl+G `, fg: 0x000000, bg: T.WARN, bold: true });
    }
    const winTag = this.winTree ? `W${this.#mainLeaves().indexOf(this.lastMainLeaf) + 1} · ` : "";
    const titleSeg = winTag + truncate((winTag ? t : t || "（未选择会话）"), 40);
    if (this.sidebarVisible) row0.left.push({ t: " " + titleSeg + " ", fg: T.TXT, bg: T.STATUSBG });
    else row0.left.push({ t: " " + titleSeg + " ", fg: T.TXT, bg: T.STATUSBG });
    if (cur?.running) row0.left.push({ t: " ●运行 ", fg: T.OK, bg: T.STATUSBG });
    const jobs = [...this.outbox.jobs.values()];
    const pending = jobs.find(j => j.state === 'failed') ?? jobs[0];
    if (pending) row0.left.unshift({ t: ` ${jobLabel(pending)} ×${jobs.length} /outbox `, fg: T.SELFG, bg: pending.state === 'failed' ? T.ERR : T.ACCENT });
    // session elapsed/start: effective time (model+tool work, not wall clock)
    // right after the session name; start = the earliest event time loaded
    {
      const stats = this.projections.sessionStats ?? cur?.projections?.values?.sessionStats;
      const startMs = this.chat?.earliestTime;
      const parts = [];
      if (stats && stats.llmMs != null) parts.push(`有效 ${fmtDuration(stats.llmMs + (stats.toolMs ?? 0))}`);
      if (startMs != null) parts.push(`开始 ${fmtDateTime(startMs)}`);
      if (parts.length) row0.left.push({ t: ` ${parts.join(" · ")} `, fg: T.DIM, bg: T.STATUSBG });
    }
    const plan = this.projections.plan;
    if (plan?.active || plan?.pending) row0.right.push({ t: plan.active ? " ✎计划中 " : " ✎计划待审 ", fg: T.SELFG, bg: T.ACCENT2 });
    const m = this.currentModel;
    const modelLabel = m
      ? `${m.provider}/${m.model}${m.reasoningEffort ? `@${m.reasoningEffort}` : ""}`
      : `${this.provider}/${this.model}`;
    row0.right.push({ t: ` ${modelLabel} `, fg: T.DIM, bg: T.STATUSBG });
    const online = this.connState === 'connected';
    row0.right.push({ t: ` ${connectionLabel(this)} `, fg: online ? T.OK : T.SELFG, bg: online ? T.STATUSBG : ['auth-failed','disconnected'].includes(this.connState) ? T.ERR : T.WARN, bold: !online });
    rows.push(row0);
    // ── row 1: usage (context meter + tokens) ──
    rows.push(usageStatus(this, s.w));
    // ── row 2: background jobs — one summary line, always present so its
    //    appearance/disappearance never reflows the layout ──
    {
      const jobs = this.jobs ?? [];
      const running = jobs.filter((j) => j.status === "running").length;
      const done = jobs.filter((j) => j.status === "completed").length;
      const failed = jobs.filter((j) => j.status === "failed").length;
      const row2 = { left: [], right: [] };
      const sub = this.projections.subagent;
      const subTiming = this.projections.subagentTiming;
      const subStats = this.subagentStatsBySession.get(this.currentSession) ?? { running: subTiming?.active ? 1 : 0, completed: 0 };
      // Tasks and subagents use exactly the same two-part status grammar:
      // WARN = currently running, OK = completed, FAINT = zero/idle.
      row2.left.push({
        t: ` ${running > 0 ? `${running} 个后台任务运行中` : "没有后台任务运行"} `,
        fg: running > 0 ? T.WARN : T.FAINT, bg: T.STATUSBG, bold: running > 0,
      });
      row2.left.push({
        t: ` ${done}已完成${failed > 0 ? ` · ${failed}失败` : ""} `,
        fg: done > 0 ? T.OK : failed > 0 ? T.WARN : T.FAINT, bg: T.STATUSBG,
      });
      row2.left.push({
        t: ` ${subStats.running > 0 ? `${subStats.running} 个子代理运行中` : "没有子代理运行"} `,
        fg: subStats.running > 0 ? T.WARN : T.FAINT, bg: T.STATUSBG, bold: subStats.running > 0,
      });
      row2.left.push({
        t: ` ${subStats.completed}已完成 `,
        fg: subStats.completed > 0 ? T.OK : T.FAINT, bg: T.STATUSBG,
      });
      if (!editing && s.w >= 90) row2.left.push({ t: ` 任务/子代理 · ${panelKey} `, fg: T.DIM, bg: T.STATUSBG });
      if (sub) row2.left.push({
        t: ` ◇ ${truncate(sub.label ?? sub.mode ?? "子代理", 20)} `,
        fg: subStats.running > 0 ? T.WARN : subStats.completed > 0 ? T.OK : T.FAINT, bg: T.STATUSBG,
      });
      if(this.queueItems.length)row2.left.push({t:` 排队${this.queueItems.length}条${editing ? '' : ` · ${panelKey}→任务 查看`} `,fg:0x000000,bg:T.WARN,bold:true});
      rows.push(row2);
    }
    this.status.rows = rows;
    this.status.render(s);

    if (this.menu) this.menu.render(s);
    if (this.overlay) this.overlay.render(s);
    this.#renderToast(s);
    if (this.popup) this.popup.render(s);
    this.#renderInterruptConfirm(s);
    if (this.renameInput && this.popup) this.renameInput.render(s);

    const out = s.render();
    let tail = "";
    if (this.overlay && typeof this.overlay.kittyTransmit === "function" && kittyCapable()) {
      tail = this.overlay.kittyTransmit();
    }
    // Native terminal caret: a blinking vertical bar (text-editor style) at
    // the focused input's cursor cell; hidden everywhere else.
    const cell = this.popup || this.overlay ? null : this.focused?.cursorCell;
    // Graphics must be placed before restoring the text caret; Kitty placement
    // uses the current cursor as its top-left anchor.
    if (cell) tail = tail + `\x1b[?25h\x1b[${cell.y + 1};${cell.x + 1}H`;
    else tail = tail + "\x1b[?25l";
    this.term.output.write(out + tail);
  }

  /** Attached preview card beside the sidebar: purely rendered state, never
   *  a modal — the tree keeps focus and the card follows the selection. */
  #renderPreviewCard(s) {
    const p = this.sidebar.preview;
    const x = this.sidebarWidth + 1;
    const w = Math.min(34, Math.max(20, this.screen.w - x - 2));
    const y = 1, h = Math.max(5, this.screen.h - 2);
    s.fillRect(x, y, x + w - 1, y + h - 1, " ", { bg: T.PANEL });
    s.box(x, y, x + w - 1, y + h - 1, { fg: T.ACCENT, bg: T.PANEL }, ` 预览 · ${truncate(p.title ?? "", 14)} · Tab 关闭`);
    const rows = h - 4;
    if (p.loading) { s.text(x + 2, y + 2, "加载中…", { fg: T.FAINT, bg: T.PANEL }); }
    else if (p.error) { s.text(x + 2, y + 2, truncate(`读取失败: ${p.error}`, w - 6), { fg: T.ERR, bg: T.PANEL }); }
    else if (!p.lines.length) { s.text(x + 2, y + 2, "（还没有往来记录）", { fg: T.FAINT, bg: T.PANEL }); }
    else {
      for (let i = 0; i < rows; i++) {
        const [kind, text] = p.lines[i];
        if (!kind) break;
        const fg = kind === "你" ? T.OK : kind === "AI" ? T.TXT : T.PURPLE;
        s.text(x + 2, y + 2 + i, kind, { fg, bg: T.PANEL, bold: kind === "你", attrs: kind === "你" ? 1 : 0 });
        s.text(x + 5, y + 2 + i, truncate(text, w - 7), { fg: T.TXT, bg: T.PANEL });
      }
      if (p.lines.length > rows) s.text(x + w - 4, y + h - 1, `…${p.lines.length - rows} 更多`, { fg: T.FAINT, bg: T.PANEL });
    }
    s.text(x + 2, y + h - 1, "↑↓ 随选区更新 · p 关闭", { fg: T.FAINT, bg: T.PANEL });
  }

  #renderToast(s) {
    if (!this.toastMsg) return;
    // Toasts land in the LOWER half (just above the input/footer) where the
    // user's attention is while pressing shortcuts — a solid color block.
    const w = Math.min(s.w - 4, strWidth(this.toastMsg) + 6);
    const x0 = Math.max(2, Math.floor((s.w - w) / 2));
    const y = Math.max(1, this.chat.input.y - this.chat.todoHeight() - 2);
    s.fillRect(x0, y, x0 + w - 1, y, " ", { bg: T.ACCENT });
    s.text(x0 + 1, y, truncate(this.toastMsg, w - 2), { fg: T.SELFG, bg: T.ACCENT, attrs: 1 });
  }

  #renderInterruptConfirm(s) {
    const pending = this.interruptConfirm;
    if (!pending || this.popup || this.overlay || this.menu || this.fullBuffer || this.searchActive || this.renameInput ||
        Date.now() >= pending.until || pending.sessionId !== this.currentSession || pending.epoch !== this.sessionEpoch) return;
    const w = Math.max(1, Math.min(s.w - 2, 52));
    const h = Math.max(1, Math.min(s.h, 5));
    const x = Math.max(0, Math.floor((s.w - w) / 2));
    const y = Math.max(0, Math.floor((s.h - h) / 2));
    s.fillRect(x, y, x + w - 1, y + h - 1, " ", { fg: T.SELFG, bg: T.ERR });
    if (w >= 4 && h >= 3) s.box(x, y, x + w - 1, y + h - 1, { fg: T.SELFG, bg: T.ERR }, "确认中断");
    if (h > 2) s.text(x + 2, y + 2, truncate("再按一次 Esc：中断当前回合", w - 4), { fg: T.SELFG, bg: T.ERR, attrs: 1 });
    if (h > 3) s.text(x + 2, y + 3, truncate("其他按键取消 · 2.5 秒后自动取消", w - 4), { fg: T.SELFG, bg: T.ERR });
  }

  titleOf() {
    const s = this.sessions.find((x) => x.sessionId === this.currentSession);
    if (s) return s.projections?.values?.title ?? s.sessionId.slice(0, 8);
    return "（未选择会话）";
  }

  stop() {
    if (loadTuiConfig().restoreLayout === true && this.currentSession) storeLayout(this);
    this.overlay?.dispose?.(); this.fullBuffer?.cancel?.(); this.fullBuffer?.dispose?.();
    this.endWorkspaceFollow?.();
    this.notifications.dispose();
    this.drafts.save(this.currentSession, this.chat);
    this.drafts.release();
    if (this.pollTimer) clearTimeout(this.pollTimer);
    if (this.timer) clearTimeout(this.timer);
    this.pollTimer = this.timer = null;
    this.term.stop();
    this.api.close();
    process.exit(0);
  }
}
