// `aivi guide`: the instructions for agents (the workflow, the issue
// codes, fixing, releasing, pulling, and which suggested commands are safe
// to run), printed by the installed CLI so they always match its commands.
// The text is guide.md, shipped with the package; the skill is only a
// pointer to this command (skill.ts).
//
//   aivi guide [--json]
import { fileURLToPath } from "node:url";
import { FlagError, parseFlags } from "./args.ts";
import { VERSION } from "./server.ts";
import { safe } from "./text.ts";
import { withNotice } from "./notice.ts";
import { readDoc } from "./docs.ts";
import { NPX, aiviOnPath, throughNpx } from "./invoke.ts";

export const GUIDE_FILE = fileURLToPath(new URL("../guide.md", import.meta.url));

export interface GuideSection { id: string; title: string; text: string }

/**
 * What the guide says first when this aivi runs through npx and `aivi` is
 * not on PATH (setup could not install it): every command is the npx form.
 */
export function npxNote(prefix = NPX): string {
  return `\`aivi\` is not installed on this computer: run every \`aivi\` command below as \`${prefix}\` (\`aivi status --json\` is \`${prefix} status --json\`). \`npm install -g @getaivi/cli\` installs it.`;
}

/** The guide as printed: a title naming this version, then guide.md (after the npx note when `command` is not `aivi`). */
export function guideText(version = VERSION, source = readDoc(GUIDE_FILE), command = "aivi"): string {
  const note = command === "aivi" ? "" : `${npxNote(command)}\n\n`;
  return `# Aivi custom templates: the guide for aivi ${version}\n\n${note}${source.trimEnd()}\n`;
}

/** How this computer runs aivi: `aivi`, or the npx form when aivi runs through npx with no `aivi` on PATH. */
export function invokedAs(install: { throughNpx(): boolean; aiviOnPath(): string | undefined } = { throughNpx: () => throughNpx(), aiviOnPath: () => aiviOnPath() }): string {
  return install.throughNpx() && !install.aiviOnPath() ? NPX : "aivi";
}

/** The guide's `## ` sections; the text before the first is `intro`. */
export function guideSections(source = readDoc(GUIDE_FILE)): GuideSection[] {
  const sections: GuideSection[] = [];
  let current: GuideSection = { id: "intro", title: "Aivi custom templates", text: "" };
  const lines: string[] = [];
  const flush = () => { current.text = lines.join("\n").trim(); if (current.text) sections.push(current); lines.length = 0; };
  for (const line of source.split(/\r?\n/)) {
    const heading = /^## (.+)$/.exec(line);
    if (!heading) { lines.push(line); continue; }
    flush();
    const title = heading[1]!.trim();
    current = { id: title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""), title, text: "" };
  }
  flush();
  return sections;
}

export function guideCommand(args: string[], command = invokedAs()): number {
  let json = args.includes("--json");
  try {
    const { values } = parseFlags("guide", args, { json: { type: "boolean" } }, false);
    json = !!values.json;
  } catch (e) {
    if (!(e instanceof FlagError)) throw e;
    if (json) process.stdout.write(JSON.stringify(withNotice({ status: "error", error: { code: "usage", message: e.message, next: e.next } })) + "\n");
    else process.stderr.write(`${safe(e.message)}\n\nUsage:\n  aivi guide [--json]\n`);
    return 2;
  }
  const text = guideText(VERSION, readDoc(GUIDE_FILE), command);
  if (json) process.stdout.write(JSON.stringify(withNotice({ status: "ok", version: VERSION, command, text, sections: guideSections() })) + "\n");
  else process.stdout.write(text);
  return 0;
}
