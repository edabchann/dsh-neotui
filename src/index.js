// index.js — Programmatic launch entry shared by the standalone bin and the
// dsh tui profile bundle.
import { Term, detectKitty } from "./term.js";
import { Screen } from "./screen.js";
import { Api } from "./api.js";
import { App } from "./views.js";
import { mkdirSync, appendFileSync } from "node:fs";
import { privacySettings } from './config.js';

/**
 * Launch the interactive TUI over the current stdin/stdout.
 * @param {object} opts
 * @param {string} [opts.base]     fixed API base URL
 * @param {() => Promise<string>} [opts.getBase]  resolve the base before init (e.g. wait for the embedded webserver port)
 * @param {string} [opts.token]    host launch token (0.1.5 fences /api behind one)
 * @param {() => Promise<string>} [opts.getToken] resolve the token lazily (self-host mode mints it in-process)
 * @param {string} [opts.resume]   session id to open on start
 * @param {string} [opts.cwd]      default Host working directory for new sessions
 * @param {string} [opts.embeddedVersion] version of the in-process Host, never the attach launcher
 * @param {function} [opts.log] Optional diagnostic sink; must not write to the interactive terminal.
 * @returns {() => void} disposer (restores the terminal and exits)
 */
export function launchTui(opts = {}) {
  const log = opts.log ?? (() => {});
  if (!process.stdin.isTTY && process.env.DSH_TUI_NO_TTY !== "1") {
    console.error("dsh-tui: stdin is not a terminal; run inside a real terminal (kitty/wezterm/foot/tmux…)");
    process.exit(1);
  }
  const screen = new Screen(process.stdout.columns || 80, process.stdout.rows || 24);
  const api = new Api({ base: opts.base ?? "http://127.0.0.1:1", token: opts.token, log, onFrame: () => {}, onHostFrame: () => {} });
  const app = new App({ screen, term: null, api, log, embeddedVersion: opts.embeddedVersion,
    localHost: opts.localHost ?? false, llm: opts.llm, launcherAnime: opts.launcherAnime ?? process.env.DSH_TUI_LAUNCHER_ANIME === "1" });
  // Protocol-level degradations (unavailable workspace list / live streams /
  // missing token) surface once as a toast instead of a silent stall.
  api.onDegrade = (kind, message) => app.toast(message);
  const term = new Term({
    output: process.stdout,
    kitty: detectKitty(),
    plain: opts.plain ?? process.env.DSH_TUI_PLAIN === "1",
    noMouse: opts.noMouse ?? process.env.DSH_TUI_NO_MOUSE === "1",
    noImage: opts.noImage ?? (process.env.DSH_TUI_NO_IMAGE === "1" || process.env.DSH_TUI_NO_KITTY === "1"),
    onEvent: (ev) => app.onEvent(ev),
    onResize: (w, h) => app.resize(w, h),
  });
  app.term = term;
  screen.resize(term.w, term.h);
  app.resize(term.w, term.h);
  term.start();
  term.repairAfterNoise(process.stderr, () => app.forceFullRedraw());
  process.on("SIGINT", () => app.stop());
  process.on("SIGTERM", () => app.stop());
  const crashLog = (kind, value) => {
    try {
      if (privacySettings().incognito) return;
      const root = process.env.DSH_HOME ?? `${process.env.HOME ?? "."}/.dsh`;
      mkdirSync(root, { recursive: true });
      const frames = String(value?.stack ?? '').split('\n').filter(line => /^\s+at /.test(line)).slice(0, 20);
      appendFileSync(`${root}/tui-error.log`, `${new Date().toISOString()} ${kind}\n${frames.join('\n')}\n`, {mode:0o600});
    } catch {}
  };
  process.on("unhandledRejection", (reason) => crashLog("unhandledRejection", reason));
  process.on("uncaughtExceptionMonitor", (error) => crashLog("uncaughtException", error));
  (async () => {
    try {
      if (opts.getBase) api.setBase(await opts.getBase(), opts.token);
      if (opts.getToken) {
        const initial = await opts.getToken();
        if (initial) {
          api.token = initial;
          let first = true;
          api.refreshToken = () => {
            if (first) { first = false; return initial; }
            return opts.getToken();
          };
        }
      }
      await app.init({ resume: opts.resume, cwd: opts.cwd });
      app.redraw();
      app.run();
    } catch (e) {
      term.stop();
      log("fatal:", e);
      // the profile's ctx.logger may swallow output once the TUI owns the
      // terminal — always surface the fatal on stderr too
      try { console.error("[dsh-tui] fatal:", e?.message ?? e); } catch {}
      process.exit(1);
    }
  })();
  return () => app.stop();
}

export { Term, Screen, Api, App, detectKitty };
