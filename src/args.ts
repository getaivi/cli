// Command lines, read with node:util's parseArgs and checked before anything
// runs. Its errors are said in aivi's words, with the closest flag of that
// command: `unknown flag "--famly" for \`aivi render\`; did you mean
// \`--family\`?`. A value from a closed set (--mode light|dark, a family, a
// scenario of the template) gets the closest one the same way.
//
// A suggestion is only ever suggested, never run. `next` follows the rule the
// guide gives agents: for a command that only reads or draws a preview
// (REPEATABLE), the command line as run with only the fix; for any other,
// its help, so a guessed flag never saves, releases or overwrites anything.
import { parseArgs, type ParseArgsConfig } from "node:util";
import { quoteArg, suggest } from "./commands.ts";

type Options = NonNullable<ParseArgsConfig["options"]>;

/** The binary these messages name: `aivi`, or `aivi-staff` for Aivi's staff CLI, which reads flags the same way. */
let program = "aivi";
export function setProgram(name: string): void {
  program = name;
}

export interface Parsed { values: Record<string, string | boolean | string[] | undefined>; positionals: string[] }

/** A command line that doesn't parse: what is wrong, and the command to run next. */
export class FlagError extends Error {
  readonly next: string;
  constructor(message: string, next: string) {
    super(message);
    this.next = next;
  }
}

/**
 * The commands whose command line, run again with one mistake fixed, is a
 * safe `next`: they read, or draw a preview. `dev` too: it is the watch
 * the agent started, again (a renamed scenario on a save, a mistyped flag),
 * and it starts a server only where the line as typed would have. Not
 * anything that saves, releases, writes a file the person did not name or
 * starts a server on its own (`serve`, `pair`).
 */
export const REPEATABLE = new Set([
  "render", "dev", "eval", "validate", "status", "template list", "template view", "categories", "whoami", "docs", "guide", "skill path", "skill show",
]);

/** Flags people and agents reach for that a command spells otherwise: suggested when that command has the flag. */
const FLAG_ALIASES: Record<string, string[]> = {
  families: ["family"], size: ["family"], sizes: ["family"], output: ["out", "png"], appearance: ["mode"], language: ["locale"], lang: ["locale"],
};

/** The closest of `names` (flags without their dashes) to a mistyped flag: case and `_` for `-` ignored, then the aliases, then `suggest`. */
export function closestFlag(word: string, names: readonly string[]): string | undefined {
  const w = word.toLowerCase().replaceAll("_", "-");
  if (names.includes(w)) return w;
  for (const alias of FLAG_ALIASES[w] ?? []) if (names.includes(alias)) return alias;
  return suggest(w, [...names]);
}

/**
 * The closest of `names` to a value given for a flag: the same name in
 * another case or with `-` for `_`, a name that ends with `_value`
 * (`medium` for system_medium), else one within `suggest`'s edits.
 */
export function closestValue(value: string, names: readonly string[]): string | undefined {
  const norm = (s: string) => s.toLowerCase().replaceAll("-", "_");
  const v = norm(value);
  if (!v) return undefined;
  const byNorm = new Map<string, string>();
  for (const n of names) if (!byNorm.has(norm(n))) byNorm.set(norm(n), n);
  const exact = byNorm.get(v);
  if (exact !== undefined) return exact;
  for (const [n, name] of byNorm) if (n.endsWith(`_${v}`)) return name;
  const close = suggest(v, [...byNorm.keys()]);
  return close === undefined ? undefined : byNorm.get(close);
}

/** `aivi <path> <args>` as one line, without --json (before a `--`), each argument quoted for this shell. */
export function commandLine(path: string, args: readonly string[]): string {
  const end = args.indexOf("--");
  const kept = args.filter((a, i) => a !== "--json" || (end >= 0 && i > end));
  return [`${program} ${path}`, ...kept.map((a) => quoteArg(a))].join(" ");
}

/** `next` after a mistake in `args` of `path`: `fixed` (the command line with the fix) for a command that reads, else its help. */
export function nextAfter(path: string, fixed: readonly string[] | undefined): string {
  return fixed && REPEATABLE.has(path) ? commandLine(path, fixed) : `${program} ${path} --help`;
}

/** A value of a flag that is wrong, and the closest right one: enough to build `next`. */
export interface Fix {
  flag: string;
  bad: string;
  good: string;
  /** The flag takes a comma-separated list (--family a,b): only the item is replaced. */
  list?: boolean;
}

/**
 * `args` with the value `fix.bad` of `--flag` replaced by `fix.good`, in
 * `--flag VALUE` and `--flag=VALUE`, and as one item of a list. Nothing
 * after a `--` changes. Undefined when the value is not on the line.
 */
export function withFix(args: readonly string[], fix: Fix): string[] | undefined {
  const end = args.indexOf("--");
  const out = [...args];
  let changed = false;
  const swap = (value: string) => {
    const items = fix.list ? value.split(",") : [value];
    const next = items.map((item) => (item.trim() === fix.bad ? fix.good : item));
    if (next.some((item, i) => item !== items[i])) changed = true;
    return next.join(",");
  };
  for (let i = 0; i < out.length && (end < 0 || i < end); i++) {
    const arg = out[i]!;
    if (arg === `--${fix.flag}` && i + 1 < out.length) out[i + 1] = swap(out[++i]!);
    else if (arg.startsWith(`--${fix.flag}=`)) out[i] = `--${fix.flag}=${swap(arg.slice(fix.flag.length + 3))}`;
  }
  return changed ? out : undefined;
}

/**
 * `args` read for `aivi <path>` with `options` (strict: every flag must be
 * known). A mistake throws a FlagError in aivi's words: an unknown flag with
 * the closest one of this command, a flag without its value, an argument the
 * command doesn't take. `extra` names flags taken before parsing (`--as`),
 * offered as suggestions too.
 */
export function parseFlags(path: string, args: string[], options: Options, positionals = true, extra: string[] = []): Parsed {
  try {
    const parsed = parseArgs({ args, options, allowPositionals: positionals, strict: true });
    return { values: parsed.values as Parsed["values"], positionals: parsed.positionals };
  } catch (e) {
    throw flagError(path, args, options, e, { extra, positionals });
  }
}

/** What parseArgs' error `e` means, said in aivi's words (see parseFlags). Exported for tests. */
export function flagError(path: string, args: string[], options: Options, e: unknown, { extra = [], positionals = true }: { extra?: string[]; positionals?: boolean } = {}): FlagError {
  const help = `${program} ${path} --help`;
  const code = (e as { code?: unknown }).code;
  let tokens: ReturnType<typeof parseArgs>["tokens"] = [];
  try {
    tokens = parseArgs({ args, options, allowPositionals: true, strict: false, tokens: true }).tokens ?? [];
  } catch { /* said below as parseArgs said it */ }
  if (code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
    const token = tokens.find((t) => t.kind === "option" && !Object.hasOwn(options, t.name));
    if (token && token.kind === "option") {
      const raw = args[token.index] ?? token.rawName;
      // `-family` reads as the short flags -f -a ...: suggest from the whole word.
      const typed = raw.startsWith("--") || raw.length <= 2 ? token.rawName : raw.split("=")[0]!;
      const word = typed.replace(/^-+/, "");
      const close = closestFlag(word, [...Object.keys(options), ...extra, "help"]);
      if (close !== undefined) {
        const fixed = [...args];
        fixed[token.index] = `--${close}${raw.includes("=") && raw.startsWith("--") ? raw.slice(raw.indexOf("=")) : ""}`;
        return new FlagError(`unknown flag "${typed}" for \`${program} ${path}\`; did you mean \`--${close}\`? (\`${help}\` lists its flags)`, close === "help" ? help : nextAfter(path, fixed));
      }
      const dash = positionals ? "; an argument that starts with - goes after --" : "";
      return new FlagError(`unknown flag "${typed}" for \`${program} ${path}\` (\`${help}\` lists its flags${dash})`, help);
    }
  }
  if (code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") {
    for (const t of tokens) {
      if (t.kind !== "option" || !Object.hasOwn(options, t.name)) continue;
      const type = options[t.name]!.type;
      if (type === "string" && (t.value === undefined || (!t.inlineValue && t.value.startsWith("-"))))
        return new FlagError(`--${t.name} needs a value${t.value === undefined ? "" : ` (it was followed by ${t.value}; a value that starts with - is written --${t.name}=${t.value})`}`, help);
      if (type === "boolean" && t.inlineValue) return new FlagError(`--${t.name} takes no value`, help);
    }
  }
  if (code === "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL") {
    const token = tokens.find((t) => t.kind === "positional");
    if (token && token.kind === "positional") return new FlagError(`\`${program} ${path}\` takes no argument "${token.value}" (\`${help}\` lists its flags)`, help);
  }
  return new FlagError(String((e as Error)?.message ?? e), help);
}

/** `--at -30m` as `--at=-30m`: a negative offset is a value, not an option, for parseArgs. */
export function joinNegativeAt(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--at" && i + 1 < args.length && /^-\d/.test(args[i + 1])) out.push(`--at=${args[++i]}`);
    else out.push(args[i]);
  }
  return out;
}
