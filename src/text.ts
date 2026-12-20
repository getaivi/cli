// Text from the network or from files, made safe for a terminal.

// Control characters, C1 controls and bidirectional overrides, shown escaped.
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/**
 * Anything the phone, the API or a file supplied, made safe for a
 * terminal: no escape sequences can reach it. JSON output keeps the raw
 * values.
 */
export function safe(value: unknown): string {
  let text: string;
  if (typeof value === "string") text = value;
  else if (typeof value === "number" || typeof value === "boolean") text = String(value);
  else {
    try { text = JSON.stringify(value) ?? String(value); } catch { text = "?"; }
  }
  return text.replace(UNSAFE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
