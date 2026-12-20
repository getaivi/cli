// The preview server against a fake phone in the same process.
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { PreviewServer, PreviewError, type ServerEvent } from "../src/server.ts";
import {
  CLOSE, LIMITS, newSecret, PROTOCOL_VERSION, WS_PATH, b64url, newNonce, Channel, EPK_BYTES, NONCE_BYTES, agree, ephemeral, fromB64url,
  sessionKeys, type Message, type Transcript,
} from "../src/protocol.ts";
import { connect } from "node:net";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlClient, serveControl } from "../src/control.ts";
import { FakePhone, PNG, defaultAnswer, type Draft } from "./fake-phone.ts";

async function server(timing = {}) {
  const s = new PreviewServer({ secret: newSecret(), bind: "127.0.0.1", host: "127.0.0.1", bonjour: false, name: "test", timing });
  const events: ServerEvent[] = [];
  s.onEvent = (e) => events.push(e);
  await s.start();
  return { s, events };
}

const draft = { template: { body: { text: "$title" } }, values: { title: "Hi" }, renders: [{ family: "systemSmall", mode: "dark", image: true }] };
const rejectsWith = (p: Promise<unknown>, code: string) => assert.rejects(p, (e: PreviewError) => e instanceof PreviewError && e.code === code);
const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));

test("end to end: pair, send a draft, get the report and the image", async () => {
  const { s, events } = await server();
  let seen: Draft | undefined;
  const phone = new FakePhone({ port: s.port, secret: s.secret, answer: (d, p) => { seen = d; defaultAnswer(d, p); } });
  await phone.connect();
  assert.equal(phone.welcome?.type, "welcome");
  assert.equal(events[1].event, "phone_connected");
  const result = await s.render(draft);
  assert.deepEqual(seen, { type: "draft", id: 1, ...draft });
  assert.equal(result.ok, true);
  assert.deepEqual(result.report, { echo: draft.template, warnings: [] });
  assert.deepEqual(result.images.map((i) => [i.family, i.mode, i.scale]), [["systemSmall", "dark", 3]]);
  assert.deepEqual(result.images[0].png, PNG);
  assert.equal(result.phone.device.name, "Test iPhone");
  assert.ok(result.rttMs < 1000);
  const second = await s.render({ ...draft, renders: [] });
  assert.equal(second.images.length, 0);
  phone.close();
  await s.stop();
});

test("forward secrecy: a recorded session cannot be decrypted with the pairing secret alone", async () => {
  const { s } = await server();
  const phone = new FakePhone({ port: s.port, secret: s.secret });
  await phone.connect();
  await s.render({ ...draft, values: { title: "private value" } });
  phone.close();
  await s.stop();

  // What an eavesdropper recorded, plus the stolen pairing secret.
  const hello = JSON.parse(phone.wire.find((m) => m.from === "client" && typeof m.data === "string")!.data as string);
  const challenge = JSON.parse(phone.wire.find((m) => m.from === "server" && typeof m.data === "string")!.data as string);
  const [sealedWelcome, sealedDraft] = phone.wire.filter((m) => m.from === "server" && typeof m.data !== "string").map((m) => m.data as Buffer);
  const pub = {
    clientNonce: fromB64url(hello.nonce, NONCE_BYTES)!, serverNonce: fromB64url(challenge.nonce, NONCE_BYTES)!,
    clientPublic: fromB64url(hello.epk, EPK_BYTES)!, serverPublic: fromB64url(challenge.epk, EPK_BYTES)!,
  };
  const tryOpen = (t: Transcript) => {
    const c = new Channel(sessionKeys(s.secret, t), "client");
    c.open(sealedWelcome);
    return c.open(sealedDraft);
  };
  const attacker = ephemeral();
  for (const shared of [Buffer.alloc(32), agree(attacker, pub.clientPublic), agree(attacker, pub.serverPublic), s.secret])
    assert.throws(() => tryOpen({ ...pub, shared }), /authentication/);
  // Control: with the phone's ephemeral private key (gone after the session), the same recording opens.
  const opened = tryOpen({ ...pub, shared: agree({ privateKey: phone.ephemeralPrivate!, publicKey: Buffer.alloc(0) }, pub.serverPublic) });
  assert.equal(opened.type, "draft");
  assert.deepEqual(opened.values, { title: "private value" });
});

test("a malformed or low-order ephemeral key in hello is refused", async () => {
  const { s } = await server();
  for (const epk of [b64url(Buffer.alloc(32)), b64url(Buffer.alloc(31, 1)), undefined]) {
    const phone = new FakePhone({ port: s.port, secret: s.secret, hello: { epk } });
    await assert.rejects(phone.connect(), /4400/);
  }
  await s.stop();
});

test("a phone with a different secret is closed with 4401 and never sees a draft", async () => {
  const { s, events } = await server();
  // Same advertised id (it is public), different secret: fails the key check on ready.
  const phone = new FakePhone({ port: s.port, secret: newSecret(), hello: { id: s.serverId } });
  await assert.rejects(phone.connect(), /4401/);
  assert.equal(events.at(-1)?.event, "phone_rejected");
  assert.equal(s.phone, undefined);
  // A phone paired with another laptop is turned away at hello.
  const other = new FakePhone({ port: s.port, secret: newSecret() });
  await assert.rejects(other.connect(), /4401/);
  await rejectsWith(s.render(draft), "no_phone");
  await s.stop();
});

test("an unsupported protocol version is refused with the supported list", async () => {
  const { s } = await server();
  const phone = new FakePhone({ port: s.port, secret: s.secret, hello: { v: PROTOCOL_VERSION + 2 } });
  await assert.rejects(phone.connect(), /4426/);
  await s.stop();
});

test("replayed and tampered frames from the phone close the connection", async () => {
  const { s, events } = await server();
  for (const misbehave of ["replay", "tamper", "plaintext"] as const) {
    const phone = new FakePhone({
      port: s.port, secret: s.secret,
      answer: (d, p) => {
        const envelope = p.channel!.seal({ type: "report", id: d.id, ok: true, report: {}, images: 0 });
        if (misbehave === "replay") { p.sendRaw(envelope); p.sendRaw(envelope); }
        else if (misbehave === "tamper") { envelope[envelope.length - 1] ^= 1; p.sendRaw(envelope); }
        else p.sendRaw(JSON.stringify({ type: "report", id: d.id, ok: true }));
      },
    });
    await phone.connect();
    const r = s.render({ ...draft, renders: [] });
    if (misbehave === "replay") assert.equal((await r).ok, true); // the first copy is fine
    else await rejectsWith(r, "disconnected");
    assert.equal((await phone.waitClosed()).code, CLOSE.protocol);
  }
  assert.equal(events.filter((e) => e.event === "phone_disconnected").length, 3);
  await s.stop();
});

test("an unauthenticated connection cannot displace the paired phone; a new paired phone replaces the old", async () => {
  const { s } = await server();
  const first = new FakePhone({ port: s.port, secret: s.secret });
  await first.connect();
  const stranger = new FakePhone({ port: s.port, secret: newSecret(), hello: { id: s.serverId } });
  await assert.rejects(stranger.connect());
  assert.equal(first.closed, undefined);
  assert.equal((await s.render(draft)).ok, true);
  const second = new FakePhone({ port: s.port, secret: s.secret });
  await second.connect();
  assert.equal((await first.waitClosed()).code, CLOSE.replaced);
  assert.equal((await s.render(draft)).ok, true);
  second.close();
  await s.stop();
});

test("a hello, its challenge, then a clean close is a probe: not a rejection, never the phone, the connected phone untouched", async () => {
  const { s, events } = await server();
  /** What Aivi's Develop screen does to see whether the preview runs: a valid version 1 hello, the challenge, close 1000. */
  const probe = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${s.port}${WS_PATH}`);
    const closed = new Promise<number>((r) => (ws.onclose = (e) => r(e.code)));
    const challenge = new Promise<Message>((r) => (ws.onmessage = (e) => r(JSON.parse(String(e.data)) as Message)));
    ws.onopen = () => ws.send(JSON.stringify({ type: "hello", v: PROTOCOL_VERSION, id: s.serverId, nonce: b64url(newNonce()), epk: b64url(ephemeral().publicKey) }));
    const msg = await challenge;
    assert.equal(msg.type, "challenge");
    assert.equal(msg.v, PROTOCOL_VERSION);
    ws.close(1000);
    assert.equal(await closed, 1000);
    await tick();
  };

  await probe();
  assert.deepEqual(events.filter((e) => e.event !== "listening"), [], "nothing reported");
  assert.equal(s.phone, undefined);
  await rejectsWith(s.render(draft), "no_phone");

  const phone = new FakePhone({ port: s.port, secret: s.secret });
  await phone.connect();
  const connected = s.phone;
  events.length = 0;
  await probe();
  await probe();
  assert.deepEqual(events, [], "no phone_connected, phone_disconnected or phone_rejected");
  assert.equal(s.phone, connected, "the same phone");
  assert.equal(phone.closed, undefined);
  assert.equal((await s.render(draft)).ok, true);
  phone.close();
  await s.stop();
});

test("handshake timeouts and garbage before hello", async () => {
  const { s } = await server({ handshakeMs: 100 });
  const silent = new WebSocket(`ws://127.0.0.1:${s.port}${WS_PATH}`);
  const code = await new Promise<number>((r) => (silent.onclose = (e) => r(e.code)));
  assert.equal(code, CLOSE.timeout);
  const garbage = new WebSocket(`ws://127.0.0.1:${s.port}${WS_PATH}`);
  garbage.onopen = () => garbage.send("x".repeat(LIMITS.handshakeMessage + 1)); // over the 2 KiB handshake limit
  assert.equal(await new Promise<number>((r) => (garbage.onclose = (e) => r(e.code))), 1009);
  const badNonce = new WebSocket(`ws://127.0.0.1:${s.port}${WS_PATH}`);
  badNonce.onopen = () => badNonce.send(JSON.stringify({ type: "hello", v: 1, id: s.serverId, nonce: b64url(newNonce()).slice(1) }));
  assert.equal(await new Promise<number>((r) => (badNonce.onclose = (e) => r(e.code))), CLOSE.protocol);
  const wrongPath = new WebSocket(`ws://127.0.0.1:${s.port}/other`);
  await new Promise<void>((r) => { wrongPath.onerror = () => r(); wrongPath.onclose = () => r(); });
  await s.stop();
});

test("no phone: fails at once, or waits for one to connect", async () => {
  const { s } = await server();
  await rejectsWith(s.render(draft), "no_phone");
  const pending = s.render(draft, { waitMs: 5000 });
  await tick();
  const phone = new FakePhone({ port: s.port, secret: s.secret });
  await phone.connect();
  assert.equal((await pending).ok, true);
  phone.close();
  await s.stop();
});

test("a caller that goes away while waiting for a phone never reaches the phone", async () => {
  const { s } = await server();
  const abort = new AbortController();
  const pending = rejectsWith(s.render({ ...draft, template: { stale: true } }, { waitMs: 5000, signal: abort.signal }), "stopped");
  await tick();
  abort.abort();
  await pending;
  const phone = new FakePhone({ port: s.port, secret: s.secret });
  await phone.connect();
  assert.equal((await s.render(draft)).ok, true);
  assert.deepEqual(phone.received.filter((m) => m.type === "draft").map((m) => m.template), [draft.template]);
  phone.close();
  await s.stop();
});

test("a phone that does not answer times out; its late answer is ignored", async () => {
  const { s } = await server();
  let late: (() => void) | undefined;
  const phone = new FakePhone({ port: s.port, secret: s.secret, answer: (d, p) => { if (d.id === 1) late = () => defaultAnswer(d, p); else defaultAnswer(d, p); } });
  await phone.connect();
  await rejectsWith(s.render(draft, { timeoutMs: 100 }), "timeout");
  const next = s.render(draft);
  late!();
  const result = await next;
  assert.equal(result.ok, true);
  assert.equal(phone.received.filter((m) => m.type === "draft").at(-1)?.id, 2);
  phone.close();
  await s.stop();
});

test("drafts go one at a time, in order", async () => {
  const { s } = await server();
  const order: number[] = [];
  const phone = new FakePhone({ port: s.port, secret: s.secret, answer: async (d, p) => { order.push(d.id); await tick(20); defaultAnswer(d, p); } });
  await phone.connect();
  const results = await Promise.all([1, 2, 3].map(() => s.render(draft)));
  assert.deepEqual(order, [1, 2, 3]);
  assert.ok(results.every((r) => r.ok));
  phone.close();
  await s.stop();
});

test("refusals, phone errors and disconnects", async () => {
  const { s } = await server();
  const phone = new FakePhone({
    port: s.port, secret: s.secret,
    answer: (d, p) => {
      const kind = (d.template as { kind: string }).kind;
      if (kind === "refuse") p.send({ type: "report", id: d.id, ok: false, report: { errors: [{ path: "/body", message: "unknown view" }] }, images: 0 });
      else if (kind === "error") p.send({ type: "error", id: d.id, code: "invalid_draft", message: "template is not an object" });
      else p.close();
    },
  });
  await phone.connect();
  const refused = await s.render({ ...draft, template: { kind: "refuse" } });
  assert.equal(refused.ok, false);
  await assert.rejects(s.render({ ...draft, template: { kind: "error" } }), (e: PreviewError) => e.code === "phone_error" && e.details?.phoneCode === "invalid_draft");
  await rejectsWith(s.render({ ...draft, template: { kind: "vanish" } }), "disconnected");
  await s.stop();
});

test("size limits: oversized drafts are refused locally, oversized phone messages close the socket", async () => {
  const { s } = await server();
  const phone = new FakePhone({
    port: s.port, secret: s.secret,
    answer: (d, p) => p.send({ type: "image", id: d.id, family: "systemSmall", mode: "dark", scale: 3, format: "png", data: "A".repeat(LIMITS.clientMessage) }),
  });
  await phone.connect();
  await rejectsWith(s.render({ ...draft, template: { blob: "x".repeat(LIMITS.serverMessage) } }), "too_large");
  await rejectsWith(s.render(draft), "disconnected");
  assert.equal((await phone.waitClosed()).code, 1009);
  await s.stop();
});

test("too much image data for one draft fails that draft", async () => {
  const { s } = await server();
  const chunk = Buffer.concat([PNG, Buffer.alloc(4 * 1024 * 1024)]).toString("base64");
  const phone = new FakePhone({
    port: s.port, secret: s.secret,
    answer: (d, p) => { for (const r of d.renders) p.send({ type: "image", id: d.id, family: r.family, mode: r.mode, scale: 3, format: "png", data: chunk }); },
  });
  await phone.connect();
  const renders = Array.from({ length: 7 }, (_, i) => ({ family: `family${i}`, mode: "light", image: true }));
  await rejectsWith(s.render({ ...draft, renders }), "too_large");
  phone.close();
  await s.stop();
});

test("the server pings, answers pings, and drops a silent phone", async () => {
  const { s } = await server({ pingMs: 40, deadMs: 150 });
  const phone = new FakePhone({ port: s.port, secret: s.secret });
  await phone.connect();
  phone.send({ type: "ping", n: 7 });
  phone.send({ type: "something_new", from: "a later version" }); // ignored
  await tick(120);
  assert.ok(phone.received.some((m) => m.type === "ping"));
  assert.ok(phone.received.some((m) => m.type === "pong" && m.n === 7));
  assert.equal(phone.closed, undefined); // it answers pings, so it stays
  // A phone that goes quiet is closed.
  phone.ws.onmessage = () => {};
  assert.equal((await phone.waitClosed()).code, CLOSE.timeout);
  await s.stop();
});

test("stopping the server fails waiting drafts", async () => {
  const { s } = await server();
  const phone = new FakePhone({ port: s.port, secret: s.secret, answer: () => {} });
  await phone.connect();
  const pending = rejectsWith(s.render(draft), "stopped");
  await tick();
  await s.stop();
  await pending;
});

/** Sends raw bytes over TCP and resolves with whatever came back once the server closes (or after `ms`). */
function rawRequest(port: number, bytes: string | Buffer, ms = 2000): Promise<string> {
  return new Promise((resolve) => {
    const tcp = connect(port, "127.0.0.1");
    let reply = "";
    const timer = setTimeout(() => { tcp.destroy(); resolve(reply); }, ms);
    tcp.on("data", (c) => (reply += c.toString("latin1")));
    tcp.on("close", () => { clearTimeout(timer); resolve(reply); });
    tcp.on("error", () => {});
    tcp.write(bytes);
  });
}

const upgrade = (target: string) =>
  `GET ${target} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`;

test("malformed upgrade targets are refused, not a crash", async () => {
  const { s } = await server();
  for (const target of ["//x:bad/aivi-preview", "http://[::1", "%zz", "*", "/aivi-preview/../x"])
    assert.match(await rawRequest(s.port, upgrade(target)), /^(HTTP\/1.1 (400|404)|)/, target); // refused, or dropped by the HTTP parser
  const phone = new FakePhone({ port: s.port, secret: s.secret });
  await phone.connect(); // still serving
  phone.close();
  await s.stop();
});

test("connections are capped from TCP accept, and idle ones are dropped at the deadline", async () => {
  const { s } = await server({ handshakeMs: 300 });
  const sockets = Array.from({ length: LIMITS.connections + 6 }, () => connect(s.port, "127.0.0.1").on("error", () => {}));
  const closedAt = sockets.map(() => 0);
  const started = Date.now();
  await Promise.all(sockets.map((t, i) => new Promise<void>((r) => t.on("close", () => { closedAt[i] = Date.now() - started; r(); }))));
  const early = closedAt.filter((ms) => ms < 200).length;
  assert.ok(early >= 6, `over the cap are closed at once (${early})`);
  assert.ok(closedAt.every((ms) => ms < 2000), "idle ones are closed at the deadline");
  // Half-sent headers count as idle too.
  assert.equal(await rawRequest(s.port, "GET /aivi-preview HTTP/1.1\r\nHost: x\r\n", 3000), "");
  await s.stop();
});

test("malformed fields from a paired phone close that connection, never the process", async () => {
  const { s } = await server();
  const bad = [
    { type: "error", id: 1, code: "x", message: { toString: 0 } },
    { type: "ping", n: { a: [1, { b: 2 }] } },
    { type: "ping", n: -1 },
    { type: "image", id: 1, family: "systemSmall", mode: "dark", scale: Infinity, format: "png", data: "" },
    { type: "report", id: 1, ok: "yes" },
  ];
  for (const message of bad) {
    const phone = new FakePhone({ port: s.port, secret: s.secret, answer: (_d, p) => p.send(message) });
    await phone.connect();
    if (message.type === "ping") phone.send(message);
    else await rejectsWith(s.render(draft), "disconnected");
    assert.equal((await phone.waitClosed()).code, CLOSE.protocol, JSON.stringify(message));
  }
  await s.stop();
});

test("images: only requested, once each, real PNGs, and as many as the report says", async () => {
  const { s } = await server();
  const png = PNG.toString("base64");
  const img = (d: Draft, over: object = {}) => ({ type: "image", id: d.id, family: "systemSmall", mode: "dark", scale: 3, format: "png", data: png, ...over });
  const cases: [string, (d: Draft, p: FakePhone) => void][] = [
    ["not asked for", (d, p) => p.send(img(d, { family: "systemLarge" }))],
    ["twice", (d, p) => { p.send(img(d)); p.send(img(d)); }],
    ["not a PNG", (d, p) => p.send(img(d, { data: Buffer.from("GIF89a....").toString("base64") }))],
    ["bad base64", (d, p) => p.send(img(d, { data: "!!!!" }))],
    ["count mismatch", (d, p) => { p.send(img(d)); p.send({ type: "report", id: d.id, ok: true, report: {}, images: 2 }); }],
    ["missing image", (d, p) => p.send({ type: "report", id: d.id, ok: true, report: {}, images: 0 })],
  ];
  for (const [name, answer] of cases) {
    const phone = new FakePhone({ port: s.port, secret: s.secret, answer });
    await phone.connect();
    await assert.rejects(s.render(draft), (e: PreviewError) => e.code === "phone_error", name);
    phone.close();
    await phone.waitClosed();
  }
  await rejectsWith(s.render({ ...draft, renders: Array.from({ length: LIMITS.renders + 1 }, (_, i) => ({ family: `f${i}`, mode: "light", image: true })) }), "invalid_request");
  await s.stop();
});

test("a replaced phone's draft fails at once; queued drafts go to the new phone", async () => {
  const { s } = await server();
  const first = new FakePhone({ port: s.port, secret: s.secret, answer: () => {} });
  await first.connect();
  const started = Date.now();
  const stuck = rejectsWith(s.render(draft, { timeoutMs: 10_000 }), "disconnected");
  const queued = s.render({ ...draft, template: { queued: true } });
  await tick();
  const second = new FakePhone({ port: s.port, secret: s.secret });
  await second.connect();
  await stuck;
  assert.ok(Date.now() - started < 2000, "not left to time out");
  assert.equal((await queued).ok, true);
  assert.deepEqual(second.received.filter((m) => m.type === "draft").map((m) => m.template), [{ queued: true }]);
  assert.equal(first.received.filter((m) => m.type === "draft").length, 1);
  second.close();
  await s.stop();
});

test("stopping fails the queue without sending anything more", async () => {
  const { s } = await server();
  const phone = new FakePhone({ port: s.port, secret: s.secret, answer: () => {} });
  await phone.connect();
  const both = Promise.all([rejectsWith(s.render(draft), "stopped"), rejectsWith(s.render(draft), "stopped")]);
  await tick();
  await s.stop();
  await both;
  await tick();
  assert.equal(phone.received.filter((m) => m.type === "draft").length, 1);
});

test("a deeply nested report closes that connection; the server stays up", async () => {
  const { s } = await server();
  const phone = new FakePhone({
    port: s.port, secret: s.secret,
    answer: (d, p) => p.sendRaw(p.channel!.sealBytes(Buffer.from(`{"type":"report","id":${d.id},"ok":true,"images":0,"report":${"[".repeat(200_000)}${"]".repeat(200_000)}}`))),
  });
  await phone.connect();
  await rejectsWith(s.render({ ...draft, renders: [] }), "disconnected");
  assert.equal((await phone.waitClosed()).code, CLOSE.protocol);
  // Drafts nested too deeply for the phone to accept are refused before sending.
  let deep: unknown = 1;
  for (let i = 0; i < 100; i++) deep = [deep];
  const ok = new FakePhone({ port: s.port, secret: s.secret });
  await ok.connect();
  await rejectsWith(s.render({ ...draft, template: deep }), "invalid_request");
  assert.equal((await s.render({ ...draft, renders: [] })).ok, true);
  ok.close();
  await s.stop();
});

test("the control socket answers an unserializable result with an error, not a crash", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-ctl-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // A cycle: no JSON for it on any Node. (A 200,000-deep array overflowed
  // JSON.stringify's stack until Node 26, which writes it.)
  const loop: Record<string, unknown> = {};
  loop.self = loop;
  const fake = {
    url: () => "x", port: 1, serverId: "x", name: "x", phone: undefined,
    render: async () => ({ ok: true, report: loop, images: [], rttMs: 1, phone: { device: {}, app: {}, spec: [], connectedAt: "" } }),
  } as unknown as PreviewServer;
  // A Unix socket, or on Windows a named pipe (which has no file path).
  const path = process.platform === "win32" ? `\\\\.\\pipe\\aivi-test-${process.pid}-${Date.now()}` : join(dir, "c.sock");
  const endpoint = { path, key: randomBytes(32) };
  const http = await serveControl(endpoint, fake, () => {});
  t.after(() => http.close());
  await assert.rejects(new ControlClient(endpoint).render({ template: {}, values: {}, renders: [] }, {}), (e: PreviewError) => e.code === "phone_error");
  // Still answering.
  await assert.rejects(new ControlClient(endpoint).render({ template: {}, values: {}, renders: [] }, {}), (e: PreviewError) => e.code === "phone_error");
});

test("duplicate render pairs are merged before sending", async () => {
  const { s } = await server();
  const phone = new FakePhone({ port: s.port, secret: s.secret });
  await phone.connect();
  const result = await s.render({ ...draft, renders: [
    { family: "systemSmall", mode: "dark", image: false }, { family: "systemSmall", mode: "dark", image: true }, { family: "systemSmall", mode: "dark", image: false },
  ] });
  assert.equal(result.images.length, 1);
  const sent = phone.received.find((m) => m.type === "draft")!;
  assert.deepEqual(sent.renders, [{ family: "systemSmall", mode: "dark", image: true }]);
  phone.close();
  await s.stop();
});

test("a replaced or stopped phone gets a sealed bye before the close", async () => {
  const { s } = await server();
  const first = new FakePhone({ port: s.port, secret: s.secret });
  await first.connect();
  const second = new FakePhone({ port: s.port, secret: s.secret });
  await second.connect();
  assert.equal((await first.waitClosed()).code, CLOSE.replaced);
  assert.deepEqual(first.received.at(-1), { type: "bye", code: "replaced", message: "another device is previewing on this laptop" });
  await s.stop();
  await second.waitClosed();
  assert.equal(second.received.at(-1)?.type, "bye");
  assert.equal(second.received.at(-1)?.code, "stopped");
});

test("invalid UTF-8 in a sealed message and a malformed pong close the connection", async () => {
  const { s } = await server();
  for (const send of [(p: FakePhone) => p.sendRaw(p.channel!.sealBytes(Buffer.from([0x7b, 0xff, 0x7d]))), (p: FakePhone) => p.send({ type: "pong", n: "x" })]) {
    const phone = new FakePhone({ port: s.port, secret: s.secret });
    await phone.connect();
    send(phone);
    assert.equal((await phone.waitClosed()).code, CLOSE.protocol);
  }
  await s.stop();
});

test("a reset during a refused or accepted upgrade does not crash the server", async () => {
  const { s } = await server();
  for (let i = 0; i < 60; i++) {
    const tcp = connect(s.port, "127.0.0.1");
    tcp.on("error", () => {});
    await new Promise<void>((r) => tcp.on("connect", () => r()));
    tcp.write(upgrade(i % 3 === 0 ? WS_PATH : i % 3 === 1 ? "/wrong" : "/aivi-preview?x") + "x".repeat(i * 100));
    if (i % 2) await new Promise((r) => setImmediate(r));
    tcp.resetAndDestroy();
  }
  await tick(200);
  const phone = new FakePhone({ port: s.port, secret: s.secret });
  await phone.connect();
  phone.close();
  await s.stop();
});

test("the control channel is authenticated both ways with the control key", async (t) => {
  const { status, stop } = await import("../src/control.ts");
  const { request } = await import("node:http");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-ctl-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = process.platform === "win32" ? `\\\\.\\pipe\\aivi-auth-${process.pid}-${Date.now()}` : join(dir, "c.sock");
  const fake = { url: () => "aivi-preview://x", port: 1, serverId: "x", name: "x", phone: undefined, sessionList: () => [] } as unknown as PreviewServer;
  const key = randomBytes(32);
  let stopped = 0;

  // A server that doesn't hold the key (another user's, squatting the name): refused before anything is sent.
  const impostor = await serveControl({ path, key: randomBytes(32) }, fake, () => stopped++);
  await assert.rejects(status({ path, key }), (e: PreviewError) => e.code === "untrusted" && /could not prove/.test(e.message));
  await assert.rejects(stop({ path, key }), (e: PreviewError) => e.code === "untrusted");
  assert.equal(stopped, 0, "the impostor never got the stop");
  await new Promise<void>((r) => impostor.close(() => r()));

  // Our own server: answers us, and refuses a client without the key.
  const own = await serveControl({ path, key }, fake, () => stopped++);
  t.after(() => own.close());
  assert.equal((await status({ path, key })).url, "aivi-preview://x");
  const raw = (route: string, headers: Record<string, string> = {}) => new Promise<number>((resolve, reject) => {
    const req = request({ socketPath: path, method: "GET", path: route, headers }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode ?? 0)); });
    req.on("error", reject);
    req.end();
  });
  assert.equal(await raw("/v1/status"), 401);
  assert.equal(await raw("/v1/status", { "x-aivi-nonce": "0".repeat(32), "x-aivi-auth": "f".repeat(64) }), 401);
  // A client holding another key can't make the server's proof check out either.
  await assert.rejects(status({ path, key: randomBytes(32) }), (e: PreviewError) => e.code === "untrusted");
  assert.equal(stopped, 0);
  await stop({ path, key });
  assert.equal(stopped, 1);
});

test("at: sent to a phone that draws at another time, refused clearly for one that can't, absent otherwise", async () => {
  const { s } = await server();
  const seen: Draft[] = [];
  const old = new FakePhone({ port: s.port, secret: s.secret, answer: (d, p) => { seen.push(d); defaultAnswer(d, p); } });
  await old.connect();
  const at = "2026-07-17T15:07:00.000Z";
  await rejectsWith(s.render({ ...draft, at }), "unsupported");
  await s.render(draft);
  assert.equal("at" in seen[0], false, "no at unless asked for");
  old.close();
  await old.waitClosed();
  const phone = new FakePhone({ port: s.port, secret: s.secret, ready: { features: ["at", 7, "x".repeat(65)] }, answer: (d, p) => { seen.push(d); defaultAnswer(d, p); } });
  await phone.connect();
  await tick();
  assert.deepEqual(s.phone?.features, ["at"]);
  await s.render({ ...draft, at });
  assert.equal((seen.at(-1) as Draft & { at?: string }).at, at);
  phone.close();
  await s.stop();
});

test("defaultAt is drawn only where the phone draws at a given instant", async () => {
  const { s } = await server();
  const seen: Draft[] = [];
  const old = new FakePhone({ port: s.port, secret: s.secret, answer: (d, p) => { seen.push(d); defaultAnswer(d, p); } });
  await old.connect();
  const defaultAt = "2026-07-17T15:07:00.000Z";
  // An app without the at feature draws at its clock, as before: not a refusal.
  await s.render({ ...draft, defaultAt });
  assert.equal("at" in seen[0], false);
  old.close();
  await old.waitClosed();
  const phone = new FakePhone({ port: s.port, secret: s.secret, ready: { features: ["at"] }, answer: (d, p) => { seen.push(d); defaultAnswer(d, p); } });
  await phone.connect();
  await tick();
  await s.render({ ...draft, defaultAt });
  assert.equal((seen.at(-1) as Draft & { at?: string }).at, defaultAt);
  // An explicit at wins.
  await s.render({ ...draft, defaultAt, at: "2026-07-18T00:00:00.000Z" });
  assert.equal((seen.at(-1) as Draft & { at?: string }).at, "2026-07-18T00:00:00.000Z");
  phone.close();
  await s.stop();
});

test("the control socket passes defaultAt on, and refuses a malformed one", async () => {
  const { checkRequest } = await import("../src/control.ts");
  const ok = checkRequest({ template: {}, defaultAt: "2026-07-17T15:07:00Z" });
  assert.equal(ok.defaultAt, "2026-07-17T15:07:00Z");
  assert.throws(() => checkRequest({ template: {}, defaultAt: "+2h" }), (e: PreviewError) => e.code === "invalid_request");
});

test("the control socket and an eval take interactive: false, or true or nothing for the default", async () => {
  const { checkRequest } = await import("../src/control.ts");
  const { checkEval } = await import("../src/server.ts");
  assert.equal(checkRequest({ template: {}, interactive: false }).interactive, false);
  assert.equal("interactive" in checkRequest({ template: {} }), false);
  assert.equal("interactive" in checkRequest({ template: {}, interactive: true }), false, "true is the default: nothing passed on");
  for (const interactive of ["false", 0, null])
    assert.throws(() => checkRequest({ template: {}, interactive }), (e: PreviewError) => e.code === "invalid_request", String(interactive));
  assert.equal(checkEval({ expressions: ["1"], interactive: false }).interactive, false);
  assert.equal("interactive" in checkEval({ expressions: ["1"], interactive: true as unknown as false }), false);
  assert.throws(() => checkEval({ expressions: ["1"], interactive: "no" as unknown as false }), (e: PreviewError) => e.code === "invalid_request");
});

test("a draft carries its scenario's name to every phone; one that doesn't know the field draws it as before", async () => {
  const { s } = await server();
  const seen: (Draft & { scenario?: unknown })[] = [];
  // An app from before the field: it reads what it knows, and the draft is the same otherwise.
  const phone = new FakePhone({ port: s.port, secret: s.secret, answer: (d, p) => { seen.push(d); defaultAnswer(d, p); } });
  await phone.connect();
  await s.render(draft);
  assert.equal("scenario" in seen[0], false, "no scenario, no field: exactly what older apps know");
  const result = await s.render({ ...draft, scenario: "Gate change" });
  assert.equal(result.ok, true);
  assert.equal(seen[1].scenario, "Gate change");
  assert.deepEqual({ ...seen[1], scenario: undefined, id: 0 }, { ...seen[0], scenario: undefined, id: 0 });
  phone.close();
  await s.stop();
});

test("the control socket passes the scenario's name and the watch flag on, and refuses a malformed name", async () => {
  const { checkRequest } = await import("../src/control.ts");
  assert.equal(checkRequest({ template: {}, scenario: "Gate change" }).scenario, "Gate change");
  assert.equal(checkRequest({ template: {}, scenario: "x".repeat(64) }).scenario?.length, 64);
  assert.equal("scenario" in checkRequest({ template: {} }), false);
  for (const scenario of ["", "x".repeat(65), 5, null, "\ud800"])
    assert.throws(() => checkRequest({ template: {}, scenario }), (e: PreviewError) => e.code === "invalid_request", String(scenario));
  assert.equal(checkRequest({ template: {}, watch: true }).watch, true);
  assert.equal("watch" in checkRequest({ template: {}, watch: "yes" }), false);
});

test("the server says what the phone was last sent: dev's draft, then a one-off render's, then idle", async () => {
  const { s } = await server();
  assert.deepEqual({ ...s.drafts, idleMs: 0 }, { last: 0, watched: 0, busy: false, idleMs: 0 });
  const seen: Draft[] = [];
  const phone = new FakePhone({ port: s.port, secret: s.secret, answer: (d, p) => { seen.push(d); defaultAnswer(d, p); } });
  await phone.connect();
  const mine = await s.render({ ...draft, watch: true });
  assert.equal(mine.draftId, seen[0].id);
  assert.equal("watch" in seen[0], false, "never sent to the phone");
  assert.deepEqual([s.drafts.last, s.drafts.watched], [mine.draftId, mine.draftId]);
  const other = await s.render(draft);
  assert.deepEqual([s.drafts.last, s.drafts.watched, s.drafts.busy], [other.draftId, mine.draftId, false]);
  await tick(120);
  assert.ok(s.drafts.idleMs >= 100, String(s.drafts.idleMs));
  const look = await s.look();
  assert.equal(look.phone?.device.name, "Test iPhone");
  assert.equal(look.drafts?.last, other.draftId);
  phone.close();
  await s.stop();
});

test("the control socket passes at on and refuses a malformed one", async () => {
  const { checkRequest } = await import("../src/control.ts");
  assert.equal(checkRequest({ template: {}, at: "2026-07-17T15:07:00Z" }).at, "2026-07-17T15:07:00Z");
  assert.equal("at" in checkRequest({ template: {} }), false);
  for (const at of ["+2h", "2026-07-17T15:07", 5, null])
    assert.throws(() => checkRequest({ template: {}, at }), (e: PreviewError) => e.code === "invalid_request");
});

test("an at draft queued for a phone that draws at another time is refused, not sent, when an older phone takes over", { timeout: 5000 }, async () => {
  const { s } = await server();
  const at = "2026-07-17T15:07:00.000Z";
  const first = new FakePhone({ port: s.port, secret: s.secret, ready: { features: ["at"] }, answer: () => {} });
  await first.connect();
  const inFlight = rejectsWith(s.render(draft), "disconnected");
  const queued = rejectsWith(s.render({ ...draft, at }), "unsupported");
  await tick();
  const seen: Draft[] = [];
  const older = new FakePhone({ port: s.port, secret: s.secret, answer: (d, p) => { seen.push(d); defaultAnswer(d, p); } });
  await older.connect();
  await inFlight;
  await queued;
  assert.equal(seen.some((d) => "at" in d), false);
  older.close();
  await s.stop();
});

test("a locale and an hour cycle: sent as locale and hour_cycle to a phone that draws in them, refused for one that can't", async () => {
  const { s } = await server();
  const { checkRequest } = await import("../src/control.ts");
  assert.deepEqual(checkRequest({ template: {}, locale: "de-DE", hourCycle: "h12" }), { template: {}, values: {}, renders: [], locale: "de-DE", hourCycle: "h12" });
  for (const bad of [{ locale: "German" }, { locale: 5 }, { hourCycle: "h24" }, { hourCycle: null }])
    assert.throws(() => checkRequest({ template: {}, ...bad }), (e: PreviewError) => e.code === "invalid_request");
  const older = new FakePhone({ port: s.port, secret: s.secret, ready: { features: ["at"] }, answer: () => assert.fail("never sent") });
  await older.connect();
  await rejectsWith(s.render({ ...draft, locale: "de-DE" }), "unsupported");
  await rejectsWith(s.render({ ...draft, hourCycle: "h12" }), "unsupported");
  older.close();
  await older.waitClosed();
  const seen: Draft[] = [];
  const phone = new FakePhone({ port: s.port, secret: s.secret, ready: { features: ["locale"] }, answer: (d, p) => { seen.push(d); defaultAnswer(d, p); } });
  await phone.connect();
  await tick();
  assert.equal((await s.render({ ...draft, locale: "de-DE", hourCycle: "h12" })).ok, true);
  assert.equal((await s.render(draft)).ok, true);
  assert.equal(seen[0].locale, "de-DE");
  assert.equal(seen[0].hour_cycle, "h12");
  // Without them the draft is the one older apps know.
  assert.equal("locale" in seen[1] || "hour_cycle" in seen[1], false);
  phone.close();
  await s.stop();
});

test("limited compact regions: sent to a phone that draws them, refused when named for one that can't, left out when only implied", async () => {
  const { s } = await server();
  const seen: Draft[] = [];
  const families = (d: Draft) => (d as Draft & { renders: { family: string }[] }).renders.map((r) => r.family);
  const old = new FakePhone({ port: s.port, secret: s.secret, ready: { features: ["at"] }, answer: (d, p) => { seen.push(d); defaultAnswer(d, p); } });
  await old.connect();
  const renders = [
    { family: "compact_leading", mode: "dark", image: false }, { family: "compact_leading_limited", mode: "dark", image: true },
    { family: "compactTrailingLimited", mode: "dark", image: false },
  ];
  await rejectsWith(s.render({ ...draft, renders }), "unsupported");
  assert.equal(seen.length, 0, "nothing sent");
  // Implied (every declared region): the rest is drawn, and the missing image isn't waited for.
  const r = await s.render({ ...draft, renders, limitedIfSupported: true });
  assert.ok(r.ok);
  assert.deepEqual(families(seen[0]!), ["compact_leading"]);
  old.close();
  await old.waitClosed();
  const phone = new FakePhone({ port: s.port, secret: s.secret, ready: { features: ["limited_island"] }, answer: (d, p) => { seen.push(d); defaultAnswer(d, p); } });
  await phone.connect();
  await tick();
  await s.render({ ...draft, renders });
  assert.deepEqual(families(seen.at(-1)!), ["compact_leading", "compact_leading_limited", "compactTrailingLimited"]);
  assert.equal("limitedIfSupported" in seen.at(-1)!, false, "a laptop-side field, never sent");
  phone.close();
  await s.stop();
});

test("the whole Island's pictures: sent to a phone that draws them with the camera's place, refused when named for one that can't, left out when only implied", async () => {
  const { s } = await server();
  const seen: Draft[] = [];
  const families = (d: Draft) => d.renders.map((r) => r.family);
  const old = new FakePhone({ port: s.port, secret: s.secret, ready: { features: ["at", "limited_island"] }, answer: (d, p) => { seen.push(d); defaultAnswer(d, p); } });
  await old.connect();
  const renders = [
    { family: "lock_screen", mode: "light", image: true }, { family: "island_expanded", mode: "dark", image: true },
    { family: "islandCompact", mode: "dark", image: false },
  ];
  await assert.rejects(s.render({ ...draft, renders }), (e: PreviewError) => e.code === "unsupported" && /whole Dynamic Island .*update Aivi on it/.test(e.message));
  assert.equal(seen.length, 0, "nothing sent");
  // Implied (every declared region): the rest is drawn, and the missing image isn't waited for.
  const r = await s.render({ ...draft, renders, islandIfSupported: true });
  assert.ok(r.ok);
  assert.deepEqual(families(seen[0]!), ["lock_screen"]);
  assert.deepEqual(r.images.map((i) => i.family), ["lock_screen"]);
  old.close();
  await old.waitClosed();

  let camera: unknown = { x: 139.67, y: 0, width: 94.67, height: 36.67 };
  const answer = (d: Draft, p: FakePhone) => {
    seen.push(d);
    for (const x of d.renders.filter((x) => x.image))
      p.send({ type: "image", id: d.id, family: x.family, mode: x.mode, scale: 3, format: "png", data: PNG.toString("base64"), ...(x.family === "island_expanded" ? { camera } : {}) });
    p.send({ type: "report", id: d.id, ok: true, report: {}, images: d.renders.filter((x) => x.image).length });
  };
  const phone = new FakePhone({ port: s.port, secret: s.secret, ready: { features: ["whole_island"] }, answer });
  await phone.connect();
  await tick();
  let result = await s.render({ ...draft, renders });
  assert.deepEqual(families(seen.at(-1)!), ["lock_screen", "island_expanded", "islandCompact"]);
  assert.equal("islandIfSupported" in seen.at(-1)!, false, "a laptop-side field, never sent");
  assert.deepEqual(result.images.map((i) => [i.family, i.camera]), [["lock_screen", undefined], ["island_expanded", camera]]);
  // A camera of the wrong shape is left out; the picture still counts.
  camera = { x: 1, y: "0", width: 94.67, height: 36.67 };
  result = await s.render({ ...draft, renders });
  assert.ok(result.ok);
  assert.equal(result.images[1].camera, undefined);
  phone.close();
  await s.stop();
});

test("the control socket passes islandIfSupported on only as true", async () => {
  const { checkRequest } = await import("../src/control.ts");
  assert.equal(checkRequest({ template: {}, islandIfSupported: true }).islandIfSupported, true);
  assert.equal("islandIfSupported" in checkRequest({ template: {}, islandIfSupported: 1 }), false);
});

test("the control socket passes limitedIfSupported on only as true", async () => {
  const { checkRequest } = await import("../src/control.ts");
  assert.equal(checkRequest({ template: {}, limitedIfSupported: true }).limitedIfSupported, true);
  assert.equal("limitedIfSupported" in checkRequest({ template: {}, limitedIfSupported: "yes" }), false);
});

// Sample pictures ------------------------------------------------

import { writeFileSync, symlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { checkRequest } from "../src/control.ts";

/** A folder with `cover.png` (a PNG header, then `size` bytes in all). */
function pictureDir(size = 600 * 1024): { dir: string; path: string; bytes: Buffer; sha256: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-samples-")));
  const bytes = Buffer.concat([PNG, randomBytes(Math.max(0, size - PNG.length))]);
  const path = join(dir, "cover.png");
  writeFileSync(path, bytes);
  return { dir, path, bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
}

const withSamples = (path: string) => ({ ...draft, samples: [{ name: "cover.png", path }] });

test("samples: the phone asks, the server sends them a chunk at a time, then the draft again", async () => {
  const { dir, path, bytes, sha256 } = pictureDir();
  const { s } = await server();
  let drafts = 0;
  const phone = new FakePhone({ port: s.port, secret: s.secret, ready: { features: ["samples"] }, ackDelayMs: 10, answer: (d, p) => { drafts++; defaultAnswer(d, p); } });
  await phone.connect();
  const result = await s.render(withSamples(path));
  assert.equal(result.ok, true);
  assert.equal(drafts, 1, "drawn once, with the picture");
  const sent = phone.received.filter((m) => m.type === "draft");
  assert.equal(sent.length, 2, "the draft, then the same draft again");
  assert.equal(sent[0]!.id, sent[1]!.id);
  assert.deepEqual(sent[0]!.samples, { "cover.png": { sha256, bytes: bytes.length } });
  const chunks = phone.received.filter((m) => m.type === "sample");
  assert.equal(chunks.length, 3, "600 KiB in 256 KiB chunks");
  assert.deepEqual(chunks.map((c) => c.offset), [0, 262144, 524288]);
  assert.ok(chunks.every((c) => Buffer.from(c.data as string, "base64").length <= 262144));
  assert.equal(phone.maxUnacked, 1, "the next chunk waits for the ack");
  assert.deepEqual(phone.samples.get(sha256), bytes);
  // Held now: the next draft goes straight through.
  await s.render(withSamples(path));
  assert.equal(phone.received.filter((m) => m.type === "sample").length, 3);
  phone.close();
  await s.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("samples: refused for a phone without the feature, a second ask, a bad picture, an unknown hash", async () => {
  const { dir, path } = pictureDir(1000);
  const { s } = await server();
  let phone = new FakePhone({ port: s.port, secret: s.secret });
  await phone.connect();
  await rejectsWith(s.render(withSamples(path)), "unsupported");
  assert.equal(phone.received.filter((m) => m.type === "draft").length, 0, "nothing sent");
  phone.close();
  await tick();

  phone = new FakePhone({ port: s.port, secret: s.secret, ready: { features: ["samples"] }, alwaysNeedSamples: true });
  await phone.connect();
  await rejectsWith(s.render(withSamples(path)), "sample_missing");
  phone.close();
  await tick();

  phone = new FakePhone({ port: s.port, secret: s.secret, ready: { features: ["samples"] }, corruptSamples: true });
  await phone.connect();
  await rejectsWith(s.render(withSamples(path)), "sample_invalid");
  phone.close();
  await tick();

  // Asking for pictures a draft doesn't name is a protocol error of the phone's.
  phone = new FakePhone({
    port: s.port, secret: s.secret, ready: { features: ["samples"] },
    answer: (d, p) => p.send({ type: "samples_needed", id: d.id, sha256: ["0".repeat(64)] }),
  });
  await phone.connect();
  await rejectsWith(s.render({ ...draft }), "phone_error");
  phone.close();
  await s.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("samples: a preview and a save naming the same picture both get through; one ending never stops the other's transfer", async () => {
  const { dir, path, sha256 } = pictureDir();
  const { s } = await server();
  const phone = new FakePhone({
    port: s.port, secret: s.secret, ready: { features: ["samples"], templates: { api: "https://api.example" } }, ackDelayMs: 5,
    onTemplate: (m, p) => {
      const lacking = p.lacking(m.samples as Record<string, { sha256: string }>);
      if (lacking.length) return p.send({ type: "samples_needed", id: m.id, sha256: lacking });
      p.send({ type: "template_result", id: m.id, ok: true, result: { template_id: "t", created: false, version: { id: "v", hash: "h" } } });
    },
  });
  await phone.connect();
  // Both ask before either transfer is done: the save's waits in the lane, finds the picture held, and stops early.
  const [drawn, saved] = await Promise.all([
    s.render(withSamples(path)),
    s.templateRequest({ type: "template_save", file: "card.json", template_id: "t", name: null, body: "e30=", sample_files: [{ name: "cover.png", path }] }),
  ]);
  assert.equal(drawn.ok, true);
  assert.equal(saved.ok, true);
  assert.ok(phone.samples.has(sha256));
  assert.equal(phone.received.filter((m) => m.type === "sample").length, 4, "three chunks, then one the phone already held");
  phone.close();
  await s.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("samples: a control call waits as long as its pictures may take to send", async () => {
  const { sampleAllowanceMs } = await import("../src/control.ts");
  const { dir, path } = pictureDir();
  assert.equal(sampleAllowanceMs(undefined), 0);
  assert.equal(sampleAllowanceMs([{ name: "cover.png", path }]), 3 * 30_000, "600 KiB: three chunks, each acked within 30 s");
  assert.equal(sampleAllowanceMs([{ name: "gone.png", path: join(dir, "gone.png") }]), 16 * 30_000, "unknown size: the most a picture may be");
  rmSync(dir, { recursive: true, force: true });
});

test("samples: a save's deadline waits while its pictures are sent", async () => {
  const { dir, path } = pictureDir();
  const { s } = await server();
  const phone = new FakePhone({
    port: s.port, secret: s.secret, ready: { features: ["samples"], templates: { api: "https://api.example" } }, ackDelayMs: 80,
    onTemplate: (m, p) => {
      const lacking = p.lacking(m.samples as Record<string, { sha256: string }>);
      if (lacking.length) return p.send({ type: "samples_needed", id: m.id, sha256: lacking });
      p.send({ type: "template_result", id: m.id, ok: true, result: { template_id: "t", created: false, version: { id: "v", hash: "h" } } });
    },
  });
  await phone.connect();
  // Three chunks at 80 ms each outlast a 150 ms deadline for the phone's answer.
  const answer = await s.templateRequest(
    { type: "template_save", file: "card.json", template_id: "t", name: null, body: "e30=", sample_files: [{ name: "cover.png", path }] },
    { timeoutMs: 150 },
  );
  assert.equal(answer.ok, true);
  phone.close();
  await s.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("samples by path through the control API: a symlink, a wrong format, too large, too many", async () => {
  const { dir, path } = pictureDir(1000);
  const { s } = await server();
  const phone = new FakePhone({ port: s.port, secret: s.secret, ready: { features: ["samples"] } });
  await phone.connect();
  // The request itself: only {name, path}, at most 8, names as a reference spells them.
  assert.throws(() => checkRequest({ template: {}, samples: [{ name: "../x.png", path }] }), /each sample is/);
  assert.throws(() => checkRequest({ template: {}, samples: Array.from({ length: 9 }, () => ({ name: "a.png", path })) }), /at most 8/);
  assert.deepEqual(checkRequest({ template: {}, samples: [{ name: "cover.png", path }] }).samples, [{ name: "cover.png", path }]);

  const link = join(dir, "link.png");
  if (process.platform !== "win32") {
    symlinkSync(path, link);
    await assert.rejects(s.render({ ...draft, samples: [{ name: "link.png", path: link }] }), /symlink/);
  }
  const fake = join(dir, "fake.webp");
  writeFileSync(fake, PNG);
  await assert.rejects(s.render({ ...draft, samples: [{ name: "fake.webp", path: fake }] }), /not a WEBP file/);
  const big = join(dir, "big.jpg");
  writeFileSync(big, Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(4 * 1024 * 1024)]));
  await assert.rejects(s.render({ ...draft, samples: [{ name: "big.jpg", path: big }] }), /at most 4194304 bytes/);
  assert.equal(phone.received.filter((m) => m.type === "draft").length, 0, "nothing reached the phone");
  phone.close();
  await s.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("samples: a save carries its pictures the same way, and the files stay on the laptop", async () => {
  const { dir, path, sha256 } = pictureDir(300 * 1024);
  const { s } = await server();
  const phone = new FakePhone({
    port: s.port, secret: s.secret, ready: { features: ["samples"], templates: { api: "https://api.example" } },
    onTemplate: (m, p) => {
      const lacking = p.lacking(m.samples as Record<string, { sha256: string }>);
      if (lacking.length) return p.send({ type: "samples_needed", id: m.id, sha256: lacking });
      p.send({ type: "template_result", id: m.id, ok: true, result: { template_id: "t", created: false, version: { id: "v", hash: "h" }, pictures: { "cover.png": `https://getaivi.app/t/media/${"a".repeat(64)}.webp` } } });
    },
  });
  await phone.connect();
  const answer = await s.templateRequest({ type: "template_save", file: "card.json", template_id: "t", name: null, body: "e30=", sample_files: [{ name: "cover.png", path }] });
  assert.equal(answer.ok, true);
  const saves = phone.received.filter((m) => m.type === "template_save");
  assert.equal(saves.length, 2);
  assert.equal(saves[0]!.sample_files, undefined, "paths never leave the laptop");
  assert.deepEqual(saves[0]!.samples, { "cover.png": { sha256, bytes: 300 * 1024 } });
  assert.equal(phone.received.filter((m) => m.type === "sample").length, 2);
  // Only a save carries pictures.
  await rejectsWith(s.templateRequest({ type: "template_release", template_id: "t", sample_files: [{ name: "cover.png", path }] }), "invalid_request");
  phone.close();
  await s.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("eval: sent only to a phone that evaluates, in the drafts' line, answered by its eval_result; not counted as a draft", async () => {
  const { s } = await server();
  const { evalAnswer } = await import("./fake-phone.ts");
  const old = new FakePhone({ port: s.port, secret: s.secret, ready: { features: ["at"] }, onEval: () => assert.fail("never sent") });
  await old.connect();
  await rejectsWith(s.evaluate({ expressions: ["1"] }), "unsupported");
  old.close();
  await old.waitClosed();
  const asked: Message[] = [];
  const drafts: Draft[] = [];
  const phone = new FakePhone({
    port: s.port, secret: s.secret, ready: { features: ["eval"] },
    onEval: (m, p) => { asked.push(m); evalAnswer(m, p); }, answer: (d, p) => { drafts.push(d); defaultAnswer(d, p); },
  });
  await phone.connect();
  await tick();
  // A draft and an eval queued together go one at a time, in order.
  const [drawn, evaluated] = await Promise.all([s.render(draft), s.evaluate({ expressions: ["count", "boom"], template: { a: 1 }, family: "system_small", hourCycle: "h12" })]);
  assert.equal(drawn.ok, true);
  assert.deepEqual(evaluated.results, [{ value: 5, type: "number", steps: 1 }, { error: { code: "expr.unknown_name", message: "unknown name 'boom'", offset: 0, suggestion: "room" }, steps: 0 }]);
  assert.deepEqual(evaluated.report, { errors: [{ code: "input.type", path: "/values/count", message: "count is a number" }], warnings: [] });
  // Only the fields given, `hour_cycle` in the protocol's spelling, values {} when left out.
  assert.deepEqual(Object.keys(asked[0]).sort(), ["expressions", "family", "hour_cycle", "id", "template", "type", "values"]);
  assert.deepEqual(asked[0].values, {});
  // Values given as null go as they are: the phone says they are not an object.
  await s.evaluate({ expressions: ["1"], values: null });
  assert.equal(asked[1].values, null);
  // The last draft is still the draft: `aivi dev` puts nothing back after an eval.
  assert.equal(s.drafts.last, drafts[0].id);
  assert.ok((asked[0].id as number) > drafts[0].id);
  // Refused here: no expressions, too many, too long, a bad field.
  await rejectsWith(s.evaluate({ expressions: [] }), "invalid_request");
  await rejectsWith(s.evaluate({ expressions: Array(65).fill("1") }), "invalid_request");
  await rejectsWith(s.evaluate({ expressions: ["1".repeat(4097)] }), "invalid_request");
  await rejectsWith(s.evaluate({ expressions: ["1"], mode: "tinted" }), "invalid_request");
  await rejectsWith(s.evaluate({ expressions: ["1"], at: "tomorrow" }), "invalid_request");
  assert.equal(asked.length, 2);
  phone.close();
  await s.stop();
});

test("eval: a phone that answers wrongly fails the eval, not the connection", async () => {
  const { s } = await server();
  let answer: (m: Message, p: FakePhone) => void = () => {};
  const phone = new FakePhone({ port: s.port, secret: s.secret, ready: { features: ["eval"] }, onEval: (m, p) => answer(m, p) });
  await phone.connect();
  await tick();
  answer = (m, p) => p.send({ type: "eval_result", id: m.id, results: [] });
  await assert.rejects(s.evaluate({ expressions: ["1"] }), (e: PreviewError) => e.code === "phone_error" && /no result for each of the 1 expressions/.test(e.message));
  answer = (m, p) => p.send({ type: "report", id: m.id, ok: true, report: {}, images: 0 });
  await assert.rejects(s.evaluate({ expressions: ["1"] }), (e: PreviewError) => e.code === "phone_error" && /answered an eval with a report/.test(e.message));
  answer = (m, p) => p.send({ type: "error", id: m.id, code: "invalid_request", message: "expressions must be a list" });
  await assert.rejects(s.evaluate({ expressions: ["1"] }), (e: PreviewError) => e.code === "phone_error" && e.details?.phoneCode === "invalid_request");
  answer = () => {};
  await rejectsWith(s.evaluate({ expressions: ["1"] }, { timeoutMs: 100 }), "timeout");
  // Still connected: the next one is answered.
  answer = (m, p) => p.send({ type: "eval_result", id: m.id, results: [{ value: 1, type: "number", steps: 0 }], system: {}, report: {} });
  assert.equal(((await s.evaluate({ expressions: ["1"] })).results[0] as { value: number }).value, 1);
  phone.close();
  await s.stop();
});

test("the control socket passes an eval on to the phone and back", async (t) => {
  const { s } = await server();
  const { evalAnswer } = await import("./fake-phone.ts");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aivi-ctl-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = process.platform === "win32" ? `\\\\.\\pipe\\aivi-eval-test-${process.pid}-${Date.now()}` : join(dir, "c.sock");
  const endpoint = { path, key: randomBytes(32) };
  const control = await serveControl(endpoint, s, () => {});
  t.after(() => control.close());
  const asked: Message[] = [];
  const phone = new FakePhone({ port: s.port, secret: s.secret, ready: { features: ["eval"] }, onEval: (m, p) => { asked.push(m); evalAnswer(m, p); } });
  await phone.connect();
  await tick();
  const client = new ControlClient(endpoint);
  const r = await client.evaluate({ expressions: ["abc"], locale: "de-DE" }, { timeoutMs: 2000 });
  assert.deepEqual(r.results, [{ value: 3, type: "number", steps: 1 }]);
  assert.equal((r.system as { env: { locale: string } }).env.locale, "de-DE");
  // Values given as null cross the control socket as null.
  await client.evaluate({ expressions: ["1"], values: null }, { timeoutMs: 2000 });
  assert.equal(asked.at(-1)!.values, null);
  await assert.rejects(client.evaluate({ expressions: ["1"], locale: "x" }, {}), (e: PreviewError) => e.code === "invalid_request");
  phone.close();
  await s.stop();
});

// A scenario's `system`: how old the drawn values are.
const STALE = {
  template: { scenarios: { Fresh: { values: { title: "Hi" } }, Stale: { system: { updated_ago: 3600, stale_after: 1800 } } }, default_scenario: "Fresh", body: { text: "$title" } },
  values: { title: "Hi" }, renders: [{ family: "systemSmall", mode: "dark", image: false }],
};

test("a draft carries its scenario's system to a phone that lists the feature", async () => {
  const { s } = await server();
  const seen: (Draft & { system?: unknown })[] = [];
  const phone = new FakePhone({ port: s.port, secret: s.secret, ready: { features: ["system"] }, answer: (d, p) => { seen.push(d); defaultAnswer(d, p); } });
  await phone.connect();
  await s.render({ ...STALE, scenario: "Stale", system: { updated_ago: 3600, stale_after: 1800 } });
  assert.deepEqual(seen[0].system, { updated_ago: 3600, stale_after: 1800 });
  // A scenario without system (here the default): no field.
  await s.render({ ...STALE, scenario: "Fresh" });
  assert.equal("system" in seen[1], false);
  phone.close();
  await s.stop();
});

test("a template whose scenarios hold system is refused for an older phone, whichever scenario is drawn: it would refuse the template", async () => {
  const { s } = await server();
  const seen: Draft[] = [];
  const phone = new FakePhone({ port: s.port, secret: s.secret, ready: { features: ["at", "eval"] }, answer: (d, p) => { seen.push(d); defaultAnswer(d, p); } });
  await phone.connect();
  await assert.rejects(s.render({ ...STALE, scenario: "Fresh" }), (e: PreviewError) => e.code === "unsupported" && /scenario's `system`.*update Aivi on it/.test(e.message));
  await rejectsWith(s.render({ ...STALE, scenario: "Stale", system: { updated_ago: 3600 } }), "unsupported");
  await assert.rejects(s.evaluate({ expressions: ["$stale"], template: STALE.template, values: {} }), (e: PreviewError) => e.code === "unsupported" && /`system`/.test(e.message));
  assert.equal(seen.length, 0, "nothing reached the phone");
  // A template without system is drawn as before.
  assert.equal((await s.render(draft)).ok, true);
  phone.close();
  await s.stop();
});

test("the control socket and an eval take a well-formed system and refuse any other", async () => {
  const { checkRequest } = await import("../src/control.ts");
  const { checkEval } = await import("../src/server.ts");
  assert.deepEqual(checkRequest({ template: {}, system: { updated_ago: 1500, stale_after: 900 } }).system, { updated_ago: 1500, stale_after: 900 });
  assert.deepEqual(checkRequest({ template: {}, system: {} }).system, {});
  assert.equal("system" in checkRequest({ template: {} }), false);
  for (const system of [null, 5, [], { updated_ago: -1 }, { updated_ago: 1.5 }, { stale_after: 59 }, { stale_after: 604_801 }, { updated_ago: 31_536_001 }, { stale: true }, { updated_ago: "60" }])
    assert.throws(() => checkRequest({ template: {}, system }), (e: PreviewError) => e.code === "invalid_request", JSON.stringify(system));
  assert.deepEqual(checkEval({ expressions: ["1"], system: { stale_after: 60 } }).system, { stale_after: 60 });
  assert.throws(() => checkEval({ expressions: ["1"], system: { stale_after: 0 } }), (e: PreviewError) => e.code === "invalid_request");
});
