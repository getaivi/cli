// Notices: one message from Aivi to everyone using the CLI, such as a new
// way to use Aivi. The server holds at most one (`GET /cli/notice`, set in
// its environment); the CLI asks for it at most once a day and keeps the
// answer in notice.json in the config directory.
//
// A notice never slows or fails a command. The daily check runs in a
// detached process of its own (notice-check.ts), so a command neither
// waits for the request nor cuts it short by exiting; what it fetched is
// used from the next command on. Every error here is ignored.
//
// Every change to notice.json is a read, merge and write under
// notice.lock (files.ts `tryLock`, the lock `aivi serve` starts under),
// taken without waiting: a command that finds it held skips what it
// wanted to do (start a check, mark a notice shown) and leaves it to a
// later command. A lock left by a process that is gone is taken over.
//
// People see a notice once, on stderr after the command's own output.
// With --json, every answer (the object with `status`) carries it as
// `notice` for as long as it is current, so an agent sees it on every
// run until it changes. AIVI_NO_NOTICE=1, DO_NOT_TRACK=1 (the common
// opt-out of tools that call home) or CI being set turns all of it off: no
// request, no notice.
import { spawn } from "node:child_process";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { configDir, privateConfigDir } from "./config.ts";
import { readPrivateFile, tryLock, writeFileAtomic } from "./files.ts";
import { apiUrl } from "./api.ts";
import { VERSION } from "./server.ts";
import { safe } from "./text.ts";

export interface Notice { id: string; message: string; url: string | null }

/**
 * notice.json: the API and CLI version it is for, when the last check
 * started, what it found, and the ids already shown to the person.
 */
export interface NoticeCache { version: 2; api: string; cli: string; checkedAt: number; notice: Notice | null; shown: string[] }

export const NOTICE_FILE = "notice.json";
export const LOCK_FILE = "notice.lock";
export const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
export const CHECK_TIMEOUT_MS = 5_000;
// What a notice may be is the backend's call (GET /cli/notice); the CLI
// prints the one it gets. It only checks what it needs to: an id to
// remember it by, a message, and a link that is https or none. The text
// is made safe to print (text.ts `safe`), and the answer is at most
// MAX_ANSWER_BYTES. Lengths are in Unicode code points.
export const NOTICE_ID_MAX = 200;
const MAX_ANSWER_BYTES = 16 * 1024;
const SHOWN_KEPT = 20;
// Next to this file, in its language: notice-check.ts in a checkout, notice-check.js in the package (dist/).
const CHECKER = fileURLToPath(new URL(`./notice-check${extname(fileURLToPath(import.meta.url))}`, import.meta.url));

/** AIVI_NO_NOTICE or DO_NOT_TRACK (any value but empty, 0 or false), or CI set the way CI services set it. */
export function noticesOff(env: NodeJS.ProcessEnv = process.env): boolean {
  const on = (v: string | undefined) => !!v && v !== "0" && v.toLowerCase() !== "false";
  return on(env.AIVI_NO_NOTICE) || on(env.DO_NOT_TRACK) || on(env.CI);
}

/** The length of `text` in code points (an emoji is one; `.length` counts it as two). */
export function codePoints(text: string): number {
  let n = 0;
  for (const _ of text) n++;
  return n;
}

/** `value` as a notice, or undefined when it has no id, no message, or a link that is not https. */
export function parseNotice(value: unknown): Notice | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { id, message, url } = value as Record<string, unknown>;
  if (typeof id !== "string" || id.length === 0 || codePoints(id) > NOTICE_ID_MAX) return undefined;
  if (typeof message !== "string" || message.trim().length === 0) return undefined;
  if (url !== null && url !== undefined) {
    if (typeof url !== "string") return undefined;
    try { if (new URL(url).protocol !== "https:") return undefined; } catch { return undefined; }
  }
  return { id, message, url: typeof url === "string" ? url : null };
}

function parseCache(value: unknown): NoticeCache | undefined {
  if (!value || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  if (v.version !== 2 || typeof v.api !== "string" || typeof v.cli !== "string" || typeof v.checkedAt !== "number" || !Number.isFinite(v.checkedAt)) return undefined;
  const shown = Array.isArray(v.shown) ? v.shown.filter((s): s is string => typeof s === "string").slice(-SHOWN_KEPT) : [];
  return { version: 2, api: v.api, cli: v.cli, checkedAt: v.checkedAt, notice: parseNotice(v.notice) ?? null, shown };
}

/** The saved state; undefined when there is none or it can't be read. Never creates the config directory. */
export function readCache(dir = configDir()): NoticeCache | undefined {
  try {
    const raw = readPrivateFile(join(dir, NOTICE_FILE));
    return raw ? parseCache(JSON.parse(raw.toString("utf8"))) : undefined;
  } catch {
    return undefined;
  }
}

function writeCache(cache: NoticeCache, dir: string): void {
  writeFileAtomic(join(dir, NOTICE_FILE), JSON.stringify(cache, null, 2) + "\n", 0o600);
}

/**
 * Runs `fn` holding notice.lock in the (private) config directory, or
 * returns undefined at once when a live process holds it.
 */
export function withNoticeLock<T>(fn: (dir: string) => T, dir = configDir()): T | undefined {
  const real = privateConfigDir(dir);
  const release = tryLock(join(real, LOCK_FILE));
  if (!release) return undefined;
  try {
    return fn(real);
  } finally {
    release();
  }
}

/** The saved state if it is for this API and this CLI version: anything else is as if there were none. */
function cacheFor(cache: NoticeCache | undefined, api: string): NoticeCache | undefined {
  return cache && cache.api === api && cache.cli === VERSION ? cache : undefined;
}

/** The notice to show now: the saved one, if this CLI version fetched it from `api`. */
export function currentNotice(cache: NoticeCache | undefined, api: string): Notice | null {
  return cacheFor(cache, api)?.notice ?? null;
}

/** Whether the daily check is due: never checked, a day past, another API or CLI version, or the clock went back. */
export function checkDue(cache: NoticeCache | undefined, api: string, now = Date.now()): boolean {
  const c = cacheFor(cache, api);
  if (!c) return true;
  return !(c.checkedAt <= now && now - c.checkedAt < CHECK_EVERY_MS);
}

let current: Notice | null = null;

/**
 * Run as a command starts: reads the saved notice and, when the daily
 * check is due, claims it under the lock (so commands running at the same
 * time start one between them) and starts it in the background. Returns
 * the notice to show, which `withNotice` adds to --json answers from now
 * on.
 */
export function startNotices(env: NodeJS.ProcessEnv = process.env): Notice | null {
  current = null;
  if (noticesOff(env)) return null;
  try {
    const api = apiUrl();
    const cache = readCache();
    current = currentNotice(cache, api);
    if (!checkDue(cache, api)) return current;
    const claimed = withNoticeLock((dir) => {
      const now = readCache(dir);
      if (!checkDue(now, api)) return false;
      // Another API or CLI version: its notice and its check don't count here. The ids shown stay shown.
      const kept = cacheFor(now, api);
      writeCache({ version: 2, api, cli: VERSION, checkedAt: Date.now(), notice: kept?.notice ?? null, shown: now?.shown ?? [] }, dir);
      return true;
    });
    if (claimed) {
      const child = spawn(process.execPath, [CHECKER], { detached: true, stdio: "ignore", windowsHide: true, env });
      child.on("error", () => {});
      child.unref();
    }
  } catch {
    // A notice is never worth a failed command.
  }
  return current;
}

/** `answer` with the current notice as `notice`, when it is a --json answer (an object with `status`) and there is one. */
export function withNotice<T>(answer: T): T {
  if (!current || !answer || typeof answer !== "object" || Array.isArray(answer) || !("status" in answer)) return answer;
  return { ...answer, notice: current };
}

/** What a person sees, on stderr: the message and its link. */
export function noticeText(notice: Notice): string {
  return `\nAivi: ${safe(notice.message)}${notice.url ? `\n  ${safe(notice.url)}` : ""}`;
}

/**
 * Run as a command ends, without --json: prints the current notice the
 * first time, then remembers it was shown. With the lock held elsewhere,
 * it waits for a later command.
 */
export function announceNotice(write: (text: string) => void): void {
  try {
    const notice = current;
    if (!notice) return;
    const show = withNoticeLock((dir) => {
      const cache = readCache(dir);
      if (!cache || cache.shown.includes(notice.id)) return false;
      // Remembered first: a notice that can't be remembered is not shown on every run.
      writeCache({ ...cache, shown: [...cache.shown, notice.id].slice(-SHOWN_KEPT) }, dir);
      return true;
    });
    if (show) write(noticeText(notice));
  } catch {
    // Ignored, like every notice error.
  }
}

/** The daily check itself (notice-check.ts): asks the API and saves the answer. Throws on any failure; the caller ignores it. */
export async function checkNotice(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (noticesOff(env)) return;
  const api = apiUrl();
  // No token: the notice is the same for everyone, and a token is only ever sent where it is needed.
  const res = await fetch(`${api}/cli/notice?version=${encodeURIComponent(VERSION)}`, {
    headers: { accept: "application/json", "user-agent": `aivi-cli/${VERSION}` },
    redirect: "error",
    signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
  });
  if (!res.ok || !res.body) throw new Error(`answered ${res.status}`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_ANSWER_BYTES) throw new Error("answer too large");
    chunks.push(chunk);
  }
  const data = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { notice?: unknown };
  if (!data || typeof data !== "object" || !("notice" in data)) throw new Error("not a notice answer");
  // A notice this CLI can't read is kept out, like no notice at all.
  const notice = data.notice === null ? null : parseNotice(data.notice) ?? null;
  // The lock is held for milliseconds; this process has time to wait for it.
  for (let tries = 0; tries < 40; tries++) {
    const saved = withNoticeLock((dir) => {
      const cache = readCache(dir);
      writeCache({ version: 2, api, cli: VERSION, checkedAt: cacheFor(cache, api)?.checkedAt ?? Date.now(), notice, shown: cache?.shown ?? [] }, dir);
      return true;
    });
    if (saved) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("notice.lock stayed held");
}
