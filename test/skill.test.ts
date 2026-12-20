// The Agent Skill: a stub that points at `aivi guide`, installed where each
// agent reads skills, never over a skill aivi did not write without
// --force, and kept in step with the CLI's version by every command.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AGENTS, SKILL_DIR, frontmatter, isOurs, renderStub, skillFiles, skillMetadata, skillVersion, syncSkills, withAgentsBlock } from "../src/skill.ts";
import { VERSION } from "../src/server.ts";

const BIN = fileURLToPath(new URL("../bin/aivi.js", import.meta.url));

function run(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], { cwd, env }, (error, stdout, stderr) =>
      resolve({ code: error ? (typeof error.code === "number" ? error.code : 99) : 0, stdout, stderr }));
  });
}

function scratch(t: { after: (fn: () => void) => void }): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-skill-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The skill as installed: stamped with this aivi's version. */
const SKILL = skillFiles().get("SKILL.md")!;

test("the skill is a stub: valid Agent Skills metadata, this aivi's version, and `aivi guide`", () => {
  const meta = frontmatter(SKILL);
  assert.equal(meta.name, "aivi");
  assert.match(meta.name!, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.ok(meta.description && meta.description.length > 40 && meta.description.length <= 1024, meta.description);
  assert.match(meta.description!, /Aivi/);
  assert.match(meta.description!, /widgets/);
  assert.deepEqual(skillMetadata(SKILL), { "generated-by": "aivi", "aivi-version": VERSION });
  assert.equal(skillVersion(SKILL), VERSION);
  assert.ok(isOurs(SKILL));
  assert.match(SKILL, /Run `aivi guide` for current instructions/);
  assert.ok(!SKILL.includes("—"), "no em-dashes");
  assert.ok(SKILL.split("\n").length < 27, "a stub, not the instructions");
  assert.deepEqual([...skillFiles().keys()], ["SKILL.md"], "one file");
  // The committed file names this version too, so a copy from `aivi skill path` is current.
  assert.equal(readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8"), SKILL);
  // Another version stamps only the version line.
  const other = renderStub(SKILL, "9.8.7");
  assert.equal(skillVersion(other), "9.8.7");
  assert.equal(other.replace("9.8.7", VERSION), SKILL);
});

test("a skill is ours only when aivi wrote it: the stub, or the whole skill aivi 0.1.0 installed", () => {
  assert.ok(isOurs(LEGACY));
  assert.equal(skillVersion(LEGACY), undefined);
  assert.ok(!isOurs("my notes"));
  assert.ok(!isOurs("---\nname: aivi\ndescription: my own aivi skill\n---\n\nmine"), "same name, someone else's");
  assert.ok(!isOurs(SKILL.replace("name: aivi", "name: other")));
  assert.ok(!isOurs(SKILL.replace("generated-by: aivi", "generated-by: me")));
});

test("install writes the skill where each agent reads it, in the project or the home folder", async (t) => {
  const project = scratch(t);
  let r = await run(project, ["skill", "install", "--agent", "claude,codex", "--agent", "cursor", "--agent", "agents", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const installed = JSON.parse(r.stdout).installed as { agent: string; path: string }[];
  assert.deepEqual(installed.map((i) => i.agent), ["claude", "codex", "cursor", "agents"]);
  for (const [agent, folder] of Object.entries(AGENTS)) {
    const dir = join(project, ...folder.split("/"), "aivi");
    for (const [rel, text] of skillFiles()) assert.equal(readFileSync(join(dir, ...rel.split("/")), "utf8"), text, `${agent} ${rel}`);
  }

  // --global: under the home folder.
  const home = scratch(t);
  r = await run(project, ["skill", "install", "--agent", "codex", "--global", "--json"], { ...process.env, HOME: home, USERPROFILE: home });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.ok(existsSync(join(home, ".codex", "skills", "aivi", "SKILL.md")));

  // Without --agent: the agents whose folder exists here; none is a usage error.
  const bare = scratch(t);
  r = await run(bare, ["skill", "install", "--json"]);
  assert.equal(r.code, 2);
  assert.match(JSON.parse(r.stdout).error.message, /--agent/);
  mkdirSync(join(bare, ".cursor"));
  r = await run(bare, ["skill", "install", "--json"]);
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.stdout).installed.map((i: { agent: string }) => i.agent), ["cursor"]);

  r = await run(bare, ["skill", "install", "--agent", "emacs", "--json"]);
  assert.equal(r.code, 2);
});

test("a skill aivi did not write is replaced only with --force; its own is brought up to date; --print writes nothing", async (t) => {
  const project = scratch(t);
  assert.equal((await run(project, ["skill", "install", "--agent", "claude"])).code, 0);
  const file = join(project, ".claude", "skills", "aivi", "SKILL.md");
  writeFileSync(file, "my edits");
  let r = await run(project, ["skill", "install", "--agent", "claude,codex", "--json"]);
  assert.equal(r.code, 2);
  assert.equal(JSON.parse(r.stdout).error.code, "exists");
  assert.equal(readFileSync(file, "utf8"), "my edits");
  assert.ok(!existsSync(join(project, ".codex")), "nothing half done");
  r = await run(project, ["skill", "install", "--agent", "claude", "--force"]);
  assert.equal(r.code, 0);
  assert.equal(readFileSync(file, "utf8"), SKILL);

  // Its own skill: no --force needed, and an older one is updated.
  r = await run(project, ["skill", "install", "--agent", "claude", "--json"]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(JSON.parse(r.stdout).installed[0].action, "unchanged");
  writeFileSync(file, LEGACY);
  r = await run(project, ["skill", "install", "--agent", "claude", "--json"]);
  assert.equal(JSON.parse(r.stdout).installed[0].action, "updated");
  assert.equal(readFileSync(file, "utf8"), SKILL);

  const empty = scratch(t);
  r = await run(empty, ["skill", "install", "--agent", "claude", "--print"]);
  assert.equal(r.code, 0);
  assert.ok(r.stdout.includes("name: aivi"));
  assert.ok(!existsSync(join(empty, ".claude")));
  r = await run(empty, ["skill", "show"]);
  assert.equal(r.stdout, SKILL);
  r = await run(empty, ["skill", "path"]);
  assert.equal(r.stdout.trim(), SKILL_DIR);
});

test("--agents-md adds one marked block and keeps the rest", async (t) => {
  const project = scratch(t);
  writeFileSync(join(project, "AGENTS.md"), "# Project\n\nOur rules.\n");
  for (let i = 0; i < 2; i++) assert.equal((await run(project, ["skill", "install", "--agents-md"])).code, 0);
  const text = readFileSync(join(project, "AGENTS.md"), "utf8");
  assert.ok(text.startsWith("# Project\n\nOur rules.\n"));
  assert.equal(text.split("<!-- aivi:skill:begin -->").length, 2, "one block");
  assert.equal(withAgentsBlock(text), text);
});

// Symlinks need extra rights on Windows; the checks are the same there (lstat sees junctions as links).
const posix = process.platform !== "win32";

test("--agents-md never reads or writes through a symlink", { skip: !posix }, async (t) => {
  const project = scratch(t);
  const secrets = scratch(t);
  const credentials = join(secrets, "credentials.json");
  writeFileSync(credentials, '{"token": "aivi_secret_0123456789"}');
  chmodSync(credentials, 0o600);
  symlinkSync(credentials, join(project, "AGENTS.md"));
  const r = await run(project, ["skill", "install", "--agents-md", "--json"]);
  assert.equal(r.code, 2, r.stdout);
  assert.equal(JSON.parse(r.stdout).error.code, "unsafe_path");
  assert.ok(!r.stdout.includes("aivi_secret"));
  assert.ok(lstatSync(join(project, "AGENTS.md")).isSymbolicLink(), "left as it was");
  assert.equal(readFileSync(credentials, "utf8"), '{"token": "aivi_secret_0123456789"}');
  assert.deepEqual(readdirSync(project), ["AGENTS.md"], "no copy made");
});

test("install refuses a symlinked folder on the way and writes nothing outside the project", { skip: !posix }, async (t) => {
  const project = scratch(t);
  const outside = scratch(t);
  symlinkSync(outside, join(project, ".claude"));
  let r = await run(project, ["skill", "install", "--agent", "claude", "--json"]);
  assert.equal(r.code, 2, r.stdout);
  assert.equal(JSON.parse(r.stdout).error.code, "unsafe_path");
  assert.deepEqual(readdirSync(outside), [], "nothing written through the link");
  // A link deeper down, and at the skill folder itself.
  rmSync(join(project, ".claude"));
  mkdirSync(join(project, ".codex"));
  symlinkSync(outside, join(project, ".codex", "skills"));
  r = await run(project, ["skill", "install", "--agent", "codex", "--force", "--json"]);
  assert.equal(r.code, 2);
  mkdirSync(join(project, ".cursor", "skills"), { recursive: true });
  symlinkSync(outside, join(project, ".cursor", "skills", "aivi"));
  r = await run(project, ["skill", "install", "--agent", "cursor", "--force", "--json"]);
  assert.equal(r.code, 2);
  assert.deepEqual(readdirSync(outside), []);
});

// The whole skill aivi 0.1.0 installed, before the stub (its frontmatter is what counts).
const LEGACY = `---
name: aivi
description: Make or edit Aivi custom templates (home screen and lock screen widgets, Live Activities) and preview them on the person's paired iPhone or iPad with the \`aivi\` CLI. Use when asked to write, change, fix, preview, save or release an Aivi template.
---

# Aivi custom templates

The old instructions.
`;

/** The environment of a CLI that syncs: the test setup turns it off for every other test. */
function syncing(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.AIVI_NO_SKILL_SYNC;
  return env;
}

function place(base: string, agent: string, text: string): string {
  const dir = join(base, ...AGENTS[agent]!.split("/"), "aivi");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), text);
  return join(dir, "SKILL.md");
}

test("any command brings a skill aivi installed in step, in the project and the home folder, and nothing else", async (t) => {
  const project = scratch(t);
  const home = scratch(t);
  const legacy = place(project, "claude", LEGACY);
  const older = place(home, "codex", renderStub(SKILL, "0.0.1"));
  const current = place(home, "cursor", SKILL);
  const mine = place(project, "codex", "---\nname: aivi\ndescription: my own notes about aivi\n---\n\nmine\n");
  const edited = place(home, "agents", "my edits, no frontmatter");

  // The command itself is not changed by it: --version prints only the version.
  const r = await run(project, ["--version"], syncing(home));
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), VERSION);
  assert.equal(r.stderr, "", "silent");
  assert.equal(readFileSync(legacy, "utf8"), SKILL, "the whole old skill became the stub");
  assert.equal(readFileSync(older, "utf8"), SKILL, "another version: rewritten");
  assert.equal(readFileSync(current, "utf8"), SKILL);
  assert.match(readFileSync(mine, "utf8"), /mine/, "a skill aivi did not write is left alone");
  assert.equal(readFileSync(edited, "utf8"), "my edits, no frontmatter");

  // Turned off: nothing is touched.
  writeFileSync(legacy, LEGACY);
  await run(project, ["--version"], { ...syncing(home), AIVI_NO_SKILL_SYNC: "1" });
  assert.equal(readFileSync(legacy, "utf8"), LEGACY);
});

test("the sync is fast, writes only what differs and survives what it cannot read", (t) => {
  const project = scratch(t);
  const home = scratch(t);
  const saved = process.env.AIVI_NO_SKILL_SYNC;
  delete process.env.AIVI_NO_SKILL_SYNC;
  t.after(() => { if (saved !== undefined) process.env.AIVI_NO_SKILL_SYNC = saved; });

  const file = place(home, "claude", renderStub(SKILL, "0.0.1"));
  // A SKILL.md that is a folder, and one too large to be ours: skipped without an error.
  mkdirSync(join(project, ".codex", "skills", "aivi", "SKILL.md"), { recursive: true });
  place(project, "cursor", LEGACY + "x".repeat(70 * 1024));
  // Nothing at all under .agents: skipped.
  mkdirSync(join(project, ".agents"));

  const started = performance.now();
  assert.deepEqual(syncSkills({ bases: [project, home] }), [file]);
  assert.ok(performance.now() - started < 500, "fast");
  assert.equal(readFileSync(file, "utf8"), SKILL);
  assert.deepEqual(syncSkills({ bases: [project, home] }), [], "in step: nothing written");
  // The same folder twice is checked once.
  writeFileSync(file, LEGACY);
  assert.deepEqual(syncSkills({ bases: [home, home] }), [file]);
  // Another version of aivi writes its own.
  assert.deepEqual(syncSkills({ bases: [home], version: "0.2.0" }), [file]);
  assert.equal(skillVersion(readFileSync(file, "utf8")), "0.2.0");
  // A folder that does not exist.
  assert.deepEqual(syncSkills({ bases: [join(home, "missing")] }), []);
});

test("the sync never writes through a symlink on the way to a skill", { skip: !posix }, (t) => {
  const project = scratch(t);
  const outside = scratch(t);
  const saved = process.env.AIVI_NO_SKILL_SYNC;
  delete process.env.AIVI_NO_SKILL_SYNC;
  t.after(() => { if (saved !== undefined) process.env.AIVI_NO_SKILL_SYNC = saved; });
  const target = place(outside, "claude", LEGACY);
  symlinkSync(join(outside, ".claude"), join(project, ".claude"));
  mkdirSync(join(project, ".codex", "skills"), { recursive: true });
  symlinkSync(join(outside, ".claude", "skills", "aivi"), join(project, ".codex", "skills", "aivi"));
  mkdirSync(join(project, ".cursor", "skills", "aivi"), { recursive: true });
  symlinkSync(target, join(project, ".cursor", "skills", "aivi", "SKILL.md"));
  assert.deepEqual(syncSkills({ bases: [project] }), []);
  assert.equal(readFileSync(target, "utf8"), LEGACY);
});

test("--force replaces a SKILL.md it cannot read; without it, that is refused as not ours", { skip: !posix || process.getuid?.() === 0 }, async (t) => {
  const project = scratch(t);
  const file = join(project, ".claude", "skills", "aivi", "SKILL.md");
  mkdirSync(join(project, ".claude", "skills", "aivi"), { recursive: true });
  writeFileSync(file, "unreadable");
  chmodSync(file, 0o000);
  let r = await run(project, ["skill", "install", "--agent", "claude", "--json"]);
  assert.equal(r.code, 2, r.stdout);
  assert.equal(JSON.parse(r.stdout).error.code, "exists");
  r = await run(project, ["skill", "install", "--agent", "claude", "--force", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).installed[0].action, "updated");
  assert.equal(readFileSync(file, "utf8"), SKILL);
});
