// Config and output files: private directories are checked, files are not
// written through symlinks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LockBusyError, UnsafePathError, acquireLock, tryLock, checkAncestry, ensurePrivateDir, safeMkdir, readPrivateFile, writeFileAtomic } from "../src/files.ts";
import { controlPath, loadPairing, pairing, rememberPhone, savePairing } from "../src/config.ts";
import { newSecret } from "../src/protocol.ts";
import { readSmallFile, refuseSymlink } from "../src/templates.ts";

const posix = process.platform !== "win32";

function scratch(t: { after: (fn: () => void) => void }): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-files-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a private directory is created 0700; one of ours that is too open is tightened", { skip: !posix }, (t) => {
  const base = scratch(t);
  const fresh = join(base, "a", "b");
  ensurePrivateDir(fresh);
  assert.equal(statSync(fresh).mode & 0o777, 0o700);
  const loose = join(base, "loose");
  mkdirSync(loose, { mode: 0o755 });
  chmodSync(loose, 0o777);
  ensurePrivateDir(loose);
  assert.equal(statSync(loose).mode & 0o777, 0o700);
});

test("a symlink in place of the config directory is refused", { skip: !posix }, (t) => {
  const base = scratch(t);
  const real = join(base, "real");
  mkdirSync(real, { mode: 0o700 });
  symlinkSync(real, join(base, "link"));
  assert.throws(() => ensurePrivateDir(join(base, "link")), UnsafePathError);
  assert.throws(() => loadPairing(join(base, "link")), UnsafePathError);
});

test("the pairing file: written 0600 with no temporary files left, refused when open to others or a symlink", { skip: !posix }, (t) => {
  const dir = join(scratch(t), "config");
  const created = pairing(false, dir);
  assert.equal(created.created, true);
  const file = join(dir, "preview.json");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dir), ["preview.json"]);
  assert.deepEqual(pairing(false, dir).secret, created.secret);
  chmodSync(file, 0o644);
  assert.throws(() => loadPairing(dir), UnsafePathError);
  rmSync(file);
  const elsewhere = join(dirname(dir), "planted.json");
  writeFileSync(elsewhere, JSON.stringify({ secret: "x" }), { mode: 0o600 });
  symlinkSync(elsewhere, file);
  assert.throws(() => loadPairing(dir), UnsafePathError);
  // Saving replaces the symlink itself; the file it pointed to is untouched.
  savePairing({ secret: newSecret(), port: 1234 }, dir);
  assert.equal(lstatSync(file).isSymbolicLink(), false);
  assert.equal(JSON.parse(readFileSync(elsewhere, "utf8")).secret, "x");
  assert.equal(loadPairing(dir)?.port, 1234);
});

test("writeFileAtomic replaces a symlink at the destination instead of writing through it", { skip: !posix }, (t) => {
  const dir = scratch(t);
  const victim = join(dir, "victim.txt");
  writeFileSync(victim, "keep me");
  const dest = join(dir, "card--systemSmall--dark.png");
  symlinkSync(victim, dest);
  writeFileAtomic(dest, Buffer.from("png"), 0o644);
  assert.equal(readFileSync(victim, "utf8"), "keep me");
  assert.equal(lstatSync(dest).isSymbolicLink(), false);
  assert.equal(readFileSync(dest, "utf8"), "png");
  assert.deepEqual(readdirSync(dir).sort(), ["card--systemSmall--dark.png", "victim.txt"]);
});

test("readPrivateFile: missing is undefined, others' permissions are refused", { skip: !posix }, (t) => {
  const dir = scratch(t);
  assert.equal(readPrivateFile(join(dir, "none")), undefined);
  const f = join(dir, "f");
  writeFileSync(f, "x", { mode: 0o600 });
  assert.equal(readPrivateFile(f)?.toString(), "x");
  chmodSync(f, 0o640);
  assert.throws(() => readPrivateFile(f), UnsafePathError);
});

test("a long config path puts the control socket in a private per-user directory", { skip: !posix }, (t) => {
  const dir = join(scratch(t), "x".repeat(80), "config");
  const path = controlPath(dir);
  assert.ok(path.length <= 104);
  assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
  assert.equal(statSync(dirname(path)).uid, process.getuid!());
  assert.equal(statSync(dir).mode & 0o777, 0o700);
});

test("directories other users could change are refused, sticky ones (like /tmp) are fine", { skip: !posix }, (t) => {
  const base = scratch(t);
  const open = join(base, "open");
  mkdirSync(join(open, "mine"), { recursive: true, mode: 0o700 });
  chmodSync(open, 0o777);
  assert.throws(() => checkAncestry(join(open, "mine")), /writable by every user/);
  assert.throws(() => ensurePrivateDir(join(open, "mine")), UnsafePathError);
  chmodSync(open, 0o1777);
  assert.equal(checkAncestry(join(open, "mine")), join(open, "mine"));
  chmodSync(open, 0o775);
  // Group-writable is refused everywhere, even for the user's own primary group (a group can have other members).
  assert.throws(() => checkAncestry(join(open, "mine")), /writable by its group.*Fix: chmod go-w/);
  chmodSync(open, 0o2775); // setgid alone changes nothing
  assert.throws(() => checkAncestry(join(open, "mine")), /writable by its group/);
  chmodSync(open, 0o1775); // sticky: members cannot rename our entries
  assert.equal(checkAncestry(join(open, "mine")), join(open, "mine"));
  chmodSync(open, 0o755);
  // Symlinks are resolved: the result is the real path.
  symlinkSync(join(open, "mine"), join(base, "alias"));
  assert.equal(checkAncestry(join(base, "alias")), join(open, "mine"));
});

test("the startup lock is exclusive, waits for its holder, and takes over a dead holder's lock", async (t) => {
  const dir = scratch(t);
  const lock = join(dir, "preview.lock");
  const release = await acquireLock(lock);
  await assert.rejects(acquireLock(lock, 200), LockBusyError);
  setTimeout(release, 100);
  const again = await acquireLock(lock, 2000);
  again();
  assert.equal(existsSync(lock), false);
  writeFileSync(lock, "999999999 stale", { mode: 0o600 }); // no such process
  const taken = await acquireLock(lock, 200);
  assert.match(readFileSync(lock, "utf8"), new RegExp(`^${process.pid} `));
  taken();
});

test("a symlink another user planted in a shared directory is refused, not followed", { skip: !posix }, (t) => {
  const base = scratch(t);
  // A shared sticky directory (like /tmp) holding a link to a directory of the victim's.
  const shared = join(base, "shared");
  mkdirSync(shared);
  chmodSync(shared, 0o1777);
  const victim = join(base, "victim");
  mkdirSync(victim);
  writeFileSync(join(victim, "result.png"), "precious");
  const planted = join(shared, "shots");
  symlinkSync(victim, planted);
  // Pretend the link belongs to another user: everything else keeps its real owner.
  const me = process.getuid!();
  const trust = (owner: number, path: string) => path !== planted && (owner === 0 || owner === me);
  assert.throws(() => checkAncestry(planted, trust), /symlink that belongs to another user/);
  assert.throws(() => safeMkdir(join(planted, "more"), 0o755, trust), /symlink that belongs to another user/);
  assert.equal(existsSync(join(victim, "more")), false, "nothing was created through the link");
  assert.equal(readFileSync(join(victim, "result.png"), "utf8"), "precious");
  // The same link, owned by this user, is followed to its checked target.
  assert.equal(checkAncestry(planted), victim);
  // A link whose target sits under an unsafe directory is refused too.
  const open = join(base, "open");
  mkdirSync(join(open, "inner"), { recursive: true });
  chmodSync(open, 0o777);
  symlinkSync(join(open, "inner"), join(base, "link2"));
  assert.throws(() => checkAncestry(join(base, "link2")), /writable by every user/);
  chmodSync(open, 0o755);
});

test("safeMkdir creates missing folders only below a checked prefix", { skip: !posix }, (t) => {
  const base = scratch(t);
  const made = safeMkdir(join(base, "a", "b", "c"), 0o755);
  assert.equal(made, join(base, "a", "b", "c"));
  assert.ok(statSync(made).isDirectory());
});

test("the lock holds across processes racing to reclaim a dead holder's lock", { skip: !posix, timeout: 60_000 }, async (t) => {
  const dir = scratch(t);
  const lock = join(dir, "preview.lock");
  writeFileSync(lock, "999999999 dead", { mode: 0o600 });
  const log = join(dir, "log");
  const script = `import { acquireLock } from ${JSON.stringify(new URL("../src/files.ts", import.meta.url).href)};
import { appendFileSync } from "node:fs";
const release = await acquireLock(${JSON.stringify(lock)}, 20000);
appendFileSync(${JSON.stringify(log)}, "in " + process.pid + "\\n");
await new Promise((r) => setTimeout(r, 40));
appendFileSync(${JSON.stringify(log)}, "out " + process.pid + "\\n");
release();`;
  const { spawn } = await import("node:child_process");
  const runs = Array.from({ length: 8 }, () => new Promise<number | null>((res) => spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "inherit" }).on("exit", res)));
  assert.deepEqual(await Promise.all(runs), Array(8).fill(0));
  const lines = readFileSync(log, "utf8").trim().split("\n");
  assert.equal(lines.length, 16);
  for (let i = 0; i < lines.length; i += 2) {
    const [a, pa] = lines[i].split(" "), [b, pb] = lines[i + 1].split(" ");
    assert.deepEqual([a, b, pa], ["in", "out", pb], "holders never overlap");
  }
  assert.equal(existsSync(lock), false);
  assert.deepEqual(readdirSync(dir).sort(), ["log"]);
});

test("tryLock never waits, and of processes racing to reclaim a dead holder's lock, one at a time gets it", { skip: !posix, timeout: 60_000 }, async (t) => {
  const dir = scratch(t);
  const lock = join(dir, "notice.lock");
  const release = tryLock(lock)!;
  assert.ok(release);
  const start = Date.now();
  assert.equal(tryLock(lock), undefined, "held by a live process");
  assert.ok(Date.now() - start < 100);
  release();
  // A fresh lock taken after a reclaim is never removed by a second reclaimer.
  writeFileSync(lock, "999999999 dead", { mode: 0o600 });
  const log = join(dir, "log");
  const script = `import { tryLock } from ${JSON.stringify(new URL("../src/files.ts", import.meta.url).href)};
import { appendFileSync } from "node:fs";
const go = Date.now() + 300;
while (Date.now() < go);
const release = tryLock(${JSON.stringify(lock)});
if (release) {
  appendFileSync(${JSON.stringify(log)}, "in " + process.pid + "\\n");
  await new Promise((r) => setTimeout(r, 400));
  appendFileSync(${JSON.stringify(log)}, "out " + process.pid + "\\n");
  release();
}`;
  const { spawn } = await import("node:child_process");
  const runs = Array.from({ length: 8 }, () => new Promise<number | null>((res) => spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "inherit" }).on("exit", res)));
  assert.deepEqual(await Promise.all(runs), Array(8).fill(0));
  const lines = readFileSync(log, "utf8").trim().split("\n");
  for (let i = 0; i < lines.length; i += 2) {
    const [a, pa] = lines[i]!.split(" "), [b, pb] = lines[i + 1]!.split(" ");
    assert.deepEqual([a, b, pa], ["in", "out", pb], "holders never overlap");
  }
  assert.ok(lines.length >= 2, "someone took over the dead holder's lock");
  assert.equal(existsSync(lock), false);
  assert.deepEqual(readdirSync(dir).sort(), ["log"]);
});

test("a symlink is refused before it is opened, as O_NOFOLLOW refuses it (the check where that flag is missing)", (t) => {
  const dir = scratch(t);
  const target = join(dir, "target.json");
  const link = join(dir, "link.json");
  writeFileSync(target, "{}");
  refuseSymlink(target); // a plain file
  refuseSymlink(join(dir, "missing.json")); // left to the open
  try { symlinkSync(target, link); } catch (e) {
    t.skip(`cannot create a symlink here: ${(e as Error).message}`);
    return;
  }
  assert.throws(() => refuseSymlink(link), (e: NodeJS.ErrnoException) => e.code === "ELOOP");
  // Whichever way this platform refuses it, readSmallFile does.
  assert.throws(() => readSmallFile(link, 1024), (e: NodeJS.ErrnoException) => e.code === "ELOOP");
  assert.equal(readSmallFile(target, 1024), "{}");
});

test("the paired phone is kept with its pairing: once per name, only for the saved secret, gone with a new pairing", (t) => {
  const dir = join(scratch(t), "config");
  const first = pairing(false, dir);
  assert.equal(first.phone, undefined);
  rememberPhone(first.secret, { name: "  Sam's iPhone  ", model: "iPhone18,1", system: "iOS 27.2" }, dir);
  assert.deepEqual(loadPairing(dir)?.phone, { name: "Sam's iPhone", model: "iPhone18,1" });
  assert.equal(loadPairing(dir)?.secret.equals(first.secret), true, "the secret stays");
  // Another pairing's phone, or one that names nothing, changes nothing.
  rememberPhone(newSecret(), { name: "Someone else's" }, dir);
  rememberPhone(first.secret, { name: 42 }, dir);
  assert.deepEqual(loadPairing(dir)?.phone, { name: "Sam's iPhone", model: "iPhone18,1" });
  // A port change keeps it; a long name is cut.
  savePairing({ ...loadPairing(dir)!, port: 5000 }, dir);
  assert.equal(loadPairing(dir)?.phone?.name, "Sam's iPhone");
  rememberPhone(first.secret, { name: "x".repeat(500) }, dir);
  assert.deepEqual(loadPairing(dir)?.phone, { name: "x".repeat(64) });
  // A new pairing (`serve --new-pairing`) was used by no phone yet.
  const fresh = pairing(true, dir);
  assert.equal(fresh.phone, undefined);
  assert.equal(loadPairing(dir)?.phone, undefined);
});
