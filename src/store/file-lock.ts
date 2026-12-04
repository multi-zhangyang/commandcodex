import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

function isDeadState(state: string | undefined): boolean {
  return state === "Z" || state === "X" || state === "x";
}

/** EPERM means the process exists but belongs to another user. Linux zombies are treated as dead. */
export function isProcessAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isSafeInteger(pid)) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
  if (pid > 0 && process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      const state = closeParen >= 0 ? stat[closeParen + 2] : undefined;
      if (isDeadState(state)) return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    }
  }
  return true;
}

export function isProcessGroupAlive(pgid: number | undefined): boolean {
  if (!pgid || !Number.isSafeInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
  if (process.platform !== "linux" || isProcessAlive(pgid)) return true;

  let pids: string[];
  try { pids = fs.readdirSync("/proc"); }
  catch { return true; }

  for (const pid of pids) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      if (closeParen < 0) continue;
      const [state, , group] = stat.slice(closeParen + 2).split(" ", 3);
      if (Number(group) === pgid && !isDeadState(state)) return true;
    } catch { /* The process may have exited during the scan. */ }
  }
  return false;
}

interface Owner { pid: number; worker_pid?: number; token: string }

export interface FileLock {
  readonly file: string;
  readonly token: string;
  setWorkerPid(pid: number | undefined): void;
  transferTo(pid: number): void;
  release(): void;
}

function readLockOwner(file: string): Owner | undefined {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) as Owner; }
  catch { return undefined; }
}

function writeLockOwner(file: string, owner: Owner): void {
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(owner), { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* Preserve the original write error. */ }
    throw err;
  }
}

function makeLockHandle(file: string, owner: Owner): FileLock {
  return {
    file,
    token: owner.token,
    setWorkerPid(pid) {
      if (readLockOwner(file)?.token !== owner.token) throw new Error(`Lost ownership of ${file}`);
      writeLockOwner(file, { ...owner, worker_pid: pid });
      owner.worker_pid = pid;
    },
    transferTo(pid) {
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`Invalid transfer pid for ${file}`);
      if (readLockOwner(file)?.token !== owner.token) throw new Error(`Lost ownership of ${file}`);
      writeLockOwner(file, { ...owner, pid });
      owner.pid = pid;
    },
    release() {
      if (readLockOwner(file)?.token === owner.token) {
        try { fs.unlinkSync(file); }
        catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
      }
    },
  };
}

/** Adopt an exclusive lease transferred from a parent process to a detached job runner. */
export function adoptFileLock(file: string, token: string): FileLock {
  const current = readLockOwner(file);
  if (!current || current.token !== token) {
    throw new Error(`Cannot adopt lock ${file}: ownership token mismatch`);
  }
  const owner: Owner = { pid: process.pid, worker_pid: current.worker_pid, token };
  writeLockOwner(file, owner);
  return makeLockHandle(file, owner);
}

/** An exclusive, cross-process lease; live detached workers retain ownership after a crash. */
export function acquireFileLock(file: string, timeoutMs = 5000): FileLock {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const owner: Owner = { pid: process.pid, token: crypto.randomUUID() };
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = fs.openSync(file, "wx", 0o600);
      try { fs.writeFileSync(fd, JSON.stringify(owner)); }
      finally { fs.closeSync(fd); }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const previous = readLockOwner(file);
      let stale = previous !== undefined && Number.isSafeInteger(previous.pid) &&
        !isProcessAlive(previous.pid) && !isProcessAlive(previous.worker_pid) &&
        !isProcessGroupAlive(previous.worker_pid);
      if (!previous) {
        try { stale = Date.now() - fs.statSync(file).mtimeMs > 30_000; }
        catch (readErr) {
          if ((readErr as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw readErr;
        }
      }
      if (stale) {
        // Recheck identity: never intentionally unlink a replacement owner's lease.
        const current = readLockOwner(file);
        if (current?.token === previous?.token) {
          try { fs.unlinkSync(file); }
          catch (unlinkErr) { if ((unlinkErr as NodeJS.ErrnoException).code !== "ENOENT") throw unlinkErr; }
        }
        continue;
      }
      if (Date.now() >= deadline) throw new Error(`Resource is busy (lock: ${file})`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  return makeLockHandle(file, owner);
}

export function withFileLock<T>(file: string, action: () => T): T {
  const lock = acquireFileLock(file);
  try { return action(); }
  finally { lock.release(); }
}
