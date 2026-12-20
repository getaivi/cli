// Sample pictures (the preview protocol's `samples`): a
// scenario names a picture next to the template as `"sample:cover.jpg"`.
// The phone draws previews with the file itself, and when it saves the
// template it uploads each picture and saves the template with their Aivi
// media URLs in place of the references. Nothing here talks to the API.
//
// Asset files (the preview protocol's feature `assets`): root `assets` names a PNG next to the template as
// `{"file": "cat.png"}`. They travel in the same `samples` map, by file
// name, and the phone uploads them as assets when it saves. A file that is
// both a sample picture and an asset is one entry.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";

/** A sample reference, on the raw string: the same pattern as the spec, the core and the backend. */
export const SAMPLE_REFERENCE = /^sample:[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.(png|jpg|jpeg|webp)$/;
/** The name in a reference (the part after `sample:`), when the string is one. */
export const sampleName = (text: string): string | undefined => (SAMPLE_REFERENCE.test(text) ? text.slice("sample:".length) : undefined);

/** At most this many pictures per template (and per draft). */
export const MAX_SAMPLES = 8;
/** The largest picture file, in bytes. */
export const SAMPLE_BYTES = 4 * 1024 * 1024;
/** The raw bytes of one `sample` message. */
export const SAMPLE_CHUNK = 256 * 1024;

/** An asset's `file`, on the raw string: the pattern the template language gives it. */
export const ASSET_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.png$/;
/** At most this many asset files per template (the language's 8 assets). */
export const MAX_ASSETS = 8;
/** The largest asset file, in bytes (the upload's limit in Aivi's API). */
export const ASSET_BYTES = 512 * 1024;
/**
 * An asset file larger than this may store larger than the upload's limit
 * on the stored lossless WebP (128 KiB): warned about, not refused.
 * The phone finds out only when it saves.
 */
export const ASSET_WARN_BYTES = 128 * 1024;
/** At most this many entries in one `samples` map: 8 sample pictures and 8 assets. */
export const MAX_ENTRIES = MAX_SAMPLES + MAX_ASSETS;
/** The files of one draft or save, all together, in bytes (what the phone keeps). */
export const TOTAL_BYTES = 32 * 1024 * 1024;

const MAX_DEPTH = 64;

/** Every reference among the strings in `value`, at any depth, in the order met. */
export function referencesIn(value: unknown, into: string[] = [], depth = 0): string[] {
  if (depth > MAX_DEPTH) return into;
  if (typeof value === "string") {
    const name = sampleName(value);
    if (name !== undefined && !into.includes(name)) into.push(name);
  } else if (Array.isArray(value)) {
    for (const v of value) referencesIn(v, into, depth + 1);
  } else if (value && typeof value === "object") {
    for (const v of Object.values(value)) referencesIn(v, into, depth + 1);
  }
  return into;
}

/** The references in a template's scenarios (`scenarios[*].values`, whatever the inputs' schemas say). */
export function scenarioReferences(template: unknown): string[] {
  const out: string[] = [];
  if (!template || typeof template !== "object" || Array.isArray(template)) return out;
  const scenarios = (template as Record<string, unknown>).scenarios;
  if (!scenarios || typeof scenarios !== "object" || Array.isArray(scenarios)) return out;
  for (const scenario of Object.values(scenarios)) {
    if (scenario && typeof scenario === "object" && !Array.isArray(scenario)) referencesIn((scenario as Record<string, unknown>).values, out);
  }
  return out;
}

/** An asset of root `assets` that names a file: its id and the file's name. */
export interface AssetFile { id: string; name: string }

/**
 * The asset files `template` names: each object of root `assets` whose
 * `file` is a literal string of the file pattern, in the order met. Any
 * other `file` (an expression, a path, another format) names no file here:
 * the phone's validator reports it (`asset.source`). `media` is ignored.
 */
export function assetFiles(template: unknown): AssetFile[] {
  const out: AssetFile[] = [];
  if (!template || typeof template !== "object" || Array.isArray(template)) return out;
  const assets = (template as Record<string, unknown>).assets;
  if (!assets || typeof assets !== "object" || Array.isArray(assets)) return out;
  for (const [id, asset] of Object.entries(assets)) {
    if (!asset || typeof asset !== "object" || Array.isArray(asset)) continue;
    const file = (asset as Record<string, unknown>).file;
    if (typeof file === "string" && ASSET_FILE.test(file)) out.push({ id, name: file });
  }
  return out;
}

/**
 * Whether `template` has an asset with a `file` member of any value: such
 * a template is saved only through the phone, which resolves (or, for a
 * name that is no file name, refuses) it. `assetFiles` gives the ones that
 * name a file.
 */
export function hasAssetFile(template: unknown): boolean {
  if (!template || typeof template !== "object" || Array.isArray(template)) return false;
  const assets = (template as Record<string, unknown>).assets;
  if (!assets || typeof assets !== "object" || Array.isArray(assets)) return false;
  return Object.values(assets).some((a) => !!a && typeof a === "object" && !Array.isArray(a) && "file" in a);
}

/**
 * The files of a request with each marked as the template (and a draft's
 * values) say, never as the caller said: a file the template's assets
 * name is an asset, and a sample picture too only when a scenario or the
 * values name it; every asset file must be in the list. Refused
 * (`invalid_request`): a file marked as an asset the template doesn't
 * declare, and an asset file left out. So a caller of the control API
 * can't send an asset as a sample picture (past the asset's limit, or to an
 * app without assets), nor a sample picture as an asset alone (past the 8).
 */
export function assetsAsDeclared(files: SampleFile[] | undefined, template: unknown, values?: unknown): SampleFile[] | undefined {
  const declared = new Set(assetFiles(template).map((a) => a.name));
  const referenced = scenarioReferences(template);
  if (values !== undefined) referencesIn(values, referenced);
  const out = (files ?? []).map((f): SampleFile => {
    if (declared.has(f.name)) return { name: f.name, path: f.path, asset: true, ...(referenced.includes(f.name) ? {} : { sample: false as const }) };
    if (isAsset(f)) throw new SampleError("invalid_request", `${f.name} is sent as an asset file, but the template's assets don't name it`);
    return f;
  });
  for (const name of declared) {
    if (!out.some((f) => f.name === name)) throw new SampleError("invalid_request", `the template's assets name ${name}, but the request doesn't send it: send it with the request (an older aivi doesn't: update it)`);
  }
  return out.length ? out : files;
}

/**
 * A picture file a draft or a save names: its name and where it is.
 * `asset`: an asset file (also a sample picture unless `sample` is false).
 * Without `asset`, a sample picture.
 */
export interface SampleFile { name: string; path: string; asset?: true; sample?: false }

/** Whether `f` counts as a sample picture, and as an asset. */
export const isSample = (f: SampleFile) => f.sample !== false;
export const isAsset = (f: SampleFile) => f.asset === true;

/** A file that can't be a sample picture: a code for --json and a message. */
export class SampleError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * The files the references in `template` (its scenarios) and `values` (a
 * values file, drawn in previews only) name: each next to the template
 * file. Refused before anything is sent: more than `MAX_SAMPLES`, and a
 * file that is missing or can't be a picture.
 */
export function sampleFiles(template: unknown, templatePath: string, values?: unknown): SampleFile[] {
  const names = scenarioReferences(template);
  if (values !== undefined) referencesIn(values, names);
  if (names.length > MAX_SAMPLES)
    throw new SampleError("too_many_samples", `the template names ${names.length} sample pictures; at most ${MAX_SAMPLES}`);
  const assets = [...new Set(assetFiles(template).map((a) => a.name))];
  if (assets.length > MAX_ASSETS)
    throw new SampleError("too_many_assets", `the template's assets name ${assets.length} files; at most ${MAX_ASSETS}`);
  const folder = dirname(resolve(templatePath));
  const files: SampleFile[] = names.map((name) => ({ name, path: join(folder, name), ...(assets.includes(name) ? { asset: true as const } : {}) }));
  for (const name of assets) if (!names.includes(name)) files.push({ name, path: join(folder, name), asset: true, sample: false });
  let total = 0;
  for (const f of files) total += readSample(f).length;
  checkTotal(total);
  return files;
}

/** Refuses files that add up to more than `TOTAL_BYTES`. */
function checkTotal(total: number): void {
  if (total > TOTAL_BYTES)
    throw new SampleError("invalid_request", `the template's picture files add up to ${total} bytes; a draft or a save takes at most ${TOTAL_BYTES} bytes (32 MiB)`);
}

/** An asset file over `ASSET_WARN_BYTES`: the asset ids that name it, the file and its size. */
export interface LargeAsset { assets: string[]; file: string; bytes: number; message: string }

/**
 * The asset files of `template` larger than `ASSET_WARN_BYTES`, by their
 * size on disk (a missing or unreadable file is left to the draft or the
 * save, which say why). A warning, never a refusal.
 */
export function largeAssets(template: unknown, templatePath: string): LargeAsset[] {
  const folder = dirname(resolve(templatePath));
  const byFile = new Map<string, string[]>();
  for (const a of assetFiles(template)) byFile.set(a.name, [...(byFile.get(a.name) ?? []), a.id]);
  const out: LargeAsset[] = [];
  for (const [file, ids] of byFile) {
    let bytes: number;
    try {
      const st = lstatSync(join(folder, file));
      if (!st.isFile()) continue;
      bytes = st.size;
    } catch { continue; }
    if (bytes <= ASSET_WARN_BYTES || bytes > ASSET_BYTES) continue;
    out.push({
      assets: ids, file, bytes,
      message: `asset ${ids.join(", ")}: ${file} is ${Math.ceil(bytes / 1024)} KiB; Aivi stores an asset losslessly in at most 128 KiB, so a file over 128 KiB may be refused when you save (media_invalid): use fewer colours or fewer pixels`,
    });
  }
  return out;
}

const MAGIC: Record<string, (b: Buffer) => boolean> = {
  png: (b) => b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  jpg: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  jpeg: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  webp: (b) => b.length >= 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP",
};

/**
 * One picture file's bytes: opened without following a symlink, a regular
 * file of at most `SAMPLE_BYTES` (an asset file: `ASSET_BYTES`, and a PNG),
 * its first bytes those of the format its extension names.
 */
export function readSample(file: SampleFile): Buffer {
  const asset = isAsset(file);
  // An asset's codes and limit; a file that is both is held to the asset's, the stricter.
  const errorCode = (what: "file_missing" | "unsupported" | "too_large") => `${asset ? "asset" : "sample"}_${what}`;
  const label = asset ? `asset file ${file.name}` : `sample:${file.name}`;
  const limit = asset ? ASSET_BYTES : SAMPLE_BYTES;
  const limitSaid = asset ? `${ASSET_BYTES} bytes (512 KiB)` : `${SAMPLE_BYTES} bytes (4 MiB)`;
  const ext = file.name.slice(file.name.lastIndexOf(".") + 1).toLowerCase();
  const magic = asset ? (ext === "png" ? MAGIC.png : undefined) : MAGIC[ext];
  if (!magic) throw new SampleError(errorCode("unsupported"), asset ? `${label}: an asset is a .png file` : `${label}: Aivi takes .png, .jpg, .jpeg and .webp pictures`);
  if (constants.O_NOFOLLOW === undefined) {
    // No O_NOFOLLOW (Windows): look first, and refuse a link the same way.
    let link = false;
    try { link = lstatSync(file.path).isSymbolicLink(); } catch { /* the open reports it */ }
    if (link) throw new SampleError(errorCode("unsupported"), `${label}: ${file.path} is a symlink; put the picture itself next to the template`);
  }
  let fd: number;
  try {
    fd = openSync(file.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new SampleError(errorCode("file_missing"), `${label}: no file ${file.path} next to the template`);
    if (code === "ELOOP") throw new SampleError(errorCode("unsupported"), `${label}: ${file.path} is a symlink; put the picture itself next to the template`);
    throw new SampleError(errorCode("unsupported"), `${label}: cannot read ${file.path}: ${(e as Error).message}`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new SampleError(errorCode("unsupported"), `${label}: ${file.path} is not a regular file`);
    if (st.size > limit) throw new SampleError(errorCode("too_large"), `${label}: ${file.path} is ${st.size} bytes; ${asset ? "an asset" : "a picture"} may be at most ${limitSaid}: export it smaller`);
    const buf = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < buf.length) {
      const n = readSync(fd, buf, size, buf.length - size, null);
      if (n === 0) break;
      size += n;
    }
    if (size > limit) throw new SampleError(errorCode("too_large"), `${label}: ${file.path} is larger than ${limitSaid}: export it smaller`);
    const bytes = buf.subarray(0, size);
    if (!magic(bytes)) throw new SampleError(errorCode("unsupported"), `${label}: ${file.path} is not a ${ext === "jpg" ? "JPEG" : ext.toUpperCase()} file (its content doesn't match its extension)`);
    return Buffer.from(bytes);
  } finally {
    closeSync(fd);
  }
}

export const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** What a draft or a save says about its pictures: `{name: {sha256, bytes}}`. */
export type SampleMap = Record<string, { sha256: string; bytes: number }>;

/** The map, from the files as they are now; and each hash's file. */
export function describeSamples(files: SampleFile[]): { map: SampleMap; byHash: Map<string, SampleFile> } {
  const map: SampleMap = {};
  const byHash = new Map<string, SampleFile>();
  checkCounts(files);
  let total = 0;
  for (const f of files) {
    const bytes = readSample(f);
    total += bytes.length;
    checkTotal(total);
    const sha256 = sha256Hex(bytes);
    map[f.name] = { sha256, bytes: bytes.length };
    if (!byHash.has(sha256)) byHash.set(sha256, f);
  }
  return { map, byHash };
}

/** Refuses more than 8 sample pictures, 8 asset files or 16 entries, and a name twice. */
function checkCounts(files: SampleFile[]): void {
  if (files.length > MAX_ENTRIES) throw new SampleError("invalid_request", `at most ${MAX_ENTRIES} picture files (${MAX_SAMPLES} sample pictures and ${MAX_ASSETS} assets)`);
  if (files.filter(isSample).length > MAX_SAMPLES) throw new SampleError("invalid_request", `at most ${MAX_SAMPLES} sample pictures`);
  if (files.filter(isAsset).length > MAX_ASSETS) throw new SampleError("invalid_request", `at most ${MAX_ASSETS} asset files`);
  if (new Set(files.map((f) => f.name)).size !== files.length) throw new SampleError("invalid_request", "each picture file is named once (a file that is a sample picture and an asset is one entry)");
}

/** A `{name, path, asset?, sample?}` list from the control API, checked. */
export function checkSampleFiles(value: unknown): SampleFile[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_ENTRIES) throw new SampleError("invalid_request", `samples must be a list of at most ${MAX_ENTRIES} {name, path}`);
  const files = value.map((v): SampleFile => {
    const f = v as Record<string, unknown>;
    if (!f || typeof f.name !== "string" || sampleName(`sample:${f.name}`) === undefined || typeof f.path !== "string" || !f.path)
      throw new SampleError("invalid_request", "each sample is {name, path}, the name as a sample reference spells it");
    if (f.asset !== undefined && f.asset !== true) throw new SampleError("invalid_request", "asset is true or absent");
    if (f.sample !== undefined && (f.sample !== false || f.asset !== true)) throw new SampleError("invalid_request", "sample is false or absent, false only for an asset");
    if (f.asset === true && !ASSET_FILE.test(f.name)) throw new SampleError("invalid_request", "an asset file is named with letters, digits, dots, dashes and underscores, ending in .png");
    return { name: f.name, path: f.path, ...(f.asset === true ? { asset: true as const } : {}), ...(f.sample === false ? { sample: false as const } : {}) };
  });
  checkCounts(files);
  return files;
}
