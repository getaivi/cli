// JSON Pointer (and an offset inside a string) to line and column, on
// text written the many ways JSON allows.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SourceMap } from "../src/source.ts";
import { locateIssue } from "../src/templates.ts";
import { locateReport } from "../src/cli.ts";

const U = (hex: string) => "\\" + "u" + hex;
/** Every non-ASCII UTF-16 unit written as a JSON escape. */
const escapeAll = (json: string) => json.replace(/[^\x00-\x7f]/g, (c) => U(c.charCodeAt(0).toString(16).padStart(4, "0")));

const at = (map: SourceMap, pointer: string, offset?: number | null) => {
  const p = map.locate(pointer, offset);
  return p && [p.line, p.column];
};

test("members, array items and the root", () => {
  const text = [
    "{",
    "  \"$schema\": \"x\",",
    "  \"body\": {",
    "    \"type\": \"vstack\",",
    "    \"children\": [",
    "      {\"type\": \"text\", \"text\": \"hi\"},",
    "      3",
    "    ]",
    "  }",
    "}",
  ].join("\n");
  const map = new SourceMap(text);
  assert.equal(map.syntaxError, undefined);
  assert.deepEqual(at(map, ""), [1, 1]);
  assert.deepEqual(at(map, "/$schema"), [2, 3]);
  assert.deepEqual(at(map, "/body/children"), [5, 5]);
  assert.deepEqual(at(map, "/body/children/0"), [6, 7]);
  assert.deepEqual(at(map, "/body/children/0/text"), [6, 24]);
  assert.deepEqual(at(map, "/body/children/1"), [7, 7]);
  // With an offset, the column is that character of the string.
  assert.deepEqual(at(map, "/body/children/0/text", 0), [6, 33]);
  assert.deepEqual(at(map, "/body/children/0/text", 1), [6, 34]);
  // Not in the text: the nearest ancestor that is, flagged inexact.
  const missing = map.locate("/body/children/0/color");
  assert.equal(missing?.exact, false);
  assert.deepEqual([missing?.line, missing?.column], [6, 7]);
  assert.deepEqual(at(map, "/body/children/9/x"), [5, 17]); // the array itself
  assert.equal(map.locate("no-slash"), undefined);
});

test("escaped keys and pointer escapes (~0, ~1)", () => {
  const text = `{"a/b": 1, "m~n": 2, "c${U("002f")}d": 3, "${U("00e9")}t${U("00e9")}": 4, "": 5, " ": 6}`;
  const map = new SourceMap(text);
  assert.deepEqual(at(map, "/a~1b"), [1, 2]);
  assert.deepEqual(at(map, "/m~0n"), [1, 12]);
  assert.deepEqual(at(map, "/c~1d"), [1, 22]);
  assert.deepEqual(at(map, `/${"\u00e9"}t${"\u00e9"}`.normalize("NFC")), [1, 22 + 15]);
  assert.deepEqual(at(map, "/"), [1, text.indexOf("\"\": 5") + 1]);
  assert.deepEqual(at(map, "/ "), [1, text.indexOf("\" \": 6") + 1]);
});

test("columns count code points; lines end at LF, CRLF or CR", () => {
  const emoji = String.fromCodePoint(0x1f321) + String.fromCodePoint(0xfe0f);
  const text = `{"a": "${emoji}", "b": 1,\r\n "c": 2,\r "d": 3}`;
  const map = new SourceMap(text);
  // `{"a": "` is 7 code points, the emoji 2, `", ` 3: "b" starts at column 13.
  assert.deepEqual(at(map, "/b"), [1, 13]);
  assert.deepEqual(at(map, "/c"), [2, 2]);
  assert.deepEqual(at(map, "/d"), [3, 2]);
});

test("offsets inside strings, through escapes and astral characters (offset.vectors.json)", () => {
  const vectors = JSON.parse(readFileSync(new URL("./fixtures/spec/wire/offset.vectors.json", import.meta.url), "utf8")).vectors as { expression: string; offset: number; at: string }[];
  assert.ok(vectors.length >= 4);
  for (const v of vectors) {
    const doc = JSON.stringify({ body: { children: [{ type: "text", text: v.expression }] } }, null, 2);
    for (const text of [doc, escapeAll(doc)]) {
      const map = new SourceMap(text);
      const p = map.locate("/body/children/0/text", v.offset);
      assert.ok(p?.exact);
      assert.ok(text.slice(p.index).startsWith(v.at), `${v.at} in ${text.slice(p.index, p.index + 20)}`);
    }
  }
  // Simple escapes and an escaped surrogate pair are one code point each.
  const text = `{"t": "a${U("0041")}\\n\\"${U("d83d")}${U("de00")}=x"}`;
  const p = new SourceMap(text).locate("/t", 5);
  assert.equal(text.slice(p!.index), "=x\"}");
  // An offset past the end stops at the closing quote.
  const end = new SourceMap(`{"t": "ab"}`).locate("/t", 99);
  assert.equal(end?.column, 10);
});

test("duplicate keys: every repeat is recorded, the pointer means the last one", () => {
  const text = [
    "{",
    "  \"a\": {\"x\": 1, \"y\": 2},",
    "  \"b\": [{\"k\": 1, \"k\": 2}],",
    "  \"a\": {\"x\": 3}",
    "}",
  ].join("\n");
  const map = new SourceMap(text);
  assert.deepEqual(map.duplicates.map((d) => [d.pointer, d.position.line, d.position.column]), [
    ["/b/0/k", 3, 18],
    ["/a", 4, 3],
  ]);
  assert.deepEqual(at(map, "/a"), [4, 3]);
  assert.deepEqual(at(map, "/a/x"), [4, 9]);
  // The first "a" had a "y"; the one that counts does not.
  assert.equal(map.locate("/a/y")?.exact, false);
  // The API reports a duplicate key at the root pointer; the scan finds the first repeat.
  const issue = { code: "json.duplicate_key", pointer: "", offset: null };
  assert.deepEqual([locateIssue(map, issue)?.line, locateIssue(map, issue)?.column], [3, 18]);
});

test("invalid JSON: where the scan stopped", () => {
  const cases: [string, number, number][] = [
    ["{\n  \"a\": 1,\n}", 3, 1],
    ["{\"a\": tru}", 1, 7],
    ["{\"a\" 1}", 1, 6],
    ["{\"a\": \"x", 1, 7],
    ["{\"a\": 1} x", 1, 10],
    ["{\"a\": \"\\q\"}", 1, 8],
    ["", 1, 1],
  ];
  for (const [text, line, column] of cases) {
    const map = new SourceMap(text);
    assert.ok(map.syntaxError, text);
    assert.deepEqual([map.syntaxError.position.line, map.syntaxError.position.column], [line, column], text);
    const p = locateIssue(map, { code: "json.invalid", pointer: "", offset: null });
    assert.deepEqual([p?.line, p?.column], [line, column]);
  }
  // Members before the error still map.
  assert.deepEqual(at(new SourceMap("{\"a\": 1,\n \"b\": [1, }"), "/a"), [1, 2]);
});

test("nesting: past the spec's depth is found, and no input blows the stack", () => {
  const deep = "[".repeat(97) + "]".repeat(97);
  const map = new SourceMap(deep);
  assert.equal(map.syntaxError, undefined);
  assert.equal(map.tooDeep?.column, 97);
  const p = locateIssue(map, { code: "json.depth", pointer: "", offset: null });
  assert.equal(p?.column, 97);
  const hostile = new SourceMap("[".repeat(100_000));
  assert.ok(hostile.syntaxError);
  assert.equal(new SourceMap("[".repeat(96) + "]".repeat(96)).tooDeep, undefined);
});

test("work stays linear at the size limit: repeated keys and long lines", () => {
  // About 21,000 repeats of one key on one line, in 128 KiB: was about a billion steps.
  const members = Array.from({ length: 21_000 }, () => "\"a\":0").join(",");
  const text = `{${members.slice(0, members.lastIndexOf(",", 131_000))}}`;
  assert.ok(text.length <= 131_072);
  let started = performance.now();
  const map = new SourceMap(text);
  assert.equal(map.syntaxError, undefined);
  assert.equal(map.duplicates.length, 100);
  assert.deepEqual([map.duplicates[0]!.position.line, map.duplicates[0]!.position.column], [1, 8]);
  assert.ok(map.locate("/a")?.exact);
  // Many lookups on one long line cost no more than one each.
  for (let k = 0; k < 10_000; k++) map.locate("/a");
  assert.ok(performance.now() - started < 1000, `took ${performance.now() - started} ms`);

  // Repeated keys holding objects: the replaced children are stale without any rescan.
  const nested = `{${Array.from({ length: 8000 }, (_, k) => `"o":{"k${k}":1}`).join(",")}}`;
  assert.ok(nested.length <= 131_072);
  started = performance.now();
  const m2 = new SourceMap(nested);
  assert.equal(m2.locate("/o/k0")?.exact, false);
  assert.ok(m2.locate("/o/k7999")?.exact);
  assert.ok(performance.now() - started < 1000, `took ${performance.now() - started} ms`);
});

test("render places an expression finding where validate does: by its offset, and at its member without one", () => {
  const text = `{\n  "body": {"type": "text", "text": "Now {formt(1)}"}\n}\n`;
  const map = new SourceMap(text);
  const template = { path: "card.json", text, value: JSON.parse(text) };
  // validate: the API's issue, with `pointer` and the scalar offset of `formt` in the string.
  const validated = locateIssue(map, { code: "expr.unknown_function", pointer: "/body/text", offset: 5 });
  assert.deepEqual([validated?.line, validated?.column], [2, 42]);
  // render: the report as the app sends it since it has `offset` (TemplatePreviewDraftTests checks the app's side).
  const now = locateReport({ errors: [{ code: "expr.unknown_function", path: "/body/text", offset: 5, message: "unknown function 'formt'", suggestion: "format" }], warnings: [] }, { template }) as { errors: { line: number; column: number }[] };
  assert.deepEqual([now.errors[0]!.line, now.errors[0]!.column], [validated?.line, validated?.column]);
  // An app from before `offset`: the same finding at its member ("text"), as before.
  const older = locateReport({ errors: [{ code: "expr.unknown_function", path: "/body/text", message: "unknown function 'formt'", suggestion: "format" }], warnings: [] }, { template }) as { errors: { line: number; column: number }[] };
  assert.deepEqual([older.errors[0]!.line, older.errors[0]!.column], at(map, "/body/text"));
  assert.deepEqual(at(map, "/body/text"), [2, 28]);
});
