// Synchronous TUI-local transactions. The config and state files share a lock:
// a writer must recheck privacy settings inside the same critical section.
import {
  closeSync, constants, fsyncSync, fstatSync, mkdirSync, openSync, readFileSync,
  lstatSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

/** Missing is empty; malformed or unreadable is *not* empty. Never overwrite it. */
export function readObject(file) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) throw new Error("Not a local state file");
    const data = JSON.parse(readFileSync(fd, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid local state");
    return data;
  } catch (e) {
    if (e.code === "ENOENT") return {};
    throw e;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function writeObject(file, value) {
  const text = JSON.stringify(value, null, 2) + "\n";
  const temp = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, file);
  } catch (e) {
    try { unlinkSync(temp); } catch {}
    throw e;
  }
}

// Never steal a live writer's lock based on elapsed time. A unique empty
// marker directory permits safe recovery even if several peers notice a crash.
function recoverLock(lock) {
  try {
    const stat = lstatSync(lock);
    if (!stat.isDirectory()) return;
    const entries = readdirSync(lock);
    if (entries.length === 1) {
      const match = /^(\d+)-[a-f0-9-]{36}$/.exec(entries[0]);
      if (!match) return;
      try { process.kill(Number(match[1]), 0); return; }
      catch (e) { if (e.code !== "ESRCH") return; }
      rmdirSync(join(lock, entries[0]));
    } else if (entries.length || Date.now() - stat.mtimeMs < 30_000) return;
    rmdirSync(lock);
  } catch { /* another writer is acquiring/releasing the lock */ }
}

const wait = new Int32Array(new SharedArrayBuffer(4));
export function withLocalLock(configFile, operation) {
  const lock = `${configFile}.lock`;
  const owner = join(lock, `${process.pid}-${randomUUID()}`);
  try {
    mkdirSync(dirname(configFile), { recursive: true, mode: 0o700 });
    const deadline = performance.now() + 500;
    for (;;) {
      try {
        mkdirSync(lock, { mode: 0o700 });
        mkdirSync(owner, { mode: 0o700 });
        break;
      } catch (e) {
        if (e.code !== "EEXIST" || performance.now() >= deadline) return false;
        recoverLock(lock);
        Atomics.wait(wait, 0, 0, 5);
      }
    }
    try { return operation(); }
    finally {
      rmdirSync(owner);
      rmdirSync(lock);
    }
  } catch { return false; }
}
