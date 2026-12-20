// The commands that talk to the template API:
//
//   aivi login, logout, whoami   the API token
//   aivi validate        check a template file, issues as file:line:column
//   aivi push            save the file as a new draft version
//   aivi release         release a saved version
//   aivi pull            a saved version back into a file
//   aivi link            link a file to a template
//   aivi template list   your templates (with --owner others or any, the ones you got)
//   aivi template view   a template and its versions
//   aivi template edit   a template's name, subtitle, description and category
//   aivi categories      the categories a template can be filed under
//   aivi docs            the language reference (fetched from the docs site)
//
// Every command takes --json. Only `login` asks a question, and only
// when no token was given and a terminal is attached.
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import type { ParseArgsConfig } from "node:util";
import { FlagError, closestValue, joinNegativeAt, nextAfter, parseFlags, withFix } from "./args.ts";
import { ApiClient, ApiError, DEFAULT_API, checkApiUrl, deleteCredentials, isToken, messageFor, planError, saveCredentials, session } from "./api.ts";
import { status, templateCall, type Status } from "./control.ts";
import { COMMAND, nextFor, quoteArg, run, suggest } from "./commands.ts";
import { fileNameFor, isVersionSpec, pickVersion, pool, shortTime, table, valuesPathFor, versionsOf, withBreaking, type VersionInfo } from "./library.ts";
import { PreviewError, type PhoneInfo, type TemplateAnswer, type TemplateRequest } from "./server.ts";
import { SourceMap, type Position } from "./source.ts";
import { UnsafePathError, writeFileAtomic } from "./files.ts";
import { ConfigDirError, controlEndpoint } from "./config.ts";
import { safe } from "./text.ts";
import { exitFor } from "./exit.ts";
import { DocsError, cacheDir, datasheet, docsIndex, docsTopic, docsUrl, referenceUrl, topicsUrl } from "./docs.ts";
import { withNotice } from "./notice.ts";
import { phoneAivi, timeLeft, withoutAsking, type PhoneSays } from "./phone.ts";
import { defaultValues, scenarioDraft } from "./defaults.ts";
import { parseAt } from "./protocol.ts";
import { stressSample, type StressResult } from "./stress.ts";
import { SampleError, hasAssetFile, largeAssets, readSample, sampleFiles, scenarioReferences, sha256Hex, type SampleFile, type SampleMap } from "./samples.ts";

/** The largest template the template language allows, in bytes. One more byte is read so the API can say it is too large. */
export const TEMPLATE_BYTES = 131_072;
export const SIDECAR = ".aivi.json";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// How often a check the server could not run is tried, and the longest wait between tries.
const CHECK_ATTEMPTS = 3;
const MAX_RETRY_WAIT_S = 30;

/** A refusal with a stable `code` (for --json); its exit code follows from the code (exit.ts). */
class CommandError extends Error {
  readonly code: string;
  /** Print the command's usage after the message (a mistyped command line, not a state problem). */
  readonly showUsage: boolean;
  /** The command to run next, for --json (`error.next`). */
  readonly next?: string;
  /** More for --json: candidates, paths and so on. */
  readonly details?: Record<string, unknown>;
  /** An exit code other than the code's own (`validate --values` against a server without checks: 2). */
  private readonly exitCode?: number;
  constructor(code: string, message: string, extra: { showUsage?: boolean; next?: string; details?: Record<string, unknown>; exit?: number } = {}) {
    super(message);
    this.code = code;
    this.showUsage = extra.showUsage ?? false;
    this.next = extra.next;
    this.details = extra.details;
    this.exitCode = extra.exit;
  }

  get exit(): number {
    return this.exitCode ?? exitFor(this.code);
  }
}

// The step that usually gets past an error, when the error itself names none.

/** A command line that doesn't parse. */
const usage = (message: string) => new CommandError("usage", message, { showUsage: true });
/** A file that can't be read, or isn't what the command needs. */
const input = (message: string) => new CommandError("usage", message);
/** A file `save` or `release` doesn't know the template of. */
const notLinked = (message: string) => new CommandError("not_linked", message);

let json = false;
const out = (line: string) => process.stdout.write(line + "\n");
const err = (line: string) => process.stderr.write(line + "\n");
const emit = (obj: unknown) => out(JSON.stringify(withNotice(obj)));
/** With --json, a long wait says so as one JSON line on stderr; stdout keeps its one object. */
const progress = (event: Record<string, unknown>) => { if (json) err(JSON.stringify(event)); };

/** The command's arguments: a mistyped flag is a usage error with the closest flag of that command (args.ts). */
function parse(args: string[], options: ParseArgsConfig["options"]) {
  const command = current?.command ?? "";
  try {
    const parsed = parseFlags(command, args, { json: { type: "boolean" }, ...options }, true, TAKES_AS.has(command) ? ["as"] : []);
    json = !!parsed.values.json;
    return { values: parsed.values as Record<string, string | boolean | undefined>, positionals: parsed.positionals };
  } catch (e) {
    if (e instanceof FlagError) throw new CommandError("usage", e.message, { showUsage: true, next: e.next });
    throw e;
  }
}

/**
 * A value of `--flag` that is none of `allowed`: a usage error with the
 * closest one and, for a command that reads, the line as run with it as
 * `next` (else its help).
 */
function notOneOf(flag: string, value: string, allowed: readonly string[]): CommandError {
  const takes = allowed.length > 1 ? `${allowed.slice(0, -1).join(", ")} or ${allowed.at(-1)}` : allowed[0];
  const good = closestValue(value, allowed);
  const next = good !== undefined && current ? nextAfter(current.command, withFix(current.args, { flag, bad: value, good })) : undefined;
  return new CommandError("usage", `--${flag} takes ${takes}, not "${safe(value)}"${good === undefined ? "" : `; did you mean ${good}?`}`, { showUsage: true, ...(next ? { next } : {}) });
}

/** How long push and release wait for the person on the phone by default, in seconds. Short, so an agent never blocks long. */
export const PHONE_WAIT_S = 60;
/** What a timeout suggests instead. */
const LONGER_WAIT_S = 300;

/**
 * `--wait` given to push or release: one that finds another save or release
 * under way on the phone (one at a time, a person confirms each) waits for
 * its turn within that time, instead of being refused `busy`.
 */
let waitsForTurn = false;

/** `--wait SEC` of push and release: how long the person has to answer on the phone. */
function waitFor(value: string | boolean | undefined): number {
  if (value === undefined) return PHONE_WAIT_S * 1000;
  const n = Number(value);
  if (typeof value !== "string" || !Number.isFinite(n) || n <= 0) throw usage("--wait takes a number of seconds");
  return Math.round(n * 1000);
}

/** The same command line with a longer --wait: what to run when nobody answered in time. */
function withLongerWait(command: "push" | "release", args: string[]): string {
  return again(command, args, { "--wait": true }, ["--wait", String(LONGER_WAIT_S)]);
}

/**
 * `aivi <command>` run again with its arguments changed, as one line: the
 * flags in `drop` left out (with their value when the flag takes one, and
 * also as `--flag=value`), `--json` left out, and `add` put in. A `--`
 * ends the flags: what follows is kept exactly, and `add` goes before it,
 * so the new flags stay flags. `--via` for the transport used is added
 * when the line doesn't name one (`carryVia`).
 */
export function again(command: string, args: string[], drop: Record<string, boolean>, add: string[], via = usedVia): string {
  const end = args.indexOf("--");
  const flags = end < 0 ? args : args.slice(0, end);
  const after = end < 0 ? [] : args.slice(end);
  const kept: string[] = [];
  for (let k = 0; k < flags.length; k++) {
    const arg = flags[k]!;
    const name = arg.split("=")[0]!;
    if (arg === "--json") continue;
    // Own keys only: `in` would also match `constructor` or `__proto__` and drop a positional.
    if (Object.hasOwn(drop, name)) {
      if (drop[name] && !arg.includes("=")) k++;
      continue;
    }
    kept.push(arg);
  }
  const named = [...kept, ...add].some((a) => a === "--via" || a.startsWith("--via="));
  const transport = !named && via ? ["--via", via] : [];
  const acting = asAivi && TAKES_AS.has(command) && ![...kept, ...add].some((a) => a === "--as" || a.startsWith("--as=")) ? ["--as", "aivi"] : [];
  return [`aivi ${command}`, ...[...kept, ...add, ...transport, ...acting, ...after].map((a) => quoteArg(a))].join(" ");
}

function onePositional(positionals: string[], what: string): string {
  if (positionals.length !== 1) throw usage(`name one ${what}`);
  return positionals[0]!;
}

/** The file as bytes, never more than one byte past the limit. */
export function readTemplate(path: string): Buffer {
  let fd: number;
  try { fd = openSync(path, "r"); } catch (e) { throw input(`cannot read ${path}: ${(e as Error).message}`); }
  try {
    const buf = Buffer.alloc(TEMPLATE_BYTES + 1);
    let size = 0;
    while (size < buf.length) {
      const n = readSync(fd, buf, size, buf.length - size, null);
      if (n === 0) break;
      size += n;
    }
    return buf.subarray(0, size);
  } catch (e) {
    throw input(`cannot read ${path}: ${(e as Error).message}`);
  } finally {
    closeSync(fd);
  }
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

// The sidecar ----------------------------------------------------------------
//
// `.aivi.json` next to the template files remembers which template each
// file saves to, per API, and what was saved last. It holds ids, no
// secrets; add it to .gitignore when collaborators use their own
// accounts.

/**
 * `hash` is the saved version's (its bytes as stored). A save through the
 * phone stores the template with its sample pictures' URLs in place of the
 * references, so `source_hash` is the file's as it was pushed, `pictures`
 * each referenced picture file's SHA-256 then and `media` the URL each was
 * saved as: what "changed since it was saved" compares with.
 */
export interface Link {
  template_id: string; api: string; version_id?: string; hash?: string; saved_at?: string;
  source_hash?: string; pictures?: Record<string, string>; media?: Record<string, string>;
}
interface Sidecar { version: 1; templates: Record<string, Link>; [other: string]: unknown }

const sidecarPath = (file: string) => join(dirname(resolve(file)), SIDECAR);
// A sidecar holds a few hundred bytes per file; anything near this is not one.
const SIDECAR_BYTES = 1024 * 1024;

/**
 * A regular file's text, at most `limit` bytes. It comes from a checkout
 * that may not be the user's own, so it is opened without following a
 * symlink (no /dev/zero), without blocking (no FIFO), and checked through
 * the descriptor before anything is read.
 */
export function readSmallFile(path: string, limit: number): string {
  // Where open can't refuse a symlink itself (Windows has no O_NOFOLLOW), look first, and refuse it the same way.
  if (constants.O_NOFOLLOW === undefined) refuseSymlink(path);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw input(`${path} is not a regular file`);
    if (st.size > limit) throw input(`${path} is larger than ${limit} bytes; it is not an aivi sidecar`);
    const buf = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < buf.length) {
      const n = readSync(fd, buf, size, buf.length - size, null);
      if (n === 0) break;
      size += n;
    }
    if (size > limit) throw input(`${path} is larger than ${limit} bytes; it is not an aivi sidecar`);
    return buf.subarray(0, size).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** Throws what an O_NOFOLLOW open of a symlink throws (ELOOP); a missing path is left to the open. */
export function refuseSymlink(path: string): void {
  let link = false;
  try { link = lstatSync(path).isSymbolicLink(); } catch { return; }
  if (link) throw Object.assign(new Error(`ELOOP: too many symbolic links encountered, open '${path}'`), { code: "ELOOP", errno: -62, syscall: "open", path });
}

function readSidecar(file: string): Sidecar {
  const path = sidecarPath(file);
  let text: string;
  try { text = readSmallFile(path, SIDECAR_BYTES); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, templates: {} };
    if ((e as NodeJS.ErrnoException).code === "ELOOP") throw input(`${path} is a symlink; ${SIDECAR} must be a plain file`);
    throw input(`cannot read ${path}: ${(e as Error).message}`);
  }
  try {
    const data = JSON.parse(text) as Sidecar;
    if (data && typeof data === "object" && !Array.isArray(data)) {
      const templates = data.templates && typeof data.templates === "object" && !Array.isArray(data.templates) ? data.templates : {};
      return { ...data, version: 1, templates };
    }
  } catch { /* below */ }
  throw input(`${path} is not valid JSON; fix it or delete it (it only remembers which template each file saves to)`);
}

/** The template `file` saves to on `api`, if the sidecar knows it. */
export function linkOf(file: string, api: string): { link?: Link; elsewhere?: Link } {
  const entry = readSidecar(file).templates[basename(file)];
  if (!entry || typeof entry.template_id !== "string" || !UUID.test(entry.template_id)) return {};
  return entry.api === api ? { link: entry } : { elsewhere: entry };
}

/**
 * The sidecar is never a template file: a template written there would be
 * overwritten by the links, or replace them. Also refused through a
 * symlink to it.
 */
function refuseSidecar(file: string): void {
  const names = [basename(resolve(file))];
  try { names.push(basename(realpathSync(file))); } catch { /* not there yet */ }
  if (names.some((n) => n.toLowerCase() === SIDECAR))
    throw input(`${file} is ${SIDECAR}, where aivi keeps which template each file saves to; name a template file`);
}

/**
 * Forgets what `file` saves to, on any API; the removed link, if there was one.
 * `sidecar` is the sidecar as read before (`readSidecar`), when the caller
 * checked it before writing anything else.
 */
function removeLink(file: string, sidecar: Sidecar = readSidecar(file)): Link | undefined {
  const before = sidecar.templates[basename(file)];
  if (!before) return undefined;
  delete sidecar.templates[basename(file)];
  writeFileAtomic(sidecarPath(file), JSON.stringify(sidecar, null, 2) + "\n", 0o644);
  return before;
}

function writeLink(file: string, link: Link, sidecar: Sidecar = readSidecar(file)): string {
  sidecar.templates[basename(file)] = link;
  const path = sidecarPath(file);
  writeFileAtomic(path, JSON.stringify(sidecar, null, 2) + "\n", 0o644);
  return path;
}

// Issues ------------------------------------------------------------------------

interface Issue { code?: unknown; pointer?: unknown; offset?: unknown; message?: unknown; suggestion?: unknown }
type Located = Issue & { line: number | null; column: number | null; file?: string | null };

/**
 * Where an issue is in the file. A JSON-level error comes with pointer "",
 * so the local scan finds the place instead.
 */
export function locateIssue(map: SourceMap, issue: Issue): Position | undefined {
  const pointer = typeof issue.pointer === "string" ? issue.pointer : undefined;
  if (pointer === "" && typeof issue.code === "string") {
    if (issue.code === "json.duplicate_key" && map.duplicates[0]) return map.duplicates[0].position;
    if (issue.code === "json.invalid" && map.syntaxError) return map.syntaxError.position;
    if (issue.code === "json.depth" && map.tooDeep) return map.tooDeep;
    if (issue.code === "json.too_large") return undefined;
  }
  if (pointer === undefined) return undefined;
  return map.locate(pointer, typeof issue.offset === "number" ? issue.offset : null);
}

// Each lookup is cheap, but an offset walks its string: past this many issues, the rest get no position.
const MAX_LOCATED = 1000;

function locateAll(map: SourceMap, issues: unknown): Located[] {
  return (Array.isArray(issues) ? issues : []).map((raw, k) => {
    const issue = (raw && typeof raw === "object" ? raw : { message: raw }) as Issue;
    const at = k < MAX_LOCATED ? locateIssue(map, issue) : undefined;
    return { ...issue, line: at?.line ?? null, column: at?.column ?? null };
  });
}

const MAX_SNIPPET = 200;

/** Issues as file:line:column with the line and a caret; diagnostics, so on stderr. */
function printIssues(file: string, map: SourceMap, issues: Located[], label: "error" | "warning"): void {
  for (const issue of issues) printIssue(file, map.text, issue, label);
}

/** One issue as file:line:column, with the line of `text` it is on and a caret under the column. */
/** The widget families, as `aivi docs families` lists them. */
export const WIDGET_FAMILIES = [
  "system_small", "system_medium", "system_large", "system_extra_large", "system_extra_large_portrait",
  "accessory_circular", "accessory_rectangular", "accessory_inline", "accessory_corner",
] as const;

/**
 * The widget families a template with widgets leaves out: people can add a
 * widget only in the sizes it declares, so `render` and `validate` name the
 * rest. Empty for a template that declares none (a Live Activity alone), or
 * that isn't JSON. Exported for tests.
 */
export function undeclaredFamilies(template: unknown): string[] {
  const families = template && typeof template === "object" ? (template as { families?: unknown }).families : undefined;
  if (!Array.isArray(families) || !families.some((f) => (WIDGET_FAMILIES as readonly unknown[]).includes(f))) return [];
  return WIDGET_FAMILIES.filter((f) => !families.includes(f));
}

/** The note `render` and `validate` print under a template that leaves sizes out. */
export const undeclaredNote = (families: string[]) =>
  `note: not declared: ${families.join(", ")}. People can add the widget only in the sizes it declares; give each size that reads well its own layout (\`aivi docs families\`)`;

export function printIssue(file: string, text: string, issue: Located, label: "error" | "warning"): void {
  const where = issue.line !== null ? `:${issue.line}:${issue.column}` : "";
  const pointer = typeof issue.pointer === "string" && issue.pointer !== "" ? `, at ${safe(issue.pointer)}` : "";
  err(`${safe(file)}${where}: ${label}: ${safe(issue.message ?? issue.code)} (${safe(issue.code)}${pointer})`);
  const source = issue.line !== null ? text.split(/\r\n|\r|\n/)[issue.line - 1] : undefined;
  if (source !== undefined && source.length <= MAX_SNIPPET && issue.column !== null) {
    // The caret lines up under the column: tabs stay tabs, everything else becomes a space.
    const before = [...source].slice(0, issue.column - 1).map((c) => (c === "\t" ? "\t" : " ")).join("");
    err(`    ${safe(source)}`);
    err(`    ${before}^`);
  }
  if (typeof issue.suggestion === "string") err(`    did you mean: ${safe(issue.suggestion)}`);
}

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

// Errors -----------------------------------------------------------------------------

function printError(e: CommandError | ApiError, extra: Record<string, unknown> = {}): void {
  if (json) {
    const body = e instanceof ApiError && e.body ? Object.fromEntries(Object.entries(e.body).filter(([k]) => k !== "detail" && k !== "code")) : {};
    const http = e instanceof ApiError && e.status !== undefined ? { http_status: e.status } : {};
    const retry = e instanceof ApiError && e.retryAfter !== undefined ? { retry_after: e.retryAfter } : {};
    const details = e instanceof CommandError ? e.details ?? {} : {};
    const given = (e instanceof CommandError ? e.next : undefined) ?? nextFor(e.code);
    const next = given === undefined ? undefined : carryVia(given);
    emit({ status: "error", error: { code: e.code, message: e.message, ...http, ...retry, ...body, ...details, ...extra, ...(next ? { next } : {}) } });
  } else {
    err(safe(e.message));
  }
}

/** Runs a call the server may answer with `checker_unavailable`, trying again after its Retry-After. */
async function checked<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (e) {
      if (!(e instanceof ApiError) || e.code !== "checker_unavailable" || attempt >= CHECK_ATTEMPTS) throw e;
      const wait = Math.min(e.retryAfter ?? 5, MAX_RETRY_WAIT_S);
      if (!json) err(`the server can't check templates right now; trying again in ${wait} s`);
      progress({ event: "retrying", code: e.code, in_s: wait, attempt: attempt + 1, of: CHECK_ATTEMPTS });
      await new Promise((r) => setTimeout(r, wait * 1000));
    }
  }
}

function client(): ApiClient {
  const s = session();
  return new ApiClient(s.api, s.token, asAivi ? "aivi" : undefined);
}

// --as aivi ---------------------------------------------------------------------------
//
// A member of Aivi acts for Aivi, the account that owns the "By Aivi"
// templates, only when the command line says so: `--as aivi` (and
// `aivi template list --owner aivi`). Every API call then carries
// `X-Aivi-As: aivi`. Always through the token: the phone acts as its
// signed-in person only. Every command it suggests next says
// `--as aivi` too, so a suggestion never changes the member's own
// templates instead.

let asAivi = false;
/** The commands that take `--as aivi`. */
const TAKES_AS = new Set(["push", "release", "pull", "link", "template list", "template view", "template edit"]);

/**
 * `args` without `--as aivi` (and, for `template list`, `--owner aivi`), which sets `asAivi`.
 * `always`: a command that only ever acts for Aivi (`runCommand`), so `asAivi` is set either way.
 */
export function takeAs(command: string, args: string[], always = false): string[] {
  asAivi = false;
  asAiviChecked = false;
  const rest: string[] = [];
  const end = args.indexOf("--");
  for (let k = 0; k < args.length; k++) {
    const arg = args[k]!;
    if (end >= 0 && k >= end) { rest.push(arg); continue; }
    const owner = command === "template list" && (arg === "--owner" || arg.startsWith("--owner="));
    if (arg !== "--as" && !arg.startsWith("--as=") && !owner) { rest.push(arg); continue; }
    const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args[++k];
    if (owner && value !== "aivi") { rest.push(arg); if (!arg.includes("=") && value !== undefined) rest.push(value); continue; }
    if (!always && !TAKES_AS.has(command)) throw usage(`\`aivi ${command}\` doesn't take --as`);
    if (value === undefined) throw usage("--as takes aivi");
    if (value !== "aivi") throw notOneOf("as", value, ["aivi"]);
    asAivi = true;
  }
  if (always) asAivi = true;
  return rest;
}

/** `--as aivi` with `--via phone`: refused, the phone only acts as its signed-in person. */
function refusePhoneAsAivi(via: Via): void {
  if (asAivi && via === "phone") throw usage("--as aivi goes through your API token (`aivi login`), not the phone: leave out --via phone");
}

// Where save and release go ------------------------------------------------------------
//
// Through the paired phone when one that can is connected: it asks the
// person and calls the API as the signed-in user, so no token is needed.
// Otherwise with the API token. `--via` or AIVI_TOKEN pick one.

type Backend =
  | { kind: "token"; api: string; client: ApiClient }
  | { kind: "phone"; api: string; phone: PhoneInfo; timeoutMs: number };

/** The connected phone, if a server is running; never starts one. */
async function connectedPhone(): Promise<PhoneInfo | undefined> {
  try {
    return (await status(controlEndpoint())).phone ?? undefined;
  } catch (e) {
    if (e instanceof PreviewError && e.code === "no_server") return undefined;
    throw e;
  }
}

type Via = "phone" | "token" | undefined;

/**
 * Who this command talked to Aivi through, once it is known. Every command
 * it suggests next (`next`, and the commands quoted in messages) says the
 * same with `--via`: run without it, the suggestion could pick the other
 * one, which may be another account (the phone signed in to one, AIVI_TOKEN
 * for another), and look at or change the wrong templates.
 */
let usedVia: "phone" | "token" | undefined;
const TAKES_VIA = new Set([COMMAND.push, COMMAND.release, COMMAND.pull, COMMAND.link, COMMAND.templateList, COMMAND.templateView, COMMAND.validate]);

/** `line` with `--via` for the transport used, when its command takes one and doesn't say. */
export function carryVia(line: string, via = usedVia): string {
  const command = [...TAKES_VIA].find((c) => line === c || line.startsWith(`${c} `));
  if (!command) return line;
  let carried = line;
  if (via && !/(^| )--via[ =]/.test(carried)) carried = `${carried} --via ${via}`;
  if (asAivi && command !== COMMAND.validate && !/(^| )--as[ =]/.test(carried)) carried = `${carried} --as aivi`;
  return carried;
}

/** `run`, carrying the transport used (`carryVia`). */
const runVia = (command: Parameters<typeof run>[0], ...args: string[]) => carryVia(run(command, ...args));

/** A file name as a suggested command's argument: a relative one that starts with a dash gets `./`, so it is never read as a flag. */
export const fileArg = (file: string) => (file.startsWith("-") ? `./${file}` : file);

/** `--via phone|token`: who talks to the API; undefined picks (the phone when it can). */
function viaOf(values: Record<string, string | boolean | undefined>): Via {
  const v = values.via;
  if (v === undefined) return undefined;
  if (v !== "phone" && v !== "token") throw notOneOf("via", String(v), ["phone", "token"]);
  return v;
}

/**
 * A push with sample pictures or asset files by token: refused, the phone
 * saves pictures (the API would answer `sample.unresolved` or
 * `asset.unresolved`).
 */
function samplesNeedPhone(file: string, assets: boolean): CommandError {
  const again = `${run("push", fileArg(file))} --via phone${asAivi ? " --as aivi" : ""}`;
  const what = assets ? "asset files (assets with \"file\")" : "sample pictures (sample:<file>)";
  return new CommandError("samples_need_phone", `${file} names ${what}: pictures are saved through the app: pair your phone and run \`${again}\``, { next: again });
}

/** The phone, for a push with sample pictures or asset files: never the token, which can't carry them. */
async function phoneForPictures(file: string, given: Via, timeoutMs: number, assets: boolean): Promise<Backend & { kind: "phone" }> {
  if (given === "token") throw samplesNeedPhone(file, assets);
  const phone = await connectedPhone();
  if (phone?.templates) {
    // An older running server would pass the files' paths on instead of
    // the pictures: checked here, since it can't check it itself.
    const running = await status(controlEndpoint());
    if (!running.features?.includes("samples"))
      throw new CommandError("server_update_required", `the running \`${COMMAND.serve}\` is older than this aivi and can't send sample pictures: restart it (\`${COMMAND.stop}\`, then \`${COMMAND.pair}\`)`, { next: `${COMMAND.stop} && ${COMMAND.pair}` });
    if (assets && !running.features.includes("assets"))
      throw new CommandError("server_update_required", `the running \`${COMMAND.serve}\` is older than this aivi and can't send asset files: restart it (\`${COMMAND.stop}\`, then \`${COMMAND.pair}\`)`, { next: `${COMMAND.stop} && ${COMMAND.pair}` });
    usedVia = "phone";
    return { kind: "phone", api: checkApiUrl(phone.templates.api), phone, timeoutMs };
  }
  if (given === "phone") throw await noPhone(true);
  throw samplesNeedPhone(file, assets);
}

/** `--via phone` with no phone that can: why not, and what to run. `write`: for a save or a release. */
async function noPhone(write = false): Promise<CommandError> {
  let running: Status | undefined;
  try {
    running = await status(controlEndpoint());
  } catch (e) {
    if (!(e instanceof PreviewError) || e.code !== "no_server") throw e;
  }
  if (!running) return new CommandError("no_server", `--via phone, but no preview server is running: \`${COMMAND.pair}\` starts one`, { next: COMMAND.pair });
  if (!running.phone) return new CommandError("no_phone", "--via phone, but no phone is connected: scan the pairing code in Aivi", { next: COMMAND.pair });
  return phoneTooOld(running.phone, write);
}

async function backend(via: Via, timeoutMs: number): Promise<Backend> {
  refusePhoneAsAivi(via);
  if (via === "token" || asAivi || (via === undefined && process.env.AIVI_TOKEN)) {
    const c = client();
    usedVia = "token";
    return { kind: "token", api: c.api, client: c };
  }
  const phone = await connectedPhone();
  if (phone?.templates) {
    usedVia = "phone";
    return { kind: "phone", api: checkApiUrl(phone.templates.api), phone, timeoutMs };
  }
  if (via === "phone") throw await noPhone(true);
  try {
    const c = client();
    usedVia = "token";
    return { kind: "token", api: c.api, client: c };
  } catch (e) {
    if (!(e instanceof ApiError) || e.code !== "not_logged_in") throw e;
    throw new CommandError("not_logged_in", phone
      ? `${phoneAivi(phone)} can't save or release templates (update Aivi there, then restart the server: \`aivi stop\`, then \`aivi pair\`), and you are not logged in: run \`aivi login\`, or set AIVI_TOKEN`
      : "nothing to save or release with: pair your phone (`aivi pair`; Aivi asks you there, no token needed), or log in with `aivi login`");
  }
}

const phoneName = (b: Backend & { kind: "phone" }) => safe(b.phone.device.name ?? b.phone.device.model ?? "the phone");

/** One save or release through the phone; a refusal becomes the ApiError the token path would raise. */
/**
 * What to say when the phone did not answer in time. `changes` is false
 * for a dry run, which changes nothing: running it again is safe. For a
 * save or a release the person may have said yes and the API call may be
 * under way (the phone can't take it back), so the outcome is unknown and
 * the next step is to look at the server, never to run it blindly again.
 */
interface OnTimeout { changes: boolean; again: string; check: string }

/**
 * Acting for Aivi through the phone needs a running server and a phone that
 * both know `as` (feature `as_aivi`): an older one would drop it and act
 * for the person's own account. Checked here, before anything is sent,
 * since an older server can't check it itself.
 */
let asAiviChecked = false;
async function ensureAsAivi(): Promise<void> {
  if (!asAivi || asAiviChecked) return;
  const running = await status(controlEndpoint());
  if (!running.features?.includes("as_aivi"))
    throw new CommandError("server_update_required", `the running \`${COMMAND.serve}\` is older than this aivi and can't act for Aivi: restart it (\`${COMMAND.stop}\`, then \`${COMMAND.pair}\`)`, { next: `${COMMAND.stop} && ${COMMAND.pair}` });
  if (!running.phone?.features?.includes("as_aivi"))
    throw new CommandError("phone_update_required", `${phoneAivi(running.phone)} can't act for Aivi yet: update Aivi there`);
  asAiviChecked = true;
}

async function viaPhone(
  b: Backend & { kind: "phone" }, request: TemplateRequest, onTimeout: OnTimeout, sent: { samples?: SampleMap } = {},
): Promise<Record<string, unknown>> {
  // Acting for Aivi (`--as aivi`): the phone sends X-Aivi-As on every call of this request.
  await ensureAsAivi();
  if (asAivi) request = { ...request, as: "aivi" };
  // Only a change is asked on the phone; a dry run is answered without a question. While the phone
  // says Save and Release Without Asking is on, it goes ahead without one.
  if (onTimeout.changes) {
    const left = withoutAsking(b.phone);
    const phone = b.phone.device.name ?? b.phone.device.model ?? null, timeout_s = Math.round(b.timeoutMs / 1000);
    if (left === undefined) {
      if (!json) err(`asking on ${phoneName(b)}: confirm there (waiting up to ${timeout_s} s)`);
      progress({ event: "waiting", for: "confirmation", phone, timeout_s });
    } else {
      if (!json) err(`sending to ${phoneName(b)}, which saves and releases without asking for ${timeLeft(left)} more (waiting up to ${timeout_s} s)`);
      progress({ event: "waiting", for: "phone_result", asks: false, without_asking_s: Math.round(left / 1000), phone, timeout_s });
    }
  }
  let answer: TemplateAnswer;
  try {
    answer = await templateCall(controlEndpoint(), request, b.timeoutMs, waitsForTurn);
  } catch (e) {
    if (e instanceof PreviewError && e.code === "timeout") {
      if (!onTimeout.changes)
        throw new CommandError("timeout", `${e.message}; nothing was changed. Run it again, or give the phone longer: \`${onTimeout.again}\``, { next: onTimeout.again });
      throw new CommandError("outcome_unknown", `${e.message}. If the person said yes, it may have happened anyway: the phone can't take back a call already made. Check before running it again: \`${onTimeout.check}\``, { next: onTimeout.check });
    }
    if (e instanceof PreviewError && e.code === "unsupported" && asAivi) throw new CommandError("phone_update_required", e.message);
    if (e instanceof PreviewError) throw new CommandError(e.code, e.message);
    throw e;
  }
  if (answer.ok) {
    if (answer.samples) sent.samples = answer.samples;
    return answer.result;
  }
  const { code, detail, ...rest } = answer.error;
  const body = { ...rest, code, ...(typeof detail === "string" ? { detail } : {}) };
  // No plan: the phone's own refusal after its paywall, or the server's.
  if (answer.status === 402 || code === "subscription_inactive") throw planError(402, body);
  throw new ApiError(code, messageFor(code, typeof detail === "string" ? detail : undefined), { status: answer.status, body });
}

// login, logout -------------------------------------------------------------------

/** Reads the token: hidden from a terminal, or the first line piped in. */
async function readToken(): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    return await new Promise<string>((resolvePromise, reject) => {
      let text = "";
      const timer = setTimeout(() => finish(new Error("timeout")), 10_000);
      const finish = (error?: Error) => {
        clearTimeout(timer);
        stdin.off("data", onData); stdin.off("end", onEnd); stdin.off("error", finish);
        stdin.pause();
        if (error) reject(input("no token: pass --token, set AIVI_TOKEN, or run `aivi login` in a terminal"));
        else resolvePromise(text.split(/\r?\n/)[0] ?? "");
      };
      const onData = (chunk: Buffer) => {
        text += chunk.toString("utf8");
        if (text.includes("\n") || text.length > 4096) finish();
      };
      const onEnd = () => finish();
      stdin.on("data", onData); stdin.on("end", onEnd); stdin.on("error", finish);
    });
  }
  process.stderr.write("API token (from the Settings tab in Aivi): ");
  stdin.setRawMode(true);
  stdin.resume();
  const ctrlC = String.fromCharCode(3);
  const erase = [String.fromCharCode(127), String.fromCharCode(8)];
  return await new Promise<string>((resolvePromise, reject) => {
    let value = "";
    const done = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      process.stderr.write("\n");
    };
    const onData = (chunk: Buffer) => {
      for (const c of chunk.toString("utf8")) {
        if (c === "\r" || c === "\n") { done(); resolvePromise(value); return; }
        if (c === ctrlC) { done(); reject(new CommandError("interrupted", "interrupted")); return; }
        if (erase.includes(c)) value = [...value].slice(0, -1).join("");
        else if (c >= " ") value += c;
      }
    };
    stdin.on("data", onData);
  });
}

async function login(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, { token: { type: "string" } });
  if (positionals.length) throw usage("login takes no file");
  const api = checkApiUrl(process.env.AIVI_API_URL || DEFAULT_API);
  const token = ((values.token as string | undefined) ?? process.env.AIVI_TOKEN ?? (await readToken())).trim();
  if (!token) throw input("no token given");
  if (!isToken(token)) throw input("that is not an API token (it has spaces or characters a token never has)");
  let account;
  try {
    account = await new ApiClient(api, token).account();
  } catch (e) {
    if (e instanceof ApiError && e.code === "unauthorized") throw new ApiError("unauthorized", `${api} refused this token; nothing was saved`, { status: e.status });
    throw e;
  }
  const path = saveCredentials({ api, token });
  const sub = account.subscription ?? { state: "unknown" };
  if (json) {
    emit({ status: "ok", api, credentials: path, subscription: sub });
    return 0;
  }
  err(`logged in to ${safe(api)}; the token is saved in ${safe(path)}`);
  if (sub.state === "active") err(`subscription: active${sub.expires_at ? ` until ${safe(sub.expires_at)}${sub.renews ? " (renews)" : ""}` : ""}`);
  else if (sub.state === "expired") err(`warning: this account's Aivi plan ended ${safe(sub.expired_at)}; commands that need one stop with exit 3 until it is renewed in Aivi on the phone (Settings)`);
  else err("warning: this account has no Aivi plan; commands that need one stop with exit 3 until it has one. Plans start with a free week, in Aivi on the phone (Settings)");
  return 0;
}

function logout(args: string[]): number {
  const { positionals } = parse(args, {});
  if (positionals.length) throw usage("logout takes no file");
  const removed = deleteCredentials();
  if (json) emit({ status: "ok", removed });
  else err(removed ? "logged out: the saved token is removed" : "not logged in: there was no saved token");
  if (!json && process.env.AIVI_TOKEN) err("note: AIVI_TOKEN is still set in this environment");
  return 0;
}

async function whoami(args: string[]): Promise<number> {
  const { positionals } = parse(args, {});
  if (positionals.length) throw usage(`\`${COMMAND.whoami}\` takes no argument`);
  const s = session();
  const account = await new ApiClient(s.api, s.token).account();
  const sub = account.subscription ?? { state: "unknown" };
  const source = process.env.AIVI_TOKEN ? "AIVI_TOKEN" : "saved";
  if (json) {
    emit({ status: "ok", api: s.api, token: source, subscription: sub });
    return 0;
  }
  out(`${safe(s.api)}: logged in with ${source === "AIVI_TOKEN" ? "AIVI_TOKEN" : "the saved token"}`);
  out(`subscription: ${safe(sub.state)}${sub.expires_at ? ` until ${safe(sub.expires_at)}${sub.renews ? " (renews)" : ""}` : ""}`);
  return 0;
}

// validate ----------------------------------------------------------------------------

async function validate(given: string[]): Promise<number> {
  const args = joinNegativeAt(given);
  const { values, positionals } = parse(args, {
    via: { type: "string" }, values: { type: "string", multiple: true }, scenario: { type: "string", multiple: true },
    at: { type: "string" }, sample: { type: "string" },
  });
  const file = onePositional(positionals, "template file");
  const bytes = readTemplate(file);
  const asked = checksAsked(args, values);
  if (asked) return validateChecks(file, bytes, values.via, asked);
  const { via, report } = await validateWith(values.via, bytes);
  const map = new SourceMap(new TextDecoder().decode(bytes));
  const errors = locateAll(map, report.errors);
  const warnings = locateAll(map, report.warnings);
  const valid = report.valid === true;
  let parsed: unknown;
  try { parsed = JSON.parse(new TextDecoder().decode(bytes)); } catch { parsed = undefined; }
  const undeclared = undeclaredFamilies(parsed);
  const tooNew = systemTooNew(report.errors, via);
  // Asset files that may store larger than the upload takes: a warning of this CLI's, beside the report.
  const large = largeAssets(parsed, file);
  if (json) {
    emit({ status: valid ? "ok" : "invalid", file, via, ...report, errors, warnings, ...(undeclared.length ? { undeclared } : {}), ...(tooNew ? { note: tooNew } : {}), ...(large.length ? { large_assets: large } : {}) });
  } else {
    printIssues(file, map, errors, "error");
    printIssues(file, map, warnings, "warning");
    const requires = report.requires && typeof report.requires === "object" ? Object.entries(report.requires as Record<string, unknown>).map(([k, v]) => `${k} ${v}`).join(", ") : "";
    out(valid
      ? `${safe(file)}: valid${warnings.length ? `, ${count(warnings.length, "warning")}` : ""}${requires ? ` (needs ${safe(requires)})` : ""}`
      : `${safe(file)}: ${count(errors.length, "error")}, ${count(warnings.length, "warning")}`);
    if (undeclared.length) out(`  ${undeclaredNote(undeclared)}`);
    if (tooNew) out(`  note: ${tooNew}`);
    for (const l of large) out(`  warning: ${safe(l.message)}`);
  }
  return valid ? 0 : 1;
}

/**
 * What to say when the validator that answered is from before a scenario's
 * `system`: it reports `system` as an unknown field of a
 * scenario. Undefined when no error is that. Exported for tests.
 */
export function systemTooNew(errors: unknown, via: "phone" | "token"): string | undefined {
  const list = Array.isArray(errors) ? (errors as Issue[]) : [];
  const old = list.some((e) => e.code === "field.unknown" && typeof e.pointer === "string" && /^\/scenarios\/[^/]+\/system$/.test(e.pointer));
  if (!old) return undefined;
  return via === "phone"
    ? "a scenario's `system` (how old its values are) is newer than the phone's Aivi, which checked this file: update Aivi on the phone"
    : "a scenario's `system` (how old its values are) is newer than the checker on Aivi's servers that answered: the file is right; check it through the phone (`--via phone`) with an up-to-date Aivi until the servers know it";
}

/** The most checks one `aivi validate` sends (the server's bound, `wire.MAX_CHECKS`). */
export const MAX_CHECKS = 16;

/** One check as asked on the command line, in the order given. */
type AskedCheck = { kind: "values"; path: string } | { kind: "scenario"; name: string };
interface Asked { checks: AskedCheck[]; at?: string; stress: boolean }

/**
 * The checks `--values`, `--scenario`, `--at` and `--sample stress` ask
 * for, in the order the flags were typed; undefined for a plain validate.
 * `--at` or `--sample stress` alone check the default scenario.
 */
function checksAsked(args: string[], values: Record<string, unknown>): Asked | undefined {
  const files = (values.values as string[] | undefined) ?? [];
  const names = (values.scenario as string[] | undefined) ?? [];
  const at = values.at as string | undefined;
  const sample = values.sample as string | undefined;
  if (sample !== undefined && sample !== "stress") throw notOneOf("sample", sample, ["stress"]);
  if (!files.length && !names.length && at === undefined && sample === undefined) return undefined;
  // parseArgs keeps each flag's values in order, not the order between flags: read it from args.
  const order: ("values" | "scenario")[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") break;
    for (const flag of ["values", "scenario"] as const) {
      if (a === `--${flag}`) { order.push(flag); i++; }
      else if (a.startsWith(`--${flag}=`)) order.push(flag);
    }
  }
  const checks: AskedCheck[] = [];
  let f = 0;
  let n = 0;
  for (const kind of order) checks.push(kind === "values" ? { kind, path: files[f++]! } : { kind, name: names[n++]! });
  if (!checks.length) checks.push({ kind: "scenario", name: "" });
  if (checks.length > MAX_CHECKS) throw usage(`at most ${MAX_CHECKS} checks (--values and --scenario together) in one validate; ${checks.length} were given`);
  return { checks, ...(at === undefined ? {} : { at }), stress: sample === "stress" };
}

/** A check's report as the server gives it (`validation-report.checks[]`). */
interface CheckAnswer {
  kind: "values" | "scenario"; scenario: string | null; at: string; profile: string; locale: string; time_zone: string; clock: string;
  valid: boolean; errors: Issue[]; warnings: Issue[]; truncated: boolean; budget: Record<string, { used: number; limit: number }>; over: string | null;
}

/** The order the budget rows are said in. */
const CHECK_ROWS = ["values", "views", "cells", "path_commands", "effects", "text", "steps"];

/**
 * `aivi validate <file> --values FILE --scenario NAME --at WHEN`: the
 * template checked, then each values file (as a push: exactly its values)
 * and each scenario (its values over the default scenario's, at its `at`)
 * checked on its own, in the order given, by the server (`POST
 * /templates/validate?checks=1`). Only the token path can: the phone's
 * Aivi validates the template alone, so through it this is `unsupported`
 * (exit 2), never a pass.
 */
async function validateChecks(file: string, bytes: Uint8Array, given: string | boolean | undefined, asked: Asked): Promise<number> {
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { throw input(`${file} is not UTF-8 text`); }
  let template: unknown;
  try { template = JSON.parse(text); } catch { template = undefined; }
  const map = new SourceMap(text);
  // The default scenario, named for --at alone and --sample stress alone.
  const scenarios = template && typeof template === "object" && !Array.isArray(template) ? (template as Record<string, unknown>).scenarios : undefined;
  const names = scenarios && typeof scenarios === "object" && !Array.isArray(scenarios) ? Object.keys(scenarios) : [];
  const defaultName = defaultScenarioName(template, names);
  const checks = asked.checks.map((c) => (c.kind === "scenario" && c.name === "" ? { kind: "scenario" as const, name: defaultName ?? "" } : c));
  if (checks.some((c) => c.kind === "scenario" && c.name === ""))
    throw usage(`${file} has no default scenario to check: name one with --scenario, or give a --values file`);
  for (const c of checks) if (c.kind === "scenario" && !names.includes(c.name)) {
    const good = closestValue(c.name, names);
    throw usage(`${file} has no scenario named "${c.name}"${good ? `; did you mean "${good}"?` : names.length ? `; it has ${names.map((x) => `"${x}"`).join(", ")}` : ""}`);
  }
  // Each check's values (a file's, or with --sample stress a scenario's lengthened) and instant.
  const now = new Date();
  const sources: { label: string; file?: string; text?: string; stress?: StressResult }[] = [];
  const sent = checks.map((c) => {
    if (c.kind === "values") {
      const raw = readValuesText(c.path);
      let value: unknown;
      try { value = JSON.parse(raw); } catch (e) { throw input(`${c.path} is not valid JSON: ${(e as Error).message}`); }
      const at = asked.at === undefined ? undefined : atOf(asked.at, now);
      if (asked.stress) {
        const stress = stressSample(inputsOf(template), value);
        sources.push({ label: c.path, stress });
        return { values: stress.values, ...(at ? { at } : {}) };
      }
      sources.push({ label: c.path, file: c.path, text: raw });
      return { values: value, ...(at ? { at } : {}) };
    }
    // A relative --at counts from the scenario's instant (else the default instant), as render does.
    const draft = scenarioDraft(template, c.name, defaultValues(template));
    const from = draft?.at === undefined ? undefined : parseAt(draft.at);
    const at = asked.at === undefined ? undefined : atOf(asked.at, from === undefined || asked.at.trim() === "now" ? now : new Date(from));
    if (asked.stress) {
      const stress = stressSample(inputsOf(template), draft?.values ?? {});
      sources.push({ label: c.name, stress });
      // Lengthened, the values are no longer the scenario's: sent as values, at its instant.
      const instant = at ?? from;
      return { values: stress.values, ...(instant ? { at: instant } : {}) };
    }
    sources.push({ label: c.name });
    return { scenario: c.name, ...(at ? { at } : {}) };
  });
  const via = viaOf({ via: given });
  if (via === "phone") throw checksUnsupported("the phone's Aivi checks the template alone, not values or scenarios");
  const c = client();
  usedVia = "token";
  const report = await checked(() => c.validateChecks(text, sent));
  const answers = (Array.isArray(report.checks) ? report.checks : []) as CheckAnswer[];
  const errors = locateAll(map, report.errors);
  const warnings = locateAll(map, report.warnings);
  const valid = report.valid === true;
  const results = answers.map((a, i) => {
    const s = sources[i]!;
    const where = (issue: Issue): Located => locateCheckIssue(issue, a, s, map, template);
    return { name: s.label, ...a, errors: a.errors.map(where), warnings: a.warnings.map(where), ...(s.stress ? { stress: { complete: s.stress.complete, kept: s.stress.kept, values: s.stress.values } } : {}) };
  });
  const failed = !valid || results.some((r) => !r.valid);
  const tooNew = systemTooNew(report.errors, "token");
  if (json) {
    emit({ status: failed ? "invalid" : "ok", file, via: "token", ...report, errors, warnings, checks: results, ...(asked.stress ? { sample: STRESS_SAID } : {}), ...(tooNew ? { note: tooNew } : {}) });
    return failed ? 1 : 0;
  }
  printIssues(file, map, errors, "error");
  printIssues(file, map, warnings, "warning");
  out(valid ? `${safe(file)}: valid${warnings.length ? `, ${count(warnings.length, "warning")}` : ""}` : `${safe(file)}: ${count(errors.length, "error")}, ${count(warnings.length, "warning")}; no checks run`);
  if (tooNew) out(`  note: ${tooNew}`);
  if (asked.stress && valid) out(`  note: ${STRESS_SAID}`);
  for (const r of results) {
    const s = sources[results.indexOf(r)]!;
    const what = r.kind === "values" && !s.stress ? `values ${r.name}` : `scenario ${r.name}${s.stress ? " (stress sample)" : ""}`;
    for (const issue of r.errors) printCheckIssue(issue, "error", s, file, map);
    for (const issue of r.warnings) printCheckIssue(issue, "warning", s, file, map);
    out(`${safe(what)}: ${r.valid ? "ok" : count(r.errors.length, "error")}${r.warnings.length ? `, ${count(r.warnings.length, "warning")}` : ""}`);
    out(`  at ${safe(r.at)}, ${safe(r.locale)}, ${safe(r.time_zone)}, ${safe(r.clock)}; profile ${safe(r.profile)}`);
    out(`  budget: ${CHECK_ROWS.filter((k) => r.budget[k]).map((k) => `${k} ${r.budget[k]!.used}/${r.budget[k]!.limit}`).join(", ")}${r.over ? ` (over: ${safe(r.over)})` : ""}`);
    if (s.stress) for (const k of s.stress.kept) out(`  note: ${safe(k.pointer)}: ${k.message}`);
  }
  return failed ? 1 : 0;
}

/** Said with every stress sample, as render says it. */
const STRESS_SAID = "a stress sample: long values built from the scenario's, not a worst case and not a proof that every value fits";

function checksUnsupported(why: string): CommandError {
  return new CommandError("unsupported", `${why}: run it with the token (\`aivi login\`, then --via token), or drop --values, --scenario, --at and --sample`, { exit: 2 });
}

const inputsOf = (t: unknown) => (t && typeof t === "object" && !Array.isArray(t) ? (t as Record<string, unknown>).inputs : undefined);

/** The default scenario's name: `default_scenario`, else the only one. */
function defaultScenarioName(template: unknown, names: string[]): string | undefined {
  const named = template && typeof template === "object" && !Array.isArray(template) ? (template as Record<string, unknown>).default_scenario : undefined;
  if (typeof named === "string") return names.includes(named) ? named : undefined;
  return names.length === 1 ? names[0] : undefined;
}

/** `--at` as the server takes it: an ISO date-time with an offset. */
function atOf(text: string, base: Date): string {
  const at = parseAt(text, base);
  if (at === undefined) throw usage(`--at takes a time relative to now (+2h, -30m) or a date-time (2026-07-17T17:07:00+02:00), not "${text}"`);
  return at;
}

/** A values file's text (at most the server's 64 KiB of a push and a little). */
function readValuesText(path: string): string {
  let raw: Buffer;
  try { raw = readFileSync(path); } catch (e) { throw input(`cannot read ${path}: ${(e as Error).message}`); }
  if (raw.length > 1_048_576) throw new CommandError("too_large", `${path} is over 1 MiB; a push holds at most 64 KiB`);
  return raw.toString("utf8");
}

/**
 * Where a check's issue is: a `value.*` of a values file in that file; of
 * a scenario, in the template where the scenario (else the default one)
 * sets it; a lint issue where the template says.
 */
function locateCheckIssue(issue: Issue, a: CheckAnswer, s: { file?: string; text?: string; stress?: StressResult }, map: SourceMap, template: unknown): Located {
  const pointer = typeof issue.pointer === "string" ? issue.pointer : "";
  const code = typeof issue.code === "string" ? issue.code : "";
  if (code.startsWith("value.")) {
    if (s.file && s.text !== undefined) {
      const at = locateIssue(new SourceMap(s.text), { ...issue, offset: null });
      return { ...issue, file: s.file, line: at?.line ?? null, column: at?.column ?? null };
    }
    if (s.stress) return { ...issue, line: null, column: null };
    const names = [a.scenario, defaultScenarioName(template, Object.keys(((template as Record<string, unknown>)?.scenarios ?? {}) as object))];
    for (const name of names) {
      if (typeof name !== "string") continue;
      const p = `/scenarios/${name.replaceAll("~", "~0").replaceAll("/", "~1")}/values${pointer}`;
      const at = locateIssue(map, { ...issue, pointer: p, offset: null });
      if (at) return { ...issue, line: at.line, column: at.column };
    }
    return { ...issue, line: null, column: null };
  }
  const at = locateIssue(map, issue);
  return { ...issue, line: at?.line ?? null, column: at?.column ?? null };
}

function printCheckIssue(issue: Located, label: "error" | "warning", s: { file?: string; text?: string }, file: string, map: SourceMap): void {
  const inValues = typeof issue.file === "string" && s.file !== undefined && s.text !== undefined;
  printIssue(inValues ? s.file! : file, inValues ? s.text! : map.text, issue, label);
}

/** Checks `bytes` through the phone when it can (nothing is saved, so nothing is asked), else with the token. */
async function validateWith(given: string | boolean | undefined, bytes: Uint8Array): Promise<{ via: "phone" | "token"; report: Record<string, unknown> }> {
  const r = await reader(viaOf({ via: given }), ["validate"], "check templates");
  return { via: r.via, report: await checked(() => r.read("validate", { body: Buffer.from(bytes).toString("base64") })) };
}

// push ---------------------------------------------------------------------------------

async function push(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, {
    new: { type: "boolean" }, name: { type: "string" }, via: { type: "string" }, wait: { type: "string" },
    values: { type: "string" }, "no-values": { type: "boolean" },
  });
  const file = onePositional(positionals, "template file");
  refuseSidecar(file);
  if (values.name !== undefined && !values.new) throw usage("--name goes with --new");
  const timeoutMs = waitFor(values.wait);
  waitsForTurn = values.wait !== undefined;
  const bytes = readTemplate(file);
  // The sample values are the template's default scenario, saved with it: a values
  // file is no longer sent. The flags are still taken, so scripts that pass them keep working.
  const valuesFlag = values.values !== undefined || !!values["no-values"];
  // A sidecar that can't be read or updated refuses the push before anything is saved.
  readSidecar(file);
  // Sample pictures (`sample:<file>` in a scenario) are saved through the app: the phone uploads
  // them and saves the template with their URLs. A file that doesn't parse is left to the checker.
  let parsed: unknown;
  try { parsed = JSON.parse(new TextDecoder().decode(bytes)); } catch { parsed = undefined; }
  // Asset files (`"file"` in root `assets`) go the same way: the phone uploads them as
  // assets and saves `media` in their place. A template whose assets are all `media` (pulled, or
  // saved before) pushes as it is, with the token too.
  const references = scenarioReferences(parsed);
  // Any `file` member counts, a name that is no file name included: the API would refuse it
  // (`asset.unresolved`), and through the phone its checker says what is wrong with it.
  const assets = hasAssetFile(parsed);
  const withPictures = references.length > 0 || assets;
  let pictures: SampleFile[] = [];
  if (withPictures) {
    try {
      pictures = sampleFiles(parsed, file);
    } catch (e) {
      if (e instanceof SampleError) throw new CommandError(e.code === "sample_too_large" || e.code === "asset_too_large" ? "too_large" : e.code === "invalid_request" ? "invalid_request" : "usage", `${safe(file)}: ${e.message}`);
      throw e;
    }
  }
  const large = largeAssets(parsed, file);
  const given = viaOf(values);
  // Pictures go through the phone (for Aivi too, with `as`), even where AIVI_TOKEN or --as aivi would pick the token.
  const b = withPictures ? await phoneForPictures(file, given, timeoutMs, assets) : await backend(given, timeoutMs);
  let templateId: string | undefined;
  let created = false;
  // Named after the file unless --name says otherwise; said out loud below, never silently.
  const nameSource = values.name !== undefined ? "flag" : "file";
  const name = values.new ? ((values.name as string | undefined) ?? basename(file, extname(file))) : undefined;
  if (!values.new) {
    const { link, elsewhere } = linkOf(file, b.api);
    if (!link) {
      const hint = elsewhere ? ` on ${b.api} (${SIDECAR} links it to a template on ${elsewhere.api})` : "";
      throw new CommandError("not_linked", `${file} is not linked to a template yet${hint}: \`${runVia("push", fileArg(file), "--new")}\` creates one for it, \`${carryVia(`${run("link", fileArg(file))} <template>`)}\` links it to one of yours`, { next: runVia("push", fileArg(file), "--new") });
    }
    templateId = link.template_id;
  }
  let version: Record<string, unknown>;
  let media: Record<string, string> | undefined;
  let assetMedia: Record<string, string> | undefined;
  // What the server sent the phone for the save: the pictures' hashes as they were sent.
  const sent: { samples?: SampleMap } = {};
  try {
    if (b.kind === "token") {
      const api = b.client;
      if (name !== undefined) {
        const template = await api.createTemplate({ name });
        if (typeof template.id !== "string" || !UUID.test(template.id)) throw new ApiError("bad_answer", "the API created a template without an id");
        templateId = template.id;
        created = true;
        // Remembered at once, so a save that fails below doesn't leave the new template unlinked.
        writeLink(file, { template_id: templateId, api: b.api });
      }
      const id = templateId!;
      version = await checked(() => api.saveVersion(id, bytes));
    } else {
      try {
        const result = await viaPhone(b, {
          type: "template_save", file: basename(file), template_id: templateId ?? null, name: name ?? null, body: Buffer.from(bytes).toString("base64"),
          // Paths, for the server: it sends the phone what they are, and the bytes when asked.
          ...(pictures.length ? { sample_files: pictures.map((p) => ({ ...p, path: resolve(p.path) })) } : {}),
        }, {
          changes: true, again: withLongerWait("push", args),
          check: templateId ? runVia("templateView", templateId) : runVia("templateList"),
        }, sent);
        if (typeof result.template_id !== "string" || !UUID.test(result.template_id)) throw new ApiError("bad_answer", "the phone saved without naming the template");
        templateId = result.template_id;
        created = result.created === true;
        version = (result.version && typeof result.version === "object" ? result.version : {}) as Record<string, unknown>;
        if (result.pictures && typeof result.pictures === "object" && !Array.isArray(result.pictures)) {
          const urls = Object.entries(result.pictures as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string");
          if (urls.length) media = Object.fromEntries(urls);
        }
        // Each asset's id to its Aivi media URL.
        if (result.assets && typeof result.assets === "object" && !Array.isArray(result.assets)) {
          const urls = Object.entries(result.assets as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string");
          if (urls.length) assetMedia = Object.fromEntries(urls);
        }
      } catch (e) {
        // The template was created and then the save failed: remember it, as the token path does.
        const madeId = e instanceof ApiError ? e.body?.template_id : undefined;
        if (e instanceof ApiError && e.body?.created === true && typeof madeId === "string" && UUID.test(madeId)) {
          templateId = madeId;
          writeLink(file, { template_id: madeId, api: b.api });
        }
        throw e;
      }
    }
  } catch (e) {
    const id = templateId;
    if (e instanceof ApiError && e.code === "template_invalid") {
      const map = new SourceMap(new TextDecoder().decode(bytes));
      const errors = locateAll(map, e.body?.errors);
      const warnings = locateAll(map, e.body?.warnings);
      if (json) printError(e, { template_id: id ?? null, errors, warnings });
      else {
        printIssues(file, map, errors, "error");
        printIssues(file, map, warnings, "warning");
        err(`${safe(file)}: not saved: ${count(errors.length, "error")}, ${count(warnings.length, "warning")}`);
      }
      return 1;
    }
    if (e instanceof ApiError && e.code === "not_found" && id !== undefined)
      throw new CommandError("not_found", `${SIDECAR} links ${file} to template ${id}, which is not in your account (deleted, or another account's): \`${runVia("push", fileArg(file), "--new")}\` creates a new one, \`${carryVia(`${run("link", fileArg(file))} <template>`)}\` links another`, { next: runVia("push", fileArg(file), "--new") });
    throw e;
  }
  const id = templateId!;
  if (typeof version.id !== "string" || typeof version.hash !== "string") throw new ApiError("bad_answer", "the API saved a version without an id or hash");
  // The file as pushed and its pictures as they were: a release checks the file against these, since
  // the version holds the pictures' URLs instead of the references.
  // From what was sent, not a read now: a picture edited while the person confirmed shows as changed.
  const pictureHashes = Object.fromEntries(Object.entries(sent.samples ?? {}).map(([n, info]) => [n, info.sha256]));
  const sidecar = writeLink(file, {
    template_id: id, api: b.api, version_id: version.id, hash: version.hash,
    saved_at: typeof version.created_at === "string" ? version.created_at : new Date().toISOString(),
    source_hash: sha256(bytes),
    ...(pictures.length ? { pictures: pictureHashes } : {}),
    ...(media ? { media } : {}),
  });
  const { body: _body, ...summary } = version;
  // A release goes through the phone (or the app), whichever saved this: never the token. For Aivi's
  // templates, in the app, since the phone releases as its signed-in person.
  const releaseNext = `${run("release", fileArg(file))}${asAivi ? " --as aivi" : ""}`;
  const map = new SourceMap(new TextDecoder().decode(bytes));
  const warnings = locateAll(map, version.warnings);
  // Saved with the version: its default scenario's values.
  const sampleValues = { file: null, saved: false, skipped: "from_template" };
  if (json) {
    emit({
      status: "ok", file, template_id: id, created, ...(created ? { name, name_source: nameSource } : {}),
      sidecar, via: b.kind, version: { ...summary, warnings }, sample_values: sampleValues, ...(media ? { pictures: media } : {}),
      ...(assetMedia ? { assets: assetMedia } : {}), ...(large.length ? { large_assets: large } : {}),
      ...(releaseNext ? { next: releaseNext } : {}),
    });
    return 0;
  }
  out(`${safe(file)}: saved draft ${safe(version.id)} of ${created ? "new " : ""}template ${safe(id)}`);
  if (media) for (const [n, url] of Object.entries(media)) err(`  sample:${safe(n)} saved as ${safe(url)}`);
  if (assetMedia) for (const [n, url] of Object.entries(assetMedia)) err(`  asset ${safe(n)} saved as ${safe(url)}`);
  if (created && nameSource === "file") err(`named the new template "${safe(name)}" after the file; \`--name\` sets another (rename it in Aivi)`);
  printIssues(file, map, warnings, "warning");
  for (const l of large) err(`warning: ${safe(l.message)}`);
  if (valuesFlag) err("note: --values and --no-values do nothing for push: the sample values are the template's default scenario, saved with it");
  err(releaseNext ? `release it with: ${releaseNext}` : "release it in the Aivi app (Templates, Aivi's template, Release)");
  return 0;
}

// release ------------------------------------------------------------------------------

interface Change { code?: unknown; breaking?: unknown; pointer?: unknown; message?: unknown }
interface NeedsValues { kind?: unknown; slug?: unknown; name?: unknown; inputs?: unknown }
interface Summary { number?: unknown; previous_number?: unknown; breaking?: unknown; changes?: unknown; needs_values?: unknown; devices_unable?: unknown }

function printSummary(summary: Summary, write: (line: string) => void = out): void {
  for (const c of (Array.isArray(summary.changes) ? summary.changes : []) as Change[]) {
    const where = typeof c.pointer === "string" ? `, at ${safe(c.pointer)}` : "";
    write(`  ${c.breaking ? "breaking" : "change"}: ${safe(c.message ?? c.code)} (${safe(c.code)}${where})`);
  }
  for (const n of (Array.isArray(summary.needs_values) ? summary.needs_values : []) as NeedsValues[]) {
    const inputs = Array.isArray(n.inputs) ? n.inputs.map((i) => safe(i)).join(", ") : "";
    write(`  needs new values: ${safe(n.kind)} ${safe(n.slug)} (${safe(n.name)})${inputs ? `: ${inputs}` : ""}`);
  }
  const unable = typeof summary.devices_unable === "number" ? summary.devices_unable : 0;
  if (unable > 0) write(`  ${count(unable, "device")} using this template can't draw it until Aivi is updated there`);
}

/**
 * Reads made the same way as the backend's writes: with its token, or
 * through its phone. Never the other one, which could be another account
 * (a token for one, the phone signed in to another), so a lookup and the
 * change it leads to always see the same templates.
 */
async function readerFor(b: Backend, kinds: ReadKind[]): Promise<Reader> {
  if (b.kind === "token") return tokenReader(b.client);
  const running = await status(controlEndpoint());
  const reads = running.phone?.templates?.reads ?? [];
  if (!running.features?.includes("template_read"))
    throw new CommandError("server_update_required", `the running \`${COMMAND.serve}\` is older than this aivi and can't ask the phone to look the template up: restart it (\`${COMMAND.stop}\`, then \`${COMMAND.pair}\`), or name the template by its id or a linked file`, { next: `${COMMAND.stop} && ${COMMAND.pair}` });
  if (!kinds.every((k) => reads.includes(k)))
    throw new CommandError("phone_update_required", `${phoneAivi(running.phone)} can't look templates up for this computer yet: update Aivi there, name the template by its id or a linked file, or use the token (--via token)`);
  return phoneReader(b.api, running.phone);
}

/** The id of the version `spec` names (a number, `latest`, `released`) among a template of yours. */
async function versionIdFor(r: Reader, templateId: string, spec: string): Promise<string> {
  const own = await ownTemplate(r, templateId);
  if (!own) throw notFound(`no template ${templateId} in your account`);
  const list = versionsOf(await allPages(r, "versions", { template_id: templateId }));
  const version = pickVersion(list, spec, releasedIdOf(own));
  if (!version) throw new CommandError("version_not_available", `${own.name} has no version ${spec}: \`${runVia("templateView", own.id)}\` lists them`, { next: runVia("templateView", own.id) });
  return version.id;
}

/**
 * Releases happen in the app (they publish what share pages and Discover
 * show): through the paired phone, which asks the person, or in Aivi
 * itself. Never with the API token.
 */
function releaseInApp(): CommandError {
  return new CommandError("release_in_app", "Release in the Aivi app (Templates, your template, Release), or pair your phone and run this again.", { next: COMMAND.pair });
}

async function releaseBackend(via: Via, timeoutMs: number): Promise<Backend & { kind: "phone" }> {
  // `--as aivi` goes through the phone too (`as`); never the token.
  if (via === "token") throw releaseInApp();
  const phone = await connectedPhone();
  if (phone?.templates) {
    usedVia = "phone";
    return { kind: "phone", api: checkApiUrl(phone.templates.api), phone, timeoutMs };
  }
  if (via === "phone") throw await noPhone(true);
  throw releaseInApp();
}

/**
 * What changed in `file` and its sample pictures since `link` was saved, as
 * a sentence's start, or undefined. A link from before sample pictures has
 * no `source_hash`: the version holds the file's bytes, `hash`.
 */
function changedSince(file: string, link: Link): string | undefined {
  const bytes = readTemplate(file);
  if (sha256(bytes) !== (link.source_hash ?? link.hash)) return `${file} changed`;
  for (const [name, hash] of Object.entries(link.pictures ?? {})) {
    let now: string | undefined;
    try { now = sha256Hex(readSample({ name, path: join(dirname(resolve(file)), name) })); } catch { now = undefined; }
    if (now !== hash) return `${name} (a picture next to ${file}) changed`;
  }
  return undefined;
}

async function release(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, {
    version: { type: "string" }, "dry-run": { type: "boolean" },
    "apply-to-my-widgets": { type: "boolean" }, "acknowledge-breaking": { type: "boolean" },
    via: { type: "string" }, wait: { type: "string" },
  });
  const target = onePositional(positionals, "template (its name, its id, or a file linked to it)");
  const spec = values.version as string | undefined;
  if (spec !== undefined && !isVersionSpec(spec)) throw usage("--version takes a version number (1.2), a version id, `latest` or `released`");
  let versionId = spec !== undefined && UUID.test(spec) ? spec.toLowerCase() : undefined;
  const apply = !!values["apply-to-my-widgets"];
  const acknowledge = !!values["acknowledge-breaking"];
  const dryRun = !!values["dry-run"];
  const timeoutMs = waitFor(values.wait);
  waitsForTurn = values.wait !== undefined;
  // A linked file's sidecar is checked first: what is wrong with the file is said before where to release.
  if (existsSync(target)) { refuseSidecar(target); readSidecar(target); }
  const b = await releaseBackend(viaOf(values), timeoutMs);
  let templateId: string;
  // The phone checks the version on the server: this hash, or the newest draft.
  let expectHash: string | undefined;
  let file: string | undefined;
  // A template id, or a name (anything that is neither an id nor a file).
  const byId = UUID.test(target) && !existsSync(target);
  let byName: Found | undefined;
  if (!byId && !existsSync(target)) {
    byName = await findTemplate(await readerFor(b, ["templates", "template", "library"]), target);
    if (!byName.own) throw new CommandError("not_owned", `${byName.name} is someone else's template; only its author can release it`);
  }
  if (spec !== undefined && versionId === undefined) {
    const id = byName?.id ?? (byId ? target.toLowerCase() : linkOf(target, b.api).link?.template_id);
    if (!id) throw notLinked(`${target} is not linked to a template: push it first with \`${runVia("push", fileArg(target), "--new")}\``);
    versionId = await versionIdFor(await readerFor(b, ["template", "versions"]), id, spec);
  }
  if (byId || byName) {
    // Without --version, the phone releases the newest draft.
    templateId = byName?.id ?? target.toLowerCase();
  } else {
    refuseSidecar(target);
    file = basename(target);
    const { link, elsewhere } = linkOf(target, b.api);
    if (!link) throw notLinked(`${target} is not linked to a template${elsewhere ? ` on ${b.api}` : ""}: push it first with \`${runVia("push", fileArg(target), "--new")}\``);
    templateId = link.template_id;
    if (versionId === undefined) {
      if (!link.version_id || !link.hash) throw notLinked(`${target} has no saved version yet: run \`${runVia("push", fileArg(target))}\` first`);
      // The file and its pictures as they are now, against what was pushed: a save through the phone
      // stores the pictures' URLs in place of the references, so the saved bytes differ from the file.
      const changed = changedSince(target, link);
      if (changed)
        throw new CommandError("unsaved_changes", `${changed} since it was saved as ${link.version_id}: run \`${runVia("push", fileArg(target))}\` first, or name a version with --version`,
          // After a dry run, no `next`: a push saves a draft, which the dry run did not ask for.
          { ...(dryRun ? {} : { next: runVia("push", fileArg(target)) }) });
      // The sidecar is only a hint: the phone checks that the version on the server is exactly what was saved.
      expectHash = link.hash;
      versionId = link.version_id;
    }
  }
  let result: Record<string, unknown>;
  try {
    const answer = await viaPhone(b, {
      type: "template_release", file: file ?? null, template_id: templateId, version_id: versionId ?? null, hash: expectHash ?? null,
      apply_to_my_widgets: apply, acknowledge_breaking: acknowledge, dry_run: dryRun,
    }, { changes: !dryRun, again: withLongerWait("release", args), check: runVia("templateView", templateId) });
    if (typeof answer.version_id === "string") versionId = answer.version_id;
    result = (answer.release && typeof answer.release === "object" ? answer.release : {}) as Record<string, unknown>;
  } catch (e) {
    if (e instanceof ApiError && e.code === "breaking_change_not_acknowledged" && !json) {
      const summary = (e.body?.summary ?? {}) as Summary;
      err(`${safe(target)}: ${safe(summary.number)} (was ${safe(summary.previous_number ?? "unreleased")}) breaks the contract:`);
      printSummary(summary, err);
    }
    // No `next` for either: pushing an unedited file would save an old version again as the newest draft.
    if (e instanceof ApiError && e.code === "version_already_released" && spec !== undefined) {
      // The version --version names, not necessarily what the file holds.
      printError(new CommandError(e.code, `version ${spec} of the template is released already: nothing to release.${file !== undefined ? ` Without --version, \`${again("release", current?.args ?? [target], { "--version": true }, [])}\` releases the version saved from ${target}, if that is a newer draft.` : ""} \`${runVia("templateView", templateId)}\` lists the versions`), { template_id: templateId, version_id: versionId ?? null });
      return exitFor(e.code);
    }
    if (e instanceof ApiError && e.code === "version_already_released" && file !== undefined) {
      // The version saved from the file, which matches it (checked above): the file is a released version.
      printError(new CommandError(e.code, `${target} is version ${versionId}, which is released already: to change the template, edit the file and then \`${runVia("push", fileArg(target))}\` it, and release that draft. \`${runVia("templateView", templateId)}\` lists the versions`), { template_id: templateId, version_id: versionId ?? null });
      return exitFor(e.code);
    }
    if (e instanceof ApiError) {
      printError(e, { template_id: templateId, version_id: versionId ?? null });
      return exitFor(e.code);
    }
    throw e;
  }
  const summary = (result.summary ?? {}) as Summary;
  if (json) {
    emit({ status: "ok", template_id: templateId, via: b.kind, ...result });
    return 0;
  }
  const was = summary.previous_number ? `was ${safe(summary.previous_number)}` : "first release";
  const kind = summary.breaking ? "breaking" : "not breaking";
  out(result.released
    ? `${safe(target)}: released ${safe(summary.number)} (${was}; ${kind})`
    : `${safe(target)}: dry run: releasing would make ${safe(summary.number)} (${was}; ${kind}); nothing was released`);
  printSummary(summary);
  const applied = (Array.isArray(result.applied_to) ? result.applied_to : []) as { kind?: unknown; slug?: unknown }[];
  if (applied.length) out(`  now on ${safe(summary.number)}: ${applied.map((a) => `${safe(a.kind)} ${safe(a.slug)}`).join(", ")}`);
  else if (result.released && !apply && summary.previous_number) out("  your widgets and activities keep their version; add --apply-to-my-widgets to move them");
  return 0;
}

// Reading templates: templates, versions, pull (and validate) --------------------------
//
// Through the paired phone when its Aivi answers `template_read`: the phone calls the API as the signed-in user, without a
// question, since nothing changes. Otherwise with the API token, as for
// push. `--via` or AIVI_TOKEN pick one.

type ReadKind = "templates" | "template" | "versions" | "library" | "source" | "validate";
/** `GET /templates?owner=`: yours, the ones of others you pin, or both. */
type ListOwner = "mine" | "others" | "any";
const LIST_OWNERS: readonly ListOwner[] = ["mine", "others", "any"];

interface Reader {
  via: "phone" | "token";
  api: string;
  /** How many reads at once: the phone answers one request at a time. */
  parallel: number;
  read(kind: ReadKind, params?: Record<string, string | null>): Promise<Record<string, unknown>>;
}

const READ_TIMEOUT_MS = 60_000;

function tokenReader(c: ApiClient): Reader {
  usedVia = "token";
  return {
    via: "token", api: c.api, parallel: 4,
    read: async (kind, params = {}) => {
      switch (kind) {
        case "templates": return await c.templates(params.cursor ?? undefined, (params.owner ?? undefined) as ListOwner | undefined);
        case "template": return await c.template(params.template_id!);
        case "versions": return await c.versions(params.template_id!, params.cursor ?? undefined);
        // The public API has no Library: `fromOthers` lists `owner=others` instead.
        case "library": throw new Error("the token reads the Library as GET /templates?owner=others");
        case "source": return await c.source(params.version_id!);
        case "validate": return await c.validate(Buffer.from(params.body!, "base64"));
      }
    },
  };
}

function phoneReader(api: string, phone: PhoneSays): Reader {
  usedVia = "phone";
  return {
    via: "phone", api, parallel: 1,
    read: async (kind, params = {}) => {
      let answer: TemplateAnswer;
      await ensureAsAivi();
      try {
        answer = await templateCall(controlEndpoint(), { type: "template_read", read: kind, ...params, ...(asAivi ? { as: "aivi" } : {}) }, READ_TIMEOUT_MS);
      } catch (e) {
        if (e instanceof PreviewError && e.code === "unsupported" && asAivi) throw new CommandError("phone_update_required", e.message);
        if (e instanceof PreviewError && e.code === "unsupported") throw phoneTooOld(phone);
        if (e instanceof PreviewError) throw new CommandError(e.code, e.message);
        throw e;
      }
      if (answer.ok) return answer.result;
      const { code, detail, ...rest } = answer.error;
      const body = { ...rest, code, ...(typeof detail === "string" ? { detail } : {}) };
      throw new ApiError(code, messageFor(code, typeof detail === "string" ? detail : undefined), { status: answer.status, body });
    },
  };
}

/** The command being run, for a suggestion to run it again another way. */
let current: { command: string; args: string[] } | undefined;

/** The command being run again with `--via VIA` instead of the one given, without --json. */
export function againVia(via: "phone" | "token", run: { command: string; args: string[] } | undefined = current): string | undefined {
  return run ? again(run.command, run.args, { "--via": true }, ["--via", via]) : undefined;
}

/**
 * The phone's Aivi can't do this for the laptop (the message names the
 * build it runs). With a token at hand, the next step is the same command
 * with it; without one, logging in.
 */
function phoneTooOld(phone: PhoneSays, write = false): CommandError {
  const doing = write ? "save or release templates" : "list, pull or check templates";
  let token = false;
  try { session(); token = true; } catch { /* no usable token */ }
  const again = token ? againVia("token") : undefined;
  if (again) return new CommandError("phone_update_required", `${phoneAivi(phone)} can't ${doing} for this computer yet: update Aivi there, or use your token: \`${again}\``, { next: again });
  return new CommandError("phone_update_required", `${phoneAivi(phone)} can't ${doing} for this computer yet: update Aivi there, or log in with \`${COMMAND.login}\` and use the token`, { next: COMMAND.login });
}

/** Who reads: the phone when it answers every kind in `kinds`, else the token. */
async function reader(via: Via, kinds: ReadKind[], what = "read your templates"): Promise<Reader> {
  refusePhoneAsAivi(via);
  if (via === "token" || asAivi || (via === undefined && process.env.AIVI_TOKEN)) return tokenReader(client());
  let running: Status | undefined;
  try {
    running = await status(controlEndpoint());
  } catch (e) {
    if (!(e instanceof PreviewError) || e.code !== "no_server") throw e;
  }
  const phone = running?.phone ?? undefined;
  if (phone?.templates && kinds.every((k) => phone.templates!.reads?.includes(k))) return phoneReader(checkApiUrl(phone.templates.api), phone);
  if (via === "phone") throw await noPhone();
  try {
    return tokenReader(client());
  } catch (e) {
    if (!(e instanceof ApiError) || e.code !== "not_logged_in") throw e;
    if (!phone)
      // Either way works: the token, or the paired phone's Aivi (no token needed); `alternatives` has the other.
      throw new CommandError("not_logged_in", `${e.message}; or, to ${what} without a token, pair your phone (\`${COMMAND.pair}\`)`, { next: COMMAND.login, details: { alternatives: [COMMAND.pair] } });
    if (!running?.features?.includes("template_read"))
      throw new CommandError("server_update_required", `the running \`${COMMAND.serve}\` is older than this aivi and can't ask the phone: restart it (\`${COMMAND.stop}\`, then \`${COMMAND.pair}\`), or log in with \`${COMMAND.login}\``, { next: `${COMMAND.stop} && ${COMMAND.pair}` });
    throw phoneTooOld(phone);
  }
}

const viaText = (r: Reader) => (r.via === "phone" ? "the phone" : "the token");
const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const obj = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

/** Every item of a listing, page by page (at most 40 pages of 50). */
async function allPages(r: Reader, kind: "templates" | "versions", params: Record<string, string> = {}): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  let cursor: string | undefined;
  for (let pageNo = 0; pageNo < 40; pageNo++) {
    const page = await r.read(kind, { ...params, cursor: cursor ?? null });
    for (const item of Array.isArray(page.items) ? page.items : []) if (obj(item)) items.push(item);
    cursor = str(page.next_cursor);
    if (!cursor) break;
  }
  return items;
}

/**
 * The templates of others your widgets and activities pin; `unavailable` says
 * why there are none to show (the server's switch). With the token,
 * `GET /templates?owner=others`; through the phone, whose Aivi reads only your
 * own list (`templates`), the Library's `from_others` (the same items).
 */
async function fromOthers(r: Reader): Promise<{ items: Record<string, unknown>[]; unavailable?: string }> {
  try {
    if (r.via === "token") return { items: await allPages(r, "templates", { owner: "others" }) };
    const library = await r.read("library");
    return { items: (Array.isArray(library.from_others) ? library.from_others : []).filter((i) => obj(i)) as Record<string, unknown>[] };
  } catch (e) {
    if (e instanceof ApiError && e.code === "rendering_disabled") return { items: [], unavailable: "rendering_disabled" };
    throw e;
  }
}

/** A template of the caller's: the owner's full view. */
interface Own { own: true; id: string; name: string; template: Record<string, unknown> }
/** One from someone else: its Library item (only its released version is readable). */
interface Theirs { own: false; id: string; name: string; item: Record<string, unknown> }
type Found = (Own | Theirs) & { file?: string };

const notFound = (what: string) => new CommandError("not_found", `${what}: \`${runVia("templateList", "--all")}\` lists the templates you can read`, { next: runVia("templateList", "--all") });

async function ownTemplate(r: Reader, id: string): Promise<Own | undefined> {
  try {
    const template = await r.read("template", { template_id: id });
    // The app API answers someone else's template with the viewer's page.
    if (template.owned_by_me === false) return undefined;
    return { own: true, id, name: str(template.name) ?? id, template };
  } catch (e) {
    if (e instanceof ApiError && e.code === "not_found") return undefined;
    throw e;
  }
}

/** The template `ref` names: a file linked in `.aivi.json`, a template id, or a template's name. */
async function findTemplate(r: Reader, ref: string): Promise<Found> {
  if (!UUID.test(ref) && existsSync(ref)) {
    const { link, elsewhere } = linkOf(ref, r.api);
    if (!link) throw notLinked(`${ref} is not linked to a template${elsewhere ? ` on ${r.api}` : ""}: name the template by id or name instead (\`${runVia("templateList")}\` lists them)`);
    const own = await ownTemplate(r, link.template_id);
    if (!own) throw notFound(`${SIDECAR} links ${ref} to template ${link.template_id}, which is not in your account`);
    return { ...own, file: ref };
  }
  if (UUID.test(ref)) {
    const id = ref.toLowerCase();
    const own = await ownTemplate(r, id);
    if (own) return own;
    const item = (await fromOthers(r)).items.find((i) => str(i.id) === id);
    if (item) return { own: false, id, name: str(item.name) ?? id, item };
    throw notFound(`no template ${id} in your account or among the templates you got`);
  }
  const named = (items: Record<string, unknown>[]) => {
    const exact = items.filter((i) => i.name === ref);
    return exact.length ? exact : items.filter((i) => typeof i.name === "string" && i.name.toLowerCase() === ref.toLowerCase());
  };
  const ambiguous = (items: Record<string, unknown>[]) => new CommandError("ambiguous", `${items.length} templates are named "${ref}": name one by id (${items.map((i) => safe(i.id)).join(", ")})`, { details: { candidates: items.map((i) => ({ id: i.id, name: i.name })) }, next: runVia("templateView", String(items[0]!.id)) });
  const mine = named(await allPages(r, "templates"));
  if (mine.length > 1) throw ambiguous(mine);
  if (mine.length === 1) {
    const own = await ownTemplate(r, String(mine[0]!.id));
    if (own) return own;
  }
  const theirs = named((await fromOthers(r)).items);
  if (theirs.length > 1) throw ambiguous(theirs);
  if (theirs.length === 1) return { own: false, id: String(theirs[0]!.id), name: String(theirs[0]!.name), item: theirs[0]! };
  throw notFound(`no template named "${ref}"`);
}

/** The versions anyone may pull: all of the owner's; of someone else's, the released one. */
async function versionsOfFound(r: Reader, t: Found): Promise<VersionInfo[]> {
  if (t.own) return versionsOf(await allPages(r, "versions", { template_id: t.id }));
  const released = obj(t.item.released);
  const id = str(released?.version_id);
  // A template no longer available to you (public_id null) shows only what your own widgets pin: nothing to pull.
  if (!id || t.item.public_id === null) return [];
  return [{ id, number: str(released?.number) ?? null, released: true, hash: str(released?.hash) }];
}

const releasedIdOf = (t: Found) => str(obj(t.own ? t.template.released : t.item.released)?.version_id) ?? null;
const kindsOf = (v: unknown) => (Array.isArray(v) ? v.filter((k) => typeof k === "string") as string[] : []);
const authorOf = (item: Record<string, unknown>) => {
  const author = obj(item.author);
  return author?.by_aivi ? "Aivi" : str(author?.display_name) ?? null;
};

// template list -----------------------------------------------------------------------

/** A template of yours in a listing: its card, and its owner's view when that could be read. */
interface Listed { card: Record<string, unknown>; template?: Record<string, unknown> }

/**
 * The rows `owner` names. With the token, one `GET /templates?owner=` walk to
 * the last page; through the phone, whose Aivi reads only your own list, that
 * list and the Library's `from_others`. Your own come with their owner's view
 * (the list has no versions); in `any`, each item's `mine` says whose it is.
 */
async function listed(r: Reader, owner: ListOwner): Promise<{ own: Listed[]; theirs: Record<string, unknown>[]; unavailable?: string }> {
  const viewed = (cards: Record<string, unknown>[]) =>
    pool(cards, r.parallel, async (card): Promise<Listed> => ({ card, template: (await ownTemplate(r, String(card.id)))?.template }));
  if (owner === "others") {
    const others = await fromOthers(r);
    return { own: [], theirs: others.items, unavailable: others.unavailable };
  }
  if (owner === "mine" || r.via === "phone") {
    const own = await viewed(await allPages(r, "templates"));
    if (owner === "mine") return { own, theirs: [] };
    const others = await fromOthers(r);
    return { own, theirs: others.items, unavailable: others.unavailable };
  }
  let items: Record<string, unknown>[];
  try {
    items = await allPages(r, "templates", { owner: "any" });
  } catch (e) {
    // The server's switch: others' templates are off, yours are not.
    if (!(e instanceof ApiError && e.code === "rendering_disabled")) throw e;
    return { ...(await listed(r, "mine")), unavailable: "rendering_disabled" };
  }
  return { own: await viewed(items.filter((i) => i.mine === true)), theirs: items.filter((i) => i.mine !== true) };
}

async function templateList(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, { all: { type: "boolean" }, owner: { type: "string" }, via: { type: "string" } });
  if (positionals.length) throw usage(`\`${carryVia(COMMAND.templateList)}\` takes no argument; \`${carryVia(`${COMMAND.templateView} <template>`)}\` shows one template and its versions`);
  const given = values.owner as string | undefined;
  if (given !== undefined && !LIST_OWNERS.includes(given as ListOwner)) throw notOneOf("owner", given, LIST_OWNERS);
  if (values.all && given !== undefined && given !== "any") throw usage("--all is --owner any: give one of them");
  const owner: ListOwner = values.all ? "any" : ((given as ListOwner | undefined) ?? "mine");
  const withMine = owner !== "others";
  const withOthers = owner !== "mine";
  const r = await reader(viaOf(values), withOthers ? ["templates", "template", "library"] : ["templates", "template"]);
  const found = await listed(r, owner);
  const mine = found.own.map(({ card, template: view }) => {
    const id = String(card.id);
    const template = view ?? card;
    const newest = versionsOf(template.versions)[0];
    const released = obj(template.released);
    return {
      id, name: str(template.name) ?? id, owned: true, kinds: kindsOf(template.kinds),
      latest: newest ? { id: newest.id, number: newest.number, released: newest.released, created_at: newest.created_at ?? null } : null,
      released: released ? { version_id: str(released.version_id) ?? null, number: str(released.number) ?? null } : null,
      visibility: str(template.visibility) ?? null,
      updated_at: str(template.updated_at) ?? null,
    };
  });
  const theirs = found.theirs.map((item) => {
    const released = obj(item.released);
    return {
      id: String(item.id), name: str(item.name) ?? String(item.id), owned: false, author: authorOf(item), kinds: kindsOf(item.kinds),
      released: released ? { version_id: str(released.version_id) ?? null, number: str(released.number) ?? null } : null,
      available: item.public_id !== null,
      update_available: item.update_available === true,
    };
  });
  if (json) {
    emit({
      status: "ok", via: r.via, api: r.api, owner,
      ...(withMine ? { templates: mine } : {}),
      ...(withOthers ? { from_others: theirs, ...(found.unavailable ? { from_others_unavailable: found.unavailable } : {}) } : {}),
    });
    return 0;
  }
  if (!mine.length && !theirs.length) {
    if (owner === "others") err(found.unavailable ? "templates from others: none while custom templates are off on the server" : "none of your widgets or activities uses someone else's template");
    else err(`no templates yet${withOthers ? "" : ` (\`${carryVia(`${COMMAND.templateList} --all`)}\` also lists the ones you got from others)`}; create one with \`${carryVia(`${COMMAND.push} <file> --new`)}\``);
    return 0;
  }
  if (mine.length) {
    const rows = [["NAME", "ID", "LATEST", "RELEASED", "KIND", "UPDATED"]];
    for (const t of mine) rows.push([safe(t.name), t.id, t.latest ? (t.latest.released ? safe(t.latest.number) : "draft") : "-", safe(t.released?.number ?? "-"), t.kinds.join(",") || "-", shortTime(t.updated_at)]);
    for (const line of table(rows)) out(line);
  }
  if (withOthers) {
    if (theirs.length) {
      if (mine.length) out("");
      out("From others (only their released version can be pulled):");
      const rows = [["NAME", "ID", "RELEASED", "KIND", "BY", ""]];
      for (const t of theirs) rows.push([safe(t.name), t.id, safe(t.released?.number ?? "-"), t.kinds.join(",") || "-", safe(t.author ?? "-"), t.available ? (t.update_available ? "update available" : "") : "no longer available"]);
      for (const line of table(rows)) out(line);
    } else if (found.unavailable) err("templates from others: none while custom templates are off on the server");
  }
  err(`(via ${viaText(r)}) \`${carryVia(`${COMMAND.templateView} <name|id>`)}\` lists a template's versions; \`${carryVia(`${COMMAND.pull} <name|id>`)}\` writes one to a file`);
  return 0;
}

// template view -----------------------------------------------------------------------

async function templateView(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, { via: { type: "string" } });
  const ref = onePositional(positionals, "template (its name, its id, or a file linked to it)");
  const r = await reader(viaOf(values), ["templates", "template", "versions", "library"]);
  const t = await findTemplate(r, ref);
  const releasedId = releasedIdOf(t);
  const list = withBreaking(await versionsOfFound(r, t)).map((v) => ({ ...v, current: v.id === releasedId }));
  if (json) {
    emit({ status: "ok", via: r.via, api: r.api, template: { id: t.id, name: t.name, owned: t.own, ...(t.own ? {} : { author: authorOf(t.item) }) }, versions: list });
    return 0;
  }
  out(`${safe(t.name)} (${t.id})${t.own ? "" : `, by ${safe(authorOf(t.item) ?? "someone else")}: only its released version can be pulled`}`);
  if (!list.length) {
    out(t.own ? `  no saved versions: \`${carryVia(`${COMMAND.link} <file> ${t.id}`)}\`, then \`${carryVia(`${COMMAND.push} <file>`)}\`, saves one` : "  nothing to pull: it is no longer available to you");
    return 0;
  }
  const rows = [["VERSION", "ID", "CREATED", "STATE", "BREAKING"]];
  for (const v of list) {
    rows.push([v.number ?? "draft", v.id, shortTime(v.created_at), v.released ? (v.current ? "released (current)" : "released") : "draft", v.breaking === null ? "-" : v.breaking ? "yes" : "no"]);
  }
  for (const line of table(rows)) out(line);
  err(`\`${carryVia(`${COMMAND.pull} ${t.own ? "<name|id>" : t.id} --version <VERSION|ID>`)}\` writes one to a file`);
  return 0;
}

// template edit -----------------------------------------------------------------------

/** The flags of `template edit`, by the field each sets: "" clears an optional one. */
const EDITS = { name: "name", subtitle: "subtitle", description: "description", category: "category" } as const;

async function templateEdit(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, { name: { type: "string" }, subtitle: { type: "string" }, description: { type: "string" }, category: { type: "string" } });
  const ref = onePositional(positionals, "template (its name, its id, or a file linked to it)");
  const body: { name?: string; subtitle?: string | null; description?: string | null; category?: string | null } = {};
  for (const [flag, field] of Object.entries(EDITS) as [keyof typeof EDITS, (typeof EDITS)[keyof typeof EDITS]][]) {
    const given = values[flag] as string | undefined;
    if (given === undefined) continue;
    if (field === "name") {
      if (!given.trim()) throw usage("--name can't be empty: a template always has a name");
      body.name = given;
    } else {
      body[field] = given === "" ? null : given;
    }
  }
  if (!Object.keys(body).length) throw usage("give at least one of --name, --subtitle, --description or --category");
  if (typeof body.category === "string" && !/^[a-z][a-z0-9_-]{0,31}$/.test(body.category))
    throw new CommandError("unknown_category", `"${safe(body.category)}" is not a category slug: \`${COMMAND.categories}\` lists them (the slug, not the name)`, { next: COMMAND.categories });
  const r = await reader("token", ["templates", "template"]);
  const t = await findTemplate(r, ref);
  if (!t.own) throw notFound(`${ref} is someone else's template: you can edit only your own`);
  const template = await client().updateTemplate(t.id, body);
  const category = obj(template.category);
  if (json) {
    emit({ status: "ok", template_id: t.id, name: str(template.name) ?? t.name, subtitle: template.subtitle ?? null, description: template.description ?? null, category: category ? { slug: str(category.slug) ?? null, name: str(category.name) ?? null } : null });
    return 0;
  }
  out(`${safe(str(template.name) ?? t.name)} (${t.id}) is saved`);
  if ("category" in body) out(category ? `  category: ${safe(category.name)} (${safe(category.slug)})` : "  no category");
  return 0;
}

// categories --------------------------------------------------------------------------

async function categories(args: string[]): Promise<number> {
  const { positionals } = parse(args, {});
  if (positionals.length) throw usage(`\`${COMMAND.categories}\` takes no argument`);
  const c = client();
  const answer = await c.categories();
  const items = (Array.isArray(answer.items) ? answer.items : []).map(obj).filter((x) => x !== undefined).map((x) => {
    const counts = obj(x.counts);
    return {
      slug: str(x.slug) ?? "", name: str(x.name) ?? "", summary: str(x.summary) ?? null,
      widgets: typeof counts?.widget === "number" ? counts.widget : 0,
      activities: typeof counts?.activity === "number" ? counts.activity : 0,
    };
  });
  if (json) {
    emit({ status: "ok", api: c.api, categories: items });
    return 0;
  }
  const rows = [["SLUG", "NAME", "WIDGETS", "ACTIVITIES"]];
  for (const x of items) rows.push([safe(x.slug), safe(x.name), String(x.widgets), String(x.activities)]);
  for (const line of table(rows)) out(line);
  err(`\`${COMMAND.templateEdit} <name|id> --category <SLUG>\` files one of your templates under one`);
  return 0;
}

// pull --------------------------------------------------------------------------------

/** What is on disk at `path`: its bytes, or undefined when nothing is there. Never follows a symlink to read. */
function existing(path: string): Buffer | undefined {
  let st;
  try { st = lstatSync(path); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw input(`cannot read ${path}: ${(e as Error).message}`);
  }
  if (!st.isFile()) throw new CommandError("file_exists", `${path} exists and is not a plain file; pull to another path with --out`);
  return readFileSync(path);
}

async function pull(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, {
    version: { type: "string" }, out: { type: "string" }, values: { type: "boolean" }, force: { type: "boolean" }, via: { type: "string" },
  });
  const ref = onePositional(positionals, "template (its name, its id, or a file linked to it)");
  const spec = values.version as string | undefined;
  if (spec !== undefined && !isVersionSpec(spec)) throw usage("--version takes a version number (1.2), a version id, `latest` or `released`");
  if (values.out !== undefined && (typeof values.out !== "string" || values.out === "")) throw usage("--out takes a file name");
  const force = !!values.force;
  const r = await reader(viaOf(values), ["templates", "template", "versions", "library", "source"]);
  const t = await findTemplate(r, ref);
  const list = await versionsOfFound(r, t);
  const releasedId = releasedIdOf(t);
  const version = pickVersion(list, t.own ? spec : spec ?? "released", releasedId);
  if (!version) {
    if (!list.length)
      throw new CommandError("version_not_available", t.own ? `${t.name} has no saved versions yet` : `${t.name} is no longer available to you; nothing to pull`);
    throw new CommandError("version_not_available", t.own
      ? `${t.name} has no version ${spec}: \`${runVia("templateView", t.id)}\` lists them`
      : `only the released version (${list[0]!.number}) of someone else's template can be pulled`, { next: runVia("templateView", t.id) });
  }
  const source = await r.read("source", { version_id: version.id });
  const text = str(source.source);
  const hash = str(source.hash);
  if (text === undefined || hash === undefined) throw new ApiError("bad_answer", "the answer has no source");
  const bytes = Buffer.from(text, "utf8");
  // The text must be the saved version: its SHA-256 is the hash the version was listed with.
  if (sha256(bytes) !== hash || (version.hash !== undefined && version.hash !== hash) || str(source.version_id) !== version.id)
    throw new CommandError("hash_mismatch", messageFor("hash_mismatch"));

  const file = resolve(typeof values.out === "string" ? values.out : t.file ?? fileNameFor(t.name));
  refuseSidecar(file);
  if (!existsSync(dirname(file))) throw input(`${dirname(file)} does not exist`);
  const sample = obj(t.own ? t.template.sample_values : t.item.sample_values) ?? {};
  const writes: { path: string; bytes: Buffer }[] = [{ path: file, bytes }];
  if (values.values) writes.push({ path: valuesPathFor(file), bytes: Buffer.from(JSON.stringify(sample, null, 2) + "\n") });
  // Checked before anything is written: both files or neither.
  const changed = writes.map((w) => {
    const now = existing(w.path);
    return { ...w, existed: now !== undefined, same: now !== undefined && now.equals(w.bytes) };
  });
  // The sidecar too: one that can't be read (a symlink, not JSON) refuses the pull before any file is written.
  const links = readSidecar(file);
  const blocking = changed.filter((w) => w.existed && !w.same);
  if (blocking.length && !force) {
    // `next` writes beside it, never over it: what is there may be work nobody saved.
    const beside = join(dirname(file), `${basename(file, extname(file))}-${version.released && version.number ? version.number : "draft"}.json`);
    // `--out=PATH` in one argument: a file name that starts with a dash stays a value.
    const shown = relative(process.cwd(), beside);
    const elsewhere = again("pull", args, { "--out": true, "--force": false }, [`--out=${shown.startsWith("..") ? beside : shown}`]);
    throw new CommandError("file_exists", `${blocking.map((w) => w.path).join(" and ")} already ${blocking.length > 1 ? "exist" : "exists"} with other content: write it beside, with \`${elsewhere}\`, or replace ${blocking.length > 1 ? "them" : "it"} with --force (what is there now is lost)`, { next: elsewhere, details: { paths: blocking.map((w) => w.path) } });
  }
  for (const w of changed) if (!w.same) writeFileAtomic(w.path, w.bytes, 0o644);
  // Your own template: linked like a save of this version, so `push` and `release` know it.
  // Someone else's: a link the file had is dropped, or a later push would put their
  // template into the one it was linked to.
  const sidecar = t.own ? writeLink(file, { template_id: t.id, api: r.api, version_id: version.id, hash, saved_at: version.created_at ?? new Date().toISOString() }, links) : null;
  const unlinked = t.own ? undefined : removeLink(file, links);
  const valuesFile = values.values ? valuesPathFor(file) : null;
  if (json) {
    emit({
      status: "ok", via: r.via, api: r.api,
      template: { id: t.id, name: t.name, owned: t.own, ...(t.own ? {} : { author: authorOf(t.item) }) },
      version: { id: version.id, number: version.number, released: version.released, hash },
      files: { template: file, values: valuesFile }, unchanged: changed.every((w) => w.same), sidecar,
      unlinked: unlinked?.template_id ?? null,
    });
    return 0;
  }
  const label = `${safe(t.name)} ${version.released ? safe(version.number) : "draft"}`;
  out(`${changed[0]!.same ? "unchanged" : "wrote"} ${safe(file)}: ${label} (${version.id})`);
  if (valuesFile) out(`${changed[1]!.same ? "unchanged" : "wrote"} ${safe(valuesFile)}: its sample values`);
  if (t.own) err(`linked in ${safe(sidecar)}: \`${runVia("push", fileArg(file))}\` saves your edits as a new draft of it`);
  else if (unlinked) err(`${safe(basename(file))} is no longer linked to template ${safe(unlinked.template_id)}: it now holds someone else's template`);
  if (!t.own) err(`this is ${safe(authorOf(t.item) ?? "someone else")}'s template: \`${runVia("push", fileArg(file), "--new")}\` saves your edits as a template of your own`);
  return 0;
}

// link ---------------------------------------------------------------------------------

async function link(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, { via: { type: "string" } });
  if (positionals.length !== 2) throw usage("name a template file and a template: aivi link <file> <TEMPLATE>");
  const [file, ref] = positionals as [string, string];
  refuseSidecar(file);
  if (!existsSync(file)) throw input(`${file} does not exist`);
  const r = await reader(viaOf(values), ["templates", "template"]);
  if (resolve(ref) === resolve(file)) throw usage("name the template to link to, not the file itself");
  const t = await findTemplate(r, ref);
  if (!t.own) throw new CommandError("not_owned", `${t.name} is someone else's template; a file can only be linked to one of yours. \`${runVia("push", fileArg(file), "--new")}\` saves it as a template of your own`, { next: runVia("push", fileArg(file), "--new") });
  const before = linkOf(file, r.api).link;
  // A link to the same template keeps what was saved from the file; another one starts fresh.
  const keep = before && before.template_id === t.id ? before : undefined;
  const sidecar = writeLink(file, { ...(keep ?? {}), template_id: t.id, api: r.api });
  if (json) {
    emit({ status: "ok", via: r.via, api: r.api, file, template: { id: t.id, name: t.name }, sidecar, replaced: before && !keep ? before.template_id : null });
    return 0;
  }
  out(`linked ${safe(file)} to ${safe(t.name)} (${t.id})${before && !keep ? `, instead of ${safe(before.template_id)}` : ""}`);
  err(`\`${runVia("push", fileArg(file))}\` saves it as a new draft of ${safe(t.name)}`);
  return 0;
}

// docs -----------------------------------------------------------------------------------

/**
 * The topics a name that is none probably means, closest first: one a typo
 * away (`hstak`), then those that share a word with it (`progress`
 * gives `progress_bar` and `progress_ring`). At most 8.
 */
export function docSuggestions(name: string, topics: string[]): string[] {
  const close = suggest(name, topics);
  const words = name.split(/[_\-\s]+/).filter((w) => w.length > 2);
  const near = topics.filter((k) => words.some((w) => k.split(/[_-]/).includes(w)));
  return [...new Set([...(close === undefined ? [] : [close]), ...near])].slice(0, 8);
}

async function docs(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, { open: { type: "boolean" }, path: { type: "boolean" }, list: { type: "boolean" } });
  if (positionals.length > 1) throw usage("docs takes at most one topic");
  if (values.list && positionals.length) throw usage("pass a topic or --list, not both");
  try {
    const base = docsUrl();
    const topic = positionals[0];
    if (values.list) {
      const { topics } = await docsIndex({ base });
      if (json) emit({ status: "ok", topics });
      else {
        const width = Math.max(...topics.map((t) => t.topic.length)) + 2;
        for (const t of topics) out(`${t.topic.padEnd(width)}${t.kind.padEnd(10)}${t.summary}`);
      }
      return 0;
    }
    if (topic !== undefined) {
      const { topics, aliases } = await docsIndex({ base });
      const names = topics.map((t) => t.topic);
      const key = topic.toLowerCase().replace(/^`|`$/g, "");
      const name = aliases[key] ?? key;
      if (!names.includes(name)) {
        const suggestions = docSuggestions(key, names);
        // One close name is the topic meant, run as is; several are for you to pick from.
        const next = suggestions.length === 1 ? `${COMMAND.docs} ${suggestions[0]}` : `${COMMAND.docs} --list`;
        throw new CommandError("not_found", `no docs topic "${topic}"${suggestions.length ? `; did you mean: ${suggestions.join(", ")}` : ""}. \`aivi docs --list\` lists them`, { next, details: { suggestions } });
      }
      const text = await docsTopic(name, { base });
      if (json) emit({ status: "ok", topic, text });
      else out(text);
      return 0;
    }
    const where = { url: topicsUrl(base), reference: referenceUrl(base), cache: cacheDir(base) };
    if (json) { emit({ status: "ok", ...where }); return 0; }
    if (values.path) {
      out(`${where.url}: what \`aivi docs\` prints, one Markdown file per topic (index.json lists them)`);
      out(`${where.reference}: the reference as web pages; \`aivi docs --open\` opens it`);
      out(`${where.cache}: the copy kept for offline use`);
      return 0;
    }
    if (values.open) {
      const [command, ...rest] = process.platform === "darwin" ? ["open"] : process.platform === "win32" ? ["cmd", "/c", "start", ""] : ["xdg-open"];
      const child = spawn(command!, [...rest, where.reference], { detached: true, stdio: "ignore" });
      child.on("error", () => err(`could not open a browser; the reference is at ${where.reference}`));
      child.unref();
      err(`opening ${where.reference}`);
      return 0;
    }
    out(await datasheet({ base }));
    return 0;
  } catch (e) {
    if (!(e instanceof DocsError)) throw e;
    if (e.code === "usage") throw usage(e.message);
    throw new CommandError(e.code, e.message);
  }
}

/** Runs one of the template and account commands (`push`, `template list`); prints its own errors and returns the exit code. */
export function templateCommand(command: string, given: string[], usageText: string): Promise<number> {
  return runCommand(command, given, usageText, async (args) => {
    switch (command) {
      case "login": return await login(args);
      case "logout": return logout(args);
      case "whoami": return await whoami(args);
      case "validate": return await validate(args);
      case "push": return await push(args);
      case "release": return await release(args);
      case "pull": return await pull(args);
      case "link": return await link(args);
      case "template list": return await templateList(args);
      case "template view": return await templateView(args);
      case "template edit": return await templateEdit(args);
      case "categories": return await categories(args);
      case "docs": return await docs(args);
      default: throw usage(`unknown command "${command}"`);
    }
  });
}

/**
 * Runs `body` as a command of this kind: `--json` and `--as aivi` read
 * first, its errors printed as every template command prints them, and
 * the exit code returned. `asAivi: "always"` is for a command that only
 * ever acts for Aivi (the staff CLI's): `--as aivi` may be
 * given and changes nothing.
 */
export async function runCommand(command: string, given: string[], usageText: string, body: (args: string[]) => number | Promise<number>, options: { asAivi?: "always" } = {}): Promise<number> {
  json = given.includes("--json");
  current = { command, args: given };
  try {
    const args = takeAs(command, given, options.asAivi === "always");
    current = { command, args };
    return await body(args);
  } catch (e) {
    if (e instanceof UnsafePathError) {
      printError(e instanceof ConfigDirError ? new CommandError(e.code, e.message) : input(e.message));
      return 2;
    }
    if (e instanceof CommandError) {
      printError(e);
      if (e.showUsage && !json) err(`\n${usageText}`);
      return e.exit;
    }
    if (e instanceof PreviewError) {
      printError(new CommandError(e.code, e.message));
      return exitFor(e.code);
    }
    if (e instanceof ApiError) {
      printError(e);
      return e.code === "usage" ? 2 : exitFor(e.code);
    }
    if (json) emit({ status: "error", error: { code: "internal", message: String((e as Error)?.message ?? e) } });
    else err(safe(String((e as Error)?.stack ?? e)).replaceAll("\\u000a", "\n"));
    return exitFor("internal");
  }
}

// For the staff CLI ------------------------------------------------------------------
//
// What a command of Aivi's staff CLI needs to read templates, act for
// Aivi, print and refuse exactly as these commands do; published as
// `@getaivi/cli/staff` (staff.ts). Run it with `runCommand`, which sets the
// state these read (--json, --as aivi).

export { CommandError, client, emit, findTemplate, notFound, onePositional, out, parse, reader, str, usage, viaOf };
/** Whether the command being run (`runCommand`) prints JSON. */
export const isJson = () => json;
