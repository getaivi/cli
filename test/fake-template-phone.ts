// What the app does with template_save and template_release, for
// tests: asks (the `decide` hook plays the person), then
// calls the fake API as the signed-in user and answers template_result.
// And template_read: the call, without a question.
import { createHash } from "node:crypto";
import type { Message } from "../src/protocol.ts";
import type { FakePhone } from "./fake-phone.ts";
import { TOKEN } from "./fake-api.ts";

export interface Asked { id: number; type: string; question: string }

/** Every `template_read` kind this fake answers, for `ready.templates.reads`. */
export const READS = ["templates", "template", "versions", "library", "source", "validate"];

export interface TemplatePhoneOptions {
  api: string;
  /** The person's answer to each question; the default confirms. */
  decide?: (asked: Asked) => boolean | Promise<boolean>;
  /** Custom templates off in the app. */
  gateOff?: boolean;
  /**
   * The account's plan as the app knows it (P2): without one, the app shows
   * its paywall in place of the question (asked as `plan`); bought, a save
   * goes on without asking again and a release still asks; closed, the
   * computer gets a 402. `ended` is the day a plan ended.
   */
  plan?: { state: "active" } | { state: "none" } | { state: "ended"; ended: string };
}

export function templatePhone(options: TemplatePhoneOptions) {
  const asked: Asked[] = [];
  const reads: Record<string, unknown>[] = [];
  const cancelled: number[] = [];
  const results: Record<string, unknown>[] = [];
  /** Every `template_save` as it came, to check what a push sends. */
  const saves: Record<string, unknown>[] = [];
  /** The request being handled acts for Aivi (`as`): every call sends X-Aivi-As. */
  let acting = false;
  const call = async (method: string, path: string, body?: string | Buffer) => {
    const res = await fetch(options.api + path, {
      method, body: body as BodyInit | undefined,
      headers: { authorization: `Token ${TOKEN}`, "content-type": "application/json", ...(acting ? { "x-aivi-as": "aivi" } : {}) },
    });
    const text = await res.text();
    return { status: res.status, ok: res.ok, data: text ? JSON.parse(text) : undefined };
  };
  const answer = (phone: FakePhone, id: number, fields: Record<string, unknown>) => {
    const message = { type: "template_result", id, ...fields };
    results.push(message);
    phone.send(message);
  };
  const ask = async (id: number, type: string, question: string) => {
    const a = { id, type, question };
    asked.push(a);
    return await (options.decide ?? (() => true))(a);
  };
  /** The paywall when there is no plan: true to go on (bought, or a plan already), else the refusal was sent. */
  const planned = async (phone: FakePhone, id: number, name: string): Promise<"bought" | "held" | "refused"> => {
    const plan = options.plan ?? { state: "active" };
    if (plan.state === "active" || acting) return "held";
    if (await ask(id, "plan", `A plan to save "${name}"`)) {
      options.plan = { state: "active" };
      return "bought";
    }
    answer(phone, id, { ok: false, status: 402, error: {
      code: "subscription_inactive", detail: "This account needs an Aivi plan to save and release templates; none was started on the phone.",
      plan_offered: true, ...(plan.state === "ended" ? { expired_at: plan.ended } : {}),
    } });
    return "refused";
  };
  const failed = (phone: FakePhone, id: number, r: { status: number; data: unknown }, extra: Record<string, unknown> = {}) =>
    // As the app does: an API answer without a code gets one from its status.
    answer(phone, id, { ok: false, status: r.status, error: { code: r.status === 404 ? "not_found" : "http_error", ...(r.data as Record<string, unknown>), ...extra } });

  const handle = async (msg: Message, phone: FakePhone) => {
    const id = msg.id as number;
    acting = msg.as === "aivi";
    if (msg.type === "template_cancel") { cancelled.push(id); return; }
    if (options.gateOff) return answer(phone, id, { ok: false, error: { code: "rendering_disabled", detail: "Custom templates are off in this app." } });
    if (msg.type === "template_read") {
      reads.push(msg);
      const page = (cursor: unknown) => `?limit=50${typeof cursor === "string" ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const paths: Record<string, () => [string, string, (string | Buffer)?]> = {
        templates: () => ["GET", `/templates${page(msg.cursor)}`],
        template: () => ["GET", `/templates/${msg.template_id}`],
        versions: () => ["GET", `/templates/${msg.template_id}/versions${page(msg.cursor)}`],
        library: () => ["GET", "/templates/library"],
        source: () => ["GET", `/templates/versions/${msg.version_id}/source`],
        validate: () => ["POST", "/templates/validate", Buffer.from(msg.body as string, "base64")],
      };
      const route = paths[msg.read as string];
      if (!route) return answer(phone, id, { ok: false, error: { code: "invalid_request", detail: "Unknown read." } });
      const r = await call(...route());
      if (!r.ok) return failed(phone, id, r);
      return answer(phone, id, { ok: true, result: r.data });
    }
    if (msg.type === "template_save") {
      // Sample pictures not on this phone: asked for first, before any question.
      const samples = msg.samples as Record<string, { sha256: string }> | undefined;
      const lacking = phone.lacking(samples);
      if (lacking.length) return phone.send({ type: "samples_needed", id, sha256: lacking });
      saves.push(msg);
      let body = Buffer.from(msg.body as string, "base64");
      let templateId = msg.template_id as string | null;
      let name = msg.name as string | null;
      if (templateId) {
        const t = await call("GET", `/templates/${templateId}`);
        if (!t.ok) return failed(phone, id, t);
        name = t.data.name;
      }
      const plan = await planned(phone, id, name ?? "");
      if (plan === "refused") return;
      // Bought: the purchase was the yes.
      if (plan === "held" && !(await ask(id, "save", `Save "${name}" to your templates?`))) return answer(phone, id, { ok: false, error: { code: "declined", detail: "Declined on the phone." } });
      // After the tap: each picture uploaded, and each reference replaced by its URL (and nothing else).
      // Asset files (root `assets`, with the `assets` feature) are uploaded as assets, and each
      // `"file": "<name>"` member replaced by `"media": "<url>"`; a file that is both is uploaded in each form.
      let parsed: { assets?: Record<string, { file?: unknown }>; scenarios?: unknown } = {};
      try { parsed = JSON.parse(body.toString("utf8")); } catch { /* the API refuses it */ }
      const assetIds = Object.entries(parsed.assets ?? {}).filter(([, a]) => typeof a?.file === "string" && samples?.[a.file as string]);
      const sampleRefs = JSON.stringify(parsed.scenarios ?? {});
      const pictures: Record<string, string> = {};
      const assetUrls: Record<string, string> = {};
      const byFile: Record<string, string> = {};
      for (const [, a] of assetIds) {
        const fileName = a.file as string;
        if (byFile[fileName]) continue;
        const res = await fetch(options.api + "/templates/media?form=asset", {
          method: "POST", body: phone.samples.get(samples![fileName]!.sha256)! as unknown as BodyInit,
          headers: { authorization: `Token ${TOKEN}`, "content-type": "image/png", ...(acting ? { "x-aivi-as": "aivi" } : {}) },
        });
        const data = await res.json() as Record<string, unknown>;
        if (!res.ok) return answer(phone, id, { ok: false, status: res.status, error: { code: "http_error", ...data } });
        byFile[fileName] = data.url as string;
      }
      for (const [assetId, a] of assetIds) assetUrls[assetId] = byFile[a.file as string]!;
      for (const [sampleName, info] of Object.entries(samples ?? {})) {
        // An asset file only: not a sample picture.
        if (byFile[sampleName] && !sampleRefs.includes(JSON.stringify(`sample:${sampleName}`))) continue;
        const bytes = phone.samples.get(info.sha256)!;
        const ext = sampleName.slice(sampleName.lastIndexOf(".") + 1).toLowerCase();
        const type = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
        const res = await fetch(options.api + "/templates/media", {
          method: "POST", body: bytes as unknown as BodyInit,
          headers: { authorization: `Token ${TOKEN}`, "content-type": type, ...(acting ? { "x-aivi-as": "aivi" } : {}) },
        });
        const data = await res.json() as Record<string, unknown>;
        if (!res.ok) return answer(phone, id, { ok: false, status: res.status, error: { code: "http_error", ...data } });
        pictures[sampleName] = data.url as string;
      }
      let text = body.toString("utf8");
      for (const [sampleName, url] of Object.entries(pictures)) text = text.split(JSON.stringify(`sample:${sampleName}`)).join(JSON.stringify(url));
      // Only inside root `assets` (as the app resolves): a `"file"` anywhere else is kept.
      const span = rootAssetsSpan(text);
      if (span) {
        let inside = text.slice(span[0], span[1]);
        for (const [fileName, url] of Object.entries(byFile)) inside = inside.replace(new RegExp(`"file"(\\s*:\\s*)${JSON.stringify(fileName).replace(/[.]/g, "\\.")}`, "g"), `"media"$1${JSON.stringify(url)}`);
        text = text.slice(0, span[0]) + inside + text.slice(span[1]);
      }
      body = Buffer.from(text, "utf8");
      let created = false;
      if (!templateId) {
        const t = await call("POST", "/templates", JSON.stringify({ name }));
        if (!t.ok) return failed(phone, id, t);
        templateId = t.data.id;
        created = true;
      }
      const v = await call("POST", `/templates/${templateId}/versions`, body);
      if (!v.ok) return failed(phone, id, v, created ? { template_id: templateId, created: true } : {});
      // The template alone: its sample values are its default scenario.
      return answer(phone, id, { ok: true, result: { template_id: templateId, created, version: v.data, ...(samples ? { pictures } : {}), ...(assetIds.length ? { assets: assetUrls } : {}) } });
    }
    if (msg.type === "template_release") {
      const templateId = msg.template_id as string;
      let versionId = msg.version_id as string | null;
      if (!versionId) {
        const t = await call("GET", `/templates/${templateId}`);
        if (!t.ok) return failed(phone, id, t);
        const newest = t.data.versions[0];
        if (!newest || newest.released) return answer(phone, id, { ok: false, error: { code: "nothing_to_release", detail: "The newest version is released already." } });
        versionId = newest.id;
      }
      if (msg.hash) {
        const v = await call("GET", `/templates/${templateId}/versions/${versionId}`);
        if (!v.ok || v.data.hash !== msg.hash) return answer(phone, id, { ok: false, error: { code: "version_mismatch", detail: "That version on the server is not this file." } });
      }
      const request = { version_id: versionId, apply_to_my_widgets: msg.apply_to_my_widgets, acknowledge_breaking: msg.acknowledge_breaking };
      // The app shows its gate for a dry run when the server refuses it, as it does without a plan.
      if ((await planned(phone, id, templateId)) === "refused") return;
      const dry = await call("POST", `/templates/${templateId}/release`, JSON.stringify({ ...request, dry_run: true }));
      if (!dry.ok) return failed(phone, id, dry);
      if (msg.dry_run) return answer(phone, id, { ok: true, result: { template_id: templateId, version_id: versionId, release: dry.data } });
      if (!(await ask(id, "release", `Release ${dry.data.summary.number}?`))) return answer(phone, id, { ok: false, error: { code: "declined", detail: "Declined on the phone." } });
      const r = await call("POST", `/templates/${templateId}/release`, JSON.stringify({ ...request, dry_run: false }));
      if (!r.ok) return failed(phone, id, r);
      return answer(phone, id, { ok: true, result: { template_id: templateId, version_id: versionId, release: r.data } });
    }
  };
  return { handle, asked, cancelled, results, reads, saves };
}

/**
 * Where the object of root `assets` is in `text`: from its `{` to past its
 * `}`, found by scanning the root object's members (strings skipped).
 * Enough for the test templates; the app uses its own parser.
 */
function rootAssetsSpan(text: string): [number, number] | undefined {
  let depth = 0;
  let i = 0;
  const skipString = () => { i++; while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1; i++; };
  while (i < text.length) {
    const c = text[i]!;
    if (c === '"') {
      const start = i;
      skipString();
      const key = text.slice(start, i);
      if (depth === 1 && key === '"assets"' && /^\s*:\s*\{/.test(text.slice(i))) {
        const open = text.indexOf("{", i);
        let d = 0;
        i = open;
        while (i < text.length) {
          if (text[i] === '"') { skipString(); continue; }
          if (text[i] === "{") d++;
          if (text[i] === "}" && --d === 0) return [open, i + 1];
          i++;
        }
        return undefined;
      }
      continue;
    }
    if (c === "{" || c === "[") depth++;
    if (c === "}" || c === "]") depth--;
    i++;
  }
  return undefined;
}

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
