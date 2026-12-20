// The template API for tests: the public API's template routes, answering
// with the wire fixtures in fixtures/spec/wire (ids, numbers and
// hashes filled in), with switches to make it misbehave the ways the real
// one can. Also the app API's `GET /templates/library`, which only the fake
// phone (fake-template-phone.ts) calls: the public API has none.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";

const WIRE = new URL("./fixtures/spec/wire/", import.meta.url);

/** A wire fixture, parsed fresh on every call so tests can change it. */
export function fixture(name: string): Record<string, any> {
  return JSON.parse(readFileSync(new URL(name, WIRE), "utf8"));
}

export const TOKEN = "aivi_test_token_0123456789";

export interface Recorded { method: string; path: string; headers: IncomingMessage["headers"]; body: Buffer }
export interface Answer { status: number; body?: unknown; headers?: Record<string, string> }

export interface FakeVersion { id: string; hash: string; created_at: string; number: string | null; released_at: string | null; body: unknown; source: string }
export interface FakeTemplate {
  id: string; name: string; versions: FakeVersion[]; sample_values?: Record<string, unknown>;
  subtitle?: string | null; description?: string | null; category?: { slug: string; name: string } | null;
}
/** A template of someone else's that the account pins (Library's `from_others`). */
export interface FakeOther extends FakeTemplate { author: string; available: boolean }

/** A version saved from `source`, as the API stores it. */
export function fakeVersion(source: string, number: string | null = null): FakeVersion {
  return {
    id: randomUUID(), hash: createHash("sha256").update(source).digest("hex"), created_at: "2026-11-20T10:00:00Z",
    number, released_at: number ? "2026-11-20T11:00:00Z" : null, body: JSON.parse(source), source,
  };
}

const VERSION_SUMMARY_KEYS = ["id", "number", "released", "created_at", "released_at", "hash", "requires"];

export class FakeApi {
  token = TOKEN;
  subscription: Record<string, unknown> = { state: "active", expires_at: null, renews: false };
  /** The rendering switch: off answers saves and releases `503 rendering_disabled`, as in production today. */
  rendering = true;
  /** How many of the next checks answer `503 checker_unavailable`. */
  checkerDown = 0;
  /** Releases answer `409 release_conflict`. */
  releaseConflict = false;
  /** Releases after the first break the contract. */
  breaking = false;
  /** Answer the next request on this path with this, instead of the usual. */
  overrides = new Map<string, Answer>();
  readonly requests: Recorded[] = [];
  readonly templates = new Map<string, FakeTemplate>();
  /** Aivi's templates: what a request with `X-Aivi-As: aivi` works on, for a member. */
  readonly aivi = new Map<string, FakeTemplate>();
  /** Whether the token's account is a member of Aivi. */
  member = true;
  /** Aivi's templates in Discover, with their order. */
  readonly discover = new Map<string, number>();
  /** A template's visibility when it isn't in Discover (default private). */
  readonly visibility = new Map<string, string>();
  /** The pictures each account uploaded (`POST /templates/media`): "mine" or "aivi", to their hashes. */
  readonly media = new Map<string, Set<string>>();
  /** Templates of others in the Library. */
  readonly others: FakeOther[] = [];
  /** The rendering switch for others' templates (`owner=others|any`, the Library): off answers `503 rendering_disabled`, as in production today. */
  library = true;
  /** Listing pages hold this many items (the real API: 50). */
  pageSize = 50;
  /** Source answers carry this text instead of the saved one (a server that changed it). */
  tamperSource?: string;
  private server?: Server;

  get url(): string {
    return `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const recorded = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) };
        this.requests.push(recorded);
        const answer = this.answer(recorded);
        res.writeHead(answer.status, { "content-type": "application/json", ...answer.headers });
        res.end(answer.body === undefined ? "" : JSON.stringify(answer.body));
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()) ?? resolve());
  }

  /** The requests to `path` (without the query). */
  to(method: string, path: string): Recorded[] {
    return this.requests.filter((r) => r.method === method && r.path.split("?")[0] === path);
  }

  private answer(req: Recorded): Answer {
    const override = this.overrides.get(`${req.method} ${req.path}`);
    if (override) { this.overrides.delete(`${req.method} ${req.path}`); return override; }
    if (req.headers.authorization !== `Token ${this.token}`) return { status: 401, body: { detail: "Could not validate credentials" } };
    if (req.method === "GET" && req.path === "/account") return { status: 200, body: { subscription: this.subscription } };
    if (this.subscription.state !== "active")
      return { status: 402, body: { detail: "No active subscription was found", code: "subscription_inactive", expired_at: this.subscription.expired_at ?? null } };
    // `X-Aivi-As: aivi`: a member acting for Aivi works on Aivi's templates.
    const acting = req.headers["x-aivi-as"];
    if (acting !== undefined && acting !== "aivi") return { status: 400, body: { detail: "X-Aivi-As takes only aivi.", code: "unknown_publisher" } };
    if (acting === "aivi" && !this.member) return { status: 403, body: { detail: "Only Aivi's members can act for Aivi.", code: "not_an_aivi_member" } };
    const templates = acting === "aivi" ? this.aivi : this.templates;

    if (req.method === "GET" && req.path === "/template-categories") {
      if (!this.rendering) return { status: 503, body: fixture("valid/error.rendering-disabled.json") };
      return { status: 200, body: fixture("valid/template-categories.launch.json") };
    }
    if (req.method === "POST" && (req.path === "/templates/media" || req.path === "/templates/media?form=asset")) {
      // As the API answers it: the stored picture's url, by the hash of what it stored (here, the bytes
      // sent; an asset, `form=asset`, stores other bytes than a sample of the same file).
      const asset = req.path.endsWith("?form=asset");
      const types = asset ? ["image/png"] : ["image/png", "image/jpeg", "image/webp"];
      if (!types.includes(String(req.headers["content-type"]))) return { status: 415, body: { detail: "Send a PNG, JPEG or WebP picture.", code: "media_unsupported" } };
      const hash = createHash("sha256").update(asset ? Buffer.concat([Buffer.from("asset:"), req.body]) : req.body).digest("hex");
      const owner = acting === "aivi" ? "aivi" : "mine";
      const mine = this.media.get(owner) ?? new Set<string>();
      this.media.set(owner, mine);
      const created = !mine.has(hash);
      mine.add(hash);
      return { status: created ? 201 : 200, body: { url: `https://getaivi.app/t/media/${hash}.webp`, width: 512, height: 384, bytes: req.body.length } };
    }
    if (req.method === "POST" && req.path === "/templates/validate") {
      if (this.checkerDown > 0) return this.checkerUnavailable();
      return { status: 200, body: this.check(req.body) };
    }
    if (req.method === "POST" && req.path === "/templates/validate?checks=1") {
      if (this.checkerDown > 0) return this.checkerUnavailable();
      return this.checkAll(req.body);
    }
    const [pathname, query = ""] = req.path.split("?");
    const params = new URLSearchParams(query);
    if (req.method === "GET" && pathname === "/templates") {
      const owner = params.get("owner") ?? "mine";
      if (!["mine", "others", "any"].includes(owner))
        return { status: 422, body: { detail: [{ type: "literal_error", loc: ["query", "owner"], msg: "Input should be 'mine', 'others' or 'any'" }] } };
      if (owner !== "mine" && !this.library) return { status: 503, body: fixture("valid/error.rendering-disabled.json") };
      const mine = [...templates.values()].map((t) => ({ item: this.mineItem(t), name: t.name }));
      const others = this.others.map((o) => ({ item: this.otherItem(o), name: o.name }));
      // `any` in the server's order (the templates' age), which interleaves the two: here by the template's own name.
      const rows = owner === "mine" ? mine : owner === "others" ? others : [...mine, ...others].sort((a, b) => a.name.localeCompare(b.name));
      return { status: 200, body: this.page(rows.map((r) => r.item), params) };
    }
    if (req.method === "GET" && pathname === "/templates/library") {
      if (!this.library) return { status: 503, body: fixture("valid/error.rendering-disabled.json") };
      return { status: 200, body: { mine: [...templates.values()].map((t) => this.mineItem(t)), from_others: this.others.map((o) => this.otherItem(o)) } };
    }
    const source = /^\/templates\/versions\/([0-9a-f-]{36})\/source$/.exec(pathname ?? "");
    if (req.method === "GET" && source) {
      const mine = [...templates.values()].flatMap((t) => t.versions.map((v) => ({ t, v }))).find((x) => x.v.id === source[1]);
      const theirs = this.others.filter((o) => o.available).map((o) => ({ t: o, v: o.versions.find((v) => v.number)! })).find((x) => x.v?.id === source[1]);
      const found = mine ?? theirs;
      if (!found) return { status: 404, body: { detail: "Not found" } };
      return { status: 200, body: { version_id: found.v.id, template_id: found.t.id, hash: found.v.hash, source: this.tamperSource ?? found.v.source } };
    }
    const versions = /^\/templates\/([0-9a-f-]{36})\/versions$/.exec(pathname ?? "");
    if (req.method === "GET" && versions) {
      const t = templates.get(versions[1]!);
      if (!t) return { status: 404, body: { detail: "Not found" } };
      return { status: 200, body: this.page(t.versions.map((v) => this.summaryOf(v)), params) };
    }
    if (req.method === "POST" && req.path === "/templates") {
      const payload = JSON.parse(req.body.toString("utf8"));
      if (typeof payload.name !== "string" || payload.name.length < 1 || payload.name.length > 64)
        return { status: 422, body: { detail: [{ type: "string_too_long", loc: ["body", "name"], msg: "String should have at most 64 characters" }] } };
      const template: FakeTemplate = { id: randomUUID(), name: payload.name, versions: [] };
      templates.set(template.id, template);
      return { status: 201, body: this.templateBody(template) };
    }
    const discover = /^\/templates\/([0-9a-f-]{36})\/discover$/.exec(req.path);
    if (discover) {
      const t = templates.get(discover[1]!);
      if (!t) return { status: 404, body: { detail: "Not found" } };
      if (acting !== "aivi") return { status: 403, body: { detail: "Only Aivi's templates are listed in Discover.", code: "not_aivis" } };
      if (req.method === "DELETE") {
        const was = this.discover.delete(t.id);
        return { status: 200, body: { featured: false, position: null, visibility: was ? "private" : (this.visibility.get(t.id) ?? "private") } };
      }
      if (!t.versions.some((v) => v.number)) return { status: 409, body: { detail: "A link shares the released version; release a version first.", code: "version_not_released" } };
      const position = JSON.parse(req.body.toString("utf8")).position as number;
      this.discover.set(t.id, position);
      return { status: 200, body: { featured: true, position, visibility: "featured" } };
    }
    const match = /^\/templates\/([0-9a-f-]{36})(\/versions|\/release|\/versions\/[0-9a-f-]{36})?$/.exec(req.path);
    const template = match ? templates.get(match[1]!) : undefined;
    if (!match || !template) return { status: 404, body: { detail: "Not found" } };
    if (req.method === "GET" && !match[2]) return { status: 200, body: this.templateBody(template) };
    if (req.method === "PATCH" && !match[2]) {
      const payload = JSON.parse(req.body.toString("utf8"));
      if ("category" in payload && payload.category !== null) {
        const known = (fixture("valid/template-categories.launch.json").items as { slug: string; name: string }[]).find((c) => c.slug === payload.category);
        if (!known) return { status: 422, body: { detail: "No category has that slug.", code: "unknown_category" } };
        template.category = { slug: known.slug, name: known.name };
      } else if ("category" in payload) template.category = null;
      if ("subtitle" in payload) template.subtitle = payload.subtitle;
      if ("description" in payload) template.description = payload.description;
      if (typeof payload.name === "string") template.name = payload.name;
      return { status: 200, body: this.templateBody(template) };
    }
    if (req.method === "POST" && match[2] === "/versions") return this.save(template, req.body);
    if (req.method === "GET" && match[2]?.startsWith("/versions/")) {
      const version = template.versions.find((v) => v.id === match[2]!.slice("/versions/".length));
      if (!version) return { status: 404, body: { detail: "This template has no such version.", code: "version_not_found" } };
      return { status: 200, body: this.versionBody(version) };
    }
    if (req.method === "POST" && match[2] === "/release") return this.release(template, JSON.parse(req.body.toString("utf8")));
    return { status: 405, body: { detail: "Method Not Allowed" } };
  }

  private checkerUnavailable(): Answer {
    this.checkerDown--;
    return { status: 503, body: fixture("valid/error.checker-unavailable.json"), headers: { "retry-after": "0" } };
  }

  /** The verdict: not JSON is `json.invalid`; `formt(` is the invalid fixture's unknown function; anything else is valid. */
  check(body: Buffer): Record<string, any> {
    if (body.length > 131_072) return { valid: false, errors: [{ code: "json.too_large", pointer: "", offset: null, message: "The template is larger than 131072 bytes.", suggestion: null }], warnings: [], requires: null, contract: null };
    try { JSON.parse(body.toString("utf8")); } catch {
      return { valid: false, errors: [{ code: "json.invalid", pointer: "", offset: null, message: "The text is not valid JSON.", suggestion: null }], warnings: [], requires: null, contract: null };
    }
    if (body.includes("formt(")) return fixture("valid/validation-report.invalid.json");
    return fixture("valid/validation-report.valid.json");
  }

  /**
   * The checks as the API answers them, without a checker: a values check
   * fails with `value.type` at `/temp` when temp is not a number, and a
   * scenario named "Broken" with `lint.example_error`; each at the `at`
   * asked, else 2026-12-14T09:00:00Z.
   */
  private checkAll(body: Buffer): Answer {
    const request = JSON.parse(body.toString("utf8")) as { template: string; checks: Record<string, any>[] };
    if (!Array.isArray(request.checks) || request.checks.length < 1 || request.checks.length > 16)
      return { status: 422, body: { detail: [{ type: "too_long", loc: ["body", "checks"], msg: "List should have at most 16 items" }] } };
    const report = this.check(Buffer.from(request.template, "utf8"));
    if (!report.valid) return { status: 200, body: { ...report, checks: [] } };
    const model = fixture("valid/validation-report.with-checks.json").checks[0];
    const checks = request.checks.map((c) => {
      const errors = [];
      if ("values" in c && typeof c.values?.temp !== "number")
        errors.push({ code: "value.type", pointer: "/temp", offset: null, message: "temp is a number", suggestion: null });
      if (c.scenario === "Broken")
        errors.push({ code: "lint.example_error", pointer: "/body/children/0/text", offset: 1, message: "the expression fails with these values", suggestion: null });
      return {
        ...model, kind: "values" in c ? "values" : "scenario", scenario: "values" in c ? null : c.scenario, at: c.at ?? "2026-12-14T09:00:00Z",
        valid: errors.length === 0, errors, warnings: [],
      };
    });
    return { status: 200, body: { ...report, checks } };
  }

  private save(template: FakeTemplate, body: Buffer): Answer {
    if (!this.rendering) return { status: 503, body: fixture("valid/error.rendering-disabled.json") };
    if (this.checkerDown > 0) return this.checkerUnavailable();
    const report = this.check(body);
    if (!report.valid) {
      const error = fixture("valid/error.template-invalid.json");
      return { status: 422, body: { ...error, errors: report.errors, warnings: report.warnings } };
    }
    // As the API: a draft never holds a sample reference (the app saves the pictures' URLs instead).
    if (/"sample:[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.(png|jpg|jpeg|webp)"/.test(body.toString("utf8"))) {
      const error = fixture("valid/error.template-invalid.json");
      return { status: 422, body: { ...error, errors: [{ code: "sample.unresolved", pointer: "/scenarios", offset: null, message: "a sample picture is saved through the Aivi app: pair your phone and run `aivi push --via phone`", suggestion: null }], warnings: [] } };
    }
    // Nor an asset's file: the app uploads it and saves `media` in its place.
    const assets = (JSON.parse(body.toString("utf8")) as { assets?: Record<string, { file?: unknown }> }).assets ?? {};
    const unresolved = Object.keys(assets).find((id) => assets[id]?.file !== undefined);
    if (unresolved !== undefined) {
      const error = fixture("valid/error.template-invalid.json");
      return { status: 422, body: { ...error, errors: [{ code: "asset.unresolved", pointer: `/assets/${unresolved}/file`, offset: null, message: "an asset's picture is saved through the Aivi app: pair your phone and run `aivi push --via phone`", suggestion: null }], warnings: [] } };
    }
    const version: FakeVersion = {
      id: randomUUID(), hash: createHash("sha256").update(body).digest("hex"),
      created_at: new Date().toISOString().replace(/\.\d+Z$/, "Z"), number: null, released_at: null, body: JSON.parse(body.toString("utf8")), source: body.toString("utf8"),
    };
    template.versions.unshift(version);
    return { status: 201, body: { ...this.versionBody(version), warnings: report.warnings } };
  }

  private release(template: FakeTemplate, request: { version_id: string; apply_to_my_widgets?: boolean; acknowledge_breaking?: boolean; dry_run?: boolean }): Answer {
    if (!this.rendering) return { status: 503, body: fixture("valid/error.rendering-disabled.json") };
    const version = template.versions.find((v) => v.id === request.version_id);
    if (!version) return { status: 404, body: { detail: "This template has no such version.", code: "version_not_found" } };
    if (version.number) return { status: 409, body: fixture("valid/error.version-already-released.json") };
    if (this.releaseConflict) return { status: 409, body: fixture("valid/error.release-conflict.json") };
    const previous = template.versions.find((v) => v.number);
    let summary: Record<string, any>;
    if (!previous) {
      summary = fixture("valid/release-result.first-release.json").summary;
    } else {
      const [major, minor] = previous.number!.split(".").map(Number) as [number, number];
      summary = this.breaking
        ? { ...fixture("valid/release-result.dry-run.json").summary, number: `${major + 1}.0`, previous_number: previous.number }
        : { number: `${major}.${minor + 1}`, previous_number: previous.number, breaking: false, changes: [], needs_values: [], devices_unable: 0 };
    }
    if (request.apply_to_my_widgets && summary.breaking && !request.acknowledge_breaking)
      return { status: 409, body: { ...fixture("valid/error.breaking-not-acknowledged.json"), summary } };
    if (!request.dry_run) {
      version.number = summary.number;
      version.released_at = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    }
    const applied = request.apply_to_my_widgets && !request.dry_run
      ? [{ kind: "widget", id: "0196a0c6-3d4e-7e5f-a061-7c8d9e0f1a21", slug: "garden", version_id: version.id }]
      : [];
    return { status: 200, body: { released: !request.dry_run, version: this.summaryOf(version), summary, applied_to: applied } };
  }

  private summaryOf(v: FakeVersion): Record<string, unknown> {
    const full = this.versionBody(v);
    return Object.fromEntries(VERSION_SUMMARY_KEYS.map((k) => [k, full[k]]));
  }

  private versionBody(v: FakeVersion): Record<string, any> {
    return { ...fixture("valid/version.draft.json"), id: v.id, hash: v.hash, created_at: v.created_at, number: v.number, released: v.number !== null, released_at: v.released_at, body: v.body, warnings: [] };
  }

  /** One page of `items`; the cursor is the offset, as text. */
  private page(items: unknown[], params: URLSearchParams): Record<string, unknown> {
    const size = Math.min(Number(params.get("limit") ?? 50), this.pageSize);
    const from = Number(params.get("cursor") ?? 0);
    return { items: items.slice(from, from + size), next_cursor: from + size < items.length ? String(from + size) : null };
  }

  private cardOf(t: FakeTemplate): Record<string, any> {
    const full = this.templateBody(t);
    return Object.fromEntries(["id", "public_id", "path", "name", "subtitle", "category", "kinds", "visibility", "author", "sample_values", "released"].map((k) => [k, full[k]]));
  }

  private mineItem(t: FakeTemplate): Record<string, any> {
    return { ...this.cardOf(t), mine: true, update_available: false, pinned: [] };
  }

  private otherItem(o: FakeOther): Record<string, any> {
    const card = this.cardOf(o);
    return {
      ...card, author: { display_name: o.author, by_aivi: false }, mine: false, update_available: false,
      ...(o.available ? {} : { public_id: null, path: null, name: "No longer available", sample_values: {} }),
      pinned: [{ kind: "widget", id: "0196a0c6-3d4e-7e5f-a061-7c8d9e0f1a21", slug: "theirs", version_id: card.released?.version_id }],
    };
  }

  private templateBody(t: FakeTemplate): Record<string, any> {
    const released = t.versions.find((v) => v.number);
    const base = fixture("valid/template.new.json");
    return {
      ...base, id: t.id, name: t.name, ...(t.sample_values ? { sample_values: t.sample_values } : {}),
      ...("subtitle" in t ? { subtitle: t.subtitle } : {}), ...("description" in t ? { description: t.description } : {}),
      ...("category" in t ? { category: t.category } : {}),
      kinds: released ? ["widget"] : [],
      released: released ? { version_id: released.id, hash: released.hash, requires: { spec: 1, core: 1, expr: 1 }, state: "ok", number: released.number } : null,
      versions: t.versions.map((v) => this.summaryOf(v)),
    };
  }
}
