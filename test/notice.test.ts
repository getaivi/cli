// Notices (notice.ts): the daily check in the background, the notice
// once on stderr, on every --json answer, and never in the way.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CHECK_EVERY_MS, LOCK_FILE, NOTICE_FILE, NOTICE_ID_MAX, checkDue, currentNotice, noticesOff, parseNotice, withNotice, type NoticeCache } from "../src/notice.ts";
import { VERSION } from "../src/server.ts";

const BIN = fileURLToPath(new URL("../bin/aivi.js", import.meta.url));
const NOTICE = { id: "remote-mcp", message: "Aivi now works in Claude, ChatGPT and other AI apps.", url: "https://mcp.getaivi.app/" };

function run(env: NodeJS.ProcessEnv, args: string[]): Promise<{ code: number; stdout: string; stderr: string; ms: number }> {
  const start = Date.now();
  return new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], { env }, (error, stdout, stderr) =>
      resolve({ code: error ? (typeof error.code === "number" ? error.code : 99) : 0, stdout, stderr, ms: Date.now() - start }));
  });
}

/** A stand-in for the API's `GET /cli/notice`; `answer` decides each reply. */
async function fakeApi(answer: (req: IncomingMessage, res: ServerResponse) => void) {
  const requests: IncomingMessage[] = [];
  const server = createServer((req, res) => { requests.push(req); answer(req, res); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = () => { server.closeAllConnections(); return new Promise<void>((r) => server.close(() => r())); };
  return { url, requests, close };
}

const json = (body: unknown) => (_req: IncomingMessage, res: ServerResponse) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

async function until(what: string, ok: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/**
 * Waits until no background check is writing in `config`: no lock and no
 * temporary file for 300 ms in a row. A check whose answer the test waited
 * for writes within milliseconds of it, so this is the tail end only.
 */
async function settled(config: string): Promise<void> {
  const busy = () => { try { return readdirSync(config).some((f) => f === LOCK_FILE || f.endsWith(".tmp")); } catch { return false; } };
  const deadline = Date.now() + 10_000;
  let quietSince = Date.now();
  while (Date.now() - quietSince < 300 && Date.now() < deadline) {
    if (busy()) quietSince = Date.now();
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Removes `dir` once the checks writing in it are done (a removal racing a write fails with ENOTEMPTY). */
async function cleanup(dir: string, config: string): Promise<void> {
  await settled(config);
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

function setup(t: { after: (fn: () => unknown) => void }, api: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-notice-")));
  const config = join(dir, "config");
  t.after(() => cleanup(dir, config));
  const env: NodeJS.ProcessEnv = { ...process.env, AIVI_CONFIG_DIR: config, AIVI_API_URL: api };
  delete env.AIVI_NO_NOTICE;
  delete env.DO_NOT_TRACK;
  delete env.CI;
  delete env.AIVI_TOKEN;
  const cachePath = join(config, NOTICE_FILE);
  const cache = () => (existsSync(cachePath) ? (JSON.parse(readFileSync(cachePath, "utf8")) as NoticeCache) : undefined);
  const setCache = (c: NoticeCache) => writeFileSync(cachePath, JSON.stringify(c), { mode: 0o600 });
  return { env, cache, setCache, configDir: config };
}

test("the daily check, the notice once on stderr and on every --json answer", async (t) => {
  let body: unknown = { notice: NOTICE };
  const api = await fakeApi((req, res) => json(body)(req, res));
  t.after(api.close);
  const { env, cache, setCache } = setup(t, api.url);

  // The first command starts the check and does not wait for it.
  let r = await run({ ...env, AIVI_TOKEN: "aivi_" + "x".repeat(40) }, ["stop", "--json"]);
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.stdout), { status: "ok", stopped: false });
  await until("the check", () => api.requests.length === 1 && cache()?.notice?.id === NOTICE.id);
  const req = api.requests[0]!;
  assert.equal(req.url, `/cli/notice?version=${VERSION}`);
  assert.equal(req.headers.authorization, undefined, "the notice is fetched without the token");
  assert.equal(req.headers["user-agent"], `aivi-cli/${VERSION}`);

  // From the next command on, every --json answer carries it, with no new request.
  for (let i = 0; i < 2; i++) {
    r = await run(env, ["stop", "--json"]);
    assert.deepEqual(JSON.parse(r.stdout), { status: "ok", stopped: false, notice: NOTICE });
  }
  // Errors are answers too.
  for (const args of [["template", "view", "--json"], ["stop", "--bogus", "--json"], ["skill", "path", "--json"],
    ["guide", "--json"], ["guide", "--bogus", "--json"], ["setup", "--no-skills", "--no-pair", "--no-render", "--json"], ["setup", "--bogus", "--json"]]) {
    r = await run(env, args);
    assert.deepEqual(JSON.parse(r.stdout).notice, NOTICE, args.join(" "));
  }
  // Help and --version stay as they are: no notice, no check, nothing marked shown.
  r = await run(env, ["--version"]);
  assert.equal(r.stdout, `${VERSION}\n`);
  for (const args of [["pair", "--help"], ["skill", "--help"], ["skill", "install", "--help"], ["template", "--help"], ["help"], ["help", "render"], ["stop", "--help"], ["guide", "--help"], ["setup", "--help"]]) {
    r = await run(env, args);
    assert.equal(r.code, 0, args.join(" "));
    assert.doesNotMatch(r.stdout + r.stderr, /Aivi now works/, args.join(" "));
  }
  assert.deepEqual(cache()!.shown, []);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(api.requests.length, 1, "at most one check a day");

  // A person sees it once, after the command's own output.
  r = await run(env, ["stop"]);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, `no preview server was running\n\nAivi: ${NOTICE.message}\n  ${NOTICE.url}\n`);
  r = await run(env, ["stop"]);
  assert.equal(r.stderr, "no preview server was running\n");
  assert.deepEqual(cache()!.shown, [NOTICE.id]);
  // --json keeps carrying it after it was shown.
  r = await run(env, ["stop", "--json"]);
  assert.deepEqual(JSON.parse(r.stdout).notice, NOTICE);

  // A day later the check runs again; the notice is gone from the server, so from the answers too.
  body = { notice: null };
  setCache({ ...cache()!, checkedAt: Date.now() - CHECK_EVERY_MS - 1 });
  r = await run(env, ["stop", "--json"]);
  assert.deepEqual(JSON.parse(r.stdout).notice, NOTICE, "the saved one until the check lands");
  await until("the second check", () => api.requests.length === 2 && cache()?.notice === null);
  r = await run(env, ["stop", "--json"]);
  assert.deepEqual(JSON.parse(r.stdout), { status: "ok", stopped: false });

  // A new notice is shown once too; the old id is still remembered.
  body = { notice: { ...NOTICE, id: "next", url: null } };
  setCache({ ...cache()!, checkedAt: 0 });
  await run(env, ["stop", "--json"]);
  await until("the third check", () => cache()?.notice?.id === "next");
  r = await run(env, ["stop"]);
  assert.equal(r.stderr, `no preview server was running\n\nAivi: ${NOTICE.message}\n`);
  assert.deepEqual(cache()!.shown, [NOTICE.id, "next"]);
});

test("a notice fetched by another CLI version is not shown, and is checked again", async (t) => {
  const api = await fakeApi(json({ notice: { ...NOTICE, id: "fresh" } }));
  t.after(api.close);
  const { env, setCache, cache, configDir } = setup(t, api.url);
  mkdirSync(configDir, { mode: 0o700 });
  setCache({ version: 2, api: api.url, cli: "0.0.1", checkedAt: Date.now(), notice: NOTICE, shown: [] });
  const r = await run(env, ["stop", "--json"]);
  assert.equal(JSON.parse(r.stdout).notice, undefined);
  await until("the check for this version, saved", () => api.requests.length === 1 && cache()?.notice?.id === "fresh");
  assert.equal(cache()!.cli, VERSION);
});

test("AIVI_NO_NOTICE, DO_NOT_TRACK and CI turn notices off: no request, no notice", async (t) => {
  const api = await fakeApi(json({ notice: NOTICE }));
  t.after(api.close);
  const { env, setCache } = setup(t, api.url);
  await run({ ...env, AIVI_NO_NOTICE: "1" }, ["stop", "--json"]);
  await run({ ...env, DO_NOT_TRACK: "1" }, ["stop", "--json"]);
  await run({ ...env, CI: "true" }, ["stop", "--json"]);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(api.requests.length, 0);
  // Even one already saved.
  setCache({ version: 2, api: api.url, cli: VERSION, checkedAt: Date.now(), notice: NOTICE, shown: [] });
  for (const off of [{ AIVI_NO_NOTICE: "1" }, { DO_NOT_TRACK: "1" }, { CI: "1" }]) {
    let r = await run({ ...env, ...off }, ["stop", "--json"]);
    assert.equal(JSON.parse(r.stdout).notice, undefined);
    r = await run({ ...env, ...off }, ["stop"]);
    assert.equal(r.stderr, "no preview server was running\n");
  }
  assert.equal(api.requests.length, 0);
});

test("a server that hangs, fails or answers nonsense never slows or fails a command", async (t) => {
  const answers: ((req: IncomingMessage, res: ServerResponse) => void)[] = [
    () => { /* never answers */ },
    (_req, res) => { res.writeHead(500); res.end("{}"); },
    (_req, res) => { res.writeHead(200); res.end("not json"); },
    json({ notice: { id: "", message: "x" } }),
    json({ notice: { id: "ok", message: "x", url: "http://plain.example" } }),
    json({ notice: { id: "ok", message: "x".repeat(20_000) } }),
    json(["not", "an", "object"]),
  ];
  for (const answer of answers) {
    const api = await fakeApi(answer);
    // Closed even when an assertion below fails, so a failure never leaves the test file hanging.
    t.after(api.close);
    const { env, cache } = setup(t, api.url);
    const r = await run(env, ["stop", "--json"]);
    assert.equal(r.code, 0);
    assert.deepEqual(JSON.parse(r.stdout), { status: "ok", stopped: false });
    assert.ok(r.ms < 4_000, `the command took ${r.ms} ms`);
    await until("the check", () => api.requests.length === 1);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(cache()?.notice ?? null, null);
    const again = await run(env, ["stop"]);
    assert.equal(again.stderr, "no preview server was running\n");
    await api.close();
  }
  // Nothing listening at all.
  const gone = await fakeApi(json({}));
  await gone.close();
  const { env } = setup(t, gone.url);
  const r = await run(env, ["stop", "--json"]);
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.stdout), { status: "ok", stopped: false });
});

test("a config directory notices can't use changes nothing", { skip: process.platform === "win32" }, async (t) => {
  const api = await fakeApi(json({ notice: NOTICE }));
  t.after(api.close);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-notice-")));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  // A file where the directory should be.
  const config = join(dir, "config");
  writeFileSync(config, "");
  const env: NodeJS.ProcessEnv = { ...process.env, AIVI_CONFIG_DIR: config, AIVI_API_URL: api.url };
  delete env.AIVI_NO_NOTICE;
  delete env.DO_NOT_TRACK;
  delete env.CI;
  const r = await run(env, ["skill", "path", "--json"]);
  assert.equal(r.code, 0);
  assert.equal(JSON.parse(r.stdout).status, "ok");
  assert.equal(JSON.parse(r.stdout).notice, undefined);
});

test("parseNotice keeps what the backend sends, with an id, a message and an https link or none", () => {
  assert.deepEqual(parseNotice(NOTICE), NOTICE);
  assert.deepEqual(parseNotice({ id: "a", message: "b" }), { id: "a", message: "b", url: null });
  // The backend decides what a notice may be: an id with a space, or a long message, is printed as sent.
  assert.deepEqual(parseNotice({ id: "a b", message: "m".repeat(2000) }), { id: "a b", message: "m".repeat(2000), url: null });
  assert.ok(parseNotice({ id: "\u{1F389}".repeat(NOTICE_ID_MAX), message: "b" }), "the id's length in code points");
  for (const bad of [null, [], "x", { id: "a" }, { message: "b" }, { id: "", message: "b" }, { id: 3, message: "b" },
    { id: "a", message: "" }, { id: "a", message: "  " }, { id: "a", message: "b", url: "javascript:alert(1)" }, { id: "a", message: "b", url: "http://x.example" },
    { id: "a", message: "b", url: "not a url" }, { id: "a", message: "b", url: 3 }, { id: "x".repeat(NOTICE_ID_MAX + 1), message: "b" }])
    assert.equal(parseNotice(bad), undefined, JSON.stringify(bad));
});

test("checkDue, currentNotice, noticesOff and withNotice", () => {
  const now = 1_800_000_000_000;
  const api = "https://api.getaivi.app";
  const cache: NoticeCache = { version: 2, api, cli: VERSION, checkedAt: now - 1000, notice: NOTICE, shown: [] };
  assert.equal(checkDue(undefined, api, now), true);
  assert.equal(checkDue(cache, api, now), false);
  assert.equal(checkDue({ ...cache, checkedAt: now - CHECK_EVERY_MS }, api, now), true);
  assert.equal(checkDue({ ...cache, checkedAt: now + 60_000 }, api, now), true, "a clock that went back");
  assert.equal(checkDue({ ...cache, cli: "0.0.1" }, api, now), true);
  assert.equal(checkDue(cache, "http://localhost:8000", now), true);
  assert.deepEqual(currentNotice(cache, api), NOTICE);
  assert.equal(currentNotice({ ...cache, cli: "0.0.1" }, api), null);
  assert.equal(currentNotice(cache, "http://localhost:8000"), null);
  assert.equal(noticesOff({}), false);
  assert.equal(noticesOff({ AIVI_NO_NOTICE: "0", CI: "false" }), false);
  assert.equal(noticesOff({ AIVI_NO_NOTICE: "1" }), true);
  assert.equal(noticesOff({ DO_NOT_TRACK: "1" }), true);
  assert.equal(noticesOff({ DO_NOT_TRACK: "0" }), false);
  assert.equal(noticesOff({ CI: "true" }), true);
  // Nothing current in this process: answers pass through unchanged.
  const answer = { status: "ok" };
  assert.equal(withNotice(answer), answer);
});

test("a notice from another API is not shown there, and that API is checked; the ids shown stay shown", async (t) => {
  const old = await fakeApi(json({ notice: NOTICE }));
  t.after(old.close);
  const other = await fakeApi(json({ notice: { ...NOTICE, id: "other" } }));
  t.after(other.close);
  const { env, cache } = setup(t, old.url);
  await run(env, ["stop", "--json"]);
  await until("the first API's check", () => cache()?.notice?.id === NOTICE.id);
  await run(env, ["stop"]); // shown once
  assert.deepEqual(cache()!.shown, [NOTICE.id]);

  const moved = { ...env, AIVI_API_URL: other.url };
  let r = await run(moved, ["stop", "--json"]);
  assert.equal(JSON.parse(r.stdout).notice, undefined, "the old API's notice");
  await until("the other API's check, saved", () => other.requests.length === 1 && cache()?.notice?.id === "other");
  assert.equal(cache()!.api, other.url);
  assert.deepEqual(cache()!.shown, [NOTICE.id]);
  r = await run(moved, ["stop", "--json"]);
  assert.equal(JSON.parse(r.stdout).notice.id, "other");
  assert.equal(old.requests.length, 1);
});

test("commands at the same time start one check and show a notice once", async (t) => {
  const api = await fakeApi(json({ notice: NOTICE }));
  t.after(api.close);
  const { env, cache, setCache, configDir } = setup(t, api.url);
  mkdirSync(configDir, { mode: 0o700 });
  setCache({ version: 2, api: api.url, cli: VERSION, checkedAt: Date.now() - CHECK_EVERY_MS - 1, notice: null, shown: [] });
  await Promise.all(Array.from({ length: 8 }, () => run(env, ["stop", "--json"])));
  await until("the check", () => cache()?.notice?.id === NOTICE.id);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(api.requests.length, 1, "one check between them");

  const runs = await Promise.all(Array.from({ length: 8 }, () => run(env, ["stop"])));
  assert.equal(runs.filter((r) => r.stderr.includes(NOTICE.message)).length, 1, "shown once");
  for (const r of runs) assert.equal(r.code, 0);
  assert.deepEqual(cache()!.shown, [NOTICE.id]);
});

test("a held lock: the command skips the check and the notice and never waits; a dead holder's is taken over", async (t) => {
  const api = await fakeApi(json({ notice: { ...NOTICE, id: "after" } }));
  t.after(api.close);
  const { env, cache, setCache, configDir } = setup(t, api.url);
  mkdirSync(configDir, { mode: 0o700 });
  const lock = join(configDir, LOCK_FILE);
  // Held by a live process: this one.
  writeFileSync(lock, `${process.pid} held`, { mode: 0o600 });
  // Due, but the lock is held: no check.
  setCache({ version: 2, api: api.url, cli: VERSION, checkedAt: 0, notice: NOTICE, shown: [] });
  let r = await run(env, ["stop"]);
  assert.equal(r.code, 0);
  assert.ok(r.ms < 4_000, `the command took ${r.ms} ms`);
  assert.equal(r.stderr, "no preview server was running\n", "not shown while the lock is held");
  r = await run(env, ["stop", "--json"]);
  assert.deepEqual(JSON.parse(r.stdout).notice, NOTICE, "--json reads without the lock");
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(api.requests.length, 0);
  assert.equal(cache()!.checkedAt, 0);
  assert.deepEqual(cache()!.shown, []);

  // Left behind by a process that is gone: taken over.
  writeFileSync(lock, "999999999 dead", { mode: 0o600 });
  r = await run(env, ["stop"]);
  assert.match(r.stderr, /Aivi now works/);
  await until("the check, saved", () => api.requests.length === 1 && cache()?.notice?.id === "after");
  await until("the lock released", () => !existsSync(lock));
});
