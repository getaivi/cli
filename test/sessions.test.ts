// Develop sessions: several agents share one
// phone. The server keeps one line and one content number per session, sends
// renders offscreen, serves the sessions in turn, and tells a phone that keeps
// sessions what it lacks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { join, posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { MAX_SESSIONS, PreviewServer, PreviewError, QUEUE, SERVER_FEATURES, type RenderRequest, type RenderResult } from "../src/server.ts";
import { fromB64url, newSecret, type Message } from "../src/protocol.ts";
import { ControlClient, checkRequest, serveControl } from "../src/control.ts";
import { DEFAULT_SESSION, checkSessionTag, cleanName, sessionLabel, sessionName, templateDisplayName } from "../src/sessions.ts";
import { keepsSessions, needs, sessionLines, unsupported } from "../src/cli.ts";
import { FakePhone, defaultAnswer, type Draft } from "./fake-phone.ts";

/** What an app that keeps sessions says it does. */
const SESSIONS_APP = ["at", "limited_island", "samples", "as_aivi", "eval", "locale", "sessions", "cancel"];
/** An app from before sessions. */
const OLDER_APP = ["at", "limited_island", "samples", "as_aivi", "eval", "locale"];

async function server(options: Partial<ConstructorParameters<typeof PreviewServer>[0]> = {}) {
  const s = new PreviewServer({ secret: newSecret(), bind: "127.0.0.1", host: "127.0.0.1", bonjour: false, name: "test", ...options });
  await s.start();
  return s;
}

const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));
/** Waits for `ok`, at most `ms`. */
async function until(what: string, ok: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await tick(10);
  }
}
const rejectsWith = (p: Promise<unknown>, code: string) => assert.rejects(p, (e: PreviewError) => e instanceof PreviewError && e.code === code);

/** A draft of `text` in session `name` (none: as an older CLI sends it), from `file`. */
function draft(name: string | undefined, text: string, extra: Partial<RenderRequest> = {}, file = `/work/${name}/card.json`): RenderRequest {
  return {
    template: { body: { text } }, values: {}, renders: [],
    ...(name === undefined ? {} : { session: { name, template: `${name} template`, file } }), ...extra,
  };
}

/** A phone that keeps sessions; `hold` keeps drafts unanswered until released. */
function sessionsPhone(s: PreviewServer, options: Partial<ConstructorParameters<typeof FakePhone>[0]> = {}) {
  const drafts: Draft[] = [];
  const lists: Message[] = [];
  const cancels: number[] = [];
  const phone = new FakePhone({
    port: s.port, secret: s.secret, ready: { features: SESSIONS_APP },
    answer: (d, p) => { drafts.push(d); defaultAnswer(d, p); },
    onSessions: (m) => lists.push(m), onCancel: (m) => cancels.push(m.id as number),
    ...options,
  });
  return { phone, drafts, lists, cancels };
}

test("names: a short label that holds on every platform, from the flag, AIVI_SESSION, the worktree or the folder", () => {
  assert.equal(sessionLabel("Pixel Pet"), "pixel-pet");
  assert.equal(sessionLabel("  feat/Sauna heat!! "), "feat-sauna-heat");
  assert.equal(sessionLabel("Café Ünïcode"), "cafe-unicode");
  assert.equal(sessionLabel("..hidden.."), "hidden");
  assert.equal(sessionLabel("x".repeat(80))?.length, 48);
  assert.equal(sessionLabel(`${"a".repeat(47)}-b`), `${"a".repeat(47)}-`.replace(/-$/, ""), "never ends on a dash");
  // Device names Windows keeps, whatever the extension, are not used as they are.
  assert.equal(sessionLabel("CON"), "con-session");
  assert.equal(sessionLabel("lpt1"), "lpt1-session");
  assert.equal(sessionLabel("***"), undefined);
  assert.equal(sessionLabel(""), undefined);

  // macOS and Linux paths, taken apart as they are there (on any platform).
  const top = (dir: string) => (dir.startsWith("/repo/.worktrees/develop-sessions") ? "/repo/.worktrees/develop-sessions" : undefined);
  const path = posix;
  assert.deepEqual(sessionName({ flag: "Mine", env: "theirs", file: "/repo/.worktrees/develop-sessions/t.json", topLevel: top, path }), { name: "mine", from: "flag" });
  assert.deepEqual(sessionName({ env: "From Env", file: "/repo/.worktrees/develop-sessions/t.json", topLevel: top, path }), { name: "from-env", from: "env" });
  assert.deepEqual(sessionName({ env: "  ", file: "/repo/.worktrees/develop-sessions/a/b/t.json", topLevel: top, path }), { name: "develop-sessions", from: "worktree" });
  assert.deepEqual(sessionName({ file: "/repo/.worktrees/develop-sessions/t.json", topLevel: () => "/repo/.worktrees/develop-sessions/", path }), { name: "develop-sessions", from: "worktree" });
  assert.deepEqual(sessionName({ file: "/tmp/Sauna Heat/t.json", topLevel: () => undefined, path }), { name: "sauna-heat", from: "folder" });
  assert.deepEqual(sessionName({ flag: "!!!", topLevel: () => undefined }), { name: undefined, from: "flag" });
  // A real worktree: this checkout's own name.
  const here = sessionName({ file: fileURLToPath(import.meta.url) });
  assert.equal(here.from, "worktree");
  assert.match(here.name!, /^[a-z0-9][a-z0-9._-]*$/);
});

test("names from Windows paths, on every platform: git's top level in forward slashes, backslashes, drive letters", () => {
  const path = win32;
  // git prints a worktree's top level as `D:/...`; the template's folder is `D:\...`.
  const asked: string[] = [];
  const git = (dir: string) => {
    asked.push(dir);
    return dir.toLowerCase().startsWith("d:\\a\\aivi\\aivi\\.worktrees\\develop-sessions") ? "D:/a/aivi/aivi/.worktrees/develop-sessions" : undefined;
  };
  assert.deepEqual(sessionName({ file: "D:\\a\\aivi\\aivi\\.worktrees\\develop-sessions\\cli\\t.json", topLevel: git, path }), { name: "develop-sessions", from: "worktree" });
  assert.deepEqual(asked, ["D:\\a\\aivi\\aivi\\.worktrees\\develop-sessions\\cli"], "git is asked in the template's folder");
  // A file given with forward slashes, or a lowercase drive letter, is the same folder.
  assert.deepEqual(sessionName({ file: "d:/a/aivi/aivi/.worktrees/develop-sessions/t.json", topLevel: git, path }), { name: "develop-sessions", from: "worktree" });
  // A top level with a trailing separator, either way.
  assert.deepEqual(sessionName({ file: "C:\\work\\Pixel Pet\\pet.json", topLevel: () => "C:\\work\\Pixel Pet\\", path }), { name: "pixel-pet", from: "worktree" });
  assert.deepEqual(sessionName({ file: "C:\\work\\Pixel Pet\\pet.json", topLevel: () => "C:/work/Pixel Pet/", path }), { name: "pixel-pet", from: "worktree" });
  // Outside git: the folder, in a temporary folder's short (8.3) form too.
  assert.deepEqual(sessionName({ file: "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\aivi-x\\Sauna Heat\\t.json", topLevel: () => undefined, path }), { name: "sauna-heat", from: "folder" });
  // A drive's root names nothing: a worktree there is named after the folder, and a template there is `default`.
  assert.deepEqual(sessionName({ file: "E:\\Mine\\t.json", topLevel: () => "E:/", path }), { name: "mine", from: "folder" });
  assert.deepEqual(sessionName({ file: "E:\\t.json", topLevel: () => undefined, path }), { name: DEFAULT_SESSION, from: "folder" });
});

test("the template's display name: .aivi.json's name for the file, else the file's name in words", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-sessions-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(templateDisplayName(join(dir, "sauna-heat.json")), "Sauna Heat");
  assert.equal(templateDisplayName(join(dir, "pixel_pet.json")), "Pixel Pet");
  writeFileSync(join(dir, ".aivi.json"), JSON.stringify({ version: 1, templates: { "sauna-heat.json": { template_id: "x", api: "y", name: "Sauna Heat-up" } } }));
  assert.equal(templateDisplayName(join(dir, "sauna-heat.json")), "Sauna Heat-up");
  assert.equal(cleanName("Bad\u0007Name"), "Bad Name");
  assert.equal([...cleanName("x".repeat(300))].length, 128);
});

test("the control socket passes the session and --show on, and refuses a session that isn't one", () => {
  assert.deepEqual(checkRequest({ template: {}, session: { name: "pixel-pet", template: "Pixel Pet", file: "/w/t.json" }, show: true }).session,
    { name: "pixel-pet", template: "Pixel Pet", file: "/w/t.json" });
  assert.equal(checkRequest({ template: {}, show: true }).show, true);
  assert.equal("show" in checkRequest({ template: {}, show: "yes" }), false);
  assert.equal("session" in checkRequest({ template: {} }), false, "an older CLI: none");
  for (const session of [{ name: "Pixel Pet" }, { name: "" }, { name: "-x" }, "pixel-pet", { template: "x" }, null])
    assert.throws(() => checkRequest({ template: {}, session }), (e: PreviewError) => e.code === "invalid_request", JSON.stringify(session));
  assert.equal(checkSessionTag({ name: "a", template: "t".repeat(200) })?.template, undefined, "a name too long is left out");
});

test("two sessions don't collide: each its own content numbers, every draft says its session", async () => {
  const s = await server();
  const { phone, drafts } = sessionsPhone(s);
  await phone.connect();
  await s.render(draft("pixel-pet", "v1"));
  await s.render(draft("sauna-heat", "v1"));
  await s.render(draft("pixel-pet", "v2"));
  await s.render(draft("sauna-heat", "v1"));
  assert.deepEqual(drafts.map((d) => d.session), [
    { name: "pixel-pet", template: "pixel-pet template", seq: 1 },
    { name: "sauna-heat", template: "sauna-heat template", seq: 1 },
    { name: "pixel-pet", template: "pixel-pet template", seq: 2 },
    { name: "sauna-heat", template: "sauna-heat template" },
  ]);
  const list = s.sessionList();
  assert.deepEqual(list.map((x) => [x.name, x.seq, x.template]), [["pixel-pet", 2, "pixel-pet template"], ["sauna-heat", 1, "sauna-heat template"]]);
  // The file's path stays on this computer.
  assert.ok(phone.texts.every((t) => !t.includes("/work/")));
  await s.stop();
  phone.close();
});

test("renders don't drive the screen: the same content goes offscreen, a newer version is new content, --show puts it in front", async () => {
  const s = await server();
  const { phone, drafts } = sessionsPhone(s);
  await phone.connect();
  const sent = async (r: RenderRequest) => { await s.render(r); return drafts.at(-1)!.session; };
  assert.deepEqual(await sent(draft("pet", "v1")), { name: "pet", template: "pet template", seq: 1 });
  // A scenario sweep, another mode, another instant: the same template, drawn offscreen (no seq).
  assert.deepEqual(await sent(draft("pet", "v1", { scenario: "Night", values: { night: true } })), { name: "pet", template: "pet template" });
  assert.deepEqual(await sent(draft("pet", "v1", { renders: [{ family: "system_small", mode: "dark", image: true }] })), { name: "pet", template: "pet template" });
  assert.deepEqual(await sent(draft("pet", "v1", { at: "2026-12-09T10:00:00Z" })), { name: "pet", template: "pet template" });
  // A newer version of the file: new content, drawn in what the person picked.
  assert.deepEqual(await sent(draft("pet", "v2", { scenario: "Night" })), { name: "pet", template: "pet template", seq: 2 });
  // --show: the stage's own, in front, even for content it has.
  assert.deepEqual(await sent(draft("pet", "v2", { scenario: "Night", show: true })), { name: "pet", template: "pet template", seq: 3, base: true, show: true });
  // A dev watch's drafts are the stage's own (base), and keep the person's picks.
  assert.deepEqual(await sent(draft("pet", "v2", { watch: true })), { name: "pet", template: "pet template", seq: 4, base: true });
  // While that watch runs, a render of another file in the session is drawn offscreen, new content or not.
  assert.deepEqual(await sent(draft("pet", "probe", {}, "/work/pet/probe.json")), { name: "pet", template: "pet template" });
  // A render of the watched file itself is new content when it is.
  assert.deepEqual(await sent(draft("pet", "v3")), { name: "pet", template: "pet template", seq: 5 });
  await s.stop();
  phone.close();
});

test("an older app: no session field and no sessions list, every draft as before; an older CLI's drafts go in the default session", async () => {
  const s = await server();
  const drafts: Draft[] = [];
  const old = new FakePhone({ port: s.port, secret: s.secret, ready: { features: OLDER_APP }, answer: (d, p) => { drafts.push(d); defaultAnswer(d, p); } });
  await old.connect();
  const result = await s.render(draft("pixel-pet", "v1"));
  assert.equal("session" in drafts[0], false);
  assert.ok(!old.received.some((m) => m.type === "sessions"));
  assert.equal(result.session, "pixel-pet");
  assert.equal("onScreen" in result, false, "an older app shows every draft");
  old.close();
  await old.waitClosed();

  const { phone, drafts: seen } = sessionsPhone(s);
  await phone.connect();
  const fromOlderCli = await s.render(draft(undefined, "v1"));
  assert.deepEqual(seen[0].session, { name: DEFAULT_SESSION, seq: 1 });
  assert.equal(fromOlderCli.session, DEFAULT_SESSION);
  await s.stop();
  phone.close();
});

test("the sessions list: after welcome and before any draft, again when it changes, with the run", async () => {
  const s = await server();
  const { phone, lists } = sessionsPhone(s);
  await phone.connect();
  // The list follows the welcome, maybe in a later read.
  await until("the sessions list", () => lists.length > 0);
  assert.deepEqual(phone.received.map((m) => m.type), ["welcome", "sessions"]);
  assert.deepEqual(lists[0], { type: "sessions", run: s.run, sessions: [] });
  await s.render(draft("pixel-pet", "v1", { watch: true }));
  const second = lists.at(-1)!.sessions as Record<string, unknown>[];
  assert.equal(second.length, 1);
  assert.deepEqual({ ...second[0], changed: typeof second[0].changed }, { name: "pixel-pet", template: "pixel-pet template", seq: 1, changed: "string", watching: true });
  // Before the draft, so a phone that shows nothing yet picks it and says so.
  const order = phone.received.map((m) => m.type);
  assert.ok(order.lastIndexOf("sessions") < order.indexOf("draft"));
  // Nothing changed: not sent again.
  const count = lists.length;
  await s.render(draft("pixel-pet", "v1", { scenario: "Night" }));
  assert.equal(lists.length, count);
  await s.stop();
  phone.close();
});

test("session_shown: the server sends the session's content again to a phone that lacks it, once per seq", async () => {
  const s = await server();
  const first = sessionsPhone(s);
  await first.phone.connect();
  await s.render(draft("pet", "v1", { watch: true, values: { mood: "happy" }, scenario: "Happy" }));
  await s.render(draft("pet", "v2", { values: { mood: "sad" }, scenario: "Sad" }));
  await s.render(draft("tides", "t1"));
  first.phone.close();
  await first.phone.waitClosed();

  // The app was restarted: it holds nothing, and shows the session it showed before.
  const again = sessionsPhone(s);
  await again.phone.connect();
  again.phone.send({ type: "session_shown", session: "pet", seq: 0 });
  const deadline = Date.now() + 2000;
  while (!again.drafts.length && Date.now() < deadline) await tick(10);
  assert.equal(again.drafts.length, 1);
  const replay = again.drafts[0];
  // The latest template, with the values, instant and scenario of the last base draft; no pictures asked back.
  assert.deepEqual({ template: replay.template, values: replay.values, renders: replay.renders, scenario: (replay as { scenario?: string }).scenario, session: replay.session },
    { template: { body: { text: "v2" } }, values: { mood: "happy" }, renders: [], scenario: "Happy", session: { name: "pet", template: "pet template", seq: 2, base: true } });
  assert.equal(s.sessionList().find((x) => x.name === "pet")?.shown, true);
  // Holding it now: nothing more. Switching to a session it holds: nothing either.
  again.phone.send({ type: "session_shown", session: "pet", seq: 2 });
  again.phone.send({ type: "session_shown", session: "nobody", seq: 0 });
  await tick(150);
  assert.equal(again.drafts.length, 1);
  // A phone that can't take it isn't sent it again on that connection, until it says so again.
  const refusing = sessionsPhone(s, { answer: (d, p) => { refusing.drafts.push(d); p.send({ type: "error", id: d.id, code: "render_failed", message: "no" }); } });
  again.phone.close();
  await again.phone.waitClosed();
  await refusing.phone.connect();
  refusing.phone.send({ type: "session_shown", session: "tides", seq: 0 });
  await tick(150);
  await tick(150);
  assert.equal(refusing.drafts.length, 1, "sent once");
  // Malformed: closes the connection.
  refusing.phone.send({ type: "session_shown", session: "Not A Name", seq: 0 });
  assert.equal((await refusing.phone.waitClosed()).code, 4400);
  await s.stop();
});

test("fairness: the sessions take turns, each in its own order", async () => {
  const s = await server();
  const order: string[] = [];
  const { phone } = sessionsPhone(s, { answer: async (d, p) => { order.push(`${d.session!.name}:${(d.template as { body: { text: string } }).body.text}`); await tick(15); defaultAnswer(d, p); } });
  await phone.connect();
  // One agent sweeps nine scenarios; another asks once, just after.
  const sweep = Array.from({ length: 6 }, (_, i) => s.render(draft("sweep", `s${i}`)));
  await tick(5);
  const other = s.render(draft("other", "o1"));
  await Promise.all([...sweep, other]);
  assert.deepEqual(order.filter((x) => x.startsWith("sweep")), ["sweep:s0", "sweep:s1", "sweep:s2", "sweep:s3", "sweep:s4", "sweep:s5"], "in order within the session");
  assert.ok(order.indexOf("other:o1") <= 2, `the other session waited behind the sweep: ${order.join(", ")}`);
  await s.stop();
  phone.close();
});

test("busy: 8 waiting per session and 32 in all, with a retry hint", async () => {
  const s = await server();
  const { phone } = sessionsPhone(s, { answer: () => {} }); // never answers: the first stays on the phone
  await phone.connect();
  const all: Promise<RenderResult>[] = [];
  const keep = (p: Promise<RenderResult>) => { all.push(p); p.catch(() => {}); return p; };
  keep(s.render(draft("a", "first")));
  await tick(20);
  for (let i = 0; i < QUEUE.perSession; i++) keep(s.render(draft("a", `a${i}`)));
  await assert.rejects(s.render(draft("a", "one too many")), (e: PreviewError) => e.code === "busy" && e.details?.retryAfterMs === QUEUE.retryAfterMs && /session a/.test(e.message));
  // Other sessions still get in, up to 32 waiting in all.
  for (const name of ["b", "c", "d"]) for (let i = 0; i < QUEUE.perSession; i++) keep(s.render(draft(name, `${name}${i}`)));
  await assert.rejects(s.render(draft("e", "e0")), (e: PreviewError) => e.code === "busy" && e.details?.retryAfterMs === QUEUE.retryAfterMs);
  assert.equal(s.sessionList().length, 1, "only sessions with content are listed");
  await s.stop();
  await Promise.allSettled(all);
  phone.close();
});

test("32 sessions at most: an idle one makes room for a new one; with every one in use, a new one is refused busy", async () => {
  const s = await server();
  const { phone } = sessionsPhone(s, { answer: () => {} }); // never answers: each session's request stays
  await phone.connect();
  const all: Promise<RenderResult>[] = [];
  const keep = (p: Promise<RenderResult>) => { all.push(p); p.catch(() => {}); return p; };
  for (let i = 0; i < MAX_SESSIONS; i++) keep(s.render(draft(`s${i}`, "waits")));
  await tick(20);
  await assert.rejects(s.render(draft("one-more", "no room")), (e: PreviewError) => e.code === "busy" && e.details?.retryAfterMs === QUEUE.retryAfterMs && /32 develop sessions/.test(e.message));
  await s.stop();
  await Promise.allSettled(all);
  phone.close();
  // Idle ones make room: the oldest goes.
  const t = await server();
  const answering = sessionsPhone(t);
  await answering.phone.connect();
  for (let i = 0; i < MAX_SESSIONS; i++) await t.render(draft(`s${i}`, "drawn"));
  await t.render(draft("newest", "drawn"));
  const names = t.sessionList().map((x) => x.name);
  assert.equal(names.length, MAX_SESSIONS);
  assert.ok(names.includes("newest"));
  await t.stop();
  answering.phone.close();
});

test("coalescing: a newer dev watch draft replaces the waiting one of its session and file; renders never", async () => {
  const s = await server();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const texts: string[] = [];
  const { phone } = sessionsPhone(s, {
    answer: async (d, p) => { texts.push((d.template as { body: { text: string } }).body.text); if (texts.length === 1) await gate; defaultAnswer(d, p); },
  });
  await phone.connect();
  const first = s.render(draft("pet", "w1", { watch: true }));
  await tick(20);
  const second = s.render(draft("pet", "w2", { watch: true }));
  const render1 = s.render(draft("pet", "r1", { renders: [{ family: "system_small", mode: "light", image: true }] }));
  const third = s.render(draft("pet", "w3", { watch: true }));
  const otherFile = s.render(draft("pet", "x1", { watch: true }, "/work/pet/other.json"));
  const render2 = s.render(draft("pet", "r2", { renders: [{ family: "system_small", mode: "light", image: true }] }));
  await rejectsWith(second, "superseded");
  release();
  await Promise.all([first, render1, third, otherFile, render2]);
  assert.deepEqual(texts, ["w1", "r1", "w3", "x1", "r2"]);
  await s.stop();
  phone.close();
});

test("a caller that goes away: dropped while it waits; cancelled on a phone that can stop, and the next goes at once", async () => {
  const s = await server();
  const texts: string[] = [];
  const { phone, cancels } = sessionsPhone(s, {
    answer: (d, p) => { texts.push((d.template as { body: { text: string } }).body.text); if (!texts.at(-1)!.startsWith("hold")) defaultAnswer(d, p); },
  });
  await phone.connect();
  const gone = new AbortController();
  const held = s.render(draft("a", "hold"), { signal: gone.signal });
  await tick(20);
  const waiting = new AbortController();
  const dropped = s.render(draft("a", "never"), { signal: waiting.signal });
  const next = s.render(draft("b", "next"));
  waiting.abort();
  await rejectsWith(dropped, "stopped");
  const started = Date.now();
  gone.abort();
  await rejectsWith(held, "stopped");
  await next;
  assert.ok(Date.now() - started < 1000);
  assert.equal(cancels.length, 1);
  assert.deepEqual(texts, ["hold", "next"], "the dropped draft never reached the phone");
  // A draft the phone doesn't answer in time is cancelled there too.
  await rejectsWith(s.render(draft("a", "hold again"), { timeoutMs: 100 }), "timeout");
  await tick(20);
  assert.equal(cancels.length, 2);
  phone.close();
  await phone.waitClosed();

  // An app that can't stop: told nothing, and the next waits for the answer, one thing at a time.
  const old: string[] = [];
  let answerHeld!: () => void;
  const olderPhone = new FakePhone({
    port: s.port, secret: s.secret, ready: { features: OLDER_APP },
    answer: (d, p) => { old.push((d.template as { body: { text: string } }).body.text); if (old.length === 1) answerHeld = () => defaultAnswer(d, p); else defaultAnswer(d, p); },
  });
  await olderPhone.connect();
  const caller = new AbortController();
  const first = s.render(draft("a", "hold"), { signal: caller.signal });
  first.catch(() => {});
  await tick(20);
  const second = s.render(draft("b", "after"));
  caller.abort();
  await tick(100);
  assert.deepEqual(old, ["hold"], "nothing sent while the phone still draws");
  assert.ok(!olderPhone.received.some((m) => m.type === "cancel"));
  answerHeld();
  await second;
  assert.deepEqual(old, ["hold", "after"]);
  await s.stop();
  olderPhone.close();
});

test("a reconnect: the draft on the phone and the waiting ones fail as retryable, never silently; sent again, they go", async () => {
  const s = await server();
  const first = sessionsPhone(s, { answer: (_d, p) => p.close() });
  await first.phone.connect();
  const lost = s.render(draft("a", "lost"));
  const waiting = s.render(draft("b", "waits"));
  await Promise.all([rejectsWith(lost, "disconnected"), rejectsWith(waiting, "disconnected")]);
  const second = sessionsPhone(s);
  await second.phone.connect();
  await s.render(draft("b", "waits"));
  assert.equal((second.drafts[0].template as { body: { text: string } }).body.text, "waits");
  await s.stop();
  second.phone.close();
});

test("saves and releases go one at a time: another is refused busy, or waits its turn with queue", async () => {
  const s = await server();
  const order: number[] = [];
  const phone = new FakePhone({
    port: s.port, secret: s.secret, ready: { features: SESSIONS_APP, templates: { api: "https://api.example" } },
    onTemplate: async (m, p) => { order.push(m.id as number); await tick(60); p.send({ type: "template_result", id: m.id, ok: true, result: { n: m.id } }); },
  });
  await phone.connect();
  const save = { type: "template_save", template: { body: {} } } as const;
  const one = s.templateRequest(save);
  await tick(10);
  await assert.rejects(s.templateRequest(save), (e: PreviewError) => e.code === "busy" && /--wait/.test(e.message) && e.details?.retryAfterMs === QUEUE.retryAfterMs);
  const two = s.templateRequest(save, { queue: true });
  const three = s.templateRequest(save, { queue: true });
  // One that gives up while waiting never reaches the phone.
  const gone = new AbortController();
  const four = s.templateRequest(save, { queue: true, signal: gone.signal });
  gone.abort();
  await rejectsWith(four, "stopped");
  const answers = await Promise.all([one, two, three]);
  assert.equal(order.length, 3);
  assert.deepEqual(answers.map((a) => (a.ok ? a.result.n : null)), order, "in the order they asked");
  // A turn that doesn't come within the deadline.
  const slow = s.templateRequest(save);
  await rejectsWith(s.templateRequest(save, { queue: true, timeoutMs: 20 }), "timeout");
  await slow;
  await s.stop();
  phone.close();
});

test("a turn that ends without a call goes to the next: no save waits on behind a phone that left", async () => {
  const s = await server();
  const templates = { api: "https://api.example" };
  const leaving = new FakePhone({ port: s.port, secret: s.secret, ready: { features: SESSIONS_APP, templates }, onTemplate: async (_m, p) => { await tick(30); p.close(); } });
  await leaving.connect();
  const save = { type: "template_save", template: { body: {} } } as const;
  const one = s.templateRequest(save);
  await tick(10);
  const two = s.templateRequest(save, { queue: true, timeoutMs: 5000 });
  const three = s.templateRequest(save, { queue: true, timeoutMs: 5000 });
  const started = Date.now();
  const lost = (p: Promise<unknown>) => assert.rejects(p, (e: PreviewError) => e instanceof PreviewError && ["disconnected", "no_phone"].includes(e.code));
  await Promise.all([lost(one), lost(two), lost(three)]);
  assert.ok(Date.now() - started < 2000, "each fails at once, not at its deadline");
  // Nobody is left waiting: the next save goes.
  const back = new FakePhone({
    port: s.port, secret: s.secret, ready: { features: SESSIONS_APP, templates },
    onTemplate: (m, p) => p.send({ type: "template_result", id: m.id, ok: true, result: {} }),
  });
  await back.connect();
  assert.equal((await s.templateRequest(save)).ok, true);
  await s.stop();
  back.close();
});

test("sessions end after a while without a draft and with no dev watch; never the one on screen", async () => {
  const s = await server({ sessionTiming: { ttlMs: 300, watchMs: 200, sweepMs: 40 } });
  const { phone, lists } = sessionsPhone(s);
  await phone.connect();
  await s.render(draft("idle", "v1"));
  await s.render(draft("shown", "v1"));
  await s.render(draft("watched", "v1", { watch: true }));
  phone.send({ type: "session_shown", session: "shown", seq: 1 });
  const names = () => ((lists.at(-1)!.sessions as { name: string }[]).map((x) => x.name)).sort();
  assert.deepEqual(names(), ["idle", "shown", "watched"]);
  // The watch says it runs; `idle` says nothing.
  for (let i = 0; i < 8; i++) { await s.look(undefined, { session: "watched", state: "alive" }); await tick(60); }
  assert.deepEqual(names(), ["shown", "watched"]);
  assert.equal(s.sessionList().find((x) => x.name === "watched")?.watching, true);
  // The watch stops: not running at once, and gone once a while has passed.
  await s.look(undefined, { session: "watched", state: "ended" });
  await tick(60);
  assert.equal((lists.at(-1)!.sessions as { name: string; watching: boolean }[]).find((x) => x.name === "watched")?.watching, false);
  await tick(400);
  assert.deepEqual(names(), ["shown"]);
  await s.stop();
  phone.close();
});

test("a held watch ends with its connection, with no `ended` sent; another watch of the session keeps it running", async () => {
  const s = await server();
  const { phone, lists } = sessionsPhone(s);
  await phone.connect();
  await s.render(draft("watched", "v1", { watch: true }));
  const first = new AbortController(), second = new AbortController();
  const held = [s.holdWatch("watched", first.signal), s.holdWatch("watched", second.signal)];
  await s.look(undefined, { session: "watched", state: "alive" });
  const watching = () => s.sessionList().find((x) => x.name === "watched")?.watching;
  assert.equal(watching(), true);
  // One of two watches of the session stops: it still runs.
  first.abort();
  await held[0];
  assert.equal(watching(), true);
  // The other's connection closes: not running at once, and the phone's list says so.
  second.abort();
  await held[1];
  assert.equal(watching(), false);
  await until("the list to say so", () => (lists.at(-1)!.sessions as { name: string; watching: boolean }[]).find((x) => x.name === "watched")?.watching === false);
  // A server that stops lets its holds go.
  const left = s.holdWatch("watched", new AbortController().signal);
  await s.stop();
  await left;
  phone.close();
});

test("the control socket holds a dev watch's connection: closed, the watch ended; the server stopping lets it go", async (t) => {
  const s = await server();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-hold-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = process.platform === "win32" ? `\\\\.\\pipe\\aivi-hold-test-${process.pid}-${Date.now()}` : join(dir, "c.sock");
  const endpoint = { path, key: randomBytes(32) };
  const control = await serveControl(endpoint, s, () => {});
  t.after(() => control.close());
  const { phone } = sessionsPhone(s);
  await phone.connect();
  await s.render(draft("watched", "v1", { watch: true }));
  const client = new ControlClient(endpoint);
  const watching = () => s.sessionList().find((x) => x.name === "watched")?.watching;
  // Held, then let go by the watch (its process gone does the same: the connection closes).
  const gone = new AbortController();
  const held = client.holdWatch("watched", gone.signal);
  await tick(100);
  await s.look(undefined, { session: "watched", state: "alive" });
  assert.equal(watching(), true);
  gone.abort();
  await assert.rejects(held, (e: PreviewError) => e.code === "stopped");
  await tick(100);
  assert.equal(watching(), false);
  // A name out of its form is refused: the client stops holding.
  assert.equal(await client.holdWatch("Not A Name", new AbortController().signal), false);
  // The server stopping answers the hold.
  const kept = client.holdWatch("watched", new AbortController().signal);
  await tick(100);
  await s.stop();
  assert.equal(await kept, true);
  phone.close();
});

test("an older server: a CLI that sends a session asks for a restart; status lines; dev leaves a sessions phone alone", () => {
  const req = draft("pet", "v1");
  assert.deepEqual(needs(req), ["sessions"]);
  const older = SERVER_FEATURES.filter((f) => f !== "sessions");
  const refused = unsupported(older, needs(req));
  assert.equal(refused?.code, "unsupported");
  assert.match(refused!.message, /older than this aivi.*develop sessions.*restart it/);
  assert.equal(unsupported(SERVER_FEATURES, needs(req)), undefined);

  const now = Date.parse("2026-12-09T10:30:00Z");
  assert.deepEqual(sessionLines({}), [], "an older server says nothing of sessions");
  assert.deepEqual(sessionLines({ sessions: [] }), ["sessions: none yet"]);
  assert.deepEqual(sessionLines({
    sessions: [
      { name: "pixel-pet", template: "Pixel Pet", lastDraft: "2026-12-09T10:29:55Z", changed: null, seq: 3, watching: true, shown: true, queued: 0 },
      { name: "tides", template: null, lastDraft: "2026-12-09T10:18:00Z", changed: null, seq: 1, watching: false, shown: false, queued: 0 },
    ],
  }, now), ["sessions:", "  pixel-pet (Pixel Pet): last draft just now, dev watch running, on the phone's screen", "  tides: last draft 12 min ago"]);

  const phone = (features?: string[]) => ({ device: {}, app: {}, spec: [1], connectedAt: "", ...(features ? { features } : {}) });
  assert.equal(keepsSessions(phone(SESSIONS_APP), SERVER_FEATURES), true);
  assert.equal(keepsSessions(phone(OLDER_APP), SERVER_FEATURES), false);
  assert.equal(keepsSessions(phone(SESSIONS_APP), older), false);
  assert.equal(keepsSessions(null, SERVER_FEATURES), false);
});

// End to end: `aivi serve`, two dev watches in two worktrees, renders, status.

const BIN = fileURLToPath(new URL("../bin/aivi.js", import.meta.url));

function lines(child: ChildProcess) {
  const queue: string[] = [];
  const waiters: ((l: string) => void)[] = [];
  createInterface({ input: child.stdout! }).on("line", (l) => (waiters.length ? waiters.shift()!(l) : queue.push(l)));
  return () => new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no line in time")), 15_000);
    const take = (l: string) => { clearTimeout(timer); resolve(JSON.parse(l)); };
    if (queue.length) take(queue.shift()!); else waiters.push(take);
  });
}

function run(env: NodeJS.ProcessEnv, args: string[], cwd?: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { env, cwd });
    let stdout = "", stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("two agents in two worktrees share the phone: each dev watch its own session, a render answers without taking the screen", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-sessions-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = { ...process.env, AIVI_CONFIG_DIR: join(dir, "config") };
  delete env.AIVI_SESSION;
  // Two folders outside git: each is its own session, named after it.
  const pet = join(dir, "Pixel Pet"), sauna = join(dir, "sauna-heat");
  mkdirSync(pet);
  mkdirSync(sauna);
  writeFileSync(join(pet, "pixel-pet.json"), JSON.stringify({ body: { text: "pet" }, scenarios: { Happy: { values: {} }, Sad: { values: {} } } }));
  writeFileSync(join(sauna, "sauna.json"), JSON.stringify({ body: { text: "sauna" } }));
  const serve = spawn(process.execPath, [BIN, "serve", "--json", "--no-bonjour", "--no-qr", "--bind", "127.0.0.1", "--host", "127.0.0.1"], { env });
  t.after(() => serve.kill());
  const listening = await lines(serve)();
  const secret = fromB64url(JSON.parse(readFileSync(join(dir, "config", "preview.json"), "utf8")).secret, 32)!;
  const got: Draft[] = [];
  const phone = new FakePhone({
    port: Number(listening.port), secret, ready: { features: SESSIONS_APP },
    answer: (d, p) => { got.push(d); defaultAnswer(d, p); },
    // The person looks at the pet.
    onSessions: (m, p) => { if ((m.sessions as unknown[]).length && !p.received.some((x) => x.type === "session_shown")) p.send({ type: "session_shown", session: "pixel-pet", seq: 0 }); },
  });
  await phone.connect();
  t.after(() => phone.close());

  const devPet = spawn(process.execPath, [BIN, "dev", join(pet, "pixel-pet.json"), "--json"], { env });
  t.after(() => devPet.kill());
  assert.equal((await lines(devPet)()).status, "ok");
  const devSauna = spawn(process.execPath, [BIN, "dev", join(sauna, "sauna.json"), "--json"], { env });
  t.after(() => devSauna.kill());
  assert.equal((await lines(devSauna)()).status, "ok");
  const sessions = got.map((d) => d.session?.name);
  assert.ok(sessions.includes("pixel-pet") && sessions.includes("sauna-heat"), sessions.join(", "));
  assert.ok(got.every((d) => d.session?.base === true), "dev drafts are the stage's own");

  // A render sweep from the pet's agent: answered, drawn offscreen after the first.
  const before = got.length;
  const r = await run(env, ["render", join(pet, "pixel-pet.json"), "--scenario", "all", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  // The same for every scenario: said once, beside the list.
  assert.deepEqual([out.session, out.onScreen], ["pixel-pet", "pixel-pet"]);
  assert.deepEqual(out.scenarios.map((x: Record<string, unknown>) => ["session", "onScreen", "phone"].filter((k) => k in x)), [[], []]);
  const sweep = got.slice(before);
  assert.ok(sweep.every((d) => d.session?.seq === undefined && !d.session?.show), "a sweep never changes what the phone shows");
  // --show: one scenario put in front.
  const prior = Math.max(...got.filter((d) => d.session?.name === "pixel-pet").map((d) => d.session?.seq ?? 0));
  const shown = await run(env, ["render", join(pet, "pixel-pet.json"), "--scenario", "Sad", "--show", "--json"]);
  assert.equal(shown.code, 0, shown.stderr);
  assert.deepEqual(got.at(-1)!.session, { name: "pixel-pet", template: "Pixel Pet", seq: prior + 1, base: true, show: true });
  // From the sauna's folder: drawn while the phone shows the pet; said in plain words.
  const offscreen = await run(env, ["render", join(sauna, "sauna.json")]);
  assert.equal(offscreen.code, 0, offscreen.stderr);
  assert.match(offscreen.stdout, /session sauna-heat, drawn offscreen: the phone shows pixel-pet/);
  // --session names another.
  const named = await run(env, ["render", join(sauna, "sauna.json"), "--session", "Review Round", "--json"]);
  assert.equal(JSON.parse(named.stdout).session, "review-round");

  // Nothing put back by either dev watch: the phone keeps sessions.
  const settled = got.length;
  await tick(3500);
  assert.equal(got.length, settled, "a dev watch sent its draft again after a render");

  const status = JSON.parse((await run(env, ["status", "--json"])).stdout);
  const byName = Object.fromEntries(status.sessions.map((x: { name: string }) => [x.name, x]));
  assert.equal(byName["pixel-pet"].watching, true);
  assert.equal(byName["pixel-pet"].shown, true);
  assert.equal(byName["sauna-heat"].watching, true);
  assert.equal(byName["sauna-heat"].template, "Sauna");
  const text = (await run(env, ["status"])).stdout;
  assert.match(text, /pixel-pet \(Pixel Pet\): last draft .*dev watch running, on the phone's screen/);

  // A watch that stops says so at once, however it stops: ended outright, no handler run (how
  // Windows stops a process from outside, Ctrl-C included) ...
  const watching = async (name: string) => JSON.parse((await run(env, ["status", "--json"])).stdout).sessions.find((x: { name: string }) => x.name === name).watching;
  devSauna.kill("SIGKILL");
  await new Promise((r) => devSauna.on("close", r));
  assert.equal(await watching("sauna-heat"), false);
  assert.equal(await watching("pixel-pet"), true);
  // ... or with Ctrl-C.
  devPet.kill("SIGINT");
  await new Promise((r) => devPet.on("close", r));
  assert.equal(await watching("pixel-pet"), false);
  serve.kill("SIGTERM");
});

test("a dev watch sends its draft again to a server that was restarted, which holds none of it", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-restart-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = { ...process.env, AIVI_CONFIG_DIR: join(dir, "config") };
  delete env.AIVI_SESSION;
  const pet = join(dir, "pixel-pet");
  mkdirSync(pet);
  writeFileSync(join(pet, "card.json"), JSON.stringify({ body: { text: "pet" } }));
  const start = async () => {
    const serve = spawn(process.execPath, [BIN, "serve", "--json", "--no-bonjour", "--no-qr", "--bind", "127.0.0.1", "--host", "127.0.0.1"], { env });
    t.after(() => serve.kill());
    const listening = await lines(serve)();
    const secret = fromB64url(JSON.parse(readFileSync(join(dir, "config", "preview.json"), "utf8")).secret, 32)!;
    const got: Draft[] = [];
    const phone = new FakePhone({ port: Number(listening.port), secret, ready: { features: SESSIONS_APP }, answer: (d, p) => { got.push(d); defaultAnswer(d, p); } });
    await phone.connect();
    t.after(() => phone.close());
    return { serve, phone, got };
  };
  const first = await start();
  const dev = spawn(process.execPath, [BIN, "dev", join(pet, "card.json"), "--json"], { env });
  t.after(() => dev.kill());
  const out = lines(dev);
  assert.equal((await out()).status, "ok");
  assert.equal(first.got.at(-1)?.session?.seq, 1);
  first.phone.close();
  first.serve.kill();
  await new Promise((r) => first.serve.on("close", r));
  // The new server knows no session: the watch's next heartbeat sends the draft again.
  const second = await start();
  assert.equal((await out()).status, "ok");
  assert.deepEqual(second.got.map((d) => [d.session?.name, d.session?.seq, d.session?.base]), [["pixel-pet", 1, true]]);
  dev.kill("SIGINT");
  await new Promise((r) => dev.on("close", r));
});
