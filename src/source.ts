// Where a JSON Pointer points in the text of a template, so that issues
// from the API (pointer plus an offset inside a string) can be shown as
// file:line:column. The text is scanned as written, never parsed and
// printed again, so escapes, surrogate pairs and duplicate keys keep
// their real positions.

/** 1-based line and column; the column counts Unicode code points. `index` is the UTF-16 index into the text. */
export interface Position { line: number; column: number; index: number }

interface Node { value: number; key?: number }

// Deeper than the spec allows (96) is refused by the API anyway; the scan
// stops well past that, so a hostile file can't exhaust the stack.
const MAX_DEPTH = 512;

const WHITESPACE = new Set([" ", "\t", "\n", "\r"]);
const LITERAL = /true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
// Only the first repeat is ever shown; a few more are kept for tools.
const MAX_DUPLICATES = 100;

class SyntaxProblem extends Error {
  readonly index: number;
  constructor(message: string, index: number) { super(message); this.index = index; }
}

export class SourceMap {
  readonly text: string;
  /** Where the scan stopped on invalid JSON, with what it expected. */
  syntaxError?: { message: string; position: Position };
  /** Keys that appear twice in one object: each repeat, in text order, at most MAX_DUPLICATES of them. */
  readonly duplicates: { pointer: string; position: Position }[] = [];
  /** The first bracket nested deeper than `depthLimit`, if any. */
  tooDeep?: Position;
  private readonly nodes = new Map<string, Node>();
  private readonly lineStarts: number[] = [0];
  // Code points before each UTF-16 index, so a column costs O(1) (with lineStarts, O(log lines)).
  private readonly codePoints: Uint32Array;
  private i = 0;

  private readonly depthLimit: number;

  constructor(text: string, depthLimit = 96) {
    this.text = text;
    this.depthLimit = depthLimit;
    this.codePoints = new Uint32Array(text.length + 1);
    let points = 0;
    for (let k = 0; k < text.length; k++) {
      this.codePoints[k] = points;
      const c = text.charCodeAt(k);
      // A low surrogate after a high one is the same code point.
      if (!(isLow(c) && k > 0 && isHigh(text.charCodeAt(k - 1)))) points++;
      if (c === 10) this.lineStarts.push(k + 1);
      else if (c === 13 && text.charCodeAt(k + 1) !== 10) this.lineStarts.push(k + 1);
    }
    this.codePoints[text.length] = points;
    try {
      this.space();
      this.value("", 1);
      this.space();
      if (this.i < text.length) throw new SyntaxProblem("unexpected text after the JSON value", this.i);
    } catch (e) {
      if (!(e instanceof SyntaxProblem)) throw e;
      this.syntaxError = { message: e.message, position: this.position(e.index) };
    }
  }

  /** The position of `index` (a UTF-16 index into the text). */
  position(index: number): Position {
    let lo = 0;
    let hi = this.lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.lineStarts[mid]! <= index) lo = mid; else hi = mid - 1;
    }
    const at = Math.min(Math.max(index, 0), this.text.length);
    const column = this.codePoints[at]! - this.codePoints[this.lineStarts[lo]!]! + 1;
    return { line: lo + 1, column, index };
  }

  /**
   * Where `pointer` points: for an object member, its key, unless an
   * `offset` inside the string value is given, which points at that code
   * point of the decoded string. A pointer to something the text doesn't
   * have resolves to its nearest ancestor that it does (`exact: false`).
   * Undefined only for a malformed pointer.
   */
  locate(pointer: string, offset?: number | null): (Position & { exact: boolean }) | undefined {
    if (pointer !== "" && !pointer.startsWith("/")) return undefined;
    let path = pointer;
    let exact = true;
    let node = this.current(path);
    while (!node) {
      if (path === "") return undefined; // nothing scanned (the text is not JSON at all)
      path = path.slice(0, path.lastIndexOf("/"));
      exact = false;
      node = this.current(path);
    }
    if (exact && offset !== undefined && offset !== null && this.text[node.value] === "\"")
      return { ...this.position(this.stringIndex(node.value, offset)), exact };
    return { ...this.position(exact && node.key !== undefined ? node.key : node.value), exact };
  }

  /**
   * The node at `path`, unless it belongs to a member that a duplicate key
   * replaced: then an ancestor starts after it. Checked here, per lookup
   * (O(depth)), rather than by forgetting the replaced subtree during the
   * scan, which made repeated keys quadratic.
   */
  private current(path: string): Node | undefined {
    const node = this.nodes.get(path);
    if (!node) return undefined;
    for (let p = path; p !== ""; ) {
      p = p.slice(0, p.lastIndexOf("/"));
      const ancestor = this.nodes.get(p);
      if (!ancestor || ancestor.value > node.value) return undefined;
    }
    return node;
  }

  /** The UTF-16 index, in the raw text, of code point `offset` of the decoded string starting at `quote`. */
  private stringIndex(quote: number, offset: number): number {
    const t = this.text;
    let k = quote + 1;
    for (let left = offset; left > 0 && k < t.length && t[k] !== "\""; left--) {
      if (t[k] === "\\") {
        if (t[k + 1] === "u") {
          const unit = parseInt(t.slice(k + 2, k + 6), 16);
          const pair = isHigh(unit) && t[k + 6] === "\\" && t[k + 7] === "u" && isLow(parseInt(t.slice(k + 8, k + 12), 16));
          k += pair ? 12 : 6;
        } else {
          k += 2;
        }
      } else {
        k += isHigh(t.charCodeAt(k)) && isLow(t.charCodeAt(k + 1)) ? 2 : 1;
      }
    }
    return k;
  }

  private space(): void {
    while (this.i < this.text.length && WHITESPACE.has(this.text[this.i]!)) this.i++;
  }

  private value(pointer: string, depth: number, key?: number): void {
    const t = this.text;
    const start = this.i;
    this.nodes.set(pointer, { value: start, key });
    const c = t[start];
    if (c === "{" || c === "[") {
      if (depth > this.depthLimit && !this.tooDeep) this.tooDeep = this.position(start);
      if (depth > MAX_DEPTH) throw new SyntaxProblem("nested too deeply to map", start);
    }
    if (c === "{") {
      this.i++;
      this.space();
      if (t[this.i] === "}") { this.i++; return; }
      const seen = new Set<string>();
      for (;;) {
        this.space();
        if (t[this.i] !== "\"") throw new SyntaxProblem("expected a key in double quotes", this.i);
        const keyAt = this.i;
        const name = this.string();
        const child = `${pointer}/${name.replaceAll("~", "~0").replaceAll("/", "~1")}`;
        // A duplicate replaces the earlier member, as JSON.parse does (see `current`).
        if (seen.has(name) && this.duplicates.length < MAX_DUPLICATES) this.duplicates.push({ pointer: child, position: this.position(keyAt) });
        seen.add(name);
        this.space();
        if (t[this.i] !== ":") throw new SyntaxProblem("expected ':'", this.i);
        this.i++;
        this.space();
        this.value(child, depth + 1, keyAt);
        this.space();
        if (t[this.i] === ",") { this.i++; continue; }
        if (t[this.i] === "}") { this.i++; return; }
        throw new SyntaxProblem("expected ',' or '}'", this.i);
      }
    }
    if (c === "[") {
      this.i++;
      this.space();
      if (t[this.i] === "]") { this.i++; return; }
      for (let index = 0; ; index++) {
        this.space();
        this.value(`${pointer}/${index}`, depth + 1);
        this.space();
        if (t[this.i] === ",") { this.i++; continue; }
        if (t[this.i] === "]") { this.i++; return; }
        throw new SyntaxProblem("expected ',' or ']'", this.i);
      }
    }
    if (c === "\"") { this.string(); return; }
    LITERAL.lastIndex = start;
    const literal = LITERAL.exec(t);
    if (!literal) throw new SyntaxProblem(start >= t.length ? "unexpected end of the text" : "expected a JSON value", start);
    this.i += literal[0].length;
  }

  /** Scans a string at `this.i` (its opening quote) and returns it decoded. */
  private string(): string {
    const t = this.text;
    let k = this.i + 1;
    let decoded = "";
    for (;;) {
      if (k >= t.length) throw new SyntaxProblem("a string is not closed", this.i);
      const c = t[k]!;
      if (c === "\"") break;
      if (c.charCodeAt(0) < 0x20) throw new SyntaxProblem("a control character inside a string", k);
      if (c === "\\") {
        const e = t[k + 1];
        if (e === "u") {
          const hex = t.slice(k + 2, k + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new SyntaxProblem("a bad \\u escape", k);
          decoded += String.fromCharCode(parseInt(hex, 16));
          k += 6;
          continue;
        }
        const simple = ESCAPES[e ?? ""];
        if (simple === undefined) throw new SyntaxProblem("a bad escape", k);
        decoded += simple;
        k += 2;
        continue;
      }
      decoded += c;
      k++;
    }
    this.i = k + 1;
    return decoded;
  }
}

const ESCAPES: Record<string, string> = { "\"": "\"", "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

const isHigh = (unit: number) => unit >= 0xd800 && unit <= 0xdbff;
const isLow = (unit: number) => unit >= 0xdc00 && unit <= 0xdfff;
