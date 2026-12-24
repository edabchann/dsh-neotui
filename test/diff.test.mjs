import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DiffPanel } from "../src/diff.js";
import { gitChanges } from "../src/diff-git.js";
import { patchRows, sessionChanges, splitRows } from "../src/diff-lines.js";
import { Screen } from "../src/screen.js";
import { T } from "../src/theme.js";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "neotui-diff-"));
  t.after(() => {
    assert.equal(dirname(resolve(dir)), resolve(tmpdir()));
    assert.match(basename(dir), /^neotui-diff-[\w-]+$/);
    rmSync(dir, { recursive: true, force: true });
  });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = devNull;
  const git = (...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", ...args], { cwd: dir, env });
  const write = (path, content) => writeFileSync(join(dir, path), content);
  git("init", "-q");
  return { dir, git, write };
}

test("HEAD vs worktree: tracked, staged, untracked, binary, literal paths, no adjacent files", async t => {
  const { dir, git, write } = fixture(t);
  const root = join(dir, "app");
  mkdirSync(root);
  const odd = process.platform === "win32" ? "space a.txt" : ":(glob)*\t中\n.txt";
  write(`app/${odd}`, "old\n");
  write("app/gone", "gone\nline\n");
  write("app/regular", "old\n");
  write("outside", "not in app\n");
  write(".gitignore", "ignore.me\n");
  git("add", "."); git("commit", "-qm", "base");
  write(`app/${odd}`, "changed\nnew\n");
  write("app/staged", "hello\n");
  git("add", "app/staged");
  write("app/regular", "ordinary\n");
  write("app/new", "last line");
  write("app/ignore.me", "hidden");
  write("app/new.bin", Buffer.from([0, 1, 2]));
  write("outside", "PRIVATE\n");
  git("rm", "-q", "app/gone");
  if (process.platform !== "win32") symlinkSync("../outside", join(root, "link"));
  const { files, base } = await gitChanges(root);
  assert.equal(base, "HEAD");
  const map = new Map(files.map(f => [f.path, f]));
  assert.equal(map.has("ignore.me"), false);
  assert.equal(map.has("outside"), false);
  assert.equal(map.get("gone").status, "D");
  assert.equal(map.get("gone").del, 2);
  assert.equal(map.get("staged").status, "A");
  assert.equal(map.get("new").untracked, true);
  assert.equal(map.get("new").add, 1);
  assert.match(map.get("new.bin").note, /二进制/);
  if (process.platform !== "win32") assert.equal(map.get("link").content, undefined);
  const file = map.get(odd);
  assert.deepEqual([file.status, file.add, file.del], ["M", 2, 1]);
  const patch = await file.loadPatch();
  assert.match(patch, /\+changed/);
  assert.doesNotMatch(patch, /ordinary|PRIVATE/);
});

test("Git does not invoke external diff, textconv, filters, fsmonitor or rewrite index", async t => {
  const { dir, git, write } = fixture(t);
  write("foo", "old\n");
  git("add", "foo"); git("commit", "-qm", "base");
  write(".gitattributes", "foo diff=unsafe filter=unsafe\n");
  write("foo", "new\n");
  for (const key of ["diff.external", "diff.unsafe.command", "diff.unsafe.textconv", "filter.unsafe.clean", "filter.unsafe.process", "core.fsmonitor"]) {
    git("config", key, "echo run >> DRIVER_RAN; exit 1");
  }
  git("config", "filter.unsafe.required", "true");
  const index = join(dir, ".git", "index");
  const bytes = readFileSync(index), time = statSync(index).mtimeMs;
  const { files } = await gitChanges(dir);
  const patch = await files.find(f => f.path === "foo").loadPatch();
  assert.match(patch, /\+new/);
  assert.equal(existsSync(join(dir, "DRIVER_RAN")), false);
  assert.deepEqual(readFileSync(index), bytes);
  assert.equal(statSync(index).mtimeMs, time);
});

test("no initial commit and empty repository are supported", async t => {
  const { dir, git, write } = fixture(t);
  assert.deepEqual((await gitChanges(dir)).files, []);
  const initial = await gitChanges(dir);
  assert.equal(initial.branch, git("branch", "--show-current").toString().trim());
  assert.equal(initial.ahead, null);
  assert.equal(initial.behind, null);
  write("new", "line\n"); git("add", "new");
  const { files } = await gitChanges(dir);
  assert.equal(files[0].content, "line\n");
  assert.equal(files[0].status, "A");
});

test("Git summary reports branch and read-only ahead/behind counts", async t => {
  const { dir, git, write } = fixture(t);
  write("base", "base\n");
  git("add", "base"); git("commit", "-qm", "base");
  git("branch", "-M", "main");
  git("switch", "-qc", "remote-work");
  write("remote", "remote\n");
  git("add", "remote"); git("commit", "-qm", "remote");
  const remote = git("rev-parse", "HEAD").toString().trim();
  git("switch", "-q", "main");
  write("local", "local\n");
  git("add", "local"); git("commit", "-qm", "local");
  write("worktree", "working\n");
  git("update-ref", "refs/remotes/origin/main", remote);
  git("config", "branch.main.remote", "origin");
  git("config", "branch.main.merge", "refs/heads/main");
  git("config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");

  const data = await gitChanges(dir);
  assert.equal(data.branch, "main");
  assert.equal(data.ahead, 1);
  assert.equal(data.behind, 1);
  assert.deepEqual(data.files.map(file => file.path).sort(), ["worktree"]);
});

test("unified hunk parser distinguishes actual +++ and --- content; split aligns unequal replacements", () => {
  const rows = patchRows("--- a/test\n+++ b/test\n@@ -10,3 +12,4 @@\n ctx\n--- old\n+++ new\n+second\n end\n");
  assert.deepEqual(rows[1], { kind: " ", text: "ctx", old: 10, next: 12 });
  assert.equal(rows[2].text, "-- old");
  const pairs = splitRows(rows);
  assert.equal(pairs[2].left.old, 11);
  assert.equal(pairs[2].right.next, 13);
  assert.equal(pairs[3].left, null);
  assert.equal(pairs[3].right.next, 14);
  assert.equal(pairs[4].right.text, "end");
});

const tool = (name, args, props) => ({ kind: "tool", name, args, result: "ok", ...props });
const history = (...blocks) => [{ kind: "assistant", blocks }];
test("session cards, nested dispatches and apply_patch are event snippets, not net Git changes", () => {
  const args = { file_path: "a.js", old_string: "before", new_string: "after" };
  const nodes = history(
    tool("edit", args, { resultView: { card: "diff", diffs: [{ path: "a.js", oldText: "head\nend", newText: "head\ninsert\nend" }] } }),
    tool("run_code", {}, { subCalls: [tool("edit", JSON.stringify(args))] }),
    tool("write", { file_path: "aborted", content: "ignored" }, { result: null }),
    tool("edit", args, { isError: true }),
    tool("apply_patch", { input: "*** Begin Patch\n*** Add File: b.js\n+const b = 2;\n*** Update File: c.js\n@@\n-old\n+new\n*** Delete File: gone\n*** End Patch" }),
    tool("write", { file_path: "unknown", content: "no old text" }),
  );
  const { files } = sessionChanges(nodes);
  assert.deepEqual(files.map(f => [f.path, f.status, f.add, f.del]), [
    ["a.js", "M", 2, 1], ["b.js", "A", 1, 0], ["c.js", "M", 1, 1], ["gone", "D", 0, 0], ["unknown", "W", 0, 0],
  ]);
});

function appFor(dir) {
  return {
    currentSession: "abc", sessions: [{ sessionId: "abc", cwd: dir }],
    screen: new Screen(110, 12), redraw() {}, closeFullBuffer() { this.closed = true; },
    chat: { sessionId: "abc", nodes: history(tool("edit", {
      file_path: "event\x1b[31m.js", old_string: "const a = 3;",
      new_string: Array.from({ length: 30 }, (_, i) => `const c = ${i};`).join("\n"),
    }), tool("write", { file_path: "b.js", content: "new" })) },
  };
}
function screenText(panel) {
  const screen = panel.app.screen;
  panel.render(screen);
  return screen.cells.map(row => row.map(c => c.ch).join("")).join("\n");
}

test("no local permission: matching remote cwd is never used, including on refresh / toggle", async t => {
  const { dir, write } = fixture(t);
  write("local-only", "PRIVATE\n");
  await assert.rejects(gitChanges(null), /未授权/);
  await assert.rejects(gitChanges("."), /未授权/);
  const panel = new DiffPanel(appFor(dir));
  await panel.load();
  panel.onKey({ type: "text", text: "tr" });
  const frame = screenText(panel);
  assert.match(frame, /会话工具.*Unified/);
  assert.match(frame, /Git 未授权/);
  assert.doesNotMatch(frame, /PRIVATE|local-only|\x1b/);
  assert.ok(panel.app.screen.cells.some(row => row.some(cell => cell.fg === T.KEYWORD)));
});

test("a cancelled Git request cannot overwrite the session source", async t => {
  const { dir, write } = fixture(t);
  write("local-only", "PRIVATE\n");
  const panel = new DiffPanel(appFor(dir), { localRoot: dir });
  const pending = panel.load();
  panel.onKey({ type: "text", text: "t" });
  await pending;
  const frame = screenText(panel);
  assert.match(frame, /会话工具/);
  assert.doesNotMatch(frame, /PRIVATE|local-only/);
  assert.equal(panel.files.length, 2);
});

test("Git errors are explicit, and a non-repo can still switch to session events", async t => {
  const { dir } = fixture(t);
  const panel = new DiffPanel(appFor(dir), { localRoot: join(dir, "missing") });
  await panel.load();
  assert.match(screenText(panel), /找不到 Git 或本地目录/);
  panel.onKey({ type: "key", name: "char", key: "t" });
  assert.match(screenText(panel), /会话工具/);
});

test("full-screen keys, source switch, split, mouse scroll, resize, ESC and q", async t => {
  const { dir, write } = fixture(t);
  write("new.js", "let n = 1;\n");
  const app = appFor(dir), panel = new DiffPanel(app, { localRoot: dir });
  const key = (name, key, ctrl = false) => panel.onKey({ type: "key", name, key, ctrl });
  const text = text => panel.onKey({ type: "text", text });
  await panel.load();
  assert.match(screenText(panel), /Git Diff.*Unified.*1 文件/);
  text("ts");
  assert.match(screenText(panel), /会话工具.*Split/);
  text("j"); assert.equal(panel.sel, 1);
  text("k"); key("enter"); text("G"); assert.ok(panel.scroll > 0);
  text("gg"); assert.equal(panel.scroll, 0);
  key("char", "d", true); assert.equal(panel.scroll, 4);
  key("char", "u", true); assert.equal(panel.scroll, 0);
  panel.onMouse({ type: "mouse", kind: "wheel-down", x: 60, y: 4 });
  assert.equal(panel.scroll, 3);
  text("l"); assert.equal(panel.offset, 8);
  text("h"); assert.equal(panel.offset, 0);
  text("]"); assert.equal(panel.sel, 1);
  text("["); assert.equal(panel.sel, 0);
  for (const [w, h] of [[67, 10], [30, 5], [2, 2], [110, 12]]) {
    panel.relayout(0, 0, w, h); app.screen.resize(w, h);
    assert.doesNotThrow(() => screenText(panel));
  }
  key("escape"); assert.ok(app.closed);
  app.closed = false; text("q"); assert.ok(app.closed);
});

test("Git diff header includes safe branch and tracking summary", async t => {
  const { dir, git, write } = fixture(t);
  write("new.js", "let n = 1;\n");
  const panel = new DiffPanel(appFor(dir), { localRoot: dir });
  await panel.load();
  const frame = screenText(panel);
  assert.match(frame, new RegExp(`${git("branch", "--show-current").toString().trim()} 无上游`));
  assert.match(frame, /1 文件/);
});
