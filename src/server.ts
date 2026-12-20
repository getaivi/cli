// The preview server: the laptop listens, the phone connects, every message
// after the handshake is encrypted (see protocol.ts).
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { networkInterfaces, hostname } from "node:os";
import type { AddressInfo, Socket as Tcp } from "node:net";
import { createHash, randomBytes } from "node:crypto";
import {
  CLOSE, Channel, LIMITS, PAIRING_VERSION, PQ_PROTOCOL_VERSION, PROTOCOL_VERSION, ProtocolError, TIMING, WS_PATH, b64url, fromB64url, isError, isImage,
  KEM_KEY_BYTES, mlKem768, sessionKeysV2, type MlKem,
  isReport, isCounter, jsonDepth, MAX_DEPTH, MAX_SCENARIO_NAME, isInstant, isName, isScenarioName, isPng, decodeBase64, newNonce, NONCE_BYTES, EPK_BYTES, agree, ephemeral, OVERHEAD_BYTES, pairingUrl, parseMessage, serverId, sessionKeys, type Message, type RenderSpec,
} from "./protocol.ts";
import { Socket, refuse } from "./ws.ts";
import { advertise, type Advertisement } from "./bonjour.ts";
import { MAX_ENTRIES, MAX_SAMPLES, SAMPLE_CHUNK, SampleError, assetsAsDeclared, hasAssetFile, checkSampleFiles, describeSamples, isAsset, readSample, sha256Hex, type SampleFile, type SampleMap } from "./samples.ts";
import { DEFAULT_SESSION, SESSION_NAME, type SessionTag } from "./sessions.ts";
import { phoneAivi, type PhoneSays } from "./phone.ts";
import { hasScenarioSystem, isScenarioSystem, type ScenarioSystem } from "./defaults.ts";

/** This aivi's version: the one in package.json, beside src/ and dist/. */
export const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

type Timing = Record<keyof typeof TIMING, number>;

export interface PhoneInfo {
  device: Record<string, unknown>;
  app: Record<string, unknown>;
  spec: unknown;
  /**
   * Present when the app saves and releases templates for the laptop;
   * `reads` names the `template_read` kinds it
   * answers, absent in builds before them. A `template_save`
   * carries the template alone.
   */
  templates?: { api: string; reads?: string[] };
  /** The optional draft fields the app honours, such as `at`. */
  features?: string[];
  address?: string;
  connectedAt: string;
  /**
   * The handshake of this connection: 2 adds ML-KEM-768
   * to X25519, so recorded traffic stays safe from a quantum computer even
   * once the pairing secret leaks; 1 is X25519 alone. Absent from a server
   * of an older CLI, which speaks 1.
   */
  protocol?: 1 | 2;
  /** On version 1: why the connection has no post-quantum protection, in words. */
  noPostQuantum?: string;
  /**
   * Whether the phone asks the person before a save or release from this
   * computer, as it last said (`confirmations`):
   * `ask: false` while Save and Release Without Asking is on in Aivi for
   * this pairing, with `until`, when it asks again by this computer's
   * clock. Only the phone turns it on. Absent until the phone says: an app
   * from before it always asks.
   */
  confirmations?: { ask: boolean; until?: string };
}

/** A `template_save`, `template_release` or `template_read`, without its id. */
export interface TemplateRequest { type: "template_save" | "template_release" | "template_read"; [field: string]: unknown }

/**
 * What this server passes on to the phone (`at` on drafts, `defaultAt` drawn as `at` where the
 * phone can, `template_read`), in `aivi status` (so a newer `aivi` can tell an older server, which
 * would drop a field it doesn't know).
 */
export const SERVER_FEATURES = ["at", "default_at", "template_read", "limited_island", "samples", "as_aivi", "scenario", "eval", "locale", "sessions", "whole_island", "interactive", "camera_gap", "system", "assets"] as const;

/** The longest Save and Release Without Asking a phone may say it has left: it turns off after 8 hours. */
const CONFIRMATIONS_MAX_S = 24 * 60 * 60;

/**
 * The bounds of the line to the phone: requests
 * waiting per session and in all, before the caller is told `busy`, and
 * how long it is told to wait before trying again.
 */
export const QUEUE = { perSession: 8, all: 32, retryAfterMs: 1000 } as const;
/** How long a dev watch counts as running after it was last heard from (it asks every second when idle). */
export const WATCH_ALIVE_MS = 15_000;
/** A session with no draft for this long, and no dev watch, is dropped. */
export const SESSION_TTL_MS = 3600_000;
/** The most sessions the server keeps, and the phone is told about. */
export const MAX_SESSIONS = 32;

/** A develop session as `aivi status` lists it. */
export interface SessionInfo {
  name: string;
  /** The template's display name, as the session last sent it. */
  template: string | null;
  /** When its last draft was sent to the phone (RFC 3339), or null before the first. */
  lastDraft: string | null;
  /** When what the phone shows for it last changed (RFC 3339), or null before the first. */
  changed: string | null;
  /** Numbers what the phone shows for it; 0 before the first. */
  seq: number;
  /** A dev watch (`aivi dev`) of this session is running. */
  watching: boolean;
  /** The phone shows this session now (a phone that keeps sessions says which). */
  shown: boolean;
  /** Requests of this session waiting for their turn. */
  queued: number;
}

/** A compact region of the Dynamic Island drawn width-limited, in either spelling. */
export const isLimitedRegion = (family: string) => /^(compact_(leading|trailing)_limited|compact(Leading|Trailing)Limited)$/.test(family);

/** The pictures of the whole Dynamic Island, as `aivi docs families` names them. */
export const ISLAND_PICTURES = ["island_expanded", "island_compact", "island_compact_limited"] as const;
/** A picture of the whole Dynamic Island, in either spelling. */
export const isIslandPicture = (family: string) => /^(island_(expanded|compact|compact_limited)|island(Expanded|Compact|CompactLimited))$/.test(family);

/** A rectangle in a picture, in points (the camera's in a picture of the whole Island). */
export interface PictureRect { x: number; y: number; width: number; height: number }

/** The phone's `template_result`. */
export type TemplateAnswer =
  /** `samples`: for a save with pictures, what was sent to the phone (the files' hashes as sent), never from the phone. */
  | { ok: true; result: Record<string, unknown>; samples?: SampleMap }
  | { ok: false; status?: number; error: Record<string, unknown> & { code: string } };

export interface RenderRequest {
  template: unknown;
  values: unknown;
  renders: RenderSpec[];
  /** The instant the phone renders at (`$now`), as RFC 3339 text; absent: the phone's clock. */
  at?: string;
  /**
   * Where `at` is not given, the instant to render at when the phone draws at a given instant (the
   * `at` feature): the template's default instant, for the template's own sample values. An older
   * app draws at its clock, as it did before.
   */
  defaultAt?: string;
  /**
   * The name of the template's scenario the values and the instant were
   * taken from (`--scenario`), passed on as the draft's `scenario` to every
   * phone: one that doesn't know the field ignores it.
   */
  scenario?: string;
  /**
   * How old the drawn values are: the drawn scenario's `system`, passed
   * on as the draft's `system`. Only a phone with the `system` feature gets a template whose
   * scenarios hold `system`; any other is refused here.
   */
  system?: ScenarioSystem;
  /**
   * A BCP 47 language tag and an hour cycle (`h12` or `h23`) to draw in
   * (`--locale`, `--hour-cycle`), passed on as the draft's `locale` and
   * `hour_cycle`; absent: the phone's own.
   */
  locale?: string;
  hourCycle?: string;
  /**
   * `false` (`--no-interactive`): draw `$env.interactive` as a host that
   * can't send a press would, passed on as the draft's `interactive:
   * false` only to a phone that lists the
   * `interactive` feature; an older one draws it false anyway. Absent:
   * as the surface being drawn would have it. Never `true`.
   */
  interactive?: false;
  /**
   * Sent by a session that watches its files (`aivi dev`): the server
   * remembers its last draft (`DraftsState.watched`), so that session can
   * put it back on the phone after a one-off `aivi render` drew something
   * else. Never sent to the phone.
   */
  watch?: boolean;
  /**
   * The limited compact regions in `renders` were not asked for by name (the
   * template's every region): a phone that can't draw them
   * (`limited_island`) is sent the rest instead of being refused.
   */
  limitedIfSupported?: boolean;
  /**
   * The same for the pictures of the whole Dynamic Island in `renders`
   * (`whole_island`): left out for a phone that can't draw them, instead
   * of being refused.
   */
  islandIfSupported?: boolean;
  /**
   * The sample pictures the template's scenarios and the values name
   * (`sample:<name>`): the files, read here and sent
   * to a phone that asks for them.
   */
  samples?: SampleFile[];
  /**
   * The develop session the draft comes from: the
   * server keeps each session apart, and a phone that keeps sessions shows
   * the session the person picked. Absent (an older aivi): the default
   * session.
   */
  session?: SessionTag;
  /**
   * Put the draft as it is drawn (its values, instant and scenario) in
   * front of the person, as the session's content on screen (`aivi render
   * --show`). Otherwise a phone that keeps sessions takes only the
   * template from a draft and draws it in the scenario the person picked.
   */
  show?: boolean;
}

export interface RenderedImage {
  family: string; mode: string; scale: number; png: Buffer;
  /** In a picture of the whole Dynamic Island: where the camera is, in the picture's points. */
  camera?: PictureRect;
  /**
   * In a picture of the whole Dynamic Island, from a phone with the
   * `camera_gap` feature: the smallest distance from the regions' content
   * to the camera's rectangle, in points to one decimal (0 when content
   * is inside it).
   */
  cameraGap?: number;
}

/** The most expressions one `eval` carries, and the most characters in each. */
export const EVAL_LIMITS = { expressions: 64, length: 4096 } as const;

/**
 * What `aivi eval` asks the phone: expressions to
 * evaluate in a template's root scope, for one family or region.
 */
export interface EvalRequest {
  expressions: string[];
  /** The template whose inputs, root lets and `fn` the expressions read; absent: none. */
  template?: unknown;
  /** The values bound to its inputs; `{}` when left out, null as it is (the phone says they are not an object). */
  values?: unknown;
  /** `$now`, as RFC 3339 text; absent: the phone's clock. */
  at?: string;
  /** The scenario the values and the instant came from, for the record. */
  scenario?: string;
  /** How old the values are, from the scenario's `system`, as a draft's (`RenderRequest.system`). */
  system?: ScenarioSystem;
  /** A widget family, a Live Activity region or a limited compact region; absent: none (`$family` and `$region` null). */
  family?: string;
  /** `light` or `dark` (`$env.dark`); absent: light. */
  mode?: string;
  /** A BCP 47 language tag for `$env.locale` and `format`; absent: the phone's. */
  locale?: string;
  /** `h12` or `h23` (`$env.hour_cycle`); absent: the locale's. */
  hourCycle?: string;
  /** `false` (`--no-interactive`): `$env.interactive` false, sent only to a phone with the `interactive` feature; absent: as the surface. */
  interactive?: false;
  /** The develop session it comes from: it waits in that session's line (never sent to the phone). */
  session?: SessionTag;
}

export interface EvalResult {
  /** One per expression, in order: `{value, type, steps}` or `{error, steps}`. */
  results: unknown[];
  /** The system names as the expressions read them. */
  system: unknown;
  /** The template's and the values' findings: `errors` and `warnings`, as a draft's report has them. */
  report: unknown;
  rttMs: number;
  phone: PhoneInfo;
}

export interface RenderResult {
  ok: boolean;
  report: unknown;
  images: RenderedImage[];
  rttMs: number;
  phone: PhoneInfo;
  /** The draft's `id`; absent from an older server. */
  draftId?: number;
  /** The session the draft went in; absent from an older server. */
  session?: string;
  /**
   * For a phone that keeps sessions: the session it shows now (null before
   * it says), so the caller can tell whether its draft is on screen. Absent
   * for an older phone, which shows every draft.
   */
  onScreen?: string | null;
}

/**
 * What the phone was last sent (`GET /v1/status`, `drafts`): how `aivi dev`
 * knows a one-off `aivi render` drew something else after its draft, and
 * when that render is over, so it can send its draft again.
 */
export interface DraftsState {
  /** The `id` of the last draft sent to the phone; 0 before the first. */
  last: number;
  /** The `id` of the last draft a watching session (`aivi dev`) sent; 0 before the first. */
  watched: number;
  /** A draft is on its way to the phone or waiting for its turn. */
  busy: boolean;
  /** Milliseconds since the last draft ended; 0 while one is busy. */
  idleMs: number;
}

/** The phone connected now (or null), and what it was last sent (absent from an older server). */
export interface Look {
  phone: PhoneInfo | null;
  drafts?: DraftsState;
  /** The develop sessions (absent from an older server). */
  sessions?: SessionInfo[];
}

export type ErrorCode =
  | "no_server" | "no_phone" | "timeout" | "disconnected" | "too_large" | "phone_error" | "busy" | "invalid_request" | "stopped" | "unsupported" | "untrusted"
  | "sample_missing" | "sample_invalid" | "superseded";

export class PreviewError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;
  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export type ServerEvent =
  | { event: "listening"; port: number; url: string; serverId: string }
  | { event: "phone_connected"; phone: PhoneInfo }
  | { event: "phone_confirmations"; confirmations: NonNullable<PhoneInfo["confirmations"]> }
  | { event: "phone_disconnected"; code: number; reason: string }
  | { event: "phone_rejected"; address?: string; code: number; reason: string };

export interface RenderOptions {
  /** How long to wait for the phone's report once the draft is sent. */
  timeoutMs?: number;
  /** How long to wait for a phone to connect when none is. 0 fails at once. */
  waitMs?: number;
  /** Abandons the draft if it has not been sent yet (the caller went away). */
  signal?: AbortSignal;
}

export interface ServerOptions {
  secret: Buffer;
  port?: number;
  /** Address to listen on; 0.0.0.0 by default so the phone can reach it. */
  bind?: string;
  /** Host written into the pairing URL; the first LAN IPv4 address by default. */
  host?: string;
  name?: string;
  bonjour?: boolean;
  timing?: Partial<Timing>;
  /** How long sessions and dev watches last, and how often that is looked at (tests shorten them). */
  sessionTiming?: Partial<typeof SESSION_TIMING>;
  /** ML-KEM-768 for version 2 handshakes: Node's by default; null serves version 1 only (tests). */
  mlKem?: MlKem | null;
}

/** `SESSION_TTL_MS` and `WATCH_ALIVE_MS`, and how often the server looks for sessions that ended. */
const SESSION_TIMING = { ttlMs: SESSION_TTL_MS, watchMs: WATCH_ALIVE_MS, sweepMs: 5000 };

interface Pending {
  id: number;
  request: RenderRequest;
  /** Set for an `eval`, which waits in the same line as drafts; `request` is then unused. */
  eval?: EvalRequest;
  timeoutMs: number;
  /** A draft's resolver gets a RenderResult, an eval's an EvalResult. */
  resolve: (r: RenderResult | EvalResult) => void;
  reject: (e: PreviewError) => void;
  sentAt?: number;
  timer?: NodeJS.Timeout;
  images: RenderedImage[];
  imageBytes: number;
  signal?: AbortSignal;
  /** The session the draft was sent on; answers from any other session are ignored. */
  session?: Session;
  /** "family/mode" of every requested image not received yet. */
  wanted: Set<string>;
  /** The sealed message's plaintext, sent again once the phone has the pictures it asked for. */
  plaintext?: Buffer;
  /** The pictures the draft names, by hash. */
  samples?: Map<string, SampleFile>;
  /** The phone asked for pictures once and got them: a second ask fails the draft. */
  samplesSent?: boolean;
  /** The develop session whose line it waits in (`DEFAULT_SESSION` without one). */
  lane: string;
  /**
   * What a newer request of the same session replaces while this one still
   * waits (the latest wins): a dev watch's draft without pictures asked for
   * (`watch`), or the server's own sending again of a session's content
   * (`replay`). Requests that wait for pictures or values are never replaced.
   */
  coalesce?: "watch" | "replay";
  /** Stops listening for the caller going away. */
  unlisten?: () => void;
  /** The `session` sent with the draft: its name, and its `seq` when it changed the session's content. */
  stamp?: { name: string; seq?: number };
}

interface Session {
  socket: Socket; channel: Channel; phone: PhoneInfo; lastSeen: number; pingTimer: NodeJS.Timeout; pings: number;
  /** The develop session the phone shows, as it last said (`session_shown`). */
  shown?: string;
  /** The newest `seq` of each session the phone holds: said by it, or answered by it on this connection. */
  held: Map<string, number>;
  /** The `seq` of each session sent again on this connection (once each, so a phone that can't take it isn't sent it forever). */
  replayed: Map<string, number>;
  /** The last `sessions` list sent on this connection, as text: sent again only when it changes. */
  listSent?: string;
}

/** A develop session as the server keeps it. */
interface DevSession {
  name: string;
  template?: string;
  /** Numbers the session's content on screen: up by one each time it changes; 0 before the first. */
  seq: number;
  /** What that content is: its template and pictures (`contentKey`). */
  key?: string;
  /** The draft that made it, to send again to a phone that lacks it (`session_shown`). */
  latest?: RenderRequest;
  /** The last draft drawn as the stage's own (`base`: a dev watch's, or `render --show`): its values, instant and scenario. */
  base?: RenderRequest;
  createdAt: number;
  changedAt?: number;
  sentAt?: number;
  /** The file a dev watch of the session draws, and when it was last heard from (0: never, or it stopped). */
  watchFile?: string;
  watchSeen: number;
  /** When a dev watch of it was last heard from, running or ending: the session lasts from then. */
  beatAt?: number;
}

/** A display update's key: its template and the pictures it names, never its values or instant. */
function contentKey(r: RenderRequest, samples: SampleMap | undefined): string {
  const pictures = Object.entries(samples ?? {}).map(([name, s]) => [name, s.sha256]).sort();
  return createHash("sha256").update(JSON.stringify([r.template ?? null, pictures])).digest("hex");
}

const busy = (what: string) => new PreviewError("busy", `too many ${what} are waiting for the phone; try again in a moment`, { retryAfterMs: QUEUE.retryAfterMs });
const noCaller = () => {};

// What the phone can't do, and the build it runs (phone.ts): an update is the way out.
const samplesUnsupported = (phone: PhoneSays) => new PreviewError("unsupported", `${phoneAivi(phone)} can't draw sample pictures (sample:<file>); update Aivi on it`);
// No asset files to an app without the `assets` feature, and this message.
const assetsUnsupported = (phone: PhoneSays) => new PreviewError("unsupported", `${phoneAivi(phone)} can't take a template's asset files (assets with "file"): update Aivi on your phone to preview a template's pictures`);
/**
 * Why `phone` can't take `files` of `template`, or undefined: sample pictures
 * need `samples`, asset files `assets` too. A template with any asset `file`
 * member (a name that is no file name included, which sends no file) needs
 * `assets`: an older app would not know the member at all.
 */
function picturesRefused(files: SampleFile[] | undefined, phone: PhoneInfo | undefined, template: unknown): PreviewError | undefined {
  if (hasAssetFile(template) && !phone?.features?.includes("assets")) return assetsUnsupported(phone);
  if (!files?.length) return undefined;
  if (!phone?.features?.includes("samples")) return files.some(isAsset) ? assetsUnsupported(phone) : samplesUnsupported(phone);
  if (files.some(isAsset) && !phone.features.includes("assets")) return assetsUnsupported(phone);
  return undefined;
}
/** How long the phone has to acknowledge one chunk of a picture. */
export const SAMPLE_ACK_MS = 30_000;
const HEX64 = /^[0-9a-f]{64}$/;

/** The template a save's `body` (base64 of the file) holds, or undefined when it is not JSON (the checker says why). */
function templateOfBody(body: unknown): unknown {
  if (typeof body !== "string") return undefined;
  try { return JSON.parse(Buffer.from(body, "base64").toString("utf8")); } catch { return undefined; }
}

/** The `samples` map of `files`, or the PreviewError that refuses the request. */
function samplesOf(files: SampleFile[]): { map: SampleMap; byHash: Map<string, SampleFile> } {
  try {
    return describeSamples(files);
  } catch (e) {
    throw new PreviewError("invalid_request", e instanceof SampleError ? e.message : String((e as Error)?.message ?? e));
  }
}

const evalUnsupported = (phone: PhoneSays) => new PreviewError("unsupported", `${phoneAivi(phone)} can't evaluate expressions; update Aivi on it to use \`aivi eval\``, { phoneCode: "update_required" });
const atUnsupported = (phone: PhoneSays) => new PreviewError("unsupported", `${phoneAivi(phone)} can't draw at another time (--at); update Aivi on it`);
const localeUnsupported = (phone: PhoneSays) => new PreviewError("unsupported", `${phoneAivi(phone)} can't draw in another locale or hour cycle (--locale, --hour-cycle); update Aivi on it`);
/** Whether a draft asks for a locale or an hour cycle, which only a phone with the `locale` feature honours. */
const asksLocale = (r: RenderRequest) => r.locale !== undefined || r.hourCycle !== undefined;
const limitedUnsupported = (phone: PhoneSays) => new PreviewError("unsupported", `${phoneAivi(phone)} can't draw the Dynamic Island's limited compact regions (compact_leading_limited, compact_trailing_limited); update Aivi on it`);
const systemUnsupported = (phone: PhoneSays) => new PreviewError("unsupported", `${phoneAivi(phone)} doesn't know a scenario's \`system\` yet (how old its values are) and would refuse this template; update Aivi on it`);
const islandUnsupported = (phone: PhoneSays) => new PreviewError("unsupported", `${phoneAivi(phone)} can't draw the whole Dynamic Island (${ISLAND_PICTURES.join(", ")}); update Aivi on it`);

/** iOS 26 brought ML-KEM to CryptoKit: a phone on an older system speaks version 1 only. */
export const PQ_IOS_MAJOR = 26;

/**
 * Why this computer can't offer post-quantum key exchange: its Node.js is
 * linked against an OpenSSL older than 3.5, which has no ML-KEM. The Node
 * builds from nodejs.org bundle a newer one.
 */
export function noMlKemHere(versions: { node?: string; openssl?: string } = process.versions): string {
  return `this computer's Node.js ${versions.node ?? "?"} uses OpenSSL ${versions.openssl ?? "?"}, which has no ML-KEM (it needs OpenSSL 3.5 or later): install Node.js from nodejs.org, whose builds include it, and restart \`aivi serve\``;
}

/**
 * Why a version 1 connection has no post-quantum protection, from what
 * `ready` says of the phone's system ("iOS 18.4") and its Aivi: an older
 * iOS, an older Aivi on a newer one (named when it said its version), or
 * this computer's Node.js.
 */
export function noPostQuantum(phone: PhoneSays, laptopCan: boolean): string {
  if (!laptopCan) return noMlKemHere();
  const system = phone?.device?.system;
  const text = typeof system === "string" ? system.slice(0, 64).replace(/[^\x20-\x7e]/g, "") : "";
  const major = /^(?:iOS|iPadOS) (\d+)/.exec(text);
  if (major && Number(major[1]) < PQ_IOS_MAJOR) return `the phone runs ${text}, and post-quantum key exchange needs iOS ${PQ_IOS_MAJOR} or later`;
  return `${phoneAivi(phone, "the phone")} doesn't offer it; update Aivi on the phone`;
}

/**
 * `request` as `phone` can draw it: its limited compact regions and its
 * pictures of the whole Island left out when the phone can't draw them and
 * they were not asked for by name; the error that refuses it when they were
 * (as for `at`), or when its template's scenarios hold `system` and the
 * phone's Aivi is from before it.
 */
function forPhone(request: RenderRequest, phone: PhoneInfo): RenderRequest | PreviewError {
  const can = (feature: string) => !!phone.features?.includes(feature);
  // An app from before a scenario's `system` refuses the whole template (`field.unknown`).
  if (!can("system") && (request.system !== undefined || hasScenarioSystem(request.template))) return systemUnsupported(phone);
  let renders = request.renders;
  if (!can("limited_island") && renders.some((r) => isLimitedRegion(r.family))) {
    if (!request.limitedIfSupported) return limitedUnsupported(phone);
    renders = renders.filter((r) => !isLimitedRegion(r.family));
  }
  if (!can("whole_island") && renders.some((r) => isIslandPicture(r.family))) {
    if (!request.islandIfSupported) return islandUnsupported(phone);
    renders = renders.filter((r) => !isIslandPicture(r.family));
  }
  return renders === request.renders ? request : { ...request, renders };
}

/** The camera's rectangle an `image` gives, or undefined when it gives none or one of the wrong shape. */
export function pictureRect(value: unknown): PictureRect | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const r = value as Record<string, unknown>;
  const n = (v: unknown, min: number) => typeof v === "number" && Number.isFinite(v) && v >= min && v <= 10_000;
  if (!n(r.x, -10_000) || !n(r.y, -10_000) || !n(r.width, 0) || !n(r.height, 0)) return undefined;
  return { x: r.x as number, y: r.y as number, width: r.width as number, height: r.height as number };
}

/** The `camera_gap` an `image` gives: points from 0 to 10,000, or undefined for none or one of the wrong shape. */
export function cameraGap(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 10_000 ? value : undefined;
}

/** One entry per family and mode (the protocol requires it); an image is asked for if any duplicate asked. */
export function uniqueRenders(renders: RenderSpec[]): RenderSpec[] {
  const byPair = new Map<string, RenderSpec>();
  for (const r of renders) {
    const key = `${r.family}/${r.mode}`;
    const seen = byPair.get(key);
    byPair.set(key, { family: r.family, mode: r.mode, image: r.image || !!seen?.image });
  }
  return [...byPair.values()];
}

// Adapters a phone on the Wi-Fi can't reach: virtual machines, WSL and
// Hyper-V switches, containers, VPN tunnels. Windows lists them by
// name ("vEthernet (WSL)", "VirtualBox Host-Only Network"), often before
// the real Wi-Fi or Ethernet adapter.
const VIRTUAL = /vethernet|hyper-v|wsl|virtualbox|vbox|vmware|vmnet|docker|br-|bridge|veth|utun|tun\d|tap|wireguard|wg\d|tailscale|zerotier|npcap|loopback|bluetooth/i;

const privateRange = (ip: string) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);

/**
 * The address to write into the pairing link: an IPv4 address of a real
 * adapter in a private range when there is one, else any non-internal
 * IPv4 address (not link-local), else 127.0.0.1. Ties keep the system's
 * order.
 */
export function pickLanAddress(interfaces: ReturnType<typeof networkInterfaces>): string {
  let best: { address: string; score: number } | undefined;
  for (const [name, list] of Object.entries(interfaces))
    for (const a of list ?? []) {
      if (a.family !== "IPv4" || a.internal || a.address.startsWith("169.254.")) continue;
      const score = (VIRTUAL.test(name) ? 0 : 2) + (privateRange(a.address) ? 1 : 0);
      if (!best || score > best.score) best = { address: a.address, score };
    }
  return best?.address ?? "127.0.0.1";
}

export function lanAddress(): string {
  return pickLanAddress(networkInterfaces());
}

export class PreviewServer {
  readonly secret: Buffer;
  readonly serverId: string;
  readonly name: string;
  port = 0;
  onEvent: (e: ServerEvent) => void = () => {};

  private readonly options: ServerOptions;
  private readonly timing: Timing;
  private http?: Server;
  private bonjour?: Advertisement;
  private session?: Session;
  private handshakes = new Set<Socket>();
  /** One line per develop session, FIFO, served in turn (`turns`), one request at a time on the phone. */
  private lanes = new Map<string, Pending[]>();
  /** The sessions with requests waiting, in the order they get their next turn. */
  private turns: string[] = [];
  private inFlight?: Pending;
  /** The develop sessions, by name. */
  private devSessions = new Map<string, DevSession>();
  /** The dev watches holding a connection open (`holdWatch`), by session, and how to let each go when the server stops. */
  private watchHolds = new Map<string, number>();
  private holdReleases = new Set<() => void>();
  /** Names this server process: a phone starts its sessions' numbers afresh when it changes. */
  readonly run = randomBytes(8).toString("hex");
  private housekeeping?: NodeJS.Timeout;
  /** Template requests waiting for the one before them to end (one at a time, globally). */
  private callWaiters: (() => void)[] = [];
  private nextId = 1;
  /** `DraftsState`: the last draft sent, the last watched one, and when the last one ended. */
  private lastDraft = 0;
  private lastWatched = 0;
  private settledAt = performance.now();
  private phoneWaiters = new Set<() => void>();
  /** The template request waiting for its answer (one at a time). */
  private call?: {
    id: number; session: Session; resolve: (a: TemplateAnswer) => void; reject: (e: PreviewError) => void; timer: NodeJS.Timeout;
    plaintext: Buffer; samples?: Map<string, SampleFile>; samplesSent?: boolean; manifest?: SampleMap;
    /** Starts the deadline for the phone's answer again (after the pictures are sent). */
    rearm: () => void;
  };
  /** The chunk of a picture waiting for the phone's `sample_ack`: one at a time, so the phone reads what it is sent (paced). */
  private sampleWait?: {
    session: Session; owner: object; sha256: string; next: number; total: number;
    /** `held`: the phone already has the whole picture (it acks `next: total`), so the rest is not sent. */
    resolve: (held: boolean) => void; reject: (e: PreviewError) => void; timer: NodeJS.Timeout;
  };
  /** Pictures go one transfer at a time, whatever asked for them. */
  private sampleLane: Promise<void> = Promise.resolve();
  private connections = new Set<Tcp>();
  private stopped = false;

  constructor(options: ServerOptions) {
    this.options = options;
    this.secret = options.secret;
    this.serverId = serverId(options.secret);
    this.name = options.name ?? hostname().replace(/\.local$/, "");
    this.timing = { ...TIMING, ...options.timing };
    this.sessionTiming = { ...SESSION_TIMING, ...options.sessionTiming };
  }

  private readonly sessionTiming: typeof SESSION_TIMING;

  get phone(): PhoneInfo | undefined { return this.session?.phone; }

  get drafts(): DraftsState {
    const busy = !!this.inFlight || this.queued() > 0;
    return { last: this.lastDraft, watched: this.lastWatched, busy, idleMs: busy ? 0 : Math.round(performance.now() - this.settledAt) };
  }

  /**
   * The phone, what it was last sent, and the develop sessions. With
   * `watch`, a dev watch of `session` says it is running (`alive`, every
   * second while it waits) or that it stopped (`ended`).
   */
  look(_signal?: AbortSignal, watch?: { session: string; state: "alive" | "ended" }): Promise<Look> {
    if (watch && SESSION_NAME.test(watch.session)) {
      const dev = this.devSessions.get(watch.session);
      if (dev && dev.watchFile !== undefined) {
        const was = this.watching(dev);
        dev.watchSeen = watch.state === "alive" ? Date.now() : 0;
        dev.beatAt = Date.now();
        if (was !== this.watching(dev)) this.listChanged();
      }
    }
    return Promise.resolve({ phone: this.session?.phone ?? null, drafts: this.drafts, sessions: this.sessionList() });
  }

  /**
   * A dev watch of `session` holds this while it runs (the control API's
   * `/v1/watch`, its connection kept open). When `gone` aborts (that
   * connection closed, however the watch stopped: Ctrl-C, a closed
   * terminal, a process ended outright, which is how Windows stops one)
   * and no other watch of the session holds one, the watch ended, as an
   * `ended` look says. Resolves then, or when the server stops.
   */
  holdWatch(session: string, gone: AbortSignal): Promise<void> {
    if (this.stopped || !SESSION_NAME.test(session)) return Promise.resolve();
    this.watchHolds.set(session, (this.watchHolds.get(session) ?? 0) + 1);
    return new Promise((resolve) => {
      const release = (ended: boolean) => {
        gone.removeEventListener("abort", onGone);
        this.holdReleases.delete(onStop);
        const left = (this.watchHolds.get(session) ?? 1) - 1;
        if (left > 0) this.watchHolds.set(session, left);
        else this.watchHolds.delete(session);
        if (ended && left <= 0) void this.look(undefined, { session, state: "ended" });
        resolve();
      };
      const onGone = () => release(true);
      const onStop = () => release(false);
      if (gone.aborted) return onGone();
      gone.addEventListener("abort", onGone, { once: true });
      this.holdReleases.add(onStop);
    });
  }

  /** The develop sessions as `aivi status` lists them, the one changed last first. */
  sessionList(): SessionInfo[] {
    const at = (ms?: number) => (ms === undefined ? null : new Date(ms).toISOString());
    return this.listed().map((d) => ({
      name: d.name, template: d.template ?? null, lastDraft: at(d.sentAt), changed: at(d.changedAt), seq: d.seq,
      watching: this.watching(d), shown: this.session?.shown === d.name, queued: (this.lanes.get(d.name)?.length ?? 0) + (this.inFlight?.lane === d.name ? 1 : 0),
    }));
  }

  /** The sessions worth listing: those the phone has been sent content for, or with a dev watch; the one changed last first. */
  private listed(): DevSession[] {
    return [...this.devSessions.values()].filter((d) => d.seq > 0 || this.watching(d))
      .sort((a, b) => (b.changedAt ?? b.createdAt) - (a.changedAt ?? a.createdAt) || (a.name < b.name ? -1 : 1));
  }

  private watching(d: DevSession): boolean {
    return d.watchFile !== undefined && d.watchSeen > 0 && Date.now() - d.watchSeen < this.sessionTiming.watchMs;
  }

  private queued(): number {
    let n = 0;
    for (const line of this.lanes.values()) n += line.length;
    return n;
  }

  /**
   * The session `name`, made when new: when there are `MAX_SESSIONS`, the oldest idle one goes, and
   * with none idle (each watched, waiting or on screen) the new one is refused `busy`.
   */
  private devSession(name: string): DevSession {
    let d = this.devSessions.get(name);
    if (d) return d;
    if (this.devSessions.size >= MAX_SESSIONS) this.expire();
    if (this.devSessions.size >= MAX_SESSIONS) {
      const idle = [...this.devSessions.values()].filter((x) => !this.busySession(x) && !this.watching(x) && this.session?.shown !== x.name)
        .sort((a, b) => this.lastActive(a) - this.lastActive(b));
      if (!idle[0]) throw new PreviewError("busy", `all ${MAX_SESSIONS} develop sessions are in use; try again when one ends`, { retryAfterMs: QUEUE.retryAfterMs });
      this.devSessions.delete(idle[0].name);
      if (idle[0].seq > 0) this.listChanged();
    }
    d = { name, seq: 0, createdAt: Date.now(), watchSeen: 0 };
    this.devSessions.set(name, d);
    return d;
  }

  private lastActive(d: DevSession): number { return Math.max(d.createdAt, d.sentAt ?? 0, d.changedAt ?? 0, d.watchSeen, d.beatAt ?? 0); }
  private busySession(d: DevSession): boolean { return this.inFlight?.lane === d.name || (this.lanes.get(d.name)?.length ?? 0) > 0; }

  /** Drops the sessions with no draft for `SESSION_TTL_MS` and no dev watch (never the one the phone shows, nor one with requests waiting). */
  private expire(): void {
    const now = Date.now();
    let changed = false;
    for (const d of [...this.devSessions.values()]) {
      if (this.watching(d) || this.busySession(d) || this.session?.shown === d.name) continue;
      if (now - this.lastActive(d) < this.sessionTiming.ttlMs) continue;
      this.devSessions.delete(d.name);
      changed ||= d.seq > 0;
    }
    if (changed) this.listChanged();
  }

  /** Sends the sessions list to a phone that keeps sessions, when it changed since it was last sent. */
  private listChanged(): void {
    const session = this.session;
    if (!session || !session.phone.features?.includes("sessions")) return;
    const list = {
      type: "sessions", run: this.run,
      sessions: this.listed().map((d) => ({
        name: d.name, ...(d.template === undefined ? {} : { template: d.template }), seq: d.seq,
        ...(d.changedAt === undefined ? {} : { changed: new Date(d.changedAt).toISOString() }), watching: this.watching(d),
      })),
    };
    const text = JSON.stringify(list);
    if (text === session.listSent) return;
    session.listSent = text;
    try { this.sendTo(session, list); } catch { /* closing */ }
  }

  url(host = this.options.host ?? lanAddress()): string {
    return pairingUrl({ host, port: this.port, name: this.name, secret: this.secret });
  }

  async start(): Promise<void> {
    const http = createServer((_req, res) => res.writeHead(426, { "content-type": "text/plain", connection: "close" }).end("WebSocket only\n"));
    // Count connections from TCP accept: a total cap, and a deadline for
    // reaching the upgrade, so idle or half-sent requests cannot pile up.
    http.on("connection", (tcp: Tcp) => {
      // Node drops its own error handler when it hands a socket to "upgrade";
      // this one stays for the socket's whole life, refused or accepted, so a
      // reset or broken pipe can never become an uncaught exception.
      tcp.on("error", () => {});
      if (this.connections.size >= LIMITS.connections) { tcp.destroy(); return; }
      this.connections.add(tcp);
      const deadline = setTimeout(() => tcp.destroy(), this.timing.handshakeMs);
      deadline.unref();
      (tcp as Tcp & { aiviDeadline?: NodeJS.Timeout }).aiviDeadline = deadline;
      tcp.once("close", () => { clearTimeout(deadline); this.connections.delete(tcp); });
    });
    http.on("upgrade", (req, stream, head: Buffer) => {
      try {
        clearTimeout((stream as Tcp & { aiviDeadline?: NodeJS.Timeout }).aiviDeadline);
        // Compare the raw request target: no URL parsing of untrusted input.
        if ((req.url ?? "").split("?")[0] !== WS_PATH) return refuse(stream, "404 Not Found");
        if (this.handshakes.size >= LIMITS.pendingHandshakes) return refuse(stream, "503 Service Unavailable");
        const socket = Socket.accept(req, stream, { maxMessage: LIMITS.handshakeMessage, maxOutput: LIMITS.handshakeOutput }, head);
        if (socket) this.handshake(socket);
      } catch {
        stream.destroy();
      }
    });
    http.on("clientError", (_e, tcp) => tcp.destroy());
    await new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      http.listen(this.options.port ?? 0, this.options.bind ?? "0.0.0.0", () => { http.off("error", reject); resolve(); });
    });
    this.http = http;
    this.port = (http.address() as AddressInfo).port;
    if (this.options.bonjour !== false) this.bonjour = advertise(this.name, this.port, { v: String(PAIRING_VERSION), id: this.serverId });
    // Sessions end on their own (an hour without a draft, no dev watch), and a dev watch that stops answering stops counting.
    this.housekeeping = setInterval(() => { this.expire(); this.listChanged(); }, this.sessionTiming.sweepMs);
    this.housekeeping.unref();
    this.onEvent({ event: "listening", port: this.port, url: this.url(), serverId: this.serverId });
  }

  async stop(): Promise<void> {
    if (this.stopped && !this.http) return;
    this.stopped = true;
    this.bonjour?.stop();
    clearInterval(this.housekeeping);
    this.callWaiters.splice(0).forEach((w) => w());
    [...this.holdReleases].forEach((w) => w());
    this.failAll(new PreviewError("stopped", "the preview server stopped"));
    for (const s of this.handshakes) s.close(CLOSE.normal, "server stopping");
    if (this.session) {
      this.bye(this.session, "stopped", "the preview server stopped");
      this.session.socket.close(CLOSE.normal, "server stopping");
    }
    this.phoneWaiters.forEach((w) => w());
    for (const tcp of this.connections) tcp.destroy();
    const http = this.http;
    this.http = undefined;
    await new Promise<void>((resolve) => (http ? http.close(() => resolve()) : resolve()));
  }

  /** Resolves true once a phone is connected, false after `ms`. */
  waitForPhone(ms: number, signal?: AbortSignal): Promise<boolean> {
    if (this.session) return Promise.resolve(true);
    if (ms <= 0 || this.stopped || signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.phoneWaiters.delete(done);
        signal?.removeEventListener("abort", done);
        resolve(!!this.session);
      };
      const timer = setTimeout(done, ms);
      this.phoneWaiters.add(done);
      signal?.addEventListener("abort", done);
    });
  }

  /** Sends one draft to the phone and resolves with its report. Drafts go one at a time. */
  async render(request: RenderRequest, options: RenderOptions = {}): Promise<RenderResult> {
    if (this.stopped) throw new PreviewError("stopped", "the preview server stopped");
    request = { ...request, renders: uniqueRenders(request.renders) };
    if (request.renders.length > LIMITS.renders) throw new PreviewError("invalid_request", `at most ${LIMITS.renders} renders per draft`);
    const connected = await this.waitForPhone(options.waitMs ?? 0, options.signal);
    if (options.signal?.aborted) throw new PreviewError("stopped", "the caller went away");
    if (!connected) throw new PreviewError("no_phone", "no phone is connected: scan the pairing code in Aivi, or keep the app open");
    // An app without the `at` feature would ignore the field and draw at its own clock: say so instead.
    if (request.at !== undefined && !this.session?.phone.features?.includes("at")) throw atUnsupported(this.session?.phone);
    // The same for a locale: an older app would draw in its own and say nothing.
    if (asksLocale(request) && !this.session?.phone.features?.includes("locale")) throw localeUnsupported(this.session?.phone);
    // Which files are assets is the template's to say, never the caller's.
    try {
      const marked = assetsAsDeclared(request.samples, request.template, request.values);
      if (marked) request = { ...request, samples: marked };
    } catch (e) {
      throw new PreviewError("invalid_request", (e as Error).message);
    }
    const picturesNot = picturesRefused(request.samples, this.session?.phone, request.template);
    if (picturesNot) throw picturesNot;
    if (this.session) {
      const drawable = forPhone(request, this.session.phone);
      if (drawable instanceof PreviewError) throw drawable;
      request = drawable;
    }
    const wanted = new Set(request.renders.filter((r) => r.image).map((r) => `${r.family}/${r.mode}`));
    // A dev watch's draft that only shows (no pictures back) is replaced by a newer one of its session while it waits.
    const coalesce = request.watch && wanted.size === 0 ? "watch" as const : undefined;
    const req = request;
    return new Promise((resolve, reject) => this.enqueue({
      id: 0, request: req, timeoutMs: options.timeoutMs ?? this.timing.draftMs, resolve: resolve as Pending["resolve"], reject,
      images: [], imageBytes: 0, signal: options.signal, wanted, lane: request.session?.name ?? DEFAULT_SESSION, ...(coalesce ? { coalesce } : {}),
    }));
  }

  /**
   * Sends expressions to the phone to evaluate and
   * resolves with what each gives. It waits in the same line as drafts, so
   * the phone is asked one thing at a time; it is not a draft (`drafts`
   * does not count it as the last one sent).
   */
  async evaluate(request: EvalRequest, options: RenderOptions = {}): Promise<EvalResult> {
    if (this.stopped) throw new PreviewError("stopped", "the preview server stopped");
    request = checkEval(request);
    const connected = await this.waitForPhone(options.waitMs ?? 0, options.signal);
    if (options.signal?.aborted) throw new PreviewError("stopped", "the caller went away");
    if (!connected) throw new PreviewError("no_phone", "no phone is connected: scan the pairing code in Aivi, or keep the app open");
    // An app without it ignores the message: the caller would wait for nothing.
    if (!this.session?.phone.features?.includes("eval")) throw evalUnsupported(this.session?.phone);
    const { session, ...asked } = request;
    return new Promise((resolve, reject) => this.enqueue({
      id: 0, request: { template: null, values: null, renders: [] }, eval: asked, timeoutMs: options.timeoutMs ?? this.timing.draftMs,
      resolve: resolve as Pending["resolve"], reject, images: [], imageBytes: 0, signal: options.signal, wanted: new Set(),
      lane: session?.name ?? DEFAULT_SESSION,
    }));
  }

  /**
   * Puts `p` in its session's line: a newer display
   * update replaces the session's older one that has not been sent; past
   * `QUEUE.perSession` waiting in the session, or `QUEUE.all` in all, it is
   * refused `busy`. A caller that goes away is dropped from the line, or
   * cancelled on the phone (`cancel`) once sent.
   */
  private enqueue(p: Pending): void {
    let line = this.lanes.get(p.lane);
    if (p.coalesce) {
      // `watch` replaces a waiting `watch` or `replay`; a `replay` only another `replay`.
      // Of the same file: two watches in one worktree each keep their own report.
      const older = line?.find((q) => q.coalesce === "replay" || (p.coalesce === "watch" && q.coalesce === "watch" && q.request.session?.file === p.request.session?.file));
      if (older) {
        line!.splice(line!.indexOf(older), 1);
        older.reject(new PreviewError("superseded", "a newer draft of the same session replaced it before it reached the phone"));
      }
    }
    // A replay is the server's own (the phone lacks a session's content): one at most per session,
    // and sessions are capped too, so it is never refused.
    if (p.coalesce !== "replay") {
      if ((line?.length ?? 0) >= QUEUE.perSession) throw busy(`requests of session ${p.lane}`);
      if (this.queued() >= QUEUE.all) throw busy("requests");
      // Its session holds its place from now: with every slot taken by a session that is in use, refused.
      this.devSession(p.lane);
    }
    if (!line) this.lanes.set(p.lane, (line = []));
    line.push(p);
    if (!this.turns.includes(p.lane)) this.turns.push(p.lane);
    // Settled once: the listener goes with it.
    const { resolve, reject } = p;
    const settle = () => { p.unlisten?.(); p.unlisten = undefined; };
    p.resolve = (r) => { settle(); resolve(r); };
    p.reject = (e) => { settle(); reject(e); };
    if (p.signal) {
      if (p.signal.aborted) return this.abandon(p);
      const signal = p.signal;
      const onAbort = () => this.abandon(p);
      signal.addEventListener("abort", onAbort, { once: true });
      p.unlisten = () => signal.removeEventListener("abort", onAbort);
    }
    this.pump();
  }

  /**
   * The caller of `p` went away: dropped if it still waits; cancelled on the
   * phone if it is there and the phone can stop (`cancel`),
   * so the next one goes at once; else left to its answer or deadline, so
   * the phone still draws one thing at a time.
   */
  private abandon(p: Pending): void {
    const error = new PreviewError("stopped", "the caller went away");
    const line = this.lanes.get(p.lane);
    const at = line?.indexOf(p) ?? -1;
    if (at >= 0) {
      line!.splice(at, 1);
      if (!line!.length) this.dropLane(p.lane);
      return p.reject(error);
    }
    if (this.inFlight !== p) return;
    if (!this.cancelOnPhone(p)) return;
    this.finishDraft(error);
  }

  /** Tells the phone to stop work on `p` (when it can); true when it was told. */
  private cancelOnPhone(p: Pending): boolean {
    const session = p.session;
    if (!session || this.session !== session || !session.phone.features?.includes("cancel")) return false;
    try { this.sendTo(session, { type: "cancel", id: p.id }); } catch { /* closing */ }
    return true;
  }

  private dropLane(name: string): void {
    this.lanes.delete(name);
    const turn = this.turns.indexOf(name);
    if (turn >= 0) this.turns.splice(turn, 1);
  }

  /** The next request: the sessions take turns (round-robin), each its own line in order. */
  private nextRequest(): Pending | undefined {
    while (this.turns.length) {
      const name = this.turns.shift()!;
      const line = this.lanes.get(name);
      const p = line?.shift();
      if (line?.length) this.turns.push(name);
      else this.lanes.delete(name);
      if (p) return p;
    }
    return undefined;
  }

  private pump(): void {
    const session = this.session;
    if (this.inFlight || !session) return;
    const next = this.nextRequest();
    if (!next) return;
    if (next.signal?.aborted) {
      // Never show the phone a draft nobody is waiting for: it could be older than what is on screen.
      next.reject(new PreviewError("stopped", "the caller went away"));
      return this.pump();
    }
    if (next.eval) return this.sendEval(session, next, next.eval);
    if (next.coalesce === "replay") {
      // Built now, from what the session holds now: the phone may have got it meanwhile.
      const again = this.replayOf(session, next.lane);
      if (!again) { next.resolve(undefined as unknown as RenderResult); return this.pump(); }
      next.request = again;
    }
    // Checked again here: the phone that gets the draft may not be the one connected when it was queued.
    if (next.request.at !== undefined && !session.phone.features?.includes("at")) {
      next.reject(atUnsupported(session.phone));
      return this.pump();
    }
    if (asksLocale(next.request) && !session.phone.features?.includes("locale")) {
      next.reject(localeUnsupported(session.phone));
      return this.pump();
    }
    const drawable = forPhone(next.request, session.phone);
    if (drawable instanceof PreviewError) {
      next.reject(drawable);
      return this.pump();
    }
    if (drawable !== next.request) {
      // What is left out is not waited for.
      const kept = new Set(drawable.renders.map((r) => `${r.family}/${r.mode}`));
      for (const r of next.request.renders) if (!kept.has(`${r.family}/${r.mode}`)) next.wanted.delete(`${r.family}/${r.mode}`);
      next.request = drawable;
    }
    next.id = this.nextId++;
    const { template, values, renders, defaultAt, scenario, system, locale, hourCycle } = next.request;
    // Only to an app that honours it: an older one draws `$env.interactive` false whatever it is sent.
    const interactive = next.request.interactive === false && session.phone.features?.includes("interactive") ? { interactive: false } : {};
    const at = next.request.at ?? (defaultAt !== undefined && session.phone.features?.includes("at") ? defaultAt : undefined);
    let samples: SampleMap | undefined;
    // Checked again for the phone connected now: it may be another, older Aivi than at the request.
    const refused = picturesRefused(next.request.samples, session.phone, next.request.template);
    if (refused) {
      next.reject(refused);
      return this.pump();
    }
    if (next.request.samples?.length) {
      try {
        const described = samplesOf(next.request.samples);
        samples = described.map;
        next.samples = described.byHash;
      } catch (e) {
        next.reject(e as PreviewError);
        return this.pump();
      }
    }
    // The session it comes from, only to a phone that keeps sessions; an older one shows every draft.
    const view = this.view(next, samples);
    const sessionField = session.phone.features?.includes("sessions") ? view.field : undefined;
    let plaintext: Buffer;
    try {
      // `at`, `samples`, `scenario` and the locale only when asked for: a draft without them is exactly what older apps know.
      plaintext = Buffer.from(JSON.stringify({
        type: "draft", id: next.id, template, values, renders, ...(at === undefined ? {} : { at }), ...(samples ? { samples } : {}),
        ...(scenario === undefined ? {} : { scenario }), ...(system === undefined ? {} : { system }), ...(locale === undefined ? {} : { locale }),
        ...(hourCycle === undefined ? {} : { hour_cycle: hourCycle }), ...interactive, ...(sessionField ? { session: sessionField } : {}),
      }), "utf8");
    } catch (e) {
      next.reject(new PreviewError("invalid_request", (e as Error).message));
      return this.pump();
    }
    if (jsonDepth(plaintext.toString("utf8")) > MAX_DEPTH) {
      next.reject(new PreviewError("invalid_request", `the template or values are nested more than ${MAX_DEPTH - 2} levels deep`));
      return this.pump();
    }
    if (plaintext.length + OVERHEAD_BYTES > LIMITS.serverMessage) {
      next.reject(new PreviewError("too_large", `the draft is ${plaintext.length + OVERHEAD_BYTES} bytes; the limit is ${LIMITS.serverMessage}`));
      return this.pump();
    }
    // Recorded first: a sessions list it changes is sealed (and sent) before the draft, in counter order.
    view.commit();
    const envelope = session.channel.sealBytes(plaintext);
    this.inFlight = next;
    next.plaintext = plaintext;
    next.session = session;
    next.sentAt = performance.now();
    next.stamp = { name: view.field.name, ...(view.field.seq === undefined ? {} : { seq: view.field.seq }) };
    next.timer = setTimeout(() => this.timedOut(next), next.timeoutMs);
    this.lastDraft = next.id;
    if (next.request.watch) this.lastWatched = next.id;
    session.socket.send(envelope);
  }

  /** The phone did not answer `p` in time: it is told to stop (when it can), and the next request goes. */
  private timedOut(p: Pending): void {
    if (this.inFlight !== p) return;
    this.cancelOnPhone(p);
    this.finishDraft(new PreviewError("timeout", `the phone did not answer within ${p.timeoutMs} ms`));
  }

  /**
   * What a draft is to its session, and `commit`,
   * which records it once it is sent. It changes the content on screen
   * (a new `seq`) when it is drawn as the stage's own (`base`: a dev
   * watch's draft, `render --show`), or when its template or pictures
   * differ from the session's: a render of a newer version of the file.
   * A render of the same content (`--scenario all` after the first) is
   * drawn offscreen, without a `seq`; so is a render of another file
   * while a dev watch of the session runs.
   */
  private view(p: Pending, samples: SampleMap | undefined): { field: { name: string; template?: string; seq?: number; base?: true; show?: true }; commit: () => void } {
    const d = this.devSession(p.lane);
    const r = p.request;
    if (p.coalesce === "replay") {
      return {
        field: { name: d.name, ...(d.template === undefined ? {} : { template: d.template }), seq: d.seq, ...(d.base ? { base: true as const } : {}) },
        commit: () => { d.sentAt = Date.now(); },
      };
    }
    const key = contentKey(r, samples);
    const base = r.watch === true || r.show === true;
    const elsewhere = !base && this.watching(d) && r.session?.file !== d.watchFile;
    const changes = base || (!elsewhere && key !== d.key);
    const template = changes ? r.session?.template ?? d.template : d.template;
    const seq = changes ? d.seq + 1 : undefined;
    return {
      field: { name: d.name, ...(template === undefined ? {} : { template }), ...(seq === undefined ? {} : { seq }), ...(base ? { base: true as const } : {}), ...(r.show ? { show: true as const } : {}) },
      commit: () => {
        const now = Date.now();
        d.sentAt = now;
        if (r.watch) { d.watchFile = r.session?.file ?? ""; d.watchSeen = now; }
        if (seq !== undefined) {
          d.seq = seq;
          d.key = key;
          d.changedAt = now;
          d.template = template;
          d.latest = r;
          if (base) d.base = r;
        }
        this.listChanged();
      },
    };
  }

  /**
   * The session's content on screen, sent again to a phone that lacks it
   * (it said so with `session_shown`): the latest template and pictures,
   * drawn with the values, instant and scenario of its last `base` draft
   * (else the latest's), and no pictures asked back. Undefined when the
   * phone holds it already or there is nothing to send.
   */
  private replayOf(session: Session, name: string): RenderRequest | undefined {
    const d = this.devSessions.get(name);
    if (!d?.latest || (session.held.get(name) ?? 0) >= d.seq) return undefined;
    const from = d.base ?? d.latest;
    const { at, defaultAt, scenario, system, locale, hourCycle, interactive } = from;
    const request: RenderRequest = {
      template: d.latest.template, values: from.values, renders: [],
      ...(at === undefined ? {} : { at }), ...(defaultAt === undefined ? {} : { defaultAt }), ...(scenario === undefined ? {} : { scenario }),
      ...(system === undefined ? {} : { system }),
      ...(locale === undefined ? {} : { locale }), ...(hourCycle === undefined ? {} : { hourCycle }), ...(interactive === false ? { interactive } : {}),
      ...(d.latest.samples?.length ? { samples: d.latest.samples } : {}),
    };
    const drawable = forPhone(request, session.phone);
    return drawable instanceof PreviewError ? undefined : drawable;
  }

  /**
   * Queues the content of the session the phone shows, when the phone lacks
   * it: after it says which it shows, and after a
   * draft of that session ended without the phone taking it. Once per
   * `seq` and connection.
   */
  private reconcile(): void {
    const session = this.session;
    const name = session?.shown;
    if (!session || name === undefined || !session.phone.features?.includes("sessions")) return;
    const d = this.devSessions.get(name);
    if (!d?.latest || (session.held.get(name) ?? 0) >= d.seq || session.replayed.get(name) === d.seq) return;
    // One already on its way says it all.
    if (this.inFlight?.lane === name && this.inFlight.stamp?.seq === d.seq) return;
    session.replayed.set(name, d.seq);
    try {
      this.enqueue({
        id: 0, request: { template: null, values: null, renders: [] }, timeoutMs: this.timing.draftMs, resolve: noCaller, reject: noCaller,
        images: [], imageBytes: 0, wanted: new Set(), lane: name, coalesce: "replay",
      });
    } catch { /* full: the next session_shown asks again */ }
  }

  /** Sends an `eval`; the phone that gets it may not be the one connected when it was queued. */
  private sendEval(session: Session, next: Pending, request: EvalRequest): void {
    if (!session.phone.features?.includes("eval")) {
      next.reject(evalUnsupported(session.phone));
      return this.pump();
    }
    if (!session.phone.features?.includes("system") && (request.system !== undefined || hasScenarioSystem(request.template))) {
      next.reject(systemUnsupported(session.phone));
      return this.pump();
    }
    next.id = this.nextId++;
    const { expressions, template, values, at, scenario, system, family, mode, locale, hourCycle } = request;
    const interactive = request.interactive === false && session.phone.features?.includes("interactive") ? { interactive: false } : {};
    let plaintext: Buffer;
    try {
      plaintext = Buffer.from(JSON.stringify({
        type: "eval", id: next.id, expressions, ...(template === undefined ? {} : { template }), values: values === undefined ? {} : values,
        ...(at === undefined ? {} : { at }), ...(scenario === undefined ? {} : { scenario }), ...(system === undefined ? {} : { system }),
        ...(family === undefined ? {} : { family }),
        ...(mode === undefined ? {} : { mode }), ...(locale === undefined ? {} : { locale }), ...(hourCycle === undefined ? {} : { hour_cycle: hourCycle }),
        ...interactive,
      }), "utf8");
    } catch (e) {
      next.reject(new PreviewError("invalid_request", (e as Error).message));
      return this.pump();
    }
    if (jsonDepth(plaintext.toString("utf8")) > MAX_DEPTH) {
      next.reject(new PreviewError("invalid_request", `the template or values are nested more than ${MAX_DEPTH - 2} levels deep`));
      return this.pump();
    }
    if (plaintext.length + OVERHEAD_BYTES > LIMITS.serverMessage) {
      next.reject(new PreviewError("too_large", `the request is ${plaintext.length + OVERHEAD_BYTES} bytes; the limit is ${LIMITS.serverMessage}`));
      return this.pump();
    }
    this.inFlight = next;
    next.session = session;
    next.sentAt = performance.now();
    next.timer = setTimeout(() => this.timedOut(next), next.timeoutMs);
    this.devSession(next.lane).sentAt = Date.now();
    session.socket.send(session.channel.sealBytes(plaintext));
  }

  /** Ends the draft on the phone; `next` sends the following one. */
  private finishDraft(outcome: RenderResult | EvalResult | PreviewError, next = true): void {
    const p = this.inFlight;
    if (!p) return;
    clearTimeout(p.timer);
    if (p.samples) this.stopSamples(new PreviewError("stopped", "the draft ended"), p);
    this.inFlight = undefined;
    this.settledAt = performance.now();
    // The phone took the session's content when it answered it (a report, or a refusal it shows).
    const taken = !(outcome instanceof PreviewError) || (outcome.code === "phone_error" && (outcome.details?.phoneCode === "invalid_draft" || outcome.details?.phoneCode === "too_large"));
    const { stamp, session } = p;
    if (taken && stamp?.seq !== undefined && session) session.held.set(stamp.name, Math.max(session.held.get(stamp.name) ?? 0, stamp.seq));
    if (outcome instanceof PreviewError) p.reject(outcome);
    else p.resolve(stamp ? { ...outcome, session: stamp.name, ...(session?.phone.features?.includes("sessions") ? { onScreen: session.shown ?? null } : {}) } : outcome);
    if (!next) return;
    this.reconcile();
    this.pump();
  }

  /**
   * Sends a save or release to the phone and resolves with its answer.
   * The person confirms on the phone, so the wait is long; on timeout or
   * abort the phone is told to drop the question (`template_cancel`).
   */
  async templateRequest(request: TemplateRequest, options: { timeoutMs?: number; signal?: AbortSignal; queue?: boolean } = {}): Promise<TemplateAnswer> {
    // A person confirms each on the phone: one at a time, whichever session asks. With `queue`
    // (`--wait`), one that finds another under way waits for its turn, in order, within its deadline.
    const timeoutMs = options.timeoutMs ?? 300_000;
    const deadline = Date.now() + timeoutMs;
    // A turn that ends without a call (the caller gave up, no phone, a refused request) goes to the next
    // one waiting, so none sleeps on behind a call that never came.
    const passTurn = () => { if (!this.call) this.callWaiters[0]?.(); };
    try {
      while (this.call || this.callWaiters.length) {
        if (this.stopped) throw new PreviewError("stopped", "the preview server stopped");
        if (!options.queue)
          throw new PreviewError("busy", "the phone is already answering another request from this computer; try again when it is done, or wait for its turn with --wait", { retryAfterMs: QUEUE.retryAfterMs });
        const left = deadline - Date.now();
        if (left <= 0) throw new PreviewError("timeout", `another request from this computer was still being answered on the phone after ${Math.round(timeoutMs / 1000)} s`);
        await new Promise<void>((resolve) => {
          const wake = () => {
            clearTimeout(timer);
            const at = this.callWaiters.indexOf(wake);
            if (at >= 0) this.callWaiters.splice(at, 1);
            options.signal?.removeEventListener("abort", wake);
            resolve();
          };
          const timer = setTimeout(wake, left);
          this.callWaiters.push(wake);
          options.signal?.addEventListener("abort", wake, { once: true });
        });
        if (options.signal?.aborted) throw new PreviewError("stopped", "the caller went away");
        // Its turn: it goes ahead of any still waiting.
        if (!this.call && !this.stopped && Date.now() < deadline) break;
      }
    } catch (e) {
      passTurn();
      throw e;
    }
    // Starts the call at once, or fails before it does.
    const answer = this.templateRequestNow(request, { ...options, timeoutMs: Math.max(1000, deadline - Date.now()) });
    passTurn();
    return answer;
  }

  private async templateRequestNow(request: TemplateRequest, options: { timeoutMs?: number; signal?: AbortSignal }): Promise<TemplateAnswer> {
    if (this.stopped) throw new PreviewError("stopped", "the preview server stopped");
    const session = this.session;
    if (!session) throw new PreviewError("no_phone", "no phone is connected: scan the pairing code in Aivi, or keep the app open");
    if (!session.phone.templates) throw new PreviewError("unsupported", `${phoneAivi(session.phone)} can't save or release templates; update Aivi on it`);
    if (this.call) throw new PreviewError("busy", "the phone is already answering another request from this computer; try again when it is done");
    if (request.type !== "template_save" && request.type !== "template_release" && request.type !== "template_read") throw new PreviewError("invalid_request", "not a template request");
    // Only a read the phone said it answers: an older app ignores unknown types, and the caller would wait for nothing.
    if (request.type === "template_read" && !(typeof request.read === "string" && session.phone.templates.reads?.includes(request.read)))
      throw new PreviewError("unsupported", `${phoneAivi(session.phone)} can't do this yet; update Aivi on it`, { phoneCode: "update_required" });
    // The picture files stay here: the phone is sent what they are (`samples`), and the bytes when it asks.
    const { sample_files: given, ...fields } = request;
    const saved = request.type === "template_save" ? templateOfBody(request.body) : undefined;
    let files: SampleFile[] | undefined;
    try {
      files = checkSampleFiles(given);
      // A save's assets are the body's to say, as a draft's are its template's.
      if (request.type === "template_save") files = assetsAsDeclared(files, saved);
    } catch (e) {
      throw new PreviewError("invalid_request", (e as Error).message);
    }
    let samples: { map: SampleMap; byHash: Map<string, SampleFile> } | undefined;
    // A save of a template with asset files, also one that sends none (a name that is no file name).
    const assetsNot = request.type === "template_save" ? picturesRefused(files, session.phone, saved) : undefined;
    if (assetsNot) throw assetsNot;
    if (files?.length) {
      if (request.type !== "template_save") throw new PreviewError("invalid_request", "only a save carries sample pictures");
      samples = samplesOf(files);
    }
    // `as`: acting for Aivi, only with a phone that says it carries it; an older app
    // would ignore the field and act as its own person.
    if (request.as !== undefined) {
      if (request.as !== "aivi" || (request.type !== "template_save" && request.type !== "template_release" && request.type !== "template_read"))
        throw new PreviewError("invalid_request", "as takes aivi, on a save, a release or a read");
      if (!session.phone.features?.includes("as_aivi"))
        throw new PreviewError("unsupported", `${phoneAivi(session.phone)} can't act for Aivi (--as aivi) yet; update Aivi on it`, { phoneCode: "update_required" });
    }
    const id = this.nextId++;
    const plaintext = Buffer.from(JSON.stringify({ ...fields, ...(samples ? { samples: samples.map } : {}), id }), "utf8");
    if (plaintext.length + OVERHEAD_BYTES > LIMITS.serverMessage) throw new PreviewError("too_large", "the template is too large to send to the phone");
    if (options.signal?.aborted) throw new PreviewError("stopped", "the caller went away");
    const timeoutMs = options.timeoutMs ?? 300_000;
    return new Promise((resolve, reject) => {
      const cancel = (error: PreviewError) => {
        if (this.call?.id !== id) return;
        this.endCall();
        if (this.session === session) try { this.sendTo(session, { type: "template_cancel", id }); } catch { /* closing */ }
        reject(error);
      };
      const arm = () => setTimeout(() => cancel(new PreviewError("timeout", `nobody answered on the phone within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
      const call = { id, session, resolve, reject, timer: arm(), plaintext, ...(samples ? { samples: samples.byHash, manifest: samples.map } : {}),
        rearm: () => { clearTimeout(call.timer); call.timer = arm(); } };
      this.call = call;
      options.signal?.addEventListener("abort", () => cancel(new PreviewError("stopped", "the caller went away")), { once: true });
      session.socket.send(session.channel.sealBytes(plaintext));
    });
  }

  private endCall(): void {
    if (this.call) clearTimeout(this.call.timer);
    if (this.call?.samples) this.stopSamples(new PreviewError("stopped", "the request ended"), this.call);
    this.call = undefined;
    // The next save or release waiting for its turn.
    this.callWaiters[0]?.();
  }

  /** Ends a picture transfer in progress (only `owner`'s, when given): its waiting chunk fails with `error`. */
  private stopSamples(error: PreviewError, owner?: object): void {
    const w = this.sampleWait;
    if (!w || (owner !== undefined && w.owner !== owner)) return;
    clearTimeout(w.timer);
    this.sampleWait = undefined;
    w.reject(error);
  }

  /**
   * The phone lacks pictures a draft or a save names (`samples_needed`):
   * sends each in chunks, waiting for the phone's ack of one before the
   * next, then sends the request again once. A second ask fails it.
   */
  private samplesNeeded(session: Session, msg: Message): void {
    const id = msg.id;
    const hashes = msg.sha256;
    // 1 to 8 hashes, 1 to 16 from an app that takes asset files.
    const most = session.phone.features?.includes("assets") ? MAX_ENTRIES : MAX_SAMPLES;
    if (!isCounter(id) || !Array.isArray(hashes) || hashes.length === 0 || hashes.length > most || !hashes.every((h) => typeof h === "string" && HEX64.test(h)))
      throw new ProtocolError(CLOSE.protocol, "malformed samples_needed");
    const draft = this.inFlight?.session === session && this.inFlight.id === id ? this.inFlight : undefined;
    const call = !draft && this.call?.session === session && this.call.id === id ? this.call : undefined;
    const target = draft ?? call;
    if (!target) return; // late: we stopped waiting
    const fail = (error: PreviewError) => {
      if (draft && this.inFlight === draft) return this.finishDraft(error);
      if (call && this.call === call) { this.endCall(); call.reject(error); }
    };
    const live = () => (draft ? this.inFlight === draft : this.call === call) && this.session === session;
    if (!target.samples) return fail(new PreviewError("phone_error", "the phone asked for pictures the request doesn't name", { phoneCode: "protocol" }));
    if (target.samplesSent) return fail(new PreviewError("sample_missing", "the phone still lacks a sample picture after it was sent"));
    const files: [string, SampleFile][] = [];
    for (const h of new Set(hashes as string[])) {
      const f = target.samples.get(h);
      if (!f) return fail(new PreviewError("phone_error", "the phone asked for a picture the request doesn't name", { phoneCode: "protocol" }));
      files.push([h, f]);
    }
    target.samplesSent = true;
    // The request's own deadline is for the phone's answer: it starts again once the pictures are there.
    if (draft) clearTimeout(draft.timer);
    if (call) clearTimeout(call.timer);
    const send = async () => {
      for (const [expected, f] of files) {
        let bytes: Buffer;
        try {
          bytes = readSample(f);
        } catch (e) {
          throw new PreviewError("invalid_request", e instanceof SampleError ? e.message : String(e));
        }
        if (sha256Hex(bytes) !== expected) throw new PreviewError("invalid_request", `${isAsset(f) ? "asset file " : "sample:"}${f.name} changed while it was being sent; send the draft again`);
        for (let offset = 0; offset < bytes.length; offset += SAMPLE_CHUNK) {
          if (!live()) return;
          const chunk = bytes.subarray(offset, offset + SAMPLE_CHUNK);
          const acked = new Promise<boolean>((resolve, reject) => {
            const timer = setTimeout(() => {
              if (this.sampleWait?.timer !== timer) return;
              this.sampleWait = undefined;
              reject(new PreviewError("timeout", `the phone did not take ${isAsset(f) ? "asset file " : "sample:"}${f.name} within ${SAMPLE_ACK_MS / 1000} s`));
            }, SAMPLE_ACK_MS);
            this.sampleWait = { session, owner: target, sha256: expected, next: offset + chunk.length, total: bytes.length, resolve, reject, timer };
          });
          this.sendTo(session, { type: "sample", sha256: expected, offset, total: bytes.length, data: chunk.toString("base64") });
          // Held already (another request sent it meanwhile): the rest is not needed.
          if (await acked) break;
        }
      }
      if (!live()) return;
      if (draft) draft.timer = setTimeout(() => this.finishDraft(new PreviewError("timeout", `the phone did not answer within ${draft.timeoutMs} ms`)), draft.timeoutMs);
      if (call) call.rearm();
      session.socket.send(session.channel.sealBytes(target.plaintext!));
    };
    this.sampleLane = this.sampleLane.then(() => send().catch((e: unknown) => {
      if (!live()) return;
      fail(e instanceof PreviewError ? e : new PreviewError("invalid_request", String((e as Error)?.message ?? e)));
    }));
  }

  private sampleAck(session: Session, msg: Message): void {
    if (typeof msg.sha256 !== "string" || !HEX64.test(msg.sha256) || !isCounter(msg.next))
      throw new ProtocolError(CLOSE.protocol, "malformed sample_ack");
    const w = this.sampleWait;
    if (!w || w.session !== session || w.sha256 !== msg.sha256) return; // late
    clearTimeout(w.timer);
    this.sampleWait = undefined;
    if (msg.error !== undefined) return w.reject(new PreviewError("sample_invalid", typeof msg.error === "string" && msg.error === "sha256_mismatch"
      ? "the phone got a sample picture that doesn't match its hash"
      : "the phone could not take a sample picture"));
    if (msg.next === w.total) return w.resolve(true);
    if (msg.next !== w.next) return w.reject(new PreviewError("sample_invalid", "the phone acknowledged a different part of a sample picture than was sent"));
    w.resolve(false);
  }

  /** Fails the draft on the phone and every queued one, without sending anything. */
  private failAll(error: PreviewError): void {
    this.stopSamples(error);
    const call = this.call;
    if (call) { this.endCall(); call.reject(error); }
    this.finishDraft(error, false);
    const waiting = [...this.lanes.values()].flat();
    this.lanes.clear();
    this.turns = [];
    for (const p of waiting) p.reject(error);
  }

  /** ML-KEM-768 for version 2, when this Node has it. */
  get mlKem(): MlKem | undefined {
    return this.options.mlKem === null ? undefined : (this.options.mlKem ?? mlKem768);
  }

  /** The handshake versions this server answers. */
  get versions(): number[] {
    return this.mlKem ? [PROTOCOL_VERSION, PQ_PROTOCOL_VERSION] : [PROTOCOL_VERSION];
  }

  // The handshake: hello (plain, client nonce and ephemeral key, and in
  // version 2 an ML-KEM-768 key) -> challenge (plain, the server's, and in
  // version 2 the ML-KEM ciphertext) -> ready (sealed, the key check) ->
  // welcome (sealed). The version is the phone's: 2 from a phone that can
  // do ML-KEM, 1 from one that can't.
  private handshake(socket: Socket): void {
    this.handshakes.add(socket);
    const address = socket.remoteAddress;
    let channel: Channel | undefined;
    let version: 1 | 2 = 1;
    let reported = false;
    let timer = setTimeout(() => reject(CLOSE.timeout, "handshake timed out"), this.timing.handshakeMs);
    const reject = (code: number, reason: string) => {
      clearTimeout(timer);
      this.handshakes.delete(socket);
      if (!socket.closed) {
        reported = true;
        socket.close(code, reason);
        this.onEvent({ event: "phone_rejected", address, code, reason });
      }
    };
    socket.onClose = (code, reason) => {
      clearTimeout(timer);
      this.handshakes.delete(socket);
      // Closed by the WebSocket layer (framing, size, UTF-8, a peer that does not read): a rejection too.
      if (!reported && code !== 1000 && code !== 1006) {
        reported = true;
        this.onEvent({ event: "phone_rejected", address, code, reason });
      }
    };
    socket.onMessage = (data, binary) => {
      try {
        if (!channel) {
          if (binary) throw new ProtocolError(CLOSE.protocol, "expected hello");
          const hello = parseMessage(data);
          if (hello.type !== "hello") throw new ProtocolError(CLOSE.protocol, "expected hello");
          const versions = this.versions;
          if (!versions.includes(hello.v as number)) {
            socket.send(JSON.stringify({ type: "error", code: "unsupported_version", supported: versions }));
            throw new ProtocolError(CLOSE.unsupportedVersion, "unsupported protocol version");
          }
          const clientNonce = fromB64url(hello.nonce, NONCE_BYTES);
          if (!clientNonce) throw new ProtocolError(CLOSE.protocol, "bad nonce");
          if (hello.id !== this.serverId) throw new ProtocolError(CLOSE.wrongKey, "paired with a different key");
          const clientPublic = fromB64url(hello.epk, EPK_BYTES);
          if (!clientPublic) throw new ProtocolError(CLOSE.protocol, "bad ephemeral key");
          const serverNonce = newNonce();
          const own = ephemeral();
          const shared = agree(own, clientPublic);
          if (hello.v === PQ_PROTOCOL_VERSION) {
            const kemKey = fromB64url(hello.kem, KEM_KEY_BYTES);
            if (!kemKey) throw new ProtocolError(CLOSE.protocol, "bad ML-KEM key");
            const { ciphertext, shared: mlkem } = this.mlKem!.encapsulate(kemKey);
            // The keys hash both messages as they are on the wire: the hello as
            // received, the challenge as sent.
            const challenge = JSON.stringify({ type: "challenge", v: PQ_PROTOCOL_VERSION, nonce: b64url(serverNonce), epk: b64url(own.publicKey), ct: b64url(ciphertext) });
            channel = new Channel(sessionKeysV2(this.secret, { hello: data, challenge: Buffer.from(challenge, "utf8"), mlkem, x25519: shared }), "server");
            version = 2;
            socket.send(challenge);
          } else {
            channel = new Channel(sessionKeys(this.secret, { clientNonce, serverNonce, clientPublic, serverPublic: own.publicKey, shared }), "server");
            socket.send(JSON.stringify({ type: "challenge", v: PROTOCOL_VERSION, nonce: b64url(serverNonce), epk: b64url(own.publicKey) }));
          }
          clearTimeout(timer);
          timer = setTimeout(() => reject(CLOSE.timeout, "handshake timed out"), this.timing.handshakeMs);
          return;
        }
        if (!binary) throw new ProtocolError(CLOSE.protocol, "expected an encrypted message");
        let ready: Message;
        try {
          ready = channel.open(data);
        } catch (e) {
          // The first encrypted message is the key check: failing it means a different secret.
          throw new ProtocolError(CLOSE.wrongKey, `key check failed (${(e as Error).message})`);
        }
        if (ready.type !== "ready") throw new ProtocolError(CLOSE.protocol, "expected ready");
        clearTimeout(timer);
        this.handshakes.delete(socket);
        this.accept(socket, channel, ready, version);
        return;
      } catch (e) {
        const err = e instanceof ProtocolError ? e : new ProtocolError(CLOSE.protocol, String(e));
        reject(err.closeCode, err.message);
      }
    };
  }

  private accept(socket: Socket, channel: Channel, ready: Message, version: 1 | 2): void {
    const obj = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
    const phone: PhoneInfo = { device: obj(ready.device), app: obj(ready.app), spec: ready.spec, address: socket.remoteAddress, connectedAt: new Date().toISOString(), protocol: version };
    if (version === 1) phone.noPostQuantum = noPostQuantum(phone, !!this.mlKem);
    const templates = obj(ready.templates);
    if (typeof templates.api === "string" && templates.api.length <= 200) {
      phone.templates = { api: templates.api };
      const reads = templates.reads;
      if (Array.isArray(reads) && reads.length <= 32) phone.templates.reads = reads.filter((r): r is string => typeof r === "string" && /^[a-z][a-z_]{0,31}$/.test(r));
    }
    if (Array.isArray(ready.features))
      phone.features = ready.features.filter((f: unknown): f is string => typeof f === "string" && f.length <= 64).slice(0, 32);
    const previous = this.session;
    if (previous) {
      // The old phone's draft can never be answered now: fail it before the
      // new phone arrives. Queued drafts stay and go to the new phone.
      this.session = undefined;
      if (this.inFlight?.session === previous) this.finishDraft(new PreviewError("disconnected", "another phone connected"), false);
      if (this.call?.session === previous) { const call = this.call; this.endCall(); call.reject(new PreviewError("disconnected", "another phone connected")); }
      // Sealed first: only an authenticated `bye` may make a phone stop reconnecting.
      this.bye(previous, "replaced", "another device is previewing on this laptop");
      previous.socket.close(CLOSE.replaced, "another phone connected");
      this.onEvent({ event: "phone_disconnected", code: CLOSE.replaced, reason: "another phone connected" });
    }
    socket.maxMessage = LIMITS.clientMessage;
    socket.maxOutput = LIMITS.serverOutput;
    const session: Session = {
      socket, channel, phone, lastSeen: Date.now(), pings: 0, held: new Map(), replayed: new Map(),
      pingTimer: setInterval(() => {
        if (Date.now() - session.lastSeen > this.timing.deadMs) return socket.close(CLOSE.timeout, "no messages from the phone");
        this.sendTo(session, { type: "ping", n: ++session.pings });
      }, this.timing.pingMs),
    };
    session.pingTimer.unref();
    this.session = session;
    socket.onMessage = (data, binary) => this.receive(session, data, binary);
    socket.onClose = (code, reason) => {
      clearInterval(session.pingTimer);
      if (this.session !== session) return;
      this.session = undefined;
      this.failAll(new PreviewError("disconnected", "the phone disconnected"));
      this.onEvent({ event: "phone_disconnected", code, reason });
    };
    this.sendTo(session, {
      type: "welcome",
      server: { name: this.name, version: VERSION },
      limits: { message: LIMITS.clientMessage, imagesPerDraft: LIMITS.imagesPerDraft },
      ping: { intervalMs: this.timing.pingMs, deadMs: this.timing.deadMs },
    });
    // The sessions next, before any draft: a phone that keeps them answers with the one it shows.
    this.listChanged();
    this.onEvent({ event: "phone_connected", phone });
    this.phoneWaiters.forEach((w) => w());
    this.pump();
  }

  private bye(session: Session, code: "replaced" | "stopped", message: string): void {
    try { this.sendTo(session, { type: "bye", code, message }); } catch { /* closing anyway */ }
  }

  private sendTo(session: Session, message: object): void {
    session.socket.send(session.channel.seal(message));
  }

  private receive(session: Session, data: Buffer, binary: boolean): void {
    try {
      if (!binary) throw new ProtocolError(CLOSE.protocol, "expected an encrypted message");
      const msg = session.channel.open(data);
      session.lastSeen = Date.now();
      this.dispatch(session, msg);
    } catch (e) {
      // Anything wrong with one message closes that connection, never the process.
      const err = e instanceof ProtocolError ? e : new ProtocolError(CLOSE.protocol, "could not handle a message");
      session.socket.close(err.closeCode, err.message);
    }
  }

  private dispatch(session: Session, msg: Message): void {
    const p = this.inFlight?.session === session ? this.inFlight : undefined;
    const violation = (message: string) => this.finishDraft(new PreviewError("phone_error", message, { phoneCode: "protocol" }));
    switch (msg.type) {
      case "ping":
        if (!isCounter(msg.n)) throw new ProtocolError(CLOSE.protocol, "malformed ping");
        return this.sendTo(session, { type: "pong", n: msg.n });
      case "pong":
        if (!isCounter(msg.n)) throw new ProtocolError(CLOSE.protocol, "malformed pong");
        return;
      case "image": {
        if (!isImage(msg)) throw new ProtocolError(CLOSE.protocol, "malformed image");
        if (!p || msg.id !== p.id) return; // a late answer to a draft we gave up on
        const key = `${msg.family}/${msg.mode}`;
        if (!p.wanted.delete(key)) return violation(`the phone sent an image that was not asked for, or twice (${key})`);
        const png = decodeBase64(msg.data);
        if (!png || !isPng(png)) return violation(`the phone sent an image that is not a PNG (${key})`);
        p.imageBytes += png.length;
        if (p.imageBytes > LIMITS.imagesPerDraft)
          return this.finishDraft(new PreviewError("too_large", "the phone sent more image data than the limit allows"));
        // The camera's place in a picture of the whole Island; one of the wrong shape is left out.
        const camera = pictureRect(msg.camera);
        // Beside the camera, from an app with `camera_gap`; one of the wrong shape is left out.
        const gap = camera && session.phone.features?.includes("camera_gap") ? cameraGap(msg.camera_gap) : undefined;
        p.images.push({ family: msg.family, mode: msg.mode, scale: msg.scale, png, ...(camera ? { camera } : {}), ...(gap === undefined ? {} : { cameraGap: gap }) });
        return;
      }
      case "report": {
        if (!isReport(msg)) throw new ProtocolError(CLOSE.protocol, "malformed report");
        if (!p || msg.id !== p.id) return;
        if (p.eval) return violation("the phone answered an eval with a report");
        if ((msg.images ?? 0) !== p.images.length)
          return violation(`the report counts ${msg.images ?? 0} images, the phone sent ${p.images.length}`);
        if (msg.ok && p.wanted.size) return violation(`the phone reported ok without the images asked for (${[...p.wanted].join(", ")})`);
        return this.finishDraft({ ok: msg.ok, report: msg.report ?? null, images: p.images, rttMs: performance.now() - (p.sentAt ?? 0), phone: session.phone, draftId: p.id });
      }
      case "eval_result": {
        if (!isCounter(msg.id)) throw new ProtocolError(CLOSE.protocol, "malformed eval_result");
        if (!p || msg.id !== p.id) return; // late: we stopped waiting
        if (!p.eval) return violation("the phone answered a draft with an eval_result");
        const results = msg.results;
        if (!Array.isArray(results) || results.length !== p.eval.expressions.length || !results.every((r) => r && typeof r === "object" && !Array.isArray(r)))
          return violation(`the phone's eval_result has no result for each of the ${p.eval.expressions.length} expressions`);
        const obj = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
        return this.finishDraft({ results, system: obj(msg.system), report: obj(msg.report), rttMs: performance.now() - (p.sentAt ?? 0), phone: session.phone });
      }
      case "session_shown": {
        // Which session the phone shows, and the newest content it holds of it.
        if (typeof msg.session !== "string" || !SESSION_NAME.test(msg.session) || !Number.isSafeInteger(msg.seq) || (msg.seq as number) < 0)
          throw new ProtocolError(CLOSE.protocol, "malformed session_shown");
        if (!session.phone.features?.includes("sessions")) return;
        session.shown = msg.session;
        // Within a connection the phone only gains content: a late `session_shown` never lowers what it answered.
        session.held.set(msg.session, Math.max(session.held.get(msg.session) ?? 0, msg.seq as number));
        session.replayed.delete(msg.session);
        this.reconcile();
        return;
      }
      case "confirmations": {
        // Said by the phone on connecting and whenever it changes; nothing here can change it.
        if (typeof msg.ask !== "boolean") throw new ProtocolError(CLOSE.protocol, "malformed confirmations");
        const left = msg.ends_in_s;
        if (!msg.ask && (!Number.isSafeInteger(left) || (left as number) < 1 || (left as number) > CONFIRMATIONS_MAX_S))
          throw new ProtocolError(CLOSE.protocol, "malformed confirmations");
        session.phone.confirmations = msg.ask ? { ask: true } : { ask: false, until: new Date(Date.now() + (left as number) * 1000).toISOString() };
        this.onEvent({ event: "phone_confirmations", confirmations: session.phone.confirmations });
        return;
      }
      case "samples_needed":
        return this.samplesNeeded(session, msg);
      case "sample_ack":
        return this.sampleAck(session, msg);
      case "template_result": {
        if (!isCounter(msg.id) || typeof msg.ok !== "boolean") throw new ProtocolError(CLOSE.protocol, "malformed template_result");
        const call = this.call;
        if (!call || call.session !== session || call.id !== msg.id) return; // late: we stopped waiting
        const obj = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
        this.endCall();
        if (msg.ok) return call.resolve({ ok: true, result: obj(msg.result) ?? {}, ...(call.manifest ? { samples: call.manifest } : {}) });
        const error = obj(msg.error) ?? {};
        const code = typeof error.code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(error.code) ? error.code : "internal";
        const status = Number.isInteger(msg.status) && (msg.status as number) >= 100 && (msg.status as number) <= 599 ? (msg.status as number) : undefined;
        return call.resolve({ ok: false, status, error: { ...error, code } });
      }
      case "error": {
        if (!isError(msg)) throw new ProtocolError(CLOSE.protocol, "malformed error");
        if (this.call && this.call.session === session && msg.id === this.call.id) {
          const call = this.call;
          this.endCall();
          return call.reject(new PreviewError("phone_error", msg.message, { phoneCode: msg.code }));
        }
        if (!p || msg.id !== p.id) return;
        return this.finishDraft(new PreviewError("phone_error", msg.message, { phoneCode: msg.code }));
      }
      default:
        return; // unknown types are ignored, so later versions can add messages
    }
  }
}

/** `request` checked as the protocol allows it; a PreviewError says what is wrong. Exported for tests. */
export function checkEval(request: EvalRequest): EvalRequest {
  const { expressions } = request;
  if (!Array.isArray(expressions) || expressions.length === 0 || expressions.length > EVAL_LIMITS.expressions)
    throw new PreviewError("invalid_request", `give 1 to ${EVAL_LIMITS.expressions} expressions`);
  for (const e of expressions) {
    if (typeof e !== "string" || !e.trim()) throw new PreviewError("invalid_request", "an expression is empty");
    if ([...e].length > EVAL_LIMITS.length) throw new PreviewError("invalid_request", `an expression has at most ${EVAL_LIMITS.length} characters`);
  }
  if (request.at !== undefined && (typeof request.at !== "string" || !isInstant(request.at)))
    throw new PreviewError("invalid_request", "at must be an RFC 3339 date-time with an offset");
  if (request.scenario !== undefined && !isScenarioName(request.scenario))
    throw new PreviewError("invalid_request", `scenario must be a scenario's name, 1 to ${MAX_SCENARIO_NAME} characters`);
  if (request.system !== undefined && !isScenarioSystem(request.system)) throw new PreviewError("invalid_request", SYSTEM_FORM);
  if (request.family !== undefined && !isName(request.family)) throw new PreviewError("invalid_request", "family must be a family or region name");
  if (request.mode !== undefined && request.mode !== "light" && request.mode !== "dark") throw new PreviewError("invalid_request", "mode must be light or dark");
  if (request.locale !== undefined && !isLocaleTag(request.locale)) throw new PreviewError("invalid_request", "locale must be a language tag (en-US, de, pt-BR)");
  if (request.hourCycle !== undefined && request.hourCycle !== "h12" && request.hourCycle !== "h23") throw new PreviewError("invalid_request", "hour cycle must be h12 or h23");
  // `true` says the default (as the surface): passed on as nothing, as the protocol allows.
  if (request.interactive !== undefined && typeof request.interactive !== "boolean") throw new PreviewError("invalid_request", "interactive is a bool");
  if ((request.interactive as boolean | undefined) === true) delete request.interactive;
  return request;
}

/** What a malformed `system` is told. */
export const SYSTEM_FORM = "system must be {updated_ago, stale_after}, each whole seconds (0 to 31536000; 60 to 604800)";

/** A BCP 47 language tag as `aivi eval --locale` takes it: a language, then subtags (`en-US`, `zh-Hant-TW`). */
export const isLocaleTag = (s: unknown): s is string => typeof s === "string" && s.length <= 64 && /^[A-Za-z]{2,3}([-_][A-Za-z0-9]{1,8})*$/.test(s);
