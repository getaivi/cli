// A template's default values:
// what `aivi render` and `aivi dev` draw with when no --values file is
// given, the template's own sample values. They are the `values` of the
// default scenario: the one root `default_scenario` names, else the only
// scenario. The app's renderer is the authority; the vectors in
// test/fixtures/spec/vectors/templates/defaults.json keep this the same
// (test/defaults.test.ts).
// `--scenario NAME` draws another scenario the way the template language
// says a tool does: its values over the default values, at its own `at`, with
// the age its `system` gives the values (`$updated_at`, `$stale_after`,
// `$stale`), which the phone works out at the draft's `$now`.
//
// The default is named, so the order of `scenarios` does not matter.
// Values are copied onto objects without a prototype, so an input named
// `__proto__` is an input like any other.

type Plain = null | boolean | number | string | Plain[] | { [key: string]: Plain };

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A JSON value with every object rebuilt without a prototype. */
function plain(v: unknown): Plain {
  if (Array.isArray(v)) return v.map(plain);
  if (isObject(v)) {
    const out = Object.create(null) as { [key: string]: Plain };
    for (const k of Object.keys(v)) out[k] = plain(v[k]);
    return out;
  }
  return v as Plain;
}

/** The default scenario: the one `default_scenario` names, else the only one; undefined when there is none. */
function defaultScenario(template: unknown): unknown {
  if (!isObject(template)) return undefined;
  const scenarios = template.scenarios;
  if (!isObject(scenarios)) return undefined;
  const has = (k: string) => Object.prototype.hasOwnProperty.call(scenarios, k);
  const name = template.default_scenario;
  if (typeof name === "string") return has(name) ? scenarios[name] : undefined;
  if (name !== undefined) return undefined;
  const names = Object.keys(scenarios);
  return names.length === 1 ? scenarios[names[0]] : undefined;
}

/** The default values of a template: its default scenario's `values`, else none. */
export function defaultValues(template: unknown): { [key: string]: Plain } {
  const scenario = defaultScenario(template);
  const values = isObject(scenario) ? scenario.values : undefined;
  return plain(isObject(values) ? values : {}) as { [key: string]: Plain };
}

/** The default instant as written: the default scenario's `at`; undefined when it is not a string. */
export function defaultInstant(template: unknown): string | undefined {
  const scenario = defaultScenario(template);
  const at = isObject(scenario) ? scenario.at : undefined;
  return typeof at === "string" ? at : undefined;
}

/**
 * A scenario's `system` as a draft carries it: how old the drawn values are. `updated_ago`: pushed this
 * many seconds before `$now`; `stale_after`: `$stale_after`.
 */
export interface ScenarioSystem {
  updated_ago?: number;
  stale_after?: number;
}

/** The ranges the template language gives a scenario's `system` members: whole seconds. */
export const SYSTEM_RANGES = { updated_ago: [0, 31_536_000], stale_after: [60, 604_800] } as const;

/** Whether `v` is a whole number of seconds in `key`'s range. */
function inRange(key: keyof typeof SYSTEM_RANGES, v: unknown): v is number {
  const [low, high] = SYSTEM_RANGES[key];
  return typeof v === "number" && Number.isInteger(v) && v >= low && v <= high;
}

/**
 * Whether `v` is a `system` a draft may carry: an object of `updated_ago`
 * and `stale_after` only, each whole seconds in its range.
 */
export function isScenarioSystem(v: unknown): v is ScenarioSystem {
  if (!isObject(v)) return false;
  return Object.keys(v).every((k) => (k === "updated_ago" || k === "stale_after") && inRange(k, v[k]));
}

/**
 * A scenario's `system` as the draft sends it: the members that are whole
 * seconds in range; undefined when the scenario has no `system` object.
 * A malformed member is left out here: the phone validates the template
 * and says where it is wrong, in the file.
 */
function systemOf(scenario: unknown): ScenarioSystem | undefined {
  if (!isObject(scenario) || !isObject(scenario.system)) return undefined;
  const s = scenario.system;
  return { ...(inRange("updated_ago", s.updated_ago) ? { updated_ago: s.updated_ago } : {}), ...(inRange("stale_after", s.stale_after) ? { stale_after: s.stale_after } : {}) };
}

/** The default scenario's `system`: drawn with the default values; undefined when it has none. */
export function defaultSystem(template: unknown): ScenarioSystem | undefined {
  return systemOf(defaultScenario(template));
}

/**
 * Whether any scenario of `template` has `system`: an Aivi from before it
 * refuses the whole template (`field.unknown`), whichever scenario is
 * drawn.
 */
export function hasScenarioSystem(template: unknown): boolean {
  if (!isObject(template) || !isObject(template.scenarios)) return false;
  const scenarios = template.scenarios;
  return Object.keys(scenarios).some((k) => isObject(scenarios[k]) && Object.prototype.hasOwnProperty.call(scenarios[k], "system"));
}

/** The names of a template's scenarios; empty when it has none. */
export function scenarioNames(template: unknown): string[] {
  return isObject(template) && isObject(template.scenarios) ? Object.keys(template.scenarios) : [];
}

/** A scenario as a tool draws it: the values and the instant to draw them at. */
export interface ScenarioDraft {
  name: string;
  values: { [key: string]: Plain };
  /** The scenario's `at`, else the default instant, as written; undefined when neither is a string. */
  at?: string;
  /** The scenario's own `system` (never the default scenario's); undefined when it has none. */
  system?: ScenarioSystem;
}

/**
 * The scenario `name` drawn as the template language says a tool
 * draws one: `base` (the default values, or a values file's) with each
 * root input the scenario sets replaced by the scenario's value, in place,
 * and the rest as they were; at the scenario's `at`, else the default
 * instant, with the scenario's own `system` (none of the default
 * scenario's). Only declared root inputs are taken from the scenario, as the
 * app's renderer takes them, so the phone, which compares the
 * two, finds the same values. Undefined when the template has no scenario
 * of that name (compared as written, code unit by code unit).
 */
export function scenarioDraft(template: unknown, name: string, base: unknown): ScenarioDraft | undefined {
  if (!isObject(template) || !isObject(template.scenarios) || !Object.prototype.hasOwnProperty.call(template.scenarios, name)) return undefined;
  const scenario = template.scenarios[name];
  const set = isObject(scenario) && isObject(scenario.values) ? scenario.values : {};
  const inputs = isObject(template.inputs) && isObject(template.inputs.properties) ? template.inputs.properties : {};
  const declared = (k: string) => Object.prototype.hasOwnProperty.call(inputs, k);
  const has = (o: Record<string, unknown>, k: string) => Object.prototype.hasOwnProperty.call(o, k);
  const original = isObject(base) ? base : {};
  const values = Object.create(null) as { [key: string]: Plain };
  for (const k of Object.keys(original)) values[k] = plain(declared(k) && has(set, k) ? set[k] : original[k]);
  for (const k of Object.keys(set)) if (declared(k) && !has(original, k)) values[k] = plain(set[k]);
  const own = isObject(scenario) && typeof scenario.at === "string" ? scenario.at : undefined;
  const at = own ?? defaultInstant(template);
  const system = systemOf(scenario);
  return { name, values, ...(at === undefined ? {} : { at }), ...(system === undefined ? {} : { system }) };
}
