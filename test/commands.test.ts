// The command tree: help for every command, typos, groups (no server, no API).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { COMMAND, HELP, TOP_LEVEL, helpFor, quoteArg, run as line, suggest } from "../src/commands.ts";

const BIN = fileURLToPath(new URL("../bin/aivi.js", import.meta.url));

function run(args: string[], t: { after: (fn: () => unknown) => void }, files: Record<string, unknown> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const dir = mkdtempSync(join(tmpdir(), "aivi-commands-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), JSON.stringify(content));
  const env: NodeJS.ProcessEnv = { ...process.env, AIVI_CONFIG_DIR: join(dir, "config") };
  delete env.AIVI_TOKEN;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { env, cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code: code ?? 99, stdout, stderr }));
  });
}

test("the table: every command has help, and every COMMAND is in it", () => {
  for (const command of Object.values(COMMAND)) assert.ok(helpFor(command.slice("aivi ".length)), command);
  for (const h of HELP) assert.ok(h.usage.every((u) => u.startsWith(`aivi ${h.path}`) || u.startsWith(" ")), h.path);
  assert.equal(line("pull", "Office Garden", "--force"), "aivi pull 'Office Garden' --force");
  // Single quotes on every platform; a quote inside as POSIX shells and PowerShell (Windows) each expect it.
  assert.equal(quoteArg("Sam's", "darwin"), `'Sam'\\''s'`);
  assert.equal(quoteArg("Sam's", "win32"), "'Sam''s'");
  assert.equal(quoteArg("C:\\Users\\RUNNER~1\\card.json", "win32"), "'C:\\Users\\RUNNER~1\\card.json'");
  assert.equal(quoteArg("/tmp/card.json", "linux"), "/tmp/card.json");
  assert.equal(quoteArg("a,b", "linux"), "a,b");
  assert.equal(quoteArg("a,b", "win32"), "'a,b'");
  assert.equal(quoteArg("@x", "win32"), "'@x'");
  assert.equal(suggest("pul"), "pull");
  assert.equal(suggest("templates"), "template");
  assert.equal(suggest("save"), undefined, "edits alone; the verbs people guess are in COMMAND_ALIASES");
  assert.equal(suggest("lsit", ["list", "view"]), "list");
  assert.deepEqual(TOP_LEVEL.slice(0, 6), ["setup", "guide", "pair", "status", "render", "dev"]);
  // `--at` is on both commands that draw a draft.
  for (const path of ["render", "dev"]) {
    const h = helpFor(path)!;
    assert.match(h, new RegExp(`aivi ${path} <file> .*\\[--at WHEN\\]`), path);
    assert.match(h, /--at WHEN +draw as if it were another moment|WHEN in --at is a time relative to now/, path);
  }
});

test("aivi, aivi help, --help and -h print help and exit 0", async (t) => {
  for (const args of [[], ["help"], ["--help"], ["-h"]]) {
    const r = await run(args, t);
    assert.equal(r.code, 0, args.join(" "));
    assert.match(r.stdout, /Preview on your phone:\n  pair /);
    assert.match(r.stdout, /template list +your templates/);
    assert.match(r.stdout, /Exit codes: 0 ok/);
  }
  for (const args of [["help", "render"], ["render", "--help"], ["render", "card.json", "-h"]]) {
    const r = await run(args, t);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /^Draw a template once on the phone/);
    assert.match(r.stdout, /--png PATH/);
  }
  for (const args of [["help", "template", "view"], ["template", "view", "--help"]]) {
    const r = await run(args, t);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /aivi template view <TEMPLATE>/);
  }
  // A group alone lists its commands.
  let r = await run(["template"], t);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /aivi template list/);
  assert.match(r.stdout, /aivi template view/);
  r = await run(["template", "--json"], t);
  assert.equal(r.code, 2);
  assert.equal(JSON.parse(r.stdout).error.next, "aivi help template");
  r = await run(["skill", "--help"], t);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /aivi skill install/);
  // A command of a group documented as one shows the group's help, not "did you mean" itself.
  for (const args of [["skill", "install", "--help"], ["help", "skill", "install"], ["skill", "path", "-h"]]) {
    r = await run(args, t);
    assert.equal(r.code, 0, args.join(" "));
    assert.match(r.stdout, /^The agent skill: install, path, show\./);
  }
  assert.match((await run(["--version"], t)).stdout, /^\d+\.\d+\.\d+/);
});

test("an unknown command: exit 2, a suggestion, nothing run", async (t) => {
  let r = await run(["rendr", "card.json"], t);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /unknown command "aivi rendr"; did you mean `aivi render`\?/);
  assert.equal(r.stdout, "");
  r = await run(["templates", "--json"], t);
  assert.equal(r.code, 2);
  assert.deepEqual(JSON.parse(r.stdout), { status: "error", error: { code: "usage", message: 'unknown command "aivi templates"; did you mean `aivi template`? (`aivi help` lists the commands)', next: "aivi help template" } });
  r = await run(["template", "lsit", "--json"], t);
  assert.equal(JSON.parse(r.stdout).error.next, "aivi template list");
  r = await run(["help", "nope"], t);
  assert.equal(r.code, 2);
  // The commands of before are gone, not aliased.
  for (const old of ["save", "versions", "preview"]) assert.equal((await run([old, "--json"], t)).code, 2, old);
  // A usage error shows that command's usage, not the whole list.
  r = await run(["render"], t);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /name one template file\n\nUsage:\n  aivi render <file>/);
  assert.doesNotMatch(r.stderr, /Save and release/);
  r = await run(["release"], t);
  assert.match(r.stderr, /\n\nUsage:\n  aivi release <TEMPLATE>[^]*`aivi release --help` for more\.\n$/);
  assert.doesNotMatch(r.stderr, /--acknowledge-breaking   with/, "the usage, not the whole help");
});

test("template feature is a staff command (aivi-staff): unknown here, never suggested, in no help", async (t) => {
  for (const args of [["template", "feature", "Sun Arc", "--order", "3", "--as", "aivi"], ["feature", "Sun Arc", "--off"]]) {
    const r = await run([...args, "--json"], t);
    assert.equal(r.code, 2, args.join(" "));
    const error = JSON.parse(r.stdout).error;
    assert.equal(error.code, "usage");
    assert.match(error.message, /^unknown command "aivi (template )?feature" \(`aivi help` lists the commands\)$/, "no did-you-mean");
    assert.equal(error.next, "aivi help");
    assert.doesNotMatch(r.stderr + r.stdout, /did you mean/);
  }
  const help = await run(["help"], t);
  const template = await run(["help", "template"], t);
  for (const text of [help.stdout, template.stdout]) assert.doesNotMatch(text, /feature|Discover/i);
  assert.equal((await run(["help", "template", "feature"], t)).code, 2);
  assert.equal(helpFor("template feature"), undefined);
  assert.ok(!HELP.some((h) => h.path.includes("feature")));
});

test("an error with an obvious next step names it, in the new syntax", async (t) => {
  const r = await run(["status", "--json"], t);
  assert.equal(r.code, 3);
  assert.deepEqual(JSON.parse(r.stdout).error, { code: "no_server", message: "no preview server is running: start one with `aivi pair`", next: "aivi pair" });
});

test("a guessed verb suggests the command aivi has, runs nothing; next reads", async (t) => {
  const error = async (args: string[]) => {
    const r = await run(args, t);
    assert.equal(r.code, 2, args.join(" "));
    return JSON.parse(r.stdout).error as { code: string; message: string; next?: string };
  };
  let e = await error(["save", "card.json", "--json"]);
  assert.equal(e.message, 'unknown command "aivi save"; did you mean `aivi push` (save a template file as a new draft version)? (`aivi help` lists the commands)');
  assert.equal(e.next, "aivi help push", "a write is never next");
  e = await error(["publish", "card.json", "--json"]);
  assert.match(e.message, /did you mean `aivi release` \(release a saved version/);
  assert.equal(e.next, "aivi help release");
  // A command that reads: the line as typed, with only the command fixed.
  e = await error(["check", "card.json", "--json"]);
  assert.match(e.message, /did you mean `aivi render`/);
  assert.equal(e.next, "aivi render card.json");
  assert.equal((await error(["preview", "card.json", "--json"])).next, "aivi render card.json");
  assert.equal((await error(["list", "--json"])).next, "aivi template list");
  assert.equal((await error(["rendr", "card.json", "--json"])).next, "aivi render card.json");
  e = await error(["diff", "--json"]);
  assert.match(e.message, /^unknown command "aivi diff": `aivi pull TEMPLATE --version V --out old\.json` writes a saved version/);
  assert.equal(e.next, "aivi help pull");
  assert.equal((await error(["version", "--json"])).next, "aivi --version");
  const r = await run(["save", "card.json"], t);
  assert.match(r.stderr, /^unknown command "aivi save"; did you mean `aivi push`/);
  assert.equal(r.stdout, "");
});

test("an unknown flag or a wrong value: the closest of that command, before a server or the phone is asked", async (t) => {
  const error = async (args: string[], files: Record<string, unknown> = {}) => {
    const r = await run(args, t, files);
    assert.equal(r.code, 2, `${args.join(" ")}: ${r.stdout}`);
    return JSON.parse(r.stdout).error as { code: string; message: string; next?: string };
  };
  // No server runs here: each of these would be no_server (exit 3) if it got that far.
  let e = await error(["render", "card.json", "--famly", "system_small", "--json"]);
  assert.deepEqual(e, {
    code: "usage", message: 'unknown flag "--famly" for `aivi render`; did you mean `--family`? (`aivi render --help` lists its flags)',
    next: "aivi render card.json --family system_small",
  });
  let r = await run(["render", "card.json", "--famly", "system_small"], t);
  assert.match(r.stderr, /^unknown flag "--famly" for `aivi render`; did you mean `--family`\?[^]*\n\nUsage:\n {2}aivi render <file>/);
  e = await error(["render", "card.json", "--family", "system_smal", "--json"]);
  assert.deepEqual(e, {
    code: "usage", message: '--family "system_smal" is not a widget size, Live Activity region or Island picture; did you mean system_small? (`aivi docs families` lists them)',
    next: "aivi render card.json --family system_small",
  });
  e = await error(["render", "card.json", "--family", "lock_screen,medium", "--json"]);
  assert.match(e.message, /did you mean system_medium\?/);
  assert.equal(e.next, `aivi render card.json --family ${quoteArg("lock_screen,system_medium")}`);
  e = await error(["render", "card.json", "--family", "huge", "--json"]);
  assert.equal(e.next, "aivi docs families", "nothing close: where the names are");
  e = await error(["render", "card.json", "--mode", "drak", "--json"]);
  assert.equal(e.message, '--mode takes light or dark, not "drak"; did you mean dark?');
  assert.equal(e.next, "aivi render card.json --mode dark");
  assert.match((await error(["render", "card.json", "--mode", "vibrant", "--json"])).message, /vibrant is a widget mode \(\$mode\), and the report already renders each size in its modes/);
  e = await error(["render", "card.json", "--hour-cycle", "h24", "--json"]);
  assert.equal(e.next, "aivi render card.json --hour-cycle h23");
  const flight = { scenarios: { Day: { values: {} }, Night: { values: {} } }, families: ["system_small"] };
  e = await error(["render", "card.json", "--scenario", "Nigth", "--json"], { "card.json": flight });
  assert.equal(e.message, 'card.json has no scenario "Nigth"; did you mean "Night"? (its scenarios: "Day", "Night")');
  assert.equal(e.next, "aivi render card.json --scenario Night");
  // dev: the watch you started, again with the fix.
  assert.equal((await error(["dev", "card.json", "--family", "system_smal", "--json"])).next, "aivi dev card.json --family system_small");
  e = await error(["eval", "1", "--family", "system_smal", "--json"]);
  assert.equal(e.next, "aivi eval 1 --family system_small");
  assert.match((await error(["eval", "1", "--region", "system_small", "--json"])).message, /is a widget family, not a Live Activity region: give it with --family/);
  // The spellings the app takes, and a size the template declares that this aivi doesn't know yet, go on.
  for (const [args, files] of [[["render", "card.json", "--family", "systemSmall,compactLeadingLimited", "--json"], { "card.json": {} }], [["render", "card.json", "--family", "system_huge", "--json"], { "card.json": { families: ["system_huge"] } }]] as const) {
    r = await run([...args], t, files);
    assert.equal(r.code, 3, `${args.join(" ")}: ${r.stdout}`);
    assert.equal(JSON.parse(r.stdout).error.code, "no_server");
  }

  // Every command's flags, each in its own error format.
  e = await error(["push", "card.json", "--nwe", "--json"]);
  assert.match(e.message, /did you mean `--new`\?/);
  assert.equal(e.next, "aivi push --help", "a fixed write is never next");
  assert.equal((await error(["status", "--wiat", "5", "--json"])).next, "aivi status --wait 5");
  assert.equal((await error(["template", "list", "--ownr", "any", "--json"])).next, "aivi template list --owner any");
  e = await error(["template", "list", "--owner", "mien", "--json"]);
  assert.equal(e.message, '--owner takes mine, others or any, not "mien"; did you mean mine?');
  assert.equal(e.next, "aivi template list --owner mine");
  assert.equal((await error(["docs", "--lst", "--json"])).next, "aivi docs --list");
  e = await error(["guide", "--jsn", "--json"]);
  assert.match(e.message, /^unknown flag "--jsn" for `aivi guide`; did you mean `--json`\?/);
  assert.equal(e.next, "aivi guide");
  e = await error(["setup", "--no-pari", "--json"]);
  assert.match(e.message, /did you mean `--no-pair`\?/);
  assert.equal(e.next, "aivi setup --help");
  e = await error(["skill", "install", "--forse", "--json"]);
  assert.match(e.message, /^unknown flag "--forse" for `aivi skill install`; did you mean `--force`\?/);
  e = await error(["skill", "install", "--agent", "clade", "--json"]);
  assert.equal(e.message, 'unknown agent "clade": use claude, codex, cursor, agents; did you mean claude?');
  e = await error(["eval", "-1", "--json"]);
  assert.match(e.message, /an argument that starts with - goes after --/);
});
