// Builds test/fixtures/spec/preview-vectors.json: fixed secret, fixed
// nonces, expected keys and envelopes. Run `npm run vectors` after a
// deliberate protocol change; the tests fail when the file and this
// script disagree.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PQ_PROTOCOL_VERSION, agree, b64url, ephemeral, mlKem768, pairingUrl, seal, serverId, sessionKeys, sessionKeysV2, transcriptSalt, type SessionKeys, type TranscriptV2 } from "../src/protocol.ts";
import { MLKEM_VECTOR } from "./mlkem-vector.ts";

/** The template of the `eval` and locale vectors: a valid template, with an input and a root let. */
const TEMPLATE = '{"$schema":"https://docs.getaivi.app/schema/custom-template/v1.json","inputs":{"type":"object","properties":{"temp":{"type":"number"}}},"scenarios":{"Warm":{"values":{"temp":21.5}}},"families":["system_small"],"a11y_label":"Temperature","let":{"reading":"=format(temp)"},"body":{"type":"text","text":"{reading}"}}';

const range = (from: number, n: number) => Buffer.from(Array.from({ length: n }, (_, i) => from + i));

export const VECTORS_PATH = fileURLToPath(new URL("../test/fixtures/spec/preview-vectors.json", import.meta.url));

export function buildVectors() {
  const secret = range(0x00, 32);
  const clientNonce = range(0xa0, 16);
  const serverNonce = range(0xb0, 16);
  // The X25519 key pairs of RFC 7748, section 6.1: Alice is the phone, Bob the laptop.
  const client = ephemeral(Buffer.from("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a", "hex"));
  const server = ephemeral(Buffer.from("5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb", "hex"));
  const shared = agree(client, server.publicKey);
  const transcript = { clientNonce, serverNonce, clientPublic: client.publicKey, serverPublic: server.publicKey, shared };
  const keys = sessionKeys(secret, transcript);
  const otherKeys = sessionKeys(range(0x01, 32), transcript);

  const plain = {
    ready: '{"type":"ready","device":{"name":"Test iPhone","model":"iPhone13,3"},"app":{"version":"2.5.0","build":"1"},"spec":[1]}',
    welcome: '{"type":"welcome","server":{"name":"laptop","version":"0.1.0"},"limits":{"message":8388608,"imagesPerDraft":25165824},"ping":{"intervalMs":15000,"deadMs":45000}}',
    draft: '{"type":"draft","id":1,"template":{"body":{"text":"$title"}},"values":{"title":"Héllo ☀"},"renders":[{"family":"systemSmall","mode":"light","image":true}]}',
    report: '{"type":"report","id":1,"ok":true,"report":{"warnings":[]},"images":0}',
    // Optional fields added within version 1: a scenario's name on a draft, notes in a report.
    scenarioDraft: '{"type":"draft","id":2,"template":{"body":{"text":"$title"}},"values":{"title":"Gate change"},"renders":[{"family":"lock_screen","mode":"light","image":false}],"at":"2026-12-05T09:30:00+01:00","scenario":"Gate change"}',
    notesReport: '{"type":"report","id":2,"ok":true,"report":{"errors":[],"warnings":[],"notes":[{"code":"render.lock_screen_light","path":"/activity/regions/lock_screen","message":"iOS 26 and later draw the Lock Screen banner dark in both appearances; this light picture is what iOS 18 shows","family":"lock_screen","mode":"light"}]},"images":0}',
    // `eval` and its `eval_result`, as the app answers it (the zone is the phone's).
    eval: `{"type":"eval","id":3,"expressions":["round(2.5)","temp * 2","tmep"],"template":${TEMPLATE},"values":{"temp":21.5},"family":"system_small","mode":"dark","at":"2026-12-05T09:30:00+01:00","locale":"de-DE","hour_cycle":"h23"}`,
    evalResult: '{"type":"eval_result","id":3,"results":[{"value":3,"type":"number","steps":2},{"value":43,"type":"number","steps":3},{"error":{"code":"expr.unknown_name","message":"unknown name \'tmep\'","offset":0,"suggestion":"temp"},"steps":0}],"system":{"now":"2026-12-05T08:30:00Z","family":"system_small","region":null,"limited":false,"mode":"full_color","name":"Preview","stale":false,"env":{"width":158,"height":158,"dark":true,"dim":false,"locale":"de-DE","hour_cycle":"h23","time_zone":"Europe/Stockholm","platform":"ios","interactive":true},"updated_at":null,"stale_after":null},"report":{"errors":[],"warnings":[]}}',
    // A draft in another locale and hour cycle (feature `locale`), and a report with the root lets.
    localeDraft: `{"type":"draft","id":4,"template":${TEMPLATE},"values":{"temp":21.5},"renders":[{"family":"system_small","mode":"light","image":false}],"locale":"de-DE","hour_cycle":"h12"}`,
    letsReport: '{"type":"report","id":4,"ok":true,"report":{"errors":[],"warnings":[],"renders":[{"family":"system_small","mode":"light","outcome":"body","views":1,"lets":[{"name":"reading","value":"21,5","type":"string","steps":3}]}]},"images":0}',
    // Develop sessions (features `sessions` and `cancel`): the list after `welcome`,
    // the session the phone shows, a draft that changes a session's content and one drawn offscreen, a cancel.
    sessions: '{"type":"sessions","run":"6c1f0e3a9b2d4f70","sessions":[{"name":"pixel-pet","template":"Pixel Pet","seq":3,"changed":"2026-12-09T10:30:00.000Z","watching":true},{"name":"sauna-heat","template":"Sauna Heat-up","seq":1,"changed":"2026-12-09T10:29:00.000Z","watching":false}]}',
    sessionShown: '{"type":"session_shown","session":"pixel-pet","seq":2}',
    sessionDraft: `{"type":"draft","id":5,"template":${TEMPLATE},"values":{"temp":21.5},"renders":[],"session":{"name":"pixel-pet","template":"Pixel Pet","seq":3,"base":true}}`,
    sessionReport: '{"type":"report","id":5,"ok":true,"report":{"errors":[],"warnings":[]},"images":0}',
    offscreenDraft: `{"type":"draft","id":6,"template":${TEMPLATE},"values":{"temp":30},"renders":[{"family":"system_small","mode":"dark","image":false}],"scenario":"Warm","session":{"name":"sauna-heat","template":"Sauna Heat-up"}}`,
    cancel: '{"type":"cancel","id":6}',
    // `interactive: false` (feature `interactive`): a draft and an eval drawn as a host
    // that can't send a press, and a report giving each render's `interactive`.
    interactiveDraft: `{"type":"draft","id":7,"template":${TEMPLATE},"values":{"temp":21.5},"renders":[{"family":"system_small","mode":"light","image":false}],"interactive":false}`,
    interactiveReport: '{"type":"report","id":7,"ok":true,"report":{"errors":[],"warnings":[],"renders":[{"family":"system_small","mode":"light","outcome":"body","views":1,"interactive":false}]},"images":0}',
    interactiveEval: '{"type":"eval","id":8,"expressions":["$env.interactive"],"family":"system_small","interactive":false}',
  };
  const frame = (direction: "c2s" | "s2c", counter: number, plaintext: string) => {
    const key = direction === "c2s" ? keys.clientToServer : keys.serverToClient;
    return { direction, counter, plaintext, envelope: seal(key, BigInt(counter), Buffer.from(plaintext, "utf8")).toString("hex") };
  };
  const frames = [
    frame("c2s", 0, plain.ready), frame("s2c", 0, plain.welcome), frame("s2c", 1, plain.draft), frame("c2s", 1, plain.report),
    // Counters past one byte and at the last value a sender may use: byte order and nonce layout.
    frame("c2s", 255, '{"type":"ping","n":255}'), frame("s2c", 256, '{"type":"pong","n":256}'),
    frame("s2c", 2 ** 32 - 1, '{"type":"ping","n":4294967295}'),
    frame("s2c", 2, plain.scenarioDraft), frame("c2s", 2, plain.notesReport),
    frame("s2c", 3, plain.eval), frame("c2s", 3, plain.evalResult), frame("s2c", 4, plain.localeDraft), frame("c2s", 4, plain.letsReport),
    frame("s2c", 5, plain.sessions), frame("c2s", 5, plain.sessionShown), frame("s2c", 6, plain.sessionDraft), frame("c2s", 6, plain.sessionReport),
    frame("s2c", 7, plain.offscreenDraft), frame("s2c", 8, plain.cancel),
    frame("s2c", 9, plain.interactiveDraft), frame("c2s", 7, plain.interactiveReport), frame("s2c", 10, plain.interactiveEval),
  ];

  const v2 = buildV2({ secret, clientNonce, serverNonce, client: client.publicKey, server: server.publicKey, x25519: shared, plain });

  const report = Buffer.from(frames[3].envelope, "hex");
  const flipped = Buffer.from(report);
  flipped[20] ^= 0x01;
  const relabelled = Buffer.from(frames[0].envelope, "hex");
  relabelled.writeBigUInt64BE(1n, 1); // claims counter 1, but the tag covers counter 0

  return {
    description: "Test vectors for the Aivi preview protocol, version 1, and in `v2` version 2. All byte strings are lowercase hex unless named otherwise.",
    version: 1,
    secret: secret.toString("hex"),
    secretBase64url: b64url(secret),
    serverId: serverId(secret),
    pairingUrl: pairingUrl({ host: "192.168.1.20", port: 51234, name: "Studio Mac", secret }),
    clientNonce: clientNonce.toString("hex"),
    clientNonceBase64url: b64url(clientNonce),
    serverNonce: serverNonce.toString("hex"),
    serverNonceBase64url: b64url(serverNonce),
    clientEphemeralPrivate: "77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a",
    clientEphemeralPublic: client.publicKey.toString("hex"),
    clientEphemeralPublicBase64url: b64url(client.publicKey),
    serverEphemeralPrivate: "5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb",
    serverEphemeralPublic: server.publicKey.toString("hex"),
    serverEphemeralPublicBase64url: b64url(server.publicKey),
    sharedSecret: shared.toString("hex"),
    hello: { type: "hello", v: 1, id: serverId(secret), nonce: b64url(clientNonce), epk: b64url(client.publicKey) },
    challenge: { type: "challenge", v: 1, nonce: b64url(serverNonce), epk: b64url(server.publicKey) },
    keys: { clientToServer: keys.clientToServer.toString("hex"), serverToClient: keys.serverToClient.toString("hex") },
    frames,
    rejections: [
      { name: "tampered ciphertext", direction: "c2s", expectedCounter: 1, envelope: flipped.toString("hex"), reason: "authentication" },
      { name: "replayed frame", direction: "c2s", expectedCounter: 1, envelope: frames[0].envelope, reason: "counter" },
      { name: "counter in the header changed", direction: "c2s", expectedCounter: 1, envelope: relabelled.toString("hex"), reason: "authentication" },
      { name: "wrong direction key (reflected frame)", direction: "s2c", expectedCounter: 0, envelope: frames[0].envelope, reason: "authentication" },
      {
        name: "sealed with a different pairing secret (0x01..0x20), same transcript", direction: "s2c", expectedCounter: 0,
        envelope: seal(otherKeys.serverToClient, 0n, Buffer.from(plain.welcome, "utf8")).toString("hex"), reason: "authentication",
      },
      {
        name: "keys from the pairing secret without the X25519 shared secret (all zero)", direction: "s2c", expectedCounter: 0,
        envelope: seal(sessionKeys(secret, { ...transcript, shared: Buffer.alloc(32) }).serverToClient, 0n, Buffer.from(plain.welcome, "utf8")).toString("hex"), reason: "authentication",
      },
      { name: "unknown envelope version", direction: "c2s", expectedCounter: 0, envelope: "02" + frames[0].envelope.slice(2), reason: "version" },
      { name: "too short", direction: "c2s", expectedCounter: 0, envelope: frames[0].envelope.slice(0, 48), reason: "length" },
    ],
    v2,
  };
}

/**
 * Version 2: the same secret, nonces and X25519 key pairs,
 * with the phone's ML-KEM-768 key from a fixed seed and the laptop's
 * encapsulation from fixed randomness. `helloText` and `challengeText` are
 * the exact messages: the keys hash them byte for byte.
 */
function buildV2(base: {
  secret: Buffer; clientNonce: Buffer; serverNonce: Buffer; client: Buffer; server: Buffer; x25519: Buffer;
  plain: { ready: string; welcome: string; draft: string; report: string };
}) {
  const hex = (s: string) => Buffer.from(s, "hex");
  const kem = { seed: hex(MLKEM_VECTOR.seed), publicKey: hex(MLKEM_VECTOR.publicKey), ciphertext: hex(MLKEM_VECTOR.ciphertext), shared: hex(MLKEM_VECTOR.shared) };
  // Where this Node has ML-KEM, the constants are checked against it.
  if (mlKem768) {
    const pair = mlKem768.keyPair(kem.seed);
    if (!pair.publicKey.equals(kem.publicKey)) throw new Error("ML-KEM public key from the seed differs from MLKEM_VECTOR");
    if (!pair.decapsulate(kem.ciphertext).equals(kem.shared)) throw new Error("ML-KEM decapsulation differs from MLKEM_VECTOR");
  }
  const { secret, plain } = base;
  const id = serverId(secret);
  const hello = { type: "hello", v: PQ_PROTOCOL_VERSION, id, nonce: b64url(base.clientNonce), epk: b64url(base.client), kem: b64url(kem.publicKey) };
  const challenge = { type: "challenge", v: PQ_PROTOCOL_VERSION, nonce: b64url(base.serverNonce), epk: b64url(base.server), ct: b64url(kem.ciphertext) };
  const helloText = JSON.stringify(hello);
  const challengeText = JSON.stringify(challenge);
  const transcript: TranscriptV2 = { hello: Buffer.from(helloText), challenge: Buffer.from(challengeText), mlkem: kem.shared, x25519: base.x25519 };
  const keys = sessionKeysV2(secret, transcript);
  const frame = (direction: "c2s" | "s2c", counter: number, plaintext: string) => {
    const key = direction === "c2s" ? keys.clientToServer : keys.serverToClient;
    return { direction, counter, plaintext, envelope: seal(key, BigInt(counter), Buffer.from(plaintext, "utf8")).toString("hex") };
  };
  // A welcome sealed with keys that differ in one input: each MUST be refused.
  const welcomeWith = (name: string, other: SessionKeys) => ({
    name, direction: "s2c", expectedCounter: 0, envelope: seal(other.serverToClient, 0n, Buffer.from(plain.welcome, "utf8")).toString("hex"), reason: "authentication",
  });
  const { kem: _stripped, ...strippedHello } = { ...hello, v: 1 };
  return {
    mlkemSeed: kem.seed.toString("hex"),
    mlkemPublic: kem.publicKey.toString("hex"),
    encapsulationRandomness: MLKEM_VECTOR.randomness,
    mlkemCiphertext: kem.ciphertext.toString("hex"),
    mlkemSharedSecret: kem.shared.toString("hex"),
    hello,
    challenge,
    helloText,
    challengeText,
    transcriptSalt: transcriptSalt(transcript.hello, transcript.challenge).toString("hex"),
    keys: { clientToServer: keys.clientToServer.toString("hex"), serverToClient: keys.serverToClient.toString("hex") },
    frames: [frame("c2s", 0, plain.ready), frame("s2c", 0, plain.welcome), frame("s2c", 1, plain.draft), frame("c2s", 1, plain.report)],
    rejections: [
      // A man in the middle who strips `kem` gets a version 1 handshake out of the laptop: the version 1 keys of these messages.
      welcomeWith("version 1 keys from the same nonces and X25519 keys (a downgraded handshake)", sessionKeys(secret, {
        clientNonce: base.clientNonce, serverNonce: base.serverNonce, clientPublic: base.client, serverPublic: base.server, shared: base.x25519,
      })),
      welcomeWith("keys from the hello without kem (stripped in transit)", sessionKeysV2(secret, { ...transcript, hello: Buffer.from(JSON.stringify(strippedHello)) })),
      welcomeWith("keys from the challenge with a space added (any change to its bytes)", sessionKeysV2(secret, { ...transcript, challenge: Buffer.from(challengeText.replace(",", ", ")) })),
      welcomeWith("keys without the ML-KEM shared secret (all zero)", sessionKeysV2(secret, { ...transcript, mlkem: Buffer.alloc(32) })),
      welcomeWith("keys without the X25519 shared secret (all zero)", sessionKeysV2(secret, { ...transcript, x25519: Buffer.alloc(32) })),
      welcomeWith("keys with a different pairing secret (0x01..0x20)", sessionKeysV2(Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)), transcript)),
    ],
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(VECTORS_PATH, JSON.stringify(buildVectors(), null, 2) + "\n");
  console.log(`wrote ${VECTORS_PATH}`);
}
