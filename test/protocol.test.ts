import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildVectors, VECTORS_PATH } from "../scripts/vectors.ts";
import { decodeBase64, isInstant, jsonDepth, parseAt, parseMessage } from "../src/protocol.ts";
import { Channel, ProtocolError, agree, ephemeral, newNonce, newSecret, open, parsePairingUrl, pairingUrl, seal, sessionKeys, CLOSE, type Transcript } from "../src/protocol.ts";
import { KEM_CIPHERTEXT_BYTES, KEM_KEY_BYTES, mlKem768, sessionKeysV2 } from "../src/protocol.ts";

const vectors = JSON.parse(readFileSync(VECTORS_PATH, "utf8")) as ReturnType<typeof buildVectors>;
const hex = (s: string) => Buffer.from(s, "hex");
const { subtle } = globalThis.crypto;
const u8 = (b: Uint8Array) => new Uint8Array(b); // a copy backed by a plain ArrayBuffer, as WebCrypto's types want

test("the committed vectors match the implementation", () => {
  assert.deepEqual(vectors, JSON.parse(JSON.stringify(buildVectors())));
});

// A second, independent derivation with WebCrypto: HKDF, nonce layout and AAD
// written out again here from the spec, not taken from protocol.ts.
async function hkdf(ikm: Buffer, salt: Buffer, info: string, bytes: number): Promise<Buffer> {
  const key = await subtle.importKey("raw", u8(ikm), "HKDF", false, ["deriveBits"]);
  return Buffer.from(await subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: u8(salt), info: new TextEncoder().encode(info) }, key, bytes * 8));
}

async function x25519(privateHex: string, publicHex: string, peerHex: string): Promise<Buffer> {
  const jwk = { kty: "OKP", crv: "X25519", d: hex(privateHex).toString("base64url"), x: hex(publicHex).toString("base64url") };
  const own = await subtle.importKey("jwk", jwk, { name: "X25519" }, false, ["deriveBits"]);
  const peer = await subtle.importKey("raw", u8(hex(peerHex)), { name: "X25519" }, false, []);
  return Buffer.from(await subtle.deriveBits({ name: "X25519", public: peer }, own, 256));
}

test("vectors: keys and server id follow the spec (WebCrypto)", async () => {
  const secret = hex(vectors.secret);
  assert.equal((await hkdf(secret, Buffer.alloc(0), "aivi-preview/1 id", 8)).toString("hex"), vectors.serverId);
  // Both sides reach the same X25519 shared secret.
  assert.equal((await x25519(vectors.clientEphemeralPrivate, vectors.clientEphemeralPublic, vectors.serverEphemeralPublic)).toString("hex"), vectors.sharedSecret);
  assert.equal((await x25519(vectors.serverEphemeralPrivate, vectors.serverEphemeralPublic, vectors.clientEphemeralPublic)).toString("hex"), vectors.sharedSecret);
  const ikm = Buffer.concat([secret, hex(vectors.sharedSecret)]);
  const salt = Buffer.concat([hex(vectors.clientNonce), hex(vectors.serverNonce), hex(vectors.clientEphemeralPublic), hex(vectors.serverEphemeralPublic)]);
  const okm = await hkdf(ikm, salt, "aivi-preview/1 keys", 64);
  assert.equal(okm.subarray(0, 32).toString("hex"), vectors.keys.clientToServer);
  assert.equal(okm.subarray(32).toString("hex"), vectors.keys.serverToClient);
  assert.equal(Buffer.from(vectors.secretBase64url, "base64url").toString("hex"), vectors.secret);
});

test("vectors: every frame decrypts with WebCrypto to its plaintext", async () => {
  for (const f of vectors.frames) {
    const envelope = hex(f.envelope);
    assert.equal(envelope[0], 1);
    assert.equal(envelope.readBigUInt64BE(1), BigInt(f.counter));
    const iv = Buffer.alloc(12);
    iv.writeBigUInt64BE(BigInt(f.counter), 4);
    const key = await subtle.importKey("raw", u8(hex(f.direction === "c2s" ? vectors.keys.clientToServer : vectors.keys.serverToClient)), "AES-GCM", false, ["decrypt"]);
    const plain = await subtle.decrypt({ name: "AES-GCM", iv: u8(iv), additionalData: u8(envelope.subarray(0, 9)), tagLength: 128 }, key, u8(envelope.subarray(9)));
    assert.equal(Buffer.from(plain).toString("utf8"), f.plaintext);
  }
});

test("vectors: every rejection is rejected", () => {
  for (const r of vectors.rejections) {
    const key = hex(r.direction === "c2s" ? vectors.keys.clientToServer : vectors.keys.serverToClient);
    assert.throws(() => open(key, BigInt(r.expectedCounter), hex(r.envelope)), ProtocolError, r.name);
  }
});

test("vectors: the pairing URL parses back", () => {
  const p = parsePairingUrl(vectors.pairingUrl);
  assert.deepEqual({ host: p.host, port: p.port, name: p.name, version: p.version, secret: p.secret.toString("hex") },
    { host: "192.168.1.20", port: 51234, name: "Studio Mac", version: 1, secret: vectors.secret });
});

// Version 2. The keys are derived again with WebCrypto from
// the spec's description, from the exact texts of hello and challenge.
const v2 = vectors.v2;

test("v2 vectors: the messages carry the ML-KEM key and ciphertext, and the texts are the messages", () => {
  assert.deepEqual(JSON.parse(v2.helloText), v2.hello);
  assert.deepEqual(JSON.parse(v2.challengeText), v2.challenge);
  assert.equal(v2.hello.v, 2);
  assert.equal(v2.challenge.v, 2);
  // The same nonces and X25519 keys as version 1.
  assert.equal(v2.hello.nonce, vectors.hello.nonce);
  assert.equal(v2.hello.epk, vectors.hello.epk);
  assert.equal(v2.challenge.epk, vectors.challenge.epk);
  assert.equal(Buffer.from(v2.hello.kem, "base64url").toString("hex"), v2.mlkemPublic);
  assert.equal(Buffer.from(v2.challenge.ct, "base64url").toString("hex"), v2.mlkemCiphertext);
  assert.equal(hex(v2.mlkemPublic).length, KEM_KEY_BYTES);
  assert.equal(hex(v2.mlkemCiphertext).length, KEM_CIPHERTEXT_BYTES);
  assert.equal(hex(v2.mlkemSeed).length, 64);
  assert.equal(hex(v2.encapsulationRandomness).length, 32);
});

test("v2 vectors: keys follow the spec (WebCrypto)", async () => {
  const sha256 = async (text: string) => Buffer.from(await subtle.digest("SHA-256", new TextEncoder().encode(text)));
  const salt = Buffer.concat([await sha256(v2.helloText), await sha256(v2.challengeText)]);
  assert.equal(salt.toString("hex"), v2.transcriptSalt);
  const ikm = Buffer.concat([hex(vectors.secret), hex(v2.mlkemSharedSecret), hex(vectors.sharedSecret)]);
  const okm = await hkdf(ikm, salt, "aivi-preview/2 keys", 64);
  assert.equal(okm.subarray(0, 32).toString("hex"), v2.keys.clientToServer);
  assert.equal(okm.subarray(32).toString("hex"), v2.keys.serverToClient);
  // And protocol.ts agrees.
  const keys = sessionKeysV2(hex(vectors.secret), {
    hello: Buffer.from(v2.helloText), challenge: Buffer.from(v2.challengeText), mlkem: hex(v2.mlkemSharedSecret), x25519: hex(vectors.sharedSecret),
  });
  assert.equal(keys.clientToServer.toString("hex"), v2.keys.clientToServer);
});

test("v2 vectors: the ML-KEM key from the seed, and the ciphertext decapsulates to the shared secret (Node)", () => {
  const pair = mlKem768!.keyPair(hex(v2.mlkemSeed));
  assert.equal(pair.publicKey.toString("hex"), v2.mlkemPublic);
  assert.equal(pair.decapsulate(hex(v2.mlkemCiphertext)).toString("hex"), v2.mlkemSharedSecret);
});

test("v2 vectors: every frame decrypts with WebCrypto, every rejection is refused", async () => {
  assert.equal(v2.frames.length, 4);
  for (const f of v2.frames) {
    const envelope = hex(f.envelope);
    assert.equal(envelope[0], 1, "the envelope is the same in both versions");
    const iv = Buffer.alloc(12);
    iv.writeBigUInt64BE(BigInt(f.counter), 4);
    const key = await subtle.importKey("raw", u8(hex(f.direction === "c2s" ? v2.keys.clientToServer : v2.keys.serverToClient)), "AES-GCM", false, ["decrypt"]);
    const plain = await subtle.decrypt({ name: "AES-GCM", iv: u8(iv), additionalData: u8(envelope.subarray(0, 9)), tagLength: 128 }, key, u8(envelope.subarray(9)));
    assert.equal(Buffer.from(plain).toString("utf8"), f.plaintext);
  }
  assert.equal(v2.rejections.length, 6);
  for (const r of v2.rejections) assert.throws(() => open(hex(v2.keys.serverToClient), 0n, hex(r.envelope)), /authentication/, r.name);
  // The version 1 keys of the same handshake are not the version 2 keys.
  assert.notEqual(v2.keys.serverToClient, vectors.keys.serverToClient);
});

function transcript(): Transcript {
  const c = ephemeral(), sv = ephemeral();
  return { clientNonce: newNonce(), serverNonce: newNonce(), clientPublic: c.publicKey, serverPublic: sv.publicKey, shared: agree(c, sv.publicKey) };
}

function pair() {
  const keys = sessionKeys(newSecret(), transcript());
  return { server: new Channel(keys, "server"), client: new Channel(keys, "client") };
}

test("channel: messages round-trip both ways, counters advance", () => {
  const { server, client } = pair();
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(client.open(server.seal({ type: "draft", id: i })), { type: "draft", id: i });
    assert.deepEqual(server.open(client.seal({ type: "report", id: i })), { type: "report", id: i });
  }
  assert.equal(server.received, 3n);
});

test("channel: a replayed or reordered frame is rejected", () => {
  const { server, client } = pair();
  const first = client.seal({ type: "ready" });
  const second = client.seal({ type: "ping", n: 1 });
  assert.throws(() => server.open(second), /counter 1, expected 0/);
  server.open(first);
  assert.throws(() => server.open(first), /counter 0, expected 1/);
  assert.deepEqual(server.open(second), { type: "ping", n: 1 });
});

test("channel: any flipped bit is rejected", () => {
  const { server, client } = pair();
  const envelope = client.seal({ type: "report", id: 1, ok: true });
  for (let i = 9; i < envelope.length; i++) {
    const bad = Buffer.from(envelope);
    bad[i] ^= 0x80;
    assert.throws(() => open(Buffer.alloc(32), 0n, bad), ProtocolError);
    // The real key rejects it too, and the counter does not advance.
    assert.throws(() => server.open(bad), (e: ProtocolError) => e.closeCode === CLOSE.protocol);
  }
  assert.deepEqual(server.open(envelope), { type: "report", id: 1, ok: true });
});

test("channel: a different secret cannot read or write", () => {
  const t = transcript();
  const ours = new Channel(sessionKeys(newSecret(), t), "server");
  const theirs = new Channel(sessionKeys(newSecret(), t), "client");
  assert.throws(() => ours.open(theirs.seal({ type: "ready" })), /authentication/);
  assert.throws(() => theirs.open(ours.seal({ type: "draft" })), /authentication/);
});

test("channel: a frame cannot be reflected back to its sender", () => {
  const { server } = pair();
  assert.throws(() => server.open(server.seal({ type: "draft" })), /authentication/);
});

test("X25519: both sides agree; low-order and malformed public keys are refused", () => {
  const a = ephemeral(), b = ephemeral();
  assert.deepEqual(agree(a, b.publicKey), agree(b, a.publicKey));
  assert.notDeepEqual(agree(a, b.publicKey), agree(a, ephemeral().publicKey));
  // The all-zero point and the point of order 8 give an all-zero shared secret.
  const lowOrder = [Buffer.alloc(32), Buffer.from("e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800", "hex")];
  for (const p of lowOrder) assert.throws(() => agree(a, p), /bad ephemeral key/);
  assert.throws(() => agree(a, Buffer.alloc(31)), /bad ephemeral key/);
});

test("a substituted ephemeral key (man in the middle without the secret) breaks the key check", () => {
  // The attacker swaps the server's ephemeral key for its own in challenge. Without the
  // pairing secret it cannot derive either side's keys, and the two sides disagree.
  const secret = newSecret();
  const phone = ephemeral(), laptop = ephemeral(), attacker = ephemeral();
  const nonces = { clientNonce: newNonce(), serverNonce: newNonce() };
  const phoneView = sessionKeys(secret, { ...nonces, clientPublic: phone.publicKey, serverPublic: attacker.publicKey, shared: agree(phone, attacker.publicKey) });
  const laptopView = sessionKeys(secret, { ...nonces, clientPublic: attacker.publicKey, serverPublic: laptop.publicKey, shared: agree(laptop, attacker.publicKey) });
  const ready = new Channel(phoneView, "client").seal({ type: "ready" });
  assert.throws(() => new Channel(laptopView, "server").open(ready), /authentication/);
  // And the attacker's own guess, knowing every public value and its shared secrets but not the pairing secret:
  const guess = sessionKeys(newSecret(), { ...nonces, clientPublic: phone.publicKey, serverPublic: attacker.publicKey, shared: agree(attacker, phone.publicKey) });
  assert.throws(() => new Channel(guess, "server").open(ready), /authentication/);
});

test("seal is deterministic for a key and counter, different across counters", () => {
  const key = Buffer.alloc(32, 7);
  assert.deepEqual(seal(key, 5n, Buffer.from("x")), seal(key, 5n, Buffer.from("x")));
  assert.notDeepEqual(seal(key, 5n, Buffer.from("x")), seal(key, 6n, Buffer.from("x")));
});

test("pairing URL: round trip, IPv6, malformed secrets", () => {
  const secret = newSecret();
  const url = pairingUrl({ host: "fe80::1", port: 7, name: "A & B", secret });
  const p = parsePairingUrl(url);
  assert.equal(p.host, "fe80::1");
  assert.equal(p.name, "A & B");
  assert.deepEqual(p.secret, secret);
  assert.throws(() => parsePairingUrl(url.replace(/#.*/, "#short")), /secret/);
  assert.throws(() => parsePairingUrl(url.replace(/#.*/, "")), /secret/);
  assert.throws(() => parsePairingUrl("https://example.com/#x"), /aivi-preview/);
});

test("parsing: strict UTF-8, bounded nesting, canonical base64", () => {
  assert.throws(() => parseMessage(Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x7d])), /UTF-8/);
  assert.throws(() => parseMessage(`{"type":"report","report":${"[".repeat(65)}${"]".repeat(65)}}`), /nested/);
  assert.equal(parseMessage(`{"type":"x","s":"${"[".repeat(500)}"}`).type, "x"); // brackets inside strings do not count
  assert.equal(jsonDepth('{"a":"\\"[[[","b":[[1]]}'), 3);
  assert.equal(decodeBase64("iVBORw0KGgp="), undefined); // same bytes, but non-zero padding bits
  assert.deepEqual(decodeBase64("iVBORw0KGgo="), Buffer.from("89504e470d0a1a0a", "hex"));
  assert.equal(decodeBase64("iVBO Rw=="), undefined);
});

test("a draft's at: RFC 3339 with seconds and an offset", () => {
  for (const ok of ["2026-07-17T17:07:00+02:00", "2026-07-17T15:07:00Z", "2026-07-17T15:07:00.123Z", "2024-02-29T00:00:00-23:59", "0001-01-01T00:00:00Z"])
    assert.equal(isInstant(ok), true, ok);
  for (const bad of ["2026-07-17T17:07+02:00", "2026-07-17T17:07:00", "2026-07-17t17:07:00z", "2026-02-29T00:00:00Z", "2026-13-01T00:00:00Z",
    "2026-07-17T24:00:00Z", "2026-07-17T17:07:60Z", "2026-07-17T17:07:00+24:00", "0000-01-01T00:00:00Z", "2026-07-17 17:07:00Z", 17, null])
    assert.equal(isInstant(bad), false, String(bad));
});

test("--at: now, relative, with an offset, and local time", () => {
  const now = new Date("2026-07-17T15:07:00.000Z");
  assert.equal(parseAt("now", now), "2026-07-17T15:07:00.000Z");
  assert.equal(parseAt("+2h", now), "2026-07-17T17:07:00.000Z");
  assert.equal(parseAt("-30m", now), "2026-07-17T14:37:00.000Z");
  assert.equal(parseAt("+1h30m", now), "2026-07-17T16:37:00.000Z");
  assert.equal(parseAt("+1d", now), "2026-07-18T15:07:00.000Z");
  assert.equal(parseAt("-45s", now), "2026-07-17T15:06:15.000Z");
  assert.equal(parseAt("2026-07-17T17:07:00+02:00", now), "2026-07-17T15:07:00.000Z");
  assert.equal(parseAt("2026-07-17T17:07+02:00", now), "2026-07-17T15:07:00.000Z");
  assert.equal(parseAt("2026-07-17T15:07:00Z", now), "2026-07-17T15:07:00.000Z");
  assert.equal(parseAt("2026-07-17T17:07", now), new Date(2026, 6, 17, 17, 7).toISOString());
  assert.equal(parseAt("2026-07-17", now), new Date(2026, 6, 17).toISOString());
  for (const bad of ["", "soon", "+2", "2h", "+2x", "+-2h", "2026-02-30T10:00", "2026-07-17T25:00", "2026-07-17T17:07:00+25:00", "tomorrow"])
    assert.equal(parseAt(bad, now), undefined, bad);
});

test("--at -30m is a value, not an option", async () => {
  const { joinNegativeAt } = await import("../src/cli.ts");
  assert.deepEqual(joinNegativeAt(["card.json", "--at", "-30m", "--json"]), ["card.json", "--at=-30m", "--json"]);
  assert.deepEqual(joinNegativeAt(["--at", "+2h"]), ["--at", "+2h"]);
  assert.deepEqual(joinNegativeAt(["--at", "--json"]), ["--at", "--json"]);
  assert.deepEqual(joinNegativeAt(["--at"]), ["--at"]);
});
