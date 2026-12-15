// Rows shared by the Git patch reader and the in-memory tool history reader.
// Session rows are snippets of individual events, never a repository snapshot.
const LIMIT = 20000;
const header = text => ({ kind: "@", text });
const lines = text => text ? text.replace(/\n$/, "").split("\n", LIMIT + 1) : [];

export function patchRows(patch) {
  const rows = [];
  let old, next, active = false;
  const source = lines(patch);
  for (const text of source) {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (match || text.startsWith("@@")) {
      active = true;
      old = match ? Number(match[1]) : null;
      next = match ? Number(match[2]) : null;
      rows.push(header(text));
    } else if (active && /^[ +-]/.test(text)) {
      const kind = text[0];
      rows.push({ kind, text: text.slice(1), old: kind !== "+" && old != null ? old++ : null,
        next: kind !== "-" && next != null ? next++ : null });
    } else if (!/^(diff --git |index |--- |\+\+\+ )/.test(text)) rows.push(header(text));
  }
  if (source.length > LIMIT) rows.push(header("… 预览已截断"));
  return rows;
}

export function splitRows(rows) {
  const pairs = [];
  for (let i = 0; i < rows.length;) {
    const row = rows[i];
    if (row.kind === " ") { pairs.push({ left: row, right: row }); i++; continue; }
    if (row.kind !== "+" && row.kind !== "-") { pairs.push(row); i++; continue; }
    const start = i;
    while (rows[i]?.kind === "-") i++;
    const middle = i;
    while (rows[i]?.kind === "+") i++;
    for (let j = 0; j < Math.max(middle - start, i - middle); j++) {
      pairs.push({ left: start + j < middle ? rows[start + j] : null, right: middle + j < i ? rows[middle + j] : null });
    }
  }
  return pairs;
}

// Trim shared edges before a bounded LCS. Very large replacements are shown as
// a single replacement block instead of allocating a quadratic matrix.
function compare(before, after) {
  const a = lines(before), b = lines(after), rows = [];
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (start < endA && start < endB && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const width = endB - start + 1, size = (endA - start + 1) * width;
  const dp = size <= 250000 ? new Uint16Array(size) : null;
  const at = (i, j) => (i - start) * width + j - start;
  if (dp) for (let i = endA - 1; i >= start; i--) {
    for (let j = endB - 1; j >= start; j--) {
      dp[at(i, j)] = a[i] === b[j] ? dp[at(i + 1, j + 1)] + 1 : Math.max(dp[at(i + 1, j)], dp[at(i, j + 1)]);
    }
  }
  let i = start, j = start;
  while (i < endA || j < endB) {
    if (i < endA && j < endB && a[i] === b[j]) rows.push({ kind: " ", text: a[i], old: ++i, next: ++j });
    else if (j >= endB || (i < endA && (!dp || dp[at(i + 1, j)] >= dp[at(i, j + 1)]))) rows.push({ kind: "-", text: a[i], old: ++i });
    else rows.push({ kind: "+", text: b[j], next: ++j });
  }
  if (a.length > LIMIT || b.length > LIMIT) rows.push(header("… 片段过长，已截断"));
  return rows;
}

export function addedRows(content) {
  const rows = lines(content).map((text, i) => ({ kind: "+", text, next: i + 1 }));
  if (rows.length > LIMIT) rows.push(header("… 预览已截断"));
  return rows;
}

// The canonical card is the same one rendered by the chat. Older hosts or
// nested dispatches may expose only the tool arguments, not the before-image.
function* snippets(block) {
  const card = [block.resultView, block.view].map(v => v?.card ? v : v?.view)
    .find(v => v?.card === "diff" && Array.isArray(v.diffs) && v.diffs.length);
  if (card) {
    for (const d of card.diffs) {
      if (typeof d?.path !== "string" || (typeof d.oldText !== "string" && typeof d.newText !== "string")) continue;
      const status = d.oldText == null ? "A" : d.newText == null ? "D" : "M";
      yield { path: d.path, status, rows: compare(typeof d.oldText === "string" ? d.oldText : "", typeof d.newText === "string" ? d.newText : "") };
    }
    return;
  }
  if (!["write", "edit", "apply_patch"].includes(block.name)) return;
  let args = block.args;
  if (typeof args === "string") {
    if (args.length > 2 * 1024 * 1024) return;
    try { args = JSON.parse(args); } catch { return; }
  }
  const path = args?.file_path ?? args?.path;
  if (block.name === "apply_patch" && typeof args?.input === "string") {
    for (const part of args.input.split(/(?=^\*\*\* (?:Add|Delete|Update) File: )/m)) {
      const m = /^\*\*\* (Add|Delete|Update) File: (.+)\r?\n?/.exec(part);
      if (!m) continue;
      const patch = part.slice(m[0].length).replace(/^\*\*\* End (?:Patch|of File).*\r?\n?/gm, "");
      const move = /^\*\*\* Move to: (.+)/.exec(patch);
      const status = move ? "R" : { Add: "A", Delete: "D", Update: "M" }[m[1]];
      const rows = patchRows(!patch || patch.startsWith("@@") ? patch : `@@\n${patch}`);
      if (move) rows.unshift(header(`原路径: ${m[2]}`));
      if (status === "D") rows.push(header("已删除 · 事件未提供旧版本"));
      yield { path: move?.[1] ?? m[2], status, rows };
    }
  } else if (typeof path === "string") {
    if (block.name === "edit" && typeof args.old_string === "string" && typeof args.new_string === "string") {
      yield { path, status: "M", rows: compare(args.old_string, args.new_string) };
    } else if (block.name === "write" && typeof args.content === "string") {
      // A write without oldText might be an overwrite. Do not mark as added.
      yield { path, status: "W", rows: [header("写入内容 · 无旧版本"), ...lines(args.content).map(text => ({ kind: " ", text }))] };
    }
  }
}

export function sessionChanges(nodes) {
  const files = new Map();
  let remaining = LIMIT;
  function visit(block) {
    if (remaining <= 0 || !block) return;
    if (block.result != null && !block.isError && !block.error && !block.stopped) {
      for (const { path, status, rows } of snippets(block)) {
        if (!path) continue;
        const file = files.get(path) ?? { path, add: 0, del: 0, rows: [] };
        file.status = status;
        file.rows.push(header(`@@ ${block.name ?? "工具"} · 事件片段 @@`));
        remaining--;
        for (const row of rows) {
          if (--remaining < 0) break;
          if (row.kind === "+") file.add++;
          if (row.kind === "-") file.del++;
          file.rows.push(row);
        }
        files.set(path, file);
        if (remaining <= 0) break;
      }
    }
    if (Array.isArray(block.subCalls)) block.subCalls.forEach(visit);
  }
  for (const node of nodes ?? []) {
    if (node?.kind !== "assistant" || !Array.isArray(node.blocks)) continue;
    for (const block of node.blocks) if (block?.kind === "tool") visit(block);
  }
  return { files: Array.from(files.values()), truncated: remaining <= 0 };
}
