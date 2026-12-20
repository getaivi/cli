// Pieces of `aivi templates`, `aivi versions` and `aivi pull` 
// that need neither the API nor the phone: picking a version, telling
// breaking releases apart, naming files, laying out a table.

/** A version as the API lists it (`version-list` items, `template.versions`). */
export interface VersionInfo {
  id: string;
  number: string | null;
  released: boolean;
  created_at?: string;
  released_at?: string | null;
  hash?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMBER = /^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})$/;

/** The versions of a listing that have the fields this file relies on; anything else is dropped. */
export function versionsOf(items: unknown): VersionInfo[] {
  return (Array.isArray(items) ? items : []).filter((v): v is VersionInfo =>
    !!v && typeof v === "object" && typeof (v as VersionInfo).id === "string" && UUID.test((v as VersionInfo).id) &&
    typeof (v as VersionInfo).released === "boolean" &&
    ((v as VersionInfo).number === null || (typeof (v as VersionInfo).number === "string" && NUMBER.test((v as VersionInfo).number!))));
}

/**
 * Whether each released version broke the contract of the one released
 * before it. Numbers are computed from the contract (`major.minor`) at
 * release time: a breaking release starts a new major, so a major larger
 * than the previous release's is a breaking one. "Before" is release
 * order, not creation order: an older draft can be released after a newer
 * one. Releases are ordered by their number, which only grows from one
 * release to the next, and by `released_at` between equal numbers. The
 * first release and drafts are null (nothing to break, or not released).
 * The answer keeps the order of `versions` (newest created first, as the
 * API lists them).
 */
export function withBreaking<V extends VersionInfo>(versions: V[]): (V & { breaking: boolean | null })[] {
  const out = versions.map((v) => ({ ...v, breaking: null as boolean | null }));
  const parts = (n: string) => n.split(".").map(Number) as [number, number];
  const released = out.filter((v) => v.released && v.number !== null).sort((a, b) => {
    const [am, an] = parts(a.number!);
    const [bm, bn] = parts(b.number!);
    return am - bm || an - bn || String(a.released_at ?? "").localeCompare(String(b.released_at ?? ""));
  });
  let previousMajor: number | undefined;
  for (const v of released) {
    const major = parts(v.number!)[0];
    v.breaking = previousMajor === undefined ? null : major > previousMajor;
    previousMajor = major;
  }
  return out;
}

/**
 * The version `spec` names among `versions` (newest first): nothing or
 * `latest` is the newest (a draft when one was saved after the last
 * release), `released` the released one (`releasedId`), `1.2` that
 * number, or a version id. Undefined when none matches.
 */
export function pickVersion(versions: VersionInfo[], spec: string | undefined, releasedId: string | null): VersionInfo | undefined {
  if (spec === undefined || spec === "latest") return versions[0];
  if (spec === "released") return releasedId === null ? undefined : versions.find((v) => v.id === releasedId);
  if (NUMBER.test(spec)) return versions.find((v) => v.number === spec);
  if (UUID.test(spec)) return versions.find((v) => v.id.toLowerCase() === spec.toLowerCase());
  return undefined;
}

/** What `--version` takes. */
export function isVersionSpec(spec: string): boolean {
  return spec === "latest" || spec === "released" || NUMBER.test(spec) || UUID.test(spec);
}

/** The file a template is pulled into without `--out`: its name, lower case, with dashes (`Office air` is `office-air.json`). */
export function fileNameFor(name: string): string {
  const slug = name.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64).replace(/-+$/, "");
  return `${slug || "template"}.json`;
}

/** Where the sample values of `file` go: `card.json` has `card.values.json` (as `--values` reads them). */
export function valuesPathFor(file: string): string {
  return `${file.replace(/\.json$/i, "")}.values.json`;
}

/** Rows as columns padded to their widest cell, two spaces apart. */
export function table(rows: string[][]): string[] {
  const widths: number[] = [];
  for (const row of rows) row.forEach((cell, k) => { widths[k] = Math.max(widths[k] ?? 0, [...cell].length); });
  return rows.map((row) => row.map((cell, k) => (k === row.length - 1 ? cell : cell + " ".repeat(widths[k]! - [...cell].length))).join("  ").trimEnd());
}

/** `fn` over `items`, at most `limit` at a time, answers in order. */
export async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const k = next++;
      out[k] = await fn(items[k]!);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

/** A timestamp as `2026-11-22 14:05` (UTC), or `-`. */
export function shortTime(value: unknown): string {
  const date = typeof value === "string" ? new Date(value) : undefined;
  if (!date || Number.isNaN(date.getTime())) return "-";
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(date.toISOString());
  return m ? `${m[1]} ${m[2]}` : "-";
}
