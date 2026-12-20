// Random and malformed input at the server, before and after the handshake.
// The server must stay up, keep serving a good phone, and not grow without
// bound. Seeded, so a failure reproduces.
import { test } from "node:test";
import assert from "node:assert/strict";
import { connect } from "node:net";
import { PreviewServer } from "../src/server.ts";
import { PROTOCOL_VERSION, WS_PATH, b64url, newNonce, newSecret, serverId } from "../src/protocol.ts";
import { FakePhone } from "./fake-phone.ts";

function rng(seed: number) {
  let x = seed >>> 0 || 1;
  const next = () => ((x ^= x << 13), (x ^= x >>> 17), (x ^= x << 5), (x >>> 0) / 2 ** 32);
  return {
    int: (n: number) => Math.floor(next() * n),
    bytes: (n: number) => Buffer.from(Array.from({ length: n }, () => Math.floor(next() * 256))),
    pick: <T>(xs: T[]) => xs[Math.floor(next() * xs.length)],
    chance: (p: number) => next() < p,
  };
}

const UPGRADE = `GET ${WS_PATH} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`;

function frame(r: ReturnType<typeof rng>): Buffer {
  const opcode = r.pick([0x0, 0x1, 0x2, 0x8, 0x9, 0xa, 0x3, 0xb]);
  const payload = r.chance(0.5) ? r.bytes(r.int(200)) : Buffer.from(JSON.stringify({ type: r.pick(["hello", "ready", "ping", "x"]), v: r.pick([1, 2, "1", null]), n: r.int(10) }));
  const head = [(r.chance(0.8) ? 0x80 : 0) | (r.chance(0.05) ? 0x40 : 0) | opcode];
  const mask = r.chance(0.95);
  const lengthMode = r.int(10);
  let len: Buffer;
  if (lengthMode === 0) { len = Buffer.alloc(9); len[0] = 127; len.writeBigUInt64BE(BigInt(r.int(2 ** 31)) * 4n, 1); } // claims huge
  else if (lengthMode === 1) { len = Buffer.alloc(3); len[0] = 126; len.writeUInt16BE(payload.length, 1); } // maybe non-minimal
  else if (payload.length < 126) len = Buffer.from([payload.length]);
  else { len = Buffer.alloc(3); len[0] = 126; len.writeUInt16BE(payload.length, 1); }
  if (mask) len[0] |= 0x80;
  const key = r.bytes(4);
  const body = mask ? Buffer.from(payload.map((b, i) => b ^ key[i & 3])) : payload;
  return Buffer.concat([Buffer.from(head), len, mask ? key : Buffer.alloc(0), body]);
}

/**
 * Sends `input` in small pieces. With `afterUpgrade`, sends the upgrade
 * first and the frames only once the 101 has arrived, so they reach the
 * WebSocket parser rather than the HTTP one.
 */
function blast(port: number, input: { bytes: Buffer; afterUpgrade?: Buffer }): Promise<boolean> {
  return new Promise((resolve) => {
    const tcp = connect(port, "127.0.0.1");
    let upgraded = false;
    let reply = "";
    const done = () => { clearTimeout(timer); tcp.destroy(); resolve(upgraded); };
    const timer = setTimeout(done, 300);
    const send = (bytes: Buffer) => { for (let i = 0; i < bytes.length; i += 97) tcp.write(bytes.subarray(i, i + 97)); };
    tcp.on("error", done);
    tcp.on("close", done);
    tcp.on("data", (c) => {
      if (upgraded || !input.afterUpgrade) return;
      reply += c.toString("latin1");
      if (reply.startsWith("HTTP/1.1 101") && reply.includes("\r\n\r\n")) { upgraded = true; send(input.afterUpgrade); }
    });
    tcp.on("connect", () => send(input.bytes));
  });
}

function preAuthInput(r: ReturnType<typeof rng>, id: string): { bytes: Buffer; afterUpgrade?: Buffer } {
  switch (r.int(5)) {
    case 0: return { bytes: r.bytes(r.int(2000)) };
    case 1: return { bytes: Buffer.from(UPGRADE), afterUpgrade: r.bytes(1 + r.int(500)) };
    case 2: return { bytes: Buffer.from(UPGRADE), afterUpgrade: Buffer.concat(Array.from({ length: 1 + r.int(20) }, () => frame(r))) };
    case 3: {
      // A hello with random field values, then garbage.
      const hello = { type: "hello", v: r.pick([PROTOCOL_VERSION, 0, "1", null]), id: r.pick([id, "", 5]), nonce: r.pick([b64url(newNonce()), "", "!!", b64url(r.bytes(15))]), epk: r.pick([b64url(r.bytes(32)), b64url(Buffer.alloc(32)), 7, undefined]) };
      const text = Buffer.from(JSON.stringify(hello));
      const key = r.bytes(4);
      const head = Buffer.from([0x81, 0x80 | (text.length < 126 ? text.length : 0)]);
      if (text.length >= 126) return { bytes: Buffer.from(UPGRADE) };
      return { bytes: Buffer.from(UPGRADE), afterUpgrade: Buffer.concat([head, key, Buffer.from(text.map((b, i) => b ^ key[i & 3])), ...Array.from({ length: r.int(5) }, () => frame(r))]) };
    }
    default: {
      // HTTP request lines and headers gone wrong.
      const lines = [r.pick(["GET", "POST", "G\0T", "GET GET"]) + " " + r.pick([WS_PATH, "//x:bad/aivi-preview", "*", "/%zz", "/" + "a".repeat(r.int(5000))]) + " HTTP/1.1", "Host: x", r.pick(["Upgrade: websocket", "Upgrade:", ""]), "Connection: Upgrade", `Sec-WebSocket-Key: ${r.pick(["dGhlIHNhbXBsZSBub25jZQ==", "x", ""])}`, `Sec-WebSocket-Version: ${r.pick(["13", "8", ""])}`];
      return { bytes: Buffer.from(lines.slice(0, 1 + r.int(lines.length)).join("\r\n") + (r.chance(0.7) ? "\r\n\r\n" : "")) };
    }
  }
}

function postAuthMessage(r: ReturnType<typeof rng>): object {
  const deep = (d: number): unknown => (d === 0 ? r.pick([1, "s", null, true, -1, 1e308]) : r.chance(0.5) ? [deep(d - 1)] : { a: deep(d - 1), toString: 0 });
  const any = () => r.pick([undefined, null, 0, -1, 1.5, 2 ** 60, "x", "\u001b[2J", [], {}, deep(1 + r.int(50))]);
  return {
    type: r.pick(["image", "report", "error", "ping", "pong", "ready", "draft", "welcome", "zzz"]),
    id: r.pick([any(), 1, 2, 3]), ok: any(), report: any(), images: any(), n: any(), code: any(), message: any(),
    family: r.pick(["systemSmall", any()]), mode: r.pick(["dark", any()]), scale: any(), format: r.pick(["png", any()]), data: r.pick([any(), "AAAA", "iVBORw0KGgo="]),
  };
}

test("fuzz: random bytes, frames and messages before and after the handshake", { timeout: 120_000 }, async () => {
  const s = new PreviewServer({ secret: newSecret(), bind: "127.0.0.1", host: "127.0.0.1", bonjour: false, timing: { handshakeMs: 300 } });
  const rejected = new Map<number, number>();
  s.onEvent = (e) => { if (e.event === "phone_rejected") rejected.set(e.code, (rejected.get(e.code) ?? 0) + 1); };
  await s.start();
  const id = serverId(s.secret);
  const r = rng(0x5eed);
  globalThis.gc?.();
  const before = process.memoryUsage().heapUsed;

  // Before the handshake: 400 connections, 4 at a time (the handshake limit).
  let upgraded = 0;
  for (let round = 0; round < 100; round++)
    upgraded += (await Promise.all(Array.from({ length: 4 }, () => blast(s.port, preAuthInput(r, id))))).filter(Boolean).length;
  // The frames really reached the WebSocket parser and the handshake checks.
  assert.ok(upgraded > 150, `${upgraded} upgraded`);
  for (const code of [1002, 1009, 4400])
    assert.ok((rejected.get(code) ?? 0) > 0, `no rejection with ${code}: ${JSON.stringify([...rejected])}`);

  // After the handshake: a paired phone sends random sealed messages, raw garbage, or broken envelopes.
  const pending: Promise<unknown>[] = [];
  for (let i = 0; i < 120; i++) {
    const phone = new FakePhone({ port: s.port, secret: s.secret, answer: () => {} });
    await phone.connect();
    if (r.chance(0.5)) pending.push(s.render({ template: { i }, values: {}, renders: [{ family: "systemSmall", mode: "dark", image: true }] }, { timeoutMs: 200 }).catch(() => {}));
    for (let k = 0; k < 1 + r.int(6); k++) {
      const kind = r.int(4);
      if (kind === 0) phone.sendRaw(r.bytes(r.int(300)));
      else if (kind === 1) { const env = phone.channel!.seal(postAuthMessage(r)); env[r.int(env.length)] ^= 1 << r.int(8); phone.sendRaw(env); }
      else if (kind === 2) phone.sendRaw(JSON.stringify(postAuthMessage(r)));
      else phone.send(postAuthMessage(r));
    }
    await new Promise((res) => setTimeout(res, 5));
    phone.close();
  }
  await Promise.all(pending);

  // Still serving, and a good phone still works.
  const good = new FakePhone({ port: s.port, secret: s.secret });
  await good.connect();
  const result = await s.render({ template: { ok: true }, values: {}, renders: [{ family: "systemSmall", mode: "dark", image: true }] });
  assert.equal(result.ok, true);
  good.close();
  await s.stop();

  globalThis.gc?.();
  const grown = (process.memoryUsage().heapUsed - before) / 2 ** 20;
  assert.ok(grown < 64, `heap grew by ${grown.toFixed(1)} MiB`);
});
