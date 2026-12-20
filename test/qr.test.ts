// The pairing code as plain text: no escapes, and it decodes back to the link.
import { test } from "node:test";
import assert from "node:assert/strict";
import { encode, toText, toTerminal } from "../src/qr.ts";
import { decode, decodeLightInk, parseText } from "./qr-decode.ts";

const LINK = "aivi-preview://192.168.1.30:52477?v=1&name=Sam%27s%20MacBook%20Pro#ezwwt_PR3mjmhL8USth7_ySIDPj8EwpFo66P4N2Qv5A";

test("the text code decodes back to the link, for every version the encoder makes", () => {
  for (const text of [LINK, "a", "aivi-preview://10.0.0.2:1?v=1&name=x#" + "A".repeat(43), "x".repeat(150), "é".repeat(100), "y".repeat(271)]) {
    const qr = toText(encode(text));
    assert.equal(decodeLightInk(parseText(qr)), text);
    // The matrix itself decodes too: the decoder is checked against the encoder both ways.
    assert.equal(decode(encode(text)), text);
  }
});

test("the test decoder notices a damaged code", () => {
  const m = encode(LINK);
  m[m.length - 1][m.length - 1] = !m[m.length - 1][m.length - 1]; // a data module
  assert.throws(() => decode(m), /do not match/);
});

test("the text code is plain text: half blocks and spaces only, every line as wide", () => {
  const qr = toText(encode(LINK));
  assert.match(qr, /^[█▀▄ \n]+$/u);
  assert.ok(!qr.includes("\x1b"));
  const lines = qr.split("\n");
  assert.equal(new Set(lines.map((l) => [...l].length)).size, 1);
  // Light modules are the blocks: the quiet zone around the code is solid.
  assert.match(lines[0], /^█+$/u);
  assert.ok(lines.every((l) => l.startsWith("██") && l.endsWith("██") || /^▀+$/u.test(l)));
  // One text column per module, two module rows per line, a quiet zone of 2.
  const size = encode(LINK).length;
  assert.equal([...lines[0]].length, size + 4);
  assert.equal(lines.length, Math.ceil((size + 4) / 2));
});

test("the terminal code still uses colours (unchanged)", () => {
  assert.ok(toTerminal(encode(LINK)).includes("\x1b[38;5;"));
});
