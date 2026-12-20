// Where `aivi docs` gets the language reference: the docs site publishes
// what it prints, one plain Markdown file per topic, at
// <docs>/custom-templates/topics/ (index.json, datasheet.md, <topic>.md;
// generated when the site is built). aivi fetches a file when
// it needs it and keeps a copy in its config folder, so it works offline
// after the first time and asks again (If-None-Match) at most every few
// minutes. AIVI_DOCS_URL points it at another copy of the site: a preview
// deploy, or `npm run dev` in the docs.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { configDir, privateConfigDir } from "./config.ts";
import { writeFileAtomic } from "./files.ts";

/** The docs site `aivi docs` reads, unless AIVI_DOCS_URL names another. */
export const DOCS_URL = "https://docs.getaivi.app";
/** The index.json version this aivi reads. */
export const INDEX_VERSION = 1;
/** A copy younger than this is used without asking the site. */
export const FRESH_MS = 10 * 60_000;
/** How long one request may take before the copy (if any) is used. */
export const TIMEOUT_MS = 8_000;

/** A topic name as the site publishes them; also a file name in the copy. */
const TOPIC_NAME = /^[a-z0-9][a-z0-9_-]*$/;

/** The reference could not be fetched and there is no copy, or AIVI_DOCS_URL is not a URL. */
export class DocsError extends Error {
  readonly code: "docs_unavailable" | "usage";
  constructor(code: "docs_unavailable" | "usage", message: string) {
    super(message);
    this.code = code;
  }
}

/** What `aivi docs --list` lists: each topic, its kind and one line on it. */
export interface DocTopic { topic: string; kind: string; summary: string }
export interface DocsIndex { topics: DocTopic[]; aliases: Record<string, string> }

/**
 * A text file with LF line ends (the guide, a Windows checkout has CRLF):
 * everything that reads it splits and matches on `\n`.
 */
export function readDoc(path: string): string {
  return readFileSync(path, "utf8").replace(/\r\n?/g, "\n");
}

/** The docs site: AIVI_DOCS_URL (http or https), else docs.getaivi.app; no trailing slash. */
export function docsUrl(env: NodeJS.ProcessEnv = process.env): string {
  const given = env.AIVI_DOCS_URL?.trim();
  if (!given) return DOCS_URL;
  let url: URL;
  try { url = new URL(given); } catch { url = new URL("invalid:"); }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new DocsError("usage", `AIVI_DOCS_URL must be an http or https URL of the docs site, like ${DOCS_URL}; it is "${given}"`);
  return url.href.replace(/\/+$/, "");
}

/** Where the topic files are. */
export const topicsUrl = (base = docsUrl()) => `${base}/custom-templates/topics/`;
/** The reference as web pages, for people. */
export const referenceUrl = (base = docsUrl()) => `${base}/custom-templates/reference/`;

/** The folder holding the copy of `base`'s files: one per site, inside the config folder. */
export function cacheDir(base = docsUrl(), dir = configDir()): string {
  return join(dir, "cache", "docs", createHash("sha256").update(base).digest("hex").slice(0, 16));
}

interface Meta { etag?: string; checked: number }

export interface FetchOptions {
  base?: string;
  /** The config folder; the copy lives in it. */
  dir?: string;
  now?: () => number;
}

/**
 * One file of the topics folder (`index.json`, `datasheet.md`,
 * `hstack.md`): the copy when it is fresh, else the site's (and the copy
 * updated), else the copy however old. Throws DocsError when there is
 * neither.
 */
export async function docsFile(name: string, options: FetchOptions = {}): Promise<string> {
  if (!/^[a-z0-9][a-z0-9_-]*\.(md|json)$/.test(name)) throw new Error(`not a docs file: ${name}`);
  const base = options.base ?? docsUrl();
  const now = options.now ?? Date.now;
  const url = topicsUrl(base) + name;
  const folder = copyFolder(base, options.dir);
  const file = folder === undefined ? undefined : join(folder, name);
  const cached = file !== undefined && existsSync(file) ? readDoc(file) : undefined;
  const meta = cached === undefined ? undefined : readMeta(`${file}.meta`);
  if (cached !== undefined && meta && now() - meta.checked >= 0 && now() - meta.checked < FRESH_MS) return cached;
  let why: string;
  try {
    const response = await fetch(url, {
      headers: { accept: name.endsWith(".json") ? "application/json" : "text/markdown, text/plain", ...(cached !== undefined && meta?.etag ? { "if-none-match": meta.etag } : {}) },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status === 304 && cached !== undefined) {
      save(file, undefined, { etag: meta?.etag, checked: now() });
      return cached;
    }
    if (response.ok) {
      const text = (await response.text()).replace(/\r\n?/g, "\n");
      save(file, text, { etag: response.headers.get("etag") ?? undefined, checked: now() });
      return text;
    }
    why = `HTTP ${response.status}`;
  } catch (e) {
    const error = e as Error & { cause?: { code?: string } };
    why = error.name === "TimeoutError" ? `no answer in ${TIMEOUT_MS / 1000} s` : error.cause?.code ?? error.message;
  }
  if (cached !== undefined) return cached;
  const elsewhere = process.env.AIVI_DOCS_URL?.trim()
    ? "AIVI_DOCS_URL names that site; unset it for docs.getaivi.app"
    : "check the network and run it again, or set AIVI_DOCS_URL to another copy of the docs site";
  throw new DocsError("docs_unavailable", `could not get the language reference from ${url} (${why}), and this computer has no copy of it from before; ${elsewhere}. On the web: ${referenceUrl(base)}`);
}

/** The topics and the other words they answer to. */
export async function docsIndex(options: FetchOptions = {}): Promise<DocsIndex> {
  const base = options.base ?? docsUrl();
  const text = await docsFile("index.json", options);
  let index: { version?: unknown; topics?: unknown; aliases?: unknown };
  try { index = JSON.parse(text); } catch { index = {}; }
  if (index.version !== INDEX_VERSION) {
    const newer = typeof index.version === "number" && index.version > INDEX_VERSION;
    throw new DocsError("docs_unavailable", newer
      ? `the language reference at ${topicsUrl(base)} is in a newer format than this aivi reads; update aivi (npm install -g @getaivi/cli). On the web: ${referenceUrl(base)}`
      : `${topicsUrl(base)}index.json is not the index of the language reference. On the web: ${referenceUrl(base)}`);
  }
  const topics = (Array.isArray(index.topics) ? index.topics : [])
    .filter((t): t is DocTopic => !!t && typeof t.topic === "string" && TOPIC_NAME.test(t.topic) && typeof t.kind === "string" && typeof t.summary === "string")
    .map((t) => ({ topic: t.topic, kind: t.kind, summary: t.summary }));
  const aliases: Record<string, string> = {};
  if (index.aliases && typeof index.aliases === "object")
    for (const [word, topic] of Object.entries(index.aliases)) if (typeof topic === "string") aliases[word] = topic;
  return { topics, aliases };
}

/** What `aivi docs <topic>` prints; `topic` is one the index lists. */
export async function docsTopic(topic: string, options: FetchOptions = {}): Promise<string> {
  if (!TOPIC_NAME.test(topic)) throw new Error(`not a topic name: ${topic}`);
  return (await docsFile(`${topic}.md`, options)).trimEnd();
}

/** What `aivi docs` prints: the datasheet. */
export async function datasheet(options: FetchOptions = {}): Promise<string> {
  return (await docsFile("datasheet.md", options)).trimEnd();
}

/** The copy's folder, made if need be; undefined when the config folder can't be used (then nothing is kept). */
function copyFolder(base: string, dir = configDir()): string | undefined {
  try {
    privateConfigDir(dir);
    const folder = cacheDir(base, dir);
    mkdirSync(folder, { recursive: true });
    return folder;
  } catch {
    return undefined;
  }
}

function readMeta(path: string): Meta | undefined {
  try {
    const meta = JSON.parse(readFileSync(path, "utf8")) as Meta;
    return typeof meta.checked === "number" ? meta : undefined;
  } catch {
    return undefined;
  }
}

/** Keeps a file and when it was checked; a copy that can't be written is skipped. */
function save(file: string | undefined, text: string | undefined, meta: Meta): void {
  if (file === undefined) return;
  try {
    if (text !== undefined) writeFileAtomic(file, text, 0o644);
    writeFileAtomic(`${file}.meta`, JSON.stringify(meta), 0o644);
  } catch { /* fetched, not kept */ }
}
