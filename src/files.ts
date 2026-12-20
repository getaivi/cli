// File system helpers that do not trust what is already on disk: private
// directories are checked, not assumed; files are written to a fresh
// temporary name (O_EXCL, so no symlink is followed) and renamed over the
// destination (which replaces a symlink rather than writing through it).
import { chmodSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, linkSync, readFileSync, readlinkSync, realpathSync, statSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join, parse, resolve as resolvePath, sep } from "node:path";

export class UnsafePathError extends Error {}

const uid = () => (typeof process.getuid === "function" ? process.getuid() : undefined);

/** Who may own a path component: root or this user. Tests can narrow it to simulate another user's file. */
export type Trust = (owner: number, path: string) => boolean;
const defaultTrust: Trust = (owner) => owner === 0 || owner === uid();

/** How to fix an unsafe directory, for the error message. */
function fixHint(path: string, why: string): string {
  const quoted = `'${path.replaceAll("'", "'\\''")}'`;
  if (why.includes("writable")) return ` Fix: chmod go-w ${quoted} (or chmod +t ${quoted} for a shared folder), or use another directory, for example with AIVI_CONFIG_DIR or --png.`;
  return " Fix: use a directory you own, for example with AIVI_CONFIG_DIR or --png.";
}

/** Why a directory that exists (no symlink) is unsafe, or undefined. */
function unsafeDir(p: string, trust: Trust): string | undefined {
  const st = lstatSync(p);
  if (!st.isDirectory()) return "is not a directory";
  const sticky = (st.mode & 0o1000) !== 0;
  if (!trust(st.uid, p)) return "belongs to another user";
  if ((st.mode & 0o002) && !sticky) return "is writable by every user";
  // Any group-writable directory is refused: a group can always have other members.
  if ((st.mode & 0o020) && !sticky) return "is writable by its group";
  return undefined;
}

/**
 * Checks that no other user can replace `dir` or any directory on the way
 * to it, and returns its canonical path to use from then on.
 *
 * The path is walked component by component as given, from the root,
 * before anything is followed. Every directory must be owned by root or
 * this user and not writable by group or others, unless it has the sticky
 * bit (like /tmp). A symlink must itself be owned by
 * root or this user (its directory was checked one step earlier), and its
 * target is then walked the same way. So a link another user planted in
 * a shared directory is refused rather than resolved away. Not checked on
 * Windows. `dir` must exist.
 */
export function checkAncestry(dir: string, trust: Trust = defaultTrust): string {
  if (process.platform === "win32") return realpathSync(dir);
  return walk(resolvePath(dir), trust, 0);
}

function walk(absolute: string, trust: Trust, depth: number): string {
  if (depth > 32) throw new UnsafePathError(`${absolute}: too many symlinks`);
  const root = parse(absolute).root;
  let current = root;
  const rootWhy = unsafeDir(root, trust);
  if (rootWhy) throw new UnsafePathError(`${root} ${rootWhy}${fixHint(root, rootWhy)}`);
  for (const part of absolute.slice(root.length).split(sep).filter(Boolean)) {
    const next = join(current, part);
    const st = lstatSync(next);
    if (st.isSymbolicLink()) {
      if (!trust(st.uid, next)) throw new UnsafePathError(`${next} is a symlink that belongs to another user; refusing to follow it`);
      // Follow one level and check the target's own path the same way.
      const target = resolvePath(current, readlinkSync(next));
      current = walk(target, trust, depth + 1);
      continue;
    }
    const why = unsafeDir(next, trust);
    if (why) throw new UnsafePathError(`${next} ${why}, so another user could replace what is inside it.${fixHint(next, why)}`);
    current = next;
  }
  return current;
}

/**
 * Creates `dir` and missing parents, but only below a part of the path
 * that already passed checkAncestry, so nothing is ever created through a
 * symlink another user planted. Returns the canonical path.
 */
export function safeMkdir(dir: string, mode: number, trust: Trust = defaultTrust): string {
  const absolute = resolvePath(dir);
  if (process.platform === "win32") { mkdirSync(absolute, { recursive: true, mode }); return realpathSync(absolute); }
  let existing = absolute;
  const missing: string[] = [];
  for (;;) {
    try { lstatSync(existing); break; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      missing.unshift(basename(existing));
      existing = dirname(existing);
    }
  }
  let current = checkAncestry(existing, trust);
  for (const part of missing) {
    current = join(current, part);
    try { mkdirSync(current, { mode }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  }
  return checkAncestry(current, trust);
}

/**
 * Creates `dir` (mode 0700) or checks the existing one: a real directory,
 * not a symlink, owned by this user, closed to others, under directories
 * no other user can change (checkAncestry). A directory of ours with
 * looser permissions is tightened; anything else is refused. Returns the
 * real path.
 */
export function ensurePrivateDir(dir: string): string {
  if (process.platform === "win32") { mkdirSync(dir, { recursive: true, mode: 0o700 }); return dir; }
  // The parents through a checked path; the directory itself is checked (and tightened) below.
  safeMkdir(dirname(resolvePath(dir)), 0o700);
  try { mkdirSync(dir, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  const check = () => lstatSync(dir);
  let st = check();
  if (st.isSymbolicLink() || !st.isDirectory()) throw new UnsafePathError(`${dir} is not a directory (a symlink is not accepted)`);
  if (st.uid !== uid()) throw new UnsafePathError(`${dir} belongs to another user; set AIVI_CONFIG_DIR to a directory of your own`);
  if ((st.mode & 0o077) !== 0) {
    chmodSync(dir, 0o700);
    st = check();
    if ((st.mode & 0o077) !== 0) throw new UnsafePathError(`${dir} is open to other users and could not be made private`);
  }
  return checkAncestry(dir);
}

/** Reads a file that must be a regular file of ours, mode 0600 or stricter, without following a symlink. */
export function readPrivateFile(path: string): Buffer | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    if (code === "ELOOP") throw new UnsafePathError(`${path} is a symlink; remove it`);
    throw e;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new UnsafePathError(`${path} is not a regular file`);
    if (process.platform !== "win32" && (st.uid !== uid() || (st.mode & 0o077) !== 0))
      throw new UnsafePathError(`${path} is readable by others or not yours; remove it and pair again`);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * `name` in `folder`, with the folder exactly as it was typed: `shots/` and
 * `shots` both give `shots/<name>`, `.` gives `./<name>`. A path said this
 * way opens from where aivi was run, as the folder did. On Windows the
 * separator is the one the folder uses (a backslash when it has none).
 */
export function inFolder(folder: string, name: string): string {
  const windows = process.platform === "win32";
  if (folder.endsWith("/") || (windows && folder.endsWith("\\"))) return folder + name;
  return `${folder}${windows && !folder.includes("/") ? "\\" : "/"}${name}`;
}

/** Writes `data` to `dest` through an exclusive temporary file in the same directory, then renames it into place. */
export function writeFileAtomic(dest: string, data: Uint8Array | string, mode: number): void {
  const tmp = join(dirname(dest), `.${basename(dest)}.${randomBytes(8).toString("hex")}.tmp`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), mode);
  try {
    const bytes = typeof data === "string" ? Buffer.from(data) : data;
    for (let off = 0; off < bytes.length;) off += writeSync(fd, bytes, off);
    fsyncSync(fd);
    closeSync(fd);
    renameSync(tmp, dest);
  } catch (e) {
    try { closeSync(fd); } catch { /* already closed */ }
    try { unlinkSync(tmp); } catch { /* gone */ }
    throw e;
  }
}

export class LockBusyError extends Error {}

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Creates `path` holding `content`, atomically: it appears complete or not at all. False if it exists. */
export function publish(path: string, content: string): boolean {
  const tmp = join(dirname(path), `.${basename(path)}.${randomBytes(8).toString("hex")}.tmp`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(tmp, path); // fails with EEXIST if someone holds it; never replaces
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  } finally {
    unlinkSync(tmp);
  }
}

const read = (path: string) => { try { return readFileSync(path, "utf8"); } catch { return undefined; } };

/**
 * One attempt at an exclusive lock file holding "<pid> <random token>",
 * published atomically (written to a temporary file, then hard-linked
 * into place), so nobody ever sees it empty. Never waits: returns a
 * release function, or undefined while a live process holds the lock.
 *
 * A lock whose process is gone is reclaimed under a second lock
 * (`<path>.reclaim`), and only if it still holds what was read, so two
 * callers can never both reclaim it, nor remove a fresh lock taken in
 * between. A reclaim lock older than 10 s is itself considered abandoned.
 */
export function tryLock(path: string): (() => void) | undefined {
  const token = `${process.pid} ${randomBytes(8).toString("hex")}`;
  const reclaim = `${path}.reclaim`;
  // Twice at most: once more after the lock was released or reclaimed.
  for (let attempt = 0; attempt < 3; attempt++) {
    if (publish(path, token)) {
      return () => { if (read(path) === token) try { unlinkSync(path); } catch { /* gone */ } };
    }
    const holder = read(path);
    if (holder === undefined) continue; // released meanwhile
    if (alive(Number(holder.split(" ")[0]))) return undefined;
    if (publish(reclaim, token)) {
      try {
        if (read(path) === holder) unlinkSync(path); // still the dead holder's: remove it
      } finally {
        if (read(reclaim) === token) unlinkSync(reclaim);
      }
      continue;
    }
    try { if (Date.now() - statSync(reclaim).mtimeMs > 10_000) unlinkSync(reclaim); } catch { /* released meanwhile */ }
    return undefined;
  }
  return undefined;
}

/**
 * `tryLock`, tried every 25 ms. Resolves with a release function; throws
 * LockBusyError after `waitMs` if a live process holds the lock.
 */
export async function acquireLock(path: string, waitMs = 5000): Promise<() => void> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const release = tryLock(path);
    if (release) return release;
    const holder = read(path);
    if (holder !== undefined && Date.now() > deadline) throw new LockBusyError(`another aivi (pid ${holder.split(" ")[0]}) is starting a preview server`);
    await new Promise((r) => setTimeout(r, 25));
  }
}
