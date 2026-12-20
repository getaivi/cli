// `--sample stress` (src/stress.ts): its substitutions and the
// minimal checker of inputs it commits them with.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkValue, isDateTime, stressSample, STRESS_BYTES } from "../src/stress.ts";

const obj = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ type: "object", properties, ...extra });

test("the checker: types, nullability first, integers, enum, range, lengths in scalars, required with defaults and former names", () => {
  const schema = obj({
    name: { type: "string", maxLength: 3 },
    count: { type: "integer", minimum: 0, maximum: 9 },
    level: { type: ["string", "null"], enum: ["low", "high"] },
    tags: { type: "array", maxItems: 2, items: { type: "string", minLength: 1 } },
    on: { type: "boolean", default: false },
    room: { type: "string", "x-renamed-from": "place" },
  }, { required: ["name", "on", "room"] });
  assert.deepEqual(checkValue(schema, { name: "abc", count: 3, level: null, tags: ["a"], place: "x" }), []);
  assert.deepEqual(checkValue(schema, { name: "\u{1F600}\u{1F600}\u{1F600}", room: "x" }), [], "three scalars, six code units");
  const codes = (v: unknown) => checkValue(schema, v).map((i) => `${i.code} ${i.pointer}`);
  assert.deepEqual(codes({ name: "abcd", count: 2.5, level: "mid", tags: ["a", "b", "c"], room: 1 }), [
    "value.length /name", "value.type /count", "value.enum /level", "value.length /tags", "value.type /room",
  ]);
  assert.deepEqual(codes({ count: 10, tags: [""] }), ["value.required /name", "value.range /count", "value.length /tags/0", "value.required /room"]);
  assert.deepEqual(codes([]), ["value.type "]);
  assert.deepEqual(checkValue(obj({ n: { type: "number" } }), { n: true }).map((i) => i.code), ["value.type"], "a boolean is never a number");
});

test("the checker: the character rule, date-time with seconds and an offset, uri, the implied 4,096", () => {
  const schema = obj({ s: { type: "string" }, t: { type: "string", format: "date-time" }, u: { type: "string", format: "uri" } });
  const codes = (v: unknown) => checkValue(schema, v).map((i) => `${i.code} ${i.pointer}`);
  assert.deepEqual(codes({ s: "a\u0007", t: "2026-12-14T09:00:00", u: "no scheme" }), ["value.format /s", "value.format /t", "value.format /u"]);
  assert.deepEqual(codes({ s: "x".repeat(4097) }), ["value.length /s"]);
  assert.deepEqual(codes({ s: "tab\tok‍", t: "2026-12-14T09:00:00.5+01:00", u: "https://example.com/a?b" }), []);
  assert.equal(isDateTime("2026-02-29T00:00:00Z"), false);
  assert.equal(isDateTime("2024-02-29T23:59:59Z"), true);
  assert.equal(isDateTime("2026-12-14T24:00:00Z"), false);
});

test("strings: W to min(maxLength, 256) when that meets minLength; an enum its longest; a format keeps its seed", () => {
  const inputs = obj({
    short: { type: "string", maxLength: 12 },
    long: { type: "string", maxLength: 1000 },
    hard: { type: "string", minLength: 300, maxLength: 400 },
    free: { type: "string" },
    pick: { type: "string", enum: ["a", "abcdef", "abc"] },
    when: { type: "string", format: "date-time" },
    n: { type: "number" },
    b: { type: "boolean" },
  });
  const seed = { short: "x", long: "y", hard: "z".repeat(300), free: "f", pick: "a", when: "2026-12-14T09:00:00Z", n: 3, b: true };
  const r = stressSample(inputs, seed);
  assert.equal(r.values.short, "W".repeat(12));
  assert.equal(r.values.long, "W".repeat(256));
  assert.equal(r.values.hard, seed.hard);
  assert.equal(r.values.free, "f");
  assert.equal(r.values.pick, "abcdef");
  assert.equal(r.values.when, seed.when);
  assert.equal(r.values.n, 3);
  assert.equal(r.values.b, true);
  assert.equal(r.complete, false);
  assert.deepEqual(r.kept.map((k) => `${k.pointer} ${k.reason}`), ["/long above_limit", "/hard min_length", "/free no_bound", "/when format"]);
  assert.deepEqual(seed.short, "x", "the seed is not changed");
});

test("arrays: the seed items, then the last repeated up to min(maxItems, 64); an empty seed builds one", () => {
  const item = obj({ label: { type: "string", maxLength: 4 }, v: { type: "number" } }, { required: ["label", "v"] });
  const inputs = obj({
    rows: { type: "array", maxItems: 5, items: item },
    many: { type: "array", maxItems: 100, items: { type: "integer" } },
    none: { type: "array", maxItems: 3, items: item },
    times: { type: "array", maxItems: 3, items: { type: "string", format: "date-time" } },
  });
  const r = stressSample(inputs, { rows: [{ label: "a", v: 1 }, { label: "b", v: 2 }], many: [7], none: [], times: [] });
  assert.deepEqual(r.values.rows, [{ label: "WWWW", v: 1 }, ...Array(4).fill({ label: "WWWW", v: 2 })]);
  assert.equal((r.values.many as number[]).length, 64);
  assert.deepEqual(r.values.none, Array(3).fill({ label: "WWWW", v: 0 }));
  assert.deepEqual(r.values.times, []);
  assert.deepEqual(r.kept.map((k) => `${k.pointer} ${k.reason}`), ["/many above_limit", "/times format"]);
});

test("optional and null inputs are built from their schema when they can be; a formatted one stays out", () => {
  const inputs = obj({
    title: { type: "string", maxLength: 8 },
    note: { type: ["string", "null"], maxLength: 5 },
    level: { type: "integer", minimum: 2 },
    link: { type: "string", format: "uri" },
    place: obj({ name: { type: "string", maxLength: 3 } }, { required: ["name"] }),
  });
  const r = stressSample(inputs, { note: null });
  assert.deepEqual({ ...r.values }, { note: "WWWWW", title: "WWWWWWWW", level: 2, place: { name: "WWW" } });
  assert.deepEqual(r.kept.map((k) => `${k.pointer} ${k.reason}`), ["/link format"]);
});

test("the whole stays under 32,768 bytes: what would pass it keeps its seed and is reported", () => {
  const text = { type: "string", maxLength: 256 };
  const inputs = obj({ rows: { type: "array", maxItems: 64, items: obj({ a: text, b: text, c: text }) } });
  const r = stressSample(inputs, { rows: [{ a: "a" }] });
  const size = Buffer.byteLength(JSON.stringify(r.values));
  assert.ok(size <= STRESS_BYTES, String(size));
  const rows = r.values.rows as unknown[];
  assert.ok(rows.length > 30 && rows.length < 64, String(rows.length));
  assert.ok(r.kept.some((k) => k.pointer === "/rows" && k.reason === "values_limit"));
});

test("a template without inputs: its values as they were, complete", () => {
  assert.deepEqual(stressSample(undefined, { x: 1 }), { values: { x: 1 }, complete: true, kept: [] });
});

test("a seed that does not pass the inputs is sent as it is, for the check to report", () => {
  const inputs = obj({ rows: { type: "array", maxItems: 8, items: obj({ a: { type: "string", maxLength: 8 } }) } });
  const r = stressSample(inputs, { rows: "a" });
  assert.deepEqual(r.values, { rows: "a" });
  assert.equal(r.complete, false);
  assert.deepEqual(r.kept.map((k) => [k.pointer, k.reason]), [["/", "seed_invalid"]]);
  assert.deepEqual(stressSample(inputs, "a").kept.map((k) => k.reason), ["seed_invalid"]);
});

test("the 32,768 bytes count the defaults binding adds", () => {
  const text = { type: "string", maxLength: 256 };
  const inputs = obj({
    rows: { type: "array", maxItems: 64, items: obj({ a: text, b: text, c: text }) },
    when: { type: "string", format: "date-time", default: "2026-12-14T09:00:00Z".padEnd(20, "0") },
    note: { type: "string", format: "uri", default: `https://example.com/${"x".repeat(200)}` },
  });
  const r = stressSample(inputs, { rows: [{ a: "a" }] });
  assert.ok(!("note" in r.values));
  const bound = { ...r.values, when: (inputs.properties as Record<string, { default: string }>).when.default, note: (inputs.properties as Record<string, { default: string }>).note.default };
  const size = Buffer.byteLength(JSON.stringify(bound));
  assert.ok(size <= STRESS_BYTES, String(size));
});
