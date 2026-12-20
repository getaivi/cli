// The JSON answers of `aivi render`, `aivi dev` and `aivi eval`, sized for
// an agent's context window, which pays for them on every iteration: what
// is the same for every render is said once, at the top, and what differs
// stays where it is. Nothing an agent reads is lost.
//
//   report.lets          the root lets as the first render evaluates them
//   renders[].lets       only the lets whose result differs in that render
//   phone                name, aivi and system (the rest: `aivi status --json`)
//   scenarios[]          session, onScreen and phone once, beside the list

/** `value` as JSON with every object's keys sorted: the phone sends an object's keys in any order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * `report` with the root lets said once (the phone sends them in
 * every render): `report.lets` as the first render that has lets evaluates
 * them, and each render's `lets` only the entries whose result (value, type,
 * steps or error) differs there, such as a let that reads `$family`; a
 * render where none differs has no `lets`. The pictures of the whole Island
 * evaluate none, as before. Any other report is returned as it is.
 */
export function shareLets(report: unknown): unknown {
  if (!isObject(report) || !Array.isArray(report.renders) || "lets" in report) return report;
  const renders = report.renders;
  const first = renders.find((r): r is Record<string, unknown> => isObject(r) && Array.isArray(r.lets));
  if (!first) return report;
  const shared = first.lets as unknown[];
  const byName = new Map<string, string>();
  for (const l of shared) if (isObject(l) && typeof l.name === "string") byName.set(l.name, canonical(l));
  const compact = renders.map((r) => {
    if (!isObject(r) || !Array.isArray(r.lets)) return r;
    const { lets, ...rest } = r;
    const differ = (lets as unknown[]).filter((l) => !isObject(l) || typeof l.name !== "string" || byName.get(l.name) !== canonical(l));
    return differ.length ? { ...rest, lets: differ } : rest;
  });
  const { renders: _, ...rest } = report;
  return { ...rest, lets: shared, renders: compact };
}

/**
 * `entries` with each of `keys` said once: `shared` has the first entry's
 * value, and an entry keeps a key only where its value differs (a phone
 * that changed during a sweep of scenarios). A key no entry has is left out.
 */
export function hoist(entries: Record<string, unknown>[], keys: string[]): { shared: Record<string, unknown>; entries: Record<string, unknown>[] } {
  const shared: Record<string, unknown> = {};
  for (const key of keys) if (entries.length && key in entries[0]!) shared[key] = entries[0]![key];
  const out = entries.map((e) => {
    const kept: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(e)) if (!(k in shared) || canonical(v) !== canonical(shared[k])) kept[k] = v;
    return kept;
  });
  return { shared, entries: out };
}
