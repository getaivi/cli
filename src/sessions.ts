// Develop sessions: which agent a draft comes from, so several agents (each
// in its own git worktree) share one paired phone without taking each
// other's screen. Every draft carries a session; by default it is named
// after the git worktree the template is in, so agents in different
// worktrees are kept apart without being told. The draft's `session` field carries the
// name.
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import hostPath, { basename, dirname, extname, resolve } from "node:path";

/** A session's name as the protocol carries it: lowercase letters, digits, `.`, `_` and `-`, at most 48. */
export const SESSION_NAME = /^[a-z0-9](?:[a-z0-9._-]{0,46}[a-z0-9])?$/;
/** The longest template display name sent with a session. */
export const MAX_TEMPLATE_NAME = 128;
/** Where drafts from an older aivi, which names no session, go. */
export const DEFAULT_SESSION = "default";

/** Who a draft comes from: the session, and the template it is drawing. */
export interface SessionTag {
  name: string;
  /** The template's display name, for the phone's list (`Pixel Pet`). */
  template?: string;
  /** The template file, by absolute path; stays on this computer (the server tells files apart by it). */
  file?: string;
}

/** Names Windows keeps for devices, whatever the extension. */
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/;

/**
 * `raw` as a short, safe label: accents dropped, lowercase, anything but a
 * letter, a digit, `.`, `_` or `-` turned into one `-`, at most 48
 * characters, starting and ending with a letter or a digit. The same on
 * every platform. Undefined when nothing is left.
 */
export function sessionLabel(raw: string): string | undefined {
  const label = raw.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-").replace(/^[._-]+|[._-]+$/g, "").slice(0, 48).replace(/[._-]+$/, "");
  if (!label) return undefined;
  return RESERVED.test(label) ? `${label}-session` : label;
}

/** The top level of the git worktree `dir` is in, or undefined outside git (or without git). */
export function gitTopLevel(dir: string): string | undefined {
  try {
    const out = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000, windowsHide: true,
    }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The session a command's drafts go in: `--session NAME`, else
 * `AIVI_SESSION`, else the basename of the git worktree the template is in
 * (`git rev-parse --show-toplevel`), else the template's folder name (the
 * current folder without a template). Each made a label (`sessionLabel`);
 * a flag or variable that leaves nothing is an error (`undefined` is
 * returned and the caller says so). Paths are taken apart the way this
 * platform's are (`path`, for tests: Windows paths on any platform); on
 * Windows git prints its top level with forward slashes (`D:/a/repo`).
 */
export function sessionName(options: {
  flag?: string; env?: string; file?: string; cwd?: string; topLevel?: (dir: string) => string | undefined; path?: typeof hostPath;
}): { name?: string; from: "flag" | "env" | "worktree" | "folder" } {
  if (options.flag !== undefined) return { name: sessionLabel(options.flag), from: "flag" };
  if (options.env !== undefined && options.env.trim() !== "") return { name: sessionLabel(options.env), from: "env" };
  const p = options.path ?? hostPath;
  const folder = options.file !== undefined ? p.dirname(p.resolve(options.file)) : p.resolve(options.cwd ?? ".");
  const top = (options.topLevel ?? gitTopLevel)(folder);
  if (top !== undefined) {
    const name = sessionLabel(p.basename(top));
    if (name) return { name, from: "worktree" };
  }
  return { name: sessionLabel(p.basename(folder)) ?? DEFAULT_SESSION, from: "folder" };
}

/**
 * The template's display name for the phone's list: the name `.aivi.json`
 * remembers for the file (`aivi pull` and `aivi push` write it), else the
 * file's name, its words capitalised (`sauna-heat.json` is "Sauna Heat").
 */
export function templateDisplayName(file: string): string {
  try {
    const path = resolve(dirname(file), ".aivi.json");
    // Only a plain, small file: a name is all that is read, and anything odd is no sidecar.
    const st = lstatSync(path);
    if (!st.isFile() || st.size > 1024 * 1024) throw new Error("not a sidecar");
    const sidecar = JSON.parse(readFileSync(path, "utf8")) as { templates?: Record<string, { name?: unknown }> };
    const name = sidecar?.templates?.[basename(file)]?.name;
    if (typeof name === "string" && name.trim()) return cleanName(name);
  } catch { /* no sidecar, or not one: the file's name */ }
  const stem = basename(file, extname(file)).replace(/[_\s-]+/g, " ").trim();
  return cleanName(stem.replace(/(^|\s)(\p{Ll})/gu, (_, space: string, letter: string) => space + letter.toUpperCase()) || basename(file));
}

/** A display name without control characters, at most `MAX_TEMPLATE_NAME` characters. */
export function cleanName(name: string): string {
  return [...name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ").trim()].slice(0, MAX_TEMPLATE_NAME).join("");
}

/** Whether `v` is a session tag the server takes from the control API. */
export function checkSessionTag(v: unknown): SessionTag | undefined {
  if (v === undefined) return undefined;
  const t = v as Record<string, unknown>;
  if (!t || typeof t !== "object" || Array.isArray(t) || typeof t.name !== "string" || !SESSION_NAME.test(t.name)) return undefined;
  const tag: SessionTag = { name: t.name };
  if (typeof t.template === "string" && t.template.trim() && [...t.template].length <= MAX_TEMPLATE_NAME) tag.template = cleanName(t.template);
  if (typeof t.file === "string" && t.file.length > 0 && t.file.length <= 4096) tag.file = t.file;
  return tag;
}
