import fs from "node:fs";
import path from "node:path";

/** Atomic write: temp file in the same dir, then rename. */
export function atomicWrite(file: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

/**
 * Append one JSON object as a line. If the file already has bytes and does not end with LF, prefix a newline so a torn
 * last line is not glued to the new one. Optional fsync (journals keep durability; metrics omit it — no durability promise).
 */
export function appendJsonLine(file: string, obj: unknown, opts?: { fsync?: boolean }): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, "a+");
  try {
    let text = `${JSON.stringify(obj)}\n`;
    // A crash or a short write can leave the last line without its newline; appending straight after it would glue the two into one
    // unreadable line. The real tail is read on every append (one byte), so no cached check can go stale, even with another writer.
    const size = fs.fstatSync(fd).size;
    if (size > 0) {
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, size - 1);
      if (last[0] !== 0x0a) text = `\n${text}`;
    }
    const bytes = Buffer.from(text);
    const written = fs.writeSync(fd, bytes);
    if (written < bytes.length) throw new Error(`Short write to ${file}: ${written} of ${bytes.length} bytes (disk full?). Resume the run after freeing space.`);
    if (opts?.fsync) fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Is `cmd` an executable file in one of the PATH directories? (No `which`: it may be missing in slim containers.) */
export function findOnPath(cmd: string, pathVar: string = process.env.PATH ?? ""): boolean {
  return pathVar
    .split(path.delimiter)
    .filter(Boolean)
    .some((d) => {
      try {
        fs.accessSync(path.join(d, cmd), fs.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
}

/**
 * Up to `limit` bytes of a regular file (symlinks to one are followed), and whether there was more.
 * undefined for anything else (missing, a directory, a FIFO, a device) or on any error: never throws, never reads a huge file whole.
 */
export function readFileCapped(file: string, limit: number): { text: string; truncated: boolean } | undefined {
  let fd: number | undefined;
  try {
    if (!fs.statSync(file).isFile()) return undefined;
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    if (!fs.fstatSync(fd).isFile()) return undefined;
    const buf = Buffer.alloc(limit + 1);
    let n = 0;
    while (n < buf.length) {
      const r = fs.readSync(fd, buf, n, buf.length - n, n);
      if (r === 0) break;
      n += r;
    }
    if (n <= limit) return { text: buf.subarray(0, n).toString("utf8"), truncated: false };
    return { text: buf.subarray(0, limit).toString("utf8"), truncated: true };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

/** True for a directory that is not a symlink (and not a symlink to one): lstat, so a link is never followed. */
export function isRealDir(p: string): boolean {
  try {
    return fs.lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The bytes of a regular file, opened without following a symlink and without blocking (a FIFO opens at once and fails the
 * fstat check). undefined for anything else or on any error: never throws, never hangs.
 */
export function readRegularFileNoFollow(file: string): Buffer | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    if (!fs.fstatSync(fd).isFile()) return undefined;
    return fs.readFileSync(fd);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

export { cutUtf8, trimPartialUtf8 } from "../packages/lyceum-ctx-tool/src/core/utf8.js";

export type CappedRead = { ok: true; buf: Buffer; size: number; truncated: boolean } | { ok: false; reason: string };

/**
 * Up to `limit` bytes of a regular file, opened without following a symlink and without blocking; reads at most `limit + 1` bytes.
 * `size` is the file's size from fstat. Never throws: a refusal says why, from the one open (`symlink`, `not_regular`, `link_count` when singleLink is required, `open_error:<code>`).
 */
export function readRegularFileCappedNoFollow(file: string, limit: number, options?: { singleLink: boolean }): CappedRead {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: "not_regular" };
    if (options?.singleLink && st.nlink !== 1) return { ok: false, reason: "link_count" };
    const buf = Buffer.alloc(limit + 1);
    let n = 0;
    while (n < buf.length) {
      const r = fs.readSync(fd, buf, n, buf.length - n, n);
      if (r === 0) break;
      n += r;
    }
    return { ok: true, buf: buf.subarray(0, Math.min(n, limit)), size: st.size, truncated: n > limit };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? "unknown";
    return { ok: false, reason: code === "ELOOP" ? "symlink" : `open_error:${code}` };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

export function assertRealChain(home: string, dir: string, label = "decision entry"): void {
  const rel = path.relative(home, dir);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`${label} cannot be saved at ${dir}: the path is outside the config home`);
  }
  const parts = rel.split(path.sep).filter((p) => p.length > 0);
  let cur = home;
  for (let i = 0; i <= parts.length; i++) {
    if (i > 0) cur = path.join(cur, parts[i - 1]!);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        if (i === 0) throw new Error(`${label} cannot be saved at ${dir}: ${cur} is not a directory`);
        return;
      }
      throw new Error(`${label} cannot be saved at ${dir}: ${(err as Error).message}`);
    }
    if (st.isSymbolicLink()) throw new Error(`${label} cannot be saved at ${dir}: ${cur} is a symlink`);
    if (!st.isDirectory()) throw new Error(`${label} cannot be saved at ${dir}: ${cur} is not a directory`);
  }
}
