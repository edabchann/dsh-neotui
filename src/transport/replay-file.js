/** Explicit, bounded, owner-only filesystem access for Remote replay. */
import { constants } from "node:fs";
import { open, lstat } from "node:fs/promises";
import { closeSync, fchmodSync, lstatSync, openSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, parse, resolve, sep } from "node:path";
import { createReplayWebSocket, parseReplayRecording, MAX_REPLAY_BYTES } from "./replay.js";

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

export function resolveReplayPath(filePath, { cwd = process.cwd() } = {}) {
  if (typeof filePath !== "string" || filePath.length === 0 || filePath.includes("\0")) {
    throw new TypeError("replay path must be an explicit non-empty path");
  }
  if (filePath.split(/[\\/]/).includes("..")) throw new TypeError("replay path traversal is not allowed");
  return isAbsolute(filePath) ? resolve(filePath) : resolve(cwd, filePath);
}

async function rejectSymlinkAncestors(path, includeLeaf = true) {
  const absolute = resolve(path);
  const root = parse(absolute).root;
  const relativeParts = absolute.slice(root.length).split(sep).filter(Boolean);
  const count = includeLeaf ? relativeParts.length : Math.max(0, relativeParts.length - 1);
  let current = root;
  for (let index = 0; index < count; index++) {
    current = resolve(current, relativeParts[index]);
    let info;
    try { info = await lstat(current); }
    catch (error) {
      if (error?.code === "ENOENT" && index < count - 1) throw new Error("replay path parent does not exist");
      if (error?.code === "ENOENT") return;
      throw error;
    }
    if (info.isSymbolicLink()) throw new Error("replay path must not traverse symbolic links");
    if (index < count - 1 && !info.isDirectory()) throw new Error("replay path parent is not a directory");
  }
}

async function readSafe(path) {
  await rejectSymlinkAncestors(path, true);
  const handle = await open(path, constants.O_RDONLY | NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("replay input must be a regular file");
    if (info.size > MAX_REPLAY_BYTES) throw new Error("replay recording exceeds size limit");
    const buffer = Buffer.alloc(info.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_REPLAY_BYTES) throw new Error("replay recording exceeds size limit");
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally { await handle.close(); }
}

export async function readReplayFile(filePath, options) {
  const path = resolveReplayPath(filePath, options);
  return parseReplayRecording(await readSafe(path));
}

export async function validateNewReplayPath(filePath, options) {
  const path = resolveReplayPath(filePath, options);
  await rejectSymlinkAncestors(path, false);
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) throw new Error("replay output must not be a symbolic link");
    throw new Error(`replay output already exists: ${path}`);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  return path;
}

export async function writeReplayFile(filePath, recording, options) {
  const path = resolveReplayPath(filePath, options);
  const json = `${JSON.stringify(parseReplayRecording(recording), null, 2)}\n`;
  await rejectSymlinkAncestors(path, false);
  let handle;
  try {
    handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
    await handle.chmod(0o600);
    await handle.writeFile(json, "utf8");
  } finally { await handle?.close(); }
  return path;
}

export function writeReplayFileSync(filePath, recording, options) {
  const path = resolveReplayPath(filePath, options);
  const json = `${JSON.stringify(parseReplayRecording(recording), null, 2)}\n`;
  // Validate all ancestors synchronously immediately before exclusive creation.
  const root = parse(path).root;
  const parts = path.slice(root.length).split(sep).filter(Boolean);
  let current = root;
  for (const part of parts.slice(0, -1)) {
    current = resolve(current, part);
    const info = lstatSyncSafe(current);
    if (!info || info.isSymbolicLink() || !info.isDirectory()) throw new Error("replay path parent is not a safe directory");
  }
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
  try { fchmodSync(fd, 0o600); writeFileSync(fd, json, "utf8"); }
  finally { closeSync(fd); }
  return path;
}

function lstatSyncSafe(path) {
  try { return lstatSync(path); }
  catch (error) { if (error?.code === "ENOENT") return null; throw error; }
}

/** Feed recorded outbound frames into the isolated replay socket; no networking. */
export async function replayFileFrames(filePath, { onFrame = () => {}, ...options } = {}) {
  const recording = await readReplayFile(filePath, options);
  const ReplaySocket = createReplayWebSocket(recording, { schedule: queueMicrotask });
  const socket = new ReplaySocket();
  const inbound = [];
  socket.onmessage = event => {
    const frame = JSON.parse(event.data);
    inbound.push(frame);
    onFrame(frame);
  };
  await new Promise((resolveOpen, reject) => {
    socket.onopen = resolveOpen;
    socket.onerror = error => reject(error instanceof Error ? error : new Error("replay WebSocket error"));
  });
  try {
    for (const entry of recording.events) {
      if (entry.direction !== "outbound") continue;
      socket.send(JSON.stringify(entry.frame));
      await new Promise(resolveTask => queueMicrotask(resolveTask));
    }
    await new Promise(resolveTask => queueMicrotask(resolveTask));
    return inbound;
  } finally { socket.close(); }
}
