import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearHistory, savePrivacySettings } from "../src/config.js";
import { SideQuestionHistory } from "../src/side-question-history.js";

function isolated(t) {
  const home = mkdtempSync(join(tmpdir(), "tui-btw-history-"));
  const oldHome = process.env.DSH_HOME;
  const oldIncognito = process.env.DSH_TUI_INCOGNITO;
  process.env.DSH_HOME = home;
  delete process.env.DSH_TUI_INCOGNITO;
  t.after(() => {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    if (oldIncognito === undefined) delete process.env.DSH_TUI_INCOGNITO;
    else process.env.DSH_TUI_INCOGNITO = oldIncognito;
    rmSync(home, { recursive: true, force: true });
  });
  return home;
}

test("side-question history stays in memory by default and is bounded/deduplicated by id", t => {
  const home = isolated(t);
  const history = new SideQuestionHistory({ limit: 2 });
  const first = history.add(" Q1 ", " A1 ");
  assert.equal(first.question, "Q1");
  history.add("Q2", "A2");
  history.add("Q3", "A3");
  assert.deepEqual(history.list().map(item => item.question), ["Q3", "Q2"]);
  assert.deepEqual(existsSync(join(home, "tui-sideQuestionHistory.json")), false);
  assert.equal(history.add("", "answer"), null);
});

test("opt-in side-question history persists locally, can be paused, and can be erased", t => {
  const home = isolated(t);
  assert.equal(savePrivacySettings({ sideQuestionHistory: true }), true);
  const history = new SideQuestionHistory({ limit: 2 });
  const saved = history.add("Q", "answer");
  const file = join(home, "tui-sideQuestionHistory.json");
  assert.equal(existsSync(file), true);
  assert.match(readFileSync(file, "utf8"), /\"answer\": \"answer\"/);
  assert.equal(new SideQuestionHistory().list()[0].id, saved.id);
  assert.equal(savePrivacySettings({ sideQuestionHistory: false }), true);
  assert.deepEqual(new SideQuestionHistory().list(), [], "disabled persistence is not read");
  assert.equal(clearHistory("sideQuestionHistory"), true);
  assert.equal(existsSync(file), false);
});

test("incognito blocks side-question reads and writes without clearing unrelated local state", t => {
  const home = isolated(t);
  assert.equal(savePrivacySettings({ sideQuestionHistory: true }), true);
  const history = new SideQuestionHistory();
  history.add("persisted", "result");
  process.env.DSH_TUI_INCOGNITO = "1";
  assert.deepEqual(history.list(), []);
  assert.equal(history.add("private", "result"), null);
  assert.equal(existsSync(join(home, "tui-sideQuestionHistory.json")), true);
});
