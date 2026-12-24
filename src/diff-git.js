// The caller grants a LOCAL directory, never an agent/session path. In particular
// there is no cwd fallback, host probing, URL heuristic or remote filesystem API.
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { devNull } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const MAX_FILES = 5000, MAX_NEW = 250, MAX_BYTES = 2 * 1024 * 1024;
const diff = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames",
  "--ignore-submodules=all", "--relative"];

function gitRunner(cwd) {
  // Do not inherit a different repository, injected config, trace output files,
  // external diff, or a promisor fetch from the parent process.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, { LC_ALL: "C", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "" });
  const flags = ["--no-pager", "--no-optional-locks", "--literal-pathspecs",
    "-c", "core.fsmonitor=false", "-c", `core.hooksPath=${devNull}`,
    "-c", "diff.autoRefreshIndex=false", "-c", "diff.suppressBlankEmpty=false"];
  return async (args, signal) => {
    const { stdout } = await exec("git", [...flags, ...args], {
      cwd, env, signal, timeout: 10000, maxBuffer: MAX_BYTES, windowsHide: true,
    });
    return stdout;
  };
}

// --no-ext-diff/--no-textconv alone do not prevent a configured clean/process
// filter from running on worktree contents (and e.g. writing LFS objects).
async function disableFilters(git, signal) {
  const keys = await git(["config", "--includes", "--null", "--name-only", "--list"], signal);
  const flags = [];
  for (const key of new Set(keys.split("\0"))) {
    if (!/^filter\..*\.(clean|process)$/is.test(key)) continue;
    // A key containing '=' would be parsed differently by -c. Fail closed.
    if (!/^filter\.[\w.-]+\.(clean|process)$/i.test(key)) throw new Error("无法安全禁用外部过滤器");
    flags.push("-c", `${key}=`, "-c", `${key.slice(0, key.lastIndexOf("."))}.required=false`);
  }
  return flags;
}

function parseStats(text) {
  // --raw and --numstat are two sequences of NUL-framed records. With
  // --no-renames every record names just one file; tabs/newlines are legal.
  const fields = text.split("\0"), files = new Map();
  let i = 0;
  while (fields[i]?.startsWith(":")) {
    const status = fields[i++].slice(-1), path = fields[i++];
    files.set(path, { path, status });
  }
  for (; fields[i]; i++) {
    const m = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(fields[i]);
    const file = m && files.get(m[3]);
    if (!file) continue;
    if (m[1] === "-") file.note = "二进制文件";
    else { file.add = Number(m[1]); file.del = Number(m[2]); }
  }
  return files;
}

// Repository metadata is informational only. Revisions are fixed Git syntax,
// and a missing upstream (or detached HEAD) must not prevent the diff loading.
async function branchSummary(git, signal) {
  let branch = "分离 HEAD";
  try {
    branch = (await git(["symbolic-ref", "--quiet", "--short", "HEAD"], signal)).trim() || branch;
  } catch (err) {
    signal?.throwIfAborted();
    if (err.code !== 1) branch = "未知分支";
  }
  try {
    const text = await git(["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], signal);
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(text);
    return { branch, ahead: match ? Number(match[1]) : null, behind: match ? Number(match[2]) : null };
  } catch {
    signal?.throwIfAborted();
    return { branch, ahead: null, behind: null };
  }
}

// A git ls-files entry may be a symlink, a FIFO, a directory, or disappear
// before we open it. Never follow it or read an unbounded stream.
async function newFile(root, path, remaining) {
  const location = join(root, path);
  const entry = await lstat(location);
  if (!entry.isFile()) return { note: entry.isSymbolicLink() ? "符号链接 · 不跟随" : "非普通文件" };
  if (await realpath(location) !== location) return { note: "符号链接 · 不跟随" };
  const handle = await open(location, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { note: "非普通文件" };
    if (stat.size > remaining || stat.size > 512 * 1024) return { note: "超出预览上限" };
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(stat.size), 0, stat.size, 0);
    const bytes = buffer.subarray(0, bytesRead);
    if (bytes.includes(0)) return { note: "二进制文件", bytesRead };
    const content = bytes.toString("utf8");
    const add = content ? content.split("\n").length - Number(content.endsWith("\n")) : 0;
    return { content, add, del: 0, bytesRead };
  } finally { await handle.close(); }
}

/** A bounded, read-only comparison to HEAD. File patches are loaded on demand,
 * using literal pathspecs relative to the same authorized directory. */
export async function gitChanges(localRoot, signal) {
  if (typeof localRoot !== "string" || !isAbsolute(localRoot)) throw new Error("未授权本地 Git 目录");
  const root = await realpath(localRoot);
  const git = gitRunner(root);
  const inside = await git(["rev-parse", "--is-inside-work-tree"], signal);
  if (inside.trim() !== "true") throw new Error("不是 Git 工作树");
  const filterFlags = await disableFilters(git, signal);
  const summary = await branchSummary(git, signal);
  let tree;
  try { tree = (await git(["rev-parse", "--verify", "--quiet", "HEAD^{tree}"], signal)).trim(); }
  catch (err) { if (err.code !== 1) throw err; } // no first commit yet
  const byPath = tree ? parseStats(await git([...filterFlags, ...diff, "--raw", "--numstat", "-z", tree, "--", "."], signal)) : new Map();
  const others = await git(["ls-files", "-z", "--exclude-standard", "--others", ...(tree ? [] : ["--cached"]), "--", "."], signal);
  let remaining = MAX_BYTES, count = 0, truncated = byPath.size > MAX_FILES;
  for (const path of others.split("\0")) {
    if (!path || byPath.has(path)) continue;
    if (byPath.size >= MAX_FILES) { truncated = true; break; }
    signal?.throwIfAborted();
    let preview = { note: "超出预览上限" };
    if (++count <= MAX_NEW && safePath(path)) {
      try { preview = await newFile(root, path, remaining); }
      catch (err) {
        if (!tree && err.code === "ENOENT") continue;
        preview = { note: "无法读取普通文件" };
      }
      remaining -= preview.bytesRead ?? 0;
    }
    byPath.set(path, { path, status: "A", untracked: !!tree, ...preview });
  }
  const files = Array.from(byPath.values()).slice(0, MAX_FILES);
  for (const file of files) {
    if (!safePath(file.path)) file.note = "不支持此路径编码";
    if (file.content != null || file.note) continue;
    const path = file.path;
    file.loadPatch = async signal => {
      const flags = await disableFilters(git, signal);
      return git([...flags, ...diff, "--patch", "-U3", tree, "--", path], signal);
    };
  }
  return { files, base: tree ? "HEAD" : "空树", root, truncated, filters: !!filterFlags.length, ...summary };
}

function safePath(path) {
  return path && !path.includes("�") && !isAbsolute(path) && !path.split(/[\\/]/).includes("..");
}
