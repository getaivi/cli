// WebSocket framing, driven with hand-made frames over a raw TCP socket.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { connect, type Socket as Tcp, type AddressInfo } from "node:net";
import { Duplex } from "node:stream";
import { Socket, closeReason, decodeUtf8 } from "../src/ws.ts";

interface Harness { http: Server; port: number; sockets: Socket[]; messages: { data: Buffer; binary: boolean }[]; closes: number[] }

async function harness(maxMessage = 1024, maxOutput = 1 << 20): Promise<Harness> {
  const h: Harness = { http: createServer(), port: 0, sockets: [], messages: [], closes: [] };
  h.http.on("upgrade", (req, stream, head: Buffer) => {
    const s = Socket.accept(req, stream, { maxMessage, maxOutput }, head);
    if (!s) return;
    s.onMessage = (data, binary) => h.messages.push({ data, binary });
    s.onClose = (code) => h.closes.push(code);
    h.sockets.push(s);
  });
  await new Promise<void>((r) => h.http.listen(0, "127.0.0.1", r));
  h.port = (h.http.address() as AddressInfo).port;
  return h;
}

/** Connects and finishes the upgrade; resolves with the raw socket and everything received after the 101. */
async function client(port: number): Promise<{ tcp: Tcp; received: () => Buffer; ended: Promise<void> }> {
  const tcp = connect(port, "127.0.0.1");
  let buf = Buffer.alloc(0);
  let upgraded = false;
  const ended = new Promise<void>((r) => tcp.on("close", () => r()));
  await new Promise<void>((resolve) => {
    tcp.on("data", (c: Buffer) => {
      buf = Buffer.concat([buf, c]);
      if (!upgraded) {
        const end = buf.indexOf("\r\n\r\n");
        if (end < 0) return;
        assert.match(buf.subarray(0, end).toString(), /^HTTP\/1.1 101/);
        buf = buf.subarray(end + 4);
        upgraded = true;
        resolve();
      }
    });
    tcp.write("GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n");
  });
  return { tcp, received: () => buf, ended };
}

function frame(opcode: number, payload: Buffer, { fin = true, mask = true, declared }: { fin?: boolean; mask?: boolean; declared?: number } = {}): Buffer {
  const length = declared ?? payload.length;
  let head: Buffer;
  if (length < 126) head = Buffer.from([0, length]);
  else if (length < 65536) { head = Buffer.alloc(4); head[1] = 126; head.writeUInt16BE(length, 2); }
  else { head = Buffer.alloc(10); head[1] = 127; head.writeBigUInt64BE(BigInt(length), 2); }
  head[0] = (fin ? 0x80 : 0) | opcode;
  if (!mask) return Buffer.concat([head, payload]);
  head[1] |= 0x80;
  const key = Buffer.from([1, 2, 3, 4]);
  return Buffer.concat([head, key, Buffer.from(payload.map((b, i) => b ^ key[i & 3]))]);
}

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

test("text, binary and fragmented messages arrive whole, also split across TCP chunks", async () => {
  const h = await harness(70_000);
  const c = await client(h.port);
  const big = Buffer.alloc(66_000, 7);
  const bytes = Buffer.concat([
    frame(0x1, Buffer.from("hello")),
    frame(0x2, big),
    frame(0x2, Buffer.from("ab"), { fin: false }), frame(0x9, Buffer.from("p")), frame(0x0, Buffer.from("cd")),
  ]);
  for (let i = 0; i < bytes.length; i += 1000) c.tcp.write(bytes.subarray(i, i + 1000));
  await tick(100);
  assert.deepEqual(h.messages.map((m) => [m.binary, m.data.length]), [[false, 5], [true, 66_000], [true, 4]]);
  assert.equal(h.messages[0].data.toString(), "hello");
  assert.deepEqual(h.messages[1].data, big);
  assert.equal(h.messages[2].data.toString(), "abcd");
  // The ping in the middle of the fragments got a pong.
  assert.ok(c.received().includes(Buffer.from([0x8a, 1, 0x70])));
  c.tcp.destroy();
  h.http.close();
});

test("an oversized frame closes with 1009 before its payload is buffered", async () => {
  const h = await harness(1024);
  const c = await client(h.port);
  // Only the header: it declares 4 GiB, which must not be waited for.
  c.tcp.write(frame(0x2, Buffer.alloc(0), { declared: 2 ** 32 }).subarray(0, 10));
  await c.ended;
  assert.deepEqual(h.closes, [1009]);
  assert.equal(c.received().readUInt16BE(2), 1009);
  h.http.close();
});

test("fragments adding up past the limit close with 1009", async () => {
  const h = await harness(1024);
  const c = await client(h.port);
  c.tcp.write(Buffer.concat([frame(0x2, Buffer.alloc(800), { fin: false }), frame(0x0, Buffer.alloc(800))]));
  await c.ended;
  assert.deepEqual(h.closes, [1009]);
  assert.equal(h.messages.length, 0);
  h.http.close();
});

test("unmasked frames, bad continuations and reserved bits close with 1002", async () => {
  const h = await harness();
  for (const bad of [frame(0x1, Buffer.from("x"), { mask: false }), frame(0x0, Buffer.from("x")), Buffer.from([0xc1, 0x80, 0, 0, 0, 0])]) {
    const c = await client(h.port);
    c.tcp.write(bad);
    await c.ended;
  }
  assert.deepEqual(h.closes, [1002, 1002, 1002]);
  h.http.close();
});

test("a close frame is answered and reported with its code", async () => {
  const h = await harness();
  const c = await client(h.port);
  const body = Buffer.alloc(2);
  body.writeUInt16BE(4000);
  c.tcp.write(frame(0x8, body));
  await c.ended;
  assert.deepEqual(h.closes, [4000]);
  assert.equal(c.received()[0], 0x88);
  h.http.close();
});

test("requests without the WebSocket headers get 400", async () => {
  const h = await harness();
  const tcp = connect(h.port, "127.0.0.1");
  let reply = "";
  tcp.on("data", (c) => (reply += c.toString()));
  tcp.write("GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
  await new Promise((r) => tcp.on("close", r));
  assert.match(reply, /^HTTP\/1.1 400/);
  h.http.close();
});

async function closesWith(bytes: Buffer, maxMessage = 1024): Promise<number[]> {
  const h = await harness(maxMessage);
  const c = await client(h.port);
  c.tcp.write(bytes);
  await c.ended;
  h.http.close();
  return h.closes;
}

const raw = (opcode: number, payload: Buffer, lengthBytes: Buffer, fin = true) => {
  const key = Buffer.from([9, 8, 7, 6]);
  return Buffer.concat([Buffer.from([(fin ? 0x80 : 0) | opcode]), lengthBytes, key, Buffer.from(payload.map((b, i) => b ^ key[i & 3]))]);
};

test("lengths must be minimally encoded", async () => {
  const five = Buffer.from("hello");
  const len16 = Buffer.from([0x80 | 126, 0, 5]);
  const len64 = Buffer.alloc(9); len64[0] = 0x80 | 127; len64.writeBigUInt64BE(5n, 1);
  assert.deepEqual(await closesWith(raw(0x1, five, len16)), [1002]);
  assert.deepEqual(await closesWith(raw(0x1, five, len64)), [1002]);
});

test("empty continuation frames cannot pile up: the fragment count is capped", async () => {
  const frames = [frame(0x2, Buffer.alloc(0), { fin: false })];
  for (let i = 0; i < 200; i++) frames.push(frame(0x0, Buffer.alloc(0), { fin: false }));
  assert.deepEqual(await closesWith(Buffer.concat(frames)), [1009]);
});

test("close frames: one-byte payloads, forbidden codes and bad UTF-8 are refused", async () => {
  const code = (n: number, reason = Buffer.alloc(0)) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return Buffer.concat([b, reason]); };
  assert.deepEqual(await closesWith(frame(0x8, Buffer.from([3]))), [1002]);
  for (const bad of [999, 1004, 1005, 1006, 1015, 2999, 5000]) assert.deepEqual(await closesWith(frame(0x8, code(bad))), [1002], String(bad));
  assert.deepEqual(await closesWith(frame(0x8, code(1000, Buffer.from([0xc3, 0x28])))), [1007]);
  assert.deepEqual(await closesWith(frame(0x8, code(3000, Buffer.from("fine")))), [3000]);
});

test("text that is not UTF-8 closes with 1007", async () => {
  assert.deepEqual(await closesWith(frame(0x1, Buffer.from([0x68, 0xff, 0x69]))), [1007]);
});

test("close reasons are cut to 123 bytes on a character boundary", () => {
  for (const reason of ["é".repeat(100), "😀".repeat(40), "a".repeat(200), "a" + "€".repeat(60)]) {
    const bytes = closeReason(reason);
    assert.ok(bytes.length <= 123, `${bytes.length}`);
    assert.ok(decodeUtf8(bytes) !== undefined && reason.startsWith(decodeUtf8(bytes)!));
  }
  assert.equal(closeReason("short").toString(), "short");
});

test("upgrades must be GET with a 16-byte key", async () => {
  const h = await harness();
  for (const req of [
    "POST / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
    "GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: c2hvcnQ=\r\nSec-WebSocket-Version: 13\r\n\r\n",
  ]) {
    const tcp = connect(h.port, "127.0.0.1");
    let reply = "";
    tcp.on("data", (c) => (reply += c.toString()));
    tcp.write(req);
    await new Promise((r) => tcp.on("close", r));
    assert.match(reply, /^HTTP\/1.1 400/);
  }
  assert.equal(h.sockets.length, 0);
  h.http.close();
});

test("a peer that does not read is dropped once unread output passes the budget (pongs included)", async () => {
  // A stream whose writes never complete: everything stays queued.
  const stream = new Duplex({ read() {}, write(_c, _e, _cb) { /* never drains */ } });
  const socket = new Socket(stream, { maxMessage: 1024, maxOutput: 4096 });
  const closes: number[] = [];
  socket.onClose = (code) => closes.push(code);
  const ping = frame(0x9, Buffer.alloc(125, 1));
  for (let i = 0; i < 100; i++) stream.push(ping);
  await tick(20);
  assert.deepEqual(closes, [1008]);
  assert.ok(stream.destroyed);
  assert.ok(stream.writableLength < 4096 + 200);
});

test("a handler that throws closes that connection with 1011, not the process", async () => {
  const h = await harness();
  const c = await client(h.port);
  await tick(20);
  h.sockets[0].onMessage = () => { throw new Error("bug"); };
  c.tcp.write(frame(0x1, Buffer.from("x")));
  await c.ended;
  assert.deepEqual(h.closes, [1011]);
  h.http.close();
});

test("a frame delivered one byte at a time is stored in one buffer, not one per chunk", async () => {
  const stream = new Duplex({ read() {}, write(_c, _e, cb) { cb(); } });
  const socket = new Socket(stream, { maxMessage: 1 << 20, maxOutput: 1 << 20 });
  const got: Buffer[] = [];
  socket.onMessage = (d) => got.push(d);
  const payload = Buffer.from(Array.from({ length: 100_000 }, (_, i) => i & 0xff));
  const bytes = frame(0x2, payload);
  let most = 0;
  for (let i = 0; i < bytes.length; i++) {
    stream.push(bytes.subarray(i, i + 1));
    if (i % 5000 === 0) { await tick(0); most = Math.max(most, socket.retainedBuffers); }
  }
  await tick(20);
  assert.ok(most <= 2, `retained ${most} buffers`);
  assert.equal(got.length, 1);
  assert.deepEqual(got[0], payload);
});

test("frames sent in the same packet as the upgrade request are read", async () => {
  const h = await harness();
  const tcp = connect(h.port, "127.0.0.1");
  await new Promise<void>((r) => tcp.on("connect", () => r()));
  tcp.write(Buffer.concat([
    Buffer.from("GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"),
    frame(0x1, Buffer.from("early")),
  ]));
  await tick(100);
  assert.deepEqual(h.messages.map((m) => m.data.toString()), ["early"]);
  tcp.destroy();
  h.http.close();
});
