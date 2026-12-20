// `aivi guide`: the agent instructions, printed by the CLI itself. It names
// only commands and flags this CLI has (so it can't drift from them), and
// `aivi --help` points to it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GUIDE_FILE, guideCommand, guideSections, guideText, invokedAs } from "../src/guide.ts";
import { helpFor, overview } from "../src/commands.ts";
import { VERSION } from "../src/server.ts";

const BIN = fileURLToPath(new URL("../bin/aivi.js", import.meta.url));
const GUIDE = readFileSync(GUIDE_FILE, "utf8");

function run(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], { cwd }, (error, stdout, stderr) =>
      resolve({ code: error ? (typeof error.code === "number" ? error.code : 99) : 0, stdout, stderr }));
  });
}

function scratch(t: { after: (fn: () => void) => void }): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-guide-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("aivi guide prints the instructions for this version; --json has them by section", async (t) => {
  let r = await run(scratch(t), ["guide"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, guideText());
  assert.ok(r.stdout.startsWith(`# Aivi custom templates: the guide for aivi ${VERSION}\n`));

  r = await run(scratch(t), ["guide", "--json"]);
  assert.equal(r.code, 0);
  const answer = JSON.parse(r.stdout);
  assert.equal(answer.status, "ok");
  assert.equal(answer.version, VERSION);
  assert.equal(answer.text, guideText());
  const ids = answer.sections.map((s: { id: string }) => s.id);
  assert.deepEqual(ids, guideSections().map((s) => s.id));
  for (const id of ["intro", "setup", "the-loop", "fixing-issues", "exit-codes-and-errors", "suggested-commands", "mistakes-to-avoid"]) assert.ok(ids.includes(id), id);
  for (const s of answer.sections) assert.ok(s.title && s.text && !s.text.startsWith("## "), s.id);

  r = await run(scratch(t), ["guide", "extra"]);
  assert.equal(r.code, 2);
  r = await run(scratch(t), ["guide", "--nope", "--json"]);
  assert.equal(r.code, 2);
  assert.equal(JSON.parse(r.stdout).error.code, "usage");
});

test("the guide covers what the skill used to: the loop, issues, fixing, release, pull, suggested commands", () => {
  for (const needle of [
    "aivi pair --json", "aivi status --wait 120 --json", "aivi render", "aivi pull", "aivi release", "aivi push",
    "report.errors", "outcome_unknown", "`next`", "--force", "aivi docs", "aivi setup --json",
  ]) assert.ok(GUIDE.includes(needle), needle);
  assert.ok(!GUIDE.includes("—"), "no em-dashes");
  assert.ok(!GUIDE.startsWith("#"), "the title, with the version, is added when printed");
});

test("the guide asks for every size that reads well before rendering, and for each size in its modes", () => {
  const choose = GUIDE.indexOf("**Choose sizes.**");
  assert.ok(choose > 0 && choose < GUIDE.indexOf("**Render and look.**"), "choosing sizes comes before rendering");
  for (const needle of ["People can add a widget only in the sizes its", "`aivi docs families`", "Leaving a size out is", "`accessory_inline` is one line"]) {
    assert.ok(GUIDE.includes(needle), needle);
  }
  assert.match(GUIDE, /declared size and region in both appearances, and in its modes/);
});

test("the guide takes a released template to a working widget or activity: made in the app, values, presses", () => {
  const section = guideSections().find((s) => s.id === "after-the-release-widgets-activities-and-presses");
  assert.ok(section, "a section after the release");
  for (const needle of [
    "Get on the template's page", "The API cannot", "`Button Test Widget` gives `button-test-widget`",
    "`content` is the values themselves", "no `template` key", "`{\"state\": \"ONGOING\", \"content\": {...}}`", "`\"state\": \"IDLE\"` ends it",
    "`widget.action.v1` or `activity.action.v1`", "`data.data`", "`occurred_at` is when Aivi's server took the press",
    "arrives answers it, a toggle included", "`ONGOING` update of the same card", "`aivi docs api`",
  ]) assert.ok(section.text.includes(needle), needle);
});

test("aivi --help points agents to the guide in one line", async (t) => {
  for (const args of [[], ["--help"], ["help"]]) {
    const r = await run(scratch(t), args);
    assert.equal(r.code, 0);
    assert.equal(r.stdout.split("\n").filter((l) => l.includes("aivi guide")).filter((l) => /^Agents: run `aivi guide` first\.$/.test(l)).length, 1);
    assert.match(r.stdout, /^ {2}setup +set up this computer/m);
  }
});

test("every command and flag the guide names exists in this CLI", async (t) => {
  const commands = [...GUIDE.matchAll(/`(aivi [^`]+)`/g)].map((m) => m[1]!);
  assert.ok(commands.length >= 10, `${commands.length} commands`);
  for (const command of commands) {
    const words = command.split(/\s+/).slice(1).filter((w) => /^[a-z]+$/.test(w));
    if (!words.length) continue; // `aivi <command> --help`
    // `aivi template list` is a group and its command; `aivi docs hstack` a command and its argument.
    const path = words[0] === "template" || words[0] === "skill" ? words.slice(0, 2).join(" ") : words[0]!;
    const r = await run(scratch(t), [...path.split(" "), "--help"]);
    assert.equal(r.code, 0, `${command}: ${r.stderr}`);
    for (const flag of command.match(/--[a-z][a-z-]*/g) ?? []) assert.ok(r.stdout.includes(flag), `${flag} in ${command}`);
  }
  // The docs topics it points at are checked where they are made, with the docs site.
});

test("every key of a --json answer the guide names is in that command's --help", () => {
  // The help of the command whose answer holds the key; "" is \`aivi --help\`, which has the error object.
  const helpOf = (path: string) => (path === "" ? overview(VERSION) : helpFor(path)!);
  const documented = (path: string, key: string) => helpOf(path).includes(`"${key}"`);
  // A dotted name (\`report.errors\`, \`images[].path\`) is found by itself: each needs the
  // command whose answer it is in, by its whole name or its first key, or a reason it is no answer.
  const ANSWER: Record<string, string> = {
    steps: "setup", phone: "status", files: "pull", report: "render", images: "render", stress: "render",
    "error.next": "", "error.suggestions": "docs",
  };
  const NOT_AN_ANSWER: Record<string, string> = {
    data: "a press's webhook body (aivi docs actions)",
    activity: "a webhook event type (activity.action.v1)",
    widget: "a webhook event type (widget.action.v1)",
    frame: "a template field",
    text: "an issue code",
    lint: "an issue code",
    strings: "an issue code (strings.incomplete)",
    card: "a file name (card.json)",
  };
  const dotted = [...new Set([...GUIDE.matchAll(/`([A-Za-z_]\w*(?:\[\])?(?:\.[A-Za-z_]\w*(?:\[\])?)+)`/g)].map((m) => m[1]!))];
  assert.ok(dotted.length >= 15, dotted.join(" "));
  for (const name of dotted) {
    const keys = name.replaceAll("[]", "").split(".");
    if (Object.hasOwn(NOT_AN_ANSWER, keys[0]!)) continue;
    const path = ANSWER[name] ?? ANSWER[keys[0]!];
    assert.ok(path !== undefined, `\`${name}\` in the guide: which command's --json answer is it in? (ANSWER, or NOT_AN_ANSWER with why)`);
    for (const key of keys) assert.ok(documented(path, key), `"${key}" of \`${name}\` in \`aivi ${path} --help\``);
  }
  // A bare name can't be told from a template's field by its look, so the guide's are listed:
  // each must still be in the guide, as a key of that command's answer.
  const BARE: [string, string][] = [
    ["qr", "pair"], ["url", "pair"], ["waiting", "setup"],
    ["from_others", "template list"],
    ["value", "eval"], ["type", "eval"], ["error", "eval"], ["column", "eval"],
    ["phone", "render"], ["name", "render"], ["aivi", "render"], ["system", "render"],
    ["file", "render"], ["line", "render"], ["code", "render"], ["message", "render"], ["pointer", "render"], ["suggestion", "render"],
    ["leftOut", "render"], ["status", "render"],
    ["version", "status"], ["build", "status"],
    ["notice", ""], ["id", ""], ["next", ""],
  ];
  for (const [key, path] of BARE) {
    assert.ok(GUIDE.includes(`\`${key}\``), `\`${key}\` is no longer in the guide: drop it here`);
    // `waiting` is a value (of steps.pair's "status"), not a key.
    assert.ok(key === "waiting" ? helpOf(path).includes(key) : documented(path, key), `"${key}" in \`aivi ${path} --help\``);
  }
});

test("aivi guide run through npx with no aivi on PATH says to run every command as npx", (t) => {
  assert.equal(invokedAs({ throughNpx: () => true, aiviOnPath: () => undefined }), "npx -y @getaivi/cli");
  assert.equal(invokedAs({ throughNpx: () => true, aiviOnPath: () => "/usr/local/bin/aivi" }), "aivi");
  assert.equal(invokedAs({ throughNpx: () => false, aiviOnPath: () => undefined }), "aivi");
  let stdout = "";
  const write = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: never[]) => (typeof chunk === "string" ? ((stdout += chunk), true) : write.call(process.stdout, chunk, ...rest))) as typeof process.stdout.write;
  t.after(() => { process.stdout.write = write; });
  assert.equal(guideCommand(["--json"], "npx -y @getaivi/cli"), 0);
  process.stdout.write = write;
  const answer = JSON.parse(stdout);
  assert.equal(answer.command, "npx -y @getaivi/cli");
  assert.ok(answer.text.startsWith(`# Aivi custom templates: the guide for aivi ${VERSION}\n\n\`aivi\` is not installed on this computer: run every \`aivi\` command below as \`npx -y @getaivi/cli\``), answer.text.slice(0, 300));
  assert.ok(!guideText().includes("is not installed on this computer"), "the note only through npx");
});
