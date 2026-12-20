// A QR decoder for tests, written from ISO/IEC 18004 independently of
// src/qr.ts: byte mode, any error correction level, versions 1 to 10, no
// error correction (a clean picture must have none to correct, so every
// block's syndromes are checked to be zero).

// Codewords per version, and per level (L, M, Q, H) the blocks as
// [count, data codewords] groups and the ECC codewords per block.
const TOTAL = [26, 44, 70, 100, 134, 172, 196, 242, 292, 346];
const BLOCKS: Record<string, [number, [number, number][]][]> = {
  L: [[7, [[1, 19]]], [10, [[1, 34]]], [15, [[1, 55]]], [20, [[1, 80]]], [26, [[1, 108]]], [18, [[2, 68]]], [20, [[2, 78]]], [24, [[2, 97]]], [30, [[2, 116]]], [18, [[2, 68], [2, 69]]]],
};
const LEVELS = ["M", "L", "H", "Q"]; // by the two format bits

// GF(256) with the QR polynomial x^8 + x^4 + x^3 + x^2 + 1.
const EXP: number[] = [], LOG: number[] = [];
for (let i = 0, x = 1; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11d; }
const gmul = (a: number, b: number) => (a && b ? EXP[(LOG[a] + LOG[b]) % 255] : 0);

/** Parses text drawn with half blocks: which modules are drawn as ink. */
export function parseText(text: string): boolean[][] {
  const rows: boolean[][] = [];
  for (const line of text.split("\n")) {
    const chars = [...line];
    if (chars.some((c) => !"█▀▄ ".includes(c))) throw new Error(`unexpected character in ${JSON.stringify(line)}`);
    rows.push(chars.map((c) => c === "█" || c === "▀"));
    rows.push(chars.map((c) => c === "█" || c === "▄"));
  }
  return rows;
}

/**
 * Decodes a module grid (true = drawn) whose light modules are the drawn
 * ones: finds the symbol inside the light quiet zone and returns its text.
 */
export function decodeLightInk(drawn: boolean[][]): string {
  // An odd number of rows leaves the last line's lower half undrawn: background, not symbol.
  const rows = drawn.at(-1)?.every((c) => !c) ? drawn.slice(0, -1) : drawn;
  const width = rows[0].length;
  if (rows.some((r) => r.length !== width)) throw new Error("rows differ in width");
  const dark = (x: number, y: number) => !rows[y][x];
  let top = Infinity, left = Infinity, bottom = -1, right = -1;
  for (let y = 0; y < rows.length; y++)
    for (let x = 0; x < width; x++)
      if (dark(x, y)) { top = Math.min(top, y); left = Math.min(left, x); bottom = Math.max(bottom, y); right = Math.max(right, x); }
  if (top < 1 || left < 1 || bottom > rows.length - 2 || right > width - 2) throw new Error("no light quiet zone around the symbol");
  const size = right - left + 1;
  if (size !== bottom - top + 1) throw new Error(`symbol is not square: ${size} by ${bottom - top + 1}`);
  return decode(Array.from({ length: size }, (_, y) => Array.from({ length: size }, (_, x) => dark(left + x, top + y))));
}

/** Decodes a square module grid (true = dark), quiet zone removed. */
export function decode(m: boolean[][]): string {
  const size = m.length, v = (size - 17) / 4;
  if (!Number.isInteger(v) || v < 1 || v > 10) throw new Error(`size ${size} is not a version 1 to 10 symbol`);
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]])
    for (let d = -3; d <= 3; d++)
      if (!m[cy - 3][cx + d] || !m[cy + 3][cx + d] || !m[cy + d][cx - 3] || !m[cy + d][cx + 3] || !m[cy][cx]) throw new Error("no finder pattern");

  // Format information, first copy, bits 14 (most significant) to 0.
  const fmtCells: [number, number][] = [];
  for (let i = 0; i <= 5; i++) fmtCells.push([8, i]);
  fmtCells.push([8, 7], [8, 8], [7, 8]);
  for (let i = 9; i < 15; i++) fmtCells.push([14 - i, 8]);
  let read = 0;
  fmtCells.forEach(([x, y], i) => { if (m[y][x]) read |= 1 << i; });
  let format = -1;
  for (let data = 0; data < 32; data++) {
    let r = data << 10;
    for (let bit = 14; bit >= 10; bit--) if (r & (1 << bit)) r ^= 0x537 << (bit - 10);
    if ((((data << 10) | r) ^ 0x5412) === read) format = data;
  }
  if (format < 0) throw new Error("format information does not decode");
  const level = LEVELS[format >> 3], mask = format & 7;
  const table = BLOCKS[level];
  if (!table) throw new Error(`level ${level} is not supported by this test decoder`);

  // Function modules: finders with separators and format areas, timing, alignment, version, dark module.
  const fn = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const mark = (x0: number, y0: number, w: number, h: number) => { for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) fn[y][x] = true; };
  mark(0, 0, 9, 9); mark(size - 8, 0, 8, 9); mark(0, size - 8, 9, 8);
  mark(6, 0, 1, size); mark(0, 6, size, 1);
  if (v >= 2) {
    const centres = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]][v - 1];
    for (const ax of centres) for (const ay of centres) {
      if ((ax === 6 && ay === 6) || (ax === 6 && ay === size - 7) || (ax === size - 7 && ay === 6)) continue;
      mark(ax - 2, ay - 2, 5, 5);
    }
  }
  if (v >= 7) { mark(size - 11, 0, 3, 6); mark(0, size - 11, 6, 3); }

  const masks = [
    (x: number, y: number) => (x + y) % 2 === 0, (_x: number, y: number) => y % 2 === 0,
    (x: number) => x % 3 === 0, (x: number, y: number) => (x + y) % 3 === 0,
    (x: number, y: number) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
    (x: number, y: number) => ((x * y) % 2) + ((x * y) % 3) === 0,
    (x: number, y: number) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
    (x: number, y: number) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
  ];
  // Codeword bits, in the zigzag from the bottom right, two columns at a time.
  const bits: number[] = [];
  let upward = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (let k = 0; k < size; k++) {
      const y = upward ? size - 1 - k : k;
      for (const x of [col, col - 1]) if (!fn[y][x]) bits.push((m[y][x] !== masks[mask](x, y)) ? 1 : 0);
    }
    upward = !upward;
  }
  const codewords: number[] = [];
  for (let i = 0; i + 8 <= bits.length && codewords.length < TOTAL[v - 1]; i += 8) codewords.push(parseInt(bits.slice(i, i + 8).join(""), 2));
  if (codewords.length !== TOTAL[v - 1]) throw new Error("wrong number of codewords");

  // De-interleave: data codewords column by column across blocks, then ECC the same way.
  const [ecc, groups] = table[v - 1];
  const sizes = groups.flatMap(([count, data]) => new Array<number>(count).fill(data));
  const blocks = sizes.map(() => [] as number[]);
  let k = 0;
  for (let i = 0; i < Math.max(...sizes); i++) sizes.forEach((n, b) => { if (i < n) blocks[b].push(codewords[k++]); });
  for (let i = 0; i < ecc; i++) blocks.forEach((b) => b.push(codewords[k++]));
  // Every syndrome is zero for an undamaged block: S_i = B(alpha^i), i = 0 to ecc - 1.
  for (const b of blocks)
    for (let i = 0; i < ecc; i++) {
      let s = 0;
      for (const c of b) s = gmul(s, EXP[i]) ^ c;
      if (s !== 0) throw new Error("error correction codewords do not match the data");
    }
  const data = blocks.flatMap((b, i) => b.slice(0, sizes[i]));

  const stream = data.flatMap((c) => [7, 6, 5, 4, 3, 2, 1, 0].map((i) => (c >> i) & 1));
  let p = 0;
  const take = (n: number) => { let r = 0; for (let i = 0; i < n; i++) r = (r << 1) | stream[p++]; return r; };
  if (take(4) !== 4) throw new Error("not byte mode");
  const length = take(v < 10 ? 8 : 16);
  const bytes = Array.from({ length }, () => take(8));
  if (p > stream.length) throw new Error("data runs past the end");
  return Buffer.from(bytes).toString("utf8");
}
