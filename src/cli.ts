// aivi: write Aivi custom templates, preview them on your phone, save and
// release them. The commands are listed, with their help, in commands.ts;
// this file runs the preview ones:
//
//   aivi pair      start a server in the background if needed, print the code as text
//   aivi status    is a server running, is a phone connected (or wait for one)
//   aivi render    send one draft to the phone, print its report
//   aivi dev       send a draft on every save
//   aivi stop      stop the running server
//   aivi serve     hold the phone connection in the foreground
//
// The template and account commands are in templates.ts, the skill in
// skill.ts, `aivi guide` in guide.ts and `aivi setup` in setup.ts. Every command takes --json and never prompts without a terminal.
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import type { ParseArgsConfig } from "node:util";
import type { Server } from "node:http";
import { EVAL_LIMITS, ISLAND_PICTURES, PreviewError, PreviewServer, SERVER_FEATURES, VERSION, isIslandPicture, isLimitedRegion, isLocaleTag, noMlKemHere, uniqueRenders, type DraftsState, type ErrorCode, type EvalRequest, type EvalResult, type Look, type PhoneInfo, type RenderRequest, type RenderResult, type ServerEvent, type PictureRect } from "./server.ts";
import { ControlClient, claimPath, serveControl, status, stop, type Renderer, type Status } from "./control.ts";
import { ConfigDirError, configDir, controlEndpoint, pairing, rememberPhone, savePairing, type ControlEndpoint } from "./config.ts";
import { LockBusyError, UnsafePathError, acquireLock, inFolder, safeMkdir, writeFileAtomic } from "./files.ts";
import { encode, toTerminal, toText } from "./qr.ts";
import { isName, parseAt, type RenderSpec } from "./protocol.ts";
import { watchFiles, type Watch } from "./watch.ts";
import { safe } from "./text.ts";
import { WIDGET_FAMILIES, printIssue, templateCommand, undeclaredFamilies, undeclaredNote } from "./templates.ts";
import { SourceMap } from "./source.ts";
import { defaultInstant, defaultSystem, defaultValues, hasScenarioSystem, scenarioDraft, scenarioNames, type ScenarioDraft, type ScenarioSystem } from "./defaults.ts";
import { COMMAND, GROUPS, TOP_LEVEL, helpFor, nextFor, overview, suggest, suggestCommand, summaryOf, usageFor } from "./commands.ts";
import { FlagError, REPEATABLE, closestValue, commandLine, joinNegativeAt, nextAfter, parseFlags, withFix, type Fix } from "./args.ts";

export { joinNegativeAt };
import { skillCommand, syncSkills } from "./skill.ts";
import { guideCommand } from "./guide.ts";
import { setupCommand } from "./setup.ts";
import { BoundedLog, RateLimiter } from "./log.ts";
import { EXIT, exitFor } from "./exit.ts";
import { ApiError, session } from "./api.ts";
import { announceNotice, startNotices, withNotice } from "./notice.ts";
import { SampleError, assetFiles, isAsset, largeAssets, referencesIn, sampleFiles, scenarioReferences, type LargeAsset, type SampleFile } from "./samples.ts";
import { sessionName, templateDisplayName, type SessionTag } from "./sessions.ts";
import { alreadyPaired, appName, confirmationsText, infoText, pairedWith, phoneAivi, phoneBrief, phoneName, phoneWithApp, type PhoneSays } from "./phone.ts";
import { hoist, shareLets } from "./answers.ts";
import { stressSample, type StressResult } from "./stress.ts";


class UsageError extends Error {
  /** The command to run next, for --json (`error.next`). */
  readonly next?: string;
  /**
   * A value on the command line that is wrong, and the closest right one:
   * `main` builds `next` from it and the line as run (args.ts, `nextAfter`).
   */
  readonly fix?: Fix;
  constructor(message: string, next?: string, fix?: Fix) {
    super(message);
    this.next = next;
    this.fix = fix;
  }
}

let json = false;
const out = (line: string) => process.stdout.write(line + "\n");
const err = (line: string) => process.stderr.write(line + "\n");
const emit = (obj: unknown) => out(JSON.stringify(withNotice(obj)));
/** With --json, a long wait says so as one JSON line on stderr; stdout keeps its one object. */
const progress = (event: Record<string, unknown>) => { if (json) err(JSON.stringify(event)); };

function list(values: string[] | undefined): string[] {
  return (values ?? []).flatMap((v) => v.split(",")).map((s) => s.trim()).filter(Boolean);
}

/** A --flag in seconds, as milliseconds. `fallback` is in seconds too. */
export function seconds(value: string | undefined, fallback: number, flag: string): number {
  if (value === undefined) return Math.round(fallback * 1000);
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new UsageError(`--${flag} takes a number of seconds`);
  return Math.round(n * 1000);
}

/** A JSON file as read: its value and its text (for finding issues in it by line and column). */
interface Source { path: string; text: string; value: unknown }

function readJson(path: string, what: string): Source {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch (e) { throw new UsageError(`cannot read ${what} ${path}: ${(e as Error).message}`); }
  try { return { path, text, value: JSON.parse(text) }; } catch (e) {
    const at = new SourceMap(text).syntaxError?.position;
    throw new UsageError(`${what} ${path}${at ? `:${at.line}:${at.column}` : ""} is not valid JSON: ${(e as Error).message}`);
  }
}

// The Dynamic Island's regions, which the phone always draws dark. The
// `_limited` ones are the compact regions drawn width-limited (`$limited`
// true), as the Island draws them in landscape.
const ISLAND_REGIONS = [
  "compact_leading", "compact_trailing", "compact_leading_limited", "compact_trailing_limited",
  "minimal", "expanded_leading", "expanded_trailing", "expanded_center", "expanded_bottom",
] as const;
const EXPANDED_REGIONS = ["expanded_leading", "expanded_trailing", "expanded_center", "expanded_bottom"];
// Everything the phone draws dark: the regions, and the pictures of the whole Island.
const ISLAND = new Set<string>([...ISLAND_REGIONS, ...ISLAND_PICTURES]);
/** Every name `--family` takes in render and dev: the widget sizes, the Live Activity's regions, the limited ones and the whole Island's pictures. */
const RENDER_FAMILIES: readonly string[] = [...WIDGET_FAMILIES, "lock_screen", "small", ...ISLAND_REGIONS, ...ISLAND_PICTURES];
/** `--family all`: every family and region the template declares, as --png without --family. */
const ALL_FAMILIES = "all";

/**
 * Whether `template` can read `$limited`: a system name is always spelled
 * out, so a template without the text never reads it (as the app decides).
 */
export function readsLimited(template: unknown): boolean {
  return JSON.stringify(template ?? null).includes("$limited");
}

/**
 * The widget families and the Live Activity regions `template` declares,
 * each compact region again width-limited when the template reads
 * `$limited` (otherwise it would draw the same), and the pictures of the
 * whole Dynamic Island that show its regions: `island_expanded` with an
 * expanded region, `island_compact` with a compact one, and
 * `island_compact_limited` too when it reads `$limited`.
 */
export function declaredFamilies(template: unknown): string[] {
  const t = (template && typeof template === "object" ? template : {}) as { families?: unknown; activity?: { regions?: unknown } };
  const families = Array.isArray(t.families) ? t.families.filter((f): f is string => typeof f === "string" && isName(f)) : [];
  const regions = t.activity?.regions && typeof t.activity.regions === "object" && !Array.isArray(t.activity.regions) ? Object.keys(t.activity.regions).filter(isName) : [];
  const compact = regions.filter((r) => r === "compact_leading" || r === "compact_trailing");
  const limited = readsLimited(template) ? compact.map((r) => `${r}_limited`) : [];
  const island = [
    ...(regions.some((r) => EXPANDED_REGIONS.includes(r)) ? ["island_expanded"] : []),
    ...(compact.length ? ["island_compact"] : []), ...(limited.length ? ["island_compact_limited"] : []),
  ];
  return [...families, ...regions, ...limited, ...island];
}

/**
 * The renders to ask for, and whether they are every declared one rather
 * than named. Without --family the phone draws every declared family and
 * region and sends no pictures; --mode or --png without --family, or
 * --family all, name every declared one here, each region of the Dynamic
 * Island and each picture of the whole Island once, in dark (the phone
 * draws them dark whatever the mode).
 */
function renders(d: DraftArgs, template: unknown): { specs: RenderSpec[]; implicit: boolean } {
  const image = !!d.png;
  const all = d.families.includes(ALL_FAMILIES);
  let families = d.families.filter((f) => f !== ALL_FAMILIES);
  const implicit = all || (!d.families.length && (d.modes.length > 0 || image));
  if (implicit) {
    const declared = declaredFamilies(template);
    if (!declared.length) throw new UsageError(`${all ? "--family all" : `${d.modes.length ? "--mode" : "--png"} without --family`} draws every family the template declares, and ${basename(d.template)} declares none: name them with --family`);
    families = [...declared, ...families];
  }
  const modesOf = (family: string) => (implicit && ISLAND.has(family) ? ["dark"] : d.modes.length ? d.modes : ["light"]);
  return { specs: uniqueRenders(families.flatMap((family) => modesOf(family).map((mode) => ({ family, mode, image })))), implicit };
}

type Values = Record<string, string | boolean | string[] | undefined> & { json?: boolean };

/** `args` of `aivi <path>`: a mistyped flag is a usage error with the closest flag of that command (args.ts). */
function parse(path: string, args: string[], options: ParseArgsConfig["options"]): { values: Values; positionals: string[] } {
  try {
    const parsed = parseFlags(path, args, { json: { type: "boolean" }, ...options });
    return { values: parsed.values as Values, positionals: parsed.positionals };
  } catch (e) {
    if (e instanceof FlagError) throw new UsageError(e.message, e.next);
    throw e;
  }
}

function showPairing(url: string, simulatorUrl: string | undefined, qr: boolean): void {
  if (qr) {
    try {
      err(toTerminal(encode(url)));
    } catch {
      err("(the pairing link is too long for a QR code here; paste it instead)");
    }
  }
  err(`\nScan in Aivi (Develop > Scan Pairing Code), or open:\n  ${safe(url)}`);
  if (simulatorUrl) err(`Simulator on this Mac:\n  ${safe(simulatorUrl)}`);
  err("");
}

// Server events come from the network, so their logging is bounded (see log.ts).
let eventLog: BoundedLog | undefined;
const rejections = new RateLimiter(5, 10_000);

function logEvent(e: ServerEvent): void {
  if (e.event === "listening") return; // announced by startServer once the control socket is up too
  eventLog ??= new BoundedLog(json ? process.stdout : process.stderr);
  if (e.event === "phone_rejected") {
    const { show, summary } = rejections.allow();
    if (summary) eventLog.write(json ? JSON.stringify({ event: "phone_rejected_summary", count: summary }) : `${summary} more connections were rejected`);
    if (!show) return;
  }
  if (json) { eventLog.write(JSON.stringify(e)); return; }
  if (e.event === "phone_connected") {
    eventLog.write(`phone connected: ${safe(phoneWithApp(e.phone, "unnamed"))}${e.phone.address ? ` from ${safe(e.phone.address)}` : ""}`);
    const note = postQuantumNote(e.phone);
    if (note) eventLog.write(note);
  }
  else if (e.event === "phone_disconnected") eventLog.write(`phone disconnected (${safe(e.reason || e.code)})`);
  else if (e.event === "phone_confirmations") eventLog.write(`phone ${confirmationsText({ confirmations: e.confirmations })}`);
  else if (e.event === "phone_rejected")
    eventLog.write(e.code === 4401 ? `a phone with a different pairing tried to connect from ${safe(e.address)}; scan the current code` : `rejected a connection from ${safe(e.address)}: ${safe(e.reason)} (${e.code})`);
}

interface Started { server: PreviewServer; control: Server; shutdown: () => Promise<void>; stopped: Promise<void> }

const OUTPUT_BUDGET = 64 * 1024;

/** Waits `ms`, or less if `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

/**
 * Resolves true once stdout and stderr have at most OUTPUT_BUDGET bytes
 * waiting, false if either is closed. Gives up early when `signal` aborts.
 */
export async function outputReady(signal: AbortSignal, streams: NodeJS.WritableStream[] = [process.stdout, process.stderr]): Promise<boolean> {
  for (const stream of streams as (NodeJS.WritableStream & { writableLength: number; destroyed: boolean; writableEnded?: boolean })[]) {
    while (!signal.aborted) {
      if (stream.destroyed || stream.writableEnded) return false;
      if (stream.writableLength <= OUTPUT_BUDGET) break;
      await new Promise<void>((resolve) => {
        const done = () => {
          stream.off("drain", done); stream.off("close", done); stream.off("error", done);
          signal.removeEventListener("abort", done);
          resolve();
        };
        stream.on("drain", done); stream.on("close", done); stream.on("error", done);
        signal.addEventListener("abort", done);
      });
    }
  }
  return !signal.aborted;
}

/** Calls `fn` on Ctrl-C or SIGTERM until the returned function removes it. */
export function onSignal(fn: () => void): () => void {
  process.once("SIGINT", fn);
  process.once("SIGTERM", fn);
  return () => { process.off("SIGINT", fn); process.off("SIGTERM", fn); };
}

/** Resolves on the first Ctrl-C or SIGTERM. Listen early, so a signal during startup is not lost. */
function signalled(): Promise<void> {
  return new Promise((resolve) => {
    process.once("SIGINT", () => resolve());
    process.once("SIGTERM", () => resolve());
  });
}

/** Starts the preview server and its local control socket; on any failure, stops whatever already started. */
async function startServer(opts: { port?: number; host?: string; name?: string; fresh: boolean; qr: boolean; bonjour: boolean; bind?: string }): Promise<Started> {
  const dir = configDir();
  const path = controlEndpoint(dir);
  // Held from probing the control socket until the new one is published, so
  // two starts can never remove each other's socket or interleave pairing writes.
  let release: () => void;
  try {
    release = await acquireLock(join(dir, "preview.lock"));
  } catch (e) {
    if (e instanceof LockBusyError) throw new PreviewError("busy", e.message);
    throw e;
  }
  try {
    return await startLocked(opts, dir, path);
  } finally {
    release();
  }
}

async function startLocked(opts: { port?: number; host?: string; name?: string; fresh: boolean; qr: boolean; bonjour: boolean; bind?: string }, dir: string, path: ControlEndpoint): Promise<Started> {
  await claimPath(path);
  const saved = pairing(opts.fresh, dir);
  const make = (port: number | undefined) => {
    const s = new PreviewServer({ secret: saved.secret, port, host: opts.host, name: opts.name, bonjour: opts.bonjour, bind: opts.bind });
    s.onEvent = (e) => {
      logEvent(e);
      // Kept with the pairing, so `aivi pair` can say the phone is paired while it is away.
      if (e.event === "phone_connected") rememberPhone(saved.secret, e.phone.device, dir);
    };
    return s;
  };
  let server = make(opts.port ?? saved.port);
  try {
    await server.start();
  } catch (e) {
    await server.stop();
    if ((e as NodeJS.ErrnoException).code !== "EADDRINUSE" || opts.port !== undefined) throw e;
    // The saved port is taken: take another. The phone finds it over Bonjour, or rescans.
    server = make(0);
    await server.start();
  }
  let control: Server | undefined;
  try {
    if (server.port !== saved.port) savePairing({ secret: saved.secret, port: server.port, ...(saved.phone ? { phone: saved.phone } : {}) }, dir);
    if (!json || opts.qr) showPairing(server.url(), opts.host ? undefined : server.url("127.0.0.1"), opts.qr);
    // Checked at start: a Node without ML-KEM serves every phone with version 1, and says why.
    const postQuantum = server.mlKem !== undefined;
    if (!postQuantum && !json) err(`no post-quantum protection for any phone: ${noMlKemHere()}`);
    let stopping: Promise<void> | undefined;
    const shutdown = () => (stopping ??= (async () => {
      control?.close();
      await server.stop();
    })());
    let stoppedByRequest!: () => void;
    const stopped = new Promise<void>((resolve) => (stoppedByRequest = resolve));
    control = await serveControl(path, server, () => { void shutdown().then(stoppedByRequest); });
    // Only now can `aivi render` reach this server: announce it.
    if (json) emit({ event: "listening", port: server.port, url: server.url(), serverId: server.serverId, control: path.path, postQuantum, ...(postQuantum ? {} : { noPostQuantum: noMlKemHere() }) });
    return { server, control, shutdown, stopped };
  } catch (e) {
    control?.close();
    await server.stop();
    throw e;
  }
}

async function serve(args: string[]): Promise<number> {
  const { values } = parse("serve", args, {
    port: { type: "string" }, host: { type: "string" }, bind: { type: "string" }, name: { type: "string" },
    "new-pairing": { type: "boolean" }, "no-qr": { type: "boolean" }, "no-bonjour": { type: "boolean" },
  });
  json = !!values.json;
  const signal = signalled();
  const port = values.port === undefined ? undefined : Number(values.port);
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) throw new UsageError("--port takes a port number");
  const started = await startServer({
    port, host: values.host as string | undefined, name: values.name as string | undefined, bind: values.bind as string | undefined, fresh: !!values["new-pairing"], qr: !values["no-qr"], bonjour: !values["no-bonjour"],
  });
  if (!json) err(`serving on port ${started.server.port}; drafts from \`${COMMAND.render}\` and \`${COMMAND.dev}\` go to the phone. Ctrl-C stops.`);
  process.on("SIGHUP", () => {}); // keep running when the terminal goes away
  await Promise.race([signal, started.stopped]);
  await started.shutdown();
  return 0;
}

/** The picture's file as --png was typed: the file itself, or the folder as typed and the picture's name. */
function imagePath(png: string, template: string, image: { family: string; mode: string }, count: number): string {
  if (extname(png).toLowerCase() === ".png") {
    if (count !== 1) throw new UsageError("--png names one file, but more than one image was asked for; pass a folder");
    return png;
  }
  return inFolder(png, `${basename(template, extname(template))}--${image.family}--${image.mode}.png`);
}

/**
 * A picture written: where, and for the whole Dynamic Island where its
 * camera is, in the picture's points, with `camera_gap`, the content's
 * distance to it, or null and `camera_gap_unavailable` saying why.
 */
interface WrittenImage {
  family: string; mode: string; scale: number; path: string; camera?: PictureRect;
  camera_gap?: number | null; camera_gap_unavailable?: string;
  /** Under `CAMERA_GAP_MIN`: the warning, also said on stderr without --json. */
  camera_gap_warning?: string;
}

/** Under this many points to the camera, `render` warns: Aivi's own margin, not a platform guarantee. */
export const CAMERA_GAP_MIN = 4;

/**
 * `camera_gap` and why it is missing, for a picture: only a picture of
 * the whole Island has one; an Aivi without the `camera_gap` feature
 * measures none. Exported for tests.
 */
export function gapOf(image: { family: string; camera?: PictureRect; cameraGap?: number }, phone: PhoneInfo | null | undefined): Pick<WrittenImage, "camera_gap" | "camera_gap_unavailable"> {
  if (typeof image.cameraGap === "number") return { camera_gap: image.cameraGap };
  if (!isIslandPicture(image.family) || !image.camera) return { camera_gap: null, camera_gap_unavailable: "not a picture of the whole Dynamic Island" };
  if (!phone?.features?.includes("camera_gap")) return { camera_gap: null, camera_gap_unavailable: `${phoneAivi(phone ?? {}, "the phone")} doesn't measure it; update Aivi on the phone` };
  return { camera_gap: null, camera_gap_unavailable: "the phone sent no measurement for this picture" };
}

/** The warning for a picture whose content comes closer to the camera than `CAMERA_GAP_MIN` points, or undefined. Exported for tests. */
export function gapWarning(image: { family: string; mode: string; camera_gap?: number | null }): string | undefined {
  if (typeof image.camera_gap !== "number" || image.camera_gap >= CAMERA_GAP_MIN) return undefined;
  return `${image.family} ${image.mode}: content ${image.camera_gap} pt from the camera, under ${CAMERA_GAP_MIN} pt; ${CAMERA_GAP_MIN} pt is Aivi's own margin, not a platform guarantee (the expanded regions reach about 2 pt from it unless the template pads them)`;
}

/**
 * Writes the pictures under `png`. Each `path` opens as it is: with a
 * relative --png, the folder as typed and the file's name (relative to the
 * folder aivi runs in, so `--png shots` gives `shots/card--system_small--light.png`);
 * with an absolute one, the real path written.
 */
function writeImages(result: RenderResult, png: string | undefined, template: string, phone?: PhoneInfo): WrittenImage[] {
  if (!png) return [];
  return result.images.map((image) => {
    const typed = imagePath(png, template, image, result.images.length);
    const wanted = resolve(typed);
    // The folder must be safe from other users, checked component by component and created only
    // below checked parts (safeMkdir); then a fresh file is renamed into place, so an existing
    // symlink at the name is replaced, never written through.
    const written = join(safeMkdir(dirname(wanted), 0o755), basename(wanted));
    writeFileAtomic(written, image.png, 0o644);
    const path = isAbsolute(png) ? written : typed;
    const gap = gapOf(image, phone);
    const warning = gapWarning({ family: image.family, mode: image.mode, ...gap });
    return { family: image.family, mode: image.mode, scale: image.scale, path, ...(image.camera ? { camera: image.camera } : {}), ...gap, ...(warning ? { camera_gap_warning: warning } : {}) };
  });
}

/** Where the camera is in a picture of the whole Island, as `render` prints it beside the file. */
export function cameraText(camera: PictureRect, gap?: number | null): string {
  return `camera at x ${camera.x}, y ${camera.y}, ${camera.width} x ${camera.height} pt${typeof gap === "number" ? `, content ${gap} pt from it` : ""}`;
}

interface Finding { path?: string; message?: string; code?: string; suggestion?: string; family?: string; mode?: string; file?: string | null; line?: number | null; column?: number | null }

/**
 * The headline and the pictures written on stdout; the report's errors and
 * warnings on stderr, as file:line:column with the line, as `validate`
 * prints them.
 */
/** The phone report's budget rows, in its order, with the names its report shows. */
const BUDGET_ROWS: [key: string, name: string][] = [
  ["views", "Drawn views"], ["cells", "Cells"], ["path_commands", "Path commands"], ["effects", "Effects"],
  ["text", "Text"], ["pixels", "Pixels drawn"], ["pictures", "Pictures"], ["steps", "Steps"],
];
/**
 * The phone's report `budget` as the phone's report
 * shows it: the same names, and each row's count as the phone sent it
 * (text in the language's text cost, never rounded to kilobytes), so the
 * two never disagree. Undefined without a budget.
 */
export function budgetLine(report: unknown): string | undefined {
  const budget = report && typeof report === "object" ? (report as { budget?: unknown }).budget : undefined;
  if (!budget || typeof budget !== "object" || Array.isArray(budget)) return undefined;
  const rows: string[] = [];
  for (const [key, name] of BUDGET_ROWS) {
    const row = (budget as Record<string, unknown>)[key] as { used?: unknown; limit?: unknown } | undefined;
    if (row && typeof row.used === "number" && typeof row.limit === "number") rows.push(`${name} ${row.used} of ${row.limit}`);
  }
  return rows.length ? `budget: ${rows.join(", ")}` : undefined;
}

/**
 * How a headline names the phone: with the Aivi that drew it and its iOS
 * the first time and whenever they change (an update, another phone), so
 * a watch or a sweep of scenarios says it once; by name otherwise. `said`
 * keeps what was said last.
 */
export function headlinePhone(phone: PhoneSays, said: { last?: string }): string {
  const full = phoneWithApp(phone);
  if (full === said.last) return phoneName(phone);
  said.last = full;
  return full;
}

/** Notes say how a picture relates to the phone, beside the findings: nothing to fix. */
function printNotes(report: { notes?: unknown }): void {
  for (const item of Array.isArray(report.notes) ? report.notes : []) {
    const f = (item && typeof item === "object" ? item : { message: item }) as Finding;
    const which = typeof f.family === "string" ? ` [${f.family}${typeof f.mode === "string" ? ` ${f.mode}` : ""}]` : "";
    out(`  note: ${safe(String(f.message ?? f.code ?? JSON.stringify(item)))}${safe(which)}`);
  }
}

function printResult(template: string, result: RenderResult, images: WrittenImage[], sources: Sources, scenario: string | undefined, said: { last?: string }): void {
  const phone = safe(headlinePhone(result.phone, said));
  const report = (result.report && typeof result.report === "object" ? result.report : {}) as { errors?: unknown; warnings?: unknown; notes?: unknown; at?: unknown };
  const at = typeof report.at === "string" ? `, at ${safe(report.at)}` : "";
  const count = (v: unknown, word: string) => (Array.isArray(v) && v.length ? `, ${v.length} ${word}${v.length === 1 ? "" : "s"}` : "");
  const which = scenario === undefined ? "" : ` (scenario ${safe(JSON.stringify(scenario))})`;
  out(`${safe(basename(template))}${which}: ${result.ok ? "ok" : "refused"}${count(report.errors, "error")}${count(report.warnings, "warning")}, ${result.rttMs.toFixed(0)} ms on ${phone}${at}`);
  const budget = budgetLine(report);
  if (budget) out(`  ${safe(budget)}`);
  printFindings(report, sources);
  printNotes(report);
  for (const i of images) {
    out(`  wrote ${safe(i.path)}${i.camera ? ` (${cameraText(i.camera, i.camera_gap)})` : ""}`);
    if (i.camera_gap_warning) err(`  warning: ${safe(i.camera_gap_warning)}`);
  }
  // A phone that keeps sessions shows the one the person picked: say when it isn't this one.
  if (result.session !== undefined && result.onScreen != null && result.onScreen !== result.session)
    out(`  session ${safe(result.session)}, drawn offscreen: the phone shows ${safe(result.onScreen)}`);
}

/**
 * The develop session a command's drafts go in (`sessions.ts`): `--session`,
 * else AIVI_SESSION, else the git worktree `file` is in, else its folder.
 * With the template's display name and path. Exported for tests.
 */
export function sessionFor(file: string | undefined, flag: string | undefined): SessionTag {
  const { name, from } = sessionName({ flag, env: process.env.AIVI_SESSION, file });
  if (!name) throw new UsageError(`${from === "flag" ? "--session" : "AIVI_SESSION"} needs letters or digits (it becomes a name like pixel-pet)`);
  return { name, ...(file === undefined ? {} : { template: templateDisplayName(file), file: resolve(file) }) };
}

/** A report's errors and warnings on stderr, each placed in its file where it can be. */
function printFindings(report: { errors?: unknown; warnings?: unknown }, sources: Sources): void {
  const texts = new Map([[sources.template.path, sources.template.text], ...(sources.values ? [[sources.values.path, sources.values.text] as const] : [])]);
  for (const [label, items] of [["error", report.errors], ["warning", report.warnings]] as const)
    for (const item of Array.isArray(items) ? items : []) {
      const f = (item && typeof item === "object" ? item : { message: item }) as Finding;
      // Which render found it, for the findings of one render.
      const which = typeof f.family === "string" ? ` [${f.family}${typeof f.mode === "string" ? ` ${f.mode}` : ""}]` : "";
      const message = `${String(f.message ?? f.code ?? JSON.stringify(item))}${which}`;
      if (typeof f.file === "string" && typeof f.line === "number") {
        printIssue(f.file, texts.get(f.file) ?? "", { ...f, message, pointer: f.path, line: f.line, column: f.column ?? null }, label);
      } else {
        err(`  ${label}: ${f.path !== undefined ? `${safe(f.path)}: ` : ""}${safe(message)}${f.code ? ` (${safe(f.code)})` : ""}`);
        if (typeof f.suggestion === "string") err(`    did you mean: ${safe(f.suggestion)}`);
      }
    }
}

function printError(template: string | undefined, e: PreviewError): void {
  const next = nextFor(e.code);
  if (json) emit({ status: "error", error: { code: e.code, message: e.message, ...e.details, ...(next ? { next } : {}) } });
  else err(`${template ? `${safe(basename(template))}: ` : ""}${safe(e.message)}`);
}

export interface DraftArgs {
  template: string; valuesPath?: string; png?: string; timeout?: string; families: string[]; modes: string[]; at?: string;
  /** `--scenario NAME`: the template's scenario whose values and instant are drawn. */
  scenario?: string;
  /** `--locale TAG` and `--hour-cycle h12|h23` (render only): what the phone draws in. */
  locale?: string;
  hourCycle?: string;
  /** `--session NAME`: the develop session the drafts go in (else AIVI_SESSION, else the worktree). */
  session?: string;
  /** `--no-interactive`: `$env.interactive` false, as a host that can't send a press draws; absent: as the surface. */
  interactive?: false;
  /** `--sample stress`: the drawn values lengthened by `stressSample`. */
  stress?: true;
}


/** The appearances `--mode` draws in; the widget modes are the template's own, drawn by the report itself. */
const MODES = ["light", "dark"];
const WIDGET_MODES = ["full_color", "accented", "vibrant"];

/** `--mode` checked here, before anything is sent: light or dark, with the closest for a typo. */
function checkMode(mode: string): void {
  if (MODES.includes(mode)) return;
  if (WIDGET_MODES.includes(mode))
    throw new UsageError(`--mode takes light or dark, not "${mode}": ${mode} is a widget mode ($mode), and the report already renders each size in its modes`);
  const good = closestValue(mode, MODES);
  throw new UsageError(`--mode takes light or dark, not "${mode}"${good ? `; did you mean ${good}?` : ""}`, undefined, good ? { flag: "mode", bad: mode, good, list: true } : undefined);
}

/** `systemSmall` as `system_small`: the app takes both spellings of a family. */
const snakeCase = (name: string) => name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

/**
 * `--family` checked here, before anything is sent: each name a widget
 * size, a Live Activity region, a limited compact region or a picture of
 * the whole Island (in either spelling), or one the template declares (a
 * size from an Aivi newer than this aivi goes to the phone as it is).
 * Otherwise a usage error with the closest name, never `refused` at line 1.
 */
function checkFamilies(families: string[], template: string): void {
  let declared: string[] | undefined;
  for (const f of families) {
    if (f === ALL_FAMILIES || RENDER_FAMILIES.includes(f) || RENDER_FAMILIES.includes(snakeCase(f))) continue;
    declared ??= (() => { try { return declaredFamilies(JSON.parse(readFileSync(template, "utf8"))); } catch { return []; } })();
    if (declared.includes(f)) continue;
    const good = closestValue(f, [...RENDER_FAMILIES, ...declared, ALL_FAMILIES]);
    throw new UsageError(
      `--family "${f}" is not a widget size, Live Activity region or Island picture${good ? `; did you mean ${good}?` : ""} (\`${COMMAND.docs} families\` lists them)`,
      good ? undefined : `${COMMAND.docs} families`, good ? { flag: "family", bad: f, good, list: true } : undefined,
    );
  }
}

function draftArgs(path: "render" | "dev", args: string[], extra: ParseArgsConfig["options"] = {}) {
  const parsed = parse(path, joinNegativeAt(args), {
    values: { type: "string" }, family: { type: "string", multiple: true }, mode: { type: "string", multiple: true },
    png: { type: "string" }, timeout: { type: "string" }, at: { type: "string" }, scenario: { type: "string", multiple: true },
    session: { type: "string" }, interactive: { type: "boolean" }, "no-interactive": { type: "boolean" }, ...extra,
  });
  json = !!parsed.values.json;
  const template = parsed.positionals[0];
  if (!template || parsed.positionals.length > 1) throw new UsageError("name one template file");
  const png = parsed.values.png as string | undefined;
  const d: DraftArgs = {
    template, png, valuesPath: parsed.values.values as string | undefined, timeout: parsed.values.timeout as string | undefined,
    families: list(parsed.values.family as string[]), modes: list(parsed.values.mode as string[]),
    at: parsed.values.at as string | undefined,
    ...(parsed.values.session === undefined ? {} : { session: parsed.values.session as string }),
    ...interactiveOf(parsed.values),
  };
  for (const m of d.modes) checkMode(m);
  checkFamilies(d.families, template);
  // Checked now, so a typo fails before anything starts; resolved again for each draft (`+2h` stays two hours ahead).
  if (d.at !== undefined && parseAt(d.at) === undefined)
    throw new UsageError(`--at takes a time relative to now (+2h, -30m, +1d) or a date-time (2026-07-17T17:07:00+02:00), not "${d.at}"`);
  return { d, values: parsed.values, scenarios: (parsed.values.scenario as string[] | undefined) ?? [] };
}

/**
 * `--no-interactive` as a draft takes it: `interactive: false`, or nothing
 * (`--interactive` says the default, as the surface, so a script can).
 */
function interactiveOf(values: Values): Pick<DraftArgs, "interactive"> {
  if (values.interactive && values["no-interactive"]) throw new UsageError("give --interactive or --no-interactive, not both");
  return values["no-interactive"] ? { interactive: false } : {};
}

/** The note for a phone whose Aivi draws `$env.interactive` false in every preview. */
export const INTERACTIVE_NOTE = "this Aivi draws controls as where no press can be made; update it to see them live";

/**
 * Whether `template` can show what `$env.interactive` changes: it reads it,
 * or has a control (an `action`, or the activity's `activity_actions`).
 */
export function drawsControls(template: unknown): boolean {
  const text = JSON.stringify(template ?? null);
  return text.includes("$env.interactive") || text.includes('"action"') || text.includes('"activity_actions"');
}

/**
 * The phone's report as the CLI gives it: each of `renders` with the
 * `interactive` it was drawn with (false from an Aivi without the
 * `interactive` feature, which draws it false everywhere), and for such an
 * Aivi, a draft that asked for the default (no `--no-interactive`) and a
 * template with controls, `INTERACTIVE_NOTE` among the notes. Exported for tests.
 */
export function withInteractive(report: unknown, phone: PhoneInfo | null | undefined, asked: false | undefined, template: unknown): unknown {
  if (!report || typeof report !== "object" || Array.isArray(report)) return report;
  if (phone?.features?.includes("interactive")) return report;
  const r = report as Record<string, unknown>;
  const renders = Array.isArray(r.renders)
    ? r.renders.map((x) => (x && typeof x === "object" && !Array.isArray(x) ? { ...(x as Record<string, unknown>), interactive: false } : x))
    : undefined;
  const note = asked === undefined && drawsControls(template) ? [{ code: "interactive_unsupported", message: INTERACTIVE_NOTE }] : [];
  const notes = note.length ? [...(Array.isArray(r.notes) ? r.notes : []), ...note] : undefined;
  return { ...r, ...(renders ? { renders } : {}), ...(notes ? { notes } : {}) };
}

/** `--scenario all`: every scenario of the template. */
const ALL_SCENARIOS = "all";
/** What a sweep of scenarios says once, beside its list, unless a scenario's differs (answers.ts). */
const SWEEP_SHARED = ["session", "onScreen", "phone"];

/** Why `name` names no scenario of `template` (read from `file`), with the names it has. */
function noScenario(file: string, template: unknown, name: string): UsageError {
  const names = scenarioNames(template);
  const has = names.length ? `; its scenarios: ${names.map((n) => JSON.stringify(n)).join(", ")}` : "; it has none";
  const good = name === ALL_SCENARIOS ? undefined : closestValue(name, names);
  if (good === undefined) return new UsageError(`${basename(file)} has no scenario ${JSON.stringify(name)}${has}`);
  return new UsageError(`${basename(file)} has no scenario ${JSON.stringify(name)}; did you mean ${JSON.stringify(good)}? (${has.slice(2)})`, undefined, { flag: "scenario", bad: name, good });
}

/**
 * The scenarios `--scenario` names, in order, each once: `all` is every
 * scenario of the template, in its order. Exported for tests.
 */
export function namedScenarios(file: string, template: unknown, asked: string[]): string[] {
  const names = scenarioNames(template);
  const out: string[] = [];
  for (const name of asked) {
    const list = name === ALL_SCENARIOS ? names : [name];
    if (name === ALL_SCENARIOS && !names.length) throw noScenario(file, template, name);
    for (const n of list) {
      if (!names.includes(n)) throw noScenario(file, template, n);
      if (!out.includes(n)) out.push(n);
    }
  }
  return out;
}

/** Names Windows keeps for devices, whatever the extension. */
const RESERVED_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/;

/**
 * The folder a scenario's pictures go in (`--scenario all`): its name in
 * lowercase letters, digits and dashes, which every platform's file system
 * holds, unique among `taken` (which it joins). Exported for tests.
 */
export function scenarioFolder(name: string, taken: Set<string>): string {
  let base = name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/, "");
  if (!base || RESERVED_NAME.test(base)) base = base ? `scenario-${base}` : "scenario";
  let folder = base;
  for (let i = 2; taken.has(folder); i++) folder = `${base}-${i}`;
  taken.add(folder);
  return folder;
}

/** The server features a request needs (`SERVER_FEATURES`): an older server drops a field it doesn't know. Exported for tests. */
export function needs(req: RenderRequest): string[] {
  const limited = !req.limitedIfSupported && req.renders.some((r) => isLimitedRegion(r.family));
  const island = !req.islandIfSupported && req.renders.some((r) => isIslandPicture(r.family));
  return [
    ...(req.at === undefined ? [] : ["at"]), ...(req.defaultAt === undefined ? [] : ["default_at"]), ...(limited ? ["limited_island"] : []),
    ...(req.samples?.length ? ["samples"] : []), ...(req.samples?.some(isAsset) ? ["assets"] : []), ...(req.locale !== undefined || req.hourCycle !== undefined ? ["locale"] : []),
    ...(req.session || req.show ? ["sessions"] : []), ...(island ? ["whole_island"] : []), ...(req.interactive === false ? ["interactive"] : []),
    // An older server passes neither `system` on nor knows to refuse an older phone the template.
    ...(req.system !== undefined || hasScenarioSystem(req.template) ? ["system"] : []),
  ];
}

/**
 * `req` as a server with `features` can pass it on: limited compact regions
 * and pictures of the whole Island that were not asked for by name are left
 * out for a server from before them, which would send them to any phone.
 * Exported for tests.
 */
export function forServer(req: RenderRequest, features: readonly string[]): RenderRequest {
  let out = req;
  if (out.limitedIfSupported && !features.includes("limited_island")) {
    const { limitedIfSupported: _, ...rest } = out;
    out = { ...rest, renders: out.renders.filter((r) => !isLimitedRegion(r.family)) };
  }
  if (out.islandIfSupported && !features.includes("whole_island")) {
    const { islandIfSupported: _, ...rest } = out;
    out = { ...rest, renders: out.renders.filter((r) => !isIslandPicture(r.family)) };
  }
  return out;
}

/**
 * The pictures of the whole Island `req` asked for as part of every
 * declared one that were not drawn, and why: the running server is from
 * before them (`features`), or the phone's Aivi is (its `ready` features in
 * `phone`). Empty when they were drawn. Exported for tests.
 */
export function islandLeftOut(req: RenderRequest, features: readonly string[], phone: PhoneInfo): { families: string[]; message: string } | undefined {
  if (!req.islandIfSupported) return undefined;
  const families = [...new Set(req.renders.filter((r) => isIslandPicture(r.family)).map((r) => r.family))];
  if (!families.length) return undefined;
  if (!features.includes("whole_island"))
    return { families, message: `left out ${families.join(", ")}: the running \`aivi serve\` is older than this aivi and can't pass pictures of the whole Dynamic Island on; restart it (\`aivi stop\`, then \`aivi pair\` or \`aivi serve\`) to draw them` };
  if (!phone.features?.includes("whole_island"))
    return { families, message: `left out ${families.join(", ")}: ${phoneAivi(phone, "the phone")} can't draw the whole Dynamic Island yet; update Aivi on the phone to draw them` };
  return undefined;
}

/**
 * What `aivi dev` watches: the template, the values file, and every picture
 * they name now (next to the template), whether or not it exists yet: a
 * picture created after the preview started is drawn when it appears.
 * Exported for tests.
 */
export function watchedFiles(d: DraftArgs): string[] {
  const files = [resolve(d.template), ...(d.valuesPath ? [resolve(d.valuesPath)] : [])];
  let names: string[] = [];
  try {
    const template: unknown = JSON.parse(readFileSync(d.template, "utf8"));
    names = scenarioReferences(template);
    // The asset files too: a re-exported sprite is drawn again.
    for (const a of assetFiles(template)) if (!names.includes(a.name)) names.push(a.name);
    if (d.valuesPath) referencesIn(JSON.parse(readFileSync(d.valuesPath, "utf8")), names);
  } catch { /* unreadable for now: the draft says why */ }
  const folder = dirname(resolve(d.template));
  return [...files, ...names.slice(0, 64).map((n) => join(folder, n))];
}

/**
 * What a draft (or an eval) is drawn with: the template, the values and the
 * scenario's name, the instant (`at` from --at, else `defaultAt`, the
 * instant the values are for), and how old the values are (`system`: the
 * scenario's, or without a values file the default scenario's).
 */
function drawn(d: DraftArgs): { template: Source; values?: Source; drawn: unknown; scenario?: string; system?: ScenarioSystem; at?: string; defaultAt?: string } {
  const template = readJson(d.template, "template");
  const values = d.valuesPath ? readJson(d.valuesPath, "values") : undefined;
  // Without --values, the template's own sample values (its default scenario).
  const drawn = values ? values.value : defaultValues(template.value);
  // --scenario: that scenario's values over them (or over the values file), as the template
  // language says a tool draws a scenario; the phone is told its name.
  let scenario: ScenarioDraft | undefined;
  if (d.scenario !== undefined) {
    scenario = scenarioDraft(template.value, d.scenario, drawn);
    if (!scenario) throw noScenario(d.template, template.value, d.scenario);
  }
  // Drawn at the instant the values are for: the scenario's `at` (else the default instant), or
  // without --values the default instant. A relative --at counts from it, and without --at the
  // phone draws at it. A values file alone is drawn as before: at --at, else now.
  const written = scenario ? scenario.at : values ? undefined : defaultInstant(template.value);
  const from = written === undefined ? undefined : parseAt(written);
  // Only an offset counts from that instant; `now` is the clock's now.
  const base = from === undefined || d.at?.trim() === "now" ? undefined : new Date(from);
  const at = d.at === undefined ? undefined : parseAt(d.at, base);
  // How old the values are: the scenario's own `system`, or with the template's own
  // sample values the default scenario's; a values file alone says nothing of its age.
  const system = scenario ? scenario.system : values ? undefined : defaultSystem(template.value);
  return {
    template, values, drawn: scenario ? scenario.values : drawn, scenario: scenario?.name, ...(system === undefined ? {} : { system }),
    ...(at === undefined ? {} : { at }), ...(at === undefined && from !== undefined ? { defaultAt: from } : {}),
  };
}

/** The draft to send, and the files it came from (to place the report's issues in them). Exported for tests. */
export function request(d: DraftArgs): { req: RenderRequest; sources: Sources; stress?: StressResult; large: LargeAsset[] } {
  const { template, values, drawn: seed, scenario: named, system, at, defaultAt } = drawn(d);
  // --sample stress: the scenario's values (or the file's) lengthened. The phone is not told the
  // scenario's name, as the values are no longer the scenario's; they are drawn at its instant.
  const t = template.value;
  const stress = d.stress ? stressSample(t && typeof t === "object" && !Array.isArray(t) ? (t as Record<string, unknown>).inputs : undefined, seed) : undefined;
  const valuesDrawn = stress ? stress.values : seed;
  const scenario = stress ? undefined : named;
  const { specs, implicit } = renders(d, template.value);
  // The sample pictures the scenarios and the values name, next to the template: a missing or
  // unusable one is said here, before anything is sent.
  let samples: SampleFile[];
  try {
    samples = sampleFiles(template.value, d.template, values?.value);
  } catch (e) {
    if (e instanceof SampleError) throw new UsageError(`${basename(d.template)}: ${e.message}`);
    throw e;
  }
  return {
    req: {
      template: template.value,
      values: valuesDrawn,
      renders: specs,
      ...(at === undefined ? {} : { at }), ...(defaultAt === undefined ? {} : { defaultAt }),
      // Every declared region, the limited ones and the whole Island's pictures included: an older
      // phone is sent the rest.
      ...(implicit && specs.some((r) => isLimitedRegion(r.family)) ? { limitedIfSupported: true } : {}),
      ...(implicit && specs.some((r) => isIslandPicture(r.family)) ? { islandIfSupported: true } : {}),
      ...(samples.length ? { samples } : {}),
      ...(scenario === undefined ? {} : { scenario }),
      // Kept for a stress sample too: the values are longer, not younger.
      ...(system === undefined ? {} : { system }),
      ...(d.locale === undefined ? {} : { locale: d.locale }), ...(d.hourCycle === undefined ? {} : { hourCycle: d.hourCycle }),
      ...(d.interactive === false ? { interactive: false as const } : {}),
    },
    // Stressed values come from no file: their findings are placed in the template.
    sources: { template, ...(stress ? {} : { values }) },
    ...(stress ? { stress } : {}),
    // Asset files that may store larger than the upload takes: a warning.
    large: largeAssets(template.value, d.template),
  };
}

/** `--sample stress` as the CLI reads it: true, or undefined; anything else is a usage error. */
function sampleOf(given: unknown): true | undefined {
  if (given === undefined) return undefined;
  if (given === "stress") return true;
  const good = closestValue(String(given), ["stress"]);
  throw new UsageError(`--sample takes stress, not "${String(given)}"`, undefined, good ? { flag: "sample", bad: String(given), good } : undefined);
}

/** What --json says of a stress sample: the values, whether complete, what kept its seed. */
function stressJson(stress: StressResult | undefined): Record<string, unknown> {
  return stress ? { stress: { sample: STRESS_NOTE, complete: stress.complete, kept: stress.kept, values: stress.values } } : {};
}

/** What --json says of asset files over 128 KiB (`largeAssets`): `largeAssets`, when there are any. */
function largeJson(large: LargeAsset[]): Record<string, unknown> {
  return large.length ? { largeAssets: large } : {};
}

/** Each asset file over 128 KiB, as a warning line. */
function printLarge(large: LargeAsset[]): void {
  for (const l of large) out(`  warning: ${safe(l.message)}`);
}

/** Said with every stress sample. */
export const STRESS_NOTE = "a stress sample: long values built from the scenario's, not a worst case and not a proof that every value fits";

function printStress(stress: StressResult | undefined): void {
  if (!stress) return;
  out(`  note: ${STRESS_NOTE}`);
  for (const k of stress.kept) out(`  note: ${safe(k.pointer)}: ${k.message}`);
}

interface Sources { template: Source; values?: Source }

/**
 * The report with every finding placed in its file: `file`, `line` and
 * `column` (null when the place is unknown) next to the phone's `path`, a
 * JSON pointer into the template, or under `/values` into the values.
 */
export function locateReport(report: unknown, sources: Sources): unknown {
  if (!report || typeof report !== "object" || Array.isArray(report)) return report;
  const maps = new Map<Source, SourceMap>();
  const mapOf = (s: Source) => { let m = maps.get(s); if (!m) maps.set(s, (m = new SourceMap(s.text))); return m; };
  const place = (item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const f = item as Record<string, unknown>;
    if (typeof f.path !== "string") return item;
    // About the values: a path under /values, or a `values.*` finding about the whole of them
    // (`values.not_object`), which the app reports at path "".
    const whole = f.path === "" && typeof f.code === "string" && f.code.startsWith("values.");
    const inValues = whole || f.path === "/values" || f.path.startsWith("/values/");
    const source = inValues ? sources.values : sources.template;
    // `pointer` as `validate` names it: the same JSON pointer as `path`.
    if (!source) return { ...f, pointer: f.path, file: null, line: null, column: null };
    const pointer = inValues ? f.path.replace(/^\/values/, "") : f.path;
    const at = mapOf(source).locate(pointer, !inValues && typeof f.offset === "number" ? f.offset : null);
    return { ...f, pointer: f.path, file: source.path, line: at?.line ?? null, column: at?.column ?? null };
  };
  const r = report as Record<string, unknown>;
  return {
    ...r,
    ...(Array.isArray(r.errors) ? { errors: r.errors.map(place) } : {}),
    ...(Array.isArray(r.warnings) ? { warnings: r.warnings.map(place) } : {}),
  };
}

/**
 * Why a server with `features` can't pass on a request that needs `wanted`,
 * or undefined: a server from an older aivi would drop what it doesn't know
 * (`at`, `defaultAt`, sample pictures) and the phone would draw without it,
 * or has no route at all (`aivi eval`). Exported for tests.
 */
export function unsupported(features: readonly string[], wanted: string[]): PreviewError | undefined {
  const missing = wanted.filter((f) => !features.includes(f));
  if (!missing.length) return undefined;
  const what = missing.includes("eval") ? "expressions (`aivi eval`)" : missing.includes("at") ? "--at" : missing.includes("locale") ? "--locale and --hour-cycle" : missing.includes("default_at") ? "the instant the template's sample values are for"
    : missing.includes("samples") ? "sample pictures (sample:<file>)" : missing.includes("assets") ? "a template's asset files (assets with \"file\")" : missing.includes("sessions") ? "develop sessions (several agents sharing the phone)"
    : missing.includes("whole_island") ? `pictures of the whole Dynamic Island (${ISLAND_PICTURES.join(", ")})`
    : missing.includes("interactive") ? "--no-interactive" : "the limited compact regions";
  return new PreviewError("unsupported", `the running \`aivi serve\` is older than this aivi and can't pass ${what} on: restart it (\`aivi stop\`, then \`aivi pair\` or \`aivi serve\`)`);
}

async function renderer(start: boolean, wanted: string[] = []): Promise<{ renderer: Renderer; local?: Started; features: readonly string[] }> {
  const path = controlEndpoint();
  try {
    const running = await status(path);
    const refused = unsupported(running.features ?? [], wanted);
    if (refused) throw refused;
    return { renderer: new ControlClient(path), features: running.features ?? [] };
  } catch (e) {
    if (!start || !(e instanceof PreviewError) || e.code !== "no_server") throw e;
  }
  const local = await startServer({ fresh: false, qr: true, bonjour: true });
  return { renderer: local.server, local, features: SERVER_FEATURES };
}

async function render(args: string[]): Promise<number> {
  const { d: parsed, values, scenarios } = draftArgs("render", args, { wait: { type: "string" }, locale: { type: "string" }, "hour-cycle": { type: "string" }, show: { type: "boolean" }, sample: { type: "string" } });
  const stress = sampleOf(values.sample);
  const d: DraftArgs = { ...parsed, ...drawnIn(values.locale as string | undefined, values["hour-cycle"] as string | undefined), ...(stress ? { stress } : {}) };
  // The session the drafts go in, and whether one is put in front of the person (`--show`).
  const tag = sessionFor(d.template, d.session);
  const show = !!values.show;
  const timeoutMs = seconds(values.timeout as string | undefined, 15, "timeout");
  const waitMs = seconds(values.wait as string | undefined, 0, "wait");
  // One scenario named: drawn as one draft, its pictures where --png says. Several (or `all`):
  // one draft each, in turn, each scenario's pictures in a folder of its own under --png.
  const names = scenarios.length ? namedScenarios(d.template, readJson(d.template, "template").value, scenarios) : [];
  if (names.length > 1 || scenarios.includes(ALL_SCENARIOS)) {
    if (show) throw new UsageError("--show puts one scenario in front of the person; name one with --scenario");
    return renderScenarios(d, names, { timeoutMs, waitMs }, tag);
  }
  const one = names.length ? { ...d, scenario: names[0] } : d;
  const drafted = request(one);
  const { sources } = drafted;
  const req: RenderRequest = { ...drafted.req, session: tag, ...(show ? { show: true } : {}) };
  if (d.png && extname(d.png).toLowerCase() === ".png" && req.renders.length !== 1)
    throw new UsageError("--png names one file, but more than one image was asked for; pass a folder");
  const { renderer: r, features } = await renderer(false, needs(req));
  const result = await r.render(forServer(req, features), { timeoutMs, waitMs });
  const images = writeImages(result, d.png, d.template, result.phone);
  const report = withInteractive(locateReport(result.report, sources), result.phone, req.interactive, req.template);
  const scenario = one.scenario === undefined ? {} : { scenario: one.scenario };
  const undeclared = undeclaredFamilies(req.template);
  const leftOut = islandLeftOut(req, features, result.phone);
  if (json) emit({ status: result.ok ? "ok" : "refused", ...scenario, ...sessionOf(result), rttMs: Math.round(result.rttMs), phone: phoneBrief(result.phone), report: shareLets(report), images, ...(undeclared.length ? { undeclared } : {}), ...(leftOut ? { leftOut } : {}), ...stressJson(drafted.stress), ...largeJson(drafted.large) });
  else {
    printResult(d.template, { ...result, report }, images, sources, one.scenario, {});
    printStress(drafted.stress);
    printLarge(drafted.large);
    if (undeclared.length) out(`  ${undeclaredNote(undeclared)}`);
    if (leftOut) out(`  note: ${safe(leftOut.message)}`);
  }
  return result.ok ? 0 : 1;
}

/** The session a draft went in and the one the phone shows (`onScreen`, null before it says), for --json; nothing from an older server. */
function sessionOf(result: RenderResult): Record<string, unknown> {
  return result.session === undefined ? {} : { session: result.session, ...(result.onScreen === undefined ? {} : { onScreen: result.onScreen }) };
}

/** `--locale` and `--hour-cycle`, checked, as `DraftArgs` takes them. */
function drawnIn(locale: string | undefined, hourCycle: string | undefined): Pick<DraftArgs, "locale" | "hourCycle"> {
  if (locale !== undefined && !isLocaleTag(locale)) throw new UsageError(`--locale takes a language tag (en-US, de, pt-BR), not "${locale}"`);
  if (hourCycle !== undefined && hourCycle !== "h12" && hourCycle !== "h23") {
    const good = closestValue(hourCycle, ["h12", "h23"]);
    throw new UsageError(`--hour-cycle takes h12 or h23, not "${hourCycle}"${good ? `; did you mean ${good}?` : ""}`, undefined, good ? { flag: "hour-cycle", bad: hourCycle, good } : undefined);
  }
  return { ...(locale === undefined ? {} : { locale }), ...(hourCycle === undefined ? {} : { hourCycle }) };
}

/**
 * `render --scenario all` (or several --scenario): each scenario drawn in
 * turn as its own draft, so the phone shows each and names it. With --png,
 * each scenario's pictures go in a folder of its own (`scenarioFolder`).
 * The first error stops the sweep; with --json, the scenarios drawn before
 * it are in the error's object.
 */
async function renderScenarios(d: DraftArgs, names: string[], options: { timeoutMs: number; waitMs: number }, tag: SessionTag): Promise<number> {
  if (d.png && extname(d.png).toLowerCase() === ".png")
    throw new UsageError("--png names one file, but each scenario has its own pictures; pass a folder");
  // Every draft is built before the first is sent: a scenario that can't be drawn stops nothing halfway.
  const taken = new Set<string>();
  const drafts = names.map((name) => {
    const folder = d.png ? scenarioFolder(name, taken) : undefined;
    const x = request({ ...d, scenario: name });
    return { name, folder, sources: x.sources, stress: x.stress, large: x.large, req: { ...x.req, session: tag } };
  });
  const wanted = [...new Set(drafts.flatMap((x) => needs(x.req)))];
  const { renderer: r, features } = await renderer(false, wanted);
  const done: Record<string, unknown>[] = [];
  let refused = false;
  let leftOut: ReturnType<typeof islandLeftOut>;
  const said = {};
  for (const x of drafts) {
    let result: RenderResult;
    try {
      result = await r.render(forServer(x.req, features), options);
    } catch (e) {
      if (!(e instanceof PreviewError)) throw e;
      if (!json) { printError(d.template, e); return exitFor(e.code); }
      const next = nextFor(e.code);
      const drawn = hoist(done, SWEEP_SHARED);
      emit({ status: "error", error: { code: e.code, message: e.message, scenario: x.name, ...e.details, ...(next ? { next } : {}) }, ...drawn.shared, scenarios: drawn.entries });
      return exitFor(e.code);
    }
    const images = writeImages(result, x.folder === undefined ? undefined : inFolder(d.png!, x.folder), d.template, result.phone);
    const report = withInteractive(locateReport(result.report, x.sources), result.phone, x.req.interactive, x.req.template);
    refused ||= !result.ok;
    leftOut ??= islandLeftOut(x.req, features, result.phone);
    if (json) done.push({ scenario: x.name, status: result.ok ? "ok" : "refused", ...sessionOf(result), rttMs: Math.round(result.rttMs), phone: phoneBrief(result.phone), report: shareLets(report), images, ...stressJson(x.stress) });
    else {
      printResult(d.template, { ...result, report }, images, x.sources, x.name, said);
      printStress(x.stress);
    }
  }
  const undeclared = undeclaredFamilies(drafts[0]?.req.template);
  // What every scenario shares (the session, the phone) is said once, beside the list.
  const drawn = hoist(done, SWEEP_SHARED);
  // Said once, after every scenario: each left the same pictures out.
  // The template's asset files are the same for every scenario: said once.
  const large = drafts[0]?.large ?? [];
  if (json) emit({ status: refused ? "refused" : "ok", ...drawn.shared, scenarios: drawn.entries, ...(undeclared.length ? { undeclared } : {}), ...(leftOut ? { leftOut } : {}), ...largeJson(large) });
  else {
    printLarge(large);
    if (undeclared.length) out(`  ${undeclaredNote(undeclared)}`);
    if (leftOut) out(`  note: ${safe(leftOut.message)}`);
  }
  return refused ? 1 : 0;
}

/** The widget families and the Live Activity regions `--family` and `--region` name. */
const FAMILY_NAMES = new Set<string>(WIDGET_FAMILIES);
const REGION_NAMES = new Set<string>(["lock_screen", "small", ...ISLAND_REGIONS]);
/** The most characters of one value `aivi eval` prints without --json. */
const EVAL_SHOWN = 2000;

/**
 * Which tree `aivi eval` evaluates for: --family or --region, else the
 * template's first declared family, else its Live Activity's `lock_screen`
 * (its first region), else none. Exported for tests.
 */
export function evalTarget(template: unknown, family?: string, region?: string): string | undefined {
  if (family !== undefined && region !== undefined) throw new UsageError("give --family or --region, not both");
  if (family !== undefined) {
    if (!FAMILY_NAMES.has(family) && !REGION_NAMES.has(family)) {
      const good = closestValue(family, [...FAMILY_NAMES, ...REGION_NAMES]);
      throw new UsageError(`"${family}" is not a widget family or a Live Activity region${good ? `; did you mean ${good}?` : ""} (\`${COMMAND.docs} families\` lists them)`,
        good ? undefined : `${COMMAND.docs} families`, good ? { flag: "family", bad: family, good } : undefined);
    }
    return family;
  }
  if (region !== undefined) {
    if (FAMILY_NAMES.has(region)) throw new UsageError(`"${region}" is a widget family, not a Live Activity region: give it with --family`);
    if (!REGION_NAMES.has(region)) {
      const good = closestValue(region, [...REGION_NAMES]);
      throw new UsageError(`"${region}" is not a Live Activity region${good ? `; did you mean ${good}?` : ""} (\`${COMMAND.docs} families\` lists them)`,
        good ? undefined : `${COMMAND.docs} families`, good ? { flag: "region", bad: region, good } : undefined);
    }
    return region;
  }
  const declared = declaredFamilies(template);
  return declared.find((f) => FAMILY_NAMES.has(f)) ?? (declared.includes("lock_screen") ? "lock_screen" : declared[0]);
}

/** One expression's result as `aivi eval --json` gives it: the expression, then the phone's answer, with a column for an offset. */
function evalEntry(expression: string, answer: unknown): Record<string, unknown> {
  const a = (answer && typeof answer === "object" ? answer : {}) as Record<string, unknown>;
  const error = a.error && typeof a.error === "object" ? (a.error as Record<string, unknown>) : undefined;
  if (!error) return { expression, ...a };
  return { expression, ...a, error: { ...error, ...(typeof error.offset === "number" ? { column: error.offset + 1 } : {}) } };
}

async function evalCommand(args: string[]): Promise<number> {
  const parsed = parse("eval", joinNegativeAt(args), {
    template: { type: "string" }, values: { type: "string" }, scenario: { type: "string" }, at: { type: "string" },
    family: { type: "string" }, region: { type: "string" }, mode: { type: "string" }, locale: { type: "string" },
    "hour-cycle": { type: "string" }, wait: { type: "string" }, timeout: { type: "string" }, session: { type: "string" },
    interactive: { type: "boolean" }, "no-interactive": { type: "boolean" },
  });
  json = !!parsed.values.json;
  const v = parsed.values as Record<string, string | undefined>;
  const { interactive } = interactiveOf(parsed.values);
  const expressions = parsed.positionals;
  if (!expressions.length) throw new UsageError("give an expression to evaluate, in single quotes: aivi eval 'round(2.5)'");
  if (expressions.length > EVAL_LIMITS.expressions) throw new UsageError(`at most ${EVAL_LIMITS.expressions} expressions at once`);
  for (const e of expressions) {
    if (!e.trim()) throw new UsageError("an expression is empty");
    if ([...e].length > EVAL_LIMITS.length) throw new UsageError(`an expression has at most ${EVAL_LIMITS.length} characters`);
  }
  if (!v.template && (v.values !== undefined || v.scenario !== undefined))
    throw new UsageError(`--${v.values !== undefined ? "values" : "scenario"} needs --template: the values are bound to a template's inputs`);
  if (v.mode !== undefined) checkMode(v.mode);
  const { hourCycle } = drawnIn(v.locale, v["hour-cycle"]);
  if (v.at !== undefined && parseAt(v.at) === undefined)
    throw new UsageError(`--at takes a time relative to now (+2h, -30m, +1d) or a date-time (2026-07-17T17:07:00+02:00), not "${v.at}"`);
  const timeoutMs = seconds(v.timeout, 15, "timeout");
  const waitMs = seconds(v.wait, 0, "wait");

  // With a template: its default values (or --values), a scenario over them, at the instant they are for.
  let sources: Sources | undefined;
  let fields: Pick<EvalRequest, "template" | "values" | "at" | "scenario" | "system"> = {};
  if (v.template) {
    const d: DraftArgs = { template: v.template, valuesPath: v.values, families: [], modes: [], at: v.at, scenario: v.scenario };
    const x = drawn(d);
    sources = { template: x.template, values: x.values };
    const at = x.at ?? x.defaultAt;
    fields = {
      template: x.template.value, values: x.drawn, ...(at === undefined ? {} : { at }), ...(x.scenario === undefined ? {} : { scenario: x.scenario }),
      ...(x.system === undefined ? {} : { system: x.system }),
    };
  } else if (v.at !== undefined) {
    fields = { values: {}, at: parseAt(v.at)! };
  }
  const target = evalTarget(fields.template, v.family, v.region);
  // Waits in its session's line: one agent's evals never hold up another's drafts.
  const tag = sessionFor(v.template, v.session);
  const req: EvalRequest = {
    expressions, ...fields, ...(target === undefined ? {} : { family: target }), ...(v.mode === undefined ? {} : { mode: v.mode }),
    ...(v.locale === undefined ? {} : { locale: v.locale }), ...(hourCycle === undefined ? {} : { hourCycle }), session: { name: tag.name },
    ...(interactive === false ? { interactive } : {}),
  };
  const { renderer: r } = await renderer(false, ["eval", ...(interactive === false ? ["interactive"] : []), ...(hasScenarioSystem(fields.template) ? ["system"] : [])]);
  const result = await r.evaluate(req, { timeoutMs, waitMs });
  // An Aivi without the `interactive` feature reads `$env.interactive` false: said for an expression that reads it.
  const reads = expressions.some((e) => e.includes("$env")) || drawsControls(fields.template);
  const report = withInteractive(sources ? locateReport(result.report, sources) : result.report, result.phone, interactive, reads ? "$env.interactive" : null);
  const results = expressions.map((e, i) => evalEntry(e, result.results[i]));
  const failed = results.some((x) => x.error !== undefined);
  if (json) {
    emit({
      status: failed ? "failed" : "ok", template: v.template ?? null, ...(fields.scenario === undefined ? {} : { scenario: fields.scenario }),
      rttMs: Math.round(result.rttMs), phone: phoneBrief(result.phone), system: result.system, results, report,
    });
    return failed ? 1 : 0;
  }
  printEval({ ...result, report }, results, sources, v.mode ?? "light");
  return failed ? 1 : 0;
}

/** `aivi eval` without --json: what was evaluated for, then each expression and what it gives. */
function printEval(result: EvalResult, results: Record<string, unknown>[], sources: Sources | undefined, mode: string): void {
  const system = (result.system && typeof result.system === "object" ? result.system : {}) as Record<string, unknown>;
  const env = (system.env && typeof system.env === "object" ? system.env : {}) as Record<string, unknown>;
  const phone = safe(phoneWithApp(result.phone));
  const target = typeof system.family === "string" ? system.family : typeof system.region === "string" ? system.region : "no family or region";
  const size = typeof env.width === "number" && typeof env.height === "number" ? ` (${env.width} x ${env.height})` : "";
  const limited = system.limited === true ? ", $limited" : "";
  const now = typeof system.now === "string" ? `, $now ${system.now}` : "";
  // How old the values are, when the scenario says (its `system`): absent from an older Aivi's answer.
  const age = typeof system.updated_at === "string" ? `, $updated_at ${system.updated_at}` : "";
  const stale = system.stale === true ? ", $stale" : "";
  const shown = env.dark === true ? "dark" : mode;
  out(safe(`${target}${size}${limited}, ${shown}${now}${age}${stale}, ${result.rttMs.toFixed(0)} ms on ${phone}`));
  for (const x of results) {
    out(safe(String(x.expression)));
    const e = x.error as { code?: unknown; message?: unknown; column?: unknown; suggestion?: unknown; origin?: unknown } | undefined;
    if (e) {
      const where = typeof e.column === "number" ? ` at column ${e.column}` : "";
      const from = typeof e.origin === "string" ? `; it reads ${e.origin}, which failed` : "";
      out(safe(`  ${String(e.code ?? "error")}${where}: ${String(e.message ?? "")}${from}`));
      if (typeof e.suggestion === "string") out(safe(`  did you mean: ${e.suggestion}`));
      continue;
    }
    let text = JSON.stringify(x.value ?? null);
    const length = [...text].length;
    if (length > EVAL_SHOWN) text = `${[...text].slice(0, EVAL_SHOWN).join("")} ... (${length} characters; --json gives it whole)`;
    const cut = x.truncated === true ? ", cut short by the phone" : "";
    out(safe(`  = ${text} (${String(x.type ?? "?")}${cut})`));
  }
  const report = (result.report && typeof result.report === "object" ? result.report : {}) as { errors?: unknown; warnings?: unknown; notes?: unknown };
  if (sources) printFindings(report, sources);
  printNotes(report);
}

async function dev(args: string[]): Promise<number> {
  const { d: parsed, scenarios } = draftArgs("dev", args);
  if (scenarios.length > 1 || scenarios.includes(ALL_SCENARIOS))
    throw new UsageError(`\`${COMMAND.dev}\` draws one scenario; \`${COMMAND.render} --scenario all\` draws each in turn`);
  // Checked on every save (request): a scenario renamed while `dev` runs is said, and the next save draws again.
  const d: DraftArgs = scenarios.length ? { ...parsed, scenario: scenarios[0] } : parsed;
  const signal = signalled();
  if (d.png && extname(d.png).toLowerCase() === ".png") throw new UsageError(`--png takes a folder in \`${COMMAND.dev}\``);
  const timeoutMs = seconds(d.timeout, 15, "timeout");
  const waitForever = 24 * 3600 * 1000; // a person is scanning the code; wait for them
  // What the drafts need, from the first: a template that gains or loses its default instant
  // while `dev` runs is drawn as the running server can.
  // Every draft goes in this session: the worktree's, so agents in other worktrees keep their own.
  const tag = sessionFor(d.template, d.session);
  let first: string[] = [...(d.at === undefined ? [] : ["at"]), "sessions"];
  try { first = needs({ ...request(d).req, session: tag }); } catch { /* reported by the first draft */ }
  const { renderer: r, local, features } = await renderer(true, first);
  // Ctrl-C cancels the request in flight, down to the server, so an abandoned draft never reaches the phone.
  const cancel = new AbortController();
  void signal.then(() => cancel.abort());
  let dirty = false;
  let reconnects = 0; // drafts in a row lost to a disconnect
  // The phone connection that answered the last draft, and the last one a resend was started for:
  // a phone that connects again (Template Preview closed and opened, the app back from the
  // background) gets the current draft again, once per connection.
  let delivered: string | undefined;
  let offered: string | undefined;
  // This session's last draft (its id), and the last draft from elsewhere it was put back after: a
  // one-off `aivi render` (another file, a scenario) leaves the phone showing that, so once it is over
  // the phone is sent this session's draft again, once per such render.
  let mine: number | undefined;
  let restored: number | undefined;
  // Whether the note on the whole Island's pictures left out was printed.
  let leftOutSaid = false;
  // The phone and its Aivi as the last headline named them: said again only when they change.
  const phoneSaid = {};
  // The watched files follow the template and values: a new or renamed picture reference is watched
  // from the next save on (set below, once the watcher exists).
  let rewatch = () => {};
  const once = async (): Promise<number> => {
    rewatch();
    let req: RenderRequest;
    let sources: Sources;
    let large: LargeAsset[];
    try {
      ({ req, sources, large } = request(d));
    } catch (e) {
      // As `aivi render` says the same mistake: `usage`, and `next` by the same rule (a scenario
      // renamed in the file: this line with the closest one). The watch goes on; the next save draws again.
      const usage = e instanceof UsageError || e instanceof UnsafePathError;
      const next = e instanceof UsageError ? (e.fix ? nextAfter("dev", withFix(args, e.fix)) : e.next) : undefined;
      if (json) emit({ status: "error", error: { code: usage ? "usage" : "invalid_request", message: (e as Error).message, ...(next ? { next } : {}) } });
      else err(safe((e as Error).message));
      return 2;
    }
    try {
      // A draft that gained a picture since the first needs `samples`: an older server would drop
      // the pictures and the phone draw placeholders. (Its instant is drawn as the server can, above.)
      const refused = unsupported(features, needs(req).filter((f) => f === "samples" || f === "assets"));
      if (refused) throw refused;
      const result = await r.render(forServer({ ...req, watch: true, session: tag }, features), { timeoutMs, waitMs: waitForever, signal: cancel.signal });
      reconnects = 0;
      delivered = connectionOf(result.phone);
      mine = result.draftId;
      const images = writeImages(result, d.png, d.template, result.phone);
      const report = withInteractive(locateReport(result.report, sources), result.phone, req.interactive, req.template);
      const scenario = d.scenario === undefined ? {} : { scenario: d.scenario };
      const leftOut = islandLeftOut(req, features, result.phone);
      if (json) emit({ status: result.ok ? "ok" : "refused", ...scenario, rttMs: Math.round(result.rttMs), phone: phoneBrief(result.phone), report: shareLets(report), images, ...(leftOut ? { leftOut } : {}), ...largeJson(large) });
      else {
        printResult(d.template, { ...result, report }, images, sources, d.scenario, phoneSaid);
        // Each draft: the warning goes once the file is made smaller.
        printLarge(large);
        // Once a watch: every save leaves the same pictures out.
        if (leftOut && !leftOutSaid) out(`  note: ${safe(leftOut.message)}`);
        leftOutSaid ||= !!leftOut;
      }
      return result.ok ? 0 : 1;
    } catch (e) {
      if (cancel.signal.aborted) return EXIT.interrupted;
      if (!(e instanceof PreviewError)) throw e;
      // Another watch of this file in the session sent a newer draft before this one went: it shows that.
      if (e.code === "superseded") return 0;
      printError(d.template, e);
      // In watch mode, send the draft again once the phone is back (with backoff, see below).
      if (e.code === "disconnected") { dirty = true; reconnects++; }
      return exitFor(e.code);
    }
  };
  // Everything below runs inside one try/finally: whatever ends the preview
  // (Ctrl-C, an error, a failed watch), the watcher and a server started
  // here are closed.
  let watcher: Watch | undefined;
  try {
    // One draft at a time; saves during a render collapse into one more send.
    let running = false;
    let failure: unknown;
    let failed!: () => void;
    const fatal = new Promise<void>((resolve) => (failed = resolve));
    const send = async () => {
      if (running) { dirty = true; return; }
      running = true;
      try {
        do {
          dirty = false;
          // A phone that keeps dropping must not make this loop spin or pile up output:
          // back off between resends, and wait while nobody reads what was printed.
          if (reconnects) await pause(Math.min(250 * 2 ** (reconnects - 1), 10_000), cancel.signal);
          if (!(await outputReady(cancel.signal))) { failed(); return; } // output closed: nobody is listening
          if (cancel.signal.aborted) return;
          await once();
        } while (dirty && !cancel.signal.aborted);
      } finally {
        running = false;
      }
    };
    // An unexpected failure in a send ends the preview through `fatal`, not as an unhandled rejection.
    const kick = () => { send().catch((e: unknown) => { failure ??= e; failed(); }); };
    // The pictures the files name are watched too (a re-exported cover is drawn again), and the
    // list follows the files: each send looks again.
    let files = watchedFiles(d);
    try {
      watcher = watchFiles(files, kick);
    } catch (e) {
      throw new UsageError(`cannot watch ${files.map((f) => safe(f)).join(" and ")}: ${safe((e as Error).message)}`);
    }
    rewatch = () => {
      const now = watchedFiles(d);
      if (now.length === files.length && now.every((f, i) => f === files[i])) return;
      try {
        const next = watchFiles(now, kick);
        watcher?.close();
        watcher = next;
        files = now;
        if (!json) err(`watching ${files.map((f) => safe(basename(f))).join(", ")}`);
      } catch { /* keep the old watch; the next send tries again */ }
    };
    if (!json) err(`watching ${files.map((f) => safe(basename(f))).join(" and ")}; Ctrl-C stops`);
    kick();
    // A connection held open while this watch runs: the server ends the watch when it closes, so the
    // session says so at once however this process stops (on Windows, a process stopped from outside
    // runs no handler, and the `ended` look below is never sent). Held again after a server restart.
    if (r instanceof ControlClient) {
      const held = r;
      void (async () => {
        while (!cancel.signal.aborted) {
          const taken = await held.holdWatch(tag.name, cancel.signal).catch(() => true);
          if (!taken) return; // a server from an older CLI: the looks say it all
          await pause(RECONNECT_POLL_MS, cancel.signal);
        }
      })();
    }
    // Watch for a phone that connects again while nothing is being sent: it shows no draft until it gets one.
    // And for a one-off render that drew something else after this session's draft: once it is over, the
    // phone shows this session's draft again.
    void (async () => {
      while (!cancel.signal.aborted) {
        await pause(RECONNECT_POLL_MS, cancel.signal);
        if (cancel.signal.aborted) continue;
        let look: Look;
        // Also says this watch still runs, a send in progress or waiting in line included: the
        // session stays listed on the phone, and its file's, while it does.
        try { look = await r.look(cancel.signal, { session: tag.name, state: "alive" }); } catch { continue; } // the server is restarting or gone: the send says so
        const now = look.phone ? connectionOf(look.phone) : undefined;
        if (!now || running) continue;
        // A phone that keeps sessions asks the server for the session it shows (it sends it again), and a
        // render never takes its screen: nothing to send again or put back.
        if (keepsSessions(look.phone, features)) {
          delivered = now;
          offered = now;
          // A server that was restarted since this watch's last draft holds none of it: send it again.
          if (mine !== undefined && Array.isArray(look.sessions) && !look.sessions.some((x) => x.name === tag.name && x.seq > 0)) kick();
          continue;
        }
        if (now !== delivered && now !== offered) {
          offered = now;
          kick();
        } else if (now === delivered && mine !== undefined && look.drafts && replaced(look.drafts, mine) && look.drafts.last !== restored) {
          restored = look.drafts.last;
          kick();
        }
      }
    })();
    await Promise.race([signal, fatal, ...(local ? [local.stopped] : [])]);
    if (failure) throw failure;
    return 0;
  } finally {
    cancel.abort();
    watcher?.close();
    // The session's watch ended: it ends in an hour now, like any other.
    if (!local) await r.look(undefined, { session: tag.name, state: "ended" }).catch(() => {});
    await local?.shutdown();
  }
}

/** Whether the phone keeps develop sessions (and the server passes them on): its screen follows the person, not each draft. */
export const keepsSessions = (phone: PhoneInfo | null | undefined, features: readonly string[]) =>
  !!phone?.features?.includes("sessions") && features.includes("sessions");

/** How often `dev` looks for a phone that connected again, or a one-off render that is over. */
const RECONNECT_POLL_MS = 1000;
/**
 * How long the phone is left on a one-off render's draft before `dev` puts its own back: long enough
 * that a sweep of renders one after another (`aivi render` per scenario) runs through, short enough
 * that the stage is soon back on the file being edited.
 */
export const RESTORE_AFTER_MS = 2000;

/**
 * Whether a one-off render replaced `mine` on the phone and is over: the last draft a watching session
 * sent is `mine` (so another `aivi dev` that sent one since keeps the phone), something else was sent
 * after it, and nothing has been sent or waited for `RESTORE_AFTER_MS`. Exported for tests.
 */
export function replaced(drafts: DraftsState, mine: number): boolean {
  return drafts.watched === mine && drafts.last !== mine && !drafts.busy && drafts.idleMs >= RESTORE_AFTER_MS;
}
/** One phone connection: a reconnect gets a new `connectedAt`. */
const connectionOf = (p: PhoneInfo) => `${p.connectedAt} ${p.address ?? ""}`;

/**
 * A version 1 connection: X25519 alone, so traffic
 * recorded now could be read by someone who later has both the pairing
 * secret and a quantum computer. Empty for version 2, and for a server of
 * an older CLI, which says nothing of it.
 */
export const postQuantumNote = (phone: PhoneInfo | null | undefined): string =>
  phone?.protocol === 1 ? `  no post-quantum protection: ${safe(phone.noPostQuantum ?? "the phone offered only version 1 of the handshake")}` : "";
const withNote = (line: string, s: Status) => (postQuantumNote(s.phone) ? `${line}\n${postQuantumNote(s.phone)}` : line);
/** What the phone's Aivi can't do for this computer, said before a push finds out (its build is named beside it). */
const phoneCan = (s: Status) => (s.phone && !s.phone.templates ? "; its Aivi can't save, release or read templates for this computer (update it there, or use a token)" : "");

/**
 * `aivi status`'s lines for the phone: its name, model and iOS, the Aivi
 * build that renders the previews, the preview features that build lists,
 * what it can't do for this computer, whether it
 * asks before a save or release and whether
 * the connection has post-quantum protection. Whatever the phone left out
 * of `ready` is left out here. Exported for tests.
 */
export function phoneLines(phone: PhoneInfo | null | undefined, now = Date.now()): string[] {
  if (!phone) return ["phone: not connected"];
  const model = infoText(phone.device?.model);
  const system = infoText(phone.device?.system);
  // The model names the phone when it sent no name: said once.
  const about = [...(model && infoText(phone.device?.name) !== undefined ? [model] : []), ...(system ? [system] : [])];
  const app = appName(phone);
  const features = Array.isArray(phone.features) ? phone.features : [];
  const lines = [
    `phone: ${safe(phoneName(phone, "unnamed"))}${about.length ? ` (${safe(about.join(", "))})` : ""} since ${safe(phone.connectedAt)}`,
    `  renders with ${app ? safe(app) : "Aivi (the app sent no version or build)"}`,
    `  features: ${features.length ? safe(features.join(", ")) : "none"}`,
  ];
  if (!phone.templates) lines.push(`  ${safe(app ?? "its Aivi")} can't save, release or read templates for this computer (update Aivi there, or use a token)`);
  // Save and Release Without Asking: only from a phone that said.
  const confirmations = confirmationsText(phone, now);
  if (confirmations) lines.push(`  ${confirmations}`);
  const note = postQuantumNote(phone);
  if (note) lines.push(note);
  return lines;
}

/**
 * `aivi status --json`: the server, the phone (its `device`, `app` and
 * `features` among the rest) and the login. Never the pairing link
 * (`url`), which carries the pairing secret: `aivi pair` prints it. Picked
 * field by field, so nothing the control status gains later reaches it
 * unseen. Exported for tests.
 */
export function statusJson(s: Status, login: ReturnType<typeof loginState>): Record<string, unknown> {
  return {
    status: "ok", running: s.running, port: s.port, serverId: s.serverId, name: s.name, phone: s.phone, pid: s.pid,
    ...(s.features ? { features: s.features } : {}), ...(s.drafts ? { drafts: s.drafts } : {}), ...(s.sessions ? { sessions: s.sessions } : {}),
    login,
  };
}

/**
 * Polls the running server until a phone is connected, for at most `ms`.
 * Resolves undefined on Ctrl-C. Polling (not a new control route) works
 * with a server started by an older aivi.
 */
async function waitForPhone(path: ControlEndpoint, ms: number): Promise<Status | undefined> {
  progress({ event: "waiting", for: "phone", timeout_s: Number((ms / 1000).toFixed(1)) });
  const cancel = new AbortController();
  // Only for this wait: a command that goes on afterwards (setup) handles Ctrl-C itself.
  const off = onSignal(() => cancel.abort());
  try {
    const deadline = Date.now() + ms;
    for (;;) {
      const s = await status(path);
      if (s.phone) return s;
      const left = deadline - Date.now();
      if (left <= 0)
        throw new PreviewError("no_phone", `no phone connected within ${Number((ms / 1000).toFixed(1))} s: scan the pairing code in Aivi (\`${COMMAND.pair}\` shows it again), then wait again`);
      await pause(Math.min(200, left), cancel.signal);
      if (cancel.signal.aborted) return undefined;
    }
  } finally {
    off();
  }
}

/**
 * `aivi status`'s sessions: one line each, the one changed last first: its
 * name, template, when its last draft went, and whether its dev watch runs
 * and the phone shows it. Exported for tests.
 */
export function sessionLines(s: Pick<Status, "sessions">, now = Date.now()): string[] {
  if (!s.sessions) return [];
  if (!s.sessions.length) return ["sessions: none yet"];
  const ago = (iso: string | null) => {
    if (!iso) return "no draft yet";
    const secs = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
    return secs < 60 ? "last draft just now" : secs < 3600 ? `last draft ${Math.floor(secs / 60)} min ago` : `last draft ${Math.floor(secs / 3600)} h ago`;
  };
  return ["sessions:", ...s.sessions.map((x) => `  ${safe(x.name)}${x.template ? ` (${safe(x.template)})` : ""}: ${ago(x.lastDraft)}${x.watching ? ", dev watch running" : ""}${x.shown ? ", on the phone's screen" : ""}`)];
}

/** The token the template commands would use, from this computer alone (no network): null when there is none. */
function loginState(): { api: string; token: "saved" | "AIVI_TOKEN" } | null {
  try {
    const s = session();
    return { api: s.api, token: process.env.AIVI_TOKEN ? "AIVI_TOKEN" : "saved" };
  } catch (e) {
    if (e instanceof ApiError) return null;
    throw e;
  }
}

async function statusCommand(args: string[]): Promise<number> {
  const { values } = parse("status", args, { qr: { type: "boolean" }, wait: { type: "string" } });
  json = !!values.json;
  // What `status` prints is safe to share or keep in an agent's log: it never shows the pairing secret.
  if (values.qr)
    throw new UsageError(`\`${COMMAND.status}\` never shows the pairing code, so its output is safe to share: \`${COMMAND.pair}\` prints it (\`${COMMAND.pair} --wait SEC\` also waits for the phone)`, COMMAND.pair);
  const waitMs = values.wait === undefined ? undefined : seconds(values.wait as string, 0, "wait");
  const path = controlEndpoint();
  let s = await status(path);
  if (waitMs !== undefined && !s.phone) {
    const connected = await waitForPhone(path, waitMs);
    if (!connected) return EXIT.interrupted;
    s = connected;
  }
  const login = loginState();
  if (json) emit(statusJson(s, login));
  else {
    out(`serving on port ${safe(s.port)} (pid ${safe(s.pid)}), pairing ${safe(s.serverId)}`);
    for (const line of phoneLines(s.phone)) out(line);
    for (const line of sessionLines(s)) out(line);
    out(login ? `login: ${safe(login.api)} (${login.token === "AIVI_TOKEN" ? "AIVI_TOKEN" : "saved token"})` : `login: none (the phone path needs none; \`${COMMAND.login}\` for the token)`);
  }
  return 0;
}

const BIN = fileURLToPath(new URL("../bin/aivi.js", import.meta.url));

/**
 * Runs `aivi serve` as a background process of its own (its own session,
 * so it outlives the shell that ran `aivi pair`) and resolves once it
 * answers on the control socket.
 */
async function startBackground(serveArgs: string[], path: ControlEndpoint): Promise<Status> {
  const child = spawn(process.execPath, [BIN, "serve", "--json", "--no-qr", ...serveArgs], {
    detached: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  let stderr = "";
  child.stderr!.setEncoding("utf8").on("data", (c: string) => { if (stderr.length < 4096) stderr += c; });
  let first: { event?: string; status?: string; error?: { code?: string; message?: string } } | undefined;
  try {
    // `serve --json` prints `listening` once the control socket is up, or one error and exits.
    first = await new Promise((resolve, reject) => {
      let buffer = "";
      const timer = setTimeout(() => reject(new PreviewError("timeout", "the preview server did not start within 15 s")), 15_000);
      child.stdout!.setEncoding("utf8").on("data", (c: string) => {
        buffer += c;
        const end = buffer.indexOf("\n");
        if (end < 0) return;
        clearTimeout(timer);
        try { resolve(JSON.parse(buffer.slice(0, end))); } catch { resolve(undefined); }
      });
      child.once("error", (e) => { clearTimeout(timer); reject(e); });
      child.once("close", () => { clearTimeout(timer); resolve(undefined); });
    });
  } catch (e) {
    child.kill();
    throw e;
  } finally {
    // From here on the server's output goes nowhere; it already ignores a closed pipe.
    child.stdout!.destroy();
    child.stderr!.destroy();
    child.unref();
  }
  if (first?.event === "listening") return await status(path);
  const code = first?.error?.code;
  if (code === "busy") {
    // Another start won the race; it answers once its socket is up.
    for (let tries = 0; ; tries++) {
      try { return await status(path); } catch (e) {
        if (tries >= 50 || !(e instanceof PreviewError) || e.code !== "no_server") throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }
  const message = first?.error?.message ?? (stderr.trim() || "the preview server exited before it started");
  if (code === "usage" || code === "config_dir") throw new UsageError(message);
  if (code) throw new PreviewError(code as ErrorCode, message);
  throw new Error(message);
}

/** The pairing link with the host replaced by 127.0.0.1, for the iOS Simulator on this Mac. */
function simulatorUrl(url: string): string | undefined {
  const local = url.replace(/^(aivi-preview:\/\/)[^:/?#]+/, "$1127.0.0.1");
  return local === url ? undefined : local;
}

async function pairCommand(args: string[]): Promise<number> {
  const { values } = parse("pair", args, {
    wait: { type: "string" },
    port: { type: "string" }, host: { type: "string" }, bind: { type: "string" }, name: { type: "string" }, "no-bonjour": { type: "boolean" },
  });
  json = !!values.json;
  const waitMs = values.wait === undefined ? undefined : seconds(values.wait as string, 0, "wait");
  // Only used when this command starts the server.
  const serveArgs = (["port", "host", "bind", "name"] as const).flatMap((k) => (values[k] === undefined ? [] : [`--${k}`, String(values[k])]));
  if (values["no-bonjour"]) serveArgs.push("--no-bonjour");
  const path = controlEndpoint();
  let started = false;
  let s: Status;
  try {
    s = await status(path);
  } catch (e) {
    if (!(e instanceof PreviewError) || e.code !== "no_server") throw e;
    s = await startBackground(serveArgs, path);
    started = true;
  }
  let qr: string | null = null;
  try { qr = toText(encode(s.url)); } catch { /* too long: the link still works */ }
  const sim = simulatorUrl(s.url);
  const result = (st: Status) => ({
    status: "ok", url: st.url, simulatorUrl: sim ?? null, qr, started,
    port: st.port, pid: st.pid, serverId: st.serverId, name: st.name, phone: st.phone,
    pairedWith: pairedWith(st),
  });
  if (!json) {
    if (started) err(`started a preview server in the background (port ${safe(s.port)}, pid ${safe(s.pid)}); \`${COMMAND.stop}\` stops it`);
    const paired = pairedWith(s);
    if (paired) {
      out(alreadyPaired(paired));
      out("");
      out("To pair another device, scan:");
    }
    out(qr ?? "(the pairing link is too long for a QR code here; open it instead)");
    out("");
    out("Scan in Aivi (Develop > Scan Pairing Code), or open:");
    out(`  ${safe(s.url)}`);
    if (sim) out(`Simulator on this Mac:\n  ${safe(sim)}`);
    out(s.phone ? withNote(`phone: ${safe(phoneWithApp(s.phone))}, connected${phoneCan(s)}`, s) : "phone: not connected");
  }
  if (waitMs === undefined || s.phone) {
    if (json) emit(result(s));
    return 0;
  }
  if (!json) err(`waiting up to ${Number((waitMs / 1000).toFixed(1))} s for the phone`);
  const connected = await waitForPhone(path, waitMs);
  if (!connected) return EXIT.interrupted;
  if (json) emit(result(connected));
  else out(withNote(`phone connected: ${safe(phoneWithApp(connected.phone))}`, connected));
  return 0;
}

async function stopCommand(args: string[]): Promise<number> {
  const { values } = parse("stop", args, {});
  json = !!values.json;
  // Nothing running is what `stop` is for: exit 0, so a cleanup never fails
  // (and never suggests `aivi pair`, which would start one).
  try {
    await stop(controlEndpoint());
  } catch (e) {
    if (!(e instanceof PreviewError) || e.code !== "no_server") throw e;
    if (json) emit({ status: "ok", stopped: false });
    else err("no preview server was running");
    return 0;
  }
  if (json) emit({ status: "ok", stopped: true });
  else err("stopped");
  return 0;
}

/** Prints `text` when there is one, else says there is no such command. */
function printHelp(path: string): number {
  const text = helpFor(path);
  if (text === undefined) throw unknownCommand(path, undefined);
  out(text);
  return 0;
}

/**
 * An unknown command, with the one it likely means: a typo's closest name,
 * or a verb people guess (`save` for `push`). Never run. `next` is the
 * command line with only the command fixed when that command reads
 * (REPEATABLE), else its help. `args` are the arguments after it; undefined
 * for `aivi help <path>`, whose `next` is always the help.
 */
function unknownCommand(path: string, args: string[] | undefined): UsageError {
  const words = path.split(" ");
  const group = words.length > 1 ? GROUPS[words[0]!] : undefined;
  const close = group ? suggest(words[1]!, group) : undefined;
  const guess = group ? (close === undefined ? undefined : { command: `${words[0]} ${close}` }) : suggestCommand(words[0]!);
  const list = `(\`${COMMAND.help}\` lists the commands)`;
  if (!guess) return new UsageError(`unknown command "aivi ${path}" ${list}`, COMMAND.help);
  if (guess.alias?.note) return new UsageError(`unknown command "aivi ${path}": ${guess.alias.note} ${list}`, `${COMMAND.help} ${guess.command}`);
  const fixed = `aivi ${guess.command}`;
  const summary = guess.alias ? summaryOf(guess.command) : undefined;
  const next = guess.command === "--version" ? fixed : args && REPEATABLE.has(guess.command) ? commandLine(guess.command, args) : `${COMMAND.help} ${guess.command}`;
  return new UsageError(`unknown command "aivi ${path}"; did you mean \`${fixed}\`${summary ? ` (${summary})` : ""}? ${list}`, next);
}

const isHelpFlag = (a: string) => a === "--help" || a === "-h";

export async function main(argv: string[]): Promise<number> {
  let [command, ...rest] = argv;
  json = argv.includes("--json");
  process.stdout.on("error", () => {}); // a closed pipe must not crash a background server
  process.stderr.on("error", () => {});
  let path = command ?? "";
  // Skills an older (or newer) aivi installed are brought in step first; silent, and never fails the command.
  syncSkills();
  // Set once a command runs (not help, --version or an unknown command): a notice follows its output (notice.ts).
  let dispatched = false;
  try {
    if (command === undefined) { out(overview(VERSION)); return 0; }
    if (command === "--version") { out(VERSION); return 0; }
    if (command === "help" || isHelpFlag(command)) {
      const topic = rest.filter((a) => !a.startsWith("-")).join(" ");
      if (!topic) { out(overview(VERSION)); return 0; }
      return printHelp(topic);
    }
    if (command in GROUPS) {
      const sub = rest[0]?.startsWith("-") && !isHelpFlag(rest[0]) ? undefined : rest[0];
      if (sub === undefined || isHelpFlag(sub)) {
        if (json && sub === undefined) throw new UsageError(`name a command: ${GROUPS[command]!.map((s) => `\`aivi ${command} ${s}\``).join(", ")}`, `${COMMAND.help} ${command}`);
        return printHelp(command);
      }
      path = `${command} ${sub}`;
      if (!GROUPS[command]!.includes(sub)) throw unknownCommand(path, rest.slice(1));
      rest = rest.slice(1);
    } else if (!TOP_LEVEL.includes(command)) {
      throw unknownCommand(command, rest);
    }
    if (rest.some(isHelpFlag)) return printHelp(path);
    // After every help check: help is for reading, and stays as it is.
    startNotices();
    dispatched = true;
    switch (path) {
      case "serve": return await serve(rest);
      case "render": return await render(rest);
      case "eval": return await evalCommand(rest);
      case "dev": return await dev(rest);
      case "pair": return await pairCommand(rest);
      case "status": return await statusCommand(rest);
      case "stop": return await stopCommand(rest);
      case "skill install": case "skill path": case "skill show": return skillCommand([path.split(" ")[1]!, ...rest]);
      case "guide": return guideCommand(rest);
      case "setup": return await setupCommand(rest, { startBackground, waitForPhone, onSignal });
      default: return await templateCommand(path, rest, usageFor(path) ?? "");
    }
  } catch (e) {
    if (e instanceof ConfigDirError) {
      if (json) emit({ status: "error", error: { code: e.code, message: e.message } });
      else err(safe(e.message));
      return EXIT.usage;
    }
    if (e instanceof UsageError || e instanceof UnsafePathError) {
      // A wrong value with a close right one: the line as run with only that fixed, for a command that reads.
      const next = e instanceof UsageError ? (e.fix ? nextAfter(path, withFix(rest, e.fix)) : e.next) : undefined;
      if (json) emit({ status: "error", error: { code: "usage", message: e.message, ...(next ? { next } : {}) } });
      else {
        const usage = e instanceof UsageError ? usageFor(path) : undefined;
        err(`${safe(e.message)}${usage ? `\n\n${usage}` : ""}`);
      }
      return EXIT.usage;
    }
    if (e instanceof PreviewError) {
      printError(undefined, e);
      return exitFor(e.code);
    }
    if (json) emit({ status: "error", error: { code: "internal", message: String((e as Error)?.message ?? e) } });
    else err(safe(String((e as Error)?.stack ?? e)).replaceAll("\\u000a", "\n"));
    return EXIT.failure;
  } finally {
    if (dispatched && !json) announceNotice(err);
  }
}

export { configDir, safe };
