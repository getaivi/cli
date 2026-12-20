// login, validate, save, release and docs as separate processes, against
// a fake template API built from the wire fixtures.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeApi, TOKEN, fixture } from "./fake-api.ts";
import { errorFor, redact } from "../src/api.ts";
import { FIXTURE_DOCS, FakeDocs } from "./fake-docs.ts";
// A suggested command exactly as the CLI writes it, quoting included (a Windows path is single-quoted).
import { quoteArg, run as line } from "../src/commands.ts";

const BIN = fileURLToPath(new URL("../bin/aivi.js", import.meta.url));

interface Run { code: number; stdout: string; stderr: string; json: () => Record<string, any> }

function run(env: NodeJS.ProcessEnv, args: string[], input?: string): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.stdin.end(input ?? "");
    child.on("close", (code) => resolve({ code: code ?? 99, stdout, stderr, json: () => JSON.parse(stdout) }));
  });
}

// The fixture template: valid, with `/body/children/0/text` on line 9.
const VALID = `{
  "$schema": "https://docs.getaivi.app/schema/custom-template/v1.json",
  "inputs": {"type": "object", "properties": {"temp": {"type": "number"}}},
  "families": ["system_small"],
  "body": {
    "type": "vstack",
    "children": [
      {
        "type": "text", "text": "{format(temp)} °C"
      }
    ]
  },
  "scenarios": {"Default": {"values": {"temp": 21.5}}}
}
`;
const INVALID = VALID.replace("{format(temp)}", "{formt(temp)}");

async function setup(t: { after: (fn: () => unknown) => void }) {
  const fake = new FakeApi();
  await fake.start();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-templates-")));
  t.after(async () => { await fake.stop(); rmSync(dir, { recursive: true, force: true }); });
  const env: NodeJS.ProcessEnv = { ...process.env, AIVI_CONFIG_DIR: join(dir, "config"), AIVI_API_URL: fake.url };
  delete env.AIVI_TOKEN;
  const file = join(dir, "card.json");
  writeFileSync(file, VALID);
  return { fake, dir, env, file, authed: { ...env, AIVI_TOKEN: TOKEN } };
}

test("login: checks the token, saves it privately, sends it only to its API", async (t) => {
  const { fake, dir, env } = await setup(t);
  const credentials = join(dir, "config", "credentials.json");

  let r = await run(env, ["validate", join(dir, "card.json"), "--json"]);
  assert.equal(r.code, 3);
  assert.equal(r.json().error.code, "not_logged_in");

  r = await run(env, ["login", "--token", "wrong", "--json"]);
  assert.equal(r.code, 3);
  assert.equal(r.json().error.code, "unauthorized");
  assert.equal(existsSync(credentials), false);

  // Piped in, as an agent or a password manager would.
  r = await run(env, ["login"], `${TOKEN}\n`);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /logged in to http:\/\/127\.0\.0\.1:\d+/);
  assert.match(r.stderr, /subscription: active/);
  if (process.platform !== "win32") {
    assert.equal(statSync(credentials).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, "config")).mode & 0o777, 0o700);
  }
  assert.deepEqual(JSON.parse(readFileSync(credentials, "utf8")), { version: 1, api: fake.url, token: TOKEN });
  assert.equal(fake.to("GET", "/account").at(-1)?.headers.authorization, `Token ${TOKEN}`);

  r = await run(env, ["validate", join(dir, "card.json"), "--json"]);
  assert.equal(r.code, 0, r.stdout);
  // The sizes the template leaves out, which people can't add it in.
  assert.deepEqual(r.json().undeclared, [
    "system_medium", "system_large", "system_extra_large", "system_extra_large_portrait",
    "accessory_circular", "accessory_rectangular", "accessory_inline", "accessory_corner",
  ]);
  r = await run(env, ["validate", join(dir, "card.json")]);
  assert.match(r.stdout, /note: not declared: system_medium, system_large, .*accessory_corner\. People can add the widget only in the sizes it declares/);

  // Another API (say, staging) never gets this token.
  const other = new FakeApi();
  await other.start();
  t.after(() => other.stop());
  r = await run({ ...env, AIVI_API_URL: other.url }, ["validate", join(dir, "card.json"), "--json"]);
  assert.equal(r.code, 3);
  assert.match(r.json().error.message, /logged in to http:\/\/127\.0\.0\.1:\d+, not/);
  assert.equal(other.requests.length, 0);

  // Plain http is for this machine only.
  r = await run({ ...env, AIVI_API_URL: "http://api.example.com" }, ["login", "--token", TOKEN, "--json"]);
  assert.equal(r.code, 2);
  assert.match(r.json().error.message, /must be https/);

  // A valid token without a subscription is saved, with a warning.
  fake.subscription = { state: "expired", expired_at: "2026-09-01T12:30:15Z" };
  r = await run(env, ["login", "--token", TOKEN]);
  assert.equal(r.code, 0);
  assert.match(r.stderr, /plan ended 2026-09-01T12:30:15Z; commands that need one stop with exit 3 until it is renewed in Aivi on the phone/);
  r = await run(env, ["validate", join(dir, "card.json"), "--json"]);
  assert.equal(r.code, 3);
  assert.equal(r.json().error.code, "subscription_inactive");
  assert.equal(r.json().error.http_status, 402);
  assert.equal(r.json().error.message, "this account's Aivi plan ended on 2026-09-01. Renew it in Aivi on the phone (Settings), then run this again");
  assert.equal(r.json().error.next, undefined, "nothing to run: the person starts the plan");

  // Never had one: the free week. Any 402, whatever its code, is the same refusal.
  fake.subscription = { state: "missing" };
  r = await run(env, ["validate", join(dir, "card.json")]);
  assert.equal(r.code, 3);
  assert.match(r.stderr, /this needs an Aivi plan, and this account has none\. Plans start with a free week: start it in Aivi on the phone \(Settings\), then run this again/);
  fake.overrides.set("POST /templates/validate", { status: 402, body: { code: "plan_required", detail: "A plan is needed." } });
  r = await run(env, ["validate", join(dir, "card.json"), "--json"]);
  assert.equal(r.code, 3);
  assert.equal(r.json().error.code, "subscription_inactive");
  assert.equal(r.json().error.server_code, "plan_required");
  fake.subscription = { state: "expired", expired_at: "2026-09-01T12:30:15Z" };

  r = await run(env, ["logout", "--json"]);
  assert.deepEqual(r.json(), { status: "ok", removed: true });
  assert.equal(existsSync(credentials), false);
  r = await run(env, ["logout"]);
  assert.match(r.stderr, /not logged in/);
});

test("validate: issues as file:line:column, exit codes, --json", async (t) => {
  const { fake, file, authed } = await setup(t);

  let r = await run(authed, ["validate", file]);
  assert.equal(r.code, 0, r.stderr);
  // The warning's pointer (/body) is placed at that field of this file.
  assert.match(r.stderr, /card\.json:5:3: warning: A required field ends up absent/);
  assert.doesNotMatch(r.stdout, /warning:/, "issues are diagnostics: stderr");
  assert.match(r.stdout, /card\.json: valid, 1 warning \(needs core 1, expr 1, spec 1\)/);
  // The bytes on disk, unchanged.
  assert.deepEqual(fake.to("POST", "/templates/validate").at(-1)?.body, readFileSync(file));
  assert.equal(fake.to("POST", "/templates/validate").at(-1)?.headers["content-type"], "application/json");

  writeFileSync(file, INVALID);
  r = await run(authed, ["validate", file]);
  assert.equal(r.code, 1);
  // The fixture points at /body/children/0/text, offset 1: the `f` of `formt` on line 9.
  const column = INVALID.split("\n")[8]!.indexOf("{formt") + 2;
  assert.ok(r.stderr.includes(`card.json:9:${column}: error: Unknown function \`formt\`. (expr.unknown_function, at /body/children/0/text)`), r.stderr);
  assert.match(r.stderr, /\n {4}\s+\^\n/);
  assert.match(r.stderr, /did you mean: format/);
  assert.match(r.stdout, /card\.json: 1 error, 0 warnings/);

  r = await run(authed, ["validate", file, "--json"]);
  assert.equal(r.code, 1);
  const report = r.json();
  assert.equal(report.status, "invalid");
  assert.equal(report.valid, false);
  assert.deepEqual(report.errors[0], { ...fixture("valid/validation-report.invalid.json").errors[0], line: 9, column });

  // Not JSON: the API says json.invalid at the root; the scan finds where.
  writeFileSync(file, "{\n  \"a\": 1,\n}\n");
  r = await run(authed, ["validate", file, "--json"]);
  assert.equal(r.code, 1);
  assert.deepEqual([r.json().errors[0].code, r.json().errors[0].line, r.json().errors[0].column], ["json.invalid", 3, 1]);

  // A duplicate key, as the real checker reports it.
  writeFileSync(file, "{\n  \"a\": 1,\n  \"a\": 2\n}\n");
  fake.overrides.set("POST /templates/validate", { status: 200, body: { valid: false, errors: [{ code: "json.duplicate_key", pointer: "", offset: null, message: "duplicate key 'a'", suggestion: null }], warnings: [], requires: null, contract: null } });
  r = await run(authed, ["validate", file]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /card\.json:3:3: error: duplicate key 'a'/);

  // Terminal escapes from the server never reach the terminal.
  writeFileSync(file, VALID);
  fake.overrides.set("POST /templates/validate", { status: 200, body: { valid: false, errors: [{ code: "x.y", pointer: "/body", offset: null, message: "evil \x1b]52;c;aGk=\x07", suggestion: null }], warnings: [], requires: null, contract: null } });
  r = await run(authed, ["validate", file]);
  assert.ok(!r.stderr.includes("\x1b"));
  assert.match(r.stderr, /evil \\u001b/);

  // Missing file: usage.
  r = await run(authed, ["validate", file + ".missing", "--json"]);
  assert.equal(r.code, 2);
});

test("checker_unavailable is tried again after Retry-After, then reported", async (t) => {
  const { fake, file, authed } = await setup(t);
  fake.checkerDown = 2;
  let r = await run(authed, ["validate", file]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal((r.stderr.match(/trying again in 0 s/g) ?? []).length, 2);
  assert.equal(fake.to("POST", "/templates/validate").length, 3);

  fake.checkerDown = 3;
  r = await run(authed, ["validate", file, "--json"]);
  assert.equal(r.code, 6);
  assert.deepEqual(r.json().error, { code: "checker_unavailable", message: "the server can't check templates right now; try again in 0 s", http_status: 503, retry_after: 0 });
});

test("capability_not_released is a template problem: exit 1, the server's message", async (t) => {
  const { fake, file, authed } = await setup(t);
  const refusal = { status: 422, body: fixture("valid/error.capability-not-released.json") };
  fake.overrides.set("POST /templates/validate", refusal);
  let r = await run(authed, ["validate", file]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /needs shapes 2 \(released apps draw 1\)\. No released app can draw it yet\./);

  fake.overrides.set("POST /templates/validate", refusal);
  r = await run(authed, ["validate", file, "--json"]);
  assert.equal(r.code, 1);
  assert.equal(r.json().error.code, "capability_not_released");
  assert.equal(r.json().error.http_status, 422);

  // A save of a linked file, refused the same way.
  r = await run(authed, ["push", file, "--new", "--name", "Garden", "--json"]);
  assert.equal(r.code, 0, r.stdout);
  fake.overrides.set(`POST /templates/${r.json().template_id}/versions`, refusal);
  writeFileSync(file, VALID.replace("°C", "°F"));
  r = await run(authed, ["push", file, "--json"]);
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json().error.code, "capability_not_released");
});

test("save: --new creates and links, later saves reuse the link", async (t) => {
  const { fake, dir, file, authed } = await setup(t);
  const sidecar = join(dir, ".aivi.json");

  let r = await run(authed, ["push", file]);
  assert.equal(r.code, 2);
  // The path as the CLI quotes it (single quotes around a Windows path).
  assert.ok(r.stderr.includes(`not linked to a template yet: \`${line("push", file, "--new")} --via token\` creates one for it, \`${line("link", file)} <template> --via token\` links it`), r.stderr);
  r = await run(authed, ["push", file, "--json"]);
  assert.equal(r.json().error.code, "not_linked");
  assert.equal(r.json().error.next, `${line("push", file, "--new")} --via token`);

  r = await run(authed, ["push", file, "--new", "--name", "Garden", "--json"]);
  assert.equal(r.code, 0, r.stdout);
  const first = r.json();
  assert.equal(first.status, "ok");
  assert.equal(first.created, true);
  assert.equal(first.version.number, null);
  assert.equal(first.version.body, undefined);
  assert.equal(first.sidecar, sidecar);
  assert.equal(JSON.parse(fake.to("POST", "/templates")[0]!.body.toString()).name, "Garden");
  const saved = fake.to("POST", `/templates/${first.template_id}/versions`);
  assert.deepEqual(saved.at(-1)?.body, readFileSync(file));
  const link = JSON.parse(readFileSync(sidecar, "utf8"));
  assert.deepEqual(Object.keys(link.templates), ["card.json"]);
  assert.equal(link.templates["card.json"].template_id, first.template_id);
  assert.equal(link.templates["card.json"].version_id, first.version.id);
  assert.equal(link.templates["card.json"].api, fake.url);

  // Again: same template, a new draft, no create.
  writeFileSync(file, VALID.replace("°C", "degrees"));
  r = await run(authed, ["push", file]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`saved draft [0-9a-f-]{36} of template ${first.template_id}`));
  // A release goes through the phone or the app, never the token: the suggestion names no transport.
  assert.ok(r.stderr.includes(`release it with: ${line("release", file)}\n`), r.stderr);
  assert.equal(fake.to("POST", "/templates").length, 1);
  assert.equal(fake.templates.get(first.template_id)!.versions.length, 2);

  // Other entries in the sidecar are kept.
  const other = join(dir, "other.json");
  writeFileSync(other, VALID);
  r = await run(authed, ["push", other, "--new"]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(sidecar, "utf8")).templates).sort(), ["card.json", "other.json"]);
  assert.equal(JSON.parse(fake.to("POST", "/templates")[1]!.body.toString()).name, "other");

  // Invalid: not saved, issues mapped, the link stays on the last good version.
  writeFileSync(file, INVALID);
  r = await run(authed, ["push", file]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /card\.json:9:\d+: error: Unknown function `formt`/);
  assert.match(r.stderr, /not saved: 1 error/);
  assert.equal(r.stdout, "", "a failed push prints nothing on stdout");
  r = await run(authed, ["push", file, "--json"]);
  assert.equal(r.json().error.code, "template_invalid");
  assert.equal(r.json().error.errors[0].line, 9);
  assert.equal(JSON.parse(readFileSync(sidecar, "utf8")).templates["card.json"].version_id, fake.templates.get(first.template_id)!.versions[0]!.id);

  // The rendering switch is off in production for now.
  writeFileSync(file, VALID);
  fake.rendering = false;
  r = await run(authed, ["push", file, "--json"]);
  assert.equal(r.code, 1);
  assert.equal(r.json().error.code, "rendering_disabled");
  r = await run(authed, ["push", file]);
  assert.match(r.stderr, /custom templates are turned off on the server for now/);
  fake.rendering = true;

  // An id that is not in the account.
  r = await run(authed, ["link", file, "00000000-0000-4000-8000-000000000000", "--json"]);
  assert.equal(r.code, 4);
  assert.equal(r.json().error.code, "not_found");

  // Usage: --template is gone (link does that).
  r = await run(authed, ["push", file, "--template", first.template_id]);
  assert.equal(r.code, 2);
  r = await run(authed, ["push", file, "--name", "x"]);
  assert.equal(r.code, 2);
  r = await run(authed, ["push", file, "--new", "--name", "x".repeat(65), "--json"]);
  assert.equal(r.code, 2);
  assert.match(r.json().error.message, /name: String should have at most 64 characters/);
});

test("release: summary, breaking changes, dry runs, refusals", async (t) => {
  const { fake, file, env } = await setup(t);
  // Releases go through the phone: the same answers as the API's.
  const { templatePhone } = await import("./fake-template-phone.ts");
  const app = templatePhone({ api: fake.url });
  await servePhone(t, env, { ready: { templates: { api: fake.url } }, onTemplate: app.handle });
  const authed = env;

  let r = await run(authed, ["release", file]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /not linked to a template/);

  r = await run(authed, ["push", file, "--new", "--name", "Garden", "--json"]);
  const templateId = r.json().template_id as string;

  r = await run(authed, ["release", file, "--dry-run"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /dry run: releasing would make 1\.0 \(first release; not breaking\); nothing was released/);
  assert.equal(fake.templates.get(templateId)!.versions[0]!.number, null);

  r = await run(authed, ["release", file]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /released 1\.0 \(first release; not breaking\)/);
  assert.doesNotMatch(r.stdout, /keep their version/);
  assert.deepEqual(JSON.parse(fake.to("POST", `/templates/${templateId}/release`).at(-1)!.body.toString()), {
    version_id: fake.templates.get(templateId)!.versions[0]!.id, apply_to_my_widgets: false, acknowledge_breaking: false, dry_run: false,
  });

  r = await run(authed, ["release", file, "--json"]);
  assert.equal(r.code, 1);
  assert.equal(r.json().error.code, "version_already_released");

  // Edited but not saved: refused before anything is sent.
  writeFileSync(file, VALID.replace("°C", "degrees"));
  const sent = fake.requests.length;
  r = await run(authed, ["release", file]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /changed since it was saved /);
  assert.ok(r.stderr.includes(`run \`${line("push", file)} --via phone\` first`), r.stderr);
  assert.equal(fake.requests.length, sent);

  // A breaking release applied to your widgets needs the acknowledgement, as the API's 409 does.
  fake.breaking = true;
  r = await run(authed, ["push", file]);
  assert.equal(r.code, 0);
  r = await run(authed, ["release", file, "--apply-to-my-widgets"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /2\.0 \(was 1\.0\) breaks the contract:/);
  assert.match(r.stderr, /breaking: Input `history` was removed\. \(input_removed\)/);
  assert.match(r.stderr, /change: Optional input `humidity` was added\. \(input_added, at \/inputs\/1\)/);
  assert.match(r.stderr, /needs new values: widget garden \(Garden\): history/);
  assert.match(r.stderr, /2 devices using this template can't draw it/);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /add --acknowledge-breaking/);
  r = await run(authed, ["release", file, "--apply-to-my-widgets", "--json"]);
  assert.equal(r.code, 1);
  assert.equal(r.json().error.code, "breaking_change_not_acknowledged");
  assert.equal(r.json().error.summary.number, "2.0");
  assert.equal(r.json().error.template_id, templateId);

  r = await run(authed, ["release", file, "--apply-to-my-widgets", "--acknowledge-breaking", "--json"]);
  assert.equal(r.code, 0, r.stdout);
  const result = r.json();
  assert.equal(result.status, "ok");
  assert.equal(result.released, true);
  assert.equal(result.summary.number, "2.0");
  assert.equal(result.applied_to[0].slug, "garden");
  assert.deepEqual(result.version, { ...result.version, number: "2.0", released: true });

  // By template id: the newest draft. Releasing without applying never needs the acknowledgement.
  writeFileSync(file, VALID.replace("°C", "kelvin"));
  r = await run(authed, ["push", file]);
  assert.equal(r.code, 0);
  r = await run(authed, ["release", templateId]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /released 3\.0 \(was 2\.0; breaking\)/);
  assert.match(r.stdout, /your widgets and activities keep their version; add --apply-to-my-widgets to move them/);
  r = await run(authed, ["release", templateId, "--json"]);
  assert.equal(r.code, 1);
  assert.equal(r.json().error.code, "nothing_to_release");

  // A version named explicitly; conflicts and the switch.
  writeFileSync(file, VALID.replace("°C", "F"));
  r = await run(authed, ["push", file, "--json"]);
  const versionId = r.json().version.id;
  fake.releaseConflict = true;
  r = await run(authed, ["release", templateId, "--version", versionId, "--json"]);
  assert.equal(r.code, 6, "try again");
  assert.equal(r.json().error.code, "release_conflict");
  fake.releaseConflict = false;
  fake.rendering = false;
  r = await run(authed, ["release", templateId, "--version", versionId]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /turned off on the server/);
  fake.rendering = true;
  r = await run(authed, ["release", "00000000-0000-4000-8000-000000000000", "--json"]);
  assert.equal(r.code, 4);
  assert.equal(r.json().error.code, "not_found");
  r = await run(authed, ["release", templateId, "--version", "00000000-0000-4000-8000-000000000000", "--json"]);
  assert.equal(r.code, 4);
  assert.equal(r.json().error.code, "version_not_found");
});

test("validate --values, --scenario, --at: each one check, in the order given, with where its issues are", async (t) => {
  const { fake, dir, file, authed } = await setup(t);
  const good = join(dir, "good.json");
  const bad = join(dir, "bad.json");
  writeFileSync(good, `{"temp": 3}\n`);
  writeFileSync(bad, `{\n  "temp": "warm"\n}\n`);
  let r = await run(authed, ["validate", file, "--values", good, "--scenario", "Default", "--values", bad, "--json"]);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  const sent = JSON.parse(fake.requests.filter((x) => x.path === "/templates/validate?checks=1").at(-1)!.body.toString("utf8"));
  assert.equal(sent.template, VALID, "the template's text, as a string");
  assert.deepEqual(sent.checks, [{ values: { temp: 3 } }, { scenario: "Default" }, { values: { temp: "warm" } }]);
  const out = r.json();
  assert.equal(out.status, "invalid");
  assert.deepEqual(out.checks.map((c: Record<string, unknown>) => [c.name, c.kind, c.valid]), [[good, "values", true], ["Default", "scenario", true], [bad, "values", false]]);
  const issue = out.checks[2].errors[0];
  assert.deepEqual([issue.code, issue.file, issue.line, issue.column], ["value.type", bad, 2, 3]);
  for (const key of ["profile", "at", "locale", "time_zone", "clock", "budget", "over"]) assert.ok(key in out.checks[0], key);

  // Without --json: one block per check, the issue at its place in the values file.
  r = await run(authed, ["validate", file, "--values", bad, "--scenario", "Default"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /bad\.json:2:3: error: temp is a number/);
  assert.match(r.stdout, /values .*bad\.json: 1 error\n {2}at 2026-12-14T09:00:00Z, en-x-aivi, UTC, h23; profile [^\n]+\n {2}budget: values \d+\/32768, views/);
  assert.match(r.stdout, /scenario Default: ok/);

  // --at: an absolute instant is sent for every check; a scenario's issue is a pass or a failure of its own.
  r = await run(authed, ["validate", file, "--scenario", "Default", "--at", "2026-07-17T17:07:00+02:00", "--json"]);
  assert.equal(r.code, 0, r.stdout);
  const at = JSON.parse(fake.requests.filter((x) => x.path === "/templates/validate?checks=1").at(-1)!.body.toString("utf8")).checks[0].at;
  assert.equal(Date.parse(at), Date.parse("2026-07-17T17:07:00+02:00"));
  // --at alone checks the default scenario.
  r = await run(authed, ["validate", file, "--at", "+1h", "--json"]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json().checks[0].name, "Default");

  // A scenario the template doesn't have, more than 16 checks: usage errors before anything is sent.
  const before = fake.requests.filter((x) => x.path === "/templates/validate?checks=1").length;
  r = await run(authed, ["validate", file, "--scenario", "Defualt", "--json"]);
  assert.equal(r.code, 2);
  assert.match(r.json().error.message, /did you mean "Default"/);
  r = await run(authed, ["validate", file, ...Array(17).fill(["--values", good]).flat(), "--json"]);
  assert.equal(r.code, 2);
  assert.match(r.json().error.message, /at most 16 checks/);
  assert.equal(fake.requests.filter((x) => x.path === "/templates/validate?checks=1").length, before);

  // A negative --at is a value, written either way.
  for (const at of [["--at", "-30m"], ["--at=-30m"]]) {
    r = await run(authed, ["validate", file, "--values", good, ...at, "--json"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
  }

  // The phone path checks the template alone: unsupported, exit 2, never a pass.
  r = await run(authed, ["validate", file, "--values", good, "--via", "phone", "--json"]);
  assert.equal(r.code, 2, r.stdout);
  assert.equal(r.json().error.code, "unsupported");
  // A plain validate is unchanged: no checks asked.
  r = await run(authed, ["validate", file, "--json"]);
  assert.equal(r.code, 0);
  assert.equal(r.json().checks, undefined);
});

test("validate --sample stress: the default scenario's values lengthened, sent as values, said to be a sample", async (t) => {
  const { fake, file, authed } = await setup(t);
  writeFileSync(file, VALID.replace(`"properties": {"temp": {"type": "number"}}`, `"properties": {"temp": {"type": "number"}, "label": {"type": "string", "maxLength": 10}, "since": {"type": "string", "format": "date-time"}}`));
  let r = await run(authed, ["validate", file, "--sample", "stress", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const sent = JSON.parse(fake.requests.filter((x) => x.path === "/templates/validate?checks=1").at(-1)!.body.toString("utf8"));
  assert.deepEqual(sent.checks, [{ values: { temp: 21.5, label: "WWWWWWWWWW" } }]);
  const check = r.json().checks[0];
  assert.equal(check.name, "Default");
  assert.equal(check.stress.complete, false);
  assert.deepEqual(check.stress.kept.map((k: Record<string, unknown>) => [k.pointer, k.reason]), [["/since", "format"]]);
  assert.match(r.json().sample, /not a worst case/);
  r = await run(authed, ["validate", file, "--sample", "stres"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--sample takes stress, not "stres"; did you mean stress\?/);
  r = await run(authed, ["validate", file, "--sample", "stress"]);
  assert.match(r.stdout, /scenario Default \(stress sample\): ok/);
  assert.match(r.stdout, /note: \/since: a formatted value can't be invented/);
});

test("validate: without a token or a phone, a setup error that offers both", async (t) => {
  const { env, file } = await setup(t);
  for (const args of [["validate", file, "--json"], ["validate", file, "--via", "token", "--json"]]) {
    const r = await run(env, args);
    assert.equal(r.code, 3, args.join(" "));
    assert.equal(r.json().error.code, "not_logged_in");
    assert.equal(r.json().via, undefined);
  }
  let r = await run(env, ["validate", file, "--json"]);
  assert.match(r.json().error.message, /aivi login.*pair your phone \(`aivi pair`\)/);
  assert.equal(r.json().error.next, "aivi login");
  assert.deepEqual(r.json().error.alternatives, ["aivi pair"]);
  // There is no checker on this computer to fall back to.
  r = await run(env, ["validate", file, "--via", "local", "--json"]);
  assert.equal(r.code, 2);
  assert.match(r.json().error.message, /--via takes phone or token/);
  // A typo gets the closest value, and validate (which only reads) its line with it.
  r = await run(env, ["validate", file, "--via", "phnoe", "--json"]);
  assert.equal(r.code, 2);
  assert.equal(r.json().error.message, '--via takes phone or token, not "phnoe"; did you mean phone?');
  assert.equal(r.json().error.next, `aivi validate ${quoteArg(file)} --via phone`);
});

// docs: the reference comes from the docs site (fake-docs.ts serves the fixtures);
// what each topic says is tested where it is made, with the docs site.

/** An environment with its own config folder (where the copy lives) and a docs site of its own. */
/** A fixture file as the CLI prints it: LF, as a Windows checkout may not have it. */
const fixtureTopic = (name: string) => readFileSync(join(FIXTURE_DOCS, "custom-templates/topics", name), "utf8").replace(/\r\n?/g, "\n");

async function docsWorld(t: { after: (fn: () => unknown) => void }) {
  const docs = new FakeDocs();
  await docs.start();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-docs-")));
  t.after(async () => { await docs.stop(); rmSync(dir, { recursive: true, force: true }); });
  const env: NodeJS.ProcessEnv = { ...process.env, AIVI_CONFIG_DIR: join(dir, "config"), AIVI_DOCS_URL: docs.url };
  return { docs, dir, env };
}

test("docs: the datasheet, a topic, an alias and an example, from the docs site", async (t) => {
  const { docs, env } = await docsWorld(t);
  let r = await run(env, ["docs"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^# Aivi custom templates: datasheet\n\nThe language at a glance\./);
  r = await run(env, ["docs", "hstack"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, fixtureTopic("hstack.md"));
  assert.match(r.stdout, /^### `hstack`\n/);
  // Another word for a topic, from the site's index.
  r = await run(env, ["docs", "colours"]);
  assert.match(r.stdout, /^### Paints/);
  r = await run(env, ["docs", "`frame`", "--json"]);
  assert.deepEqual(r.json(), { status: "ok", topic: "`frame`", text: fixtureTopic("frame.md").trimEnd() });
  // An example prints as JSON, ready to save and edit.
  r = await run(env, ["docs", "example-room"]);
  assert.equal(JSON.parse(r.stdout).$schema, "https://docs.getaivi.app/schema/custom-template/v1.json");
  assert.ok(docs.requests.every((q) => q.path.startsWith("/custom-templates/topics/")), JSON.stringify(docs.requests));
  // --json and --path say where it comes from; nothing is fetched for them.
  const before = docs.requests.length;
  r = await run(env, ["docs", "--json"]);
  assert.deepEqual(Object.keys(r.json()), ["status", "url", "reference", "cache"]);
  assert.equal(r.json().url, `${docs.url}/custom-templates/topics/`);
  assert.equal(r.json().reference, `${docs.url}/custom-templates/reference/`);
  assert.ok(r.json().cache.startsWith(join(env.AIVI_CONFIG_DIR!, "cache", "docs")), r.json().cache);
  r = await run(env, ["docs", "--path"]);
  assert.ok(r.stdout.includes(`${docs.url}/custom-templates/topics/: what \`aivi docs\` prints`), r.stdout);
  assert.equal(docs.requests.length, before);
});

test("docs --list: each topic with its kind and one line; a topic that is none gets suggestions to pick from", async (t) => {
  const { env } = await docsWorld(t);
  let r = await run(env, ["docs", "--list", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const listed = r.json().topics as { topic: string; kind: string; summary: string }[];
  assert.deepEqual(listed.find((x) => x.topic === "hstack"), { topic: "hstack", kind: "node", summary: "Children leading to trailing." });
  assert.ok(listed.length > 100, `${listed.length} topics`);
  r = await run(env, ["docs", "--list"]);
  assert.match(r.stdout, /^hstack +node +Children leading to trailing\.$/m);
  // A typo: the topic meant, and running it is next. Several close: pick from the list.
  r = await run(env, ["docs", "hstak", "--json"]);
  assert.equal(r.code, 4);
  assert.deepEqual(r.json().error.suggestions, ["hstack"]);
  assert.equal(r.json().error.next, "aivi docs hstack");
  r = await run(env, ["docs", "progress", "--json"]);
  assert.ok(r.json().error.suggestions.includes("progress_bar") && r.json().error.suggestions.includes("progress_ring"), r.stdout);
  assert.equal(r.json().error.next, "aivi docs --list");
  r = await run(env, ["docs", "zzzz", "--json"]);
  assert.deepEqual(r.json().error.suggestions, []);
});

test("docs: a copy is kept, asked again with its ETag after a while, and used when the site can't be reached", async (t) => {
  const { docs, env } = await docsWorld(t);
  let r = await run(env, ["docs", "hstack"]);
  assert.equal(r.code, 0, r.stderr);
  const first = r.stdout;
  assert.deepEqual(docs.requests.map((q) => [q.path, q.status]), [["/custom-templates/topics/index.json", 200], ["/custom-templates/topics/hstack.md", 200]]);
  // Fresh: no request at all.
  r = await run(env, ["docs", "hstack"]);
  assert.equal(r.stdout, first);
  assert.equal(docs.requests.length, 2);
  // Older than a few minutes: asked again with If-None-Match, and the 304 keeps the copy.
  const copy = join(env.AIVI_CONFIG_DIR!, "cache", "docs");
  const site = readdirSync(copy)[0]!;
  for (const name of ["index.json", "hstack.md"]) {
    const meta = join(copy, site, `${name}.meta`);
    writeFileSync(meta, JSON.stringify({ ...JSON.parse(readFileSync(meta, "utf8")), checked: Date.now() - 11 * 60_000 }));
  }
  r = await run(env, ["docs", "hstack"]);
  assert.equal(r.stdout, first);
  assert.deepEqual(docs.requests.slice(2).map((q) => [q.path, q.status, !!q.ifNoneMatch]), [["/custom-templates/topics/index.json", 304, true], ["/custom-templates/topics/hstack.md", 304, true]]);
  // The site down, or gone: the copy, however old.
  for (const name of ["index.json", "hstack.md"]) writeFileSync(join(copy, site, `${name}.meta`), JSON.stringify({ checked: 0 }));
  docs.failWith = 503;
  r = await run(env, ["docs", "hstack"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, first);
  await docs.stop();
  r = await run(env, ["docs", "hstack"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, first);
  // A topic it never fetched: what went wrong, and where to read it instead.
  r = await run(env, ["docs", "frame", "--json"]);
  assert.equal(r.code, 6);
  assert.equal(r.json().error.code, "docs_unavailable");
  assert.match(r.json().error.message, /^could not get the language reference from http:\/\/127\.0\.0\.1:\d+\/custom-templates\/topics\/frame\.md \(.+\), and this computer has no copy of it from before; AIVI_DOCS_URL names that site; unset it for docs\.getaivi\.app\. On the web: http:\/\/127\.0\.0\.1:\d+\/custom-templates\/reference\/$/);
});

test("docs: no site and no copy is a clear error; AIVI_DOCS_URL must be a web address", async (t) => {
  const { env } = await docsWorld(t);
  const down = new FakeDocs();
  await down.start();
  down.failWith = 404;
  t.after(() => down.stop());
  let r = await run({ ...env, AIVI_DOCS_URL: `${down.url}/` }, ["docs", "hstack", "--json"]);
  assert.equal(r.code, 6);
  assert.equal(r.json().error.code, "docs_unavailable");
  assert.ok(r.json().error.message.includes(`${down.url}/custom-templates/topics/index.json (HTTP 404)`), r.json().error.message);
  r = await run({ ...env, AIVI_DOCS_URL: "file:///tmp/docs" }, ["docs", "--json"]);
  assert.equal(r.code, 2);
  assert.match(r.json().error.message, /^AIVI_DOCS_URL must be an http or https URL of the docs site/);
  // An index in a format this aivi doesn't read: update aivi.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-docs-newer-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "custom-templates/topics"), { recursive: true });
  writeFileSync(join(dir, "custom-templates/topics/index.json"), JSON.stringify({ version: 2, topics: [] }));
  const newer = new FakeDocs(dir);
  await newer.start();
  t.after(() => newer.stop());
  r = await run({ ...env, AIVI_DOCS_URL: newer.url }, ["docs", "--list", "--json"]);
  assert.equal(r.json().error.code, "docs_unavailable");
  assert.match(r.json().error.message, /newer format than this aivi reads; update aivi/);
});

test("guide: a CRLF guide.md, as a Windows checkout has it, prints as the LF one does", async (t) => {
  const copy = (eol: string) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-eol-")));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const sub of ["bin", "src"]) cpSync(fileURLToPath(new URL(`../${sub}/`, import.meta.url)), join(dir, sub), { recursive: true });
    cpSync(fileURLToPath(new URL("../package.json", import.meta.url)), join(dir, "package.json"));
    const guide = readFileSync(fileURLToPath(new URL("../guide.md", import.meta.url)), "utf8").replace(/\r\n/g, "\n");
    writeFileSync(join(dir, "guide.md"), guide.replace(/\n/g, eol));
    return dir;
  };
  const runIn = (dir: string, args: string[]) => new Promise<Run>((resolve) => {
    const child = spawn(process.execPath, [join(dir, "bin/aivi.js"), ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code: code ?? 99, stdout, stderr, json: () => JSON.parse(stdout) }));
  });
  const [a, b] = await Promise.all([runIn(copy("\n"), ["guide"]), runIn(copy("\r\n"), ["guide"])]);
  assert.equal(b.code, 0, b.stderr);
  assert.ok(!b.stdout.includes("\r"));
  assert.equal(b.stdout, a.stdout);
});

test("every coded error of the API has a clear message", () => {
  const headers = new Headers({ "retry-after": "5" });
  for (const name of ["checker-unavailable", "rendering-disabled", "release-conflict", "version-already-released", "breaking-not-acknowledged", "template-invalid", "sharing-disabled", "app-update-required", "strikes-busy", "capability-not-released", "unknown-category"]) {
    const body = fixture(`valid/error.${name}.json`);
    const e = errorFor({ status: 503, headers }, body);
    assert.equal(e.code, body.code);
    assert.ok(e.message.length > 10, name);
  }
  assert.match(errorFor({ status: 503, headers }, fixture("valid/error.checker-unavailable.json")).message, /try again in 5 s/);
  assert.equal(errorFor({ status: 401, headers: new Headers() }, { detail: "Could not validate credentials" }).code, "unauthorized");
  assert.equal(errorFor({ status: 404, headers: new Headers() }, { detail: "Not found" }).code, "not_found");
  assert.equal(errorFor({ status: 413, headers: new Headers() }, { detail: "The request body is too large." }).code, "too_large");
  assert.equal(errorFor({ status: 429, headers }, { detail: "slow down" }).message, "too many requests; try again in 5 s");
  assert.equal(errorFor({ status: 502, headers: new Headers() }, undefined).code, "http_error");
  // A code that is not a code is not trusted as one.
  assert.equal(errorFor({ status: 409, headers: new Headers() }, { detail: "x", code: "\x1b[2J" }).code, "http_error");
});

test("a malformed token is refused before any request, and never printed", async (t) => {
  const { fake, file, env } = await setup(t);
  const secret = "SECRETPART_9f8e7d";
  for (const token of [`${TOKEN}\n${secret}`, `${TOKEN} ${secret}`, `${secret}\r\n`]) {
    let r = await run({ ...env, AIVI_TOKEN: token }, ["validate", file, "--json"]);
    assert.equal(r.code, 3);
    assert.equal(r.json().error.code, "invalid_token");
    assert.ok(!(r.stdout + r.stderr).includes(secret));
    r = await run({ ...env, AIVI_TOKEN: token }, ["validate", file]);
    assert.ok(!(r.stdout + r.stderr).includes(secret));
    r = await run(env, ["login", "--token", `${TOKEN}\n${secret}`]);
    assert.equal(r.code, 2);
    assert.ok(!(r.stdout + r.stderr).includes(secret));
  }
  assert.equal(fake.requests.length, 0);
  // A saved token that is not one counts as no token.
  mkdirSync(join(env.AIVI_CONFIG_DIR!), { recursive: true, mode: 0o700 });
  writeFileSync(join(env.AIVI_CONFIG_DIR!, "credentials.json"), JSON.stringify({ version: 1, api: fake.url, token: `a\n${secret}` }), { mode: 0o600 });
  const r = await run(env, ["validate", file, "--json"]);
  assert.equal(r.json().error.code, "not_logged_in");
  assert.ok(!r.stdout.includes(secret));
});

test("redact removes a token, whole or line by line, from error text", () => {
  assert.equal(redact("bad header Token abc123xyz", "abc123xyz"), "bad header Token <token>");
  assert.equal(redact("value \"first-part\" and second-part", "first-part\nsecond-part"), "value \"<token>\" and <token>");
  assert.equal(redact("nothing here", ""), "nothing here");
});

test("release checks the linked version's hash on the server", async (t) => {
  const { fake, dir, file, env } = await setup(t);
  const { templatePhone } = await import("./fake-template-phone.ts");
  const app = templatePhone({ api: fake.url });
  await servePhone(t, env, { ready: { templates: { api: fake.url } }, onTemplate: app.handle });
  const authed = env;
  let r = await run(authed, ["push", file, "--new", "--json"]);
  const templateId = r.json().template_id as string;
  const older = r.json().version.id as string;
  writeFileSync(file, VALID.replace("°C", "degrees"));
  r = await run(authed, ["push", file]);
  assert.equal(r.code, 0);

  // The sidecar keeps the current hash but names the older draft (an edit, a bad merge).
  const sidecar = join(dir, ".aivi.json");
  const data = JSON.parse(readFileSync(sidecar, "utf8"));
  data.templates["card.json"].version_id = older;
  writeFileSync(sidecar, JSON.stringify(data));
  r = await run(authed, ["release", file, "--json"]);
  assert.equal(r.code, 1);
  assert.equal(r.json().error.code, "version_mismatch");
  assert.equal(fake.to("GET", `/templates/${templateId}/versions/${older}`).length, 1);
  // A version the template doesn't have.
  data.templates["card.json"].version_id = "00000000-0000-4000-8000-000000000000";
  writeFileSync(sidecar, JSON.stringify(data));
  r = await run(authed, ["release", file, "--json"]);
  assert.equal(r.code, 1);
  assert.equal(r.json().error.code, "version_mismatch");
  assert.equal(fake.to("POST", `/templates/${templateId}/release`).length, 0);

  // An explicit --version is the user's choice and is released as named.
  r = await run(authed, ["release", file, "--version", older]);
  assert.equal(r.code, 0, r.stderr);
  // The short aliases are gone.
  r = await run(authed, ["release", file, "--apply"]);
  assert.equal(r.code, 2);
});

test(".aivi.json is read only as a small regular file", async (t) => {
  const { fake, dir, file, authed } = await setup(t);
  const sidecar = join(dir, ".aivi.json");
  const cases: [string, () => void, RegExp][] = [
    // Windows has neither /dev/zero nor FIFOs, and symlinks need extra rights there.
    ...(process.platform === "win32" ? [] : [
      ["symlink to /dev/zero", () => symlinkSync("/dev/zero", sidecar), /symlink/],
      ["FIFO", () => execFileSync("mkfifo", [sidecar]), /not a regular file/],
    ] as [string, () => void, RegExp][]),
    ["oversize", () => writeFileSync(sidecar, " ".repeat(1024 * 1024 + 1)), /larger than/],
  ];
  for (const [name, make, message] of cases) {
    rmSync(sidecar, { force: true });
    make();
    const started = Date.now();
    for (const args of [["push", file, "--json"], ["release", file, "--json"]]) {
      const r = await run(authed, args);
      assert.equal(r.code, 2, `${name}: ${r.stdout}`);
      assert.match(r.json().error.message, message, name);
    }
    assert.ok(Date.now() - started < 5000, name);
  }
  rmSync(sidecar, { force: true });
  assert.equal(fake.to("POST", "/templates").length, 0);
});

// save and release through the paired phone ---------------------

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
  // The server has the phone once status says so.
  for (let i = 0; i < 50; i++) {
    const s = await run(env, ["status", "--json"]);
    if (s.code === 0 && s.json().phone) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  return phone;
}

test("save and release without asking: the CLI says what the phone said, and can't turn it on", async (t) => {
  const { fake, env, file } = await setup(t);
  const { templatePhone } = await import("./fake-template-phone.ts");
  const app = templatePhone({ api: fake.url });
  const phone = await servePhone(t, env, { ready: { templates: { api: fake.url } }, onTemplate: app.handle });

  // An app that says nothing (from before it): no line, and the CLI waits for a confirmation as always.
  let r = await run(env, ["status"]);
  assert.doesNotMatch(r.stdout, /saves and releases/);

  // Turned on in Aivi on the phone: said in status, and while a push waits.
  phone.send({ type: "confirmations", ask: false, ends_in_s: 8 * 60 * 60 - 30 });
  for (let i = 0; i < 50; i++) {
    r = await run(env, ["status", "--json"]);
    if (r.json().phone?.confirmations) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(r.json().phone.confirmations.ask, false);
  assert.ok(Date.parse(r.json().phone.confirmations.until) > Date.now() + 7.9 * 60 * 60 * 1000);
  r = await run(env, ["status"]);
  assert.match(r.stdout, /^  saves and releases: without asking for 8 h more \(Save and Release Without Asking, on in Aivi on the phone\)$/m);
  r = await run(env, ["push", file, "--new", "--name", "Office air"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /sending to Sam's iPhone, which saves and releases without asking for 8 h more \(waiting up to 60 s\)/);
  assert.doesNotMatch(r.stderr, /confirm there/);
  r = await run(env, ["push", file, "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const waiting = JSON.parse(r.stderr.trim().split("\n")[0]!);
  assert.deepEqual({ ...waiting, without_asking_s: typeof waiting.without_asking_s }, { event: "waiting", for: "phone_result", asks: false, without_asking_s: "number", phone: "Sam's iPhone", timeout_s: 60 });
  // Nothing the CLI sends asks the phone to turn it on: there is no such message or flag.
  assert.ok(phone.received.every((m) => m.type !== "confirmations"));
  r = await run(env, ["push", file, "--without-asking"]);
  assert.equal(r.code, 2);

  // Turned off on the phone (or its time is up): asked again.
  phone.send({ type: "confirmations", ask: true });
  for (let i = 0; i < 50; i++) {
    r = await run(env, ["status", "--json"]);
    if (r.json().phone?.confirmations?.ask) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  r = await run(env, ["status"]);
  assert.match(r.stdout, /^  saves and releases: asked on the phone$/m);
  r = await run(env, ["push", file]);
  assert.match(r.stderr, /asking on Sam's iPhone: confirm there/);

  // A malformed one closes the connection, as any malformed message does.
  phone.send({ type: "confirmations", ask: false, ends_in_s: 0 });
  assert.equal((await phone.waitClosed()).code, 4400);
});

test("save and release through the phone: asked there, no token, same answers", async (t) => {
  const { fake, dir, env, file } = await setup(t);
  const { templatePhone } = await import("./fake-template-phone.ts");

  // Neither a phone nor a login: say how to get either.
  let r = await run(env, ["push", file, "--new", "--json"]);
  assert.equal(r.code, 3);
  assert.equal(r.json().error.code, "not_logged_in");
  assert.match(r.json().error.message, /aivi pair.*aivi login/);

  let decision: boolean | "never" = true;
  const app = templatePhone({ api: fake.url, decide: () => (decision === "never" ? new Promise(() => {}) : decision) });
  await servePhone(t, env, { ready: { templates: { api: fake.url } }, onTemplate: app.handle });

  // Save as a new template: one question, then created and saved, linked like the token path.
  r = await run(env, ["push", file, "--new", "--name", "Office air", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  // While the person decides, --json says so on stderr, as JSON; stdout keeps its one object.
  assert.deepEqual(JSON.parse(r.stderr.trim().split("\n")[0]!), { event: "waiting", for: "confirmation", phone: "Sam's iPhone", timeout_s: 60 });
  let out = r.json();
  assert.equal(out.via, "phone");
  assert.match(out.next, /^aivi release \S*card\.json'?$/);
  assert.equal(out.created, true);
  assert.deepEqual(app.asked.map((a) => a.question), ['Save "Office air" to your templates?']);
  assert.equal(fake.templates.size, 1);
  const templateId = out.template_id;
  const sidecar = JSON.parse(readFileSync(join(dir, ".aivi.json"), "utf8"));
  assert.equal(sidecar.templates["card.json"].template_id, templateId);
  assert.equal(sidecar.templates["card.json"].api, fake.url);
  assert.equal(sidecar.templates["card.json"].version_id, out.version.id);
  assert.ok(fake.requests.every((q) => q.headers.authorization === `Token ${TOKEN}`), "the phone's own sign-in, not a CLI token");

  // A dry run changes nothing and asks nothing.
  r = await run(env, ["release", file, "--dry-run", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.stderr, "", "no confirmation is waited for, so none is announced");
  assert.equal(r.json().released, false);
  assert.equal(app.asked.length, 1);

  // Declined: nothing released, exit 1.
  decision = false;
  r = await run(env, ["release", file, "--json"]);
  assert.equal(r.code, 1);
  assert.equal(r.json().error.code, "declined");
  assert.equal(fake.templates.get(templateId)!.versions[0]!.number, null);

  // Confirmed: released, human output as with a token.
  decision = true;
  r = await run(env, ["release", file]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /card\.json: released 1\.0 \(first release; not breaking\)/);
  assert.match(r.stderr, /asking on Sam's iPhone: confirm there/);
  assert.equal(app.asked.at(-1)!.question, "Release 1.0?");

  // Errors come back in the token path's shapes: an invalid template, with lines and columns.
  writeFileSync(file, INVALID);
  r = await run(env, ["push", file, "--json"]);
  assert.equal(r.code, 1);
  out = r.json();
  assert.equal(out.error.code, "template_invalid");
  assert.equal(out.error.errors[0].line, 9);
  r = await run(env, ["release", file, "--json"]);
  assert.equal(r.code, 1);
  assert.equal(r.json().error.code, "unsaved_changes");
  assert.match(r.json().error.next, /^aivi push \S*card\.json'? --via phone$/);
  // After a dry run, no `next`: a push would save a draft the dry run did not ask for.
  r = await run(env, ["release", file, "--dry-run", "--json"]);
  assert.equal(r.json().error.code, "unsaved_changes");
  assert.equal(r.json().error.next, undefined);

  // A breaking release applied without acknowledging: the summary, nothing asked.
  writeFileSync(file, VALID.replace("°C", "°F"));
  assert.equal((await run(env, ["push", file, "--json"])).code, 0);
  fake.breaking = true;
  const asked = app.asked.length;
  r = await run(env, ["release", file, "--apply-to-my-widgets"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /2\.0 \(was 1\.0\) breaks the contract/);
  assert.equal(app.asked.length, asked, "nothing asked: nothing would be released");

  // The person never answers: the CLI gives up and the phone drops the question.
  decision = "never";
  // The person may have said yes just then, and the phone can't take a call back: the outcome
  // is unknown, and the next step is to look, never to release (or push --new) blindly again.
  r = await run(env, ["release", file, "--wait", "0.5", "--json"]);
  assert.equal(r.code, 5);
  assert.equal(r.json().error.code, "outcome_unknown");
  assert.match(r.json().error.message, /may have happened anyway/);
  // Through the phone, so the check goes through the phone too: AIVI_TOKEN could be another account.
  assert.match(r.json().error.next, /^aivi template view [0-9a-f-]{36} --via phone$/);
  assert.match(r.json().error.message, /`aivi template view [0-9a-f-]{36} --via phone`/);
  await new Promise((res) => setTimeout(res, 200));
  assert.equal(app.cancelled.length, 1);
  writeFileSync(file, VALID.replace("°C", "K"));
  r = await run(env, ["push", file, "--new", "--wait", "0.5", "--json"]);
  assert.equal(r.code, 5);
  assert.equal(r.json().error.code, "outcome_unknown");
  assert.equal(r.json().error.next, "aivi template list --via phone", "not `push --new` again: that could make a second template");
  r = await run(env, ["push", file, "--wait", "0.5", "--json"]);
  assert.match(r.json().error.next, /^aivi template view [0-9a-f-]{36} --via phone$/);

  // --via token forces the token: not logged in here.
  r = await run(env, ["push", file, "--via", "token", "--json"]);
  assert.equal(r.code, 3);
  assert.equal(r.json().error.code, "not_logged_in");
  // AIVI_TOKEN set: the token, never the phone.
  decision = true;
  const before = app.asked.length;
  r = await run({ ...env, AIVI_TOKEN: TOKEN }, ["push", file, "--json"]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json().via, "token");
  assert.equal(app.asked.length, before);
});

test("save through the phone: an older app, and custom templates off in the app", async (t) => {
  const { fake, env, file } = await setup(t);
  const { templatePhone } = await import("./fake-template-phone.ts");
  // An app without `templates` in ready gets nothing; without a login, say to update or log in.
  const old = await servePhone(t, env, {});
  let r = await run(env, ["push", file, "--new", "--json"]);
  assert.equal(r.code, 3);
  assert.match(r.json().error.message, /can't save or release templates.*update Aivi/);
  assert.equal(old.received.filter((m) => m.type.startsWith("template_")).length, 0);
  old.close();

  const { FakePhone } = await import("./fake-phone.ts");
  const { fromB64url } = await import("../src/protocol.ts");
  const status = JSON.parse(execFileSync(process.execPath, [BIN, "status", "--json"], { env }).toString());
  const secret = fromB64url(JSON.parse(readFileSync(join(env.AIVI_CONFIG_DIR!, "preview.json"), "utf8")).secret, 32)!;
  const app = templatePhone({ api: fake.url, gateOff: true });
  const phone = new FakePhone({ port: status.port, secret, ready: { templates: { api: fake.url } }, onTemplate: app.handle });
  await phone.connect();
  t.after(() => phone.close());
  await new Promise((res) => setTimeout(res, 100));
  r = await run(env, ["push", file, "--new", "--json"]);
  assert.equal(r.code, 1);
  assert.equal(r.json().error.code, "rendering_disabled");
  assert.equal(app.asked.length, 0);
  assert.equal(fake.templates.size, 0);
});

test("--as aivi: a member works on Aivi's templates, through the token, and says so every time", async (t) => {
  const { fake, file, authed } = await setup(t);

  let r = await run(authed, ["push", file, "--new", "--name", "Sun Arc", "--as", "aivi", "--json"]);
  assert.equal(r.code, 0, r.stdout);
  const id = r.json().template_id as string;
  assert.ok(fake.aivi.has(id));
  assert.equal(fake.templates.size, 0, "nothing of the member's own changed");
  assert.ok(fake.requests.every((q) => q.headers["x-aivi-as"] === "aivi"));
  // A release goes through the phone, acting for Aivi (`as`): the suggestion says --as aivi, no transport.
  assert.equal(r.json().next, `${line("release", file)} --as aivi`);

  // Without a phone: in the app (never the token).
  r = await run(authed, ["release", file, "--as=aivi", "--json"]);
  assert.equal(r.code, 3, r.stdout);
  assert.equal(r.json().error.code, "release_in_app");
  assert.equal(fake.aivi.get(id)!.versions[0]!.number, null);
  // Released in the app, as a member would.
  Object.assign(fake.aivi.get(id)!.versions[0]!, { number: "1.0", released_at: "2026-11-25T10:00:00Z" });

  // The member's own list, and Aivi's: never mixed up.
  r = await run(authed, ["template", "list", "--json"]);
  assert.deepEqual(r.json().templates, []);
  for (const args of [["--owner", "aivi"], ["--owner=aivi"], ["--as", "aivi"]]) {
    r = await run(authed, ["template", "list", ...args, "--json"]);
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(r.json().templates.map((x: { id: string }) => x.id), [id]);
  }
  // Without --as, the file's template is not the member's: refused.
  r = await run(authed, ["release", file, "--json"]);
  assert.notEqual(r.code, 0, r.stdout);

  // Refused: another value, the phone, a command without it, a non-member.
  r = await run(authed, ["push", file, "--as", "someone"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--as takes aivi, not "someone"/);
  r = await run(authed, ["push", file, "--as", "aivii", "--json"]);
  assert.equal(r.code, 2);
  assert.match(r.json().error.message, /--as takes aivi, not "aivii"; did you mean aivi\?/);
  assert.equal(r.json().error.next, "aivi push --help", "a push is never next");
  r = await run(authed, ["push", file, "--as", "aivi", "--via", "phone"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /through your API token/);
  r = await run(authed, ["validate", file, "--as", "aivi"]);
  assert.equal(r.code, 2);
  fake.member = false;
  r = await run(authed, ["template", "list", "--owner", "aivi", "--json"]);
  assert.equal(r.json().error.code, "not_an_aivi_member");
  assert.match(r.json().error.message, /only for Aivi's members/);
});

test("categories and template edit: the slugs, and an author's own details, through the token", async (t) => {
  const { fake, env, file, authed } = await setup(t);

  let r = await run(env, ["categories", "--json"]);
  assert.equal(r.code, 3, "the token is needed");
  assert.equal(r.json().error.code, "not_logged_in");

  r = await run(authed, ["categories", "--json"]);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(r.json().categories[1], { slug: "deliveries", name: "Deliveries & Orders", summary: "Parcels and orders on their way", widgets: 0, activities: 1 });
  r = await run(authed, ["categories"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^SLUG +NAME +WIDGETS +ACTIVITIES/);
  assert.match(r.stdout, /deliveries +Deliveries & Orders +0 +1/);
  assert.match(r.stderr, /aivi template edit <name\|id> --category <SLUG>/);
  fake.rendering = false;
  r = await run(authed, ["categories", "--json"]);
  assert.equal(r.json().error.code, "rendering_disabled");
  fake.rendering = true;

  r = await run(authed, ["push", file, "--new", "--name", "Garden", "--json"]);
  assert.equal(r.code, 0, r.stdout);
  const id = r.json().template_id as string;

  r = await run(authed, ["template", "edit", file, "--category", "deliveries", "--subtitle", "Soil and air", "--json"]);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(r.json(), { status: "ok", template_id: id, name: "Garden", subtitle: "Soil and air", description: null, category: { slug: "deliveries", name: "Deliveries & Orders" } });
  const patch = fake.to("PATCH", `/templates/${id}`).at(-1)!;
  assert.deepEqual(JSON.parse(patch.body.toString("utf8")), { subtitle: "Soil and air", category: "deliveries" });

  r = await run(authed, ["template", "edit", "Garden", "--category", "", "--subtitle", ""]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /no category/);
  assert.deepEqual(JSON.parse(fake.to("PATCH", `/templates/${id}`).at(-1)!.body.toString("utf8")), { subtitle: null, category: null });

  // A slug the server doesn't know, a name instead of a slug, nothing to change.
  r = await run(authed, ["template", "edit", id, "--category", "garden", "--json"]);
  assert.equal(r.code, 2);
  assert.equal(r.json().error.code, "unknown_category");
  assert.equal(r.json().error.next, "aivi categories");
  const patches = fake.to("PATCH", `/templates/${id}`).length;
  r = await run(authed, ["template", "edit", id, "--category", "Deliveries & Orders", "--json"]);
  assert.equal(r.code, 2);
  assert.equal(r.json().error.code, "unknown_category");
  r = await run(authed, ["template", "edit", id]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /give at least one of --name/);
  r = await run(authed, ["template", "edit", id, "--name", " "]);
  assert.equal(r.code, 2);
  assert.equal(fake.to("PATCH", `/templates/${id}`).length, patches, "nothing sent for a refused command line");

  // Through the phone: never; the token only.
  r = await run(authed, ["template", "edit", id, "--name", "x", "--via", "phone"]);
  assert.equal(r.code, 2);
});

test("--as aivi: every suggested command, in text and in --json, says --as aivi", async (t) => {
  const { fake, dir, file, authed } = await setup(t);
  const SCOPED = /(aivi (?:push|release|pull|link|template (?:list|view|edit))\b[^`\n"]*)/g;
  const seen: string[] = [];
  const collect = (r: Run) => {
    for (const text of [r.stdout, r.stderr]) for (const m of text.matchAll(SCOPED)) seen.push(m[1]!);
    try {
      const walk = (v: unknown): void => {
        if (typeof v === "string") { for (const m of v.matchAll(SCOPED)) seen.push(m[1]!); return; }
        if (v && typeof v === "object") for (const x of Object.values(v)) walk(x);
      };
      walk(JSON.parse(r.stdout));
    } catch { /* not JSON */ }
  };
  const both = async (args: string[]) => { collect(await run(authed, [...args, "--as", "aivi"])); collect(await run(authed, [...args, "--as", "aivi", "--json"])); };

  await both(["template", "list"]); // empty: suggests push --new
  await both(["push", file]); // not linked
  await both(["push", file, "--new", "--name", "Ours"]);
  const id = [...fake.aivi.keys()][0]!;
  await both(["template", "view", id]);
  await both(["template", "list"]);
  await both(["release", id, "--dry-run"]);
  await both(["release", file]);
  await both(["release", file]); // already released
  const empty = join(dir, "empty.json");
  writeFileSync(empty, VALID);
  collect(await run(authed, ["push", empty, "--new", "--name", "Empty", "--as", "aivi"]));
  const emptyId = [...fake.aivi.keys()].find((k) => k !== id)!;
  fake.aivi.get(emptyId)!.versions.length = 0;
  await both(["template", "view", emptyId]);
  await both(["release", emptyId]);
  await both(["template", "edit", "nope", "--name", "x"]);
  collect(await run(authed, ["template", "list", "x", "--as", "aivi"]));

  assert.ok(seen.length >= 10, `few suggestions seen: ${seen.join(" | ")}`);
  // A usage synopsis or `--help` pointer documents the command; it isn't a step to run.
  const steps = seen.filter((line) => !line.includes("[") && !line.endsWith("--help"));
  const unscoped = steps.filter((line) => !/(^| )--as[ =]aivi\b/.test(line));
  assert.deepEqual(unscoped, [], "every suggestion acts for Aivi too");
});

// sample pictures --------------------------

test("sample pictures: saved through the phone as URLs, refused by token; release checks the file and its pictures", async (t) => {
  const { fake, dir, env, file, authed } = await setup(t);
  const { PNG } = await import("./fake-phone.ts");
  const { randomBytes, createHash } = await import("node:crypto");
  const picture = Buffer.concat([PNG, randomBytes(400 * 1024)]);
  writeFileSync(join(dir, "cover.png"), picture);
  const WITH = VALID
    .replace(`"temp": {"type": "number"}`, `"temp": {"type": "number"}, "cover": {"type": "string", "format": "uri"}`)
    .replace(`"values": {"temp": 21.5}`, `"values": {"temp": 21.5, "cover": "sample:cover.png"}`);
  writeFileSync(file, WITH);

  // With the token: refused before anything is saved, with what to do instead.
  let r = await run(authed, ["push", file, "--new", "--json"]);
  assert.equal(r.code, 3, r.stdout);
  assert.equal(r.json().error.code, "samples_need_phone");
  assert.match(r.json().error.message, /pictures are saved through the app: pair your phone and run `aivi push \S*card\.json'? --via phone`/);
  r = await run(authed, ["push", file, "--new", "--as", "aivi", "--json"]);
  assert.equal(r.json().error.code, "samples_need_phone");
  assert.equal(fake.to("POST", "/templates").length, 0);

  // A picture that isn't there: said before anything is sent.
  writeFileSync(file, WITH.replace("sample:cover.png", "sample:missing.png"));
  r = await run(authed, ["push", file, "--new", "--json"]);
  assert.equal(r.code, 2, r.stdout);
  assert.match(r.json().error.message, /sample:missing\.png: no file .*missing\.png next to the template/);
  writeFileSync(file, WITH);

  // Through the phone: asked there, the picture sent (paced), uploaded and saved as its URL.
  const { templatePhone } = await import("./fake-template-phone.ts");
  let decide: () => boolean = () => true;
  const app = templatePhone({ api: fake.url, decide: () => decide() });
  const phone = await servePhone(t, env, { ready: { templates: { api: fake.url }, features: ["samples", "as_aivi"] }, onTemplate: app.handle, ackDelayMs: 5 });
  r = await run(env, ["push", file, "--new", "--name", "Cover", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const out = r.json();
  const hash = createHash("sha256").update(picture).digest("hex");
  const url = `https://getaivi.app/t/media/${hash}.webp`;
  assert.deepEqual(out.pictures, { "cover.png": url });
  assert.equal(phone.maxUnacked, 1);
  assert.equal(phone.received.filter((m) => m.type === "sample").length, 2);
  const saved = fake.templates.get(out.template_id)!.versions[0]!;
  assert.ok(saved.source.includes(`"cover": "${url}"`), saved.source);
  assert.ok(!saved.source.includes("sample:"), "the draft holds no reference");
  const source = readFileSync(file);
  const sidecar = JSON.parse(readFileSync(join(dir, ".aivi.json"), "utf8")).templates["card.json"];
  assert.equal(sidecar.hash, saved.hash);
  assert.equal(sidecar.source_hash, createHash("sha256").update(source).digest("hex"));
  assert.notEqual(sidecar.hash, sidecar.source_hash);
  assert.deepEqual(sidecar.pictures, { "cover.png": hash });
  assert.deepEqual(sidecar.media, { "cover.png": url });

  // Release compares the file with what was pushed (not with the saved bytes), and sends the saved hash.
  r = await run(env, ["release", file, "--dry-run", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(phone.received.filter((m) => m.type === "template_release").at(-1)!.hash, saved.hash);
  // A re-exported picture is a change too.
  writeFileSync(join(dir, "cover.png"), Buffer.concat([PNG, randomBytes(10)]));
  r = await run(env, ["release", file, "--json"]);
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json().error.code, "unsaved_changes");
  assert.match(r.json().error.message, /cover\.png \(a picture next to .*card\.json\) changed since it was saved/);

  // The sidecar keeps what was sent: a picture re-exported while the person confirms shows as changed.
  r = await run(env, ["push", file, "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  decide = () => { writeFileSync(join(dir, "cover.png"), Buffer.concat([PNG, randomBytes(20)])); return true; };
  r = await run(env, ["push", file, "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  decide = () => true;
  r = await run(env, ["release", file, "--dry-run", "--json"]);
  assert.equal(r.json().error?.code, "unsaved_changes", r.stdout);

  // For Aivi: through the phone, acting for Aivi on the save, the upload and the release.
  const before = fake.requests.length;
  r = await run(env, ["push", file, "--new", "--name", "Ours", "--as", "aivi", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json().next, `${line("release", file)} --as aivi`);
  assert.ok(fake.aivi.has(r.json().template_id), "Aivi's template");
  assert.ok(fake.requests.slice(before).every((q) => q.headers["x-aivi-as"] === "aivi"), "every call of the save acted for Aivi");
  assert.equal(phone.received.filter((m) => m.type === "template_save").at(-1)!.as, "aivi");
  r = await run(env, ["release", file, "--as", "aivi", "--dry-run", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(phone.received.filter((m) => m.type === "template_release").at(-1)!.as, "aivi");
});

// asset files (feature `assets`) ----------------

test("asset files: refused by token before the API, saved through the phone as media with the assets map; the pulled media form pushes as is", async (t) => {
  const { fake, dir, env, file, authed } = await setup(t);
  const { PNG } = await import("./fake-phone.ts");
  const { randomBytes } = await import("node:crypto");
  const sprite = Buffer.concat([PNG, randomBytes(150 * 1024)]);
  const cover = Buffer.concat([PNG, randomBytes(2000)]);
  writeFileSync(join(dir, "cat.png"), sprite);
  writeFileSync(join(dir, "cover.png"), cover);
  // `cover.png` is a sample picture and an asset: one entry, uploaded once in each form.
  const WITH = VALID
    .replace(`"temp": {"type": "number"}`, `"temp": {"type": "number"}, "cover": {"type": "string", "format": "uri"}`)
    .replace(`"values": {"temp": 21.5}`, `"values": {"temp": 21.5, "cover": "sample:cover.png", "art": {"file": "cat.png"}}`)
    .replace(`"families": ["system_small"],`, `"families": ["system_small"],\n  "assets": {"cat": {"file": "cat.png"}, "cover_art": {"file" : "cover.png"}},`);
  writeFileSync(file, WITH);

  // With the token: refused here, before any call, with what to do instead.
  let r = await run(authed, ["push", file, "--new", "--json"]);
  assert.equal(r.code, 3, r.stdout);
  assert.equal(r.json().error.code, "samples_need_phone");
  assert.match(r.json().error.message, /names asset files \(assets with "file"\): pictures are saved through the app: pair your phone and run `aivi push \S*card\.json'? --via phone`/);
  const assetsOnly = WITH.replace(`, "cover": "sample:cover.png"`, "");
  writeFileSync(file, assetsOnly);
  r = await run(authed, ["push", file, "--new", "--via", "token", "--json"]);
  assert.equal(r.json().error.code, "samples_need_phone");
  // A `file` that is no file name: still the phone's (whose checker says what is wrong), never the token's.
  writeFileSync(file, assetsOnly.replace(`{"file": "cat.png"}, "cover_art": {"file" : "cover.png"}`, `{"file": "../cat.jpg"}`));
  r = await run(authed, ["push", file, "--new", "--json"]);
  assert.equal(r.json().error?.code, "samples_need_phone", r.stdout);
  assert.equal(fake.requests.filter((q) => q.path.startsWith("/templates")).length, 0, "the API was never called");

  // An Aivi on the phone from before assets: refused, nothing sent.
  writeFileSync(file, WITH);
  const { templatePhone } = await import("./fake-template-phone.ts");
  const app = templatePhone({ api: fake.url });
  const old = await servePhone(t, env, { ready: { templates: { api: fake.url }, features: ["samples"] }, onTemplate: app.handle });
  r = await run(env, ["push", file, "--new", "--json"]);
  assert.equal(r.code, 3, r.stdout);
  assert.equal(r.json().error.code, "unsupported");
  assert.match(r.json().error.message, /update Aivi on your phone to preview a template's pictures/);
  assert.equal(old.received.filter((m) => m.type === "template_save").length, 0);
  old.close();
  await run(env, ["stop"]);

  // Through the phone: the files go in one map, the phone uploads them as assets and saves `media`.
  const phone = await servePhone(t, env, { ready: { templates: { api: fake.url }, features: ["samples", "assets"] }, onTemplate: app.handle });
  r = await run(env, ["push", file, "--new", "--name", "Cat", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const out = r.json();
  const save = phone.received.filter((m) => m.type === "template_save").at(-1)!;
  assert.deepEqual(Object.keys(save.samples as object).sort(), ["cat.png", "cover.png"]);
  assert.deepEqual(Object.keys(out.assets).sort(), ["cat", "cover_art"]);
  assert.match(out.assets.cat, /^https:\/\/getaivi\.app\/t\/media\/[0-9a-f]{64}\.webp$/);
  assert.notEqual(out.assets.cover_art, out.pictures["cover.png"], "the asset form stores other bytes than the sample form");
  // Over 128 KiB: warned about, and still sent.
  assert.deepEqual(out.large_assets.map((l: { file: string }) => l.file), ["cat.png"]);
  assert.equal(fake.to("POST", "/templates/media").length, 3, "two assets and one sample picture uploaded");
  const saved = fake.templates.get(out.template_id)!.versions[0]!;
  assert.ok(saved.source.includes(`"cat": {"media": "${out.assets.cat}"}`), saved.source);
  assert.ok(saved.source.includes(`"cover_art": {"media" : "${out.assets.cover_art}"}`), "the bytes between key and value are kept");
  assert.ok(!saved.source.includes(`{"file": "cover.png"}`) && !saved.source.includes(`"cat": {"file"`));
  assert.ok(saved.source.includes(`"art": {"file": "cat.png"}`), "a \"file\" outside root assets is kept");
  const sidecar = JSON.parse(readFileSync(join(dir, ".aivi.json"), "utf8")).templates["card.json"];
  assert.deepEqual(Object.keys(sidecar.pictures).sort(), ["cat.png", "cover.png"], "a release checks the asset files too");

  // The human lines.
  r = await run(env, ["push", file]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /  asset cat saved as https:\/\/getaivi\.app\/t\/media\/[0-9a-f]{64}\.webp/);
  assert.match(r.stderr, /warning: asset cat: cat\.png is 151 KiB; .*may be refused when you save \(media_invalid\)/);

  // A changed sprite is an unsaved change for release.
  writeFileSync(join(dir, "cat.png"), Buffer.concat([PNG, randomBytes(100)]));
  r = await run(env, ["release", file, "--json"]);
  assert.equal(r.json().error?.code, "unsaved_changes", r.stdout);
  assert.match(r.json().error.message, /cat\.png \(a picture next to .*card\.json\) changed since it was saved/);

  // Pulled, the version holds `media`: it pushes as it is, with the token too.
  r = await run(authed, ["pull", file, "--force", "--via", "token", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.ok(readFileSync(file, "utf8").includes(`"cat": {"media": `));
  r = await run(authed, ["push", file, "--via", "token", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json().via, "token");
});

test("validate warns about an asset file over 128 KiB, beside the report", async (t) => {
  const { dir, file, authed } = await setup(t);
  const { PNG } = await import("./fake-phone.ts");
  writeFileSync(join(dir, "big.png"), Buffer.concat([PNG, Buffer.alloc(200 * 1024)]));
  writeFileSync(join(dir, "small.png"), PNG);
  writeFileSync(file, VALID.replace(`"families": ["system_small"],`, `"families": ["system_small"], "assets": {"big": {"file": "big.png"}, "small": {"file": "small.png"}},`));
  let r = await run(authed, ["validate", file, "--json"]);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(r.json().large_assets.map((l: { assets: string[]; bytes: number }) => [l.assets, l.bytes]), [[["big"], 200 * 1024 + PNG.length]]);
  r = await run(authed, ["validate", file]);
  assert.match(r.stdout, /\n  warning: asset big: big\.png is 201 KiB; Aivi stores an asset losslessly in at most 128 KiB/);
  writeFileSync(join(dir, "big.png"), PNG);
  r = await run(authed, ["validate", file, "--json"]);
  assert.equal(r.json().large_assets, undefined);
});

test("--as aivi through a phone that can't act for Aivi: refused here, never sent", async (t) => {
  const { fake, env, file } = await setup(t);
  const { templatePhone } = await import("./fake-template-phone.ts");
  const app = templatePhone({ api: fake.url });
  const phone = await servePhone(t, env, { ready: { templates: { api: fake.url } }, onTemplate: app.handle });
  const r = await run(env, ["release", file, "--as", "aivi", "--json"]);
  // Not linked yet: the file is checked first. Name a template id instead.
  assert.notEqual(r.code, 0);
  const byId = await run(env, ["release", "7be8a876-ffd4-4385-9949-949e222767cd", "--as", "aivi", "--json"]);
  assert.equal(byId.code, 3, byId.stdout);
  assert.equal(byId.json().error.code, "phone_update_required");
  assert.match(byId.json().error.message, /can't act for Aivi/);
  // Checked by this command, before anything reaches the server or the phone (an older server would drop `as`).
  assert.equal(phone.received.filter((m) => m.type.startsWith("template_")).length, 0);
});

test("release: never with the token; without a phone, in the app", async (t) => {
  const { file, authed, env } = await setup(t);
  let r = await run(authed, ["push", file, "--new", "--json"]);
  assert.equal(r.code, 0, r.stdout);
  for (const [who, args] of [[authed, []], [authed, ["--via", "token"]], [authed, ["--dry-run"]], [env, []]] as const) {
    r = await run(who, ["release", file, ...args, "--json"]);
    assert.equal(r.code, 3, r.stdout);
    assert.equal(r.json().error.code, "release_in_app");
    assert.equal(r.json().error.message, "Release in the Aivi app (Templates, your template, Release), or pair your phone and run this again.");
  }
  r = await run(authed, ["release", file]);
  assert.match(r.stderr, /Release in the Aivi app/);
});

test("validate says when the checker that answered is from before a scenario's system", async () => {
  const { systemTooNew } = await import("../src/templates.ts");
  const old = [{ code: "field.unknown", pointer: "/scenarios/Stale/system", message: "unknown field 'system'" }];
  assert.match(systemTooNew(old, "phone")!, /newer than the phone's Aivi.*update Aivi on the phone/);
  assert.match(systemTooNew(old, "token")!, /checker on Aivi's servers/);
  assert.equal(systemTooNew([{ code: "field.unknown", pointer: "/scenarios/Stale/system/stale" }], "phone"), undefined, "a wrong member is the author's");
  assert.equal(systemTooNew([{ code: "field.range", pointer: "/scenarios/Stale/system" }], "phone"), undefined);
  assert.equal(systemTooNew(undefined, "token"), undefined);
});
