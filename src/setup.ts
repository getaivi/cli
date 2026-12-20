// `aivi setup`: everything needed to start, in one command, each step
// skippable and safe to run again:
//
//   1. skills   the aivi skill stub for every agent found on this computer
//               (Claude Code, Codex, Cursor, the shared .agents folder), in
//               the home folder, as `aivi skill install --global` writes it
//   2. pair     the `aivi pair` flow: a preview server in the background,
//               the code to scan, and (in a terminal) a wait for the phone
//   3. render   a test render of an example template on the phone
//
// Run through npx with no `aivi` on PATH, it first installs the CLI with the
// person's npm, so the `aivi` its hints, the skill and the guide name
// exists; when that fails, every command it prints is `npx -y @getaivi/cli ...`.
//
// Without a terminal (an agent, a script) nothing waits for the phone by
// default: the answer carries the code to show and the command to run
// next, and running setup again finishes what is left.
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { FlagError, parseFlags } from "./args.ts";
import { ControlClient, status, type Status } from "./control.ts";
import { controlEndpoint, type ControlEndpoint } from "./config.ts";
import { DocsError, docsTopic } from "./docs.ts";
import { exitFor, EXIT } from "./exit.ts";
import { inFolder, safeMkdir, writeFileAtomic } from "./files.ts";
import { encode, toText } from "./qr.ts";
import { PreviewError, VERSION } from "./server.ts";
import { AGENTS, SkillError, installSkill, skillDir, unknownAgent, type Installed } from "./skill.ts";
import { safe } from "./text.ts";
import { withNotice } from "./notice.ts";
import { alreadyPaired, pairedWith, phoneAivi, phoneBrief, phoneWithApp, type PairedWith, type PhoneBrief } from "./phone.ts";
import { NPX, PACKAGE, aiviOnPath, asInvoked, npmTail, onPath, runNpm, throughNpx, type NpmResult } from "./invoke.ts";

export { onPath };

/** How each agent `skill install` knows is found: its folder in the home folder, or its command on PATH. */
export const DETECT: Record<string, { name: string; folder: string; commands: string[] }> = {
  claude: { name: "Claude Code", folder: ".claude", commands: ["claude"] },
  codex: { name: "Codex", folder: ".codex", commands: ["codex"] },
  cursor: { name: "Cursor", folder: ".cursor", commands: ["cursor", "cursor-agent"] },
  agents: { name: "the shared .agents folder", folder: ".agents", commands: [] },
};

export interface Detected { agent: string; name: string; via: "folder" | "command" }

/** The agents installed for this user: their folder in `home`, or their command on PATH. */
export function detectAgents(home: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Detected[] {
  const found: Detected[] = [];
  for (const [agent, d] of Object.entries(DETECT)) {
    let folder = false;
    try { folder = statSync(join(home, d.folder)).isDirectory(); } catch { /* none */ }
    if (folder) found.push({ agent, name: d.name, via: "folder" });
    else if (d.commands.some((c) => onPath(c, env, platform))) found.push({ agent, name: d.name, via: "command" });
  }
  return found;
}

export interface SetupDeps {
  /** Starts `aivi serve` in the background and resolves once it answers (cli.ts). */
  startBackground(serveArgs: string[], path: ControlEndpoint): Promise<Status>;
  /** Waits for a phone; undefined on Ctrl-C, PreviewError no_phone when none came (cli.ts). */
  waitForPhone(path: ControlEndpoint, ms: number): Promise<Status | undefined>;
  /** Calls `fn` on Ctrl-C or SIGTERM until the returned function removes it (cli.ts). */
  onSignal(fn: () => void): () => void;
  /** How this aivi runs and how to install it (invoke.ts); tests replace them. */
  install?: InstallDeps;
}

export interface InstallDeps {
  /** Whether this aivi runs through npx (from npm's cache). */
  throughNpx(): boolean;
  /** The `aivi` the person's shell finds, if any. */
  aiviOnPath(): string | undefined;
  /** Runs the person's npm, never prompting. */
  npm(args: string[]): NpmResult;
}

const INSTALL: InstallDeps = { throughNpx: () => throughNpx(), aiviOnPath: () => aiviOnPath(), npm: (args) => runNpm(args) };

/**
 * The CLI on PATH: `not_needed` when aivi does not run through npx (installed,
 * linked, or a checkout), else found, installed, or not (`failed`, and every
 * command is the npx form). `command` is how to run aivi from now on.
 */
type CliStep =
  | { status: "not_needed" | "skipped"; command: string }
  | { status: "on_path"; command: string; path: string }
  | { status: "installed"; command: string; path: string; package: string }
  | { status: "failed"; command: string; code: "install_failed" | "not_on_path"; message: string; install: string };

function cliStep(skip: boolean, deps: InstallDeps): CliStep {
  if (!deps.throughNpx()) return { status: "not_needed", command: "aivi" };
  const found = deps.aiviOnPath();
  if (found) return { status: "on_path", command: "aivi", path: found };
  if (skip) return { status: "skipped", command: NPX };
  const pkg = `${PACKAGE}@${VERSION}`;
  const install = `npm install -g ${pkg}`;
  const r = deps.npm(["install", "-g", pkg]);
  if (!r.ok) {
    const tail = npmTail(r.output);
    return {
      status: "failed", command: NPX, code: "install_failed", install,
      message: `npm could not install ${pkg}${tail ? ` (${tail})` : ""}; every command here is \`${NPX} ...\` instead. To have \`aivi\`, run \`${install}\` yourself (it may need permission for npm's global folder)`,
    };
  }
  const path = deps.aiviOnPath();
  if (!path) return {
    status: "failed", command: NPX, code: "not_on_path", install,
    message: `npm installed ${pkg}, but its global folder is not on PATH; every command here is \`${NPX} ...\` instead. To have \`aivi\`, add the folder \`npm prefix -g\` names (its bin folder on macOS and Linux) to PATH`,
  };
  return { status: "installed", command: "aivi", path, package: pkg };
}

type SkillsStep =
  | { status: "skipped" }
  | { status: "none_found"; looked_for: string[]; message: string; next: string }
  | { status: "done" | "partial"; agents: (Installed | { agent: string; path: string; action: "refused"; code: string; message: string; next?: string })[] };

type PairStep =
  | { status: "skipped" }
  | { status: "connected" | "waiting"; started: boolean; url: string; simulatorUrl: string | null; qr: string | null; phone: Status["phone"]; port: number; pid: number; pairedWith: PairedWith | null };

type RenderStep =
  | { status: "skipped" }
  | { status: "pending"; reason: "no_phone" | "no_server" | "interrupted" }
  | { status: "done"; template: string; rttMs: number; phone: PhoneBrief; images: { family: string; mode: string; path: string }[] }
  | { status: "failed"; code: string; message: string; report?: unknown };

const SCAN = "Scan in Aivi (Develop > Scan Pairing Code), or open:";

/** The pairing link with the host replaced by 127.0.0.1, for the iOS Simulator on this Mac. */
function simulatorUrl(url: string): string | undefined {
  const local = url.replace(/^(aivi-preview:\/\/)[^:/?#]+/, "$1127.0.0.1");
  return local === url ? undefined : local;
}

const EXAMPLE = "room";

/** The example template and values setup draws, from the language reference (`aivi docs example-room`); a message when it can't get them. */
async function example(): Promise<{ template: unknown; values: unknown } | { message: string }> {
  try {
    return {
      template: JSON.parse(await docsTopic(`example-${EXAMPLE}`)),
      values: JSON.parse(await docsTopic(`example-${EXAMPLE}-values`)),
    };
  } catch (e) {
    if (e instanceof DocsError) return { message: e.message };
    if (e instanceof SyntaxError) return { message: `the example template from the language reference is not JSON: ${e.message}` };
    throw e;
  }
}

export async function setupCommand(args: string[], deps: SetupDeps): Promise<number> {
  let json = args.includes("--json");
  const out = (line: string) => process.stdout.write(line + "\n");
  const err = (line: string) => process.stderr.write(line + "\n");
  /** With --json, each finished step as one JSON line on stderr; stdout keeps its one object. */
  const progress = (event: Record<string, unknown>) => { if (json) err(JSON.stringify(event)); };
  let values: Record<string, string | boolean | string[] | undefined>;
  try {
    ({ values } = parseFlags("setup", args, {
      json: { type: "boolean" }, agent: { type: "string", multiple: true },
      "no-install": { type: "boolean" }, "no-skills": { type: "boolean" }, "no-pair": { type: "boolean" }, "no-render": { type: "boolean" },
      wait: { type: "string" }, png: { type: "string" },
      port: { type: "string" }, host: { type: "string" }, bind: { type: "string" }, name: { type: "string" }, "no-bonjour": { type: "boolean" },
    }, false));
  } catch (e) {
    if (!(e instanceof FlagError)) throw e;
    return usage(e.message, json, out, err, e.next);
  }
  json = !!values.json;
  let waitMs: number;
  if (values.wait !== undefined) {
    const n = Number(values.wait);
    if (!Number.isFinite(n) || n < 0) return usage("--wait takes a number of seconds", json, out, err);
    waitMs = Math.round(n * 1000);
  } else {
    // A person at a terminal scans now; an agent has to show the code first, so it gets it at once.
    waitMs = !json && process.stdout.isTTY ? 120_000 : 0;
  }
  const home = homedir();

  // 0. The CLI itself, when it runs through npx and nothing else on PATH is `aivi`.
  const cli = cliStep(!!values["no-install"], deps.install ?? INSTALL);
  /** `text` with its commands written as this computer runs aivi. */
  const c = (text: string) => asInvoked(text, cli.command);
  if (cli.status !== "not_needed") progress({ event: "step", step: "cli", status: cli.status });
  if (!json && cli.status !== "not_needed") {
    out("CLI");
    if (cli.status === "on_path") out(`  \`aivi\` is on PATH (${safe(cli.path)})`);
    else if (cli.status === "installed") out(`  installed ${safe(cli.package)} with npm: \`aivi\` runs it from now on (${safe(cli.path)})`);
    else if (cli.status === "skipped") out(`  not installed (--no-install): run aivi as \`${NPX}\``);
    else if (cli.status === "failed") out(`  not installed: ${safe(cli.message)}`);
    out("");
  }

  // 1. The skill, for every agent found.
  let skills: SkillsStep;
  if (values["no-skills"]) skills = { status: "skipped" };
  else {
    let agents = ((values.agent as string[] | undefined) ?? []).flatMap((a) => a.split(",")).map((a) => a.trim().toLowerCase()).filter(Boolean);
    for (const a of agents) if (!(a in AGENTS)) return usage(unknownAgent(a), json, out, err, c("aivi setup --help"));
    if (!agents.length) agents = detectAgents(home).map((d) => d.agent);
    if (!agents.length) {
      const looked = Object.values(DETECT).filter((d) => d.commands.length).map((d) => d.name);
      skills = {
        status: "none_found", looked_for: Object.keys(DETECT),
        message: c(`no agent found (looked for ${looked.join(", ")} in your home folder and on PATH). Any agent can still run \`aivi guide\`; to install the skill for one, name it`),
        next: c("aivi skill install --agent claude --global"),
      };
    } else {
      const done: Extract<SkillsStep, { status: "done" | "partial" }>["agents"] = [];
      for (const agent of agents) {
        try {
          done.push(...installSkill(home, [agent], false));
        } catch (e) {
          // One agent's folder failing (a skill of its own, a link, a read-only folder) never stops the others or the pairing.
          const dir = skillDir(home, agent);
          if (e instanceof SkillError) {
            done.push({
              agent, path: dir, action: "refused", code: e.code, message: c(e.message),
              ...(e.code === "exists" ? { next: c(`aivi skill install --agent ${agent} --global --force`) } : {}),
            });
            continue;
          }
          const errno = (e as NodeJS.ErrnoException).code;
          const denied = errno === "EACCES" || errno === "EPERM" || errno === "EROFS";
          done.push({
            agent, path: dir, action: "refused", code: denied ? "permission_denied" : "file_error",
            message: c(`could not write ${dir}: ${(e as Error).message}. ${denied ? "Make that folder (and the ones above it) writable for you" : "Check that folder"}, then run \`aivi setup\` again`),
            next: c(`aivi skill install --agent ${agent} --global`),
          });
        }
      }
      skills = { status: done.some((d) => d.action === "refused") ? "partial" : "done", agents: done };
    }
  }
  progress({ event: "step", step: "skills", status: skills.status });
  if (!json) {
    out("Agents");
    if (skills.status === "skipped") out("  skipped (--no-skills)");
    else if (skills.status === "none_found") out(`  ${safe(skills.message)}: \`${skills.next}\``);
    else for (const a of skills.agents) {
      const name = DETECT[a.agent]?.name ?? a.agent;
      if (a.action === "refused") out(`  ${name}: not installed: ${safe(a.message)}${"next" in a && a.next ? ` (\`${a.next}\` replaces it)` : ""}`);
      else out(`  ${name}: ${a.action === "unchanged" ? "up to date" : a.action} in ${safe(a.path)}`);
    }
    out("");
  }

  // 2. The pairing.
  const path = controlEndpoint();
  let pair: PairStep;
  let interrupted = false;
  if (values["no-pair"]) {
    pair = { status: "skipped" };
    if (!json) out("Phone\n  skipped (--no-pair)\n");
  } else {
    const serveArgs = (["port", "host", "bind", "name"] as const).flatMap((k) => (values[k] === undefined ? [] : [`--${k}`, String(values[k])]));
    if (values["no-bonjour"]) serveArgs.push("--no-bonjour");
    let started = false;
    let s: Status;
    try {
      s = await status(path);
    } catch (e) {
      if (!(e instanceof PreviewError) || e.code !== "no_server") throw e;
      s = await deps.startBackground(serveArgs, path);
      started = true;
    }
    let qr: string | null = null;
    try { qr = toText(encode(s.url)); } catch { /* too long: the link still works */ }
    const sim = simulatorUrl(s.url) ?? null;
    const result = (st: Status): PairStep => ({
      status: st.phone ? "connected" : "waiting", started, url: st.url, simulatorUrl: sim, qr, phone: st.phone, port: st.port, pid: st.pid, pairedWith: pairedWith(st),
    });
    pair = result(s);
    const paired = pairedWith(s);
    if (!json) {
      out("Phone");
      if (started) out(`  started a preview server in the background (port ${safe(s.port)}); ${c("`aivi stop`")} stops it`);
    }
    if (!s.phone) {
      if (!json) {
        if (paired) {
          out(`  ${alreadyPaired(paired)}`);
          out("");
          out("To pair another device, scan:");
        }
        out(qr ?? "(the pairing link is too long for a QR code here; open it instead)");
        out("");
        out(SCAN);
        out(`  ${safe(s.url)}`);
        if (sim) out(`Simulator on this Mac:\n  ${safe(sim)}`);
      } else {
        progress({ event: "pairing", url: s.url, simulatorUrl: sim, qr, pairedWith: paired });
      }
      if (waitMs > 0) {
        if (!json) err(`waiting up to ${Number((waitMs / 1000).toFixed(1))} s for the phone (Ctrl-C stops)`);
        try {
          const connected = await deps.waitForPhone(path, waitMs);
          if (connected) pair = result(connected);
          else interrupted = true;
        } catch (e) {
          if (!(e instanceof PreviewError) || e.code !== "no_phone") throw e;
        }
      }
    }
    if (!json) out(pair.status === "connected" ? `  connected: ${safe(phoneWithApp(pair.phone))}\n` : "  not connected yet\n");
  }
  progress({ event: "step", step: "pair", status: pair.status });

  // 3. A test render.
  let render: RenderStep;
  if (values["no-render"]) render = { status: "skipped" };
  else if (interrupted) render = { status: "pending", reason: "no_phone" };
  else {
    // Ctrl-C during the render cancels it, down to the server, and ends setup with 130.
    const cancel = new AbortController();
    const off = deps.onSignal(() => cancel.abort());
    try {
      render = await testRender(path, pair, values.png as string | undefined, cancel.signal);
      if (render.status === "failed") render = { ...render, message: c(render.message) };
    } finally {
      off();
    }
    if (cancel.signal.aborted) {
      render = { status: "pending", reason: "interrupted" };
      interrupted = true;
    }
  }
  progress({ event: "step", step: "render", status: render.status });
  if (!json) {
    out("Test render");
    if (render.status === "skipped") out("  skipped (--no-render)");
    else if (render.status === "pending") out(render.reason === "interrupted" ? "  interrupted" : `  waiting for ${render.reason === "no_server" ? "a preview server and a phone" : "the phone"}`);
    else if (render.status === "failed") out(`  failed: ${safe(render.message)}`);
    else {
      out(`  ok: drew the ${render.template} example on ${safe(render.phone.name ?? "the phone")} in ${render.rttMs} ms`);
      for (const i of render.images) out(`  wrote ${safe(i.path)}`);
    }
    out("");
  }

  // What is left, as one error with the command to run next.
  const blocking = ((b) => b && { ...b, message: c(b.message), ...(b.next ? { next: c(b.next) } : {}) })((() => {
    if (pair.status === "waiting" && pair.pairedWith?.connected === false)
      return { code: "no_phone", message: "the paired phone is not connected: ask the person to open Template Preview in Aivi (Develop > Open Template Preview; it connects by itself), or to scan the pairing code to pair another device; wait for the phone, then run `aivi setup` again to finish (it skips what is done)", next: "aivi status --wait 120" };
    if (pair.status === "waiting" || (render.status === "pending" && pair.status !== "skipped"))
      return { code: "no_phone", message: "no phone is connected yet: show the person the pairing code, wait for the phone, then run `aivi setup` again to finish (it skips what is done)", next: "aivi status --wait 120" };
    if (render.status === "pending")
      return render.reason === "no_server"
        ? { code: "no_server", message: "no preview server runs, so there was no test render: run `aivi setup` without --no-pair, or `aivi pair`", next: "aivi pair" }
        : { code: "no_phone", message: "no phone is connected, so there was no test render: scan the pairing code (`aivi pair` shows it), then run `aivi setup` again", next: "aivi pair" };
    if (render.status === "failed") return { code: render.code, message: `the test render failed: ${render.message}` };
    return undefined;
  })() as { code: string; message: string; next?: string } | undefined);
  if (interrupted) {
    if (json) out(JSON.stringify(withNotice({ status: "incomplete", steps: { cli, skills, pair, render }, error: { code: "interrupted", message: "interrupted" } })));
    return EXIT.interrupted;
  }
  if (json) {
    const error = blocking ? { ...blocking, ...(blocking.next ? { next: `${blocking.next} --json` } : {}) } : undefined;
    out(JSON.stringify(withNotice({ status: blocking ? "incomplete" : "ok", steps: { cli, skills, pair, render }, ...(error ? { error } : {}) })));
  } else if (blocking) {
    err(`Not done yet: ${safe(blocking.message)}.${blocking.next ? `\nNext: ${blocking.next}` : ""}`);
  } else {
    out(c("Aivi is set up. Ask your agent to make an Aivi widget; it runs `aivi guide` first."));
  }
  return blocking ? exitFor(blocking.code) : 0;
}

async function testRender(path: ControlEndpoint, pair: PairStep, png: string | undefined, signal: AbortSignal): Promise<RenderStep> {
  if (pair.status === "waiting") return { status: "pending", reason: "no_phone" };
  if (pair.status === "skipped") {
    // Pairing skipped: draw on a phone that is already connected, if there is one.
    try {
      if (!(await status(path, signal)).phone) return { status: "pending", reason: "no_phone" };
    } catch (e) {
      if (signal.aborted) return { status: "pending", reason: "interrupted" };
      if (e instanceof PreviewError && e.code === "no_server") return { status: "pending", reason: "no_server" };
      throw e;
    }
  }
  const ex = await example();
  if ("message" in ex) return { status: "failed", code: "docs_unavailable", message: ex.message };
  const renders = [{ family: "system_small", mode: "light", image: !!png }];
  try {
    const result = await new ControlClient(path).render({ template: ex.template, values: ex.values, renders }, { timeoutMs: 15_000, waitMs: 5_000, signal });
    if (!result.ok) return { status: "failed", code: "phone_error", message: `${phoneAivi(result.phone, "the phone")} refused the example template; update Aivi on the phone, then run \`aivi setup\` again`, report: result.report };
    const images = png
      ? result.images.map((image) => {
        const name = `aivi-setup--${image.family}--${image.mode}.png`;
        const file = join(safeMkdir(png, 0o755), name);
        writeFileAtomic(file, image.png, 0o644);
        // As `aivi render` says it: the folder as typed when it was relative, else the real path.
        return { family: image.family, mode: image.mode, path: isAbsolute(png) ? file : inFolder(png, name) };
      })
      : [];
    return { status: "done", template: EXAMPLE, rttMs: Math.round(result.rttMs), phone: phoneBrief(result.phone), images };
  } catch (e) {
    if (signal.aborted) return { status: "pending", reason: "interrupted" };
    if (!(e instanceof PreviewError)) throw e;
    return { status: "failed", code: e.code, message: e.message };
  }
}

function usage(message: string, json: boolean, out: (l: string) => void, err: (l: string) => void, next?: string): number {
  if (json) out(JSON.stringify(withNotice({ status: "error", error: { code: "usage", message, ...(next ? { next } : {}) } })));
  else err(`${safe(message)}\n\nUsage:\n  aivi setup [--agent A[,A]] [--no-install] [--no-skills] [--no-pair] [--no-render] [--wait SEC] [--png DIR] [--json]\n\n\`aivi setup --help\` for more.`);
  return EXIT.usage;
}
