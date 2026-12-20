// The server side of RFC 6455 WebSockets, enough for one preview phone:
// the upgrade handshake, text and binary messages (fragmented or not),
// ping, pong and close. No extensions.
//
// Bounds, so a peer cannot make this side hold unbounded memory:
// - each message (all fragments together) is checked against `maxMessage`
//   from the frame header, before the payload is buffered;
// - a frame's payload is copied into one buffer of its declared size as
//   TCP chunks arrive, so tiny chunks never pile up as separate objects;
// - at most MAX_FRAGMENTS non-empty fragments per message, empty ones are
//   not kept;
// - output that the peer does not read (including pongs) is capped at
//   `maxOutput` bytes; past that the connection is dropped.
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
export const MAX_FRAGMENTS = 64;
const MAX_CLOSE_REASON = 123; // bytes: a control frame carries at most 125, 2 of them are the code

/** Answers an upgrade request with an HTTP error and drops the connection. */
export function refuse(stream: Duplex, status: string): void {
  if (stream.destroyed) return;
  stream.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => stream.destroy());
  setTimeout(() => stream.destroy(), 1000).unref();
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** Decodes UTF-8, or returns undefined for invalid input (RFC 6455 requires failing the connection). */
export function decodeUtf8(data: Uint8Array): string | undefined {
  try { return utf8.decode(data); } catch { return undefined; }
}

/** Close codes a peer may send (RFC 6455 section 7.4 and the IANA registry). */
export function isValidCloseCode(code: number): boolean {
  return (code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1014) || (code >= 3000 && code <= 4999);
}

/** The reason as UTF-8, cut to at most 123 bytes without splitting a character. */
export function closeReason(reason: string): Buffer {
  let bytes = Buffer.from(reason, "utf8");
  if (bytes.length <= MAX_CLOSE_REASON) return bytes;
  bytes = bytes.subarray(0, MAX_CLOSE_REASON);
  // Drop a partial character at the end (continuation bytes are 10xxxxxx).
  let end = bytes.length;
  while (end > 0 && (bytes[end - 1] & 0xc0) === 0x80) end--;
  if (end > 0 && bytes[end - 1] >= 0xc0) {
    const lead = bytes[end - 1];
    const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : 2;
    if (bytes.length - (end - 1) < need) bytes = bytes.subarray(0, end - 1);
  }
  return bytes;
}

export interface SocketLimits { maxMessage: number; maxOutput: number }

export class Socket {
  /** Messages larger than this (all fragments together) close the socket with 1009. */
  maxMessage: number;
  /** Bytes waiting to be sent that the peer has not read yet; past this the socket is dropped. */
  maxOutput: number;
  onMessage: (data: Buffer, binary: boolean) => void = () => {};
  onClose: (code: number, reason: string) => void = () => {};
  closed = false;

  private readonly stream: Duplex;
  /** Header bytes of the frame being read (at most 14). */
  private head = Buffer.alloc(0);
  /** The frame whose payload is being read, in one buffer of its declared size. */
  private current?: { fin: boolean; opcode: number; mask: Buffer; payload: Buffer; filled: number };
  private parts: Buffer[] = [];
  private partsLength = 0;
  private fragments = 0;
  private partBinary = false;
  private fragmented = false;

  constructor(stream: Duplex, limits: SocketLimits, head?: Buffer) {
    this.stream = stream;
    this.maxMessage = limits.maxMessage;
    this.maxOutput = limits.maxOutput;
    // Bytes that came in the same packet as the upgrade request: read them
    // first, once the caller has set its handlers.
    if (head?.length) queueMicrotask(() => this.receive(head));
    stream.on("data", (chunk: Buffer) => this.receive(chunk));
    stream.on("close", () => this.finish(1006, "connection lost"));
    stream.on("error", () => this.finish(1006, "connection error"));
  }

  static accept(req: IncomingMessage, stream: Duplex, limits: SocketLimits, head?: Buffer): Socket | undefined {
    const key = req.headers["sec-websocket-key"];
    const valid = req.method === "GET" &&
      req.headers.upgrade?.toLowerCase() === "websocket" &&
      req.headers["sec-websocket-version"] === "13" &&
      typeof key === "string" && /^[A-Za-z0-9+/]{22}==$/.test(key) && Buffer.from(key, "base64").length === 16;
    if (!valid) {
      refuse(stream, "400 Bad Request");
      return undefined;
    }
    const accept = createHash("sha1").update(key + GUID).digest("base64");
    stream.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    return new Socket(stream, limits, head);
  }

  get remoteAddress(): string | undefined {
    return (this.stream as { remoteAddress?: string }).remoteAddress;
  }

  send(data: string | Buffer): void {
    const payload = typeof data === "string" ? Buffer.from(data) : data;
    this.write(Buffer.concat([Socket.header(typeof data === "string" ? 0x1 : 0x2, payload.length), payload]));
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    const why = closeReason(reason);
    const body = Buffer.alloc(2 + why.length);
    body.writeUInt16BE(code, 0);
    why.copy(body, 2);
    this.write(Buffer.concat([Socket.header(0x8, body.length), body]));
    this.stream.end();
    // Do not wait forever for the peer to finish the TCP close.
    setTimeout(() => this.stream.destroy(), 1000).unref();
    this.finish(code, reason);
  }

  /** Every write goes through here: a peer that stops reading is dropped, not buffered for. */
  private write(bytes: Buffer): void {
    if (this.closed || this.stream.destroyed) return;
    this.stream.write(bytes);
    if (this.stream.writableLength > this.maxOutput) {
      this.stream.destroy();
      this.finish(1008, "peer is not reading");
    }
  }

  private finish(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.current = undefined;
    this.parts = [];
    this.onClose(code, reason);
  }

  private static header(opcode: number, length: number): Buffer {
    if (length < 126) return Buffer.from([0x80 | opcode, length]);
    if (length < 65536) {
      const h = Buffer.alloc(4);
      h[0] = 0x80 | opcode;
      h[1] = 126;
      h.writeUInt16BE(length, 2);
      return h;
    }
    const h = Buffer.alloc(10);
    h[0] = 0x80 | opcode;
    h[1] = 127;
    h.writeBigUInt64BE(BigInt(length), 2);
    return h;
  }

  /** Buffers this socket holds for incoming data (for tests: stays small whatever the chunking). */
  get retainedBuffers(): number {
    return (this.head.length ? 1 : 0) + (this.current ? 1 : 0) + this.parts.length;
  }

  /** How many header bytes the frame needs, given what has arrived (2 until the length byte is known). */
  private headerLength(): number {
    if (this.head.length < 2) return 2;
    const len = this.head[1] & 0x7f;
    return 2 + (len === 126 ? 2 : len === 127 ? 8 : 0) + ((this.head[1] & 0x80) ? 4 : 0);
  }

  private receive(chunk: Buffer): void {
    let off = 0;
    while (!this.closed && off < chunk.length) {
      const cur = this.current;
      if (cur) {
        const n = Math.min(cur.payload.length - cur.filled, chunk.length - off);
        chunk.copy(cur.payload, cur.filled, off, off + n);
        cur.filled += n;
        off += n;
        if (cur.filled === cur.payload.length) this.complete();
        continue;
      }
      const need = this.headerLength();
      const n = Math.min(need - this.head.length, chunk.length - off);
      this.head = Buffer.concat([this.head, chunk.subarray(off, off + n)]);
      off += n;
      // Refuse an oversized frame as soon as its length is known, not after the mask arrives.
      if (this.head.length === 10 && (this.head[1] & 0x7f) === 127 && this.head.readBigUInt64BE(2) > BigInt(this.maxMessage))
        return this.close(1009, "message too large");
      if (this.head.length === this.headerLength()) this.startFrame();
    }
  }

  /** The header is complete: validate it and set up the payload buffer. */
  private startFrame(): void {
    const h = this.head;
    this.head = Buffer.alloc(0);
    const fin = (h[0] & 0x80) !== 0;
    const opcode = h[0] & 0x0f;
    const masked = (h[1] & 0x80) !== 0;
    let length = h[1] & 0x7f;
    let offset = 2;
    if ((h[0] & 0x70) !== 0) return this.close(1002, "reserved bits set");
    if (!masked) return this.close(1002, "client frames must be masked");
    if (length === 126) {
      length = h.readUInt16BE(2);
      if (length < 126) return this.close(1002, "length not minimally encoded");
      offset = 4;
    } else if (length === 127) {
      const big = h.readBigUInt64BE(2);
      if (big >> 63n) return this.close(1002, "length has the top bit set");
      if (big < 65536n) return this.close(1002, "length not minimally encoded");
      if (big > BigInt(this.maxMessage)) return this.close(1009, "message too large");
      length = Number(big);
      offset = 10;
    }
    const control = (opcode & 0x8) !== 0;
    if (control && (length > 125 || !fin)) return this.close(1002, "bad control frame");
    if (!control && this.partsLength + length > this.maxMessage) return this.close(1009, "message too large");
    this.current = { fin, opcode, mask: Buffer.from(h.subarray(offset, offset + 4)), payload: Buffer.alloc(length), filled: 0 };
    if (length === 0) this.complete();
  }

  private complete(): void {
    const { fin, opcode, mask, payload } = this.current!;
    this.current = undefined;
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    this.frame(fin, opcode, payload);
  }

  private frame(fin: boolean, opcode: number, payload: Buffer): void {
    switch (opcode) {
      case 0x8: {
        if (payload.length === 0) return this.close(1000, "");
        if (payload.length === 1) return this.close(1002, "bad close payload");
        const code = payload.readUInt16BE(0);
        if (!isValidCloseCode(code)) return this.close(1002, "bad close code");
        if (decodeUtf8(payload.subarray(2)) === undefined) return this.close(1007, "close reason is not UTF-8");
        return this.close(code, "");
      }
      case 0x9:
        return this.write(Buffer.concat([Socket.header(0xa, payload.length), payload]));
      case 0xa:
        return;
      case 0x0:
        if (!this.fragmented) return this.close(1002, "unexpected continuation");
        break;
      case 0x1:
      case 0x2:
        if (this.fragmented) return this.close(1002, "expected continuation");
        this.partBinary = opcode === 0x2;
        this.fragments = 0;
        break;
      default:
        return this.close(1002, "unknown opcode");
    }
    if (++this.fragments > MAX_FRAGMENTS) return this.close(1009, "too many fragments");
    if (payload.length) {
      this.parts.push(payload);
      this.partsLength += payload.length;
    }
    this.fragmented = !fin;
    if (!fin) return;
    const whole = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts);
    this.parts = [];
    this.partsLength = 0;
    if (!this.partBinary && decodeUtf8(whole) === undefined) return this.close(1007, "text is not UTF-8");
    try {
      this.onMessage(whole, this.partBinary);
    } catch {
      // A handler bug closes this connection, never the process.
      this.close(1011, "internal error");
    }
  }
}
