// How this aivi was started, and how the person's agent can start it
// again. `npx @getaivi/cli setup` runs aivi from npm's cache and leaves
// nothing on PATH, yet every hint, the skill and the guide say `aivi`:
// setup installs the CLI with the person's npm then (setup.ts), and when
// that fails every command it prints is the form it was run with,
// `npx -y @getaivi/cli ...`.
import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The package as npm names it. */
export const PACKAGE = "@getaivi/cli";

/** aivi run through npx, for a computer where `aivi` is not on PATH. */
export const NPX = `npx -y ${PACKAGE}`;

/** This file's path: inside npm's npx cache when aivi runs through npx. */
const HERE = fileURLToPath(import.meta.url);

/** The path of `command` on PATH, if it is there (with PATHEXT on Windows). */
export function onPath(command: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  const win = platform === "win32";
  // A copied environment keeps Windows' spelling (`Path`); look it up without case there.
  const key = (name: string) => (win ? Object.keys(env).find((k) => k.toUpperCase() === name) : name);
  const pathKey = key("PATH");
  const dirs = ((pathKey && env[pathKey]) || "").split(win ? ";" : ":").map((d) => d.replace(/^"|"$/g, "")).filter(Boolean);
  const extKey = key("PATHEXT");
  const exts = win ? ["", ...((extKey && env[extKey]) || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)] : [""];
  for (const dir of dirs)
    for (const ext of exts) {
      const file = join(dir, command + ext);
      try {
        if (!statSync(file).isFile()) continue;
        if (!win) accessSync(file, constants.X_OK);
        return file;
      } catch { /* not here */ }
    }
  return undefined;
}

/** Whether `path` has npm's npx cache folder (`_npx`) in it, with either separator. */
function inNpxCache(path: string): boolean {
  return /(^|[\\/])_npx([\\/]|$)/.test(path);
}

/**
 * Whether this aivi runs through npx: from npm's npx cache (`~/.npm/_npx/`,
 * `%LocalAppData%\npm-cache\_npx\`), or started by `npm exec` (which npx
 * is), which sets npm_command to `exec`.
 */
export function throughNpx(env: NodeJS.ProcessEnv = process.env, file: string = HERE): boolean {
  return inNpxCache(file) || env.npm_command === "exec";
}

/**
 * An `aivi` the person's shell finds, outside the folders npm puts on PATH
 * only while it runs a package (the npx cache's and a project's
 * node_modules/.bin), which are gone once npx returns.
 */
export function aiviOnPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  const win = platform === "win32";
  const pathKey = win ? Object.keys(env).find((k) => k.toUpperCase() === "PATH") : "PATH";
  if (!pathKey) return undefined;
  const transient = (dir: string) => inNpxCache(dir) || /(^|[\\/])node_modules[\\/]\.bin[\\/]?$/.test(dir.replace(/^"|"$/g, ""));
  const kept = (env[pathKey] || "").split(win ? ";" : ":").filter((d) => d && !transient(d)).join(win ? ";" : ":");
  return onPath("aivi", { ...env, [pathKey]: kept }, platform);
}

/** What a global install answered: whether it worked, and the end of what npm said when it did not. */
export interface NpmResult { ok: boolean; output: string }

/** Runs the person's npm with `args`, never prompting, for up to `timeoutMs`. */
export function runNpm(args: string[], timeoutMs = 180_000, platform: NodeJS.Platform = process.platform): NpmResult {
  // npm is npm.cmd on Windows, which Node runs only through the shell; the arguments are fixed, not typed.
  const r = spawnSync(platform === "win32" ? "npm.cmd" : "npm", args, {
    stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: timeoutMs, windowsHide: true,
    shell: platform === "win32",
    env: { ...process.env, npm_config_yes: "true", npm_config_fund: "false", npm_config_audit: "false", npm_config_update_notifier: "false" },
  });
  const output = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
  if (r.error) return { ok: false, output: r.error.message };
  if (r.signal) return { ok: false, output: `npm stopped (${r.signal})${output ? `: ${output}` : ""}` };
  return { ok: r.status === 0, output };
}

/** The last few lines of npm's output, for a message. */
export function npmTail(output: string, lines = 3): string {
  return output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-lines).join(" ").slice(0, 400);
}

/**
 * `text` with every command in it written for `prefix`: a `next` command
 * ("aivi status --wait 120") and each one in backticks in a message
 * ("run `aivi setup` again"); the name alone ("the `aivi` skill") stays.
 * The same text when `prefix` is `aivi`.
 */
export function asInvoked(text: string, prefix: string): string {
  if (prefix === "aivi") return text;
  return text.replace(/^aivi(?= |$)/, prefix).replace(/`aivi(?= )/g, `\`${prefix}`);
}
