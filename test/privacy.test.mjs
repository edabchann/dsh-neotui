import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearHistory, loadLocalState, loadTuiConfig, privacySettings, promptHistory,
  rememberPrompt, rememberSearchQuery, saveLocalState, savePrivacySettings,
  saveTuiConfig, searchHistory, tuiConfigFile,
} from "../src/config.js";
import { PrivacyPanel } from "../src/privacy.js";
import { Screen } from "../src/screen.js";
import { Input, Widget } from "../src/widgets.js";

function isolated(t) {
  const home = mkdtempSync(join(tmpdir(), "tui-privacy-"));
  const original = { DSH_HOME: process.env.DSH_HOME, DSH_TUI_INCOGNITO: process.env.DSH_TUI_INCOGNITO };
  process.env.DSH_HOME = home;
  delete process.env.DSH_TUI_INCOGNITO;
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });
  return home;
}

test("legacy histories keep ordering, deduplication and independent recording switches", (t) => {
  isolated(t);
  assert.ok(saveTuiConfig({ promptHistory: ["old"], searchHistory: ["first", "last"] }));
  assert.deepEqual(rememberPrompt(" new "), ["new", "old"]);
  assert.deepEqual(rememberPrompt("old"), ["old", "new"]);
  assert.ok(rememberSearchQuery(" first "));
  assert.deepEqual(searchHistory(), ["last", "first"]);
  assert.ok(savePrivacySettings({ promptHistory: false }));
  assert.deepEqual(rememberPrompt("do not save"), []);
  assert.ok(rememberSearchQuery("still enabled"));
  assert.ok(savePrivacySettings({ promptHistory: true, searchHistory: false }));
  assert.deepEqual(promptHistory(), ["old", "new"]);
  assert.equal(rememberSearchQuery("do not save"), false);
  assert.deepEqual(searchHistory(), []);
  assert.doesNotMatch(readFileSync(tuiConfigFile(), "utf8"), /do not save/);
  assert.ok(savePrivacySettings({ searchHistory: true }));
  assert.deepEqual(searchHistory(), ["last", "first", "still enabled"]);
});

test("isolated histories never fall back to a shared record; clear respects scope and kind", (t) => {
  isolated(t);
  const a = "/a/private/folder", b = "__proto__";
  rememberPrompt("shared");
  rememberSearchQuery("shared query");
  assert.ok(savePrivacySettings({ perWorkspace: true }));
  assert.deepEqual(promptHistory(a), []);
  for (const [workspace, name] of [[a, "first"], [b, "second"]]) {
    rememberPrompt(name, workspace);
    rememberSearchQuery(name + " query", workspace);
  }
  assert.ok(!readFileSync(tuiConfigFile(), "utf8").includes(a));
  assert.deepEqual(promptHistory(a), ["first"]);
  assert.deepEqual(searchHistory(b), ["second query"]);
  assert.ok(clearHistory("prompt", a));
  assert.deepEqual(promptHistory(a), []);
  assert.deepEqual(searchHistory(a), ["first query"]);
  assert.deepEqual(promptHistory(b), ["second"]);
  assert.ok(savePrivacySettings({ perWorkspace: false }));
  assert.deepEqual(promptHistory(a), ["shared"]);
  assert.ok(clearHistory("search"));
  assert.deepEqual(searchHistory(), []);
  assert.ok(savePrivacySettings({ perWorkspace: true }));
  assert.deepEqual(searchHistory(b), []);
  assert.ok(clearHistory());
  const cfg = loadTuiConfig();
  assert.equal(cfg.workspaceHistory, undefined);
  assert.equal(cfg.promptHistory, undefined);
  assert.equal(cfg.privacy.perWorkspace, true);
});

test("opt-in text drafts, layout and session metadata use independent private atomic files", (t) => {
  const home = isolated(t);
  const config = tuiConfigFile();
  assert.equal(saveLocalState("drafts", "id", "not opted in"), false);
  assert.deepEqual(readdirSync(home), []);
  assert.ok(saveTuiConfig({ userPrefix: "local" }));
  chmodSync(config, 0o644);
  const original = statSync(config);
  assert.ok(savePrivacySettings({ persistDrafts: true }));
  if (process.platform !== "win32") assert.notEqual(statSync(config).ino, original.ino);
  assert.equal(saveLocalState("drafts", "id", { attachments: [1] }), false);
  assert.ok(saveLocalState("drafts", "id", "  exact\ntext  "));
  assert.ok(saveLocalState("layout", "../id", { width: 41 }));
  assert.ok(saveLocalState("sessions", "__proto__", { tags: ["tag"] }));
  assert.deepEqual(loadLocalState("sessions", "__proto__"), { tags: ["tag"] });
  assert.deepEqual(loadLocalState("layout", null), { "../id": { width: 41 } });
  assert.equal(loadLocalState("drafts", "id"), "  exact\ntext  ");
  assert.equal(saveLocalState("../outside", "key", "bad"), false);
  assert.deepEqual(readdirSync(home).sort(), ["tui-config.json", "tui-drafts.json", "tui-layout.json", "tui-sessions.json"]);
  if (process.platform !== "win32") {
    for (const file of readdirSync(home)) assert.equal(statSync(join(home, file)).mode & 0o777, 0o600);
  }
  assert.ok(saveLocalState("drafts", "id", ""));
  assert.equal(loadLocalState("drafts", "id"), null);
  assert.ok(saveLocalState("drafts", "id", "second"));
  assert.ok(savePrivacySettings({ persistDrafts: false }));
  assert.equal(loadLocalState("drafts", "id"), null);
  assert.ok(clearHistory("drafts"));
  assert.ok(savePrivacySettings({ persistDrafts: true }));
  assert.equal(loadLocalState("drafts", "id"), null);
  assert.deepEqual(loadLocalState("layout", "../id"), { width: 41 });
  assert.deepEqual(loadLocalState("sessions", "__proto__"), { tags: ["tag"] });
  assert.ok(saveLocalState("sessions", "__proto__", null));
  assert.equal(loadLocalState("sessions", "__proto__"), null);
});

test("environment and persisted incognito disable reads and writes but not explicit deletion", (t) => {
  const home = isolated(t);
  process.env.DSH_TUI_INCOGNITO = "1";
  assert.deepEqual(rememberPrompt("not saved"), []);
  assert.equal(rememberSearchQuery("not saved"), false);
  assert.deepEqual(readdirSync(home), []);
  delete process.env.DSH_TUI_INCOGNITO;
  assert.ok(savePrivacySettings({ persistDrafts: true }));
  for (const kind of ["drafts", "sessions", "layout"]) assert.ok(saveLocalState(kind, "id", "kept"));
  rememberPrompt("kept");
  rememberSearchQuery("kept");
  assert.ok(savePrivacySettings({ incognito: true }));
  const saved = readFileSync(tuiConfigFile(), "utf8");
  for (const kind of ["drafts", "sessions", "layout"]) {
    assert.equal(loadLocalState(kind, "id"), null);
    assert.equal(saveLocalState(kind, "id", "private"), false);
  }
  assert.deepEqual(rememberPrompt("private"), []);
  assert.equal(rememberSearchQuery("private"), false);
  assert.deepEqual(searchHistory(), []);
  assert.equal(readFileSync(tuiConfigFile(), "utf8"), saved);
  assert.ok(clearHistory());
  assert.ok(savePrivacySettings({ incognito: false }));
  assert.equal(loadLocalState("drafts", "id"), null);
  assert.equal(loadLocalState("sessions", "id"), "kept");
  assert.deepEqual(promptHistory(), []);
  assert.deepEqual(searchHistory(), []);
});

test("invalid JSON fails closed; failed serialization preserves the previous file and releases the lock", (t) => {
  const home = isolated(t);
  assert.ok(saveTuiConfig({ userPrefix: "cached" }));
  assert.equal(loadTuiConfig().userPrefix, "cached");
  writeFileSync(tuiConfigFile(), '{"privacy":');
  assert.equal(privacySettings().incognito, true);
  assert.equal(saveTuiConfig({ userPrefix: "not written" }), false);
  assert.equal(saveLocalState("layout", "id", 1), false);
  assert.equal(readFileSync(tuiConfigFile(), "utf8"), '{"privacy":');
  writeFileSync(tuiConfigFile(), '{"userPrefix":"external"}');
  assert.ok(savePrivacySettings({ searchHistory: false }));
  assert.equal(loadTuiConfig().userPrefix, "external");
  const before = readFileSync(tuiConfigFile(), "utf8");
  assert.equal(saveTuiConfig({ unsupported: 1n }), false);
  assert.equal(readFileSync(tuiConfigFile(), "utf8"), before);
  assert.deepEqual(readdirSync(home), ["tui-config.json"]);
});

test("concurrent writers merge stale config caches, histories and state updaters", async (t) => {
  const home = isolated(t);
  const source = `
    import { loadTuiConfig, rememberPrompt, saveTuiConfig, saveLocalState } from ${JSON.stringify(new URL("../src/config.js", import.meta.url).href)};
    import { setTimeout as delay } from "node:timers/promises";
    const id = process.argv[1];
    loadTuiConfig();
    async function retry(label, operation) {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (operation()) return;
        await delay(10 + Math.min(attempt, 10));
      }
      throw Error(label + " remained busy");
    }
    for (let i = 0; i < 5; i++) {
      await retry("config busy", () => saveTuiConfig({[id]: i}));
      await retry("history busy", () => rememberPrompt(id + ":" + i).includes(id + ":" + i));
      await retry("state busy", () => saveLocalState("sessions", "counter", value => (value ?? 0) + 1));
    }`;
  const ids = ["one", "two", "three", "four"];
  await Promise.all(ids.map(id => promisify(execFile)(process.execPath, ["--input-type=module", "-e", source, id])));
  const cfg = loadTuiConfig();
  for (const id of ids) assert.equal(cfg[id], 4);
  assert.equal(new Set(promptHistory()).size, 20);
  assert.equal(loadLocalState("sessions", "counter"), 20);
  assert.equal(existsSync(join(home, "tui-config.json.lock")), false);
});

test("privacy overlay handles keyboard, confirmation, resize and mouse; resets in-memory history", (t) => {
  isolated(t);
  savePrivacySettings({ perWorkspace: true });
  rememberPrompt("prompt", "one");
  rememberSearchQuery("query", "one");
  rememberPrompt("other", "two");
  const app = {
    screen: new Screen(90, 20), chat: { input: new Input() }, searchInput: new Input(),
    closeOverlay() { this.overlay = null; },
  };
  const panel = app.overlay = new PrivacyPanel(app, "one");
  assert.ok(panel instanceof Widget);
  const key = name => panel.onKey({ type: "key", name });
  panel.render(app.screen);
  assert.ok(app.screen.cells.some(row => row.map(c => c.ch).join("").includes("本机隐私")));
  key("enter");
  assert.equal(privacySettings().incognito, true);
  assert.deepEqual(app.chat.input.history, []);
  assert.deepEqual(app.searchInput.history, []);
  key("enter");
  assert.deepEqual(app.chat.input.history, ["prompt"]);
  assert.deepEqual(app.searchInput.history, ["query"]);
  panel.onMouse({ kind: "press", button: 0, x: panel.list.x + 1, y: panel.list.y + 5 });
  key("enter");
  key("escape");
  assert.deepEqual(promptHistory("one"), ["prompt"]);
  key("enter");
  panel.onKey({ type: "text", text: "y" });
  assert.deepEqual(app.chat.input.history, []);
  assert.deepEqual(promptHistory("two"), ["other"]);
  assert.deepEqual(searchHistory("one"), ["query"]);
  app.screen.resize(24, 8);
  key("end");
  panel.render(app.screen);
  assert.ok(panel.list.scrollY > 0);
  key("escape");
  assert.equal(app.overlay, null);
});

test("/privacy opens the overlay in App and switches off recording without a Host call", async (t) => {
  isolated(t);
  const { App } = await import("../src/views.js");
  const app = new App({ screen: new Screen(80, 25), term: { output: { write() {} } }, api: {} });
  app.redraw = () => {};
  app.chat.send("/privacy");
  assert.ok(app.overlay instanceof PrivacyPanel);
  app.onEvent({ type: "key", name: "enter" });
  assert.ok(privacySettings().incognito);
  app.onEvent({ type: "key", name: "escape" });
  assert.equal(app.overlay, null);
  assert.deepEqual(app.chat.input.history, []);
});
