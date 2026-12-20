// The `aivi` Agent Skill (the open Agent Skills format: a folder with a
// SKILL.md). It is a stub: a name, a description that tells an agent when
// to use Aivi, and "run `aivi guide`", so the instructions always come
// from the installed CLI. It carries the version of the aivi that wrote
// it, and every command keeps the skills aivi installed in step with
// itself (syncSkills).
//
//   aivi skill install [--agent A[,A]] [--global] [--force] [--print] [--agents-md]
//   aivi skill path
//   aivi skill show
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { FlagError, closestValue, parseFlags } from "./args.ts";
import { writeFileAtomic } from "./files.ts";
import { safe } from "./text.ts";
import { VERSION } from "./server.ts";
import { withNotice } from "./notice.ts";

export const SKILL_DIR = fileURLToPath(new URL("../skill/aivi/", import.meta.url));
export const SKILL_NAME = "aivi";

/** Where each agent reads skills from, below the project or the home folder. */
export const AGENTS: Record<string, string> = {
  claude: ".claude/skills",
  codex: ".codex/skills",
  cursor: ".cursor/skills",
  // The shared location some agents read.
  agents: ".agents/skills",
};

/**
 * The description of the whole skill that aivi 0.1.0 installed before the
 * stub: a SKILL.md with this description and `name: aivi` was written by
 * aivi, so it is kept in step like a stub that says so.
 */
const LEGACY_DESCRIPTION = "Make or edit Aivi custom templates (home screen and lock screen widgets, Live Activities) and preview them on the person's paired iPhone or iPad with the `aivi` CLI. Use when asked to write, change, fix, preview, save or release an Aivi template.";

const BEGIN = "<!-- aivi:skill:begin -->";
const END = "<!-- aivi:skill:end -->";

export const AGENTS_MD = `${BEGIN}
## Aivi templates

To make or edit Aivi custom templates (widgets, Live Activities), use the
\`aivi\` CLI. Run \`aivi guide\` first: it prints the current instructions
for the installed version.
${END}
`;

export class SkillError extends Error {
  readonly code: string;
  readonly exit: number;
  /** The command to run next, for --json (`error.next`). */
  readonly next?: string;
  constructor(code: string, message: string, exit = 2, next?: string) {
    super(message);
    this.code = code;
    this.exit = exit;
    this.next = next;
  }
}

/** Why `agent` is none of AGENTS, with the closest one. */
export function unknownAgent(agent: string): string {
  const good = closestValue(agent, Object.keys(AGENTS));
  return `unknown agent "${agent}": use ${Object.keys(AGENTS).join(", ")}${good === undefined ? "" : `; did you mean ${good}?`}`;
}

/** The stub's text with `version` as the aivi that wrote it. */
export function renderStub(text: string, version = VERSION): string {
  return text.replace(/^(\s+aivi-version:[ \t]*).*$/m, `$1"${version}"`);
}

/** The skill's files, as published path to text, stamped with this aivi's version. */
export function skillFiles(dir = SKILL_DIR, version = VERSION): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (sub: string) => {
    for (const entry of readdirSync(join(dir, sub), { withFileTypes: true })) {
      const rel = sub ? `${sub}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(rel);
      else if (entry.isFile()) files.set(rel, readFileSync(join(dir, rel), "utf8"));
    }
  };
  walk("");
  const skill = files.get("SKILL.md");
  if (skill !== undefined) files.set("SKILL.md", renderStub(skill, version));
  return files;
}

/** The YAML frontmatter's `key: value` lines (all the format needs: name, description). */
export function frontmatter(text: string): Record<string, string> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!match) return {};
  const fields: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const kv = /^([a-z][a-z0-9_-]*):\s*(.*)$/.exec(line);
    if (kv) fields[kv[1]!] = kv[2]!.trim();
  }
  return fields;
}

/** The frontmatter's `metadata:` map (one level, quotes removed). */
export function skillMetadata(text: string): Record<string, string> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!match) return {};
  const fields: Record<string, string> = {};
  let inside = false;
  for (const line of match[1]!.split(/\r?\n/)) {
    if (/^metadata:\s*$/.test(line)) { inside = true; continue; }
    if (!/^\s/.test(line)) { inside = false; continue; }
    const kv = inside ? /^\s+([a-z][a-z0-9_-]*):\s*"?([^"]*)"?\s*$/.exec(line) : null;
    if (kv) fields[kv[1]!] = kv[2]!;
  }
  return fields;
}

/** Whether a SKILL.md was written by aivi: the stub, or the whole skill an older aivi installed. */
export function isOurs(text: string): boolean {
  const fm = frontmatter(text);
  if (fm.name !== SKILL_NAME) return false;
  return skillMetadata(text)["generated-by"] === "aivi" || fm.description === LEGACY_DESCRIPTION;
}

/** The version of aivi that wrote a SKILL.md, if it says. */
export function skillVersion(text: string): string | undefined {
  return skillMetadata(text)["aivi-version"];
}

/** Adds or replaces the marked block in an AGENTS.md text. */
export function withAgentsBlock(text: string): string {
  const start = text.indexOf(BEGIN);
  const end = text.indexOf(END);
  if (start >= 0 && end > start) return text.slice(0, start) + AGENTS_MD.trimEnd() + text.slice(end + END.length);
  return (text && !text.endsWith("\n") ? text + "\n\n" : text ? text + "\n" : "") + AGENTS_MD;
}

/** lstat, or undefined when nothing is there. */
function entry(path: string) {
  try { return lstatSync(path); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

/**
 * Makes `dir` below `base`, one component at a time: every component that
 * exists must be a real directory (a symlink, or a Windows junction, which
 * lstat reports as one, is refused), and every missing one is created
 * exclusively, so nothing is ever written through a link to elsewhere.
 * Returns whether the last component already existed.
 */
function makeBelow(base: string, dir: string): boolean {
  const root = realpathSync(base);
  const rel = relative(resolve(base), resolve(dir));
  if (!rel || rel.startsWith("..") || resolve(rel) === rel) throw new SkillError("usage", `${dir} is not inside ${base}`);
  let current = root;
  let existed = false;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    const st = entry(current);
    if (!st) {
      mkdirSync(current); // exclusive: fails if something appeared meanwhile
      existed = false;
      continue;
    }
    if (st.isSymbolicLink() || !st.isDirectory())
      throw new SkillError("unsafe_path", `${current} is ${st.isSymbolicLink() ? "a symlink or junction" : "not a directory"}; refusing to install through it`);
    existed = true;
  }
  // Still inside after all that (nothing was swapped underneath).
  if (!realpathSync(current).startsWith(root + sep)) throw new SkillError("unsafe_path", `${current} resolves outside ${root}`);
  return existed;
}

const AGENTS_MD_BYTES = 256 * 1024;
const SKILL_BYTES = 64 * 1024;

/**
 * A file as text, read only as a plain file: never through a symlink (it
 * could point at the credentials), never more than `limit` bytes.
 */
function readPlainFile(path: string, limit: number, hint: string): string | undefined {
  const st = entry(path);
  if (!st) return undefined;
  if (st.isSymbolicLink() || !st.isFile()) throw new SkillError("unsafe_path", `${path} is ${st.isSymbolicLink() ? "a symlink" : "not a regular file"}; refusing to read or change it`);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.ino !== st.ino || fst.dev !== st.dev) throw new SkillError("unsafe_path", `${path} changed while it was read`);
    if (fst.size > limit) throw new SkillError("too_large", `${path} is larger than ${limit} bytes${hint}`);
    const buf = Buffer.alloc(limit + 1);
    let size = 0;
    for (let n; size < buf.length && (n = readSync(fd, buf, size, buf.length - size, null)) > 0;) size += n;
    if (size > limit) throw new SkillError("too_large", `${path} is larger than ${limit} bytes`);
    return buf.subarray(0, size).toString("utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ELOOP") throw new SkillError("unsafe_path", `${path} is a symlink; refusing to read or change it`);
    throw e;
  } finally {
    closeSync(fd);
  }
}

/** AGENTS.md as text ("" when there is none). */
function readAgentsMd(path: string): string {
  return readPlainFile(path, AGENTS_MD_BYTES, "; add the aivi block by hand (aivi skill install --print)") ?? "";
}

/** The skill folder for `agent` below `base`. */
export function skillDir(base: string, agent: string): string {
  return resolve(base, ...AGENTS[agent]!.split("/"), SKILL_NAME);
}

/**
 * Whether the folder holds a skill aivi wrote (so installing over it needs
 * no --force). One it cannot read (a link, too large, no permission) is not.
 */
function holdsOurs(dir: string): boolean {
  try {
    const text = readPlainFile(join(dir, "SKILL.md"), SKILL_BYTES, "");
    return text !== undefined && isOurs(text);
  } catch {
    return false;
  }
}

export interface Installed { agent: string; path: string; action: "installed" | "updated" | "unchanged" }

/**
 * Installs the skill for each agent below `base`. A folder that holds a
 * skill aivi wrote is brought up to date; anything else there needs
 * `force`. Every target is checked before any is written, so nothing is
 * half done.
 */
export function installSkill(base: string, agents: string[], force: boolean, files = skillFiles()): Installed[] {
  for (const a of agents) if (!(a in AGENTS)) throw new SkillError("usage", unknownAgent(a), 2, "aivi skill install --help");
  const targets = agents.map((agent) => ({ agent, dir: skillDir(base, agent), existed: false, ours: false }));
  for (const t of targets) {
    const st = entry(t.dir);
    if (st && (st.isSymbolicLink() || !st.isDirectory())) throw new SkillError("unsafe_path", `${t.dir} is a symlink or not a directory; refusing to install there`);
    t.existed = !!st;
    // With --force, whose it is doesn't matter: not read at all (it may not be readable).
    t.ours = !!st && !force && holdsOurs(t.dir);
    if (st && !t.ours && !force) throw new SkillError("exists", `${t.dir} holds a skill aivi did not write; pass --force to replace it with this aivi's skill`);
  }
  const done: Installed[] = [];
  for (const t of targets) {
    makeBelow(base, t.dir);
    let changed = false;
    for (const [rel, text] of files) {
      const parts = rel.split("/");
      if (parts.length > 1) makeBelow(t.dir, join(t.dir, ...parts.slice(0, -1)));
      const path = join(t.dir, ...parts);
      let before: string | undefined;
      try { before = readPlainFile(path, SKILL_BYTES, ""); } catch { before = undefined; }
      if (before === text) continue;
      // A fresh temporary file renamed into place: a symlink planted at the name is replaced, not followed.
      writeFileAtomic(path, text, 0o644);
      changed = true;
    }
    done.push({ agent: t.agent, path: t.dir, action: !t.existed ? "installed" : changed ? "updated" : "unchanged" });
  }
  return done;
}

/**
 * Brings every skill aivi installed up to this aivi's version: in the
 * project folder (`cwd`) and the home folder, in each agent's skills
 * folder, only a SKILL.md that aivi wrote, only through real directories,
 * and only when its version differs. Never throws and never prints; a
 * skill it cannot check or write is left as it is. Returns the files it
 * rewrote. AIVI_NO_SKILL_SYNC=1 turns it off.
 */
export function syncSkills(opts: { bases?: string[]; version?: string } = {}): string[] {
  if (process.env.AIVI_NO_SKILL_SYNC) return [];
  const version = opts.version ?? VERSION;
  let bases: string[];
  try { bases = opts.bases ?? [process.cwd(), homedir()]; } catch { return []; }
  const rewritten: string[] = [];
  let stub: string | undefined;
  for (const base of new Set(bases.map((b) => resolve(b)))) {
    for (const agent of Object.keys(AGENTS)) {
      try {
        const parts = [...AGENTS[agent]!.split("/"), SKILL_NAME];
        let dir = base;
        let real = true;
        for (const part of parts) {
          dir = join(dir, part);
          const st = entry(dir);
          if (!st || st.isSymbolicLink() || !st.isDirectory()) { real = false; break; }
        }
        if (!real) continue;
        // Nothing on the way was swapped for a link meanwhile.
        if (realpathSync(dir) !== join(realpathSync(base), ...parts)) continue;
        const file = join(dir, "SKILL.md");
        const text = readPlainFile(file, SKILL_BYTES, "");
        if (text === undefined || !isOurs(text) || skillVersion(text) === version) continue;
        stub ??= skillFiles(SKILL_DIR, version).get("SKILL.md");
        if (stub === undefined) return rewritten;
        writeFileAtomic(file, stub, 0o644);
        rewritten.push(file);
      } catch {
        // Left as it is; the next command tries again.
      }
    }
  }
  return rewritten;
}

export function skillCommand(args: string[]): number {
  const [sub, ...rest] = args;
  let json = rest.includes("--json") || args.includes("--json");
  const out = (line: string) => process.stdout.write(line + "\n");
  const err = (line: string) => process.stderr.write(line + "\n");
  try {
    const { values, positionals } = (() => {
      try {
        return parseFlags(`skill ${sub}`, rest, {
          json: { type: "boolean" }, agent: { type: "string", multiple: true }, global: { type: "boolean" },
          force: { type: "boolean" }, print: { type: "boolean" }, "agents-md": { type: "boolean" },
        }) as { values: { json?: boolean; agent?: string[]; global?: boolean; force?: boolean; print?: boolean; "agents-md"?: boolean }; positionals: string[] };
      } catch (e) {
        if (e instanceof FlagError) throw new SkillError("usage", e.message, 2, e.next);
        throw e;
      }
    })();
    json = !!values.json;
    if (positionals.length) throw new SkillError("usage", `unexpected ${positionals.join(" ")}`);
    const files = skillFiles();
    switch (sub) {
      case "path":
        if (json) out(JSON.stringify(withNotice({ status: "ok", path: SKILL_DIR })));
        else out(SKILL_DIR);
        return 0;
      case "show":
        if (json) out(JSON.stringify(withNotice({ status: "ok", files: Object.fromEntries(files) })));
        else process.stdout.write(files.get("SKILL.md") ?? "");
        return 0;
      case "install":
        return install(values, files, json, out, err);
      default:
        throw new SkillError("usage", sub === undefined ? "name a skill command: install, path or show" : `unknown skill command "${sub}"`);
    }
  } catch (e) {
    if (!(e instanceof SkillError)) throw e;
    if (json) out(JSON.stringify(withNotice({ status: "error", error: { code: e.code, message: e.message, ...(e.next ? { next: e.next } : {}) } })));
    else err(safe(e.message));
    return e.exit;
  }
}

function install(
  values: { agent?: string[]; global?: boolean; force?: boolean; print?: boolean; "agents-md"?: boolean },
  files: Map<string, string>, json: boolean, out: (l: string) => void, err: (l: string) => void,
): number {
  if (values.print) {
    if (json) out(JSON.stringify(withNotice({ status: "ok", files: Object.fromEntries(files) })));
    else for (const [path, text] of files) out(`==> ${SKILL_NAME}/${path} <==\n${text}`);
    return 0;
  }
  const base = values.global ? homedir() : process.cwd();
  let agents = (values.agent ?? []).flatMap((a) => a.split(",")).map((a) => a.trim().toLowerCase()).filter(Boolean);
  for (const a of agents) if (!(a in AGENTS)) throw new SkillError("usage", unknownAgent(a), 2, "aivi skill install --help");
  if (!agents.length) {
    // The agents already set up here: their folder exists.
    agents = Object.keys(AGENTS).filter((a) => existsSync(join(base, AGENTS[a]!.split("/")[0]!)));
    if (!agents.length && !values["agents-md"])
      throw new SkillError("usage", `no agent folder (${Object.values(AGENTS).map((p) => p.split("/")[0]).join(", ")}) in ${base}: name one with --agent ${Object.keys(AGENTS).join("|")}`);
  }
  const written = installSkill(base, agents, !!values.force, files);
  let agentsMd: string | undefined;
  if (values["agents-md"]) {
    agentsMd = join(base, "AGENTS.md");
    const before = readAgentsMd(agentsMd);
    const after = withAgentsBlock(before);
    if (after !== before) writeFileAtomic(agentsMd, after, 0o644);
  }
  if (json) out(JSON.stringify(withNotice({ status: "ok", installed: written, agents_md: agentsMd ?? null })));
  else {
    for (const w of written) err(`${w.action === "unchanged" ? "already up to date" : w.action}: the aivi skill for ${w.agent} in ${safe(w.path)}`);
    if (agentsMd) err(`AGENTS.md has the aivi block: ${safe(agentsMd)}`);
  }
  return 0;
}
