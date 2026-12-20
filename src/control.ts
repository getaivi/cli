// The local control channel between `aivi serve` and the other commands:
// JSON over HTTP on a Unix socket in the user's private config directory
// (a named pipe on Windows), authenticated both ways with the control key
// in that directory, so only this user's processes can send drafts and
// they only ever talk to this user's server.
import { createServer, request, type Server } from "node:http";
import { chmodSync, lstatSync, statSync, unlinkSync } from "node:fs";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { ControlEndpoint } from "./config.ts";
import { PreviewError, SAMPLE_ACK_MS, SERVER_FEATURES, SYSTEM_FORM, checkEval, isLocaleTag, type DraftsState, type ErrorCode, type EvalRequest, type EvalResult, type Look, type PreviewServer, type RenderRequest, type RenderResult, type PhoneInfo, type SessionInfo, type TemplateAnswer, type TemplateRequest } from "./server.ts";
import { SESSION_NAME, checkSessionTag } from "./sessions.ts";
import { MAX_SCENARIO_NAME, isInstant, isName, isScenarioName, type RenderSpec } from "./protocol.ts";
import { SAMPLE_BYTES, SAMPLE_CHUNK, checkSampleFiles } from "./samples.ts";
import { isScenarioSystem, type ScenarioSystem } from "./defaults.ts";

const MAX_BODY = 2 * 1024 * 1024;

export interface Status {
  running: true; url: string; port: number; serverId: string; name: string; phone: PhoneInfo | null; pid: number;
  /** What this server passes on to the phone beyond version 1's first form (`SERVER_FEATURES`). Absent from older servers. */
  features?: string[];
  /** What the phone was last sent, for `aivi dev` to put its draft back after a one-off render. Absent from older servers. */
  drafts?: DraftsState;
  /** The develop sessions, the one changed last first. Absent from older servers. */
  sessions?: SessionInfo[];
}

/** A dev watch saying it runs (`alive`) or stopped (`ended`), with `look`. */
export interface WatchBeat { session: string; state: "alive" | "ended" }

/** What `render` and `dev` talk to: the running server or one in this process. */
export interface Renderer {
  render(request: RenderRequest, options: { timeoutMs?: number; waitMs?: number; signal?: AbortSignal }): Promise<RenderResult>;
  /**
   * The phone connected now, or null, and what it was last sent: `dev` sends
   * the current draft again to each new connection,
   * and once a one-off render that drew something else after it is over.
   * With `watch`, a dev watch says it runs or stopped (a newer server only).
   */
  look(signal?: AbortSignal, watch?: WatchBeat): Promise<Look>;
  /** Expressions evaluated on the phone (`aivi eval`). */
  evaluate(request: EvalRequest, options: { timeoutMs?: number; waitMs?: number; signal?: AbortSignal }): Promise<EvalResult>;
}

interface WireResult { ok: boolean; report: unknown; images: { family: string; mode: string; scale: number; png: string }[]; rttMs: number; phone: PhoneInfo; draftId?: number }

// Authentication, both ways, with the config directory's control key
// (config.ts). A client first asks `GET /v1/hello` with a fresh nonce; the
// server answers with its own nonce and a proof over both, so the client
// knows it reached its own server before it sends anything. Every other
// request carries that server nonce (used once) and a proof over it, the
// method, the route and the body; the reply carries a proof over its body.
// An impostor on the socket or the pipe learns nothing and can't answer.
const NONCE_HEX = /^[0-9a-f]{32}$/;
const mac = (key: Buffer, ...parts: (string | Buffer)[]) => {
  const h = createHmac("sha256", key);
  for (const p of parts) { h.update(p); h.update("\0"); }
  return h.digest("hex");
};
const digest = (body: Buffer | string) => createHash("sha256").update(body).digest("hex");
const same = (a: unknown, b: string) => typeof a === "string" && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function serveControl(endpoint: ControlEndpoint, server: PreviewServer, onStop: () => void): Promise<Server> {
  const { path, key } = endpoint;
  // Server nonces handed out by hello, each good once and for a few seconds.
  const issued = new Map<string, number>();
  const http = createServer((req, res) => {
    let nonce: string | undefined;
    // Serialize first, then send: a body that cannot be serialized becomes an
    // error reply, and nothing is written twice once headers are out.
    const reply = (status: number, body: unknown) => {
      if (res.headersSent || res.destroyed) return;
      let text: string;
      try {
        text = JSON.stringify(body);
      } catch {
        status = 200;
        text = JSON.stringify({ error: { code: "phone_error", message: "the phone's answer could not be passed on (it has no JSON form)" } });
      }
      try {
        const proof = nonce ? { "x-aivi-proof": mac(key, "aivi-control reply", nonce, digest(text)) } : {};
        res.writeHead(status, { "content-type": "application/json", ...proof }).end(text);
      } catch {
        res.destroy();
      }
    };
    const fail = (e: unknown) => {
      const err = e instanceof PreviewError ? e : new PreviewError("invalid_request", String((e as Error)?.message ?? e));
      reply(err.code === "invalid_request" ? 400 : 200, { error: { code: err.code, message: err.message, ...err.details } });
    };
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) { fail(new PreviewError("too_large", "the draft is too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("error", () => res.destroy());
    req.on("end", () => {
      if (size > MAX_BODY) return;
      const raw = Buffer.concat(chunks);
      try {
        if (req.method === "GET" && req.url === "/v1/hello") {
          const theirs = req.headers["x-aivi-nonce"];
          if (typeof theirs !== "string" || !NONCE_HEX.test(theirs)) return reply(400, { error: { code: "invalid_request", message: "hello needs a nonce" } });
          const now = Date.now();
          for (const [n, until] of issued) if (until < now) issued.delete(n);
          if (issued.size >= 64) issued.delete(issued.keys().next().value!);
          const ours = randomBytes(16).toString("hex");
          issued.set(ours, now + 10_000);
          return reply(200, { nonce: ours, proof: mac(key, "aivi-control server", theirs, ours) });
        }
        const given = req.headers["x-aivi-nonce"];
        const until = typeof given === "string" ? issued.get(given) : undefined;
        if (typeof given === "string") issued.delete(given);
        if (until === undefined || until < Date.now() || !same(req.headers["x-aivi-auth"], mac(key, "aivi-control client", given as string, req.method ?? "", req.url ?? "", digest(raw))))
          return reply(401, { error: { code: "unauthorized", message: "this request is not from an aivi that holds this config's control key" } });
        nonce = given as string;
        if (req.method === "GET" && req.url === "/v1/status") {
          const status: Status = {
            running: true, url: server.url(), port: server.port, serverId: server.serverId, name: server.name, phone: server.phone ?? null, pid: process.pid,
            features: [...SERVER_FEATURES], drafts: server.drafts, sessions: server.sessionList(),
          };
          return reply(200, status);
        }
        if (req.method === "POST" && req.url === "/v1/stop") {
          reply(200, { stopping: true });
          return onStop();
        }
        if (req.method === "POST" && req.url === "/v1/look") {
          const body = JSON.parse(raw.toString("utf8")) as { session?: unknown; state?: unknown };
          if (typeof body.session !== "string" || !SESSION_NAME.test(body.session) || (body.state !== "alive" && body.state !== "ended"))
            throw new PreviewError("invalid_request", "look takes a session's name and a state, alive or ended");
          void server.look(undefined, { session: body.session, state: body.state }).then((look) => reply(200, { look })).catch(fail);
          return;
        }
        if (req.method === "POST" && req.url === "/v1/watch") {
          // Held open while a dev watch runs, answered when the server stops: the connection
          // closing ends the watch at once, even when its process ran no handler to say so.
          const body = JSON.parse(raw.toString("utf8")) as { session?: unknown };
          if (typeof body.session !== "string" || !SESSION_NAME.test(body.session))
            throw new PreviewError("invalid_request", "watch takes a session's name");
          const gone = new AbortController();
          res.on("close", () => { if (!res.writableFinished) gone.abort(); });
          void server.holdWatch(body.session, gone.signal).then(() => reply(200, { stopped: true }));
          return;
        }
        if (req.method !== "POST" || (req.url !== "/v1/render" && req.url !== "/v1/template" && req.url !== "/v1/eval")) return reply(404, { error: { code: "invalid_request", message: "unknown route" } });
      } catch (e) {
        return fail(e);
      }
      // Every failure of the async part ends in `fail`, never in an unhandled rejection.
      void (async () => {
        const body = JSON.parse(raw.toString("utf8")) as { template?: unknown; values?: unknown; renders?: unknown; at?: unknown; timeoutMs?: number; waitMs?: number; request?: TemplateRequest; eval?: EvalRequest; queue?: unknown };
        const aborted = new AbortController();
        res.on("close", () => { if (!res.writableFinished) aborted.abort(); });
        if (req.url === "/v1/template") {
          if (!body.request || typeof body.request !== "object") throw new PreviewError("invalid_request", "request is missing");
          const answer = await server.templateRequest(body.request, { timeoutMs: body.timeoutMs, signal: aborted.signal, queue: body.queue === true });
          return reply(200, { answer });
        }
        if (req.url === "/v1/eval") {
          if (!body.eval || typeof body.eval !== "object") throw new PreviewError("invalid_request", "eval is missing");
          const { session, ...asked } = body.eval as EvalRequest & { session?: unknown };
          const tag = checkSessionTag(session);
          const result = await server.evaluate({ ...checkEval(asked), ...(tag ? { session: tag } : {}) }, { timeoutMs: body.timeoutMs, waitMs: body.waitMs, signal: aborted.signal });
          return reply(200, { result });
        }
        const result = await server.render(checkRequest(body), { timeoutMs: body.timeoutMs, waitMs: body.waitMs, signal: aborted.signal });
        const wire: WireResult = { ...result, images: result.images.map((i) => ({ ...i, png: i.png.toString("base64") })) };
        reply(200, { result: wire });
      })().catch(fail);
    });
  });
  return new Promise((resolve, reject) => {
    http.once("error", reject);
    http.listen(path, () => {
      http.off("error", reject);
      if (process.platform !== "win32") chmodSync(path, 0o600);
      resolve(http);
    });
  });
}

/** A render request from `aivi render`. Values left out are `{}`; values given as null go to the phone as they are (it says they are not an object). */
export function checkRequest(body: {
  template?: unknown; values?: unknown; renders?: unknown; at?: unknown; defaultAt?: unknown; scenario?: unknown; system?: unknown; locale?: unknown; hourCycle?: unknown;
  interactive?: unknown; watch?: unknown; limitedIfSupported?: unknown; islandIfSupported?: unknown; samples?: unknown; session?: unknown; show?: unknown;
}): RenderRequest {
  if (body.template === undefined) throw new PreviewError("invalid_request", "template is missing");
  const renders = body.renders ?? [];
  if (!Array.isArray(renders) || !renders.every((r: RenderSpec) => r && isName(r.family) && isName(r.mode) && typeof r.image === "boolean"))
    throw new PreviewError("invalid_request", "renders must be a list of {family, mode, image}");
  if (body.at !== undefined && (typeof body.at !== "string" || !isInstant(body.at)))
    throw new PreviewError("invalid_request", "at must be an RFC 3339 date-time with an offset");
  if (body.defaultAt !== undefined && (typeof body.defaultAt !== "string" || !isInstant(body.defaultAt)))
    throw new PreviewError("invalid_request", "defaultAt must be an RFC 3339 date-time with an offset");
  if (body.scenario !== undefined && !isScenarioName(body.scenario))
    throw new PreviewError("invalid_request", `scenario must be a scenario's name, 1 to ${MAX_SCENARIO_NAME} characters`);
  if (body.system !== undefined && !isScenarioSystem(body.system)) throw new PreviewError("invalid_request", SYSTEM_FORM);
  if (body.locale !== undefined && !isLocaleTag(body.locale)) throw new PreviewError("invalid_request", "locale must be a language tag (en-US, de, pt-BR)");
  if (body.hourCycle !== undefined && body.hourCycle !== "h12" && body.hourCycle !== "h23") throw new PreviewError("invalid_request", "hourCycle must be h12 or h23");
  // `true` says the default (as the surface), as the protocol has it: nothing is passed on.
  if (body.interactive !== undefined && typeof body.interactive !== "boolean") throw new PreviewError("invalid_request", "interactive is a bool");
  // Paths only: the server reads the pictures itself (no-follow, checked), so a draft stays small here.
  let samples: ReturnType<typeof checkSampleFiles>;
  try { samples = checkSampleFiles(body.samples); } catch (e) { throw new PreviewError("invalid_request", (e as Error).message); }
  // A session that isn't one (a name out of its form) is refused: the draft would land in another's.
  const session = checkSessionTag(body.session);
  if (body.session !== undefined && !session) throw new PreviewError("invalid_request", "session must be {name, template?, file?}, the name 1 to 48 of a-z, 0-9, ., _ and -");
  return {
    template: body.template, values: body.values === undefined ? {} : body.values, renders,
    ...(body.at === undefined ? {} : { at: body.at }),
    ...(body.defaultAt === undefined ? {} : { defaultAt: body.defaultAt }),
    ...(body.scenario === undefined ? {} : { scenario: body.scenario as string }),
    ...(body.system === undefined ? {} : { system: body.system as ScenarioSystem }),
    ...(body.locale === undefined ? {} : { locale: body.locale as string }),
    ...(body.hourCycle === undefined ? {} : { hourCycle: body.hourCycle as string }),
    ...(body.interactive === false ? { interactive: false as const } : {}),
    ...(body.watch === true ? { watch: true } : {}),
    ...(body.limitedIfSupported === true ? { limitedIfSupported: true } : {}),
    ...(body.islandIfSupported === true ? { islandIfSupported: true } : {}),
    ...(samples?.length ? { samples } : {}),
    ...(session ? { session } : {}),
    ...(body.show === true ? { show: true } : {}),
  };
}

/** The socket must be a socket owned by this user; anything else could be another user's impostor. */
function checkEndpoint(path: string): void {
  if (process.platform === "win32") return;
  let st;
  try { st = lstatSync(path); } catch { return; } // nothing there: the connect fails with no_server
  if (!st.isSocket() || st.uid !== process.getuid?.())
    throw new PreviewError("no_server", `${path} is not a preview server socket of yours; remove it`);
}

/** One HTTP exchange on the control socket: the status and the raw body. */
function exchange(path: string, method: string, route: string, headers: Record<string, string>, body: string | undefined, timeoutMs?: number, signal?: AbortSignal): Promise<{ status: number; headers: Record<string, unknown>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    checkEndpoint(path);
    // A connection of its own each time (no keep-alive): a socket kept from
    // a server that has since stopped would fail, or reach whoever took over.
    const req = request({ socketPath: path, method, path: route, agent: false, headers: { "content-type": "application/json", ...headers }, signal }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.on("error", (e: NodeJS.ErrnoException) => {
      if (signal?.aborted) return reject(new PreviewError("stopped", "cancelled"));
      reject(["ENOENT", "ECONNREFUSED", "ENOTSOCK"].includes(e.code ?? "")
        ? new PreviewError("no_server", "no preview server is running: start one with `aivi pair`")
        : e);
    });
    if (timeoutMs) req.setTimeout(timeoutMs, () => req.destroy(new PreviewError("timeout", "the preview server did not answer")));
    req.end(body);
  });
}

const untrusted = (path: string) => new PreviewError("untrusted", `the process listening at ${path} could not prove it is your \`aivi serve\` (it does not hold this config's control key); nothing was sent to it`);
const older = () => new PreviewError("unsupported", "the running `aivi serve` is older than this aivi: restart it (`aivi stop`, then `aivi pair` or `aivi serve`)");

/** Hello: the server proves it holds the key. Resolves the nonce to use for one request. */
async function hello(endpoint: ControlEndpoint, timeoutMs?: number, signal?: AbortSignal): Promise<string> {
  const mine = randomBytes(16).toString("hex");
  const r = await exchange(endpoint.path, "GET", "/v1/hello", { "x-aivi-nonce": mine }, undefined, timeoutMs, signal);
  let data: { nonce?: unknown; proof?: unknown; error?: { message?: unknown } };
  try { data = JSON.parse(r.body.toString("utf8")); } catch { throw untrusted(endpoint.path); }
  // A server from before the key has no hello.
  if (r.status === 404 && data?.error?.message === "unknown route") throw older();
  if (typeof data?.nonce !== "string" || !NONCE_HEX.test(data.nonce) || !same(data.proof, mac(endpoint.key, "aivi-control server", mine, data.nonce)))
    throw untrusted(endpoint.path);
  return data.nonce;
}

async function call(endpoint: ControlEndpoint, method: string, route: string, body?: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<unknown> {
  const nonce = await hello(endpoint, Math.min(timeoutMs ?? 2000, 2000), signal);
  const text = body === undefined ? "" : JSON.stringify(body);
  const r = await exchange(endpoint.path, method, route, {
    "x-aivi-nonce": nonce, "x-aivi-auth": mac(endpoint.key, "aivi-control client", nonce, method, route, digest(text)),
  }, body === undefined ? undefined : text, timeoutMs, signal);
  if (!same(r.headers["x-aivi-proof"], mac(endpoint.key, "aivi-control reply", nonce, digest(r.body)))) throw untrusted(endpoint.path);
  return JSON.parse(r.body.toString("utf8"));
}

/** The running server's status; `signal` cancels the request (with PreviewError "stopped"). */
export async function status(endpoint: ControlEndpoint, signal?: AbortSignal): Promise<Status> {
  return (await call(endpoint, "GET", "/v1/status", undefined, 2000, signal)) as Status;
}

export async function stop(endpoint: ControlEndpoint): Promise<void> {
  try {
    await call(endpoint, "POST", "/v1/stop", undefined, 2000);
  } catch (e) {
    if (!(e instanceof PreviewError) || e.code !== "unsupported") throw e;
    // A server from before the key: stopping it sends nothing worth keeping.
    await exchange(endpoint.path, "POST", "/v1/stop", {}, undefined, 2000);
  }
}

/** Removes a socket file left by a server that died, unless one is listening. */
export async function claimPath(endpoint: ControlEndpoint): Promise<void> {
  try {
    await status(endpoint);
    throw new PreviewError("busy", "a preview server is already running");
  } catch (e) {
    if (e instanceof PreviewError && e.code === "unsupported") throw new PreviewError("busy", "an older preview server is already running: stop it with `aivi stop`");
    if (!(e instanceof PreviewError) || e.code !== "no_server") throw e;
  }
  if (process.platform !== "win32") try { unlinkSync(endpoint.path); } catch { /* nothing there */ }
}

/**
 * How much longer than the phone's own deadline this side waits when
 * pictures go with a request: the server stops that deadline while it
 * sends them, a chunk at a time, each acked within `SAMPLE_ACK_MS`. The
 * server always answers first; this only keeps the wait from ending early.
 */
export function sampleAllowanceMs(files: unknown): number {
  let chunks = 0;
  for (const f of Array.isArray(files) ? (files as { path?: unknown }[]) : []) {
    if (typeof f?.path !== "string") continue;
    let size = SAMPLE_BYTES;
    try { size = Math.min(statSync(f.path).size, SAMPLE_BYTES); } catch { /* the server reports it */ }
    chunks += Math.max(1, Math.ceil(size / SAMPLE_CHUNK));
  }
  return chunks * SAMPLE_ACK_MS;
}

/** Sends a save, release or read to the phone through the running server and waits for its answer. */
export async function templateCall(endpoint: ControlEndpoint, request: TemplateRequest, timeoutMs: number, queue = false): Promise<TemplateAnswer> {
  const budget = timeoutMs + sampleAllowanceMs(request.sample_files) + 5_000;
  // `queue`: wait for a save or release already under way (one at a time, a person confirms each), within `timeoutMs`.
  const reply = (await call(endpoint, "POST", "/v1/template", { request, timeoutMs, ...(queue ? { queue: true } : {}) }, budget)) as
    { answer?: TemplateAnswer; error?: { code: ErrorCode | "invalid_request"; message: string } & Record<string, unknown> };
  if (reply.error) {
    const { code, message, ...details } = reply.error;
    // A server from an older aivi has no such route.
    if (code === "invalid_request" && message === "unknown route") throw older();
    throw new PreviewError(code, message, details);
  }
  return reply.answer!;
}

export class ControlClient implements Renderer {
  private readonly endpoint: ControlEndpoint;
  constructor(endpoint: ControlEndpoint) { this.endpoint = endpoint; }

  async render(request: RenderRequest, options: { timeoutMs?: number; waitMs?: number; signal?: AbortSignal }): Promise<RenderResult> {
    const { signal, ...wire } = options;
    const budget = (options.timeoutMs ?? 15_000) + (options.waitMs ?? 0) + sampleAllowanceMs(request.samples) + 5_000;
    // Aborting closes the request; the server then drops the draft if it has not reached the phone.
    const reply = (await call(this.endpoint, "POST", "/v1/render", { ...request, ...wire }, budget, signal)) as
      { result?: WireResult; error?: { code: ErrorCode; message: string } & Record<string, unknown> };
    if (reply.error) {
      const { code, message, ...details } = reply.error;
      throw new PreviewError(code, message, details);
    }
    const r = reply.result!;
    return { ...r, images: r.images.map((i) => ({ ...i, png: Buffer.from(i.png, "base64") })) };
  }

  async evaluate(request: EvalRequest, options: { timeoutMs?: number; waitMs?: number; signal?: AbortSignal }): Promise<EvalResult> {
    const { signal, ...wire } = options;
    const budget = (options.timeoutMs ?? 15_000) + (options.waitMs ?? 0) + 5_000;
    const reply = (await call(this.endpoint, "POST", "/v1/eval", { eval: request, ...wire }, budget, signal)) as
      { result?: EvalResult; error?: { code: ErrorCode | "invalid_request"; message: string } & Record<string, unknown> };
    if (reply.error) {
      const { code, message, ...details } = reply.error;
      // A server from an older aivi has no such route.
      if (code === "invalid_request" && message === "unknown route") throw older();
      throw new PreviewError(code, message, details);
    }
    return reply.result!;
  }

  async look(signal?: AbortSignal, watch?: WatchBeat): Promise<Look> {
    if (watch && this.beats !== false) {
      const reply = (await call(this.endpoint, "POST", "/v1/look", watch, 2000, signal)) as { look?: Look; error?: { code: ErrorCode; message: string } };
      if (!reply.error && reply.look) {
        this.beats = true;
        const l = reply.look;
        return { phone: l.phone ?? null, ...(isDrafts(l.drafts) ? { drafts: l.drafts } : {}), ...(Array.isArray(l.sessions) ? { sessions: l.sessions } : {}) };
      }
      // A server from before sessions: it has no such route; its status says the rest.
      if (reply.error?.message !== "unknown route") throw new PreviewError(reply.error?.code ?? "invalid_request", reply.error?.message ?? "no answer");
      this.beats = false;
    }
    const s = await status(this.endpoint, signal);
    return { phone: s.phone, ...(isDrafts(s.drafts) ? { drafts: s.drafts } : {}), ...(Array.isArray(s.sessions) ? { sessions: s.sessions } : {}) };
  }

  /**
   * Held while a dev watch of `session` runs: the server takes the
   * connection closing as the watch's end, however it ends. Resolves true
   * when the server lets it go (it stopped), false when it does not take
   * one (a server from an older CLI); rejects when the server cannot be
   * reached. `signal` lets it go.
   */
  async holdWatch(session: string, signal: AbortSignal): Promise<boolean> {
    const reply = (await call(this.endpoint, "POST", "/v1/watch", { session }, undefined, signal)) as { stopped?: boolean; error?: unknown };
    return reply.stopped === true;
  }

  /** Whether the server takes a dev watch's `look` (undefined until asked once). */
  private beats?: boolean;
}

/** A server's `drafts`, when it is one this CLI reads (a newer server may say more). */
function isDrafts(v: unknown): v is DraftsState {
  const d = v as DraftsState;
  return typeof v === "object" && v !== null && Number.isSafeInteger(d.last) && Number.isSafeInteger(d.watched)
    && typeof d.busy === "boolean" && typeof d.idleMs === "number" && Number.isFinite(d.idleMs);
}
