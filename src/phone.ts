// What the connected phone says of itself in `ready`: its name, model and iOS version, and the Aivi build that draws the
// previews. It is informational, so the CLI shows whatever is there and
// leaves out a field that is missing, empty or of another shape. The text
// is raw, as the phone sent it: callers make it safe for a terminal
// (text.ts), as they do every value from the phone.
import type { PhoneInfo } from "./server.ts";
import { loadPairing, pairedPhone, type PairedPhone } from "./config.ts";
import { safe } from "./text.ts";

/** The phone a server's pairing was used by (`pairedWith` in `aivi pair --json` and setup's `steps.pair`). */
export interface PairedWith { name: string | null; model: string | null; connected: boolean }

/** What `ready` said, as far as it says it: an app may send no `app`, a field may be missing. */
export type PhoneSays = Partial<Pick<PhoneInfo, "device" | "app" | "features" | "confirmations">> | null | undefined;

/** The most characters of one field shown; the rest is cut. */
const MAX_FIELD = 64;

/**
 * One field of `device` or `app` as text: a string (or a number, from a
 * lenient reading of `build`), trimmed and at most 64 characters.
 * Undefined when it is missing, empty or of another type.
 */
export function infoText(value: unknown): string | undefined {
  const text = typeof value === "string" ? value.trim() : typeof value === "number" && Number.isFinite(value) ? String(value) : "";
  if (!text) return undefined;
  const chars = [...text];
  return chars.length > MAX_FIELD ? `${chars.slice(0, MAX_FIELD - 3).join("")}...` : text;
}

/** The Aivi on the phone: "Aivi 2.6.0 (1388)", "Aivi 2.6.0" or "Aivi build 1388"; undefined when `app` names neither. */
export function appName(phone: PhoneSays): string | undefined {
  const version = infoText(phone?.app?.version);
  const build = infoText(phone?.app?.build);
  if (version && build) return `Aivi ${version} (${build})`;
  if (version) return `Aivi ${version}`;
  if (build) return `Aivi build ${build}`;
  return undefined;
}

/**
 * How long the phone still saves and releases for this computer without
 * asking, in ms (Save and Release Without Asking, turned on in Aivi on the
 * phone). Undefined when it asks: it said so, its
 * time is up, or it never said (an app from before it always asks).
 */
export function withoutAsking(phone: PhoneSays, now = Date.now()): number | undefined {
  const c = phone?.confirmations;
  if (!c || c.ask !== false || typeof c.until !== "string") return undefined;
  const left = Date.parse(c.until) - now;
  return Number.isFinite(left) && left > 0 ? left : undefined;
}

/** A time left in hours and minutes, rounded up to the minute: "7 h 12 min", "45 min", "1 min". */
export function timeLeft(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  const h = Math.floor(minutes / 60), m = minutes % 60;
  return h ? (m ? `${h} h ${m} min` : `${h} h`) : `${m} min`;
}

/**
 * What the phone does before a save or release from this computer, for
 * `aivi status` and `aivi serve`: undefined until the phone says.
 */
export function confirmationsText(phone: PhoneSays, now = Date.now()): string | undefined {
  if (!phone?.confirmations) return undefined;
  const left = withoutAsking(phone, now);
  return left === undefined
    ? "saves and releases: asked on the phone"
    : `saves and releases: without asking for ${timeLeft(left)} more (Save and Release Without Asking, on in Aivi on the phone)`;
}

/** The phone's name, else its model, else `fallback`. */
export function phoneName(phone: PhoneSays, fallback = "the phone"): string {
  return infoText(phone?.device?.name) ?? infoText(phone?.device?.model) ?? fallback;
}

/**
 * The phone named once with the Aivi that draws on it and its iOS, as far
 * as it said them: "Sam's iPhone (Aivi 2.6.0 (1388), iOS 27.0.1)".
 */
export function phoneWithApp(phone: PhoneSays, fallback = "the phone"): string {
  const more = [appName(phone), infoText(phone?.device?.system)].filter((x): x is string => x !== undefined);
  const name = phoneName(phone, fallback);
  return more.length ? `${name} (${more.join(", ")})` : name;
}

/** The phone as a preview answer names it: which renderer answered. */
export interface PhoneBrief { name?: string; aivi?: string; system?: string }

/**
 * The phone as the JSON answers of `render`, `dev` and `eval` name it: its
 * name (else its model), the Aivi that drew the answer ("2.6.0 (1394)") and
 * its system ("iOS 27.0.1"), each as far as it said it. The rest of what it
 * said (its address, protocol, features, what it reads for this computer)
 * is in `aivi status --json`.
 */
export function phoneBrief(phone: PhoneSays): PhoneBrief {
  const version = infoText(phone?.app?.version);
  const build = infoText(phone?.app?.build);
  const aivi = version && build ? `${version} (${build})` : version ?? (build ? `build ${build}` : undefined);
  const name = infoText(phone?.device?.name) ?? infoText(phone?.device?.model);
  const system = infoText(phone?.device?.system);
  return { ...(name ? { name } : {}), ...(aivi ? { aivi } : {}), ...(system ? { system } : {}) };
}

/**
 * The start of a message that the phone's Aivi can't do something, naming
 * the build it runs when it said: "the connected phone runs Aivi 2.6.0
 * (1388), which", else "the connected phone's Aivi". `who` is the phone.
 */
export function phoneAivi(phone: PhoneSays, who = "the connected phone"): string {
  const app = appName(phone);
  return app ? `${who} runs ${app}, which` : `${who}'s Aivi`;
}

/**
 * The phone this server's pairing was used by: the one connected now, else
 * the last one that connected (saved with the pairing). Null before any.
 */
export function pairedWith(s: { phone: PhoneInfo | null }, saved: () => PairedPhone | undefined = () => loadPairing()?.phone): PairedWith | null {
  const now = s.phone ? pairedPhone(s.phone.device) : undefined;
  if (s.phone) return { name: now?.name ?? null, model: now?.model ?? null, connected: true };
  let known: PairedPhone | undefined;
  try { known = saved(); } catch { /* no saved pairing to read: nothing to say */ }
  return known ? { name: known.name ?? null, model: known.model ?? null, connected: false } : null;
}

/** `Already paired with "iPhone 18 Pro": no need to scan. ...` */
export function alreadyPaired(p: PairedWith): string {
  const who = p.name ?? p.model;
  const phone = who ? `"${safe(who)}"` : "a phone";
  return p.connected
    ? `Already paired with ${phone}, connected now: no need to scan.`
    : `Already paired with ${phone}: no need to scan. Open Template Preview in Aivi (Develop > Open Template Preview) and it connects.`;
}
