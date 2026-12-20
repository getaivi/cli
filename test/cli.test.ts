// The commands as separate processes: `aivi serve` in the background, a fake
// phone in this process, `render`, `dev`, `status` and `stop`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, existsSync, statSync, realpathSync, symlinkSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { FakePhone, PNG, defaultAnswer, evalAnswer, type Draft } from "./fake-phone.ts";
import { fromB64url, mlKem768 } from "../src/protocol.ts";
import { decodeLightInk, parseText } from "./qr-decode.ts";
import { budgetLine, evalTarget, headlinePhone, needs, phoneLines, unsupported } from "../src/cli.ts";
import { appName, infoText, phoneAivi, phoneWithApp, timeLeft, withoutAsking } from "../src/phone.ts";
import type { PhoneInfo } from "../src/server.ts";
import { WIDGET_FAMILIES, undeclaredFamilies } from "../src/templates.ts";
import { quoteArg } from "../src/commands.ts";
import type { Message } from "../src/protocol.ts";

const BIN = fileURLToPath(new URL("../bin/aivi.js", import.meta.url));

function run(env: NodeJS.ProcessEnv, args: string[], cwd?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], { env, ...(cwd ? { cwd } : {}) }, (error, stdout, stderr) =>
      resolve({ code: error ? (typeof error.code === "number" ? error.code : 99) : 0, stdout, stderr }));
  });
}

/**
 * `run`, also timing the wait itself: from the "waiting" event on stderr
 * to the exit. That leaves out starting Node, which on a busy Windows
 * runner alone can take seconds.
 */
function runWaiting(env: NodeJS.ProcessEnv, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string; waitedMs: number }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { env });
    let stdout = "", stderr = "", since = NaN;
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => {
      stderr += c;
      if (Number.isNaN(since) && stderr.includes('"event":"waiting"')) since = Date.now();
    });
    child.on("close", (code) => resolve({ code, stdout, stderr, waitedMs: Date.now() - since }));
  });
}

/** Resolves once `child` has printed `text` on stderr. */
const saidOnStderr = (child: ChildProcess, text: string) => new Promise<void>((resolve) => {
  let seen = "";
  child.stderr!.on("data", (c) => { seen += c; if (seen.includes(text)) resolve(); });
});

/** Lines a child prints on stdout, as a queue to await. */
function lines(child: ChildProcess) {
  const queue: string[] = [];
  const waiters: ((l: string) => void)[] = [];
  createInterface({ input: child.stdout! }).on("line", (l) => (waiters.length ? waiters.shift()!(l) : queue.push(l)));
  return () => new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no line in time")), 10_000);
    const take = (l: string) => { clearTimeout(timer); resolve(JSON.parse(l)); };
    if (queue.length) take(queue.shift()!); else waiters.push(take);
  });
}

// POSIX file modes, symlinks, control characters in file names and
// signals have no Windows equivalent; those checks run on macOS and Linux.
const posix = process.platform !== "win32";
/** A process stopped by a signal exits with this code; Windows has no signals and kills it instead. */
const signalled = async (child: ChildProcess, code: number) => {
  const actual = await exited(child);
  if (posix) assert.equal(actual, code);
};

const exited = (child: ChildProcess) => new Promise<number | null>((r) => (child.exitCode !== null ? r(child.exitCode) : child.on("exit", (c) => r(c))));

test("serve, render, dev, status, stop", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-cli-")));
  const env = { ...process.env, AIVI_CONFIG_DIR: join(dir, "config") };
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const template = join(dir, "card.json");
  const values = join(dir, "values.json");
  writeFileSync(template, JSON.stringify({ body: { text: "$title" } }));
  writeFileSync(values, JSON.stringify({ title: "Hello" }));

  // Nothing running yet.
  let r = await run(env, ["render", template, "--json"]);
  assert.equal(r.code, 3);
  assert.equal(JSON.parse(r.stdout).error.code, "no_server");

  const serve = spawn(process.execPath, [BIN, "serve", "--json", "--no-bonjour", "--no-qr", "--bind", "127.0.0.1", "--host", "127.0.0.1"], { env });
  t.after(() => serve.kill());
  const next = lines(serve);
  const listening = await next();
  assert.equal(listening.event, "listening");
  assert.match(String(listening.url), /^aivi-preview:\/\/127\.0\.0\.1:\d+\?v=1&name=.+#[A-Za-z0-9_-]{43}$/);
  const configFile = join(dir, "config", "preview.json");
  if (posix) assert.equal(statSync(configFile).mode & 0o777, 0o600);
  const saved = JSON.parse(readFileSync(configFile, "utf8"));
  assert.equal(saved.port, listening.port);

  // A second server refuses to start.
  r = await run(env, ["serve", "--json", "--no-bonjour"]);
  assert.equal(r.code, 6);
  assert.equal(JSON.parse(r.stdout).error.code, "busy");

  // No phone yet: render fails fast.
  r = await run(env, ["render", template, "--values", values, "--json"]);
  assert.equal(r.code, 3);
  assert.equal(JSON.parse(r.stdout).error.code, "no_phone");

  // Ctrl-C on a dev loop that waits for a phone cancels it down to the server: the draft never reaches a phone.
  const waiting = spawn(process.execPath, [BIN, "dev", template, "--json"], { env });
  // Long enough for it to start (type stripping every module) and send the draft.
  await new Promise((res) => setTimeout(res, 1500));
  const interrupted = Date.now();
  waiting.kill("SIGINT");
  await signalled(waiting, 0);
  assert.ok(Date.now() - interrupted < 3000);

  const NAME = "Evil\x1b]52;c;aGk=\x07Phone\u202e";
  const phone = new FakePhone({
    port: Number(listening.port), secret: fromB64url(saved.secret, 32)!, device: { name: NAME, model: "iPhone13,3" },
    answer: async (d, p) => {
      if ((d.template as { slow?: boolean }).slow) await new Promise((res) => setTimeout(res, 150));
      defaultAnswer(d, p);
    },
  });
  await phone.connect();
  t.after(() => phone.close());
  assert.equal((await next()).event, "phone_connected");
  await new Promise((res) => setTimeout(res, 200));
  assert.equal(phone.received.filter((m) => m.type === "draft").length, 0, "the cancelled draft was dropped");

  r = await run(env, ["status", "--json"]);
  assert.equal(r.code, 0);
  assert.equal(JSON.parse(r.stdout).status, "ok");
  assert.equal(JSON.parse(r.stdout).phone.device.name, NAME); // JSON keeps the raw value
  assert.equal(JSON.parse(r.stdout).login, null, "not logged in, and nothing asked of the network");
  r = await run(env, ["status"]);
  assert.ok(!/[\x00-\x08\x0b-\x1f\x7f\u202e]/.test(r.stdout), "no control characters reach the terminal");
  assert.match(r.stdout, /login: none/);
  assert.match(r.stdout, /Evil\\u001b\]52;c;aGk=\\u0007Phone\\u202e/);
  r = await run({ ...env, AIVI_TOKEN: "aivi_" + "x".repeat(40) }, ["status", "--json"]);
  assert.equal(JSON.parse(r.stdout).login.token, "AIVI_TOKEN");

  // The default timeout is 15 seconds, so a phone that takes 150 ms is fine.
  const slow = join(dir, "slow.json");
  writeFileSync(slow, JSON.stringify({ slow: true }));
  r = await run(env, ["render", slow, "--json"]);
  assert.equal(r.code, 0, r.stdout);

  // --at: a typo is a usage error; a phone whose Aivi can't draw at another time says so.
  r = await run(env, ["render", template, "--at", "tomorrow", "--json"]);
  assert.equal(r.code, 2);
  assert.match(JSON.parse(r.stdout).error.message, /--at takes/);
  r = await run(env, ["render", template, "--at", "-30m", "--json"]);
  assert.equal(r.code, 3, r.stdout); // a negative offset is a value: it gets as far as the phone
  assert.equal(JSON.parse(r.stdout).error.code, "unsupported");
  r = await run(env, ["render", template, "--at", "+2h", "--json"]);
  assert.equal(r.code, 3);
  assert.equal(JSON.parse(r.stdout).error.code, "unsupported");
  assert.match(JSON.parse(r.stdout).error.message, /update Aivi/);

  // --locale and --hour-cycle: checked here; a phone whose Aivi draws only in its own says so.
  r = await run(env, ["render", template, "--locale", "German", "--json"]);
  assert.equal(r.code, 2);
  assert.match(JSON.parse(r.stdout).error.message, /--locale takes a language tag/);
  r = await run(env, ["render", template, "--hour-cycle", "24", "--json"]);
  assert.equal(r.code, 2);
  assert.match(JSON.parse(r.stdout).error.message, /--hour-cycle takes h12 or h23/);
  r = await run(env, ["render", template, "--locale", "de-DE", "--hour-cycle", "h12", "--json"]);
  assert.equal(r.code, 3, r.stdout);
  assert.equal(JSON.parse(r.stdout).error.code, "unsupported");
  assert.match(JSON.parse(r.stdout).error.message, /another locale or hour cycle/);

  const png = join(dir, "out", "small.png");
  // A symlink planted at the destination is replaced, not written through.
  mkdirSync(join(dir, "out"));
  const victim = join(dir, "victim.txt");
  writeFileSync(victim, "keep me");
  if (posix) symlinkSync(victim, png);
  const started = Date.now();
  r = await run(env, ["render", template, "--values", values, "--family", "systemSmall", "--mode", "dark", "--png", png, "--json"]);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(Date.now() - started < 3000);
  const out = JSON.parse(r.stdout);
  assert.equal(out.status, "ok");
  assert.deepEqual(out.report.echo, { body: { text: "$title" } });
  assert.deepEqual(out.images, [{ family: "systemSmall", mode: "dark", scale: 3, path: png, camera_gap: null, camera_gap_unavailable: "not a picture of the whole Dynamic Island" }]);
  assert.deepEqual(readFileSync(png), PNG);
  assert.equal(readFileSync(victim, "utf8"), "keep me");
  assert.equal(lstatSync(png).isSymbolicLink(), false);

  // Several images into a folder.
  r = await run(env, ["render", template, "--family", "systemSmall,systemMedium", "--mode", "light", "--mode", "dark", "--png", join(dir, "shots"), "--json"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).images.length, 4);
  assert.ok(existsSync(join(dir, "shots", "card--systemMedium--dark.png")));

  // A Live Activity's regions are families like any other: one image each,
  // named after the region.
  const regions = ["lock_screen", "compact_leading", "compact_trailing", "minimal", "expanded_leading", "expanded_trailing", "expanded_bottom"];
  r = await run(env, ["render", template, "--family", regions.join(","), "--mode", "dark", "--png", join(dir, "activity"), "--json"]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).images.map((i: { family: string }) => i.family), regions);
  assert.ok(existsSync(join(dir, "activity", "card--compact_leading--dark.png")));

  // Repeated pairs are merged: one image, accepted by the server.
  r = await run(env, ["render", template, "--family", "systemSmall", "--family", "systemSmall", "--mode", "dark,dark", "--png", join(dir, "dup"), "--json"]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(JSON.parse(r.stdout).images.length, 1);

  // An output folder under a directory any user can change is refused.
  if (posix) {
    mkdirSync(join(dir, "shared", "out"), { recursive: true });
    chmodSync(join(dir, "shared"), 0o777);
    r = await run(env, ["render", template, "--family", "systemSmall", "--png", join(dir, "shared", "out"), "--json"]);
    assert.equal(r.code, 2, r.stdout);
    assert.match(JSON.parse(r.stdout).error.message, /writable by every user/);
    chmodSync(join(dir, "shared"), 0o755);
  }

  // File names are escaped in human output too (Windows file names can't hold control characters).
  if (posix) {
  const weird = join(dir, "card\x1b]0;owned\x07.json");
  writeFileSync(weird, "{}");
  const banner = spawn(process.execPath, [BIN, "dev", weird], { env });
  let bannerErr = "";
  banner.stderr.on("data", (c) => (bannerErr += c));
  banner.stdout.on("data", (c) => (bannerErr += c));
  await new Promise((res) => setTimeout(res, 800));
  banner.kill("SIGINT");
  await exited(banner);
  assert.match(bannerErr, /card\\u001b\]0;owned\\u0007\.json/);
  assert.ok(!bannerErr.includes("\x1b"), "no raw escape reaches the terminal");
  }

  // Usage and input errors: exit 2, JSON on stdout.
  for (const args of [["render", "--json"], ["render", template, "--mode", "dark", "--json"], ["render", join(dir, "missing.json"), "--json"], ["render", template, "--bogus", "--json"]]) {
    r = await run(env, args);
    assert.equal(r.code, 2, args.join(" "));
    assert.equal(JSON.parse(r.stdout).status, "error");
  }

  // Human output.
  r = await run(env, ["render", template]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /^card\.json: ok, \d+ ms on Evil\\u001b/);

  // dev: one render at start, one per save, also for saves that replace the file.
  const watch = spawn(process.execPath, [BIN, "dev", template, "--values", values, "--json"], { env });
  const watched = lines(watch);
  assert.equal((await watched()).status, "ok");
  await new Promise((res) => setTimeout(res, 400)); // let the folder watch settle
  writeFileSync(join(dir, "card.tmp"), JSON.stringify({ body: { text: "v2" } }));
  renameSync(join(dir, "card.tmp"), template);
  const second = await watched();
  assert.equal(second.status, "ok");
  assert.deepEqual((second.report as { echo: unknown }).echo, { body: { text: "v2" } });
  writeFileSync(template, "{ not json");
  // As render says it: `usage`, placed in the file. Nothing to run: the next save draws again.
  const broken = await watched();
  assert.equal(broken.status, "error");
  assert.equal((broken.error as { code: string }).code, "usage");
  assert.match((broken.error as { message: string }).message, /card\.json:1:3 is not valid JSON/);
  // The phone drops mid-draft: the draft goes again when a phone is back.
  const secret = fromB64url(saved.secret, 32)!;
  const vanishing = new FakePhone({ port: Number(listening.port), secret, answer: (_d, p) => p.close() });
  await vanishing.connect();
  writeFileSync(template, JSON.stringify({ body: { text: "v3" } }));
  const dropped = await watched();
  assert.equal((dropped.error as { code: string }).code, "disconnected");
  const back = new FakePhone({ port: Number(listening.port), secret });
  await back.connect();
  t.after(() => back.close());
  const resent = await watched();
  assert.equal(resent.status, "ok");
  assert.deepEqual((resent.report as { echo: unknown }).echo, { body: { text: "v3" } });
  watch.kill("SIGINT");
  await signalled(watch, 0);

  r = await run(env, ["stop", "--json"]);
  assert.equal(r.code, 0);
  // Every --json success says so in `status`, like every other command.
  assert.deepEqual(JSON.parse(r.stdout), { status: "ok", stopped: true });
  assert.equal(await exited(serve), 0);
  r = await run(env, ["status", "--json"]);
  assert.equal(r.code, 3);
  // Stopping what is not running is done already: exit 0, and no `next` that would start one.
  r = await run(env, ["stop", "--json"]);
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.stdout), { status: "ok", stopped: false });

  // The pairing survives a restart: same secret, same port when free.
  const again = spawn(process.execPath, [BIN, "serve", "--json", "--no-bonjour", "--no-qr", "--bind", "127.0.0.1", "--host", "127.0.0.1"], { env });
  t.after(() => again.kill());
  const relisten = await lines(again)();
  assert.equal(relisten.url, listening.url);
  assert.equal((await run(env, ["stop", "--json"])).code, 0);
  assert.equal(await exited(again), 0);
});

test("render: findings placed in the template or the values by line and column; --png and --mode without --family draw what the template declares", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-cli-")));
  const env = { ...process.env, AIVI_CONFIG_DIR: join(dir, "config") };
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const template = join(dir, "card.json");
  const values = join(dir, "card.values.json");
  writeFileSync(template, `{
  "families": ["system_small"],
  "activity": {"regions": {"lock_screen": {"type": "text", "text": "a"}, "minimal": {"type": "text", "text": "b"}}},
  "body": {"type": "text", "text": "=formt(1)"}
}
`);
  writeFileSync(values, `{\n  "title": 42\n}\n`);
  const serve = spawn(process.execPath, [BIN, "serve", "--json", "--no-bonjour", "--no-qr", "--bind", "127.0.0.1", "--host", "127.0.0.1"], { env });
  t.after(() => serve.kill());
  const next = lines(serve);
  const listening = await next();
  const saved = JSON.parse(readFileSync(join(dir, "config", "preview.json"), "utf8"));
  const drafts: { renders: unknown[]; values: unknown }[] = [];
  const phone = new FakePhone({
    port: Number(listening.port), secret: fromB64url(saved.secret, 32)!,
    answer: (d, p) => {
      drafts.push(d);
      // As the app answers values that are not an object: at path "", about the values.
      if (d.values === null) return p.send({ type: "report", id: d.id, ok: false, report: { errors: [{ code: "values.not_object", path: "", message: "the values must be a JSON object" }], warnings: [] } });
      if (d.renders.some((r) => r.image)) return defaultAnswer(d, p);
      p.send({ type: "report", id: d.id, ok: false, report: {
        errors: [{ code: "expr.unknown_function", path: "/body/text", offset: 1, message: "unknown function 'formt'", suggestion: "format" }, { code: "value.type", path: "/values/title", message: "not a string" }],
        warnings: [{ code: "render.no_label", path: "", message: "no label", family: "system_small", mode: "light" }],
      } });
    },
  });
  await phone.connect();
  t.after(() => phone.close());

  let r = await run(env, ["render", template, "--values", values, "--json"]);
  assert.equal(r.code, 1);
  const report = JSON.parse(r.stdout).report;
  assert.deepEqual(report.errors.map((e: Record<string, unknown>) => [e.file, e.line, e.column]), [[template, 4, 38], [values, 2, 3]]);
  assert.deepEqual([report.warnings[0].file, report.warnings[0].line], [template, 1]);
  assert.equal(report.errors[0].pointer, "/body/text", "named as validate names it");
  // The sizes it leaves out, which people can't add it in.
  assert.equal(JSON.parse(r.stdout).undeclared.length, 8);
  r = await run(env, ["render", template, "--values", values]);
  assert.match(r.stdout, /^card\.json: refused, 2 errors, 1 warning, \d+ ms/);
  assert.match(r.stdout, /\n {2}note: not declared: system_medium, .*accessory_corner\. People can add the widget only in the sizes it declares/);
  assert.match(r.stderr, /card\.json:4:38: error: unknown function 'formt' \(expr\.unknown_function, at \/body\/text\)\n {4}.*"=formt\(1\)"\}\n {4} +\^\n {4}did you mean: format/);
  assert.match(r.stderr, /card\.values\.json:2:3: error: not a string \(value\.type, at \/values\/title\)/);
  assert.match(r.stderr, /no label \[system_small light\]/);

  // --png alone: every declared family and region; the Dynamic Island's only in dark.
  r = await run(env, ["render", template, "--png", join(dir, "shots"), "--json"]);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(drafts.at(-1)!.renders, [
    { family: "system_small", mode: "light", image: true }, { family: "lock_screen", mode: "light", image: true }, { family: "minimal", mode: "dark", image: true },
  ]);
  r = await run(env, ["render", template, "--mode", "light,dark", "--png", join(dir, "shots"), "--json"]);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(drafts.at(-1)!.renders.map((x) => `${(x as { family: string }).family}/${(x as { mode: string }).mode}`), ["system_small/light", "system_small/dark", "lock_screen/light", "lock_screen/dark", "minimal/dark"]);
  // An absolute --png: each picture's real path.
  assert.deepEqual(JSON.parse(r.stdout).images.map((i: { path: string }) => i.path).slice(0, 2), [join(dir, "shots", "card--system_small--light.png"), join(dir, "shots", "card--system_small--dark.png")]);
  // A relative one: the folder as typed and the file's name, which opens from where aivi ran.
  for (const [typed, first] of [["shots", join("shots", "card--system_small--light.png")], ["./shots/", "./shots/card--system_small--light.png"], [".", `.${sep}card--system_small--light.png`]]) {
    r = await run(env, ["render", "card.json", "--values", "card.values.json", "--family", "system_small", "--png", typed!, "--json"], dir);
    assert.equal(r.code, 0, r.stdout);
    const path = JSON.parse(r.stdout).images[0].path;
    assert.equal(path, first, typed);
    assert.deepEqual(readFileSync(join(dir, path)), PNG);
    r = await run(env, ["render", "card.json", "--values", "card.values.json", "--family", "system_small", "--png", typed!], dir);
    assert.ok(r.stdout.includes(first!), r.stdout);
  }

  // A values file holding null is sent as null (only no file at all means {}), and the
  // finding about it is placed in that file, not in the template.
  const nothing = join(dir, "null.values.json");
  writeFileSync(nothing, "null\n");
  r = await run(env, ["render", template, "--values", nothing, "--json"]);
  assert.equal(r.code, 1);
  assert.equal(drafts.at(-1)!.values, null);
  assert.deepEqual(JSON.parse(r.stdout).report.errors.map((e: Record<string, unknown>) => [e.file, e.line, e.column]), [[nothing, 1, 1]]);

  // A template that is not JSON says where.
  writeFileSync(template, `{\n  "families": ["system_small"],\n}\n`);
  r = await run(env, ["render", template, "--json"]);
  assert.equal(r.code, 2);
  assert.match(JSON.parse(r.stdout).error.message, /card\.json:3:1 is not valid JSON/);
});

test("render --family all: the whole Island's pictures with the camera's place; an older Aivi draws the rest, with one note", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-cli-")));
  const env = { ...process.env, AIVI_CONFIG_DIR: join(dir, "config") };
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const template = join(dir, "card.json");
  const text = (t: string) => ({ type: "text", text: t });
  writeFileSync(template, JSON.stringify({
    activity: { regions: { lock_screen: text("a"), compact_leading: text("b"), compact_trailing: text("c"), minimal: text("d"), expanded_leading: text("e"), expanded_center: text("f") } },
    scenarios: { A: { values: {} } },
  }));
  const serve = spawn(process.execPath, [BIN, "serve", "--json", "--no-bonjour", "--no-qr", "--bind", "127.0.0.1", "--host", "127.0.0.1"], { env });
  t.after(() => serve.kill());
  const listening = await lines(serve)();
  const secret = fromB64url(JSON.parse(readFileSync(join(dir, "config", "preview.json"), "utf8")).secret, 32)!;
  const drafts: Draft[] = [];
  const answer = (d: Draft, p: FakePhone) => { drafts.push(d); defaultAnswer(d, p); };
  const phone = new FakePhone({ port: Number(listening.port), secret, ready: { features: ["at", "default_at", "limited_island", "whole_island"] }, answer });
  await phone.connect();

  const shots = join(dir, "shots");
  let r = await run(env, ["render", template, "--family", "all", "--png", shots, "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const pictures = drafts.at(-1)!.renders.filter((x) => x.family.startsWith("island_"));
  assert.deepEqual(pictures, [{ family: "island_expanded", mode: "dark", image: true }, { family: "island_compact", mode: "dark", image: true }]);
  const out = JSON.parse(r.stdout);
  const expanded = out.images.find((i: { family: string }) => i.family === "island_expanded");
  assert.equal(expanded.path, join(shots, "card--island_expanded--dark.png"), "named as every other family");
  assert.deepEqual(expanded.camera, { x: 139.67, y: 0, width: 94.67, height: 36.67 });
  assert.ok(existsSync(expanded.path));
  assert.equal(out.images.find((i: { family: string }) => i.family === "lock_screen").camera, undefined);
  assert.equal(out.leftOut, undefined);
  r = await run(env, ["render", template, "--family", "island_expanded", "--png", shots]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /wrote .*card--island_expanded--light\.png \(camera at x 139\.67, y 0, 94\.67 x 36\.67 pt\)/);
  phone.close();
  await phone.waitClosed();

  // An Aivi from before them: named, refused with what to do; implied, left out with one note.
  const old = new FakePhone({ port: Number(listening.port), secret, ready: { features: ["at", "default_at", "limited_island"] }, answer });
  await old.connect();
  t.after(() => old.close());
  r = await run(env, ["render", template, "--family", "island_expanded", "--png", shots, "--json"]);
  assert.equal(r.code, 3);
  assert.equal(JSON.parse(r.stdout).error.code, "unsupported");
  // Each says which Aivi the phone runs (the fake phone's ready says 2.5.0, build 1).
  assert.match(JSON.parse(r.stdout).error.message, /^the connected phone runs Aivi 2\.5\.0 \(1\), which can't draw the whole Dynamic Island .*update Aivi on it/);
  r = await run(env, ["render", template, "--family", "all", "--png", shots, "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(drafts.at(-1)!.renders.some((x) => x.family.startsWith("island_")), false);
  assert.deepEqual(JSON.parse(r.stdout).leftOut.families, ["island_expanded", "island_compact"]);
  r = await run(env, ["render", template, "--png", shots]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.stdout.match(/note: left out /g)?.length, 1);
  assert.match(r.stdout, /note: left out island_expanded, island_compact: the phone runs Aivi 2\.5\.0 \(1\), which can't draw the whole Dynamic Island yet; update Aivi on the phone to draw them/);
});

test("$env.interactive as the surface; --no-interactive sent only to an Aivi that honours it; camera_gap and its warning", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-cli-")));
  const env = { ...process.env, AIVI_CONFIG_DIR: join(dir, "config") };
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const template = join(dir, "inbox.json");
  const text = (t: string) => ({ type: "text", text: t });
  writeFileSync(template, JSON.stringify({
    activity: { regions: { lock_screen: { type: "button", label: "Ack", action: { id: "ack" } }, compact_leading: text("b"), compact_trailing: text("c"), minimal: text("d"), expanded_leading: text("e"), expanded_center: text("f") } },
    scenarios: { A: { values: {} } },
  }));
  const serve = spawn(process.execPath, [BIN, "serve", "--json", "--no-bonjour", "--no-qr", "--bind", "127.0.0.1", "--host", "127.0.0.1"], { env });
  t.after(() => serve.kill());
  const listening = await lines(serve)();
  const secret = fromB64url(JSON.parse(readFileSync(join(dir, "config", "preview.json"), "utf8")).secret, 32)!;
  const drafts: Draft[] = [];
  const evals: Message[] = [];
  // A current Aivi: each render with the interactive it was drawn with, and the gap to the camera.
  const answer = (d: Draft, p: FakePhone) => {
    drafts.push(d);
    const live = (d as unknown as { interactive?: boolean }).interactive !== false;
    const images = d.renders.filter((r) => r.image);
    for (const r of images) {
      const camera = r.family === "island_expanded" ? { x: 139.67, y: 0, width: 94.67, height: 36.67 } : undefined;
      p.send({ type: "image", id: d.id, family: r.family, mode: r.mode, scale: 3, format: "png", data: PNG.toString("base64"), ...(camera ? { camera, camera_gap: 2.5 } : {}) });
    }
    const renders = d.renders.map((r) => ({ family: r.family, mode: r.mode, outcome: "body", interactive: live && r.family === "lock_screen" }));
    p.send({ type: "report", id: d.id, ok: true, report: { warnings: [], renders }, images: images.length });
  };
  const features = ["at", "default_at", "limited_island", "whole_island", "eval", "interactive", "camera_gap"];
  const phone = new FakePhone({ port: Number(listening.port), secret, ready: { features }, answer, onEval: (m, p) => { evals.push(m); evalAnswer(m, p); } });
  await phone.connect();
  const shots = join(dir, "shots");

  let r = await run(env, ["render", template, "--family", "lock_screen,island_expanded", "--png", shots, "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal("interactive" in drafts.at(-1)!, false, "the default is the surface's: nothing sent");
  let out = JSON.parse(r.stdout);
  assert.deepEqual(out.report.renders.map((x: Record<string, unknown>) => [x.family, x.interactive]), [["lock_screen", true], ["island_expanded", false]]);
  assert.equal(out.report.notes, undefined);
  const island = out.images.find((i: { family: string }) => i.family === "island_expanded");
  assert.equal(island.camera_gap, 2.5);
  assert.equal(island.camera_gap_unavailable, undefined);
  const lock = out.images.find((i: { family: string }) => i.family === "lock_screen");
  assert.deepEqual([lock.camera_gap, lock.camera_gap_unavailable], [null, "not a picture of the whole Dynamic Island"]);
  assert.match(island.camera_gap_warning, /^island_expanded \w+: content 2\.5 pt from the camera, under 4 pt; 4 pt is Aivi's own margin, not a platform guarantee/);

  r = await run(env, ["render", template, "--family", "island_expanded", "--png", shots]);
  assert.match(r.stderr, /warning: island_expanded \w+: content 2\.5 pt from the camera, under 4 pt/);
  assert.match(r.stdout, /\(camera at x 139\.67, y 0, 94\.67 x 36\.67 pt, content 2\.5 pt from it\)/);

  r = await run(env, ["render", template, "--family", "lock_screen", "--no-interactive", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal((drafts.at(-1) as unknown as { interactive?: boolean }).interactive, false);
  assert.equal(JSON.parse(r.stdout).report.renders[0].interactive, false);
  r = await run(env, ["render", template, "--family", "lock_screen", "--interactive", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal("interactive" in drafts.at(-1)!, false, "--interactive says the default");
  r = await run(env, ["render", template, "--interactive", "--no-interactive"]);
  assert.equal(r.code, 2);

  r = await run(env, ["eval", "--no-interactive", "$env.interactive", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(evals.at(-1)!.interactive, false);
  r = await run(env, ["eval", "$env.interactive", "--json"]);
  assert.equal("interactive" in evals.at(-1)!, false);
  phone.close();
  await phone.waitClosed();

  // An Aivi from before: never sent the field; a note only when the default was asked for.
  const old = new FakePhone({ port: Number(listening.port), secret, ready: { features: ["at", "default_at", "limited_island", "whole_island"] }, answer: (d, p) => { drafts.push(d); defaultAnswer(d, p); } });
  await old.connect();
  t.after(() => old.close());
  r = await run(env, ["render", template, "--family", "lock_screen,island_expanded", "--png", shots, "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  out = JSON.parse(r.stdout);
  assert.deepEqual(out.report.notes, [{ code: "interactive_unsupported", message: "this Aivi draws controls as where no press can be made; update it to see them live" }]);
  const gap = out.images.find((i: { family: string }) => i.family === "island_expanded");
  assert.equal(gap.camera_gap, null);
  assert.match(gap.camera_gap_unavailable, /Aivi 2\.5\.0 \(1\), which doesn't measure it; update Aivi on the phone/);
  r = await run(env, ["render", template, "--family", "lock_screen", "--no-interactive", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal("interactive" in drafts.at(-1)!, false);
  assert.equal(JSON.parse(r.stdout).report.notes, undefined);
  r = await run(env, ["render", template, "--family", "lock_screen"]);
  assert.match(r.stdout, /note: this Aivi draws controls as where no press can be made; update it to see them live/);
});

test("render --sample stress: the scenario's values lengthened, drawn at its instant, what kept its value listed", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-cli-")));
  const env = { ...process.env, AIVI_CONFIG_DIR: join(dir, "config") };
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const template = join(dir, "flight.json");
  writeFileSync(template, JSON.stringify({
    inputs: { type: "object", properties: { gate: { type: "string", maxLength: 6 }, legs: { type: "array", maxItems: 3, items: { type: "string", maxLength: 2 } }, since: { type: "string", format: "date-time" } } },
    default_scenario: "On time",
    scenarios: { "On time": { values: { gate: "B12", legs: ["a"] }, at: "2026-12-05T08:00:00+01:00" }, Late: { values: { gate: "C3" } } },
    families: ["system_small"], body: { type: "text", text: "{gate}" },
  }));
  const serve = spawn(process.execPath, [BIN, "serve", "--json", "--no-bonjour", "--no-qr", "--bind", "127.0.0.1", "--host", "127.0.0.1"], { env });
  t.after(() => serve.kill());
  const listening = await lines(serve)();
  const secret = fromB64url(JSON.parse(readFileSync(join(dir, "config", "preview.json"), "utf8")).secret, 32)!;
  const drafts: Record<string, unknown>[] = [];
  const phone = new FakePhone({ port: Number(listening.port), secret, ready: { features: ["at", "default_at", "scenario"] }, answer: (d, p) => { drafts.push(d as unknown as Record<string, unknown>); defaultAnswer(d, p); } });
  await phone.connect();
  t.after(() => phone.close());
  let r = await run(env, ["render", template, "--scenario", "Late", "--sample", "stress", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const d = drafts.at(-1)!;
  assert.deepEqual(d.values, { gate: "WWWWWW", legs: ["WW", "WW", "WW"] });
  assert.equal(d.scenario, undefined, "no longer the scenario's values: its name is not sent");
  const out = JSON.parse(r.stdout);
  assert.equal(out.stress.complete, false);
  assert.deepEqual(out.stress.kept.map((k: Record<string, unknown>) => [k.pointer, k.reason]), [["/since", "format"]]);
  assert.deepEqual(out.stress.values, d.values);
  assert.match(out.stress.sample, /not a worst case and not a proof/);
  r = await run(env, ["render", template, "--sample", "stress"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /note: a stress sample: long values built from the scenario's, not a worst case/);
  assert.match(r.stdout, /note: \/since: a formatted value can't be invented/);
  r = await run(env, ["render", template, "--sample", "worst"]);
  assert.equal(r.code, 2);
});

test("render --scenario: the scenario's values at its instant, its name to the phone; all of them in folders of their own", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-cli-")));
  const env = { ...process.env, AIVI_CONFIG_DIR: join(dir, "config") };
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const template = join(dir, "flight.json");
  writeFileSync(template, JSON.stringify({
    inputs: { type: "object", properties: { gate: { type: "string" }, status: { type: "string" } } },
    default_scenario: "On time",
    scenarios: {
      "On time": { values: { gate: "B12", status: "On time" }, at: "2026-12-05T08:00:00+01:00" },
      "Gate change": { values: { gate: "C3" }, at: "2026-12-05T09:30:00+01:00" },
      "Gate change!": { values: { gate: "D4" } },
    },
    activity: { regions: { lock_screen: { type: "text", text: "{gate}" } } },
  }));
  const serve = spawn(process.execPath, [BIN, "serve", "--json", "--no-bonjour", "--no-qr", "--bind", "127.0.0.1", "--host", "127.0.0.1"], { env });
  t.after(() => serve.kill());
  const listening = await lines(serve)();
  const secret = fromB64url(JSON.parse(readFileSync(join(dir, "config", "preview.json"), "utf8")).secret, 32)!;
  const drafts: Record<string, unknown>[] = [];
  const phone = new FakePhone({
    port: Number(listening.port), secret, ready: { features: ["at"] },
    answer: (d, p) => {
      drafts.push(d as unknown as Record<string, unknown>);
      const images = d.renders.filter((r) => r.image);
      for (const r of images) p.send({ type: "image", id: d.id, family: r.family, mode: r.mode, scale: 3, format: "png", data: PNG.toString("base64") });
      // A light Lock Screen picture comes with a note, as the app sends it.
      const notes = images.some((r) => r.family === "lock_screen" && r.mode === "light")
        ? [{ code: "render.lock_screen_light", path: "/activity/regions/lock_screen", message: "iOS 26 and later draw the Lock Screen banner dark in both appearances; this light picture is what iOS 18 shows", family: "lock_screen", mode: "light" }]
        : [];
      p.send({ type: "report", id: d.id, ok: true, report: { errors: [], warnings: [], ...(notes.length ? { notes } : {}) }, images: images.length });
    },
  });
  await phone.connect();
  t.after(() => phone.close());

  let r = await run(env, ["render", template, "--scenario", "Gate change", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).scenario, "Gate change");
  assert.deepEqual(drafts.at(-1)!.values, { gate: "C3", status: "On time" });
  assert.equal(drafts.at(-1)!.at, "2026-12-05T08:30:00.000Z");
  assert.equal(drafts.at(-1)!.scenario, "Gate change");
  // Without --scenario: no name, the sample values at the default instant, as before.
  r = await run(env, ["render", template, "--json"]);
  assert.equal(r.code, 0);
  assert.equal("scenario" in drafts.at(-1)!, false);
  assert.deepEqual(drafts.at(-1)!.values, { gate: "B12", status: "On time" });
  // A name the template doesn't have says which it has.
  r = await run(env, ["render", template, "--scenario", "Boarding"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /flight\.json has no scenario "Boarding"; its scenarios: "On time", "Gate change", "Gate change!"/);

  // all: each scenario in turn, each one's pictures in a folder of its own, the note printed.
  const shots = join(dir, "shots");
  const sent = drafts.length;
  r = await run(env, ["render", template, "--scenario", "all", "--family", "lock_screen", "--png", shots]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(drafts.slice(sent).map((d) => d.scenario), ["On time", "Gate change", "Gate change!"]);
  assert.equal(drafts.at(-1)!.at, "2026-12-05T07:00:00.000Z", "no at of its own: the default instant");
  assert.deepEqual(readdirSync(shots).sort(), ["gate-change", "gate-change-2", "on-time"]);
  for (const folder of readdirSync(shots)) assert.equal(readdirSync(join(shots, folder)).length, 1, folder);
  assert.match(r.stdout, /flight\.json \(scenario "Gate change"\): ok/);
  assert.match(r.stdout, /note: iOS 26 and later draw the Lock Screen banner dark in both appearances; this light picture is what iOS 18 shows \[lock_screen light\]/);
  r = await run(env, ["render", template, "--scenario", "all", "--family", "lock_screen", "--json"]);
  const all = JSON.parse(r.stdout);
  assert.deepEqual(all.scenarios.map((x: { scenario: string }) => x.scenario), ["On time", "Gate change", "Gate change!"]);
  // One --png file for several scenarios is refused before anything is sent, and dev draws one scenario.
  r = await run(env, ["render", template, "--scenario", "all", "--png", join(dir, "one.png")]);
  assert.equal(r.code, 2);
  r = await run(env, ["dev", template, "--scenario", "all"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /draws one scenario/);
});

test("render, dev and eval --json: the root lets once, the phone briefly, what a sweep of scenarios shares beside its list", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-cli-")));
  const env = { ...process.env, AIVI_CONFIG_DIR: join(dir, "config") };
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const template = join(dir, "card.json");
  writeFileSync(template, JSON.stringify({
    default_scenario: "Day", scenarios: { Day: { values: {} }, Night: { values: {} } },
    families: ["system_small", "accessory_inline"], body: { type: "text", text: "x" },
  }));
  const serve = spawn(process.execPath, [BIN, "serve", "--json", "--no-bonjour", "--no-qr", "--bind", "127.0.0.1", "--host", "127.0.0.1"], { env });
  t.after(() => serve.kill());
  const listening = await lines(serve)();
  const secret = fromB64url(JSON.parse(readFileSync(join(dir, "config", "preview.json"), "utf8")).secret, 32)!;
  // The root lets as the app sends them, in every render: `fw` reads $family.
  const lets = (fw: string) => [{ name: "stale", value: false, type: "bool", steps: 6 }, { name: "fw", value: fw, type: "string", steps: 4 }];
  const phone = new FakePhone({
    port: Number(listening.port), secret, device: { name: "Sam's iPhone", model: "iPhone13,3", system: "iOS 27.0.1" },
    ready: { features: ["at", "default_at", "eval"] }, onEval: evalAnswer,
    answer: (d, p) => p.send({ type: "report", id: d.id, ok: true, report: {
      errors: [], warnings: [],
      renders: d.renders.map((r) => ({ family: r.family, mode: r.mode, outcome: "body", views: 3, lets: lets(r.family === "accessory_inline" ? "5" : "5h") })),
    } }),
  });
  await phone.connect();
  t.after(() => phone.close());
  const brief = { name: "Sam's iPhone", aivi: "2.5.0 (1)", system: "iOS 27.0.1" };

  let r = await run(env, ["render", template, "--family", "system_small,accessory_inline", "--mode", "light,dark", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  let out = JSON.parse(r.stdout);
  assert.deepEqual(out.phone, brief);
  assert.ok(!r.stdout.includes("connectedAt") && !r.stdout.includes("features"), "the rest of the phone is in aivi status");
  assert.deepEqual(out.report.lets, lets("5h"));
  const inline = [{ name: "fw", value: "5", type: "string", steps: 4 }];
  assert.deepEqual(out.report.renders, [
    { family: "system_small", mode: "light", outcome: "body", views: 3, interactive: false }, { family: "system_small", mode: "dark", outcome: "body", views: 3, interactive: false },
    { family: "accessory_inline", mode: "light", outcome: "body", views: 3, interactive: false, lets: inline }, { family: "accessory_inline", mode: "dark", outcome: "body", views: 3, interactive: false, lets: inline },
  ]);

  // A sweep: the session and the phone once, beside the scenarios.
  r = await run(env, ["render", template, "--scenario", "all", "--family", "system_small", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  out = JSON.parse(r.stdout);
  assert.deepEqual(out.phone, brief);
  assert.equal(typeof out.session, "string");
  assert.deepEqual(out.scenarios.map((x: Record<string, unknown>) => Object.keys(x).sort()), [["images", "report", "rttMs", "scenario", "status"], ["images", "report", "rttMs", "scenario", "status"]]);
  assert.deepEqual(out.scenarios[1].report.lets, lets("5h"));

  r = await run(env, ["eval", "1", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).phone, brief);

  // dev: each save's line as render gives it.
  const watch = spawn(process.execPath, [BIN, "dev", template, "--family", "accessory_inline", "--json"], { env });
  t.after(() => watch.kill());
  const first = await lines(watch)();
  assert.equal(first.status, "ok");
  assert.deepEqual(first.phone, brief);
  assert.deepEqual((first.report as { lets: unknown }).lets, lets("5"));
  assert.deepEqual((first.report as { renders: unknown }).renders, [{ family: "accessory_inline", mode: "light", outcome: "body", views: 3, interactive: false }]);
  watch.kill("SIGINT");
  await exited(watch);

  // A scenario the file doesn't have, said on the save: next is this watch again with the closest one.
  const typo = spawn(process.execPath, [BIN, "dev", template, "--scenario", "Nigth", "--json"], { env });
  t.after(() => typo.kill());
  const said = await lines(typo)();
  assert.deepEqual(said.error, {
    code: "usage", message: 'card.json has no scenario "Nigth"; did you mean "Night"? (its scenarios: "Day", "Night")',
    next: `aivi dev ${quoteArg(template)} --scenario Night`,
  });
  typo.kill("SIGINT");
  await exited(typo);
});

test("eval: expressions to the phone with the template's values and the environment asked for; results, errors and the template's findings", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-cli-")));
  const env = { ...process.env, AIVI_CONFIG_DIR: join(dir, "config") };
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const template = join(dir, "card.json");
  writeFileSync(template, JSON.stringify({
    inputs: { type: "object", properties: { count: { type: "number" } } },
    default_scenario: "Day",
    scenarios: { Day: { values: { count: 3 }, at: "2026-12-05T08:00:00+01:00" }, Night: { values: { count: 9 }, at: "2026-12-05T23:00:00+01:00" } },
    families: ["system_medium", "accessory_circular"],
    a11y_label: "Count", body: { type: "text", text: "{count}" },
  }, null, 2));
  const serve = spawn(process.execPath, [BIN, "serve", "--json", "--no-bonjour", "--no-qr", "--bind", "127.0.0.1", "--host", "127.0.0.1"], { env });
  t.after(() => serve.kill());
  const listening = await lines(serve)();
  const secret = fromB64url(JSON.parse(readFileSync(join(dir, "config", "preview.json"), "utf8")).secret, 32)!;
  const asked: Message[] = [];
  const phone = new FakePhone({ port: Number(listening.port), secret, ready: { features: ["at", "eval"] }, onEval: (m, p) => { asked.push(m); evalAnswer(m, p); } });
  await phone.connect();
  t.after(() => phone.close());

  // No template: the expressions alone, no family, no values but {}.
  let r = await run(env, ["eval", "1 + 2", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  let out = JSON.parse(r.stdout);
  assert.equal(out.status, "ok");
  assert.deepEqual(out.results, [{ expression: "1 + 2", value: 5, type: "number", steps: 1 }]);
  assert.deepEqual({ ...asked.at(-1) }, { type: "eval", id: asked.at(-1)!.id, expressions: ["1 + 2"], values: {} });

  // A template: its default values at the default instant, its first family; a failing expression fails the command.
  r = await run(env, ["eval", "--template", template, "count * 2", "boom", "--json"]);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  out = JSON.parse(r.stdout);
  assert.equal(out.status, "failed");
  assert.equal(out.template, template);
  assert.deepEqual(out.results[1], { expression: "boom", error: { code: "expr.unknown_name", message: "unknown name 'boom'", offset: 0, column: 1, suggestion: "room" }, steps: 0 });
  assert.equal(out.system.family, "system_medium");
  // The template's findings are placed in the files they are about.
  assert.equal(out.report.errors[0].pointer, "/values/count");
  let sent = asked.at(-1)!;
  assert.deepEqual(sent.values, { count: 3 });
  assert.equal(sent.at, "2026-12-05T07:00:00.000Z");
  assert.equal(sent.family, "system_medium");
  assert.equal("scenario" in sent, false);

  // A scenario, an environment, and a relative --at from the scenario's instant.
  r = await run(env, ["eval", "--template", template, "--scenario", "Night", "--at", "+1h", "--region", "compact_leading_limited",
    "--mode", "dark", "--locale", "de-DE", "--hour-cycle", "h12", "$limited", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  sent = asked.at(-1)!;
  assert.deepEqual(sent.values, { count: 9 });
  assert.equal(sent.scenario, "Night");
  assert.equal(sent.at, "2026-12-05T23:00:00.000Z");
  assert.equal(sent.family, "compact_leading_limited");
  assert.equal(sent.mode, "dark");
  assert.equal(sent.locale, "de-DE");
  assert.equal(sent.hour_cycle, "h12");
  assert.equal(JSON.parse(r.stdout).system.limited, true);

  // Without --json: what it was evaluated for, then each expression and what it gives.
  r = await run(env, ["eval", "--template", template, "--family", "accessory_circular", "count", "boom"]);
  assert.equal(r.code, 1);
  // The phone named with the Aivi that evaluated it.
  assert.match(r.stdout, /^accessory_circular \(158 x 158\), light, \$now 2026-12-05T07:00:00.000Z, \d+ ms on Test iPhone \(Aivi 2\.5\.0 \(1\)\)\n/);
  assert.match(r.stdout, /\ncount\n {2}= 5 \(number\)\nboom\n {2}expr\.unknown_name at column 1: unknown name 'boom'\n {2}did you mean: room\n/);
  // Sample values are the template's own: the finding names its path.
  assert.match(r.stderr, /error: \/values\/count: count is a number/);
  // A values file: the finding is placed in it.
  const valuesFile = join(dir, "values.json");
  writeFileSync(valuesFile, JSON.stringify({ count: 3 }, null, 2));
  r = await run(env, ["eval", "--template", template, "--values", valuesFile, "count"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /values\.json:2:3: error: count is a number/);

  // Usage, before anything is sent.
  const before = asked.length;
  for (const args of [["eval"], ["eval", "1", "--values", template], ["eval", "1", "--region", "system_small"], ["eval", "1", "--family", "huge"],
    ["eval", "1", "--mode", "tinted"], ["eval", "1", "--locale", "not a tag"], ["eval", "1", "--hour-cycle", "h24"], ["eval", "1", "--family", "system_small", "--region", "minimal"],
    ["eval", "--template", template, "--scenario", "Dawn", "1"]]) {
    r = await run(env, args);
    assert.equal(r.code, 2, `${args.join(" ")}: ${r.stderr}`);
  }
  assert.equal(asked.length, before);
  // An expression that starts with - goes after --.
  r = await run(env, ["eval", "--json", "--", "-1"]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(asked.at(-1)!.expressions, ["-1"]);

  // A phone whose Aivi can't evaluate: refused at once, never sent.
  phone.close();
  await phone.waitClosed();
  const old = new FakePhone({ port: Number(listening.port), secret, ready: { features: ["at"] }, onEval: () => assert.fail("an old app is never sent an eval") });
  await old.connect();
  t.after(() => old.close());
  r = await run(env, ["eval", "1", "--wait", "5", "--json"]);
  assert.equal(r.code, 3, r.stdout);
  out = JSON.parse(r.stdout);
  assert.equal(out.error.code, "unsupported");
  assert.match(out.error.message, /update Aivi on it to use `aivi eval`/);
});

test("render and validate name the widget sizes a template with widgets leaves out", () => {
  assert.deepEqual(undeclaredFamilies({ families: ["system_small", "system_medium", "system_large", "accessory_circular", "accessory_rectangular", "accessory_inline"] }),
    ["system_extra_large", "system_extra_large_portrait", "accessory_corner"]);
  assert.deepEqual(undeclaredFamilies({ families: [...WIDGET_FAMILIES] }), []);
  // A Live Activity alone has no sizes to add; nor has a file that isn't a template.
  assert.deepEqual(undeclaredFamilies({ activity: { regions: { lock_screen: {} } } }), []);
  assert.deepEqual(undeclaredFamilies({ families: [] }), []);
  assert.deepEqual(undeclaredFamilies("nope"), []);
});

test("eval picks the template's first family, else its Lock Screen; an older server is asked to restart", () => {
  assert.equal(evalTarget({ families: ["accessory_inline", "system_small"] }), "accessory_inline");
  assert.equal(evalTarget({ activity: { regions: { minimal: {}, lock_screen: {} } } }), "lock_screen");
  assert.equal(evalTarget({ activity: { regions: { minimal: {} } } }), "minimal");
  assert.equal(evalTarget(undefined), undefined);
  assert.equal(evalTarget({ families: ["system_small"] }, "lock_screen"), "lock_screen");
  assert.equal(evalTarget(undefined, undefined, "compact_trailing_limited"), "compact_trailing_limited");
  assert.throws(() => evalTarget(undefined, undefined, "system_small"), /not a Live Activity region/);
  assert.match(unsupported(["at", "samples"], ["eval"])!.message, /older than this aivi and can't pass expressions \(`aivi eval`\) on: restart it/);
  assert.equal(unsupported(["eval"], ["eval"]), undefined);
  assert.match(unsupported(["at", "eval"], needs({ template: {}, values: {}, renders: [], hourCycle: "h23" }))!.message, /can't pass --locale and --hour-cycle on/);
});

test("scenario folders hold on every platform and never collide; --scenario names each scenario once", async () => {
  const { namedScenarios, scenarioFolder } = await import("../src/cli.ts");
  const taken = new Set<string>();
  assert.deepEqual(["Gate change", "Gate change!", "Ångström night", "CON", "", "🛫", "x".repeat(80)].map((n) => scenarioFolder(n, taken)),
    ["gate-change", "gate-change-2", "angstrom-night", "scenario-con", "scenario", "scenario-2", "x".repeat(48)]);
  const template = { scenarios: { A: {}, B: {}, C: {} } };
  assert.deepEqual(namedScenarios("t.json", template, ["B", "all", "B"]), ["B", "A", "C"]);
  assert.throws(() => namedScenarios("t.json", {}, ["all"]), /t\.json has no scenario "all"; it has none/);
});

test("a failed startup stops what it started; a pairing link too long for a QR code is still shown", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-cli-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, AIVI_CONFIG_DIR: join(dir, "config") };
  // The control socket path is taken by a directory: binding it fails after the listener is up.
  // (A Windows pipe has no path to take.)
  if (posix) {
    mkdirSync(join(dir, "config", "preview.sock"), { recursive: true, mode: 0o700 });
    const started = Date.now();
    const r = await run(env, ["serve", "--json", "--no-bonjour", "--no-qr", "--bind", "127.0.0.1"]);
    assert.equal(r.code, 6);
    assert.equal(JSON.parse(r.stdout.trim().split("\n").at(-1)!).status, "error");
    assert.ok(Date.now() - started < 5000, "exits instead of hanging on the listener");
    rmSync(join(dir, "config", "preview.sock"), { recursive: true });
  }

  const serve = spawn(process.execPath, [BIN, "serve", "--json", "--no-bonjour", "--bind", "127.0.0.1", "--host", "127.0.0.1", "--name", "n".repeat(300)], { env });
  t.after(() => serve.kill());
  let stderr = "";
  serve.stderr.on("data", (c) => (stderr += c));
  assert.equal((await lines(serve)()).event, "listening");
  assert.match(stderr, /too long for a QR code/);
  assert.match(stderr, /aivi-preview:\/\/127\.0\.0\.1/);
  serve.kill("SIGTERM");
  await signalled(serve, 0);
});

test("concurrent starts: one server wins; a dev loop that cannot watch cleans up its server", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-cli-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, AIVI_CONFIG_DIR: join(dir, "config") };
  const args = ["serve", "--json", "--no-bonjour", "--no-qr", "--bind", "127.0.0.1", "--host", "127.0.0.1"];
  const a = spawn(process.execPath, [BIN, ...args], { env });
  const b = spawn(process.execPath, [BIN, ...args], { env });
  t.after(() => { a.kill(); b.kill(); });
  const first = (child: ChildProcess) => new Promise<Record<string, unknown>>((res) => {
    let buf = "";
    child.stdout!.on("data", (c) => { buf += c; if (buf.includes("\n")) res(JSON.parse(buf.split("\n")[0])); });
  });
  const [ea, eb] = await Promise.all([first(a), first(b)]);
  const winners = [ea, eb].filter((e) => e.event === "listening");
  assert.equal(winners.length, 1, JSON.stringify([ea, eb]));
  const loser = ea.event === "listening" ? b : a;
  assert.equal(await exited(loser), 6);
  assert.equal((await run(env, ["status", "--json"])).code, 0, "the winner is reachable");
  assert.equal((await run(env, ["stop", "--json"])).code, 0);
  await exited(ea.event === "listening" ? a : b);

  // No server now: dev starts one, fails to watch a missing folder, and stops it again.
  const started = Date.now();
  const r = await run(env, ["dev", join(dir, "missing", "card.json"), "--json"]);
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.ok(Date.now() - started < 5000);
  assert.equal((await run(env, ["status", "--json"])).code, 3, "no server left behind");
});

test("dev backs off when a phone keeps dropping, instead of spinning", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-cli-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, AIVI_CONFIG_DIR: join(dir, "config") };
  const template = join(dir, "card.json");
  writeFileSync(template, "{}");
  const serve = spawn(process.execPath, [BIN, "serve", "--json", "--no-bonjour", "--no-qr", "--bind", "127.0.0.1", "--host", "127.0.0.1"], { env });
  t.after(() => serve.kill());
  const listening = await lines(serve)();
  const secret = fromB64url(JSON.parse(readFileSync(join(dir, "config", "preview.json"), "utf8")).secret, 32)!;
  // A phone that drops every draft and reconnects at once, forever.
  let drafts = 0, stop = false;
  const phones: FakePhone[] = [];
  const reconnect = async () => {
    if (stop) return;
    const p = new FakePhone({ port: Number(listening.port), secret, answer: (_d, ph) => { drafts++; ph.close(); } });
    phones.push(p);
    try { await p.connect(); } catch { /* replaced */ }
    void p.waitClosed().then(reconnect);
  };
  await reconnect();
  const watch = spawn(process.execPath, [BIN, "dev", template, "--json"], { env });
  await new Promise((r) => setTimeout(r, 3000));
  stop = true;
  watch.kill("SIGINT");
  await signalled(watch, 0);
  phones.forEach((p) => p.close());
  // Backoff 0.25, 0.5, 1, 2 s: a handful of drafts in 3 s, not hundreds.
  assert.ok(drafts >= 2 && drafts <= 7, `${drafts} drafts`);
  serve.kill("SIGTERM");
  await exited(serve);
});

test("the budget line shows the phone's counts as sent, text in its spec unit", () => {
  // The phone's report for a small card: 32 of the text row's 2,048, not "0 KB".
  const report = { budget: { views: { used: 9, limit: 150 }, text: { used: 32, limit: 2048 }, pixels: { used: 0, limit: 250000 }, steps: { used: 21, limit: 50000 } } };
  assert.equal(budgetLine(report), "budget: Drawn views 9 of 150, Text 32 of 2048, Pixels drawn 0 of 250000, Steps 21 of 50000");
  assert.equal(budgetLine({ errors: [] }), undefined);
  assert.equal(budgetLine({ budget: { text: { used: "32" } } }), undefined);
});

test("dev sends the current draft again to a phone that connects again, once per connection", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-cli-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, AIVI_CONFIG_DIR: join(dir, "config") };
  const template = join(dir, "card.json");
  writeFileSync(template, JSON.stringify({ body: { text: "kept" } }));
  const serve = spawn(process.execPath, [BIN, "serve", "--json", "--no-bonjour", "--no-qr", "--bind", "127.0.0.1", "--host", "127.0.0.1"], { env });
  t.after(() => serve.kill());
  const listening = await lines(serve)();
  const secret = fromB64url(JSON.parse(readFileSync(join(dir, "config", "preview.json"), "utf8")).secret, 32)!;
  // Drafts each connection was sent: the file never changes, so the second one gets a draft only as a resend.
  const phone = (got: unknown[]) => new FakePhone({ port: Number(listening.port), secret, answer: (d, p) => { got.push(d.template); return defaultAnswer(d, p); } });
  const firstDrafts: unknown[] = [], secondDrafts: unknown[] = [];
  const first = phone(firstDrafts);
  await first.connect();
  const watch = spawn(process.execPath, [BIN, "dev", template, "--json"], { env });
  t.after(() => watch.kill());
  const watched = lines(watch);
  assert.equal((await watched()).status, "ok");
  await new Promise((r) => setTimeout(r, 400)); // let the folder watch settle (it may report the file once more)
  // Template Preview closes while nothing is in flight (the draft was answered), then opens again.
  first.close();
  await first.waitClosed();
  const second = phone(secondDrafts);
  await second.connect();
  t.after(() => second.close());
  const deadline = Date.now() + 10_000;
  while (!secondDrafts.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(secondDrafts[0], { body: { text: "kept" } });
  await new Promise((r) => setTimeout(r, 3500));
  // Once per connection: a phone that stays connected is not sent the draft again every poll (each
  // second). macOS may still report the file's folder once late, which sends the draft once more.
  assert.ok(secondDrafts.length <= 2, `${secondDrafts.length} drafts`);
  watch.kill("SIGINT");
  await signalled(watch, 0);
  serve.kill("SIGTERM");
  await exited(serve);
});

test("dev puts its draft back once a one-off render of another file is over", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-cli-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, AIVI_CONFIG_DIR: join(dir, "config") };
  const template = join(dir, "card.json");
  const probe = join(dir, "probe.json");
  writeFileSync(template, JSON.stringify({ body: { text: "kept" } }));
  writeFileSync(probe, JSON.stringify({ body: { text: "probe" } }));
  const serve = spawn(process.execPath, [BIN, "serve", "--json", "--no-bonjour", "--no-qr", "--bind", "127.0.0.1", "--host", "127.0.0.1"], { env });
  t.after(() => serve.kill());
  const listening = await lines(serve)();
  const secret = fromB64url(JSON.parse(readFileSync(join(dir, "config", "preview.json"), "utf8")).secret, 32)!;
  const got: unknown[] = [];
  const phone = new FakePhone({ port: Number(listening.port), secret, answer: (d, p) => { got.push(d.template); return defaultAnswer(d, p); } });
  await phone.connect();
  t.after(() => phone.close());
  const watch = spawn(process.execPath, [BIN, "dev", template, "--json"], { env });
  t.after(() => watch.kill());
  const watched = lines(watch);
  assert.equal((await watched()).status, "ok");
  await new Promise((r) => setTimeout(r, 400)); // let the folder watch settle (it may report the file once more)
  // The server says what the phone was last sent, and that dev sent it.
  let status = JSON.parse((await run(env, ["status", "--json"])).stdout);
  assert.equal(status.drafts?.watched, status.drafts?.last);
  // Two one-off renders of another file, one after the other: dev waits for the second.
  for (let i = 0; i < 2; i++) assert.equal((await run(env, ["render", probe, "--json"])).code, 0);
  const sent = got.length;
  assert.deepEqual(got.at(-1), { body: { text: "probe" } });
  status = JSON.parse((await run(env, ["status", "--json"])).stdout);
  assert.notEqual(status.drafts.last, status.drafts.watched);
  const deadline = Date.now() + 10_000;
  while (got.length === sent && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(got.at(-1), { body: { text: "kept" } }, "dev never put its draft back");
  assert.equal((await watched()).status, "ok");
  // Once: the phone keeps it, and dev sends nothing more on its own.
  await new Promise((r) => setTimeout(r, 3500));
  assert.ok(got.length <= sent + 2, `${got.length - sent} drafts after the render`);
  assert.deepEqual(got.at(-1), { body: { text: "kept" } });
  watch.kill("SIGINT");
  await signalled(watch, 0);
  serve.kill("SIGTERM");
  await exited(serve);
});

test("a Node without ML-KEM (OpenSSL older than 3.5): serve starts, says why, and pairs phones with version 1 only", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-cli-")));
  const env = { ...process.env, AIVI_CONFIG_DIR: join(dir, "config") };
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const preload = new URL("./no-mlkem.ts", import.meta.url).href;
  const serve = spawn(process.execPath, ["--import", preload, BIN, "serve", "--json", "--no-bonjour", "--no-qr", "--bind", "127.0.0.1", "--host", "127.0.0.1"], { env });
  t.after(() => serve.kill());
  const listening = await lines(serve)();
  assert.equal(listening.event, "listening");
  assert.equal(listening.postQuantum, false);
  const why = String(listening.noPostQuantum);
  assert.match(why, /^this computer's Node\.js .+ uses OpenSSL .+, which has no ML-KEM \(it needs OpenSSL 3\.5 or later\): install Node\.js from nodejs\.org/);
  const port = Number(listening.port), secret = fromB64url(String(listening.url).split("#")[1]!, 32)!;
  // An iOS 26 phone offers version 2 and is told this laptop speaks 1.
  const pq = new FakePhone({ port, secret, pq: true });
  await assert.rejects(pq.connect(), /4426/);
  assert.deepEqual(JSON.parse(pq.wire.find((m) => m.from === "server")!.data as string).supported, [1]);
  const old = new FakePhone({ port, secret, device: { name: "iPhone", model: "iPhone17,1", system: "iOS 26.2" } });
  await old.connect();
  t.after(() => old.close());
  const status = JSON.parse((await run(env, ["status", "--json"])).stdout);
  assert.equal(status.phone.protocol, 1);
  assert.equal(status.phone.noPostQuantum, why);
  serve.kill("SIGTERM");
  await exited(serve);

  // Human output says it at start, before any phone.
  const human = spawn(process.execPath, ["--import", preload, BIN, "serve", "--no-bonjour", "--no-qr", "--bind", "127.0.0.1", "--host", "127.0.0.1"], { env });
  t.after(() => human.kill());
  let said = "";
  human.stderr.on("data", (c) => (said += c));
  await saidOnStderr(human, `no post-quantum protection for any phone: ${why}\n`);
  assert.ok(said.includes("Scan in Aivi"), said);
  human.kill("SIGTERM");
  await exited(human);
});

test("serve on Node 26 offers version 2: the listening event says so", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-cli-")));
  const env = { ...process.env, AIVI_CONFIG_DIR: join(dir, "config") };
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const serve = spawn(process.execPath, [BIN, "serve", "--json", "--no-bonjour", "--no-qr", "--bind", "127.0.0.1", "--host", "127.0.0.1"], { env });
  t.after(() => serve.kill());
  const listening = await lines(serve)();
  assert.equal(listening.postQuantum, true);
  assert.equal(listening.noPostQuantum, undefined);
  serve.kill("SIGTERM");
  await exited(serve);
});

test("serve and status say when a phone's connection has no post-quantum protection, and why", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-cli-")));
  const env = { ...process.env, AIVI_CONFIG_DIR: join(dir, "config") };
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Human output: the events go to stderr.
  const serve = spawn(process.execPath, [BIN, "serve", "--no-bonjour", "--no-qr", "--bind", "127.0.0.1", "--host", "127.0.0.1"], { env });
  t.after(() => serve.kill());
  let said = "";
  serve.stderr.on("data", (c) => (said += c));
  await saidOnStderr(serve, "Scan in Aivi");
  const saved = JSON.parse(readFileSync(join(dir, "config", "preview.json"), "utf8"));
  const port = Number(saved.port), secret = fromB64url(saved.secret, 32)!;
  const why = "the phone runs iOS 18.4, and post-quantum key exchange needs iOS 26 or later";
  const old = new FakePhone({ port, secret, device: { name: "Old iPhone", model: "iPhone12,1", system: "iOS 18.4" } });
  const noted = saidOnStderr(serve, "no post-quantum protection");
  await old.connect();
  await noted;
  assert.ok(said.includes(`phone connected: Old iPhone (Aivi 2.5.0 (1), iOS 18.4) from 127.0.0.1\n  no post-quantum protection: ${why}\n`), said);
  let r = await run(env, ["status"]);
  assert.match(r.stdout, /phone: Old iPhone \(iPhone12,1, iOS 18\.4\) since .*\n {2}renders with Aivi 2\.5\.0 \(1\)\n/);
  assert.match(r.stdout, /\n {2}no post-quantum protection: /);
  assert.ok(r.stdout.includes(why));
  const status = JSON.parse((await run(env, ["status", "--json"])).stdout);
  assert.equal(status.phone.protocol, 1);
  assert.equal(status.phone.noPostQuantum, why);
  old.close();
  await old.waitClosed();
  const phone = new FakePhone({ port, secret, pq: true, device: { name: "New iPhone", model: "iPhone17,1", system: "iOS 26.2" } });
  await phone.connect();
  t.after(() => phone.close());
  r = await run(env, ["status"]);
  assert.match(r.stdout, /phone: New iPhone \(iPhone17,1, iOS 26\.2\) since /);
  assert.ok(!r.stdout.includes("post-quantum"), r.stdout);
  const pq = JSON.parse((await run(env, ["status", "--json"])).stdout);
  assert.equal(pq.phone.protocol, 2);
  assert.equal(pq.phone.noPostQuantum, undefined);
  serve.kill("SIGTERM");
  await exited(serve);
});

test("pair starts a server in the background and prints the code as text; status --wait waits for the phone", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-cli-")));
  const env = { ...process.env, AIVI_CONFIG_DIR: join(dir, "config") };
  t.after(async () => { await run(env, ["stop", "--json"]); rmSync(dir, { recursive: true, force: true }); });
  const startArgs = ["--no-bonjour", "--bind", "127.0.0.1", "--host", "127.0.0.1"];

  // Nothing to wait on without a server.
  let r = await run(env, ["status", "--wait", "1", "--json"]);
  assert.equal(r.code, 3);
  assert.equal(JSON.parse(r.stdout).error.code, "no_server");

  // pair returns (the background server holds none of its output open, or
  // this would never end) with a server running. Not held to seconds: two
  // Node starts and a listen took that long on a busy Windows runner.
  r = await Promise.race([
    run(env, ["pair", "--json", ...startArgs]),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("pair never returned: its server holds the output open")), 60_000).unref()),
  ]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const paired = JSON.parse(r.stdout);
  assert.equal(paired.status, "ok");
  assert.equal(paired.started, true);
  assert.equal(paired.phone, null);
  assert.equal(paired.pairedWith, null, "no phone used this pairing yet");
  assert.equal(paired.simulatorUrl, null, "the link is already 127.0.0.1");
  assert.match(paired.url, /^aivi-preview:\/\/127\.0\.0\.1:\d+\?v=1&name=.+#[A-Za-z0-9_-]{43}$/);
  assert.equal(decodeLightInk(parseText(paired.qr)), paired.url, "the text code is the link");
  // status names the same server, and never prints the link or the secret in it: pair is what shows them.
  const shown = (await run(env, ["status", "--json"])).stdout;
  const status = JSON.parse(shown);
  assert.equal("url" in status, false);
  assert.ok(!shown.includes(paired.url.split("#")[1]!), "the pairing secret");
  assert.equal(status.pid, paired.pid);
  assert.equal(status.port, paired.port);

  // Again: the running server, nothing new started. Human output is the code and the link, no escapes.
  r = await run(env, ["pair", "--json"]);
  assert.equal(JSON.parse(r.stdout).started, false);
  assert.equal(JSON.parse(r.stdout).pid, paired.pid);
  r = await run(env, ["pair"]);
  assert.equal(r.code, 0);
  assert.ok(!(r.stdout + r.stderr).includes("\x1b"), "plain text only");
  assert.ok(r.stdout.startsWith(paired.qr + "\n"));
  assert.ok(r.stdout.includes(`  ${paired.url}\n`));
  assert.match(r.stdout, /phone: not connected/);

  // No phone within the wait: exit 3, no_phone, on time (the wait
  // itself is timed, not starting Node).
  const timed = await runWaiting(env, ["status", "--wait", "0.3", "--json"]);
  assert.equal(timed.code, 3);
  assert.equal(JSON.parse(timed.stdout).error.code, "no_phone");
  // The wait itself is announced on stderr, as JSON.
  assert.deepEqual(JSON.parse(timed.stderr.trim().split("\n")[0]!), { event: "waiting", for: "phone", timeout_s: 0.3 });
  assert.ok(timed.waitedMs < 3000, `waited ${timed.waitedMs} ms`);
  r = await run(env, ["pair", "--wait", "0.3"]);
  assert.equal(r.code, 3);
  assert.match(r.stderr, /no phone connected within 0\.3 s/);

  // A wait in progress returns as soon as the phone connects.
  const waiting = spawn(process.execPath, [BIN, "status", "--wait", "30", "--json"], { env });
  t.after(() => waiting.kill());
  let waited = "";
  waiting.stdout.on("data", (c) => (waited += c));
  await saidOnStderr(waiting, '"event":"waiting"');
  assert.equal(waiting.exitCode, null, "still waiting");
  const secret = fromB64url(JSON.parse(readFileSync(join(dir, "config", "preview.json"), "utf8")).secret, 32)!;
  const phone = new FakePhone({ port: Number(paired.port), secret, device: { name: "Sam's iPhone", model: "iPhone17,1" } });
  const connecting = Date.now();
  await phone.connect();
  t.after(() => phone.close());
  assert.equal(await exited(waiting), 0);
  assert.ok(Date.now() - connecting < 2000);
  assert.equal(JSON.parse(waited).phone.device.name, "Sam's iPhone");

  // Already connected: no wait at all, so none is announced. (Not timed:
  // two Node starts alone took over 4 s on a busy Windows runner.)
  r = await run(env, ["status", "--wait", "30"]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /phone: Sam's iPhone \(iPhone17,1\) since .*\n {2}renders with Aivi 2\.5\.0 \(1\)\n {2}features: none\n {2}Aivi 2\.5\.0 \(1\) can't save, release or read templates for this computer/);
  assert.doesNotMatch(r.stderr, /waiting/);
  r = await run(env, ["pair", "--wait", "30", "--json"]);
  assert.equal(r.code, 0);
  assert.equal(JSON.parse(r.stdout).phone.device.name, "Sam's iPhone");
  assert.doesNotMatch(r.stderr, /"event":"waiting"/);

  // Paired: pair says so, and still shows the code for another device.
  assert.deepEqual(JSON.parse(r.stdout).pairedWith, { name: "Sam's iPhone", model: "iPhone17,1", connected: true });
  r = await run(env, ["pair"]);
  assert.ok(r.stdout.startsWith(`Already paired with "Sam's iPhone", connected now: no need to scan.\n\nTo pair another device, scan:\n${paired.qr}\n`), r.stdout.slice(0, 200));
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "config", "preview.json"), "utf8")).phone, { name: "Sam's iPhone", model: "iPhone17,1" }, "kept with the pairing");
  // Away (Develop closed): still paired, and opening Develop connects it.
  phone.close();
  for (let tries = 0; JSON.parse((await run(env, ["status", "--json"])).stdout).phone !== null; tries++) {
    assert.ok(tries < 50, "the phone never left");
    await new Promise((res) => setTimeout(res, 100));
  }
  r = await run(env, ["pair", "--json"]);
  assert.deepEqual(JSON.parse(r.stdout).pairedWith, { name: "Sam's iPhone", model: "iPhone17,1", connected: false });
  assert.equal(JSON.parse(r.stdout).phone, null);
  r = await run(env, ["pair"]);
  assert.ok(r.stdout.startsWith(`Already paired with "Sam's iPhone": no need to scan. Open Template Preview in Aivi (Develop > Open Template Preview) and it connects.\n\nTo pair another device, scan:\n${paired.qr}\n`), r.stdout.slice(0, 200));
  assert.match(r.stdout, /phone: not connected/);

  // The background server outlived the pair command and logged the phone into a closed pipe without dying.
  r = await run(env, ["render", join(dir, "missing.json"), "--json"]);
  assert.equal(r.code, 2);
  r = await run(env, ["stop", "--json"]);
  assert.equal(r.code, 0);
  r = await run(env, ["status", "--json"]);
  assert.equal(r.code, 3);
});

test("the phone's ready is shown as far as it goes: the Aivi build, partial, missing or odd fields", () => {
  const sam = { device: { name: "Sam's iPhone", model: "iPhone18,1", system: "iOS 27.0.1" }, app: { version: "2.6.0", build: "1388" } };
  assert.equal(appName(sam), "Aivi 2.6.0 (1388)");
  assert.equal(appName({ app: { version: "2.6.0" } }), "Aivi 2.6.0");
  assert.equal(appName({ app: { build: 1388 } }), "Aivi build 1388", "a number read leniently");
  assert.equal(appName({ app: { version: " ", build: { n: 1 } } }), undefined, "empty or of another type: left out");
  assert.equal(appName({ device: {} }), undefined, "no app object");
  assert.equal(appName(null), undefined);
  assert.equal(infoText("x".repeat(100)), `${"x".repeat(61)}...`, "a long field is cut");
  assert.equal(phoneWithApp(sam), "Sam's iPhone (Aivi 2.6.0 (1388), iOS 27.0.1)");
  assert.equal(phoneWithApp({ device: { model: "iPhone18,1" }, app: {} }), "iPhone18,1");
  assert.equal(phoneWithApp({ device: { name: "", system: "iOS 27.0.1" } }), "the phone (iOS 27.0.1)");
  assert.equal(phoneAivi(sam), "the connected phone runs Aivi 2.6.0 (1388), which");
  assert.equal(phoneAivi({ app: {} }, "the phone"), "the phone's Aivi");

  // A headline names the build once, and again only when it changes.
  const said = {};
  assert.equal(headlinePhone(sam, said), "Sam's iPhone (Aivi 2.6.0 (1388), iOS 27.0.1)");
  assert.equal(headlinePhone(sam, said), "Sam's iPhone");
  assert.equal(headlinePhone({ ...sam, app: { version: "2.6.1", build: "1402" } }, said), "Sam's iPhone (Aivi 2.6.1 (1402), iOS 27.0.1)", "updated");

  // `aivi status`: the phone, the build that renders, its features; what is missing is left out.
  const connectedAt = "2026-12-11T09:41:00.000Z";
  const features = ["at", "limited_island", "samples", "eval", "locale", "whole_island"];
  assert.deepEqual(phoneLines({ ...sam, spec: [1], features, templates: { api: "https://api.getaivi.app" }, connectedAt, protocol: 2 }), [
    `phone: Sam's iPhone (iPhone18,1, iOS 27.0.1) since ${connectedAt}`,
    "  renders with Aivi 2.6.0 (1388)",
    "  features: at, limited_island, samples, eval, locale, whole_island",
  ]);
  assert.deepEqual(phoneLines({ device: { model: "iPhone18,1" }, app: { build: "1388" }, spec: [1], connectedAt, protocol: 2 }), [
    `phone: iPhone18,1 since ${connectedAt}`,
    "  renders with Aivi build 1388",
    "  features: none",
    "  Aivi build 1388 can't save, release or read templates for this computer (update Aivi there, or use a token)",
  ]);
  assert.deepEqual(phoneLines({ device: {}, app: {}, spec: [1], connectedAt }), [
    `phone: unnamed since ${connectedAt}`,
    "  renders with Aivi (the app sent no version or build)",
    "  features: none",
    "  its Aivi can't save, release or read templates for this computer (update Aivi there, or use a token)",
  ]);
  assert.deepEqual(phoneLines({ device: { name: "Evil\u001b]52;c;aGk=\u0007" }, app: { version: "2‮.6" }, spec: [1], connectedAt, templates: { api: "x" } }).slice(0, 2), [
    `phone: Evil\\u001b]52;c;aGk=\\u0007 since ${connectedAt}`,
    "  renders with Aivi 2\\u202e.6",
  ], "made safe for a terminal");
  assert.deepEqual(phoneLines(null), ["phone: not connected"]);

  // Save and Release Without Asking, as the phone last said; nothing until it says.
  const now = Date.parse("2026-12-15T14:03:00.000Z");
  const asks = (confirmations: PhoneInfo["confirmations"]) => phoneLines({ ...sam, spec: [1], templates: { api: "x" }, connectedAt, confirmations }, now).slice(3);
  assert.deepEqual(asks(undefined), []);
  assert.deepEqual(asks({ ask: true }), ["  saves and releases: asked on the phone"]);
  assert.deepEqual(asks({ ask: false, until: new Date(now + (7 * 60 + 12) * 60_000).toISOString() }),
    ["  saves and releases: without asking for 7 h 12 min more (Save and Release Without Asking, on in Aivi on the phone)"]);
  assert.deepEqual(asks({ ask: false, until: new Date(now - 1).toISOString() }), ["  saves and releases: asked on the phone"], "its time is up");
  assert.deepEqual(asks({ ask: false }), ["  saves and releases: asked on the phone"], "no end: never taken as on");
  assert.equal(timeLeft(8 * 3600_000), "8 h");
  assert.equal(timeLeft(45 * 60_000 - 1), "45 min");
  assert.equal(timeLeft(1), "1 min");
  assert.equal(withoutAsking({ confirmations: { ask: false, until: new Date(now + 60_000).toISOString() } }, now), 60_000);
  assert.equal(withoutAsking({ confirmations: { ask: false, until: "not a date" } }, now), undefined);
  assert.equal(withoutAsking({}, now), undefined);
});

test("status says which Aivi build renders, and never the pairing link; render, dev and the update notes name the build", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-cli-")));
  const env = { ...process.env, AIVI_CONFIG_DIR: join(dir, "config") };
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const template = join(dir, "card.json");
  const card = (text: string) => JSON.stringify({
    inputs: { type: "object", properties: { room: { type: "string" } } },
    default_scenario: "Day", scenarios: { Day: { values: { room: "Office" } }, Night: { values: { room: "Bedroom" } } },
    families: ["system_small"], body: { type: "text", text },
  });
  writeFileSync(template, card("{room}"));
  const serve = spawn(process.execPath, [BIN, "serve", "--json", "--no-bonjour", "--no-qr", "--bind", "127.0.0.1", "--host", "127.0.0.1"], { env });
  t.after(() => serve.kill());
  const listening = await lines(serve)();
  const port = Number(listening.port);
  const saved = JSON.parse(readFileSync(join(dir, "config", "preview.json"), "utf8"));
  const secret = fromB64url(saved.secret, 32)!;
  const fragment = String(listening.url).split("#")[1]!;
  const leaks = (text: string) => text.includes(saved.secret) || text.includes(fragment) || text.includes("aivi-preview://");
  const features = ["at", "limited_island", "samples", "eval", "locale", "whole_island"];
  const phone = new FakePhone({
    port, secret, pq: true, device: { name: "Sam's iPhone", model: "iPhone18,1", system: "iOS 27.0.1" },
    ready: { app: { version: "2.6.0", build: "1388" }, features, templates: { api: "https://api.getaivi.app" } },
  });
  await phone.connect();
  t.after(() => phone.close());

  // The text: the phone, its model and iOS, the build that renders and what it can draw.
  let r = await run(env, ["status"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^serving on port \d+ \(pid \d+\), pairing [0-9a-f]{16}\nphone: Sam's iPhone \(iPhone18,1, iOS 27\.0\.1\) since \S+\n {2}renders with Aivi 2\.6\.0 \(1388\)\n {2}features: at, limited_island, samples, eval, locale, whole_island\nsessions: none yet\nlogin: /);
  assert.ok(!leaks(r.stdout + r.stderr), "no pairing secret in the text");

  // The JSON: the phone's device, app and features, picked field by field, never the link.
  r = await run(env, ["status", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(!leaks(r.stdout + r.stderr), "no pairing secret in the JSON");
  const status = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(status), ["status", "running", "port", "serverId", "name", "phone", "pid", "features", "drafts", "sessions", "login"]);
  assert.deepEqual(status.phone.device, { name: "Sam's iPhone", model: "iPhone18,1", system: "iOS 27.0.1" });
  assert.deepEqual(status.phone.app, { version: "2.6.0", build: "1388" });
  assert.deepEqual(status.phone.features, features);
  // --wait answers the same object.
  r = await run(env, ["status", "--wait", "5", "--json"]);
  assert.ok(!leaks(r.stdout + r.stderr));
  assert.equal("url" in JSON.parse(r.stdout), false);

  // The code moved to `aivi pair`: --qr says so, and prints nothing secret.
  r = await run(env, ["status", "--qr", "--json"]);
  assert.equal(r.code, 2);
  assert.equal(JSON.parse(r.stdout).error.next, "aivi pair");
  assert.match(JSON.parse(r.stdout).error.message, /never shows the pairing code.*`aivi pair` prints it/);
  assert.ok(!leaks(r.stdout + r.stderr));
  r = await run(env, ["status", "--qr"]);
  assert.equal(r.code, 2);
  assert.ok(!leaks(r.stdout + r.stderr));

  // render names the build once, beside the phone; a sweep of scenarios says it on the first only.
  r = await run(env, ["render", template]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^card\.json: ok, \d+ ms on Sam's iPhone \(Aivi 2\.6\.0 \(1388\), iOS 27\.0\.1\)\n/);
  r = await run(env, ["render", template, "--scenario", "all"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^card\.json \(scenario "Day"\): ok, \d+ ms on Sam's iPhone \(Aivi 2\.6\.0 \(1388\), iOS 27\.0\.1\)\ncard\.json \(scenario "Night"\): ok, \d+ ms on Sam's iPhone\n/);

  // dev: the first headline names the build, the next ones only the phone.
  const watch = spawn(process.execPath, [BIN, "dev", template], { env });
  t.after(() => watch.kill());
  let printed = "";
  watch.stdout.on("data", (c) => (printed += c));
  const headlines = async (n: number) => {
    const deadline = Date.now() + 10_000;
    while ((printed.match(/^card\.json: /gm)?.length ?? 0) < n && Date.now() < deadline) await new Promise((res) => setTimeout(res, 50));
    return printed.split("\n").filter((l) => l.startsWith("card.json: "));
  };
  assert.match((await headlines(1))[0]!, /ms on Sam's iPhone \(Aivi 2\.6\.0 \(1388\), iOS 27\.0\.1\)$/);
  await new Promise((res) => setTimeout(res, 400)); // let the folder watch settle
  writeFileSync(template, card("{room}!"));
  const both = await headlines(2);
  assert.equal(both.length >= 2, true, printed);
  assert.match(both[1]!, /ms on Sam's iPhone$/);
  watch.kill("SIGINT");
  await exited(watch);
  phone.close();
  await phone.waitClosed();

  // An app that sends part of `app`, no name and no features: what is there is shown, and the
  // update notes say which Aivi the phone runs.
  const partial = new FakePhone({ port, secret, pq: true, device: { model: "iPhone18,1" }, ready: { app: { version: "2.6.0" } } });
  await partial.connect();
  r = await run(env, ["status"]);
  assert.match(r.stdout, /\nphone: iPhone18,1 since \S+\n {2}renders with Aivi 2\.6\.0\n {2}features: none\n {2}Aivi 2\.6\.0 can't save, release or read templates for this computer \(update Aivi there, or use a token\)\n/);
  r = await run(env, ["render", template, "--at", "+1h", "--json"]);
  assert.equal(r.code, 3, r.stdout);
  assert.equal(JSON.parse(r.stdout).error.code, "unsupported");
  assert.equal(JSON.parse(r.stdout).error.message, "the connected phone runs Aivi 2.6.0, which can't draw at another time (--at); update Aivi on it");
  r = await run(env, ["render", template]);
  assert.match(r.stdout, /^card\.json: ok, \d+ ms on iPhone18,1 \(Aivi 2\.6\.0\)\n/);
  partial.close();
  await partial.waitClosed();

  // An app that sends no `app` at all: nothing invented, the notes as before.
  const quiet = new FakePhone({ port, secret, pq: true, device: {}, ready: { app: undefined } });
  await quiet.connect();
  t.after(() => quiet.close());
  r = await run(env, ["status"]);
  assert.match(r.stdout, /\nphone: unnamed since \S+\n {2}renders with Aivi \(the app sent no version or build\)\n {2}features: none\n {2}its Aivi can't save/);
  r = await run(env, ["status", "--json"]);
  assert.deepEqual(JSON.parse(r.stdout).phone.app, {});
  r = await run(env, ["render", template, "--at", "+1h", "--json"]);
  assert.equal(JSON.parse(r.stdout).error.message, "the connected phone's Aivi can't draw at another time (--at); update Aivi on it");
  r = await run(env, ["render", template]);
  assert.match(r.stdout, /^card\.json: ok, \d+ ms on the phone\n/);
  serve.kill("SIGTERM");
  await exited(serve);
});

test("a config directory the system refuses: a clear message that names AIVI_CONFIG_DIR, no stack trace", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-cli-")));
  const locked = join(dir, "locked");
  mkdirSync(locked);
  chmodSync(locked, 0o500);
  t.after(() => { chmodSync(locked, 0o700); rmSync(dir, { recursive: true, force: true }); });
  const env: NodeJS.ProcessEnv = { ...process.env, XDG_CONFIG_HOME: join(locked, "config") };
  delete env.AIVI_CONFIG_DIR;
  for (const args of [["status", "--json"], ["pair", "--json"], ["serve", "--json", "--no-bonjour"], ["logout", "--json"]]) {
    const r = await run(env, args);
    assert.equal(r.code, 2, args.join(" "));
    const e = JSON.parse(r.stdout.trim().split("\n").at(-1)!).error;
    assert.equal(e.code, "config_dir", args.join(" "));
    assert.match(e.message, /AIVI_CONFIG_DIR/);
    assert.ok(e.message.includes(join(locked, "config", "aivi")));
  }
  let r = await run(env, ["pair"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /^cannot create or open the aivi config directory .*: EACCES/);
  assert.ok(!/\n\s+at /.test(r.stderr), "no stack trace");
  assert.ok(!r.stderr.includes("Usage") && !r.stderr.includes("aivi serve ["), "no usage text: the command line was fine");
  r = await run({ ...env, AIVI_CONFIG_DIR: join(locked, "mine") }, ["status"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /^cannot create or open AIVI_CONFIG_DIR \(/);
});

test("asset files: render warns about one over 128 KiB; dev sends the draft again when a sprite changes", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-cli-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, AIVI_CONFIG_DIR: join(dir, "config") };
  const template = join(dir, "card.json");
  const sprite = join(dir, "cat.png");
  writeFileSync(template, JSON.stringify({ body: { type: "image", source: { asset: "cat", alt: "A cat" }, interpolation: "none" }, assets: { cat: { file: "cat.png" } } }));
  writeFileSync(sprite, Buffer.concat([PNG, Buffer.alloc(140 * 1024, 1)]));
  const serve = spawn(process.execPath, [BIN, "serve", "--json", "--no-bonjour", "--no-qr", "--bind", "127.0.0.1", "--host", "127.0.0.1"], { env });
  t.after(() => serve.kill());
  const listening = await lines(serve)();
  const secret = fromB64url(JSON.parse(readFileSync(join(dir, "config", "preview.json"), "utf8")).secret, 32)!;
  const phone = new FakePhone({ port: Number(listening.port), secret, ready: { features: ["samples", "assets"] } });
  await phone.connect();
  t.after(() => phone.close());

  let r = await run(env, ["render", template, "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.largeAssets.map((l: { assets: string[]; file: string }) => [l.assets, l.file]), [[["cat"], "cat.png"]]);
  const first = phone.received.filter((m) => m.type === "draft").at(-1)!;
  assert.deepEqual(Object.keys(first.samples as object), ["cat.png"]);
  r = await run(env, ["render", template]);
  assert.match(r.stdout, /\n  warning: asset cat: cat\.png is 141 KiB; .*\(media_invalid\)/);

  // dev: a re-exported sprite is drawn again, with its new hash.
  writeFileSync(sprite, Buffer.concat([PNG, Buffer.alloc(100, 2)]));
  const watch = spawn(process.execPath, [BIN, "dev", template, "--json"], { env });
  const watched = lines(watch);
  const one = await watched();
  assert.equal(one.status, "ok");
  assert.equal(one.largeAssets, undefined, "a small sprite: no warning");
  const hashOf = () => (phone.received.filter((m) => m.type === "draft").at(-1)!.samples as Record<string, { sha256: string }>)["cat.png"]!.sha256;
  const before = hashOf();
  await new Promise((res) => setTimeout(res, 400)); // let the folder watch settle
  writeFileSync(sprite, Buffer.concat([PNG, Buffer.alloc(100, 3)]));
  const two = await watched();
  assert.equal(two.status, "ok");
  assert.notEqual(hashOf(), before, "the changed sprite went with the new draft");
  watch.kill("SIGINT");
  await signalled(watch, 0);

  // An Aivi without assets: refused, with the update to make.
  phone.close();
  const old = new FakePhone({ port: Number(listening.port), secret, ready: { features: ["samples"] } });
  await old.connect();
  t.after(() => old.close());
  r = await run(env, ["render", template, "--json"]);
  assert.equal(r.code, 3, r.stdout);
  assert.equal(JSON.parse(r.stdout).error.code, "unsupported");
  assert.match(JSON.parse(r.stdout).error.message, /update Aivi on your phone to preview a template's pictures/);
});
