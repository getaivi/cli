import { test } from "node:test";
import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { BoundedLog, RateLimiter } from "../src/log.ts";

test("a log nobody reads stops growing and counts what it dropped", () => {
  const stuck = new Writable({ write(_c, _e, _cb) { /* never drains */ } });
  const log = new BoundedLog(stuck, 1024);
  for (let i = 0; i < 10_000; i++) log.write(`rejected a connection ${i}`);
  assert.ok(stuck.writableLength < 1024 + 100, `${stuck.writableLength}`);
  assert.ok(log.droppedLines > 9_000);
});

test("a log that drains reports how many lines it dropped", async () => {
  const lines: string[] = [];
  let release: (() => void) | undefined;
  const slow = new Writable({ write(c, _e, cb) { lines.push(String(c)); release = cb; } });
  const log = new BoundedLog(slow, 0);
  log.write("first");
  log.write("dropped 1");
  log.write("dropped 2");
  release!();
  await new Promise((r) => setTimeout(r, 0));
  log.write("after");
  release!();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(lines.join(""), "first\n(2 log lines dropped: output was not being read)\nafter\n");
});

test("repeated rejections are summarised per window", () => {
  let now = 0;
  const limiter = new RateLimiter(3, 1000, () => now);
  const shown = Array.from({ length: 10 }, () => limiter.allow().show).filter(Boolean).length;
  assert.equal(shown, 3);
  now = 1500;
  assert.deepEqual(limiter.allow(), { show: true, summary: 7 });
});

test("watch output: waits while nobody reads, stops on a closed stream or Ctrl-C", async () => {
  const { outputReady } = await import("../src/cli.ts");
  let drain: (() => void) | undefined;
  const stuck = new Writable({ write(_c, _e, cb) { drain = cb; } });
  stuck.write(Buffer.alloc(100 * 1024));
  const never = new AbortController();
  let settled: boolean | undefined;
  const waiting = outputReady(never.signal, [stuck]).then((v) => (settled = v));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(settled, undefined, "still waiting while output is not read");
  drain!();
  await waiting;
  assert.equal(settled, true);

  const closed = new Writable({ write(_c, _e, cb) { cb(); } });
  closed.destroy();
  assert.equal(await outputReady(never.signal, [closed]), false);

  const blocked = new Writable({ write() {} });
  blocked.write(Buffer.alloc(100 * 1024));
  const cancel = new AbortController();
  setTimeout(() => cancel.abort(), 20);
  assert.equal(await outputReady(cancel.signal, [blocked]), false);
});
