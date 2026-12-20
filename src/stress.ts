// `--sample stress`: long, full values
// built from a template's `inputs` over the values of the scenario being
// drawn, to make the template long and full. It is a sample, not a worst
// case and not a proof: a string of emoji costs more than letters, and
// another number can take a costlier branch.
//
// It starts from the seed (the scenario's values) and replaces one value at
// a time with a longer or fuller one. A replacement is committed only when
// the value it makes passes its schema (`checkValue` below) and the
// values as a whole stay within 32,768 bytes in compact form and 4,096
// values; otherwise the seed stays. Every input left as it was, or filled
// to the tool's own limit rather than the schema's, is listed with why.
//
// `checkValue` is a minimal checker of the template language's inputs schema, the
// part a stress sample needs: types (with the `[T, "null"]` pair), integer,
// enum, minimum and maximum, lengths in scalars (4,096 when absent), the
// language's character rule for strings, `date-time` and `uri`, maxItems and items,
// required (a default or a former name fills it), and nested properties.
// The phone and the backend stay the authority: this only keeps a
// substitution from being made that they would refuse.

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Schema = Record<string, unknown>;

/** The longest string the sample writes, in scalars. */
export const STRESS_STRING = 256;
/** The most items the sample puts in a list. */
export const STRESS_ITEMS = 64;
/** The values row the whole stays under, in compact bytes. */
export const STRESS_BYTES = 32_768;
/** The most values (every object, list and leaf) the sample generates. */
export const STRESS_VALUES = 4_096;

/** Why an input is not as long or full as its schema allows. */
export type KeptReason =
  | "no_bound" // a string without maxLength
  | "above_limit" // a bound above the tool's (256 scalars, 64 items): filled to the tool's
  | "min_length" // a minLength the 256-scalar limit cannot meet
  | "format" // a formatted string (date-time, uri, an Aivi format) can't be invented
  | "values_limit" // the whole would pass 32,768 bytes or 4,096 values
  | "invalid" // the longer value would not pass the schema
  | "seed_invalid"; // the seed itself does not pass the inputs: sent as it is, for the check to report

export interface Kept { pointer: string; reason: KeptReason; message: string }

export interface StressResult {
  values: Record<string, Json>;
  /** True when nothing is in `kept`. */
  complete: boolean;
  kept: Kept[];
}

const MESSAGES: Record<KeptReason, string> = {
  no_bound: "no maxLength in its schema: kept its value",
  above_limit: "its bound is above the sample's limit (256 scalars, 64 items): filled to the sample's",
  min_length: "its minLength is above the sample's 256 scalars: kept its value",
  format: "a formatted value can't be invented: kept as it was",
  values_limit: "the values would pass 32,768 bytes or 4,096 values: kept as it was",
  invalid: "a longer value would not pass its schema: kept its value",
  seed_invalid: "the values do not pass the inputs: sent as they are, nothing lengthened",
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const scalars = (s: string) => [...s].length;
const escape = (k: string) => k.replaceAll("~", "~0").replaceAll("/", "~1");

/** The schema's type and whether it may be null; undefined for a malformed type. */
function typeOf(schema: Schema): { type: string; nullable: boolean } | undefined {
  const t = schema.type;
  if (typeof t === "string") return { type: t, nullable: false };
  if (Array.isArray(t) && t.length === 2 && t[1] === "null" && typeof t[0] === "string") return { type: t[0], nullable: true };
  return undefined;
}

// --- the checker --------------------------------------------------------------------

export interface ValueIssue { code: string; pointer: string }

const FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029\u202A-\u202E\u2066-\u206F\uFFF9-\uFFFB\uFDD0-\uFDEF]|[\u{E0000}-\u{E007F}]/u;
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-](\d{2}):(\d{2}))$/;
const URI = /^[A-Za-z][A-Za-z0-9+.-]*:[\x21-\x7E]+$/;

/** A character 3.2 refuses: the listed ranges and the last two code points of every plane. */
function forbidden(s: string): boolean {
  if (FORBIDDEN.test(s)) return true;
  for (const ch of s) if ((ch.codePointAt(0)! & 0xfffe) === 0xfffe) return true;
  return false;
}

/** A `date-time` input: seconds and an offset, a day that exists, hour 0 to 23, offset to 23:59. */
export function isDateTime(s: string): boolean {
  const m = DATE_TIME.exec(s);
  if (!m) return false;
  const [y, mo, d, h, mi, se] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number) as [number, number, number, number, number, number];
  if (y < 1 || mo < 1 || mo > 12 || h > 23 || mi > 59 || se > 59) return false;
  if (d < 1 || d > new Date(Date.UTC(2000, mo, 0)).getUTCDate() + (mo === 2 && !leap(y) ? -1 : 0)) return false;
  if (m[9] !== undefined && (Number(m[9]) > 23 || Number(m[10]) > 59)) return false;
  return true;
}

const leap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

/** Every error of `value` against `schema`, each with its pointer; `root` applies the root's defaults. */
export function checkValue(schema: unknown, value: unknown, pointer = "", root = pointer === ""): ValueIssue[] {
  const issues: ValueIssue[] = [];
  check(schema, value, pointer, root, issues);
  return issues;
}

function check(schema: unknown, value: unknown, pointer: string, root: boolean, issues: ValueIssue[]): void {
  if (!isObject(schema)) return;
  const t = typeOf(schema);
  if (!t) return;
  if (value === null) {
    if (!t.nullable) issues.push({ code: "value.type", pointer });
    return;
  }
  const bad = (code: string) => issues.push({ code, pointer });
  switch (t.type) {
    case "string": {
      if (typeof value !== "string") return void bad("value.type");
      if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return void bad("value.enum");
      const n = scalars(value);
      const max = typeof schema.maxLength === "number" ? schema.maxLength : 4096;
      if (n > max || (typeof schema.minLength === "number" && n < schema.minLength)) return void bad("value.length");
      if (forbidden(value)) return void bad("value.format");
      if (schema.format === "date-time" && !isDateTime(value)) return void bad("value.format");
      if (schema.format === "uri" && (value.length > 256 || !URI.test(value))) return void bad("value.format");
      return;
    }
    case "number":
    case "integer": {
      if (typeof value !== "number" || !Number.isFinite(value)) return void bad("value.type");
      if (t.type === "integer" && (!Number.isInteger(value) || Math.abs(value) > 2 ** 53)) return void bad("value.type");
      if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return void bad("value.enum");
      if ((typeof schema.minimum === "number" && value < schema.minimum) || (typeof schema.maximum === "number" && value > schema.maximum)) bad("value.range");
      return;
    }
    case "boolean":
      if (typeof value !== "boolean") bad("value.type");
      return;
    case "array": {
      if (!Array.isArray(value)) return void bad("value.type");
      if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return void bad("value.length");
      value.forEach((item, i) => check(schema.items, item, `${pointer}/${i}`, false, issues));
      return;
    }
    case "object": {
      if (!isObject(value)) return void bad("value.type");
      // An Aivi shape is the renderer's to read: only its type is checked here.
      if (typeof schema.format === "string") return;
      const properties = isObject(schema.properties) ? schema.properties : {};
      const required = Array.isArray(schema.required) ? schema.required : [];
      for (const [name, sub] of Object.entries(properties)) {
        const key = keyOf(value, name, sub);
        if (key === undefined) {
          const filled = root && isObject(sub) && has(sub, "default");
          if (required.includes(name) && !filled) issues.push({ code: "value.required", pointer: `${pointer}/${escape(name)}` });
          continue;
        }
        check(sub, value[key], `${pointer}/${escape(key)}`, false, issues);
      }
      return;
    }
  }
}

/** The key a property is read from: its own name, else its first former name present. */
function keyOf(value: Record<string, unknown>, name: string, schema: unknown): string | undefined {
  if (has(value, name)) return name;
  const former = isObject(schema) ? schema["x-renamed-from"] : undefined;
  for (const old of typeof former === "string" ? [former] : Array.isArray(former) ? former : []) if (typeof old === "string" && has(value, old)) return old;
  return undefined;
}

// --- the sample ---------------------------------------------------------------------------

/** How many values `v` holds: itself and everything in it. */
function countValues(v: Json): number {
  if (Array.isArray(v)) return v.reduce<number>((n, x) => n + countValues(x), 1);
  if (isObject(v)) return Object.values(v).reduce<number>((n, x) => n + countValues(x as Json), 1);
  return 1;
}

const bytes = (v: Json) => Buffer.byteLength(JSON.stringify(v), "utf8");
const clone = <T extends Json>(v: T): T => structuredClone(v);

/** A path into the values: keys and indexes. */
type Path = (string | number)[];

/**
 * The values as the renderer binds them: each root input under its own
 * name (a former name renamed) and an absent one with a `default` filled
 * with it. Other keys are kept, so the size is never under the bound one's.
 */
function bound(inputs: unknown, values: Record<string, Json>): Record<string, Json> {
  if (!isObject(inputs) || !isObject(inputs.properties)) return values;
  const out: Record<string, Json> = { ...values };
  for (const [name, sub] of Object.entries(inputs.properties)) {
    const key = keyOf(values, name, sub);
    if (key !== undefined && key !== name) { out[name] = values[key]!; delete out[key]; }
    else if (key === undefined && isObject(sub) && has(sub, "default")) out[name] = sub.default as Json;
  }
  return out;
}

class Sampler {
  readonly kept: Kept[] = [];
  private readonly seen = new Set<string>();

  readonly values: Record<string, Json>;
  private readonly inputs: unknown;

  constructor(inputs: unknown, values: Record<string, Json>) { this.inputs = inputs; this.values = values; }

  /** Whether the values, bound, pass 32,768 bytes or 4,096 values. */
  over(): boolean {
    const b = bound(this.inputs, this.values);
    return bytes(b) > STRESS_BYTES || countValues(b) > STRESS_VALUES;
  }

  keep(pointer: string, reason: KeptReason): void {
    const id = `${pointer}\u0000${reason}`;
    if (this.seen.has(id)) return;
    this.seen.add(id);
    this.kept.push({ pointer: pointer || "/", reason, message: MESSAGES[reason] });
  }

  get(path: Path): Json | undefined {
    let v: Json | undefined = this.values;
    for (const k of path) {
      if (Array.isArray(v) && typeof k === "number") v = v[k];
      else if (isObject(v) && typeof k === "string" && has(v, k)) v = (v as Record<string, Json>)[k];
      else return undefined;
    }
    return v;
  }

  /** Puts `value` at `path` when it passes `schema` and the whole stays within the limits. */
  commit(path: Path, value: Json, schema: unknown, pointer: string): "ok" | "invalid" | "limit" {
    if (checkValue(schema, value, pointer, false).length) return "invalid";
    const parent = this.get(path.slice(0, -1)) as Json;
    const last = path[path.length - 1]!;
    const before = Array.isArray(parent) ? parent[last as number] : (parent as Record<string, Json>)[last as string];
    const had = Array.isArray(parent) ? (last as number) < parent.length : has(parent as object, last as string);
    set(parent, last, value);
    if (this.over()) {
      if (had) set(parent, last, before as Json);
      else if (Array.isArray(parent)) parent.pop();
      else delete (parent as Record<string, Json>)[last as string];
      return "limit";
    }
    return "ok";
  }
}

function set(parent: Json, key: string | number, value: Json): void {
  if (Array.isArray(parent)) parent[key as number] = value;
  else (parent as Record<string, Json>)[key as string] = value;
}

/**
 * A value built from `schema` alone, by the same rules, for an input the
 * seed leaves out or holds null: undefined when none can be (a formatted
 * string, a number with nothing to start from is its minimum or 0).
 */
function build(schema: unknown): Json | undefined {
  if (!isObject(schema)) return undefined;
  const t = typeOf(schema);
  if (!t) return undefined;
  switch (t.type) {
    case "string": {
      if (Array.isArray(schema.enum)) return longest(schema.enum);
      if (typeof schema.format === "string") return undefined;
      const max = typeof schema.maxLength === "number" ? schema.maxLength : undefined;
      const min = typeof schema.minLength === "number" ? schema.minLength : 0;
      const n = Math.min(max ?? STRESS_STRING, STRESS_STRING);
      return n >= min ? "W".repeat(n) : undefined;
    }
    case "number":
    case "integer": {
      if (Array.isArray(schema.enum)) return (schema.enum.find((x) => typeof x === "number") as number | undefined) ?? undefined;
      const lo = typeof schema.minimum === "number" ? schema.minimum : undefined;
      const hi = typeof schema.maximum === "number" ? schema.maximum : undefined;
      const v = lo ?? (hi !== undefined && hi < 0 ? hi : 0);
      return t.type === "integer" && !Number.isInteger(v) ? (Number.isInteger(Math.ceil(v)) && (hi === undefined || Math.ceil(v) <= hi) ? Math.ceil(v) : undefined) : v;
    }
    case "boolean":
      return false;
    case "array":
      return [];
    case "object": {
      if (typeof schema.format === "string") return undefined;
      const out: Record<string, Json> = {};
      const properties = isObject(schema.properties) ? schema.properties : {};
      const required = Array.isArray(schema.required) ? schema.required : [];
      for (const name of required) {
        if (typeof name !== "string") continue;
        const v = build(properties[name]);
        if (v === undefined) return undefined;
        out[name] = v;
      }
      return out;
    }
  }
  return undefined;
}

const longest = (values: unknown[]): string | undefined =>
  values.filter((v): v is string => typeof v === "string").reduce<string | undefined>((a, b) => (a === undefined || scalars(b) > scalars(a) ? b : a), undefined);

function pointerOf(path: Path): string {
  return path.map((k) => `/${escape(String(k))}`).join("");
}

/** Lengthens the value at `path` (present in the values) by `schema`'s rules. */
function stress(s: Sampler, schema: unknown, path: Path): void {
  if (!isObject(schema)) return;
  const t = typeOf(schema);
  if (!t) return;
  const pointer = pointerOf(path);
  let value = s.get(path);
  if (value === undefined) return;
  if (value === null) {
    const built = build(schema);
    if (built === undefined) return s.keep(pointer, t.type === "string" && typeof schema.format === "string" ? "format" : "invalid");
    const r = s.commit(path, built, schema, pointer);
    if (r !== "ok") return s.keep(pointer, r === "limit" ? "values_limit" : "invalid");
    value = built;
  }
  switch (t.type) {
    case "string": {
      if (Array.isArray(schema.enum)) {
        const l = longest(schema.enum);
        if (l !== undefined && l !== value) {
          const r = s.commit(path, l, schema, pointer);
          if (r !== "ok") s.keep(pointer, r === "limit" ? "values_limit" : "invalid");
        }
        return;
      }
      if (typeof schema.format === "string") return s.keep(pointer, "format");
      if (typeof schema.maxLength !== "number") return s.keep(pointer, "no_bound");
      const n = Math.min(schema.maxLength, STRESS_STRING);
      if (n < (typeof schema.minLength === "number" ? schema.minLength : 0)) return s.keep(pointer, "min_length");
      const r = s.commit(path, "W".repeat(n), schema, pointer);
      if (r !== "ok") return s.keep(pointer, r === "limit" ? "values_limit" : "invalid");
      if (schema.maxLength > STRESS_STRING) s.keep(pointer, "above_limit");
      return;
    }
    case "array": {
      const items = schema.items;
      const max = typeof schema.maxItems === "number" ? schema.maxItems : 0;
      const target = Math.min(max, STRESS_ITEMS);
      const list = value as Json[];
      // Each seed item first, then the last repeated (or one built for an empty seed), one at a time.
      for (let i = 0; i < list.length; i++) stress(s, items, [...path, i]);
      let stopped: KeptReason | undefined;
      while ((s.get(path) as Json[]).length < target) {
        const at = (s.get(path) as Json[]).length;
        const next = at ? clone((s.get(path) as Json[])[at - 1]!) : build(items);
        if (next === undefined) { stopped = isObject(items) && typeof items.format === "string" ? "format" : "invalid"; break; }
        const r = s.commit([...path, at], next, items, `${pointer}/${at}`);
        if (r !== "ok") { stopped = r === "limit" ? "values_limit" : "invalid"; break; }
        // A built item is lengthened as a seed item is; a copy of one already was.
        if (!at) stress(s, items, [...path, 0]);
      }
      if (stopped) s.keep(pointer, stopped);
      else if (max > STRESS_ITEMS) s.keep(pointer, "above_limit");
      return;
    }
    case "object":
      return stressObject(s, schema, path);
  }
  // Numbers and booleans keep their seed: nothing to report.
}

/** Each property: an absent one built from its schema when it can be, then each lengthened. */
function stressObject(s: Sampler, schema: Schema, path: Path): void {
  if (typeof schema.format === "string") return;
  const properties = isObject(schema.properties) ? schema.properties : {};
  for (const [name, sub] of Object.entries(properties)) {
    const object = s.get(path) as Record<string, Json>;
    let key = keyOf(object, name, sub);
    const pointer = pointerOf([...path, name]);
    if (key === undefined) {
      const built = build(sub);
      if (built === undefined) {
        s.keep(pointer, isObject(sub) && typeof sub.format === "string" ? "format" : "invalid");
        continue;
      }
      const r = s.commit([...path, name], built, sub, pointer);
      if (r !== "ok") {
        s.keep(pointer, r === "limit" ? "values_limit" : "invalid");
        continue;
      }
      key = name;
    }
    stress(s, sub, [...path, key]);
  }
}

/**
 * The stress sample of `inputs` over `seed` (the drawn scenario's values,
 * or a values file's). Values the schema doesn't declare are kept as they
 * are. Exported for tests.
 */
export function stressSample(inputs: unknown, seed: unknown): StressResult {
  // A seed that does not pass is sent as it is: the check reports its errors, never a crash here.
  if (!isObject(seed) || checkValue(inputs, seed).length)
    return { values: seed as Record<string, Json>, complete: false, kept: [{ pointer: "/", reason: "seed_invalid", message: MESSAGES.seed_invalid }] };
  if (new Sampler(inputs, seed as Record<string, Json>).over())
    return { values: seed as Record<string, Json>, complete: false, kept: [{ pointer: "/", reason: "values_limit", message: MESSAGES.values_limit }] };
  const values = clone(seed as Record<string, Json>);
  const s = new Sampler(inputs, values);
  if (isObject(inputs) && typeOf(inputs)?.type === "object") stressObject(s, inputs, []);
  // The final check: built to pass and within the limits once bound, confirmed here.
  if (checkValue(inputs, s.values).length || s.over()) throw new Error("the stress sample does not pass the inputs");
  return { values: s.values, complete: s.kept.length === 0, kept: s.kept };
}
