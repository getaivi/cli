// The preview protocol, versions 1 and 2: key derivation, the encrypted
// envelope, message shapes and limits. This file and the Aivi app implement
// it; the test vectors in test/fixtures/spec/preview-vectors.json keep the
// two the same.
import {
  createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, decapsulate, diffieHellman, encapsulate, generateKeyPairSync,
  hkdfSync, randomBytes, type KeyObject,
} from "node:crypto";

/** The handshake every phone and laptop speak: X25519. */
export const PROTOCOL_VERSION = 1;
/** The handshake that adds ML-KEM-768 and binds the whole transcript. */
export const PQ_PROTOCOL_VERSION = 2;
/** The pairing code's format and the server id's: the same for both handshakes. */
export const PAIRING_VERSION = 1;
/** The sealed envelope's first byte: the same for both handshakes. */
export const ENVELOPE_VERSION = 1;
export const WS_PATH = "/aivi-preview";
export const URL_SCHEME = "aivi-preview";
export const BONJOUR_TYPE = "_aivi-preview._tcp";

export const SECRET_BYTES = 32;
export const NONCE_BYTES = 16;
export const KEY_BYTES = 32;
export const EPK_BYTES = 32; // X25519 public key
export const KEM_KEY_BYTES = 1184; // ML-KEM-768 encapsulation key (FIPS 203)
export const KEM_CIPHERTEXT_BYTES = 1088; // ML-KEM-768 ciphertext
export const KEM_SEED_BYTES = 64; // ML-KEM-768 private key seed, d || z
export const TAG_BYTES = 16;
export const HEADER_BYTES = 9; // version (1) + counter (8)
export const OVERHEAD_BYTES = HEADER_BYTES + 16; // header + GCM tag

export const LIMITS = {
  /** Any frame before the handshake completes (hello, challenge): a version 2 hello is about 1.7 KiB. */
  handshakeMessage: 2048,
  /** One encrypted message from the laptop to the phone. */
  serverMessage: 1024 * 1024,
  /** One encrypted message from the phone to the laptop. */
  clientMessage: 8 * 1024 * 1024,
  /** Images the phone sends for one draft, base64 decoded, all together. */
  imagesPerDraft: 24 * 1024 * 1024,
  /** Connections that have not finished the handshake yet. */
  pendingHandshakes: 4,
  /** Render entries in one draft. */
  renders: 64,
  /** TCP connections in total, from accept (the phone, handshakes, stray requests). */
  connections: 16,
  /** Unread output before the handshake (pongs, the challenge); past it the connection is dropped. */
  handshakeOutput: 64 * 1024,
  /** Unread output to the phone after the handshake. */
  serverOutput: 4 * 1024 * 1024,
} as const;

export const TIMING = {
  /** Each handshake step (connect to hello, challenge to ready). */
  handshakeMs: 5_000,
  /** The laptop pings this often while a phone is connected. */
  pingMs: 15_000,
  /** Either side closes when it has received nothing for this long. */
  deadMs: 45_000,
  /** Default wait for a draft's report. */
  draftMs: 15_000,
} as const;

/** WebSocket close codes. 1000 to 1015 keep their RFC 6455 meaning. */
export const CLOSE = {
  normal: 1000,
  tooLarge: 1009,
  protocol: 4400,
  wrongKey: 4401,
  timeout: 4408,
  replaced: 4409,
  unsupportedVersion: 4426,
} as const;

export class ProtocolError extends Error {
  readonly closeCode: number;
  constructor(closeCode: number, message: string) {
    super(message);
    this.closeCode = closeCode;
  }
}

const enc = new TextEncoder();

export function b64url(buf: Uint8Array): string {
  return Buffer.from(buf).toString("base64url");
}

/** Strict base64url without padding; returns undefined unless exactly `bytes` long. */
export function fromB64url(text: unknown, bytes: number): Buffer | undefined {
  if (typeof text !== "string" || !/^[A-Za-z0-9_-]+$/.test(text)) return undefined;
  const buf = Buffer.from(text, "base64url");
  return buf.length === bytes && b64url(buf) === text ? buf : undefined;
}

export function newSecret(): Buffer {
  return randomBytes(SECRET_BYTES);
}

export function newNonce(): Buffer {
  return randomBytes(NONCE_BYTES);
}

function hkdf(ikm: Uint8Array, salt: Uint8Array, info: string, length: number): Buffer {
  return Buffer.from(hkdfSync("sha256", ikm, salt, enc.encode(info), length));
}

/** The public pairing id: advertised over Bonjour and sent in hello. */
export function serverId(secret: Uint8Array): string {
  return hkdf(secret, new Uint8Array(0), `aivi-preview/${PAIRING_VERSION} id`, 8).toString("hex");
}

// Ephemeral X25519 (RFC 7748), one key pair per side per connection.

export interface Ephemeral { privateKey: KeyObject; publicKey: Buffer }

const PKCS8_X25519 = Buffer.from("302e020100300506032b656e04220420", "hex");

/** A fresh key pair, or the one for a fixed 32-byte private key (test vectors). */
export function ephemeral(privateRaw?: Uint8Array): Ephemeral {
  const privateKey = privateRaw
    ? createPrivateKey({ key: Buffer.concat([PKCS8_X25519, privateRaw]), format: "der", type: "pkcs8" })
    : generateKeyPairSync("x25519").privateKey;
  const jwk = createPublicKey(privateKey).export({ format: "jwk" });
  return { privateKey, publicKey: Buffer.from(jwk.x!, "base64url") };
}

/** X25519(own private, peer public). Rejects malformed keys and the all-zero result of low-order points. */
export function agree(own: Ephemeral, peerPublic: Uint8Array): Buffer {
  let shared: Buffer;
  try {
    const publicKey = createPublicKey({ key: { kty: "OKP", crv: "X25519", x: b64url(peerPublic) }, format: "jwk" });
    shared = diffieHellman({ privateKey: own.privateKey, publicKey });
  } catch {
    throw new ProtocolError(CLOSE.protocol, "bad ephemeral key");
  }
  if (shared.length !== 32 || shared.every((b) => b === 0)) throw new ProtocolError(CLOSE.protocol, "bad ephemeral key");
  return shared;
}

/** Everything both sides must agree on; the keys depend on all of it. */
export interface Transcript {
  clientNonce: Uint8Array;
  serverNonce: Uint8Array;
  clientPublic: Uint8Array;
  serverPublic: Uint8Array;
  /** X25519 shared secret of the two ephemeral keys. */
  shared: Uint8Array;
}

export interface SessionKeys { clientToServer: Buffer; serverToClient: Buffer }

/**
 * ikm  = pairing secret || X25519 shared secret
 * salt = client nonce || server nonce || client public key || server public key
 * The pairing secret authenticates (no keys without it); the ephemeral
 * shared secret gives forward secrecy (no keys from the pairing secret alone).
 */
export function sessionKeys(secret: Uint8Array, t: Transcript): SessionKeys {
  const ikm = Buffer.concat([secret, t.shared]);
  const salt = Buffer.concat([t.clientNonce, t.serverNonce, t.clientPublic, t.serverPublic]);
  return split(hkdf(ikm, salt, `aivi-preview/${PROTOCOL_VERSION} keys`, 2 * KEY_BYTES));
}

const split = (okm: Buffer): SessionKeys => ({ clientToServer: okm.subarray(0, KEY_BYTES), serverToClient: okm.subarray(KEY_BYTES) });

/** What the version 2 keys depend on. */
export interface TranscriptV2 {
  /** The `hello` and `challenge` text messages, byte for byte as sent and received. */
  hello: Uint8Array;
  challenge: Uint8Array;
  /** The ML-KEM-768 shared secret and the X25519 one. */
  mlkem: Uint8Array;
  x25519: Uint8Array;
}

/** SHA-256(hello) || SHA-256(challenge): the salt of the version 2 keys. */
export function transcriptSalt(hello: Uint8Array, challenge: Uint8Array): Buffer {
  return Buffer.concat([createHash("sha256").update(hello).digest(), createHash("sha256").update(challenge).digest()]);
}

/**
 * ikm  = pairing secret || ML-KEM-768 shared secret || X25519 shared secret
 * salt = SHA-256(hello) || SHA-256(challenge)
 * The two key exchanges are concatenated as TLS's X25519MLKEM768 does (ML-KEM
 * first): the keys stay safe while either holds. The salt binds every byte
 * of both handshake messages, so a man in the middle who changes, adds or
 * strips anything in them only makes the key check fail.
 */
export function sessionKeysV2(secret: Uint8Array, t: TranscriptV2): SessionKeys {
  const ikm = Buffer.concat([secret, t.mlkem, t.x25519]);
  return split(hkdf(ikm, transcriptSalt(t.hello, t.challenge), `aivi-preview/${PQ_PROTOCOL_VERSION} keys`, 2 * KEY_BYTES));
}

// ML-KEM-768 (FIPS 203) from Node's crypto, which needs OpenSSL 3.5 or
// later: every Node 26 from nodejs.org has it, a Node built against an
// older system OpenSSL doesn't. Keys go in and out as DER.

/** What the server needs of ML-KEM-768, and the phone's side for tests. */
export interface MlKem {
  /** Encapsulates to the phone's key. A key of the wrong size, or one that fails FIPS 203's modulus check, is a ProtocolError (4400). */
  encapsulate(publicKey: Uint8Array): { ciphertext: Buffer; shared: Buffer };
  /** A key pair: fresh, or from a 64-byte seed (d || z) for the test vectors. */
  keyPair(seed?: Uint8Array): MlKemKeyPair;
}

export interface MlKemKeyPair { publicKey: Buffer; decapsulate(ciphertext: Uint8Array): Buffer }

const SPKI_MLKEM768 = Buffer.from("308204b2300b0609608648016503040402038204a100", "hex");
const PKCS8_MLKEM768_SEED = Buffer.from("3054020100300b06096086480165030404020442" + "8040", "hex");

function nodeMlKem(): MlKem | undefined {
  try {
    generateKeyPairSync("ml-kem-768");
  } catch {
    return undefined; // a Node linked against an OpenSSL older than 3.5
  }
  const publicOf = (privateKey: KeyObject) => {
    const der = createPublicKey(privateKey).export({ format: "der", type: "spki" });
    return Buffer.from(der.subarray(der.length - KEM_KEY_BYTES));
  };
  return {
    encapsulate(publicKey) {
      let key: KeyObject;
      try {
        if (publicKey.length !== KEM_KEY_BYTES) throw new Error("size");
        key = createPublicKey({ key: Buffer.concat([SPKI_MLKEM768, publicKey]), format: "der", type: "spki" });
      } catch {
        throw new ProtocolError(CLOSE.protocol, "bad ML-KEM key");
      }
      const { sharedKey, ciphertext } = encapsulate(key);
      return { ciphertext: Buffer.from(ciphertext), shared: Buffer.from(sharedKey) };
    },
    keyPair(seed) {
      const privateKey = seed
        ? createPrivateKey({ key: Buffer.concat([PKCS8_MLKEM768_SEED, seed]), format: "der", type: "pkcs8" })
        : generateKeyPairSync("ml-kem-768").privateKey;
      return { publicKey: publicOf(privateKey), decapsulate: (ciphertext) => Buffer.from(decapsulate(privateKey, ciphertext)) };
    },
  };
}

/** ML-KEM-768 when this Node has it; undefined otherwise (the server then speaks version 1 only). */
export const mlKem768: MlKem | undefined = nodeMlKem();

function gcmNonce(counter: bigint): Buffer {
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64BE(counter, 4);
  return nonce;
}

function header(counter: bigint): Buffer {
  const h = Buffer.alloc(HEADER_BYTES);
  h[0] = ENVELOPE_VERSION;
  h.writeBigUInt64BE(counter, 1);
  return h;
}

/** Encrypts one message: version || counter || AES-256-GCM(ciphertext) || tag. */
export function seal(key: Uint8Array, counter: bigint, plaintext: Uint8Array): Buffer {
  const aad = header(counter);
  const cipher = createCipheriv("aes-256-gcm", key, gcmNonce(counter));
  cipher.setAAD(aad);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([aad, body, cipher.getAuthTag()]);
}

/** Decrypts one envelope that must carry `expected` as its counter. */
export function open(key: Uint8Array, expected: bigint, envelope: Uint8Array): Buffer {
  const buf = Buffer.from(envelope.buffer, envelope.byteOffset, envelope.byteLength);
  if (buf.length < HEADER_BYTES + TAG_BYTES) throw new ProtocolError(CLOSE.protocol, "envelope too short");
  if (buf[0] !== ENVELOPE_VERSION) throw new ProtocolError(CLOSE.protocol, "unknown envelope version");
  const counter = buf.readBigUInt64BE(1);
  if (counter !== expected) throw new ProtocolError(CLOSE.protocol, `counter ${counter}, expected ${expected} (replayed or reordered)`);
  const decipher = createDecipheriv("aes-256-gcm", key, gcmNonce(counter));
  decipher.setAAD(buf.subarray(0, HEADER_BYTES));
  decipher.setAuthTag(buf.subarray(buf.length - TAG_BYTES));
  try {
    return Buffer.concat([decipher.update(buf.subarray(HEADER_BYTES, buf.length - TAG_BYTES)), decipher.final()]);
  } catch {
    throw new ProtocolError(CLOSE.protocol, "message failed authentication");
  }
}

/** One direction-pair of an established session, with its two counters. */
export class Channel {
  private sendCounter = 0n;
  private recvCounter = 0n;
  private readonly sendKey: Buffer;
  private readonly recvKey: Buffer;

  constructor(keys: SessionKeys, role: "server" | "client") {
    this.sendKey = role === "server" ? keys.serverToClient : keys.clientToServer;
    this.recvKey = role === "server" ? keys.clientToServer : keys.serverToClient;
  }

  get received(): bigint { return this.recvCounter; }

  seal(message: object): Buffer {
    return this.sealBytes(enc.encode(JSON.stringify(message)));
  }

  /** Encrypts an already serialized message. Only call it for a message that will be sent: it uses up a counter. */
  sealBytes(plaintext: Uint8Array): Buffer {
    if (this.sendCounter >= 2n ** 32n) throw new ProtocolError(CLOSE.protocol, "counter exhausted");
    return seal(this.sendKey, this.sendCounter++, plaintext);
  }

  /** Decrypts and parses the next message; throws ProtocolError on anything wrong. */
  open(envelope: Uint8Array): Message {
    return parseMessage(this.openBytes(envelope));
  }

  /** Decrypts the next message, unparsed. */
  openBytes(envelope: Uint8Array): Uint8Array {
    const plain = open(this.recvKey, this.recvCounter, envelope);
    this.recvCounter++;
    return plain;
  }
}

export interface Message { type: string; [key: string]: unknown }

/** JSON nesting deeper than this is refused, so no later step (serializing, printing) can run out of stack. */
export const MAX_DEPTH = 64;

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

/** Parses one message: strict UTF-8, JSON, an object with a string type, nested at most MAX_DEPTH levels. */
export function parseMessage(input: string | Uint8Array): Message {
  let text: string;
  try { text = typeof input === "string" ? input : strictUtf8.decode(input); } catch { throw new ProtocolError(CLOSE.protocol, "message is not UTF-8"); }
  if (jsonDepth(text) > MAX_DEPTH) throw new ProtocolError(CLOSE.protocol, "message is nested too deeply");
  let msg: unknown;
  try { msg = JSON.parse(text); } catch { throw new ProtocolError(CLOSE.protocol, "message is not JSON"); }
  if (!msg || typeof msg !== "object" || Array.isArray(msg) || typeof (msg as Message).type !== "string")
    throw new ProtocolError(CLOSE.protocol, "message has no type");
  return msg as Message;
}

/** The deepest bracket nesting in JSON text, ignoring brackets inside strings. Linear, no recursion. */
export function jsonDepth(text: string): number {
  let depth = 0, max = 0, inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 0x5c) i++; // backslash: skip the escaped character
      else if (c === 0x22) inString = false;
    } else if (c === 0x22) inString = true;
    else if (c === 0x7b || c === 0x5b) { if (++depth > max) max = depth; }
    else if (c === 0x7d || c === 0x5d) depth--;
  }
  return max;
}

// Messages.

export interface RenderSpec { family: string; mode: string; image: boolean }

export interface DraftMessage {
  type: "draft";
  id: number;
  template: unknown;
  values: unknown;
  renders: RenderSpec[];
}

export interface ImageMessage {
  type: "image";
  id: number;
  family: string;
  mode: string;
  scale: number;
  format: "png";
  data: string;
  /** Optional: in a picture of the whole Dynamic Island, the camera's rectangle in points. */
  camera?: unknown;
  /** Optional, feature `camera_gap`: beside `camera`, the content's distance to it in points. */
  camera_gap?: unknown;
}

export interface ReportMessage {
  type: "report";
  id: number;
  ok: boolean;
  report: unknown;
  images: number;
}

export interface ErrorMessage {
  type: "error";
  id?: number;
  code: string;
  message: string;
}

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
export const isName = (s: unknown): s is string => typeof s === "string" && NAME.test(s);

/** A draft's `scenario`: a scenario's name, 1 to 64 scalars (as the template language allows), whole UTF-16. */
export const MAX_SCENARIO_NAME = 64;
export const isScenarioName = (s: unknown): s is string =>
  typeof s === "string" && !/\p{Surrogate}/u.test(s) && [...s].length >= 1 && [...s].length <= MAX_SCENARIO_NAME;

// A draft's `at`: the `date-time` of the template language,
// with seconds and an offset, uppercase, years 0001 to 9999.
const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-](\d{2}):(\d{2}))$/;

/** Whether `s` is a draft's `at`: an RFC 3339 date-time with seconds and an offset that names a real instant. */
export function isInstant(s: unknown): s is string {
  if (typeof s !== "string" || s.length > 64) return false;
  const m = INSTANT.exec(s);
  if (!m) return false;
  const [y, mo, d, h, mi, sec] = m.slice(1, 7).map(Number);
  if (y < 1 || mo < 1 || mo > 12 || h > 23 || mi > 59 || sec > 59) return false;
  if (m[9] !== undefined && (Number(m[9]) > 23 || Number(m[10]) > 59)) return false;
  const days = new Date(Date.UTC(2000, mo, 0)).getUTCDate(); // a leap year: February 29 is checked below
  if (d < 1 || d > days || (mo === 2 && d === 29 && !(y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0)))) return false;
  const t = Date.parse(s.replace(/(\.\d{3})\d+/, "$1"));
  return Number.isFinite(t) && new Date(t).getUTCFullYear() >= 1 && new Date(t).getUTCFullYear() <= 9999;
}

const RELATIVE = /^([+-])((?:\d{1,6}[dhms])+)$/;
const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };
const LOCAL = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?)?$/;

/**
 * `--at` as a draft's `at`: `now`; a time relative to `now` (`+2h`,
 * `-1h30m`, `+1d`; units d, h, m, s); or a date-time, with an offset or
 * `Z`, or without one for the computer's local time (`2026-07-17T17:07`,
 * `2026-07-17`). Undefined when the text is none of these.
 */
export function parseAt(text: string, now: Date = new Date()): string | undefined {
  const t = text.trim();
  let ms: number | undefined;
  if (t === "now") ms = now.getTime();
  const rel = RELATIVE.exec(t);
  if (rel) {
    let total = 0;
    for (const [, n, unit] of rel[2].matchAll(/(\d+)([dhms])/g)) total += Number(n) * UNIT_MS[unit];
    ms = now.getTime() + (rel[1] === "-" ? -total : total);
  }
  if (ms === undefined && /[Zz]$|[+-]\d{2}:\d{2}$/.test(t)) {
    // With an offset: seconds may be left out on the command line.
    const full = t.replace(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})([Zz]|[+-])/, "$1T$2:00$3").replace(/z$/, "Z");
    if (isInstant(full)) ms = Date.parse(full.replace(/(\.\d{3})\d+/, "$1"));
  }
  const local = ms === undefined ? LOCAL.exec(t) : null;
  if (local) {
    const [y, mo, d, h, mi, sec] = local.slice(1, 7).map((v) => Number(v ?? 0));
    const frac = local[7] ? Number(local[7].slice(0, 4)) * 1000 : 0;
    const date = new Date(y, mo - 1, d, h, mi, sec, Math.floor(frac));
    date.setFullYear(y); // years below 100 are not 19xx
    // A field out of range rolls over in Date: refuse it instead.
    if (date.getFullYear() === y && date.getMonth() === mo - 1 && date.getDate() === d && h <= 23 && mi <= 59 && sec <= 59) ms = date.getTime();
  }
  if (ms === undefined || !Number.isFinite(ms)) return undefined;
  const out = new Date(ms).toISOString();
  return isInstant(out) ? out : undefined;
}

export function isImage(m: Message): m is Message & ImageMessage {
  return m.type === "image" && Number.isSafeInteger(m.id) && isName(m.family) && isName(m.mode) &&
    typeof m.scale === "number" && Number.isFinite(m.scale) && m.scale > 0 && m.scale <= 4 && m.format === "png" && typeof m.data === "string";
}

export function isReport(m: Message): m is Message & ReportMessage {
  return m.type === "report" && Number.isSafeInteger(m.id) && typeof m.ok === "boolean" &&
    (m.images === undefined || (Number.isSafeInteger(m.images) && (m.images as number) >= 0));
}

export function isError(m: Message): m is Message & ErrorMessage {
  return m.type === "error" && typeof m.code === "string" && m.code.length <= 64 && typeof m.message === "string" &&
    m.message.length <= 1000 && (m.id === undefined || Number.isSafeInteger(m.id));
}

/** A ping counter: a non-negative safe integer. */
export const isCounter = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

/** Strict standard base64 (with padding); undefined when malformed. */
export function decodeBase64(text: string): Buffer | undefined {
  if (text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return undefined;
  const bytes = Buffer.from(text, "base64");
  // Canonical only: unused padding bits must be zero, so one PNG has one encoding.
  return bytes.toString("base64") === text ? bytes : undefined;
}

const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
export const isPng = (b: Buffer) => b.length > PNG_SIGNATURE.length && b.subarray(0, 8).equals(PNG_SIGNATURE);

// Pairing URL: aivi-preview://<host>:<port>?v=1&name=<name>#<secret>. `v` is the
// pairing code's format, which version 2 of the handshake keeps: an app
// refuses a code of a `v` it doesn't know, so it stays 1 for older apps.

export interface Pairing { host: string; port: number; name: string; secret: Buffer; version: number }

export function pairingUrl(p: Omit<Pairing, "version">): string {
  const host = p.host.includes(":") ? `[${p.host}]` : p.host;
  return `${URL_SCHEME}://${host}:${p.port}?v=${PAIRING_VERSION}&name=${encodeURIComponent(p.name)}#${b64url(p.secret)}`;
}

export function parsePairingUrl(text: string): Pairing {
  const url = new URL(text);
  if (url.protocol !== `${URL_SCHEME}:`) throw new Error("not an aivi-preview URL");
  const secret = fromB64url(url.hash.slice(1), SECRET_BYTES);
  if (!secret) throw new Error("the pairing secret is missing or malformed");
  const port = Number(url.port);
  if (!url.hostname || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("host or port is missing");
  return {
    host: url.hostname.replace(/^\[|\]$/g, ""),
    port,
    name: url.searchParams.get("name") ?? "",
    version: Number(url.searchParams.get("v") ?? "0"),
    secret,
  };
}
