// Mistakes on the command line, caught before anything runs: the closest
// flag, value or command, and the `next` that fixes only that (no server,
// no phone).
import { test } from "node:test";
import assert from "node:assert/strict";
import { REPEATABLE, closestFlag, closestValue, commandLine, nextAfter, parseFlags, withFix, FlagError } from "../src/args.ts";
import { COMMAND_ALIASES, HELP, TOP_LEVEL, quoteArg, suggestCommand } from "../src/commands.ts";

const RENDER = { json: { type: "boolean" }, family: { type: "string", multiple: true }, mode: { type: "string", multiple: true }, png: { type: "string" } } as const;

/** The FlagError `fn` throws. */
function flagError(fn: () => unknown): FlagError {
  try { fn(); } catch (e) { if (e instanceof FlagError) return e; throw e; }
  assert.fail("no FlagError");
}

test("closestFlag: case and _ ignored, the aliases agents reach for, then edits", () => {
  const names = ["family", "mode", "png", "json", "hour-cycle", "dry-run", "help"];
  assert.equal(closestFlag("famly", names), "family");
  assert.equal(closestFlag("Family", names), "family");
  assert.equal(closestFlag("hour_cycle", names), "hour-cycle");
  assert.equal(closestFlag("dryrun", names), "dry-run");
  assert.equal(closestFlag("families", names), "family", "the template's own word");
  assert.equal(closestFlag("output", names), "png");
  assert.equal(closestFlag("output", ["out", "png"]), "out");
  assert.equal(closestFlag("jsn", names), "json");
  assert.equal(closestFlag("bogus", names), undefined);
});

test("closestValue: the same name in another case or spelling, a size by its last word, a typo", () => {
  const families = ["system_small", "system_medium", "accessory_circular", "lock_screen", "small", "island_expanded"];
  assert.equal(closestValue("system_smal", families), "system_small");
  assert.equal(closestValue("System-Small", families), "system_small");
  assert.equal(closestValue("medium", families), "system_medium");
  assert.equal(closestValue("circular", families), "accessory_circular");
  assert.equal(closestValue("expanded", families), "island_expanded");
  assert.equal(closestValue("huge", families), undefined);
  assert.equal(closestValue("drak", ["light", "dark"]), "dark");
  assert.equal(closestValue("h24", ["h12", "h23"]), "h23");
  assert.equal(closestValue("nigth", ["Day", "Night"]), "Night", "scenarios keep their own case");
  assert.equal(closestValue("", ["light", "dark"]), undefined);
});

test("withFix replaces only the wrong value, in each spelling, never after --", () => {
  const fix = { flag: "family", bad: "system_smal", good: "system_small", list: true };
  assert.deepEqual(withFix(["card.json", "--family", "system_smal", "--json"], fix), ["card.json", "--family", "system_small", "--json"]);
  assert.deepEqual(withFix(["card.json", "--family=lock_screen,system_smal"], fix), ["card.json", "--family=lock_screen,system_small"]);
  assert.deepEqual(withFix(["--family", "lock_screen", "--family", "system_smal"], fix), ["--family", "lock_screen", "--family", "system_small"]);
  assert.equal(withFix(["card.json", "--", "--family", "system_smal"], fix), undefined);
  assert.equal(withFix(["card.json", "--mode", "system_smal"], fix), undefined);
  // A scenario's name is one value, commas and all.
  assert.deepEqual(withFix(["--scenario", "Gate chnage"], { flag: "scenario", bad: "Gate chnage", good: "Gate change" }), ["--scenario", "Gate change"]);
});

test("commandLine drops --json and quotes for the shell; nextAfter repeats only commands that read", () => {
  assert.equal(commandLine("render", ["card.json", "--json", "--family", "system_small"]), "aivi render card.json --family system_small");
  assert.equal(commandLine("eval", ["--", "--json"]), "aivi eval -- --json", "an expression after -- is kept");
  assert.equal(commandLine("render", ["My card.json"]), `aivi render ${quoteArg("My card.json")}`);
  assert.equal(nextAfter("render", ["card.json"]), "aivi render card.json");
  assert.equal(nextAfter("render", undefined), "aivi render --help");
  assert.equal(nextAfter("dev", ["card.json", "--scenario", "Night"]), "aivi dev card.json --scenario Night", "the watch you started, again");
  for (const writes of ["push", "release", "pull", "link", "template edit", "login", "logout", "setup", "serve", "pair", "stop", "skill install"]) {
    assert.ok(!REPEATABLE.has(writes), writes);
    assert.equal(nextAfter(writes, ["card.json"]), `aivi ${writes} --help`);
  }
  for (const path of REPEATABLE) assert.ok(HELP.some((h) => h.path === path || h.path === path.split(" ")[0]), path);
});

test("parseFlags: an unknown flag names the closest of that command, a missing value and an extra argument say so", () => {
  let e = flagError(() => parseFlags("render", ["card.json", "--famly", "system_small", "--json"], RENDER));
  assert.equal(e.message, 'unknown flag "--famly" for `aivi render`; did you mean `--family`? (`aivi render --help` lists its flags)');
  assert.equal(e.next, "aivi render card.json --family system_small");
  e = flagError(() => parseFlags("render", ["card.json", "--famly=system_small"], RENDER));
  assert.equal(e.next, "aivi render card.json --family=system_small");
  // -family reads as -f -a -m ... to parseArgs: the whole word is what was meant.
  e = flagError(() => parseFlags("render", ["card.json", "-family", "x"], RENDER));
  assert.match(e.message, /^unknown flag "-family" for `aivi render`; did you mean `--family`\?/);
  // Nothing close: the help, and where an argument that starts with - goes.
  e = flagError(() => parseFlags("eval", ["-1"], { json: { type: "boolean" } }));
  assert.equal(e.message, 'unknown flag "-1" for `aivi eval` (`aivi eval --help` lists its flags; an argument that starts with - goes after --)');
  assert.equal(e.next, "aivi eval --help");
  // A command that writes: the suggestion in the message, its help as next.
  e = flagError(() => parseFlags("pull", ["Garden", "--forse"], { force: { type: "boolean" } }));
  assert.match(e.message, /did you mean `--force`\?/);
  assert.equal(e.next, "aivi pull --help");
  // Flags taken before parsing are suggested too.
  e = flagError(() => parseFlags("template view", ["Garden", "--ass", "aivi"], {}, true, ["as"]));
  assert.match(e.message, /did you mean `--as`\?/);
  e = flagError(() => parseFlags("render", ["card.json", "--family"], RENDER));
  assert.equal(e.message, "--family needs a value");
  e = flagError(() => parseFlags("render", ["card.json", "--png", "--json"], RENDER));
  assert.match(e.message, /^--png needs a value \(it was followed by --json; a value that starts with - is written --png=--json\)$/);
  e = flagError(() => parseFlags("render", ["card.json", "--json=yes"], RENDER));
  assert.equal(e.message, "--json takes no value");
  e = flagError(() => parseFlags("guide", ["extra"], { json: { type: "boolean" } }, false));
  assert.equal(e.message, '`aivi guide` takes no argument "extra" (`aivi guide --help` lists its flags)');
  // A line that parses parses as before.
  assert.deepEqual(parseFlags("render", ["card.json", "--family", "a", "--family", "b"], RENDER).values.family, ["a", "b"]);
});

test("suggestCommand: the verbs people guess, then typos; every alias points at a real command", () => {
  assert.deepEqual(suggestCommand("save"), { command: "push", alias: {} });
  assert.deepEqual(suggestCommand("Publish"), { command: "release", alias: {} });
  assert.equal(suggestCommand("check")?.command, "render");
  assert.equal(suggestCommand("preview")?.command, "render");
  assert.equal(suggestCommand("list")?.command, "template list");
  assert.match(suggestCommand("diff")?.alias?.note ?? "", /aivi pull TEMPLATE --version V --out old\.json/);
  assert.deepEqual(suggestCommand("rendr"), { command: "render" });
  assert.equal(suggestCommand("frobnicate"), undefined);
  assert.equal(suggestCommand("constructor"), undefined, "own keys only");
  for (const [verb, { command }] of Object.entries(COMMAND_ALIASES)) {
    assert.ok(!TOP_LEVEL.includes(verb), `${verb} is a command itself`);
    assert.ok(command === "--version" || HELP.some((h) => h.path === command), `${verb}: ${command}`);
  }
});
