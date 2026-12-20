// A phone for tests: Node's built-in WebSocket client speaking the preview
// protocol, with hooks to misbehave.
import { createHash, type KeyObject } from "node:crypto";
import {
  Channel, PQ_PROTOCOL_VERSION, PROTOCOL_VERSION, WS_PATH, b64url, fromB64url, KEM_CIPHERTEXT_BYTES, NONCE_BYTES, EPK_BYTES, agree, ephemeral, mlKem768, newNonce, serverId,
  sessionKeys, sessionKeysV2, parseMessage, type Message, type MlKemKeyPair,
} from "../src/protocol.ts";

export interface Draft {
  type: "draft"; id: number; template: unknown; values: unknown; renders: { family: string; mode: string; image: boolean }[];
  samples?: Record<string, { sha256: string; bytes: number }>;
  locale?: string; hour_cycle?: string;
  session?: { name: string; template?: string; seq?: number; base?: boolean; show?: boolean };
}

export interface PhoneOptions {
  port: number;
  secret: Buffer;
  /** What ready says about the device. */
  device?: Record<string, unknown>;
  /** Override what hello carries. */
  hello?: Record<string, unknown>;
  /** Speak version 2 (ML-KEM-768 with X25519), as Aivi on iOS 26 and later does; version 1 otherwise, as on iOS 18. */
  pq?: boolean;
  /**
   * A man in the middle: changes `hello` after the phone sent it and the
   * `challenge` before the phone reads it. The phone's transcript keeps
   * what it sent and what it got, the laptop's what it got and what it sent.
   */
  tamper?: { hello?: (text: string) => string; challenge?: (text: string, hello: string) => string };
  /** Extra fields for ready (`templates`, say). */
  ready?: Record<string, unknown>;
  /** Handles template_save, template_release and template_cancel. */
  onTemplate?: (message: Message, phone: FakePhone) => void | Promise<void>;
  /** Answer each draft; the default reports ok with one image per requested image. */
  answer?: (draft: Draft, phone: FakePhone) => void | Promise<void>;
  /**
   * Sample pictures: how long to wait before acking
   * each chunk (default at once), and whether to corrupt what is acked.
   */
  ackDelayMs?: number;
  corruptSamples?: boolean;
  /** Ask for a draft's pictures even when held (to exercise the second ask). */
  alwaysNeedSamples?: boolean;
  /** Answers each eval; without it an eval goes unanswered, as an older app ignores it. */
  onEval?: (message: Message, phone: FakePhone) => void | Promise<void>;
  /** Develop sessions: the list, and a `cancel`. */
  onSessions?: (message: Message, phone: FakePhone) => void;
  onCancel?: (message: Message, phone: FakePhone) => void;
}

export class FakePhone {
  ws!: WebSocket;
  channel?: Channel;
  welcome?: Message;
  received: Message[] = [];
  /** The text of each sealed message received, as sent (key order included). */
  texts: string[] = [];
  /** The phone's ephemeral private key of the last connection (tests only: shows what forward secrecy protects). */
  ephemeralPrivate?: KeyObject;
  /** The phone's ML-KEM-768 key pair of the last version 2 connection (tests only, as `ephemeralPrivate`). */
  kemPair?: MlKemKeyPair;
  /** The handshake version of the last connection's challenge, once it arrived. */
  protocol?: number;
  /** Every WebSocket message in both directions, as an eavesdropper would record them. */
  wire: { from: "client" | "server"; data: string | Buffer }[] = [];
  closed?: { code: number; reason: string };
  /** Sample pictures received on this connection, by SHA-256, whole and checked. */
  samples = new Map<string, Buffer>();
  /** Chunks being received, by SHA-256. */
  private partial = new Map<string, Buffer[]>();
  /** The most `sample` messages ever received without being acked yet. */
  maxUnacked = 0;
  private unacked = 0;
  private readonly options: PhoneOptions;
  private closeWaiters: (() => void)[] = [];

  constructor(options: PhoneOptions) { this.options = options; }

  /** Connects and runs the handshake; resolves after welcome, rejects if the server closes first. */
  connect(): Promise<void> {
    const { port, secret, pq, tamper } = this.options;
    const clientNonce = newNonce();
    const own = ephemeral();
    const kem = pq ? mlKem768!.keyPair() : undefined;
    this.kemPair = kem;
    const hello = JSON.stringify({
      type: "hello", v: kem ? PQ_PROTOCOL_VERSION : PROTOCOL_VERSION, id: serverId(secret), nonce: b64url(clientNonce), epk: b64url(own.publicKey),
      ...(kem ? { kem: b64url(kem.publicKey) } : {}), ...this.options.hello,
    });
    this.ws = new WebSocket(`ws://127.0.0.1:${port}${WS_PATH}`);
    this.ws.binaryType = "arraybuffer";
    return new Promise((resolve, reject) => {
      this.ws.onopen = () => this.sendRaw(hello, tamper?.hello?.(hello));
      this.ws.onclose = (e) => {
        this.closed = { code: e.code, reason: e.reason };
        this.closeWaiters.splice(0).forEach((w) => w());
        reject(new Error(`closed ${e.code} ${e.reason}`));
      };
      this.ws.onmessage = (e) => {
        this.wire.push({ from: "server", data: typeof e.data === "string" ? e.data : Buffer.from(e.data as ArrayBuffer) });
        if (typeof e.data === "string") {
          const text = tamper?.challenge ? tamper.challenge(e.data, hello) : e.data;
          const msg = JSON.parse(text) as Message;
          if (msg.type !== "challenge") return;
          this.protocol = msg.v as number;
          // A phone that offered version 2 takes nothing less: a version 1 answer means
          // someone stripped its ML-KEM key on the way.
          if (msg.v !== (kem ? PQ_PROTOCOL_VERSION : PROTOCOL_VERSION)) return this.ws.close(4400, "unexpected challenge version");
          const serverNonce = fromB64url(msg.nonce, NONCE_BYTES)!;
          const serverPublic = fromB64url(msg.epk, EPK_BYTES)!;
          const shared = agree(own, serverPublic);
          if (kem) {
            const ct = fromB64url(msg.ct, KEM_CIPHERTEXT_BYTES);
            if (!ct) return this.ws.close(4400, "bad ML-KEM ciphertext");
            const transcript = { hello: Buffer.from(hello), challenge: Buffer.from(text), mlkem: kem.decapsulate(ct), x25519: shared };
            this.channel = new Channel(sessionKeysV2(secret, transcript), "client");
          } else this.channel = new Channel(sessionKeys(secret, { clientNonce, serverNonce, clientPublic: own.publicKey, serverPublic, shared }), "client");
          this.ephemeralPrivate = own.privateKey;
          this.send({ type: "ready", device: this.options.device ?? { name: "Test iPhone", model: "iPhone13,3" }, app: { version: "2.5.0", build: "1" }, spec: [1], ...this.options.ready });
          return;
        }
        const bytes = this.channel!.openBytes(new Uint8Array(e.data as ArrayBuffer));
        this.texts.push(new TextDecoder().decode(bytes));
        const msg = parseMessage(bytes);
        this.received.push(msg);
        if (msg.type === "welcome") { this.welcome = msg; resolve(); }
        else if (msg.type === "ping") this.send({ type: "pong", n: msg.n });
        else if (msg.type === "sample") this.takeSample(msg);
        else if (msg.type === "draft") {
          const draft = msg as unknown as Draft;
          if (this.lacking(draft.samples).length) this.send({ type: "samples_needed", id: draft.id, sha256: this.lacking(draft.samples) });
          else void (this.options.answer ?? defaultAnswer)(draft, this);
        }
        else if (msg.type.startsWith("template_")) void this.options.onTemplate?.(msg, this);
        else if (msg.type === "eval") void this.options.onEval?.(msg, this);
        else if (msg.type === "sessions") this.options.onSessions?.(msg, this);
        else if (msg.type === "cancel") this.options.onCancel?.(msg, this);
      };
    });
  }

  /** The hashes of `samples` this phone doesn't hold (all of them with `alwaysNeedSamples`). */
  lacking(samples: Record<string, { sha256: string }> | undefined): string[] {
    const hashes = [...new Set(Object.values(samples ?? {}).map((s) => s.sha256))];
    return this.options.alwaysNeedSamples ? hashes : hashes.filter((h) => !this.samples.has(h));
  }

  private takeSample(msg: Message): void {
    this.unacked++;
    this.maxUnacked = Math.max(this.maxUnacked, this.unacked);
    const sha256 = msg.sha256 as string;
    // As Aivi does: a held picture acks its whole size; offset 0 starts it over.
    if (this.samples.has(sha256)) {
      this.unacked--;
      return this.send({ type: "sample_ack", sha256, next: msg.total });
    }
    const parts = msg.offset === 0 ? [] : this.partial.get(sha256) ?? [];
    parts.push(Buffer.from(msg.data as string, "base64"));
    this.partial.set(sha256, parts);
    const have = parts.reduce((n, p) => n + p.length, 0);
    const ack = () => {
      this.unacked--;
      if (have < (msg.total as number)) return this.send({ type: "sample_ack", sha256, next: have });
      this.partial.delete(sha256);
      const whole = Buffer.concat(parts);
      if (this.options.corruptSamples || createHash("sha256").update(whole).digest("hex") !== sha256)
        return this.send({ type: "sample_ack", sha256, next: 0, error: "sha256_mismatch" });
      this.samples.set(sha256, whole);
      this.send({ type: "sample_ack", sha256, next: have });
    };
    if (this.options.ackDelayMs) setTimeout(ack, this.options.ackDelayMs);
    else ack();
  }

  send(message: object): void { this.sendRaw(this.channel!.seal(message)); }
  /** Sends `data`, or `onWire` in its place when a man in the middle changed it. */
  sendRaw(data: Uint8Array | string, onWire: Uint8Array | string = data): void {
    this.wire.push({ from: "client", data: typeof onWire === "string" ? onWire : Buffer.from(onWire) });
    this.ws.send(onWire);
  }

  waitClosed(): Promise<{ code: number; reason: string }> {
    if (this.closed) return Promise.resolve(this.closed);
    return new Promise((resolve) => this.closeWaiters.push(() => resolve(this.closed!)));
  }

  close(): void { this.ws.close(); }
}

export const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4f40000000049454e44ae426082", "hex");

/**
 * Where the camera is in a picture of the whole Dynamic Island, as Aivi says
 * it: the expanded pill holds it in the middle of its
 * top edge, the compact pill between its sides (here 44.33 wide each), the
 * attached pill of two activities at its right end. Undefined for any other
 * family.
 */
export function islandCamera(family: string): { x: number; y: number; width: number; height: number } | undefined {
  const x = { island_expanded: 139.67, island_compact: 44.33, island_compact_limited: 62 }[family];
  return x === undefined ? undefined : { x, y: 0, width: 94.67, height: 36.67 };
}

export function defaultAnswer(draft: Draft, phone: FakePhone): void {
  const images = draft.renders.filter((r) => r.image);
  for (const r of images) {
    const camera = islandCamera(r.family);
    phone.send({ type: "image", id: draft.id, family: r.family, mode: r.mode, scale: 3, format: "png", data: PNG.toString("base64"), ...(camera ? { camera } : {}) });
  }
  phone.send({ type: "report", id: draft.id, ok: true, report: { echo: draft.template, warnings: [] }, images: images.length });
}

/**
 * An eval answered as the app answers it, without evaluating: each
 * expression's length as a number, `boom` an unknown name, and the
 * environment it was asked for echoed in `system`.
 */
export function evalAnswer(message: Message, phone: FakePhone): void {
  const expressions = message.expressions as string[];
  const results = expressions.map((e) => e === "boom"
    ? { error: { code: "expr.unknown_name", message: "unknown name 'boom'", offset: 0, suggestion: "room" }, steps: 0 }
    : { value: e.length, type: "number", steps: 1 });
  const family = typeof message.family === "string" ? message.family : null;
  const regions = ["lock_screen", "small", "compact_leading", "compact_trailing", "minimal", "expanded_leading", "expanded_trailing", "expanded_center", "expanded_bottom"];
  const region = family && regions.some((r) => family.startsWith(r)) ? family.replace(/_limited$/, "") : null;
  const system = {
    now: message.at ?? "2026-11-15T10:30:00Z", family: region ? null : family, region, limited: !!family?.endsWith("_limited"),
    mode: "full_color", name: "Preview", stale: false,
    env: { dark: message.mode === "dark", locale: message.locale ?? "en-US", hour_cycle: message.hour_cycle ?? "h23", width: 158, height: 158 },
  };
  const errors = message.template ? [{ code: "input.type", path: "/values/count", message: "count is a number" }] : [];
  phone.send({ type: "eval_result", id: message.id, results, system, report: { errors, warnings: [] } });
}
