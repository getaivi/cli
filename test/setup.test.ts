// `aivi setup`: the agents found, the skill for each, the pairing and a
// test render, each step skippable, safe to run again, and clear about
// what is left when a step can't run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { createServer, type Socket } from "node:net";
import { controlEndpoint } from "../src/config.ts";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DETECT, detectAgents, onPath, setupCommand, type InstallDeps } from "../src/setup.ts";
import { aiviOnPath, asInvoked, throughNpx } from "../src/invoke.ts";
import { VERSION } from "../src/server.ts";
import { AGENTS, skillFiles } from "../src/skill.ts";
import { fromB64url } from "../src/protocol.ts";
import { FakePhone, PNG } from "./fake-phone.ts";
import { decodeLightInk, parseText } from "./qr-decode.ts";

const BIN = fileURLToPath(new URL("../bin/aivi.js", import.meta.url));
const posix = process.platform !== "win32";
const SKILL = skillFiles().get("SKILL.md")!;
const START = ["--no-bonjour", "--bind", "127.0.0.1", "--host", "127.0.0.1"];

function run(env: NodeJS.ProcessEnv, args: string[], cwd?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], { env, cwd }, (error, stdout, stderr) =>
      resolve({ code: error ? (typeof error.code === "number" ? error.code : 99) : 0, stdout, stderr }));
  });
}

function scratch(t: { after: (fn: () => void) => void }): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-setup-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** An environment with its own home, config folder and an empty PATH (no agent found by command). */
function world(t: { after: (fn: () => void) => void }) {
  const dir = scratch(t);
  const home = join(dir, "home");
  const bin = join(dir, "bin");
  mkdirSync(home);
  mkdirSync(bin);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, AIVI_CONFIG_DIR: join(dir, "config"), PATH: bin };
  delete env.Path;
  return { dir, home, bin, env };
}

function executable(dir: string, name: string): string {
  const file = join(dir, name);
  writeFileSync(file, "#!/bin/sh\n");
  chmodSync(file, 0o755);
  return file;
}

test("the agents setup looks for are the ones skill install knows", () => {
  assert.deepEqual(Object.keys(DETECT).sort(), Object.keys(AGENTS).sort());
});

test("agents are found by their folder in the home folder or their command on PATH", (t) => {
  const { home, bin } = world(t);
  assert.deepEqual(detectAgents(home, { PATH: bin }), []);
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".cursor"), "a file, not a folder");
  executable(bin, "codex");
  const found = detectAgents(home, { PATH: `${bin}${posix ? ":" : ";"}${join(home, "missing")}` });
  assert.deepEqual(found.map((f) => [f.agent, f.via]), [["claude", "folder"], ["codex", "command"]]);
  assert.equal(found[0]!.name, "Claude Code");
  // Cursor's command line is either name.
  executable(bin, "cursor-agent");
  assert.ok(detectAgents(home, { PATH: bin }).some((f) => f.agent === "cursor" && f.via === "command"));
});

test("PATH lookup: executables only on POSIX; PATHEXT, `Path` and quoted folders on Windows", (t) => {
  const { bin } = world(t);
  writeFileSync(join(bin, "notes"), "not executable");
  if (posix) chmodSync(join(bin, "notes"), 0o644);
  if (posix) assert.equal(onPath("notes", { PATH: bin }, "linux"), undefined);
  executable(bin, "claude");
  // A POSIX PATH holds POSIX folders: only on a POSIX host (on Windows, ":" would split "C:\\...").
  if (posix) assert.equal(onPath("claude", { PATH: `/nonexistent:${bin}` }, "darwin"), join(bin, "claude"));
  assert.equal(onPath("claude", {}, "linux"), undefined);

  // Windows: `codex.CMD` is found as `codex` through PATHEXT, with the variable spelled `Path`.
  writeFileSync(join(bin, "codex.CMD"), "@echo off\n");
  assert.equal(onPath("codex", { Path: `C:\\nonexistent;"${bin}"`, PATHEXT: ".EXE;.CMD" }, "win32"), join(bin, "codex.CMD"));
  assert.equal(onPath("codex", { Path: bin, PATHEXT: ".EXE" }, "win32"), undefined);
  // Without PATHEXT, Windows' default list.
  assert.equal(onPath("codex", { PATH: bin }, "win32"), join(bin, "codex.CMD"));
});

test("setup without a terminal: installs the skills, starts pairing, says what is left; again after the phone connects, finishes", async (t) => {
  const { dir, home, env } = world(t);
  t.after(async () => { await run(env, ["stop"]); });
  mkdirSync(join(home, ".claude"));
  mkdirSync(join(home, ".codex"));
  const png = join(dir, "shots");

  // 1. No phone yet: it does not wait (no terminal), and says what to do.
  const started = Date.now();
  let r = await run(env, ["setup", "--json", ...START]);
  assert.ok(Date.now() - started < 10_000, "no wait without a terminal");
  assert.equal(r.code, 3, r.stdout + r.stderr);
  let answer = JSON.parse(r.stdout);
  assert.equal(answer.status, "incomplete");
  assert.deepEqual(answer.steps.skills.agents.map((a: { agent: string; action: string }) => [a.agent, a.action]), [["claude", "installed"], ["codex", "installed"]]);
  for (const agent of ["claude", "codex"]) assert.equal(readFileSync(join(home, ...AGENTS[agent]!.split("/"), "aivi", "SKILL.md"), "utf8"), SKILL);
  assert.ok(!existsSync(join(home, ".cursor")), "only the agents found");
  const pair = answer.steps.pair;
  assert.equal(pair.status, "waiting");
  assert.equal(pair.started, true);
  assert.equal(pair.phone, null);
  assert.equal(pair.pairedWith, null);
  assert.equal(decodeLightInk(parseText(pair.qr)), pair.url, "the code to show is the link");
  assert.deepEqual(answer.steps.render, { status: "pending", reason: "no_phone" });
  assert.equal(answer.error.code, "no_phone");
  assert.equal(answer.error.next, "aivi status --wait 120 --json");
  assert.match(answer.error.message, /aivi setup` again/);
  // Progress on stderr, one JSON line per step, and the code before anyone waits.
  const events = r.stderr.trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(events.map((e) => e.step ?? e.event), ["skills", "pairing", "pair", "render"]);
  assert.equal(events[1].qr, pair.qr);
  // Pairing skipped with a server running and no phone: `aivi pair` shows the code (`aivi status` never does).
  r = await run(env, ["setup", "--json", "--no-skills", "--no-pair"]);
  assert.equal(r.code, 3, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).error, { code: "no_phone", message: "no phone is connected, so there was no test render: scan the pairing code (`aivi pair` shows it), then run `aivi setup` again", next: "aivi pair --json" });

  // 2. The phone scans the code.
  const secret = fromB64url(JSON.parse(readFileSync(join(dir, "config", "preview.json"), "utf8")).secret, 32)!;
  const phone = new FakePhone({ port: Number(pair.port), secret, device: { name: "Sam's iPhone", model: "iPhone17,1" } });
  await phone.connect();
  t.after(() => phone.close());

  // 3. Again: what is done is skipped, the test render draws on the phone.
  r = await run(env, ["setup", "--json", "--png", png, ...START]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  answer = JSON.parse(r.stdout);
  assert.equal(answer.status, "ok");
  assert.equal(answer.error, undefined);
  assert.deepEqual(answer.steps.skills.agents.map((a: { action: string }) => a.action), ["unchanged", "unchanged"]);
  assert.equal(answer.steps.pair.status, "connected");
  assert.equal(answer.steps.pair.pairedWith.connected, true);
  assert.equal(answer.steps.pair.started, false);
  assert.equal(answer.steps.pair.pid, pair.pid, "the same server");
  const render = answer.steps.render;
  assert.equal(render.status, "done");
  // A render answer names the phone briefly; `aivi status --json` has the rest.
  assert.deepEqual(render.phone, { name: "Sam's iPhone", aivi: "2.5.0 (1)" });
  assert.equal(render.images.length, 1);
  assert.deepEqual(readFileSync(render.images[0].path), PNG);
  // It drew an example template from the reference.
  const draft = phone.received.find((m) => m.type === "draft") as unknown as { template: { families: string[] }; renders: unknown[] };
  assert.deepEqual(draft.template.families, ["system_small"]);
  assert.deepEqual(draft.renders, [{ family: "system_small", mode: "light", image: true }]);

  // 4. Human output, every step skipped but the render.
  r = await run(env, ["setup", "--no-skills", "--no-pair"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Agents\n {2}skipped \(--no-skills\)/);
  assert.match(r.stdout, /ok: drew the room example on Sam's iPhone/);
  assert.match(r.stdout, /Aivi is set up/);

  // 5. A phone that refuses the template: the render fails, with what to do.
  phone.close();
  const refusing = new FakePhone({
    port: Number(pair.port), secret,
    answer: (d, p) => p.send({ type: "report", id: d.id, ok: false, report: { errors: [{ code: "x", message: "no" }] }, images: 0 }),
  });
  await refusing.connect();
  t.after(() => refusing.close());
  r = await run(env, ["setup", "--json", "--no-skills"]);
  assert.equal(r.code, 1, r.stdout);
  answer = JSON.parse(r.stdout);
  assert.equal(answer.steps.render.status, "failed");
  assert.equal(answer.error.code, "phone_error");
  assert.match(answer.error.message, /^the test render failed: the phone runs Aivi 2\.5\.0 \(1\), which refused the example template; update Aivi on the phone/);
});

test("setup in a terminal's shape: the code and the link on stdout, a bounded wait, then what is left", async (t) => {
  const { home, env } = world(t);
  t.after(async () => { await run(env, ["stop"]); });
  const r = await run(env, ["setup", "--wait", "0.3", ...START]);
  assert.equal(r.code, 3, r.stderr);
  assert.match(r.stdout, /no agent found \(looked for Claude Code, Codex, Cursor in your home folder and on PATH\)/);
  assert.match(r.stdout, /aivi skill install --agent claude --global/);
  assert.match(r.stdout, /Scan in Aivi \(Develop > Scan Pairing Code\), or open:\n {2}aivi-preview:\/\//);
  assert.match(r.stderr, /waiting up to 0\.3 s for the phone/);
  assert.match(r.stderr, /Not done yet: no phone is connected yet/);
  assert.match(r.stderr, /Next: aivi status --wait 120/);
  assert.ok(!(r.stdout + r.stderr).includes("\x1b"), "plain text only");
  assert.deepEqual(readdirSync(home), [], "nothing written in the home folder without an agent");
});

test("no agents found, steps skipped, no server: each says so and what to run", async (t) => {
  const { env } = world(t);
  let r = await run(env, ["setup", "--json", "--no-pair", "--no-render"]);
  assert.equal(r.code, 0, r.stdout);
  let answer = JSON.parse(r.stdout);
  assert.equal(answer.status, "ok");
  assert.equal(answer.steps.skills.status, "none_found");
  assert.equal(answer.steps.skills.next, "aivi skill install --agent claude --global");
  assert.deepEqual(answer.steps.pair, { status: "skipped" });
  assert.deepEqual(answer.steps.render, { status: "skipped" });

  // A render without pairing and without a server.
  r = await run(env, ["setup", "--json", "--no-skills", "--no-pair"]);
  assert.equal(r.code, 3);
  answer = JSON.parse(r.stdout);
  assert.deepEqual(answer.steps.render, { status: "pending", reason: "no_server" });
  assert.equal(answer.error.code, "no_server");
  assert.equal(answer.error.next, "aivi pair --json");

  r = await run(env, ["setup", "--json", "--agent", "emacs"]);
  assert.equal(r.code, 2);
  assert.equal(JSON.parse(r.stdout).error.code, "usage");
  r = await run(env, ["setup", "--wait", "soon", "--json"]);
  assert.equal(r.code, 2);
  r = await run(env, ["setup", "--help"]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /--no-render/);
});

test("setup leaves a skill aivi did not write alone and still installs the others", async (t) => {
  const { home, env } = world(t);
  const mine = join(home, ".claude", "skills", "aivi");
  mkdirSync(mine, { recursive: true });
  writeFileSync(join(mine, "SKILL.md"), "my own skill");
  const r = await run(env, ["setup", "--json", "--agent", "claude,cursor", "--no-pair", "--no-render"]);
  assert.equal(r.code, 0, r.stdout);
  const skills = JSON.parse(r.stdout).steps.skills;
  assert.equal(skills.status, "partial");
  const [claude, cursor] = skills.agents;
  assert.equal(claude.action, "refused");
  assert.equal(claude.code, "exists");
  assert.equal(claude.next, "aivi skill install --agent claude --global --force");
  assert.equal(cursor.action, "installed");
  assert.equal(readFileSync(join(mine, "SKILL.md"), "utf8"), "my own skill");
  assert.equal(readFileSync(join(home, ".cursor", "skills", "aivi", "SKILL.md"), "utf8"), SKILL);
});

test("an agent folder it cannot write is reported with what to do; the other agents and the pairing still run", { skip: !posix || process.getuid?.() === 0 }, async (t) => {
  const { home, env } = world(t);
  t.after(async () => { try { chmodSync(join(home, ".claude"), 0o755); } catch { /* removed already */ } await run(env, ["stop"]); });
  mkdirSync(join(home, ".claude"));
  mkdirSync(join(home, ".codex"));
  chmodSync(join(home, ".claude"), 0o555);
  const r = await run(env, ["setup", "--json", "--no-render", ...START]);
  assert.equal(r.code, 3, r.stdout + r.stderr);
  const answer = JSON.parse(r.stdout);
  const skills = answer.steps.skills;
  assert.equal(skills.status, "partial");
  const [claude, codex] = skills.agents;
  assert.equal(claude.action, "refused");
  assert.equal(claude.code, "permission_denied");
  assert.match(claude.message, /writable/);
  assert.equal(claude.next, "aivi skill install --agent claude --global");
  assert.equal(codex.action, "installed");
  assert.equal(answer.steps.pair.status, "waiting", "the pairing still ran");
  assert.equal(answer.error.code, "no_phone");
});

test("Ctrl-C during the test render, after waiting for the phone, cancels setup with 130", { skip: !posix }, async (t) => {
  const { dir, env } = world(t);
  t.after(async () => { await run(env, ["stop"]); });
  const child = spawn(process.execPath, [BIN, "setup", "--json", "--no-skills", "--wait", "30", ...START], { env });
  t.after(() => child.kill("SIGKILL"));
  let stdout = "";
  child.stdout.on("data", (c) => (stdout += c));
  const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
  // The code to scan comes first, then the wait.
  const pairing = await new Promise<{ url: string }>((resolve) => {
    createInterface({ input: child.stderr }).on("line", (l) => { const e = JSON.parse(l); if (e.event === "pairing") resolve(e); });
  });
  const port = Number(new URL(pairing.url.replace("aivi-preview:", "http:")).port);
  const secret = fromB64url(JSON.parse(readFileSync(join(dir, "config", "preview.json"), "utf8")).secret, 32)!;
  // A phone that takes the draft and never answers.
  const phone = new FakePhone({ port, secret, answer: () => {} });
  await phone.connect();
  t.after(() => phone.close());
  for (let i = 0; i < 100 && !phone.received.some((m) => m.type === "draft"); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(phone.received.some((m) => m.type === "draft"), "the test render reached the phone");
  const sent = Date.now();
  child.kill("SIGINT");
  assert.equal(await exited, 130);
  assert.ok(Date.now() - sent < 5000, "at once, not after the render's timeout");
  const answer = JSON.parse(stdout);
  assert.equal(answer.status, "incomplete");
  assert.equal(answer.error.code, "interrupted");
  assert.deepEqual(answer.steps.render, { status: "pending", reason: "interrupted" });
});

test("Ctrl-C while setup --no-pair asks an unresponsive preview server for its status ends with 130 at once", { skip: !posix }, async (t) => {
  const { dir, env } = world(t);
  // Something at the control socket that accepts and never answers.
  const endpoint = controlEndpoint(join(dir, "config"));
  const sockets: Socket[] = [];
  let connected!: () => void;
  const reached = new Promise<void>((r) => (connected = r));
  const silent = createServer((s) => { sockets.push(s); connected(); });
  await new Promise<void>((r) => silent.listen(endpoint.path, () => r()));
  t.after(() => { for (const s of sockets) s.destroy(); silent.close(); });

  const child = spawn(process.execPath, [BIN, "setup", "--json", "--no-skills", "--no-pair"], { env });
  t.after(() => child.kill("SIGKILL"));
  let stdout = "";
  child.stdout.on("data", (c) => (stdout += c));
  const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
  await reached;
  const sent = Date.now();
  child.kill("SIGINT");
  assert.equal(await exited, 130, stdout);
  assert.ok(Date.now() - sent < 1500, "at once, not after the probe's 2 s timeout");
  const answer = JSON.parse(stdout);
  assert.equal(answer.error.code, "interrupted");
  assert.deepEqual(answer.steps.render, { status: "pending", reason: "interrupted" });
});

/** setupCommand in this process with `install` in place of npx, PATH and npm; stdout and stderr as text. */
async function setupHere(t: { after: (fn: () => void) => void }, args: string[], install: InstallDeps): Promise<{ code: number; stdout: string; stderr: string }> {
  const config = join(scratch(t), "config");
  const saved = process.env.AIVI_CONFIG_DIR;
  process.env.AIVI_CONFIG_DIR = config;
  let stdout = "";
  let stderr = "";
  const write = { out: process.stdout.write, err: process.stderr.write };
  // Setup writes strings; the test runner's own reports (Buffers) go through.
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: never[]) => (typeof chunk === "string" ? ((stdout += chunk), true) : write.out.call(process.stdout, chunk, ...rest))) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: never[]) => (typeof chunk === "string" ? ((stderr += chunk), true) : write.err.call(process.stderr, chunk, ...rest))) as typeof process.stderr.write;
  try {
    const unused = () => { throw new Error("setup with --no-pair starts nothing"); };
    const code = await setupCommand(args, { startBackground: unused, waitForPhone: unused, onSignal: () => () => {}, install });
    return { code, stdout, stderr };
  } finally {
    process.stdout.write = write.out;
    process.stderr.write = write.err;
    if (saved === undefined) delete process.env.AIVI_CONFIG_DIR;
    else process.env.AIVI_CONFIG_DIR = saved;
  }
}

/** A computer as `install` sees it: run through npx or not, `aivi` on PATH or not, npm that works or fails. */
function computer(o: { npx: boolean; onPath?: string; npm?: "ok" | "fails" | "ok_not_on_path" }) {
  const calls: string[][] = [];
  let path = o.onPath;
  const install: InstallDeps = {
    throughNpx: () => o.npx,
    aiviOnPath: () => path,
    npm: (args) => {
      calls.push(args);
      if (o.npm === "fails") return { ok: false, output: "npm error code EACCES\nnpm error syscall mkdir\nnpm error path /usr/local/lib/node_modules/@getaivi" };
      if (o.npm === "ok") path = "/usr/local/bin/aivi";
      return { ok: true, output: "added 1 package" };
    },
  };
  return { install, calls };
}

const HERE_ARGS = ["--no-skills", "--no-pair"];

test("setup run through npx with no aivi on PATH installs this version with npm, and says so", async (t) => {
  const { install, calls } = computer({ npx: true, npm: "ok" });
  let r = await setupHere(t, [...HERE_ARGS, "--json"], install);
  assert.deepEqual(calls, [["install", "-g", `@getaivi/cli@${VERSION}`]]);
  let answer = JSON.parse(r.stdout);
  assert.deepEqual(answer.steps.cli, { status: "installed", command: "aivi", path: "/usr/local/bin/aivi", package: `@getaivi/cli@${VERSION}` });
  assert.equal(answer.error.next, "aivi pair --json", "the hints name the installed aivi");
  assert.ok(r.stderr.split("\n").filter(Boolean).map((l) => JSON.parse(l)).some((e) => e.step === "cli" && e.status === "installed"));

  const again = computer({ npx: true, npm: "ok" });
  r = await setupHere(t, HERE_ARGS, again.install);
  assert.match(r.stdout, new RegExp(`^CLI\\n {2}installed @getaivi/cli@${VERSION.replace(/\./g, "\\.")} with npm: \`aivi\` runs it from now on \\(/usr/local/bin/aivi\\)\\n`));
  assert.match(r.stderr, /\nNext: aivi pair$/m);
});

test("when npm cannot install it, every command setup prints is the npx form", async (t) => {
  const { install, calls } = computer({ npx: true, npm: "fails" });
  let r = await setupHere(t, [...HERE_ARGS, "--json"], install);
  assert.equal(calls.length, 1);
  let answer = JSON.parse(r.stdout);
  assert.equal(answer.steps.cli.status, "failed");
  assert.equal(answer.steps.cli.code, "install_failed");
  assert.equal(answer.steps.cli.command, "npx -y @getaivi/cli");
  assert.equal(answer.steps.cli.install, `npm install -g @getaivi/cli@${VERSION}`);
  assert.match(answer.steps.cli.message, /EACCES/);
  assert.equal(answer.error.next, "npx -y @getaivi/cli pair --json");
  assert.match(answer.error.message, /`npx -y @getaivi\/cli setup` without --no-pair, or `npx -y @getaivi\/cli pair`/);

  r = await setupHere(t, HERE_ARGS, computer({ npx: true, npm: "fails" }).install);
  assert.match(r.stdout, /^CLI\n {2}not installed: npm could not install .*; every command here is `npx -y @getaivi\/cli \.\.\.` instead/);
  assert.match(r.stderr, /\nNext: npx -y @getaivi\/cli pair$/m);
  assert.doesNotMatch(r.stderr, /`aivi /);

  // Installed, but npm's global folder is not on PATH: the npx form too.
  r = await setupHere(t, [...HERE_ARGS, "--json"], computer({ npx: true, npm: "ok_not_on_path" }).install);
  answer = JSON.parse(r.stdout);
  assert.equal(answer.steps.cli.code, "not_on_path");
  assert.equal(answer.error.next, "npx -y @getaivi/cli pair --json");
});

test("setup installs nothing when aivi is already on PATH, not run through npx, or --no-install", async (t) => {
  // Through npx, with a global aivi already there.
  let c = computer({ npx: true, onPath: "/opt/homebrew/bin/aivi", npm: "ok" });
  let r = await setupHere(t, [...HERE_ARGS, "--json"], c.install);
  assert.deepEqual(c.calls, []);
  assert.deepEqual(JSON.parse(r.stdout).steps.cli, { status: "on_path", command: "aivi", path: "/opt/homebrew/bin/aivi" });

  // Installed globally, linked from a checkout, or `node bin/aivi.js`: nothing to do, and nothing printed for it.
  c = computer({ npx: false, npm: "ok" });
  r = await setupHere(t, HERE_ARGS, c.install);
  assert.deepEqual(c.calls, []);
  assert.ok(r.stdout.startsWith("Agents\n"), r.stdout);
  r = await setupHere(t, [...HERE_ARGS, "--json"], c.install);
  assert.deepEqual(JSON.parse(r.stdout).steps.cli, { status: "not_needed", command: "aivi" });
  assert.equal(JSON.parse(r.stdout).error.next, "aivi pair --json");

  c = computer({ npx: true, npm: "ok" });
  r = await setupHere(t, [...HERE_ARGS, "--no-install", "--json"], c.install);
  assert.deepEqual(c.calls, []);
  assert.deepEqual(JSON.parse(r.stdout).steps.cli, { status: "skipped", command: "npx -y @getaivi/cli" });
  assert.equal(JSON.parse(r.stdout).error.next, "npx -y @getaivi/cli pair --json");
});

test("npx detection and the PATH lookup that leaves out npm's folders for the run", (t) => {
  assert.equal(throughNpx({}, "/Users/k/.npm/_npx/6a9b/node_modules/@getaivi/cli/dist/invoke.js"), true);
  assert.equal(throughNpx({}, "C:\\Users\\k\\AppData\\Local\\npm-cache\\_npx\\6a9b\\node_modules\\@getaivi\\cli\\dist\\invoke.js"), true);
  assert.equal(throughNpx({ npm_command: "exec" }, "/usr/local/lib/node_modules/@getaivi/cli/dist/invoke.js"), true);
  assert.equal(throughNpx({ npm_command: "test" }, "/usr/local/lib/node_modules/@getaivi/cli/dist/invoke.js"), false);
  assert.equal(throughNpx({}, "/repo/cli/src/invoke.ts"), false);

  const { dir, bin } = world(t);
  const npxBin = join(dir, "_npx", "6a9b", "node_modules", ".bin");
  const projectBin = join(dir, "project", "node_modules", ".bin");
  mkdirSync(npxBin, { recursive: true });
  mkdirSync(projectBin, { recursive: true });
  if (posix) {
    executable(npxBin, "aivi");
    executable(projectBin, "aivi");
    assert.equal(aiviOnPath({ PATH: `${npxBin}:${projectBin}:${bin}` }, "darwin"), undefined, "npx's own aivi is not one the shell keeps");
    executable(bin, "aivi");
    assert.equal(aiviOnPath({ PATH: `${npxBin}:${bin}` }, "darwin"), join(bin, "aivi"));
  }
  // Windows: npm's global aivi is aivi.cmd.
  const winNpx = join(dir, "win", "_npx", "1", "node_modules", ".bin");
  const winBin = join(dir, "win", "npm");
  mkdirSync(winNpx, { recursive: true });
  mkdirSync(winBin, { recursive: true });
  writeFileSync(join(winNpx, "aivi.CMD"), "@echo off\n");
  assert.equal(aiviOnPath({ Path: winNpx, PATHEXT: ".EXE;.CMD" }, "win32"), undefined);
  writeFileSync(join(winBin, "aivi.CMD"), "@echo off\n");
  assert.equal(aiviOnPath({ Path: `${winNpx};${winBin}`, PATHEXT: ".EXE;.CMD" }, "win32"), join(winBin, "aivi.CMD"));

  assert.equal(asInvoked("aivi status --wait 120", "npx -y @getaivi/cli"), "npx -y @getaivi/cli status --wait 120");
  assert.equal(asInvoked("run `aivi setup` again; the `aivi` skill", "npx -y @getaivi/cli"), "run `npx -y @getaivi/cli setup` again; the `aivi` skill");
  assert.equal(asInvoked("run `aivi setup` again", "aivi"), "run `aivi setup` again");
});
