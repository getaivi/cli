// The template API on Aivi's public API: API token auth, the paths and
// shapes of its messages (test/fixtures/spec/wire has examples).
import { join } from "node:path";
import { unlinkSync } from "node:fs";
import { configDir, privateConfigDir } from "./config.ts";
import { readPrivateFile, writeFileAtomic } from "./files.ts";
import { VERSION } from "./server.ts";

export const DEFAULT_API = "https://api.getaivi.app";
const CREDENTIALS = "credentials.json";
const REQUEST_TIMEOUT_MS = 30_000;
// Answers are small (a version with its body is under 200 KB); anything
// far larger is not the API.
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;

/** An API problem with a stable `code` for --json and an exit code. */
export class ApiError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly retryAfter?: number;
  /** The coded error's body as the API sent it (errors, warnings, summary, ...). */
  readonly body?: Record<string, unknown>;
  constructor(code: string, message: string, extra: { status?: number; retryAfter?: number; body?: Record<string, unknown> } = {}) {
    super(message);
    this.code = code;
    this.status = extra.status;
    this.retryAfter = extra.retryAfter;
    this.body = extra.body;
  }
}

/** The API base URL: https, except on this machine (a local backend or a test server). */
export function checkApiUrl(text: string): string {
  let url: URL;
  try { url = new URL(text); } catch { throw new ApiError("usage", `${text} is not a URL`); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local))
    throw new ApiError("usage", `the API URL must be https (plain http only for localhost): ${text}`);
  if (url.username || url.password || url.search || url.hash) throw new ApiError("usage", `the API URL must be a plain origin and path: ${text}`);
  return url.href.replace(/\/+$/, "");
}

/** What an API token can be: printable ASCII without spaces, so it is safe in a header. */
export function isToken(value: string): boolean {
  return /^[\x21-\x7e]{1,512}$/.test(value);
}

/** `text` with every credential replaced, for messages built from errors that may quote a request. */
export function redact(text: string, ...secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join("<token>");
    // A header value is also quoted after trimming, or line by line.
    for (const part of secret.split(/[\r\n]+/).map((p) => p.trim()).filter((p) => p.length >= 4)) out = out.split(part).join("<token>");
  }
  return out;
}

export interface Credentials { api: string; token: string }

/** The token saved by `aivi login`; undefined when there is none. Throws when the file is unsafe. */
export function loadCredentials(dir = configDir()): Credentials | undefined {
  const raw = readPrivateFile(join(privateConfigDir(dir), CREDENTIALS));
  if (!raw) return undefined;
  try {
    const data = JSON.parse(raw.toString("utf8")) as { api?: unknown; token?: unknown };
    if (typeof data.api === "string" && typeof data.token === "string" && isToken(data.token)) return { api: data.api, token: data.token };
  } catch { /* unreadable: as if logged out */ }
  return undefined;
}

export function saveCredentials(c: Credentials, dir = configDir()): string {
  const path = join(privateConfigDir(dir), CREDENTIALS);
  writeFileAtomic(path, JSON.stringify({ version: 1, api: c.api, token: c.token }, null, 2) + "\n", 0o600);
  return path;
}

/** Removes the saved token; true when there was one. */
export function deleteCredentials(dir = configDir()): boolean {
  try {
    unlinkSync(join(privateConfigDir(dir), CREDENTIALS));
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}

/** The API to talk to: `AIVI_API_URL`, else the one logged in to, else Aivi's. */
export function apiUrl(saved = loadCredentials()): string {
  return checkApiUrl(process.env.AIVI_API_URL || saved?.api || DEFAULT_API);
}

/**
 * The API and the token for it: `AIVI_TOKEN`, else the saved token, but
 * only for the API it was saved for, so a token is never sent anywhere
 * else.
 */
export function session(): { api: string; token: string } {
  const saved = loadCredentials();
  const api = apiUrl(saved);
  const fromEnv = process.env.AIVI_TOKEN;
  // Never quoted: a malformed value may be a secret pasted with extra lines.
  if (fromEnv && !isToken(fromEnv)) throw new ApiError("invalid_token", "AIVI_TOKEN is not an API token (it has spaces, line breaks or characters a token never has)");
  const token = fromEnv || (saved && saved.api === api ? saved.token : undefined);
  if (!token) {
    const other = saved && saved.api !== api ? ` (you are logged in to ${saved.api}, not ${api})` : "";
    throw new ApiError("not_logged_in", `not logged in${other}: run \`aivi login\`, or set AIVI_TOKEN`);
  }
  return { api, token };
}

// What each coded error means for the person at the terminal. The API's
// `detail` is shown when a code is not listed here.
const MESSAGES: Record<string, string> = {
  rendering_disabled: "custom templates are turned off on the server for now, so saving and releasing are refused; `aivi validate` still works",
  hash_mismatch: "what the server sent is not the saved version (its SHA-256 differs); nothing was written",
  checker_unavailable: "the server can't check templates right now",
  release_conflict: "other releases of this template kept landing at the same moment; run the release again",
  version_already_released: "this version is released already",
  version_not_found: "the template has no such version",
  version_not_released: "this version is not the released one",
  breaking_change_not_acknowledged: "nothing was released: this release breaks what your widgets send; add --acknowledge-breaking to release it and apply it anyway",
  template_invalid: "the template has errors",
  subscription_inactive: "this needs an Aivi plan, and this account has none. Plans start with a free week: start it in Aivi on the phone (Settings), then run this again",
  plan_required: "this needs an Aivi plan, and this account has none. Plans start with a free week: start it in Aivi on the phone (Settings), then run this again",
  sharing_disabled: "sharing is turned off on the server for now",
  display_name_required: "a display name is needed the first time a template is shared",
  declined: "nothing was done: it was declined on the phone",
  not_signed_in: "Aivi on the phone is not signed in: sign in there, or use `aivi login`",
  not_an_aivi_member: "--as aivi is only for Aivi's members, and this account is not one",
  not_aivis: "only Aivi's templates are listed in Discover",
  unknown_category: "no category has that slug: `aivi categories` lists them",
  category_required: "Discover browses by category: give the template one first (`aivi template edit <template> --category <slug> --as aivi`)",
  unavailable: "the phone could not reach Aivi's servers",
  media_unsupported: "Aivi takes PNG, JPEG and WebP pictures only, and the file's content must match its extension",
  media_invalid: "Aivi can't use this picture (an asset is stored losslessly in at most 128 KiB: use fewer colours or fewer pixels)",
  media_blocked: "this picture was taken down and can't be uploaded again",
  media_unavailable: "picture uploads are not available on the server right now; try again later",
  media_daily_limit: "Aivi takes 50 new pictures a day per account: try again tomorrow",
  sample_missing: "the phone didn't get a sample picture: send it again (the phone keeps pictures only while it is connected)",
  sample_invalid: "a sample picture didn't reach the phone intact: send it again",
  asset_invalid: "an asset file is not a still PNG within the asset limits (at most 512 KiB, 512 px a side and 160,000 pixels): export it smaller",
  samples_need_phone: "pictures are saved through the app: pair your phone and run `aivi push --via phone`",
  release_in_app: "Release in the Aivi app (Templates, your template, Release), or pair your phone and run this again.",
  renders_failed: "the phone couldn't prepare the template's previews; nothing was released: try again",
  renders_missing: "the phone couldn't prepare the template's previews; nothing was released: try again",
};

/**
 * A 402: the account has no Aivi plan, whatever code the server gave it.
 * Its code here is always `subscription_inactive` (exit 3), so a script or
 * an agent branches on one code; a different code from the server is kept
 * as `server_code`. The message says what to do: start the plan (a free
 * week) or renew it, in Aivi on the phone. `plan_offered`: the phone showed
 * its paywall and it was closed, so the plan can be started there on the
 * next try. Nothing here retries: the same command fails until the person
 * starts a plan.
 */
export function planError(status: number, body: Record<string, unknown> | undefined): ApiError {
  const code = typeof body?.code === "string" ? body.code : undefined;
  const ended = typeof body?.expired_at === "string" && /^\d{4}-\d{2}-\d{2}/.test(body.expired_at) ? body.expired_at.slice(0, 10) : undefined;
  const offered = body?.plan_offered === true;
  const kept = { ...(body ?? {}) };
  if (code !== undefined && code !== "subscription_inactive") kept.server_code = code;
  return new ApiError("subscription_inactive", planMessage(ended, offered), { status, body: kept });
}

/** What to tell the person when the account has no plan; `ended` is the day a plan ended. */
export function planMessage(ended: string | undefined, offered: boolean): string {
  if (ended !== undefined) {
    return offered
      ? `this account's Aivi plan ended on ${ended} and wasn't renewed on the phone. Renew it when the phone asks (run this again), or in Aivi's Settings`
      : `this account's Aivi plan ended on ${ended}. Renew it in Aivi on the phone (Settings), then run this again`;
  }
  return offered
    ? "this account needs an Aivi plan to save and release templates, and none was started on the phone. Plans start with a free week: start it when the phone asks (run this again), or in Aivi's Settings"
    : MESSAGES.subscription_inactive!;
}

/** The message for a coded error, as the token path shows it; `detail` when the code has none. */
export function messageFor(code: string, detail?: string): string {
  return MESSAGES[code] ?? detail ?? code;
}

export interface Account { subscription: { state: string; expires_at?: string | null; renews?: boolean; expired_at?: string } }

/** Who a member of Aivi acts as: `aivi` sends `X-Aivi-As: aivi` with every call (`--as aivi`). */
export type ActingAs = "aivi";

export class ApiClient {
  readonly api: string;
  private readonly token: string;
  readonly actingAs?: ActingAs;

  constructor(api: string, token: string, actingAs?: ActingAs) {
    this.api = checkApiUrl(api);
    // Checked before any header is built: fetch quotes a bad header value in its error.
    if (!isToken(token)) throw new ApiError("invalid_token", "that is not an API token (it has spaces, line breaks or characters a token never has)");
    this.token = token;
    this.actingAs = actingAs;
  }

  account(): Promise<Account> {
    return this.call("GET", "/account") as Promise<Account>;
  }

  validate(text: Uint8Array): Promise<Record<string, unknown>> {
    return this.call("POST", "/templates/validate", text) as Promise<Record<string, unknown>>;
  }

  /**
   * `POST /templates/validate?checks=1`: the template (its text) and up to
   * 16 checks of values or scenarios.
   */
  validateChecks(text: string, checks: ({ values: unknown; at?: string } | { scenario: string; at?: string })[]): Promise<Record<string, unknown>> {
    return this.call("POST", "/templates/validate?checks=1", JSON.stringify({ template: text, checks })) as Promise<Record<string, unknown>>;
  }

  createTemplate(body: { name: string }): Promise<Record<string, unknown>> {
    return this.call("POST", "/templates", JSON.stringify(body)) as Promise<Record<string, unknown>>;
  }

  /** `PATCH /templates/{id}`: the details sent replace the template's; null clears an optional one. */
  updateTemplate(id: string, body: { name?: string; subtitle?: string | null; description?: string | null; category?: string | null }): Promise<Record<string, unknown>> {
    return this.call("PATCH", `/templates/${encodeURIComponent(id)}`, JSON.stringify(body)) as Promise<Record<string, unknown>>;
  }

  /** `GET /template-categories`: every category a template can be filed under, in Discover's order. */
  categories(): Promise<Record<string, unknown>> {
    return this.call("GET", "/template-categories") as Promise<Record<string, unknown>>;
  }

  template(id: string): Promise<Record<string, unknown>> {
    return this.call("GET", `/templates/${encodeURIComponent(id)}`) as Promise<Record<string, unknown>>;
  }

  version(id: string, versionId: string): Promise<Record<string, unknown>> {
    return this.call("GET", `/templates/${encodeURIComponent(id)}/versions/${encodeURIComponent(versionId)}`) as Promise<Record<string, unknown>>;
  }

  /**
   * `GET /templates`: one page, oldest first, of your templates (`mine`, the
   * default), the templates of others your widgets and activities pin
   * (`others`), or both (`any`). Every item is a Library item.
   */
  templates(cursor?: string, owner?: "mine" | "others" | "any"): Promise<Record<string, unknown>> {
    return this.call("GET", `/templates${page(cursor)}${owner ? `&owner=${owner}` : ""}`) as Promise<Record<string, unknown>>;
  }

  /** `GET /templates/{id}/versions`: one page of a template's versions, newest first. */
  versions(id: string, cursor?: string): Promise<Record<string, unknown>> {
    return this.call("GET", `/templates/${encodeURIComponent(id)}/versions${page(cursor)}`) as Promise<Record<string, unknown>>;
  }

  /** `GET /templates/versions/{version_id}/source`: a version's text exactly as it was saved. */
  source(versionId: string): Promise<Record<string, unknown>> {
    return this.call("GET", `/templates/versions/${encodeURIComponent(versionId)}/source`) as Promise<Record<string, unknown>>;
  }

  saveVersion(id: string, text: Uint8Array): Promise<Record<string, unknown>> {
    return this.call("POST", `/templates/${encodeURIComponent(id)}/versions`, text) as Promise<Record<string, unknown>>;
  }

  /** One request; any answer but 2xx becomes an ApiError. */
  async call(method: string, path: string, body?: string | Uint8Array): Promise<unknown> {
    return (await this.send(method, path, body)).data;
  }

  /** One request and its status; any answer but 2xx becomes an ApiError. A body is JSON unless `contentType` says otherwise. */
  private async send(method: string, path: string, body?: string | Uint8Array, contentType = "application/json"): Promise<{ status: number; data: unknown }> {
    let res: Response;
    try {
      res = await fetch(this.api + path, {
        method,
        headers: {
          authorization: `Token ${this.token}`,
          accept: "application/json",
          "user-agent": `aivi-cli/${VERSION}`,
          ...(this.actingAs ? { "x-aivi-as": this.actingAs } : {}),
          ...(body !== undefined ? { "content-type": contentType } : {}),
        },
        body: body as BodyInit | undefined,
        redirect: "error", // never carry the token to another host
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (e) {
      const cause = (e as Error & { cause?: Error }).cause?.message ?? (e as Error).message;
      if ((e as Error).name === "TimeoutError") throw new ApiError("timeout", `${this.api} did not answer within ${REQUEST_TIMEOUT_MS / 1000} s`);
      throw new ApiError("network", `cannot reach ${this.api}: ${redact(String(cause), this.token, `Token ${this.token}`)}`);
    }
    const text = await readCapped(res);
    let data: unknown;
    try { data = text === "" ? undefined : JSON.parse(text); } catch { data = undefined; }
    if (res.ok) {
      if (res.status === 204) return { status: res.status, data: undefined };
      if (data === undefined || typeof data !== "object" || data === null) throw new ApiError("bad_answer", `${this.api} answered ${method} ${path} with something that is not JSON`, { status: res.status });
      return { status: res.status, data };
    }
    throw errorFor(res, data);
  }
}

/** The query of a listing page: the most items a page holds, and where to go on from. */
function page(cursor?: string): string {
  return `?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
}

async function readCapped(res: Response): Promise<string> {
  if (!res.body) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_ANSWER_BYTES) throw new ApiError("bad_answer", `the answer is larger than ${MAX_ANSWER_BYTES} bytes`, { status: res.status });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function retryAfter(res: Response): number | undefined {
  const value = res.headers.get("retry-after");
  if (value === null || !/^\d{1,6}$/.test(value.trim())) return undefined;
  return Number(value.trim());
}

/** The ApiError for a non-2xx answer: coded errors by `code`, the rest by status. */
export function errorFor(res: { status: number; headers: Headers }, data: unknown): ApiError {
  const body = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined;
  const status = res.status;
  const after = retryAfter(res as Response);
  const extra = { status, retryAfter: after, body };
  const detail = typeof body?.detail === "string" ? body.detail : undefined;
  const code = typeof body?.code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(body.code) ? body.code : undefined;
  // No plan, whichever code the server gives it.
  if (status === 402) return planError(status, body);
  if (code) {
    let message = MESSAGES[code] ?? detail ?? code;
    if (after !== undefined && (code === "checker_unavailable" || status === 429)) message += `; try again in ${after} s`;
    return new ApiError(code, message, extra);
  }
  if (status === 401) return new ApiError("unauthorized", "the API refused the token: run `aivi login` with a current token (from the Settings tab in Aivi)", extra);
  if (status === 404) return new ApiError("not_found", "not found: no template with that id in your account", extra);
  if (status === 413) return new ApiError("too_large", "the request is too large for the API", extra);
  if (status === 422 && Array.isArray(body?.detail)) {
    const reasons = (body.detail as { loc?: unknown[]; msg?: unknown }[])
      .map((d) => `${Array.isArray(d?.loc) ? d.loc.filter((p) => p !== "body").join(".") : "?"}: ${String(d?.msg ?? "invalid")}`);
    return new ApiError("invalid_request", `the API refused the request: ${reasons.join("; ")}`, extra);
  }
  if (status === 429) return new ApiError("rate_limited", `too many requests${after !== undefined ? `; try again in ${after} s` : ""}`, extra);
  return new ApiError("http_error", `the API answered ${status}${detail ? `: ${detail}` : ""}`, extra);
}
