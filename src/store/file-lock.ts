import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** EPERM means the process exists but belongs to another user. */
export function isProcessAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isSafeInteger(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

interface Owner { pid: number; worker_pid?: number; token: string }

export interface FileLock {
  setWorkerPid(pid: number | undefined): void;
  release(): void;
}

/** An exclusive, cross-process lease; live detached workers retain ownership after a crash. */
export function acquireFileLock(file: string, timeoutMs = 5000): FileLock {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const owner: Owner = { pid: process.pid, token: crypto.randomUUID() };
  const deadline = Date.now() + timeoutMs;
  const readOwner = (): Owner | undefined => {
    try { return JSON.parse(fs.readFileSync(file, "utf8")) as Owner; }
    catch { return undefined; }
  };
  for (;;) {
    try {
      const fd = fs.openSync(file, "wx", 0o600);
      try { fs.writeFileSync(fd, JSON.stringify(owner)); }
      finally { fs.closeSync(fd); }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const previous = readOwner();
      let stale = previous !== undefined && Number.isSafeInteger(previous.pid) &&
        !isProcessAlive(previous.pid) && !isProcessAlive(previous.worker_pid) &&
        !(previous.worker_pid && isProcessAlive(-previous.worker_pid));
      if (!previous) {
        try { stale = Date.now() - fs.statSync(file).mtimeMs > 30_000; }
        catch (readErr) {
          if ((readErr as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw readErr;
        }
      }
      if (stale) {
        // Recheck identity: never intentionally unlink a replacement owner's lease.
        const current = readOwner();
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
  return {
    setWorkerPid(pid) {
      if (readOwner()?.token !== owner.token) throw new Error(`Lost ownership of ${file}`);
      owner.worker_pid = pid;
      fs.writeFileSync(file, JSON.stringify(owner));
    },
    release() {
      if (readOwner()?.token === owner.token) fs.unlinkSync(file);
    },
  };
}

export function withFileLock<T>(file: string, action: () => T): T {
  const lock = acquireFileLock(file);
  try { return action(); }
  finally { lock.release(); }
}
