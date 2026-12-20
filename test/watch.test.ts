import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, renameSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { watchFiles, type Watch } from "../src/watch.ts";

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
// macOS reports writes made just before a watch starts, a little late; let them pass.
const settle = () => tick(300);
/** Waits up to `ms` for `ok()`; macOS can report one save as two events, late, so a save is checked by "it fired", not by an exact count. */
async function until(ok: () => boolean, ms = 2000) {
  for (const end = Date.now() + ms; !ok() && Date.now() < end;) await tick(20);
  return ok();
}

/** A folder with card.json, removed after the test; watchers given to `own` are closed then, even when an assertion fails. */
function setup(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-watch-")));
  const file = join(dir, "card.json");
  writeFileSync(file, "{}");
  const watches: Watch[] = [];
  t.after(() => { for (const w of watches) w.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, file, own: (w: Watch) => (watches.push(w), w) };
}

test("a burst of saves fires once, after the burst", async (t) => {
  const { file, own } = setup(t);
  let count = 0;
  own(watchFiles([file], () => count++, 80));
  await settle(); count = 0;
  for (let i = 0; i < 6; i++) { writeFileSync(file, JSON.stringify({ i })); await tick(15); }
  assert.equal(count, 0, "nothing fires during the burst");
  await tick(200);
  assert.equal(count, 1);
});

test("saves that replace the file (write a temporary file, rename over) keep firing", async (t) => {
  const { dir, file, own } = setup(t);
  let count = 0;
  own(watchFiles([file], () => count++, 50));
  await settle(); count = 0;
  for (let i = 0; i < 3; i++) {
    const before = count;
    const tmp = join(dir, `.card.json.${i}.tmp`);
    writeFileSync(tmp, JSON.stringify({ i }));
    renameSync(tmp, file);
    assert.ok(await until(() => count > before), `save ${i + 1} fired`);
    await tick(200);
  }
});

test("saves that move the old file away and write a new one (backup-then-write editors) fire too", async (t) => {
  const { dir, file, own } = setup(t);
  let count = 0;
  own(watchFiles([file], () => count++, 50));
  await settle(); count = 0;
  for (let i = 0; i < 2; i++) {
    const before = count;
    renameSync(file, join(dir, "card.json~"));
    writeFileSync(file, JSON.stringify({ i }));
    assert.ok(await until(() => count > before), `save ${i + 1} fired`);
    await tick(200);
  }
});

test("other files in the folder do not fire; a second watched file does", async (t) => {
  const { dir, file, own } = setup(t);
  const values = join(dir, "values.json");
  writeFileSync(values, "{}");
  let count = 0;
  own(watchFiles([file, values], () => count++, 50));
  await settle(); count = 0;
  writeFileSync(join(dir, "notes.txt"), "x");
  await tick(200);
  assert.equal(count, 0);
  writeFileSync(values, '{"a":1}');
  await tick(200);
  assert.equal(count, 1);
});

test("when a later folder cannot be watched, the earlier watchers are closed", async (t) => {
  const { dir, file } = setup(t);
  // A child process exits by itself only if no watcher is left open.
  const script = `import { watchFiles } from ${JSON.stringify(new URL("../src/watch.ts", import.meta.url).href)};
try { watchFiles([${JSON.stringify(file)}, ${JSON.stringify(join(dir, "missing", "x.json"))}], () => {}); } catch { process.exitCode = 7; }`;
  const { spawnSync } = await import("node:child_process");
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { timeout: 5000 });
  assert.equal(r.status, 7, `exited ${r.status} (${r.signal ?? "no signal"})`);
});
