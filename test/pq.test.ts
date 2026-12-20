// Version 2 of the handshake: ML-KEM-768 with X25519,
// the transcript bound into the keys, and version 1 for phones without
// ML-KEM. The server against fake phones, some with a man in the middle.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PreviewServer, noMlKemHere, type ServerEvent } from "../src/server.ts";
import {
  CLOSE, Channel, EPK_BYTES, KEM_CIPHERTEXT_BYTES, KEM_KEY_BYTES, LIMITS, NONCE_BYTES, PQ_PROTOCOL_VERSION, PROTOCOL_VERSION, WS_PATH, agree, b64url,
  ephemeral, fromB64url, mlKem768, newNonce, newSecret, serverId, sessionKeysV2, type MlKem,
} from "../src/protocol.ts";
import { postQuantumNote } from "../src/cli.ts";
import { exitFor } from "../src/exit.ts";
import { refusal, tooOld } from "../bin/node-check.js";
import { FakePhone } from "./fake-phone.ts";

const draft = { template: { body: { text: "$title" } }, values: { title: "Hi" }, renders: [] };

test("the Node running these tests has ML-KEM-768: every Node 26 from nodejs.org bundles OpenSSL 3.5 or later", () => {
  assert.ok(mlKem768, `Node.js ${process.versions.node} with OpenSSL ${process.versions.openssl} has no ML-KEM`);
});

test("Node older than 26 stops before the sources load, with a message to update and exit 3", () => {
  for (const v of ["22.22.0", "24.7.0", "25.9.0", "18.0.0", "", "x"]) assert.ok(tooOld(v), v);
  for (const v of ["26.0.0", "26.15.0", "27.0.0-pre"]) assert.ok(!tooOld(v), v);
  const human = refusal("22.22.0", ["serve"]);
  assert.deepEqual(human, { exitCode: 3, stream: "stderr", text: "aivi needs Node.js 26 or later, and this is Node.js 22.22.0: install Node.js 26 from nodejs.org (or your package manager), then run the command again" });
  const json = refusal("22.22.0", ["status", "--json"]);
  assert.equal(json.stream, "stdout");
  assert.deepEqual(JSON.parse(json.text), { status: "error", error: { code: "node_update_required", message: human.text, node: "22.22.0", required: ">=26" } });
  assert.equal(exitFor("node_update_required"), 3);
});

async function server(options: { mlKem?: MlKem | null } = {}) {
  const s = new PreviewServer({ secret: newSecret(), bind: "127.0.0.1", host: "127.0.0.1", bonjour: false, name: "test", ...options });
  const events: ServerEvent[] = [];
  s.onEvent = (e) => events.push(e);
  await s.start();
  return { s, events };
}

/** The text messages of the handshake, as an eavesdropper recorded them. */
const recorded = (phone: FakePhone) => ({
  hello: phone.wire.find((m) => m.from === "client" && typeof m.data === "string")!.data as string,
  challenge: phone.wire.find((m) => m.from === "server" && typeof m.data === "string")!.data as string,
  sealed: phone.wire.filter((m) => m.from === "server" && typeof m.data !== "string").map((m) => m.data as Buffer),
});

test("version 2: a phone with ML-KEM gets a version 2 handshake and previews as before", async () => {
  const { s, events } = await server();
  const phone = new FakePhone({ port: s.port, secret: s.secret, pq: true, device: { name: "Test iPhone", model: "iPhone17,1", system: "iOS 26.2" } });
  await phone.connect();
  assert.equal(phone.protocol, PQ_PROTOCOL_VERSION);
  assert.equal(s.phone?.protocol, 2);
  assert.equal(s.phone?.noPostQuantum, undefined);
  assert.equal(postQuantumNote(s.phone), "");
  const connected = events.find((e) => e.event === "phone_connected");
  assert.equal(connected?.event === "phone_connected" && connected.phone.protocol, 2);
  // The handshake messages: an ML-KEM-768 key in hello, its ciphertext in challenge, both under the 2 KiB limit.
  const { hello, challenge } = recorded(phone);
  assert.equal(fromB64url(JSON.parse(hello).kem, KEM_KEY_BYTES)?.length, KEM_KEY_BYTES);
  assert.equal(fromB64url(JSON.parse(challenge).ct, KEM_CIPHERTEXT_BYTES)?.length, KEM_CIPHERTEXT_BYTES);
  assert.ok(Buffer.byteLength(hello) < LIMITS.handshakeMessage && Buffer.byteLength(challenge) < LIMITS.handshakeMessage);
  assert.equal((await s.render(draft)).ok, true);
  phone.close();
  await s.stop();
});

test("version 1: a phone without ML-KEM still pairs, and the laptop says why it isn't post-quantum", async () => {
  const { s } = await server();
  const old = new FakePhone({ port: s.port, secret: s.secret, device: { name: "Old iPhone", model: "iPhone12,1", system: "iOS 18.4" } });
  await old.connect();
  assert.equal(old.protocol, PROTOCOL_VERSION);
  assert.equal(s.phone?.protocol, 1);
  assert.equal(s.phone?.noPostQuantum, "the phone runs iOS 18.4, and post-quantum key exchange needs iOS 26 or later");
  assert.match(postQuantumNote(s.phone), /^ {2}no post-quantum protection: /);
  assert.equal((await s.render(draft)).ok, true);
  old.close();
  // An older Aivi on a newer iOS: the app, not the system, is what to update.
  const oldApp = new FakePhone({ port: s.port, secret: s.secret, device: { name: "iPhone", model: "iPhone17,1", system: "iOS 26.1" } });
  await oldApp.connect();
  assert.equal(s.phone?.noPostQuantum, "the phone runs Aivi 2.5.0 (1), which doesn't offer it; update Aivi on the phone");
  oldApp.close();
  // An app that says nothing of itself: still the app to update, unnamed.
  const quiet = new FakePhone({ port: s.port, secret: s.secret, device: { system: "iOS 26.1" }, ready: { app: undefined } });
  await quiet.connect();
  assert.equal(s.phone?.noPostQuantum, "the phone's Aivi doesn't offer it; update Aivi on the phone");
  quiet.close();
  // What the phone says of itself is shown, but only as printable text.
  const odd = new FakePhone({ port: s.port, secret: s.secret, device: { system: "iOS 17\u001b[31m.0" } });
  await odd.connect();
  assert.equal(s.phone?.noPostQuantum, "the phone runs iOS 17[31m.0, and post-quantum key exchange needs iOS 26 or later");
  odd.close();
  await s.stop();
});

test("a laptop whose Node has no ML-KEM refuses version 2 with its list, and serves version 1", async () => {
  const { s } = await server({ mlKem: null });
  const phone = new FakePhone({ port: s.port, secret: s.secret, hello: { v: PQ_PROTOCOL_VERSION, kem: b64url(Buffer.alloc(KEM_KEY_BYTES)) } });
  await assert.rejects(phone.connect(), /4426/);
  const error = JSON.parse(phone.wire.find((m) => m.from === "server")!.data as string);
  assert.deepEqual(error, { type: "error", code: "unsupported_version", supported: [1] });
  const old = new FakePhone({ port: s.port, secret: s.secret, device: { system: "iOS 26.2" } });
  await old.connect();
  assert.equal(s.phone?.protocol, 1);
  assert.equal(s.phone?.noPostQuantum, noMlKemHere());
  assert.match(noMlKemHere({ node: "26.0.0", openssl: "3.0.13" }), /^this computer's Node\.js 26\.0\.0 uses OpenSSL 3\.0\.13, which has no ML-KEM \(it needs OpenSSL 3\.5 or later\): install Node\.js from nodejs\.org/);
  old.close();
  await s.stop();
});

test("an unknown version gets the list this laptop speaks", async () => {
  const { s } = await server();
  const phone = new FakePhone({ port: s.port, secret: s.secret, hello: { v: 3 } });
  await assert.rejects(phone.connect(), /4426/);
  const error = JSON.parse(phone.wire.find((m) => m.from === "server")!.data as string);
  assert.deepEqual(error.supported, [1, 2]);
  await s.stop();
});

test("malformed ML-KEM keys in a version 2 hello close with 4400, and the laptop goes on", async () => {
  const { s, events } = await server();
  const good = mlKem768!.keyPair().publicKey;
  // FIPS 203's modulus check: the first coefficient set to 4095, above q = 3329.
  const unreduced = Buffer.from(good);
  unreduced[0] = 0xff;
  unreduced[1] |= 0x0f;
  const kems: unknown[] = [
    undefined, // missing
    b64url(good.subarray(1)), // 1183 bytes
    b64url(Buffer.concat([good, Buffer.alloc(1)])), // 1185 bytes
    b64url(good) + "=", // padded
    "+" + b64url(good).slice(1), // outside the base64url alphabet
    b64url(unreduced),
    1184,
  ];
  for (const kem of kems) {
    const phone = new FakePhone({ port: s.port, secret: s.secret, hello: { v: PQ_PROTOCOL_VERSION, kem } });
    await assert.rejects(phone.connect(), /4400/, String(kem).slice(0, 20));
  }
  assert.equal(events.filter((e) => e.event === "phone_rejected").length, kems.length);
  assert.ok(events.filter((e) => e.event === "phone_rejected").every((e) => e.event === "phone_rejected" && e.code === CLOSE.protocol));
  // A version 1 hello with a `kem` is version 1: the field means nothing there.
  const v1 = new FakePhone({ port: s.port, secret: s.secret, hello: { kem: b64url(good) } });
  await v1.connect();
  assert.equal(v1.protocol, 1);
  v1.close();
  const phone = new FakePhone({ port: s.port, secret: s.secret, pq: true });
  await phone.connect();
  assert.equal(s.phone?.protocol, 2);
  phone.close();
  await s.stop();
});

test("a hello over the 2 KiB handshake limit closes with 1009", async () => {
  const { s } = await server();
  const phone = new FakePhone({ port: s.port, secret: s.secret, hello: { pad: "x".repeat(LIMITS.handshakeMessage) } });
  await assert.rejects(phone.connect(), /1009/);
  await s.stop();
});

test("downgrade: a man in the middle who strips the ML-KEM key gets no connection", async () => {
  const { s, events } = await server();
  const strip = (text: string) => {
    const { kem: _kem, ...rest } = JSON.parse(text);
    return JSON.stringify({ ...rest, v: PROTOCOL_VERSION });
  };
  // The laptop sees a version 1 hello and answers version 1; the phone offered 2 and refuses it before `ready`.
  const phone = new FakePhone({ port: s.port, secret: s.secret, pq: true, tamper: { hello: strip } });
  await assert.rejects(phone.connect(), /4400/);
  assert.equal(phone.protocol, PROTOCOL_VERSION);
  assert.equal(phone.wire.filter((m) => m.from === "client").length, 1, "nothing sealed was sent");
  assert.equal(s.phone, undefined);

  // The same, and the attacker also forges a version 2 challenge of its own for the phone,
  // encapsulating to the phone's real key: without the pairing secret its keys can't match
  // the laptop's version 1 keys, so the laptop's key check fails.
  const forge = (_challenge: string, hello: string) => {
    const kem = fromB64url(JSON.parse(hello).kem, KEM_KEY_BYTES)!;
    return JSON.stringify({
      type: "challenge", v: PQ_PROTOCOL_VERSION, nonce: b64url(newNonce()), epk: b64url(ephemeral().publicKey),
      ct: b64url(mlKem768!.encapsulate(kem).ciphertext),
    });
  };
  const forged = new FakePhone({ port: s.port, secret: s.secret, pq: true, tamper: { hello: strip, challenge: forge } });
  await assert.rejects(forged.connect(), /4401/);
  assert.equal(forged.welcome, undefined);
  assert.equal(s.phone, undefined);
  assert.equal(events.filter((e) => e.event === "phone_connected").length, 0);
  await s.stop();
});

test("the transcript is in the keys: any change to hello or challenge fails the key check", async () => {
  const { s, events } = await server();
  const tampers: NonNullable<ConstructorParameters<typeof FakePhone>[0]["tamper"]>[] = [
    { hello: (t) => t.replace(",", ", ") }, // whitespace only
    { hello: (t) => JSON.stringify({ ...JSON.parse(t), extra: 1 }) }, // an unknown field
    { hello: (t) => { const { type, v, kem, ...rest } = JSON.parse(t); return JSON.stringify({ kem, ...rest, v, type }); } }, // key order
    { challenge: (t) => t.replace(",", ", ") },
    { challenge: (t) => JSON.stringify({ ...JSON.parse(t), extra: 1 }) },
  ];
  for (const tamper of tampers) {
    const phone = new FakePhone({ port: s.port, secret: s.secret, pq: true, tamper });
    await assert.rejects(phone.connect(), /4401/);
    assert.equal(phone.welcome, undefined);
  }
  assert.equal(s.phone, undefined);
  assert.equal(events.filter((e) => e.event === "phone_rejected").length, tampers.length);
  await s.stop();
});

test("what version 2 adds: a recording stays sealed even with the pairing secret and the X25519 secret", async () => {
  // Someone recorded the session, later stole the pairing secret, and broke X25519 (a quantum
  // computer, played here by the phone's own ephemeral key). Version 1 would open; version 2 needs ML-KEM too.
  const { s } = await server();
  const phone = new FakePhone({ port: s.port, secret: s.secret, pq: true });
  await phone.connect();
  await s.render({ ...draft, values: { title: "private value" } });
  phone.close();
  await s.stop();

  const { hello, challenge, sealed: [welcome, sealedDraft] } = recorded(phone);
  const serverPublic = fromB64url(JSON.parse(challenge).epk, EPK_BYTES)!;
  assert.ok(fromB64url(JSON.parse(challenge).nonce, NONCE_BYTES));
  const x25519 = agree({ privateKey: phone.ephemeralPrivate!, publicKey: Buffer.alloc(0) }, serverPublic);
  const tryOpen = (mlkem: Buffer) => {
    const c = new Channel(sessionKeysV2(s.secret, { hello: Buffer.from(hello), challenge: Buffer.from(challenge), mlkem, x25519 }), "client");
    c.open(welcome);
    return c.open(sealedDraft);
  };
  for (const guess of [Buffer.alloc(32), x25519, s.secret]) assert.throws(() => tryOpen(guess), /authentication/);
  // Control: with the phone's ML-KEM key (gone after the handshake), the same recording opens.
  const ct = fromB64url(JSON.parse(challenge).ct, KEM_CIPHERTEXT_BYTES)!;
  const opened = tryOpen(phone.kemPair!.decapsulate(ct));
  assert.equal(opened.type, "draft");
  assert.deepEqual(opened.values, { title: "private value" });
});

test("a version 2 challenge that a version 1 phone never asked for is not version 1", async () => {
  // The server answers by the hello's version, never by what it can do: an old phone gets the old challenge.
  const { s } = await server();
  const ws = new WebSocket(`ws://127.0.0.1:${s.port}${WS_PATH}`);
  const own = ephemeral();
  const text = await new Promise<string>((resolve) => {
    ws.onopen = () => ws.send(JSON.stringify({ type: "hello", v: 1, id: serverId(s.secret), nonce: b64url(newNonce()), epk: b64url(own.publicKey) }));
    ws.onmessage = (e) => resolve(e.data as string);
  });
  assert.deepEqual(Object.keys(JSON.parse(text)), ["type", "v", "nonce", "epk"]);
  assert.equal(JSON.parse(text).v, 1);
  ws.close();
  await s.stop();
});
