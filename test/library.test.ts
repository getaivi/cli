// template list, template view, pull, link, release by name and push's
// sample values: with a token against the fake template API,
// and through a paired fake phone; plus their pure helpers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { FakeApi, TOKEN, fakeVersion, type FakeTemplate } from "./fake-api.ts";
import { fileNameFor, pickVersion, table, valuesPathFor, withBreaking, type VersionInfo } from "../src/library.ts";
import { again, fileArg } from "../src/templates.ts";
// A suggested command exactly as the CLI writes it, quoting included (a Windows path is single-quoted).
import { run as line } from "../src/commands.ts";

const BIN = fileURLToPath(new URL("../bin/aivi.js", import.meta.url));

interface Run { code: number; stdout: string; stderr: string; json: () => Record<string, any> }

function run(env: NodeJS.ProcessEnv, args: string[], cwd?: string): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.stdin.end("");
    child.on("close", (code) => resolve({ code: code ?? 99, stdout, stderr, json: () => JSON.parse(stdout) }));
  });
}

// Saved as written: spacing, key order and an escape a re-serialisation would lose.
const V1 = `{"families":  ["system_small"],
  "$schema": "https://docs.getaivi.app/schema/custom-template/v1.json",
\t"body": {"type": "text", "text": "Caf\\u00e9 1"},
  "scenarios": {"Default": {"values": {}}}
}
`;
const V2 = V1.replace("1\"", "2\"");
const V3 = V1.replace("1\"", "3\"");
const DRAFT = V1.replace("1\"", "draft\"");
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

async function setup(t: { after: (fn: () => unknown) => void }) {
  const fake = new FakeApi();
  await fake.start();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-library-")));
  t.after(async () => { await fake.stop(); rmSync(dir, { recursive: true, force: true }); });
  const env: NodeJS.ProcessEnv = { ...process.env, AIVI_CONFIG_DIR: join(dir, "config"), AIVI_API_URL: fake.url };
  delete env.AIVI_TOKEN;
  // Garden: 1.0, 1.1, 2.0 (breaking) released, then a draft.
  const v1 = fakeVersion(V1, "1.0");
  const v11 = fakeVersion(V2, "1.1");
  const v2 = fakeVersion(V3, "2.0");
  const draft = fakeVersion(DRAFT);
  const garden: FakeTemplate = { id: "7be8a876-ffd4-4385-9949-949e222767cd", name: "Office Garden", versions: [draft, v2, v11, v1], sample_values: { temp: 21.5 } };
  fake.templates.set(garden.id, garden);
  const empty: FakeTemplate = { id: "8be8a876-ffd4-4385-9949-949e222767cd", name: "Empty", versions: [] };
  fake.templates.set(empty.id, empty);
  const theirs = fakeVersion(V2, "3.1");
  fake.others.push({ id: "9be8a876-ffd4-4385-9949-949e222767cd", name: "Delivery", author: "Kasia", available: true, versions: [fakeVersion(DRAFT), theirs], sample_values: { eta: "soon" } });
  fake.others.push({ id: "abe8a876-ffd4-4385-9949-949e222767cd", name: "Gone", author: "Ola", available: false, versions: [fakeVersion(V1, "1.0")] });
  return { fake, dir, env, authed: { ...env, AIVI_TOKEN: TOKEN }, garden, v1, v11, v2, draft, theirs };
}

test("helpers: breaking releases, version picking, file names, tables", () => {
  const v = (number: string | null, id = String(Math.random())): VersionInfo => ({ id, number, released: number !== null });
  const listed = withBreaking([v(null), v("2.0"), v("1.1"), v("1.0")]);
  assert.deepEqual(listed.map((x) => x.breaking), [null, true, false, null]);
  const versions = [v(null, "a"), v("1.1", "b"), v("1.0", "c")];
  assert.equal(pickVersion(versions, undefined, "b")!.id, "a");
  assert.equal(pickVersion(versions, "latest", "b")!.id, "a");
  assert.equal(pickVersion(versions, "released", "b")!.id, "b");
  assert.equal(pickVersion(versions, "1.0", "b")!.id, "c");
  assert.equal(pickVersion(versions, "released", null), undefined);
  assert.equal(pickVersion(versions, "9.9", "b"), undefined);
  assert.equal(fileNameFor("Office Garden"), "office-garden.json");
  assert.equal(fileNameFor("Café / Ünïcode!"), "cafe-unicode.json");
  assert.equal(fileNameFor("🌱"), "template.json");
  assert.equal(fileNameFor("../../etc/passwd"), "etc-passwd.json");
  assert.equal(valuesPathFor("/a/card.json"), "/a/card.values.json");
  assert.deepEqual(table([["A", "BB"], ["CCC", "D"]]), ["A    BB", "CCC  D"]);
});

test("templates and versions with a token", async (t) => {
  const { fake, env, authed, garden, draft, v2 } = await setup(t);
  fake.pageSize = 1; // pages are followed

  let r = await run(env, ["template", "list", "--json"]);
  assert.equal(r.code, 3);
  assert.equal(r.json().error.code, "not_logged_in");
  assert.equal(r.json().error.next, "aivi login");

  r = await run(authed, ["template", "list", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  let out = r.json();
  assert.equal(out.via, "token");
  assert.equal(out.from_others, undefined);
  const [first, second] = out.templates;
  assert.equal(first.id, garden.id);
  assert.deepEqual(first.latest, { id: draft.id, number: null, released: false, created_at: draft.created_at });
  assert.deepEqual(first.released, { version_id: v2.id, number: "2.0" });
  assert.deepEqual(first.kinds, ["widget"]);
  assert.equal(second.latest, null);

  r = await run(authed, ["template", "list"]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /^NAME +ID +LATEST +RELEASED +KIND +UPDATED$/m);
  assert.match(r.stdout, /Office Garden +7be8a876-\S+ +draft +2\.0 +widget/);

  // Your own list asks for no owner (as before the filter) and follows every page.
  assert.ok(fake.to("GET", "/templates").every((q) => !q.path.includes("owner=")));
  assert.ok(fake.to("GET", "/templates").some((q) => q.path.includes("cursor=")));

  // --all is owner=any: one walk to the last page, told apart by each item's `mine`.
  fake.requests.length = 0;
  r = await run(authed, ["template", "list", "--all", "--json"]);
  out = r.json();
  assert.equal(out.owner, "any");
  assert.deepEqual(out.templates.map((x: any) => x.name), ["Empty", "Office Garden"]);
  assert.deepEqual(out.from_others.map((o: any) => [o.name, o.owned, o.author, o.available]), [["Delivery", false, "Kasia", true], ["No longer available", false, "Ola", false]]);
  const walked = fake.to("GET", "/templates").map((q) => new URLSearchParams(q.path.split("?")[1]));
  assert.equal(walked.length, 4); // four rows, a page of one each
  assert.ok(walked.every((q) => q.get("owner") === "any"));
  assert.equal(fake.to("GET", "/templates/library").length, 0, "the public API has no Library");
  // Only your own are read again (for their newest version), never someone else's.
  const viewedIds = fake.requests.filter((q) => q.method === "GET" && /^\/templates\/[0-9a-f-]{36}$/.test(q.path)).map((q) => q.path.slice("/templates/".length));
  assert.deepEqual(viewedIds.sort(), [...fake.templates.keys()].sort());
  r = await run(authed, ["template", "list", "--owner", "any", "--json"]);
  assert.deepEqual(r.json().from_others.length, 2);
  r = await run(authed, ["template", "list", "--all"]);
  assert.match(r.stdout, /From others/);
  assert.match(r.stdout, /no longer available/);
  // --owner others: only theirs.
  fake.requests.length = 0;
  r = await run(authed, ["template", "list", "--owner", "others", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json().templates, undefined);
  assert.deepEqual(r.json().from_others.map((o: any) => o.name), ["Delivery", "No longer available"]);
  assert.ok(fake.to("GET", "/templates").every((q) => q.path.includes("owner=others")));
  assert.equal(fake.to("GET", "/templates/library").length, 0);
  // A word the filter doesn't know, or --all against another --owner: usage errors.
  for (const args of [["--owner", "theirs"], ["--all", "--owner", "mine"]]) {
    r = await run(authed, ["template", "list", ...args, "--json"]);
    assert.equal(r.code, 2, args.join(" "));
    assert.equal(r.json().error.code, "usage");
  }
  // The server's switch off: yours still, none from others, and why.
  fake.library = false;
  r = await run(authed, ["template", "list", "--all", "--json"]);
  assert.equal(r.code, 0);
  assert.deepEqual(r.json().templates.map((x: any) => x.name), ["Office Garden", "Empty"]);
  assert.deepEqual(r.json().from_others, []);
  assert.equal(r.json().from_others_unavailable, "rendering_disabled");
  r = await run(authed, ["template", "list", "--owner", "others", "--json"]);
  assert.equal(r.code, 0);
  assert.deepEqual(r.json().from_others, []);
  assert.equal(r.json().from_others_unavailable, "rendering_disabled");
  fake.library = true;

  // versions: by name (any case), by id; breaking computed from the numbers.
  r = await run(authed, ["template", "view", "office garden", "--json"]);
  assert.equal(r.code, 0, r.stdout);
  out = r.json();
  assert.deepEqual(out.versions.map((v: any) => [v.number, v.released, v.breaking, v.current]),
    [[null, false, null, false], ["2.0", true, true, true], ["1.1", true, false, false], ["1.0", true, null, false]]);
  r = await run(authed, ["template", "view", garden.id]);
  assert.match(r.stdout, /2\.0 +\S+ +\S+ \S+ +released \(current\) +yes/);
  assert.match(r.stdout, /draft +\S+ +\S+ \S+ +draft +-/);

  // Someone else's: the released version only.
  r = await run(authed, ["template", "view", "Delivery", "--json"]);
  out = r.json();
  assert.equal(out.template.owned, false);
  assert.equal(out.template.author, "Kasia");
  assert.deepEqual(out.versions.map((v: any) => v.number), ["3.1"]);

  r = await run(authed, ["template", "view", "Nope", "--json"]);
  assert.equal(r.code, 4);
  assert.equal(r.json().error.code, "not_found");
  assert.equal(r.json().error.next, "aivi template list --all --via token");

  // Two templates named alike: name one by id.
  fake.templates.set("cbe8a876-ffd4-4385-9949-949e222767cd", { id: "cbe8a876-ffd4-4385-9949-949e222767cd", name: "office garden", versions: [] });
  fake.templates.set("dbe8a876-ffd4-4385-9949-949e222767cd", { id: "dbe8a876-ffd4-4385-9949-949e222767cd", name: "OFFICE GARDEN", versions: [] });
  r = await run(authed, ["template", "view", "Office garden", "--json"]);
  assert.equal(r.code, 2);
  assert.equal(r.json().error.code, "ambiguous");
  assert.equal(r.json().error.candidates.length, 3);
  // An exact match wins over look-alikes.
  r = await run(authed, ["template", "view", "Office Garden", "--json"]);
  assert.equal(r.code, 0);
});

test("pull with a token: the exact saved text, links, refusals", async (t) => {
  const { fake, dir, authed, garden, draft, v1, v2, theirs } = await setup(t);

  // Your own: the newest version (the draft) by default, linked for save and release.
  let r = await run(authed, ["pull", "Office Garden", "--values", "--json"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  let out = r.json();
  const file = join(dir, "office-garden.json");
  assert.deepEqual(out.files, { template: file, values: join(dir, "office-garden.values.json") });
  assert.deepEqual(out.version, { id: draft.id, number: null, released: false, hash: draft.hash });
  assert.equal(readFileSync(file, "utf8"), DRAFT);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "office-garden.values.json"), "utf8")), { temp: 21.5 });
  const sidecar = JSON.parse(readFileSync(join(dir, ".aivi.json"), "utf8")).templates["office-garden.json"];
  assert.deepEqual(sidecar, { template_id: garden.id, api: fake.url, version_id: draft.id, hash: sha(DRAFT), saved_at: draft.created_at });

  // Pulled again: nothing differs, nothing to force.
  r = await run(authed, ["pull", "Office Garden", "--values", "--json"], dir);
  assert.equal(r.code, 0);
  assert.equal(r.json().unchanged, true);

  // Another version over it: refused without --force, both files untouched.
  r = await run(authed, ["pull", garden.id, "--version", "1.0", "--values", "--json"], dir);
  assert.equal(r.code, 2);
  out = r.json();
  assert.equal(out.error.code, "file_exists");
  assert.deepEqual(out.error.paths, [file]);
  // Never over it: what is there may be unsaved work. Beside it, named after the version.
  assert.match(out.error.next, /^aivi pull 7be8a876-\S+ --version 1\.0 --values --out=office-garden-1\.0\.json --via token$/);
  assert.equal(readFileSync(file, "utf8"), DRAFT);
  r = await run(authed, ["pull", garden.id, "--version", "1.0", "--force"], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /wrote .*office-garden\.json: Office Garden 1\.0/);
  assert.equal(readFileSync(file, "utf8"), V1);
  // Releases happen through the phone or in the app, never with the token.
  r = await run(authed, ["release", file, "--json"], dir);
  assert.equal(r.code, 3);
  assert.equal(r.json().error.code, "release_in_app");
  assert.match(r.json().error.message, /Release in the Aivi app/);
  assert.equal(r.json().error.next, "aivi pair");
  assert.equal(fake.to("POST", `/templates/${garden.id}/release`).length, 0);

  // By the linked file; `released` and a version id.
  r = await run(authed, ["pull", file, "--version", "released", "--force", "--json"], dir);
  assert.equal(r.json().version.id, v2.id);
  r = await run(authed, ["pull", "office-garden.json", "--version", draft.id, "--force", "--json"], dir);
  assert.equal(r.json().version.id, draft.id);
  // A dry run too, and with --via token said out loud.
  r = await run(authed, ["release", file, "--version", "released", "--dry-run", "--via", "token", "--json"], dir);
  assert.equal(r.json().error.code, "release_in_app");
  // An edit then a save goes to the same template, as a new draft.
  writeFileSync(file, V3.replace("3\"", "4\""));
  r = await run(authed, ["push", file, "--json"], dir);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json().template_id, garden.id);

  r = await run(authed, ["pull", "Office Garden", "--version", "7.0", "--json"], dir);
  assert.equal(r.code, 2);
  assert.equal(r.json().error.code, "version_not_available");
  assert.equal(r.json().error.next, `aivi template view ${garden.id} --via token`);
  r = await run(authed, ["pull", "Office Garden", "--version", "soon", "--json"], dir);
  assert.equal(r.code, 2);
  assert.equal(r.json().error.code, "usage");
  r = await run(authed, ["pull", "Empty", "--json"], dir);
  assert.equal(r.json().error.code, "version_not_available");

  // Someone else's: the released version only, never linked.
  r = await run(authed, ["pull", "Delivery", "--out", "d.json", "--values", "--json"], dir);
  assert.equal(r.code, 0, r.stdout);
  out = r.json();
  assert.equal(out.version.id, theirs.id);
  assert.equal(out.sidecar, null);
  assert.equal(readFileSync(join(dir, "d.json"), "utf8"), V2);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "d.values.json"), "utf8")), { eta: "soon" });
  assert.equal(JSON.parse(readFileSync(join(dir, ".aivi.json"), "utf8")).templates["d.json"], undefined);
  r = await run(authed, ["pull", "Delivery", "--out", "d.json", "--force"], dir);
  assert.ok(r.stderr.includes(`Kasia's template: \`${line("push", join(dir, "d.json"), "--new")} --via token\``), r.stderr);
  for (const version of ["1.0", fake.others[0]!.versions[0]!.id]) {
    r = await run(authed, ["pull", "Delivery", "--version", version, "--out", "x.json", "--json"], dir);
    assert.equal(r.code, 2, version);
    assert.equal(r.json().error.code, "version_not_available");
  }
  // No longer available to you: nothing.
  r = await run(authed, ["pull", fake.others[1]!.id, "--json"], dir);
  assert.equal(r.json().error.code, "version_not_available");
  assert.equal(existsSync(join(dir, "x.json")), false);

  // Text that isn't the saved version is never written.
  fake.tamperSource = V3;
  r = await run(authed, ["pull", "Office Garden", "--out", "t.json", "--json"], dir);
  assert.equal(r.code, 6);
  assert.equal(r.json().error.code, "hash_mismatch");
  assert.equal(existsSync(join(dir, "t.json")), false);
  fake.tamperSource = undefined;

  // A symlink in the way is not a file to replace.
  symlinkSync("/etc/hosts", join(dir, "link.json"));
  r = await run(authed, ["pull", "Office Garden", "--out", "link.json", "--force", "--json"], dir);
  assert.equal(r.code, 2);
  assert.equal(r.json().error.code, "file_exists");

  // A sidecar that can't be updated (not JSON, a symlink) refuses the pull before any file is written,
  // for your own template (a link to write) and someone else's (a link to drop).
  const sub = join(dir, "broken");
  mkdirSync(sub);
  const card = join(sub, "card.json");
  const cardValues = join(sub, "card.values.json");
  writeFileSync(card, "mine\n");
  writeFileSync(cardValues, "{}\n");
  for (const [what, make] of [
    ["not JSON", () => writeFileSync(join(sub, ".aivi.json"), "{nope")],
    ["a symlink", () => symlinkSync(join(dir, ".aivi.json"), join(sub, ".aivi.json"))],
  ] as const) {
    rmSync(join(sub, ".aivi.json"), { force: true });
    try { make(); } catch (e) {
      // Only making the symlink may fail (Windows without the right to create one); the refusal itself is on every platform.
      if (what !== "a symlink") throw e;
      t.diagnostic(`skipped "${what}": cannot create a symlink here (${(e as Error).message})`);
      continue;
    }
    for (const ref of [garden.id, "Delivery"]) {
      r = await run(authed, ["pull", ref, "--out", card, "--values", "--force", "--json"], dir);
      assert.equal(r.code, 2, `${what} ${ref}: ${r.stdout}`);
      assert.equal(r.json().error.code, "usage");
      assert.match(r.json().error.message, /\.aivi\.json/);
      assert.equal(readFileSync(card, "utf8"), "mine\n", `${what} ${ref}: the template file is untouched`);
      assert.equal(readFileSync(cardValues, "utf8"), "{}\n", `${what} ${ref}: the values file is untouched`);
    }
  }
});

// Through the paired phone -------------------------------------

async function servePhone(t: { after: (fn: () => unknown) => void }, env: NodeJS.ProcessEnv, phoneOptions: Partial<import("./fake-phone.ts").PhoneOptions>) {
  const { FakePhone } = await import("./fake-phone.ts");
  const { fromB64url } = await import("../src/protocol.ts");
  const serve = spawn(process.execPath, [BIN, "serve", "--json", "--no-bonjour", "--no-qr", "--bind", "127.0.0.1", "--host", "127.0.0.1"], { env });
  t.after(() => serve.kill());
  const listening = await new Promise<Record<string, any>>((resolve) => {
    let buf = "";
    serve.stdout.on("data", (c) => { buf += c; if (buf.includes("\n")) resolve(JSON.parse(buf.split("\n")[0]!)); });
  });
  const secret = fromB64url(JSON.parse(readFileSync(join(env.AIVI_CONFIG_DIR!, "preview.json"), "utf8")).secret, 32)!;
  const phone = new FakePhone({ port: Number(listening.port), secret, device: { name: "Sam's iPhone" }, ...phoneOptions });
  await phone.connect();
  t.after(() => phone.close());
  for (let i = 0; i < 50; i++) {
    const s = await run(env, ["status", "--json"]);
    if (s.code === 0 && s.json().phone) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  return phone;
}

test("templates, versions, pull and validate through the phone: no token, nothing asked", async (t) => {
  const { fake, dir, env, garden, draft } = await setup(t);
  const { templatePhone, READS } = await import("./fake-template-phone.ts");
  const app = templatePhone({ api: fake.url, decide: () => { throw new Error("nothing may be asked"); } });
  await servePhone(t, env, { ready: { templates: { api: fake.url, reads: READS } }, onTemplate: app.handle });

  let r = await run(env, ["template", "list", "--all", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json().via, "phone");
  assert.deepEqual(r.json().templates.map((x: any) => x.name), ["Office Garden", "Empty"]);
  assert.equal(r.json().from_others.length, 2);

  r = await run(env, ["template", "view", "Office Garden", "--json"]);
  assert.equal(r.code, 0);
  assert.equal(r.json().versions.length, 4);

  r = await run(env, ["pull", "Office Garden", "--json"], dir);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json().via, "phone");
  assert.equal(readFileSync(join(dir, "office-garden.json"), "utf8"), DRAFT);
  assert.equal(JSON.parse(readFileSync(join(dir, ".aivi.json"), "utf8")).templates["office-garden.json"].template_id, garden.id);
  assert.equal(JSON.parse(readFileSync(join(dir, ".aivi.json"), "utf8")).templates["office-garden.json"].version_id, draft.id);

  // validate needs no token any more.
  r = await run(env, ["validate", join(dir, "office-garden.json"), "--json"]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json().via, "phone");

  assert.equal(app.asked.length, 0);
  assert.ok(app.reads.length > 0);
  assert.ok(fake.requests.every((q) => q.headers.authorization === `Token ${TOKEN}`), "the phone's own sign-in");
  // An API error comes back in the token path's shape.
  r = await run(env, ["template", "view", "abe8a876-ffd4-4385-9949-949e222767ce", "--json"]);
  assert.equal(r.code, 4);
  assert.equal(r.json().error.code, "not_found");
});

test("an app without template reads: update it, or the token", async (t) => {
  const { fake, env, authed } = await setup(t);
  const { templatePhone } = await import("./fake-template-phone.ts");
  const app = templatePhone({ api: fake.url });
  // Saves and releases, but no reads: an app from before them.
  const phone = await servePhone(t, env, { ready: { templates: { api: fake.url } }, onTemplate: app.handle });

  let r = await run(env, ["template", "list", "--json"]);
  assert.equal(r.code, 3);
  assert.equal(r.json().error.code, "phone_update_required");
  assert.match(r.json().error.message, /update Aivi there/);
  assert.equal(r.json().error.next, "aivi login");
  r = await run(env, ["pull", "Office Garden"]);
  assert.equal(r.code, 3);
  assert.match(r.stderr, /update Aivi there, or log in with `aivi login`/);
  r = await run(env, ["validate", "nothing.json", "--json"]);
  assert.equal(r.json().error.code, "usage");
  // Nothing reached the phone: it would have ignored a type it doesn't know.
  assert.equal(phone.received.filter((m) => m.type === "template_read").length, 0);

  // With a token, the token.
  r = await run(authed, ["template", "list", "--json"]);
  assert.equal(r.code, 0);
  assert.equal(r.json().via, "token");

  // A release through this phone is never looked up with a saved token, which may be another
  // account than the phone's: by name it needs the phone's reads.
  assert.equal((await run(env, ["login", "--token", TOKEN, "--json"])).code, 0);
  // Insisting on the phone, with a token at hand: the same command with the token comes next.
  r = await run(env, ["template", "list", "--owner", "any", "--via", "phone", "--json"]);
  assert.equal(r.json().error.code, "phone_update_required");
  assert.equal(r.json().error.next, "aivi template list --owner any --via token");
  // After `--`, a name stays a name, and the new transport goes before it.
  r = await run(env, ["template", "view", "--via", "phone", "--json", "--", "Office Garden"]);
  assert.equal(r.json().error.code, "phone_update_required");
  assert.equal(r.json().error.next, "aivi template view --via token -- 'Office Garden'");
  const lookups = fake.to("GET", "/templates").length;
  r = await run(env, ["release", "Office Garden", "--dry-run", "--json"]);
  assert.equal(r.code, 3);
  assert.equal(r.json().error.code, "phone_update_required");
  assert.match(r.json().error.message, /name the template by its id or a linked file, or use the token/);
  r = await run(env, ["release", "7be8a876-ffd4-4385-9949-949e222767cd", "--version", "1.0", "--dry-run", "--json"]);
  assert.equal(r.json().error.code, "phone_update_required", "a version number is looked up the same way");
  assert.equal(fake.to("GET", "/templates").length, lookups, "the token was never used to look it up");
  // Never the token for a release: in the app instead.
  r = await run(env, ["release", "Office Garden", "--dry-run", "--via", "token", "--json"]);
  assert.equal(r.code, 3, r.stdout);
  assert.equal(r.json().error.code, "release_in_app");
});

test("link: a file to your template by name, id or another linked file; push continues from it", async (t) => {
  const { fake, dir, env, authed, garden, empty } = { ...(await setup(t)), empty: { id: "8be8a876-ffd4-4385-9949-949e222767cd" } };
  const file = join(dir, "mine.json");
  writeFileSync(file, V3.replace("3\"", "5\""));
  let r = await run(authed, ["link", file, "office garden", "--json"], dir);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json().template.id, garden.id);
  assert.equal(r.json().replaced, null);
  const sidecar = JSON.parse(readFileSync(join(dir, ".aivi.json"), "utf8"));
  assert.equal(sidecar.templates["mine.json"].template_id, garden.id);
  assert.equal(sidecar.templates["mine.json"].version_id, undefined, "nothing saved from it yet");
  r = await run(authed, ["push", file, "--json"], dir);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json().template_id, garden.id);
  // Relinking to another template says which one it replaced; the same one keeps the saved version.
  r = await run(authed, ["link", file, empty.id, "--json"], dir);
  assert.equal(r.json().replaced, garden.id);
  r = await run(authed, ["link", "other.json", "mine.json"], dir);
  assert.equal(r.code, 2, "a file that does not exist");
  writeFileSync(join(dir, "other.json"), "{}");
  r = await run(authed, ["link", "other.json", "mine.json"], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^linked other\.json to Empty/);
  // Someone else's template can't be linked; nor the sidecar; nor nothing.
  r = await run(authed, ["link", file, "Delivery", "--json"], dir);
  assert.equal(r.code, 2);
  assert.equal(r.json().error.code, "not_owned");
  assert.equal(r.json().error.next, `${line("push", file, "--new")} --via token`);
  r = await run(authed, ["link", ".aivi.json", garden.id, "--json"], dir);
  assert.equal(r.code, 2);
  assert.match(r.json().error.message, /where aivi keeps which template/);
  assert.equal((await run(authed, ["link", file, "--json"], dir)).code, 2);
  r = await run(env, ["link", file, garden.id, "--json"], dir);
  assert.equal(r.code, 3);
  assert.equal(r.json().error.next, "aivi login");
  assert.equal(fake.to("POST", "/templates").length, 0, "link never creates a template");
});

test("whoami: the API and the subscription, or not logged in", async (t) => {
  const { fake, env, authed } = await setup(t);
  let r = await run(authed, ["whoami", "--json"]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json().api, fake.url);
  assert.equal(r.json().token, "AIVI_TOKEN");
  assert.equal(r.json().subscription.state, "active");
  r = await run(authed, ["whoami"]);
  assert.match(r.stdout, /logged in with AIVI_TOKEN\nsubscription: active/);
  r = await run(env, ["whoami", "--json"]);
  assert.equal(r.code, 3);
  assert.equal(r.json().error.code, "not_logged_in");
  assert.equal(r.json().error.next, "aivi login");
});

test("helpers: breaking follows release order, not creation order", () => {
  // 1.0 released; then draft A (created first) and draft B (created second); B released as 2.0
  // (breaking), then the older A released as 2.1 (not breaking: same contract as 2.0).
  const v = (id: string, number: string | null, released_at?: string): VersionInfo => ({ id, number, released: number !== null, released_at });
  const listed = withBreaking([v("b", "2.0", "2026-11-02"), v("a", "2.1", "2026-11-03"), v("one", "1.0", "2026-11-01")]);
  assert.deepEqual(Object.fromEntries(listed.map((x) => [x.id, x.breaking])), { b: true, a: false, one: null });
  assert.deepEqual(listed.map((x) => x.id), ["b", "a", "one"], "the listing's order is kept");
});

test("push sends no values file: the sample values are the template's; --values and --no-values do nothing, and say so", async (t) => {
  const { fake, dir, authed } = await setup(t);
  const file = join(dir, "card.json");
  writeFileSync(file, V1);
  writeFileSync(join(dir, "card.values.json"), JSON.stringify({ temp: 19 }));
  let r = await run(authed, ["push", file, "--new"], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /named the new template "card" after the file; `--name` sets another/);
  assert.doesNotMatch(r.stderr, /sample values/);
  const id = JSON.parse(readFileSync(join(dir, ".aivi.json"), "utf8")).templates["card.json"].template_id;

  writeFileSync(join(dir, "other.json"), JSON.stringify({ temp: -4 }));
  r = await run(authed, ["push", file, "--values", join(dir, "other.json"), "--json"], dir);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(r.json().sample_values, { file: null, saved: false, skipped: "from_template" });
  r = await run(authed, ["push", file, "--no-values"], dir);
  assert.match(r.stderr, /--values and --no-values do nothing for push/);
  assert.equal(r.code, 0, r.stdout);
  // A values file that isn't an object no longer matters to a push.
  writeFileSync(join(dir, "card.values.json"), "[1, 2]");
  r = await run(authed, ["push", file, "--json"], dir);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(fake.to("PATCH", `/templates/${id}`).length, 0, "no values are sent");
});

test("push through the phone sends no sample values either", async (t) => {
  const { fake, dir, env } = await setup(t);
  const { templatePhone, READS } = await import("./fake-template-phone.ts");
  const app = templatePhone({ api: fake.url, decide: () => true });
  // An older app that still lists `saves`: nothing is sent for it.
  await servePhone(t, env, { ready: { templates: { api: fake.url, reads: READS, saves: ["sample_values"] } }, onTemplate: app.handle });
  const file = join(dir, "card.json");
  writeFileSync(file, V1);
  writeFileSync(join(dir, "card.values.json"), JSON.stringify({ temp: 7 }));
  const r = await run(env, ["push", file, "--new", "--name", "Desk", "--json"], dir);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json().via, "phone");
  assert.equal(r.json().name_source, "flag");
  assert.deepEqual(r.json().sample_values, { file: null, saved: false, skipped: "from_template" });
  assert.equal(fake.to("PATCH", `/templates/${r.json().template_id}`).length, 0);
  assert.equal(app.asked.length, 1);
  assert.equal(app.saves.length, 1);
  assert.ok(!("sample_values" in app.saves[0]), "the template_save carries the template alone");
});

test("push without a plan: the phone's paywall, then exit 3 with what to tell the person (P2)", async (t) => {
  const { fake, dir, env } = await setup(t);
  const { templatePhone, READS } = await import("./fake-template-phone.ts");
  let buys = false;
  const app = templatePhone({ api: fake.url, plan: { state: "none" }, decide: (a) => a.type !== "plan" || buys });
  await servePhone(t, env, { ready: { templates: { api: fake.url, reads: READS } }, onTemplate: app.handle });
  const file = join(dir, "card.json");
  writeFileSync(file, V1);

  // Closed on the phone: nothing saved, exit 3, no command to run.
  let r = await run(env, ["push", file, "--new", "--name", "Desk", "--json"], dir);
  assert.equal(r.code, 3, r.stdout);
  assert.equal(r.json().error.code, "subscription_inactive");
  assert.equal(r.json().error.http_status, 402);
  assert.equal(r.json().error.next, undefined);
  assert.match(r.json().error.message, /needs an Aivi plan to save and release templates, and none was started on the phone\. Plans start with a free week: start it when the phone asks/);
  assert.deepEqual(app.asked.map((a) => a.type), ["plan"]);
  assert.equal(fake.to("POST", "/templates").length, 0);
  r = await run(env, ["push", file, "--new", "--name", "Desk"], dir);
  assert.equal(r.code, 3);
  assert.match(r.stderr, /free week/);

  // Bought on the phone: saved, without a second question.
  buys = true;
  app.asked.length = 0;
  r = await run(env, ["push", file, "--new", "--name", "Desk", "--json"], dir);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(app.asked.map((a) => a.type), ["plan"]);
  assert.equal(fake.to("POST", "/templates").length, 1);
});

test("release with a plan that ended: renew, with the day, before anything is released (P2)", async (t) => {
  const { fake, dir, env, garden } = await setup(t);
  const { templatePhone, READS } = await import("./fake-template-phone.ts");
  const ended = templatePhone({ api: fake.url, plan: { state: "ended", ended: "2026-12-03T00:00:00Z" }, decide: (a) => a.type !== "plan" });
  await servePhone(t, env, { ready: { templates: { api: fake.url, reads: READS } }, onTemplate: ended.handle });
  let r = await run(env, ["release", "Office Garden", "--dry-run", "--json"], dir);
  assert.equal(r.code, 3, r.stdout);
  assert.equal(r.json().error.code, "subscription_inactive");
  r = await run(env, ["release", "Office Garden", "--json"], dir);
  assert.equal(r.code, 3, r.stdout);
  assert.equal(r.json().error.message, "this account's Aivi plan ended on 2026-12-03 and wasn't renewed on the phone. Renew it when the phone asks (run this again), or in Aivi's Settings");
  assert.equal(fake.to("POST", `/templates/${garden.id}/release`).length, 0);
  assert.deepEqual(ended.asked.map((a) => a.type), ["plan", "plan"]);
});

test("a 402 the server sends through the phone is the same refusal, whatever its code", async (t) => {
  const { fake, dir, env } = await setup(t);
  const { templatePhone, READS } = await import("./fake-template-phone.ts");
  // An app that doesn't know plans yet passes the server's answer on.
  const app = templatePhone({ api: fake.url });
  await servePhone(t, env, { ready: { templates: { api: fake.url, reads: READS } }, onTemplate: app.handle });
  const file = join(dir, "card.json");
  writeFileSync(file, V1);
  fake.overrides.set("POST /templates", { status: 402, body: { code: "plan_required", detail: "A plan is needed." } });
  const r = await run(env, ["push", file, "--new", "--name", "Desk", "--json"], dir);
  assert.equal(r.code, 3, r.stdout);
  assert.equal(r.json().error.code, "subscription_inactive");
  assert.equal(r.json().error.server_code, "plan_required");
  // The phone didn't offer it: start it in Settings.
  assert.match(r.json().error.message, /Plans start with a free week: start it in Aivi on the phone \(Settings\), then run this again/);
});

test("release takes a name and a version number, like pull", async (t) => {
  const { fake, dir, env, garden, draft } = await setup(t);
  const { templatePhone, READS } = await import("./fake-template-phone.ts");
  const app = templatePhone({ api: fake.url });
  await servePhone(t, env, { ready: { templates: { api: fake.url, reads: READS } }, onTemplate: app.handle });
  const authed = env;
  let r = await run(authed, ["release", "office garden", "--dry-run", "--json"], dir);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json().template_id, garden.id);
  assert.equal(JSON.parse(fake.to("POST", `/templates/${garden.id}/release`).at(-1)!.body.toString()).version_id, draft.id, "the newest draft");
  r = await run(authed, ["release", "Office Garden", "--version", "latest", "--dry-run", "--json"], dir);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(JSON.parse(fake.to("POST", `/templates/${garden.id}/release`).at(-1)!.body.toString()).version_id, draft.id);
  r = await run(authed, ["release", "Office Garden", "--version", "9.9", "--json"], dir);
  assert.equal(r.code, 2);
  assert.equal(r.json().error.code, "version_not_available");
  assert.equal(r.json().error.next, `aivi template view ${garden.id} --via phone`);
  r = await run(authed, ["release", "Delivery", "--json"], dir);
  assert.equal(r.code, 2);
  assert.equal(r.json().error.code, "not_owned");
  r = await run(authed, ["release", "Nope", "--json"], dir);
  assert.equal(r.code, 4);
  assert.equal(r.json().error.next, "aivi template list --all --via phone");
  r = await run(authed, ["release", "Office Garden", "--version", "soon"], dir);
  assert.equal(r.code, 2);
});

test("pull: someone else's template onto a linked file drops the link; the sidecar is never written as a template", async (t) => {
  const { fake, dir, authed, garden } = await setup(t);
  let r = await run(authed, ["pull", "Office Garden", "--out", "mine.json", "--json"], dir);
  assert.equal(r.code, 0, r.stdout);
  r = await run(authed, ["pull", "Delivery", "--out", "mine.json", "--force", "--json"], dir);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json().unlinked, garden.id);
  assert.equal(JSON.parse(readFileSync(join(dir, ".aivi.json"), "utf8")).templates["mine.json"], undefined);
  // So a push can't put their template into yours: it isn't linked any more.
  r = await run(authed, ["push", join(dir, "mine.json"), "--json"], dir);
  assert.equal(r.json().error.code, "not_linked");
  assert.equal(fake.templates.get(garden.id)!.versions.length, 4, "nothing pushed to Office Garden");
  r = await run(authed, ["pull", "Delivery", "--out", "mine.json"], dir);
  assert.match(r.stderr, /this is Kasia's template/);

  // The sidecar, by name, by another spelling, through a symlink: refused, nothing written.
  const sidecar = readFileSync(join(dir, ".aivi.json"), "utf8");
  for (const out of [".aivi.json", join(dir, ".AIVI.json"), "./sub/../.aivi.json"]) {
    r = await run(authed, ["pull", "Office Garden", "--out", out, "--force", "--json"], dir);
    assert.equal(r.code, 2, out);
    assert.match(r.json().error.message, /where aivi keeps which template each file saves to/);
  }
  if (process.platform !== "win32") {
    symlinkSync(join(dir, ".aivi.json"), join(dir, "sneaky.json"));
    r = await run(authed, ["pull", "Office Garden", "--out", "sneaky.json", "--force", "--json"], dir);
    assert.equal(r.code, 2);
  }
  assert.equal(readFileSync(join(dir, ".aivi.json"), "utf8"), sidecar);
  r = await run(authed, ["push", join(dir, ".aivi.json"), "--json"], dir);
  assert.equal(r.code, 2);
});

test("exit codes: not found 4, network 6", async (t) => {
  const { dir, authed } = await setup(t);
  let r = await run(authed, ["template", "view", "Nope", "--json"], dir);
  assert.equal(r.code, 4);
  r = await run({ ...authed, AIVI_API_URL: "http://127.0.0.1:9" }, ["template", "list", "--json"], dir);
  assert.equal(r.code, 6);
  assert.equal(r.json().error.code, "network");
});

test("again: a command line run again with other flags, a `--` and dash-named files kept", () => {
  // The flags go before `--`; what follows it stays a positional, even when it looks like a flag.
  assert.equal(again("template view", ["--via", "phone", "--json", "--", "Card", "--via=x"], { "--via": true }, ["--via", "token"], undefined),
    "aivi template view --via token -- Card --via=x");
  assert.equal(again("template view", ["--via=phone", "Card"], { "--via": true }, ["--via", "token"], undefined), "aivi template view Card --via token");
  // A value that starts with a dash is kept with its flag, as one argument.
  assert.equal(again("pull", ["Card", "--out", "x.json", "--force", "--json"], { "--out": true, "--force": false }, ["--out=--card-1.0.json"], "token"),
    "aivi pull Card --out=--card-1.0.json --via token");
  // The transport used, unless the line names one.
  assert.equal(again("push", ["card.json", "--wait", "5"], { "--wait": true }, ["--wait", "300"], "phone"), "aivi push card.json --wait 300 --via phone");
  assert.equal(again("push", ["card.json", "--via", "token", "--", "x"], { "--wait": true }, ["--wait", "300"], "phone"), "aivi push card.json --via token --wait 300 -- x");
  // Only the flags named are dropped: never a positional that shares a name with an Object property.
  for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"])
    assert.equal(again("pull", [name, "--json"], { "--out": true, "--force": false }, ["--out=x.json"], "token"), `aivi pull ${name} --out=x.json --via token`);
  // A release suggestion keeps --dry-run and the `--` before a dash-named file.
  assert.equal(again("release", ["--version", "released", "--dry-run", "--", "-card.json"], { "--version": true }, [], "token"), "aivi release --dry-run --via token -- -card.json");
  assert.equal(fileArg("-card.json"), "./-card.json");
  assert.equal(fileArg("card.json"), "card.json");
});
