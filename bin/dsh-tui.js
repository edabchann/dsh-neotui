#!/usr/bin/env node
// dsh-neotui — keyboard-first terminal client for DeepSeek Harness.
// Usage:
//   dsh-neotui                      interactive mode (needs a real terminal)
//   dsh-neotui --attach 3080        reads DSH_TUI_TOKEN for authentication
//   dsh-neotui --launcher-anime     opt-in white fade-in boot animation
//   dsh-neotui --script <file>      feed events to a live Host and dump frames
//   dsh-neotui --plain              with --script: dump plain text frames (no ANSI)
import { Term, detectKitty } from "../src/term.js";
import { Screen } from "../src/screen.js";
import { Api } from "../src/api.js";
import { App, TUI_VERSION } from "../src/views.js";
import { privacySettings } from "../src/config.js";
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : dflt;
};
const has = (name) => args.includes(name);

const endpoint = opt("--base", opt("--attach", process.env.DSH_URL || process.env.DSH_WEB_URL || "http://127.0.0.1:3080"));
const base = /^\d+$/.test(endpoint) ? `http://127.0.0.1:${endpoint}` : endpoint;
// Api resolves an explicit flag, a launch URL, then DSH_TUI_TOKEN, in that order.
const token = opt("--token");
const report = (...a) => console.error("[dsh-tui]", ...a);
let activeTerm = null;

async function main() {
  if (has("--version") || has("-v")) { console.log(TUI_VERSION); return; }
  if (has("--help") || has("-h")) {
    console.log(`dsh-neotui ${TUI_VERSION} · DeepSeek Harness 终端客户端
用法: dsh-neotui [--base URL | --attach URL或端口] [--session ID] [--cwd Host路径]
  --token TOKEN       可改用 DSH_TUI_TOKEN，避免令牌出现在命令历史
  --local-workspace  确认 Host 工作区与本机相同，允许本机 Git 和编辑器
  --incognito        本次运行不保存本地输入历史和草稿
  --launcher-anime   开启启动动画
  --script FILE [--plain]   脚本化终端输入
  -v, --version      显示版本`);
    return;
  }
  if (has("--incognito")) process.env.DSH_TUI_INCOGNITO = "1";
  const script = opt("--script", null);
  if (script) {
    await runScripted(script);
    return;
  }
  // ---- interactive ----
  if (!process.stdin.isTTY && process.env.DSH_TUI_NO_TTY !== '1') throw new Error('需要交互式终端，或使用 --script FILE');
  // The boot animation is opt-in meme fuel: --launcher-anime enables it
  // (DSH_TUI_LAUNCHER_ANIME=1 works too); it stays OFF by default.
  const launcherAnime = has("--launcher-anime") || process.env.DSH_TUI_LAUNCHER_ANIME === "1";
  // stderr normally shares the alternate screen with stdout. Even one log
  // newline scrolls the terminal without updating the renderer's frame cache.
  const log = process.env.DSH_TUI_DEBUG === '1' && !process.stderr.isTTY
    ? (...args) => { if (!privacySettings().incognito) report(...args); }
    : undefined;
  const screen = new Screen(process.stdout.columns || 80, process.stdout.rows || 24);
  const api = new Api({ base, token, log, onFrame: () => {}, onHostFrame: () => {} });
  const app = new App({ screen, term: null, api, log, launcherAnime, localHost: has("--local-workspace") });
  api.onDegrade = (kind, message) => app.toast(message);
  const term = new Term({
    output: process.stdout,
    kitty: detectKitty(),
    onEvent: (ev) => app.onEvent(ev),
    onResize: (w, h) => app.resize(w, h),
  });
  app.term = term;
  activeTerm = term;
  screen.resize(term.w, term.h);
  app.resize(term.w, term.h);
  term.start();
  process.on("SIGINT", () => app.stop());
  process.on("SIGTERM", () => app.stop());
  await app.init({ resume: opt("--session"), cwd: opt("--cwd") });
  app.redraw();
  app.run();
}

// ---- scripted test mode ----
class FakeOutput {
  constructor() { this.chunks = []; this.columns = 100; this.rows = 30; }
  write(s) { this.chunks.push(s); return true; }
  toString() { return this.chunks.join(""); }
}

async function runScripted(scriptFile) {
  const log = report;
  const plain = has("--plain");
  const out = new FakeOutput();
  const screen = new Screen(100, 30);
  const api = new Api({ base, token, log, onFrame: () => {}, onHostFrame: () => {} });
  const app = new App({ screen, term: { output: out, write: (s) => out.write(s) }, api, log, localHost: has("--local-workspace") });
  api.onDegrade = (kind, message) => app.toast(message);
  const events = readFileSync(scriptFile, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));

  await app.init({ resume: opt("--session"), cwd: opt("--cwd") });
  app.renderFrame();
  dump(app, plain);

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let quit = false;
  for (const line of events) {
    if (quit) break;
    const [cmd, ...rest] = line.split(/\s+/);
    switch (cmd) {
      case "wait": await sleep(Number(rest[0] ?? 100)); break;
      case "quit": quit = true; break;
      case "key": {
        const [name, mods] = rest;
        const ev = { type: "key", name, ctrl: false, alt: false, shift: false, key: name, text: name };
        if (mods?.includes("c")) { ev.ctrl = true; ev.key = name; ev.text = name; }
        app.onEvent(ev);
        break;
      }
      case "text": app.onEvent({ type: "text", text: line.slice(5) }); break;
      case "space": app.onEvent({ type: "text", text: " " }); break;
      case "mouse": {
        const [kind, btn, x, y] = rest;
        app.onEvent({ type: "mouse", kind, button: Number(btn ?? 0), x: Number(x ?? 0), y: Number(y ?? 0), ctrl: false, shift: false, alt: false, motion: false });
        break;
      }
      case "resize": {
        const [w, h] = rest.map(Number);
        app.resize(w, h);
        break;
      }
      case "frame": {
        // inject a raw mux frame for testing: frame <json>
        app.injectFrame(JSON.parse(line.slice(6)));
        break;
      }
      default:
        log(`unknown script cmd: ${cmd}`);
    }
    await sleep(30);
    app.renderFrame();
    dump(app, plain);
  }
  api.close();
  await sleep(100);
  process.exit(0);
}

function dump(app, plain) {
  const screen = app.screen;
  const out = app.term.output;
  if (plain) {
    console.log("───── frame ─────");
    console.log(screen.toPlain());
  } else {
    console.log("───── frame ─────");
    console.log(out.toString().replace(/\x1b/g, "<ESC>"));
  }
  out.chunks.length = 0;
}

main().catch((e) => {
  try { activeTerm?.stop(); } catch {}
  report("fatal:", e);
  process.exit(1);
});
