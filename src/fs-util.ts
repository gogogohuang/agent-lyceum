import fs from "node:fs";
import path from "node:path";

/** Atomic write: temp file in the same dir, then rename. */
export function atomicWrite(file: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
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

/**
 * `readRegularFileNoFollow` plus the mtime from that same descriptor. One open: the bytes and `mtimeMs` cannot come from a second path read.
 * undefined for a symlink, anything that is not a regular file, or any error. Never throws, never follows, never hangs.
 */
export function readRegularFileNoFollowStat(file: string): { bytes: Buffer; mtimeMs: number } | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return undefined;
    return { bytes: fs.readFileSync(fd), mtimeMs: st.mtimeMs };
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

/** `buf` cut to at most `limit` bytes, backed up to a character boundary so a multi-byte character is never split. */
export function cutUtf8(buf: Buffer, limit: number): Buffer {
  if (buf.length <= limit) return buf;
  let cut = limit;
  while (cut > 0 && ((buf[cut] ?? 0) & 0xc0) === 0x80) cut--;
  return buf.subarray(0, cut);
}

/** `buf` without a trailing incomplete UTF-8 sequence (a cut-off lead byte and its continuation bytes). */
export function trimPartialUtf8(buf: Buffer): Buffer {
  for (let i = 1; i <= Math.min(3, buf.length); i++) {
    const b = buf[buf.length - i] as number;
    if ((b & 0xc0) === 0x80) continue;
    const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
    return need > i ? buf.subarray(0, buf.length - i) : buf;
  }
  return buf;
}

export type BoundedStat =
  | {
      ok: true;
      bytes: Buffer;
      mtimeMs: number;
      nlink: number;
      ino: number;
      size: number;
      ctimeMs: number;
    }
  | { ok: false; reason: "symlink" | "not_regular" | "oversize" | "changed" | `open_error:${string}` };

const FILE_TYPE_MASK = 0o170000;

/**
 * One no-follow read of a regular file, capped at `limit`.
 * `size > limit` or a read that passes `limit` is `oversize` (no truncated success bytes).
 * A second fstat whose type, ino, size, mtime or ctime differs is `changed`.
 * `nlink !== 1` is still success; the caller decides what to do with it.
 */
export function readRegularFileBoundedStat(file: string, limit: number): BoundedStat {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const first = fs.fstatSync(fd);
    if (!first.isFile()) return { ok: false, reason: "not_regular" };
    const cap = limit + 1;
    const buf = Buffer.alloc(cap);
    let n = 0;
    while (n < cap) {
      const got = fs.readSync(fd, buf, n, cap - n, n);
      if (got === 0) break;
      n += got;
    }
    if (n > limit) return { ok: false, reason: "oversize" };
    const second = fs.fstatSync(fd);
    if (
      (first.mode & FILE_TYPE_MASK) !== (second.mode & FILE_TYPE_MASK) ||
      first.ino !== second.ino ||
      first.size !== second.size ||
      first.mtimeMs !== second.mtimeMs ||
      first.ctimeMs !== second.ctimeMs
    ) {
      return { ok: false, reason: "changed" };
    }
    return {
      ok: true,
      bytes: buf.subarray(0, n),
      mtimeMs: first.mtimeMs,
      nlink: first.nlink,
      ino: first.ino,
      size: first.size,
      ctimeMs: first.ctimeMs,
    };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? "unknown";
    if (code === "ELOOP") return { ok: false, reason: "symlink" };
    if (code === "EISDIR") return { ok: false, reason: "not_regular" };
    return { ok: false, reason: `open_error:${code}` };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* the caller still gets the reason from the open */
      }
    }
  }
}

export type CappedRead = { ok: true; buf: Buffer; size: number; truncated: boolean } | { ok: false; reason: string };

/**
 * Up to `limit` bytes of a regular file, opened without following a symlink and without blocking; reads at most `limit + 1` bytes.
 * `size` is the file's size from fstat. Never throws: a refusal says why, from the one open (`symlink`, `not_regular`, `open_error:<code>`).
 */
export function readRegularFileCappedNoFollow(file: string, limit: number): CappedRead {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: "not_regular" };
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
