// Every command, in one place: how it is typed, its one-line summary and
// its help. The help (`aivi help`, `aivi <command> --help`), the dispatch
// in cli.ts and every suggested next step (`next` in --json errors) are
// built from this table, so a command is renamed here and nowhere else.

export const COMMAND = {
  setup: "aivi setup",
  guide: "aivi guide",
  pair: "aivi pair",
  status: "aivi status",
  render: "aivi render",
  eval: "aivi eval",
  dev: "aivi dev",
  stop: "aivi stop",
  serve: "aivi serve",
  validate: "aivi validate",
  push: "aivi push",
  release: "aivi release",
  pull: "aivi pull",
  link: "aivi link",
  templateList: "aivi template list",
  templateView: "aivi template view",
  templateEdit: "aivi template edit",
  categories: "aivi categories",
  login: "aivi login",
  logout: "aivi logout",
  whoami: "aivi whoami",
  docs: "aivi docs",
  skill: "aivi skill",
  help: "aivi help",
} as const;

export type CommandName = keyof typeof COMMAND;

/**
 * `aivi <command> <args...>` as one line to run. An argument with anything
 * but plain characters (a space, a backslash, `~`) is put in single quotes,
 * which every POSIX shell and PowerShell (Windows' default shell) read
 * literally. A quote inside is escaped the way that shell expects: `'\\''`
 * for POSIX shells, `''` for PowerShell on Windows. cmd.exe doesn't take
 * single quotes at all; the lines are written for PowerShell there.
 */
export function run(command: CommandName, ...args: string[]): string {
  return [COMMAND[command], ...args.map((a) => quoteArg(a))].join(" ");
}

/** One argument of `run`, quoted for this platform's shell (`platform` for tests). */
export function quoteArg(arg: string, platform: NodeJS.Platform = process.platform): string {
  // PowerShell reads a bare `a,b` as a list (passed on as `a b`) and `@x` as splatting: quoted there.
  const plain = platform === "win32" ? /^[\w./:=+-]+$/ : /^[\w./:@=,+-]+$/;
  if (plain.test(arg)) return arg;
  return `'${arg.replaceAll("'", platform === "win32" ? "''" : `'\\''`)}'`;
}

interface Help {
  /** The words after `aivi`: `render`, `template list`. */
  path: string;
  summary: string;
  usage: string[];
  /** What it does, the flags and examples: printed by `--help`. */
  details: string;
}

const TEMPLATE_REF = `TEMPLATE is a template's name, its id, or a file linked to it in .aivi.json
(pull and push link files).`;
const VERSION_REF = "V is a version number (1.2), a version id, latest or released.";
const VIA = `  --via phone|token   who talks to Aivi: the paired phone (no token needed) or
                      the API token. Default: the phone when it can, else the
                      token; AIVI_TOKEN set means the token.`;
const AS = `  --as aivi           for Aivi's members: act for Aivi, whose templates are
                      the "By Aivi" ones in Discover (always with the token)`;
const SAMPLES = `Sample pictures: a scenario (and a --values file) may name a picture next to
the template as "sample:cover.jpg" (.png, .jpg, .jpeg or .webp, at most 4 MiB,
at most 8). The phone draws previews with the file itself.

Assets: root "assets" may name PNG files next to the template as
{"file": "cat.png"} (at most 512 KiB, 512 px a side, 160,000 pixels, at most 8;
a file over 128 KiB is warned about). They go to the phone the same way, to an
Aivi that takes them; "largeAssets" in --json lists the files over 128 KiB.
\`aivi docs assets\` has the rules.`;
const FAMILIES = `A family F is a widget size (system_small, accessory_circular) or, for a
template with a Live Activity, a region (lock_screen, small, compact_leading,
compact_trailing, minimal, expanded_leading, expanded_trailing,
expanded_center, expanded_bottom). compact_leading_limited and
compact_trailing_limited draw a compact region width-limited ($limited true),
as the Island draws it in landscape.

island_expanded, island_compact and island_compact_limited draw the whole
Dynamic Island: its regions together in the pill, as the phone lays them out
round the camera (the narrow one with $limited true, in the pill of two
activities). They show what one region can't: whether the regions line up,
what leading and trailing get beside a center, and what runs into the camera.
Check island_expanded before you ship a Live Activity. The camera is not
drawn (it is black on black), so its rectangle comes with the picture, in the
picture's points: images[].camera with --json, and how close the content
comes to it: images[].camera_gap.

Without --family the phone draws every size and region the template declares,
the limited ones when the template reads $limited (and sends no pictures);
--png or --mode without --family, or --family all, name them all, with the
whole Island's pictures. An Aivi on the phone from before those pictures
draws the rest, and a note says what was left out and which Aivi the phone
runs (\`aivi status\` shows it too). A mode M is light or dark;
the Dynamic Island is always drawn dark.

$env.interactive reads as the surface being drawn would have it: true in the
system families, accessory_circular, accessory_rectangular, lock_screen, small
and the expanded regions; false in the compact regions, minimal,
accessory_inline and accessory_corner. A control is drawn as it looks live and
does nothing when touched. --no-interactive draws it false everywhere, as a
host that can't send a press does (Aivi's watch app, a test activity). An
Aivi on the phone from before this draws it false everywhere, and a note says
so (\`aivi docs actions\` says where a press can be made).`;
const CAMERA_GAP = `With --json each picture of the whole Island has "camera_gap": the smallest
distance in points from the regions' content to the camera, or null with
"camera_gap_unavailable" saying why (the phone's Aivi is older, or the picture
is not of the whole Island). Under 4 pt is a warning: 4 pt is Aivi's own
margin, not a platform guarantee.`;
const LOCK_SCREEN = `A lock_screen picture is the banner as the Lock Screen draws it: over the
preview's own Lock Screen wallpaper (a dark gradient in the template's colours,
dimmed and blurred under the banner), with a margin of it round the banner, so
a see-through background_tint shows the wallpaper as it does there. iOS 26
and later draw the banner dark whatever the phone's appearance; --mode light
draws it light, as iOS 18 shows it, and the report notes that.`;
const AT = `WHEN in --at is a time relative to now (+2h, -30m, +1d, +1h30m) or a
date-time (2026-07-17T17:07:00+02:00, or 2026-07-17T17:07 in this computer's
time zone). The values are sent as written; only $now moves.

Without --values, the template's own sample values are drawn at the instant
they are for (its default scenario's \`at\`), and a relative
--at counts from that instant.`;
const SESSIONS = `Sessions: several agents (each in its own git worktree) share one phone. Each
draft goes in a session named after the worktree the file is in (outside git,
its folder); --session NAME or AIVI_SESSION names another. The phone shows one
session, picked in Template Preview's title menu, and lists the rest; a draft
from another session waits there without taking the screen.`;

const STRESS = `--sample stress builds long values from the drawn scenario's (or --values):
each string becomes W repeated to its maxLength (at most 256 scalars) when
that meets its minLength, an enum its longest value; each list repeats its
last item up to its maxItems (at most 64), an item at a time; an optional or
null input is built from its schema where it can be. Numbers, booleans and
formatted strings (date-time, uri) keep their values. A change is kept only
when the values still pass the inputs, under 32,768 bytes and 4,096 values.
It is a sample, not a worst case and not a proof that every value fits: each
input that kept its value is listed with why ("complete": false with --json).`;

const SCENARIO = `--scenario NAME draws one of the template's scenarios: its values over the
sample values (or over --values), at its \`at\` (else the default scenario's),
and the phone's scenario button names it. A relative --at counts from that
instant. A scenario's \`system\` sets how old its values are
("system": {"updated_ago": 1500, "stale_after": 900}: $updated_at 25 minutes
before $now, $stale after 15); without --values the default scenario's goes
with the sample values. It needs an Aivi that knows it: an older one is
refused (unsupported), as it would refuse the template.`;

export const HELP: Help[] = [
  {
    path: "setup", summary: "set up this computer: the agent skill, the phone, a test render",
    usage: [
      "aivi setup [--agent A[,A]] [--no-install] [--no-skills] [--no-pair] [--no-render]",
      "           [--wait SEC] [--png DIR] [--json]",
    ],
    details: `Three steps, each safe to run again (what is done is skipped):

  1. Installs the aivi skill (a stub that says to run \`aivi guide\`) for every
     agent found: Claude Code, Codex, Cursor and the shared .agents folder,
     by their folder in your home folder or their command on PATH. A skill
     aivi did not write is left alone (\`aivi skill install --force\`).
  2. Pairs the phone, as \`aivi pair\` does: starts the preview server in the
     background if none runs and prints the code to scan in Aivi (Develop >
     Scan Pairing Code). In a terminal it waits up to 120 s for the
     phone; without one (an agent, a script) it does not wait.
  3. Draws an example template on the phone, to show it all works.

Run through npx (\`npx -y @getaivi/cli setup\`) with no aivi on PATH, it
first installs the CLI with your npm (\`npm install -g @getaivi/cli\`); when
npm can't, every command it prints is \`npx -y @getaivi/cli ...\` instead.

  --no-install  don't install the CLI when run through npx
  --agent A     install the skill for these agents only (claude, codex,
                cursor, agents) instead of the ones found
  --no-skills   skip step 1
  --no-pair     skip step 2 (step 3 still uses a phone already connected)
  --no-render   skip step 3
  --wait SEC    how long to wait for the phone (default: 120 in a terminal,
                else 0)
  --png DIR     write the test picture into DIR
  --port, --host, --bind, --name, --no-bonjour
                for a preview server this starts, as in \`aivi pair\`
  --json        one object: "status" (ok or incomplete) and "steps" with
                "cli" (its "command" is how to run aivi), "skills", "pair"
                and "render", each with its "status" (for
                "pair", connected or waiting, with "qr" and "url" to show);
                each finished step also as one JSON line on stderr

Exit 0 when every step that ran is done. When the phone has not connected:
exit 3 (no_phone) with "next": show the code, run \`aivi status --wait 120\`,
then \`aivi setup\` again.`,
  },
  {
    path: "guide", summary: "the instructions for agents: the workflow, errors, fixing, releasing",
    usage: ["aivi guide [--json]"],
    details: `Prints the full instructions for agents that use aivi: the workflow from
pairing to release, the exit and issue codes, how to fix findings, and which
suggested commands (\`next\`) are safe to run. They come from this aivi, so
they always match its commands. Agents: run it first.

  --json   one object: "version", "text" (the whole guide) and "sections"
           (each with "id", "title" and "text")`,
  },
  {
    path: "pair", summary: "start the preview server if none runs, and print the pairing code",
    usage: ["aivi pair [--wait SEC] [--json]"],
    details: `Starts a preview server in the background when none runs, then prints the
pairing code (a QR code as text, and the link) and returns at once. Scan it
in Aivi: Develop > Scan Pairing Code. The phone stays paired across
restarts: once a phone has connected, it says "Already paired with" that
phone (open Template Preview in Aivi, from Develop, and it connects) and shows the code for pairing
another device. Run it again to show the code again. The link carries the
pairing secret, so \`aivi status\` never shows it.

  --wait SEC   after printing the code, wait up to SEC seconds for the phone
               (default: don't wait). Exit 3 (no_phone) if none connected in time.
  --json       one object: "url", "simulatorUrl", "qr" (the code as text),
               "started", "port", "pid", "serverId", "name" (this computer's,
               as the phone shows it), "phone" (null until one connects) and
               "pairedWith" (the phone that used this pairing: "name",
               "model", "connected"; null before any)

Agents: when the person says "Start the Aivi preview", run it with --json.
With "pairedWith" set, tell them to open Template Preview in Aivi (Develop > Open Template Preview); else show the "qr"
text in a code block and the "url" under it. Then
\`aivi status --wait 120 --json\`.`,
  },
  {
    path: "status", summary: "the preview server, the phone and its Aivi build, the login, at a glance",
    usage: ["aivi status [--wait SEC] [--json]"],
    details: `Shows the preview server, the connected phone (its name, model and iOS),
the Aivi build on it that draws every picture and report, the preview
features that build lists, whether it asks before a save or release (Save and
Release Without Asking is turned on in Aivi on the phone, for 8 hours at most;
nothing here turns it on), the develop sessions and the login. A picture or
surface missing from a render usually means an older Aivi on the phone; this
says which one it runs. It never shows the pairing code or link, so its
output is safe to share: \`aivi pair\` prints them. Exit 3 (no_server) when no
preview server runs.

  --wait SEC   wait up to SEC seconds for a phone to connect; exit 3 (no_phone)
               if none did
  --json       one object: the server (port, pid, and in "features" what it
               can pass on), "phone" (null, or "device" with "name", "model"
               and "system", "app" with "version" and "build", "features"
               with what its Aivi can draw, "templates" with what it can
               do for this computer and, once the phone said, "confirmations"
               with "ask" and, while it doesn't ask, "until"), "sessions" (each develop session:
               "name", "template", "lastDraft", "watching" for a running dev
               watch, "shown" for the one on the phone's screen) and "login".
               Never the pairing link.

${SESSIONS}`,
  },
  {
    path: "render", summary: "draw a template once on the phone: its report and pictures",
    usage: [
      "aivi render <file> [--values FILE] [--scenario NAME|all] [--at WHEN]",
      "            [--family F[,F]] [--mode M[,M]] [--locale TAG] [--hour-cycle h12|h23]",
      "            [--png FILE.png|DIR] [--show] [--no-interactive] [--sample stress]",
      "            [--session NAME] [--wait SEC] [--timeout SEC] [--json]",
    ],
    details: `Sends the file to the paired phone, which draws it with the real renderer and
answers with its errors, warnings and, with --png, pictures. Each finding has
its file, line and column (the template, or the values for paths under
/values). Needs a running server (\`aivi pair\`). Exit 1 when the phone
refuses the template. Without --family this is the whole check in one
command: the template, the values against its inputs, and every size and
region it declares.

  --values FILE   values (JSON) to draw with (default: the template's own sample
                  values, its default scenario)
  --scenario NAME draw a scenario of the template (repeat for several); all
                  draws each in turn, one draft per scenario
  --family F      sizes, regions or Island pictures to draw (repeat, or comma
                  separated); all: every one the template declares
  --mode M        light, dark, or both as light,dark
  --at WHEN       draw as if it were another moment ($now)
  --locale TAG    draw in another language and region, such as de-DE (default:
                  the phone's); numbers, dates and $env.locale follow it. For
                  a template with strings it picks the table (de-DE finds de)
                  and formats in that table's language with the region
  --hour-cycle C  h12 or h23: the 12 or 24-hour clock (default: the locale's)
  --png PATH      write the pictures: a folder, or one .png for one picture
  --no-interactive draw $env.interactive false in every size, as a host that
                  can't send a press does (default: as the surface;
                  --interactive says the default)
  --sample stress draw with long values built from the scenario's: each
                  string as long as its schema allows (at most 256), each
                  list as full (at most 64 items). A sample, not a worst
                  case: what it couldn't lengthen is listed
  --show          put this scenario (or the values, or --at) in front of the
                  person on the phone; without it a render only answers
  --session NAME  the develop session (default: the git worktree's name)
  --wait SEC      wait up to SEC seconds for the phone to connect (default 0)
  --timeout SEC   how long the phone may take to draw (default 15)
  --json          one object: "status" (ok or refused), "session" and
                  "onScreen", "rttMs", "phone" ("name", "aivi", "system"),
                  "report" with "errors" and "warnings" (each with "code",
                  "pointer", "message", "suggestion", "file", "line" and
                  "column"), "budget", "lets" (the root lets, once) and
                  "renders" (each with its own "lets" only where they
                  differ), "images" (each with "family", "mode", "scale",
                  "path", as --png was typed, "camera", and "camera_gap"
                  with "camera_gap_unavailable"), "undeclared" (the sizes
                  it leaves out), "leftOut" (the pictures the phone's Aivi
                  can't draw yet), "largeAssets" (asset files over 128 KiB,
                  each with "assets", "file", "bytes" and "message");
                  report.renders[] each with the
                  "interactive" it was drawn with; with --sample stress,
                  "stress" ("values", "complete" and "kept")

A render never changes what the phone shows: its scenario, Light or Dark and
page stay as the person picked them. A newer version of the file updates what
the stage draws; --show also puts the drawn scenario in front.

${SCENARIO}

With several --scenario (or all), each scenario's pictures go in a folder of
its own under --png, named after it ("Gate change" in gate-change/), and with
--json the one object has "scenarios": one entry per scenario.

${SAMPLES}

${FAMILIES}

${CAMERA_GAP}

${LOCK_SCREEN}

${AT}

${STRESS}

Examples:
  aivi render card.json --values values.json --family system_small,system_medium \\
    --mode light,dark --png shots/ --wait 30 --json
  aivi render flight.json --scenario all --family lock_screen --png shots/
  aivi render flight.json --family island_expanded,island_compact --png shots/
  aivi render clock.json --locale de-DE --hour-cycle h12 --png shots/
  aivi render inbox.json --family small --no-interactive --png shots/
  aivi render card.json --sample stress --family all --png shots/`,
  },
  {
    path: "dev", summary: "draw a template on the phone on every save, until Ctrl-C",
    usage: [
      "aivi dev <file> [--values FILE] [--scenario NAME] [--at WHEN]",
      "         [--family F[,F]] [--mode M[,M]] [--png DIR] [--no-interactive]",
      "         [--session NAME] [--json]",
    ],
    details: `Watches the file (the values file, and the sample pictures and asset files it names) and sends
it to the phone on every save. Starts a preview server for as long as it runs
when none is running, and waits for the phone. A relative --at (+2h) stays
relative: each save is drawn that far from the moment it is sent. The phone
draws each save as the stage's own, in the scenario the person picked there.
--no-interactive draws $env.interactive false in every size.

  --json   one object per line: each save's render, as \`aivi render --json\`
           gives it ("status", "scenario", "rttMs", "phone", "report",
           "images" and "leftOut"); the server's events, each with "event",
           as \`aivi serve --json\` gives them; and for a save that can't be
           sent (a scenario the file no longer has) an error with "code",
           "message" and, where one helps, "next": the line to run again

${SESSIONS}

${SCENARIO}

${SAMPLES}

${FAMILIES}

${AT}`,
  },
  {
    path: "eval", summary: "what an expression gives, evaluated on the phone: its value and type, or its error",
    usage: [
      "aivi eval <EXPR>... [--template FILE [--values FILE] [--scenario NAME]] [--at WHEN]",
      "          [--family F | --region R] [--mode light|dark] [--locale TAG]",
      "          [--hour-cycle h12|h23] [--no-interactive] [--session NAME] [--wait SEC]",
      "          [--timeout SEC] [--json]",
    ],
    details: `Evaluates each expression on the paired phone, with Aivi's own evaluator,
and prints what it gives: the value and its type, or the error (its code,
message and column, and what you likely meant), as validate and render report
them. Nothing is drawn. Check an expression here before you write it into a
template: a format, a date sum, a list function. Needs a running server
(\`aivi pair\`). Exit 1 when an expression fails.

Write each expression as it goes after the \`=\` (the \`=\` may stay), in single
quotes so the shell leaves $ and spaces alone (or in double quotes when it
holds a quoted string and no $). One that starts with - goes after --.

  --template FILE  evaluate in the template's root scope: its inputs (bound to
                   its sample values, its default scenario), its root lets and
                   its fn. Its errors and warnings are said too.
  --values FILE    with --template: these values instead of the sample values
  --scenario NAME  with --template: a scenario's values and instant
  --at WHEN        $now (default: the instant the values are for, else now)
  --family F       the widget size or Live Activity region the expression is
                   evaluated for: $family or $region, $env.width and .height,
                   $limited and $mode as a render of it sets them (default:
                   the template's first family, or its lock_screen; without a
                   template, none)
  --region R       a Live Activity region (compact_leading_limited and
                   compact_trailing_limited set $limited)
  --mode M         light or dark ($env.dark); the Dynamic Island is always dark
  --locale TAG     the language $env.locale and format() use (en-US, de-DE);
                   default: the phone's. For a template with strings it picks
                   the table t() reads, and $env.locale is that table's
                   language with the region
  --hour-cycle H   h12 or h23 ($env.hour_cycle, and the clock format() writes);
                   default: the locale's
  --no-interactive $env.interactive false, as a host that can't send a press
                   reads it (default: as the --family or --region would)
  --session NAME   the develop session it waits in (default: the worktree's)
  --wait SEC       wait up to SEC seconds for the phone to connect (default 0)
  --timeout SEC    how long the phone may take (default 15)
  --json           one object: "status" (ok, or failed when an expression
                   failed), "phone" ("name", "aivi", "system"), "system" (the
                   system names as the expressions read them), "results"
                   (each with "expression", and "value", "type" and "steps",
                   or "error" with "code", "message", "offset", "column" and
                   "suggestion") and "report" (the template's findings)

Types are null, bool, number, string, array, object, date and url. A date is
shown as its ISO text in UTC. $env.interactive is what the --family or
--region would read (true in system_small, false in compact_leading), and
false with --no-interactive or on an Aivi from before that. The phone needs an Aivi that
can evaluate (otherwise exit 3, unsupported: the message names the Aivi the
phone runs; update Aivi on it).

${AT}

Examples:
  aivi eval "format(14220, {style: 'duration'})" 'range(3)'
  aivi eval --template card.json 'ends - $now' 'fn.label(count)' --family system_medium
  aivi eval --template card.json --scenario Night --mode dark '$env.dark'`,
  },
  {
    path: "stop", summary: "stop the preview server",
    usage: ["aivi stop [--json]"],
    details: `Stops the running preview server, whether \`aivi pair\` or \`aivi serve\` started it.
Exit 0 when none runs.

  --json   one object: "stopped" (false when none ran)`,
  },
  {
    path: "serve", summary: "run the preview server in the foreground",
    usage: ["aivi serve [--port N] [--host ADDR] [--name NAME] [--new-pairing] [--no-qr] [--json]"],
    details: `The server \`aivi pair\` starts in the background, in this terminal instead
(a terminal tab, a process manager). Ctrl-C stops it. It never asks questions.

  --port N        the port (default: the one saved with the pairing)
  --host ADDR     the address the phone connects to (default: this computer's)
  --name NAME     the name the phone shows for this computer
  --new-pairing   a new pairing code; phones paired before must scan again
  --no-qr         print the link only
  --json          one event per line, each with "event": "listening" (with
                  "port", "url", "serverId", "control" and "postQuantum", and
                  "noPostQuantum" saying why not), "phone_connected" (with
                  "phone"), "phone_confirmations" (with "confirmations": the
                  phone turned Save and Release Without Asking on or off),
                  "phone_disconnected" and "phone_rejected" (with
                  "code", "reason" and, rejected, "address"), and
                  "phone_rejected_summary" (with "count": the rejections not
                  shown one by one)`,
  },
  {
    path: "validate", summary: "check a template file: its errors and warnings, with line and column",
    usage: [
      "aivi validate <file> [--via phone|token] [--json]",
      "aivi validate <file> [--values FILE]... [--scenario NAME]... [--at WHEN]",
      "              [--sample stress] [--json]",
    ],
    details: `Checks the file against the template language. Nothing is saved and nothing is
asked on the phone. The issues go to stderr as file:line:column, the summary
to stdout. Exit 1 when the template has errors.

With --values or --scenario it also checks payloads, without a phone: each
values file, and each scenario, is one check of its own, in the order given
(at most 16). A values file is checked as a push: exactly its values, against
the inputs, then drawn in every size with the example lint's renders. A
scenario is its values over the default scenario's, at its \`at\`, as old as
its \`system\` says ($updated_at, $stale_after, $stale). Each check
is drawn in the reference locale (en-x-aivi, UTC, h23) and reports its
profile, $now, locale, time zone, clock, its issues and the budget rows. Exit
1 when a check has a value error (value.*), lint.example_error,
lint.example_budget, or for a values file lint.example_null. Checks need the
token: through the phone, exit 2 (unsupported), never a pass.

${VIA}
                      With neither: exit 3 (not_logged_in); pair the phone
                      (aivi pair) or sign in (aivi login).
  --values FILE       check this payload (JSON); repeat for several
  --scenario NAME     check this scenario; repeat for several
  --at WHEN           $now for every check: a values file at it (default:
                      now), a scenario at it (a relative one counts from the
                      scenario's \`at\`); alone, checks the default scenario
  --sample stress     check long values built from each check's (alone: the
                      default scenario's), as \`render --sample stress\` builds
                      them; a sample, not a worst case
  --json              one object: "status" (ok or invalid), "file", "via",
                      "valid", "errors" and "warnings" (each with "code",
                      "pointer", "offset", "message", "suggestion", "line" and
                      "column"), "requires" (what a phone needs to draw it),
                      "contract" (its inputs and actions), "undeclared"
                      (the sizes it leaves out) and "large_assets" (asset
                      files over 128 KiB); with checks, "checks" (each
                      with "name", "kind", "scenario", "at", "profile",
                      "locale", "time_zone", "clock", "valid", "errors",
                      "warnings" (with "file" for a values file), "budget"
                      (each row's "used" and "limit"), "over" and, sampled,
                      "stress")

${AT}

Examples:
  aivi validate card.json
  aivi validate card.json --values push.json --values empty.json
  aivi validate flight.json --scenario "On time" --scenario Delayed --at +2h
  aivi validate card.json --sample stress --json`,
  },
  {
    path: "push", summary: "save a template file as a new draft version",
    usage: [
      "aivi push <file> [--new [--name NAME]]",
      "          [--wait SEC] [--via phone|token] [--as aivi] [--json]",
    ],
    details: `Saves the file as a new draft version of the template it is linked to in
.aivi.json (\`aivi pull\` and \`aivi link\` link files). A draft changes
nothing on anyone's widgets until \`aivi release\`.

The template's sample values (what its picture in Aivi and a new widget start
with) are part of the file: its default scenario, the one \`default_scenario\`
names, or its only scenario. No values file is sent; --values and --no-values are
still accepted and do nothing.

A file whose scenarios name sample pictures ("sample:cover.jpg", next to the
file) is saved through the phone only: Aivi there uploads each picture and saves
the template with its Aivi media URL in place of the reference (\`aivi pull\`
then shows the URLs). With the token it exits 3 (samples_need_phone). With
--as aivi such a file goes through the phone too, acting for Aivi. A file whose
root "assets" name PNG files ({"file": "cat.png"}) is saved the same way: the
phone uploads each as an asset and saves {"media": "<URL>"} in its place.

  --new         create a new template for this file and link the file to it
  --name NAME   the new template's name (default: the file name, without .json;
                said when used)
  --wait SEC    through the phone: how long the person has to confirm there
                (default 60). Exit 5 when nobody answered; outcome_unknown
                means they may have said yes: check before pushing again.
                Saves and releases go one at a time: given --wait, one waits
                for another's turn within it; without, it exits busy.
${VIA}
${AS}
  --json              one object: "file", "template_id", "created" (and, for a
                      new template, "name" and "name_source"), "sidecar",
                      "via", "version" (the saved draft: "id", "number",
                      "released", "hash", "warnings" and the rest), "pictures"
                      (each sample picture's Aivi media URL), "assets" (each
                      asset id's Aivi media URL), "large_assets" (asset files
                      over 128 KiB), "sample_values" and "next" (the release
                      to run)`,
  },
  {
    path: "release", summary: "release a saved version to the widgets that use the template",
    usage: [
      "aivi release <TEMPLATE> [--version V] [--dry-run]",
      "             [--apply-to-my-widgets [--acknowledge-breaking]]",
      "             [--wait SEC] [--via phone] [--as aivi] [--json]",
    ],
    details: `Releases a saved version, through the paired phone: Aivi asks there, as a
release publishes what share pages and Discover show. Never with the API token;
without a phone this exits 3 (release_in_app): release in the Aivi app. For a
linked file, the version saved from it, which must match the file (and its
sample pictures) as it is now; for a name or an id, the newest draft.

  --version V              release this version instead
  --dry-run                show the version number and what changes; release nothing
  --apply-to-my-widgets    move your own widgets and activities to it too
  --acknowledge-breaking   with --apply-to-my-widgets: apply a breaking release
  --wait SEC               through the phone: how long the person has to confirm
                           there (default 60). Exit 5 when nobody answered;
                           outcome_unknown: check before releasing again. With
                           --wait, waits for another save or release to end.
  --via phone              through the paired phone (the only way; the default)
  --as aivi                for Aivi's members: release Aivi's template, through
                           the phone (its Aivi acts for Aivi on this release)
  --json                   one object: "template_id", "via", "released" (false
                           for --dry-run), "version", "summary" ("number",
                           "previous_number", "breaking", "changes",
                           "needs_values" and "devices_unable") and
                           "applied_to" (your widgets and activities moved
                           to it)

${TEMPLATE_REF}
${VERSION_REF}`,
  },
  {
    path: "pull", summary: "write a saved version into a file, and link the file to the template",
    usage: [
      "aivi pull <TEMPLATE> [--version V] [--out FILE] [--values] [--force]",
      "          [--via phone|token] [--as aivi] [--json]",
    ],
    details: `Writes the version exactly as it was saved (default: your newest, a draft
included; someone else's: their released one) and, for your own template,
links the file in .aivi.json so \`aivi push\` and \`aivi release\` continue
from it. Nothing is asked on the phone.

  --version V   pull this version
  --out FILE    the file to write (default: the template's name, as name.json)
  --values      also write the template's sample values, to name.values.json
  --force       replace a file with other content (otherwise refused, exit 2)
${VIA}
${AS}
  --json              one object: "template" ("id", "name", "owned", and
                      "author" for someone else's), "version" ("id", "number",
                      "released", "hash"), "files" ("template" and "values":
                      the files written), "unchanged", "sidecar", "unlinked"
                      (the template a dropped link pointed to), "via" and "api"

${TEMPLATE_REF}
${VERSION_REF}`,
  },
  {
    path: "link", summary: "link a file to one of your templates, without pulling",
    usage: ["aivi link <file> <TEMPLATE> [--via phone|token] [--as aivi] [--json]"],
    details: `Remembers in .aivi.json that the file saves to this template, so \`aivi push\`
adds new drafts to it. The file is not changed. To start from what is saved,
use \`aivi pull\` instead.

${AS}
  --json              one object: "file", "template" ("id", "name"), "sidecar",
                      "replaced" (the template it was linked to before, or
                      null), "via" and "api"

${TEMPLATE_REF}`,
  },
  {
    path: "template list", summary: "your templates, with their newest and released versions",
    usage: ["aivi template list [--owner mine|others|any|aivi | --all] [--via phone|token] [--json]"],
    details: `  --owner W   whose templates: mine (the default), others (the templates of
              others that your widgets and activities use) or any (both);
              aivi, for Aivi's members, lists Aivi's (as --as aivi)
  --all       the same as --owner any
${VIA}
${AS}
  --json              one object: "owner", "templates" (yours: each with "id",
                      "name", "kinds", "latest" and "released" versions,
                      "visibility" and "updated_at"), "from_others" (each with
                      "id", "name", "author", "kinds", "released", "available"
                      and "update_available"), "via" and "api"`,
  },
  {
    path: "template view", summary: "a template and its versions",
    usage: ["aivi template view <TEMPLATE> [--via phone|token] [--as aivi] [--json]"],
    details: `${VIA}
${AS}
  --json              one object: "template" ("id", "name", "owned", and
                      "author" for someone else's), "versions" (newest first,
                      each with "id", "number", "released", "created_at",
                      "released_at", "hash", "breaking", and "current" for the
                      released one), "via" and "api"

${TEMPLATE_REF}`,
  },
  {
    path: "template edit", summary: "change one of your templates' name, subtitle, description or category",
    usage: [
      "aivi template edit <TEMPLATE> [--name NAME] [--subtitle TEXT] [--description TEXT]",
      "                   [--category SLUG] [--as aivi] [--json]",
    ],
    details: `Changes what people read about one of your templates, in Aivi and on its
pages, as Edit Details in Aivi does. It never changes how it draws. Give at
least one flag; the others stay as they are. Always with your API token
(\`aivi login\`).

  --name NAME          the name (1 to 64 characters)
  --subtitle TEXT      the subtitle (up to 80); "" removes it
  --description TEXT   the description (up to 2000); "" removes it
  --category SLUG      the category, by its slug (\`aivi categories\` lists them);
                       "" removes it
  --json               one object: "template_id", "name", "subtitle",
                       "description" and "category" ("slug", "name"), as they
                       are now
${AS}

${TEMPLATE_REF}`,
  },
  {
    path: "categories", summary: "the categories a template can be filed under, with their slugs",
    usage: ["aivi categories [--json]"],
    details: `Lists the categories in Discover's order: each one's slug (what
\`aivi template edit --category\` takes), its name, and how many templates
Discover lists in it. Always with your API token (\`aivi login\`).

  --json   one object: "categories", each with "slug", "name", "summary",
           "widgets" and "activities"`,
  },
  {
    path: "login", summary: "save an API token for this computer",
    usage: ["aivi login [--token TOKEN] [--json]"],
    details: `Checks the token with the API and saves it. Without --token, reads it from
AIVI_TOKEN, or asks for it when a terminal is attached, or reads the first
line piped in. The token is in Aivi's Settings tab. The phone path needs no
token: with a phone paired, push and release ask the person there.

  --json   one object: "api", "credentials" (the file the token is saved in)
           and "subscription" (the account's plan: "state", and "expires_at",
           "renews" or "expired_at")`,
  },
  {
    path: "logout", summary: "forget the saved API token",
    usage: ["aivi logout [--json]"],
    details: `Removes the saved token. AIVI_TOKEN, when set, still applies.

  --json   one object: "removed" (false when no token was saved)`,
  },
  {
    path: "whoami", summary: "the API and the account the token belongs to",
    usage: ["aivi whoami [--json]"],
    details: `Exit 3 (not_logged_in) when there is no token.

  --json   one object: "api", "token" (AIVI_TOKEN or saved: where it came
           from) and "subscription" (the account's plan: "state", and
           "expires_at", "renews" or "expired_at")`,
  },
  {
    path: "docs", summary: "the template language reference, or one topic of it",
    usage: ["aivi docs [TOPIC] [--list] [--path | --open] [--json]"],
    details: `Without a topic, the one-page datasheet. A topic is a node kind (hstack,
progress_bar), an object shape (frame, padding), a function (range,
date_part; functions lists them all, fn covers your own), a section
(modifiers, root, activity, expressions, format, refresh, families,
system-names, paints), or an example:
\`aivi docs examples\` lists whole templates to start from,
\`aivi docs example-room > card.json\` writes one.

  --list   the topics: each one's name, its kind (node, shape, function,
           section or example) and what it is, in one line
  --path   where the reference comes from and where its copy is kept
  --open   open the full reference in a browser
  --json   one object: for a topic, "topic" and "text"; with --list,
           "topics" (each with "topic", "kind" and "summary"); else where
           it comes from ("url", "reference" and "cache"). A topic it
           doesn't know is an "error" (not_found) with "suggestions", the
           topics it likely means, and "next"

The reference comes from docs.getaivi.app (AIVI_DOCS_URL names another
copy of the site); a copy is kept, so it works offline after the first
time.`,
  },
  {
    path: "skill", summary: "the agent skill: install, path, show",
    usage: [
      "aivi skill install [--agent claude|codex|cursor|agents] [--global] [--force]",
      "                   [--print] [--agents-md] [--json]",
      "aivi skill path [--json]",
      "aivi skill show [--json]",
    ],
    details: `Installs the aivi Agent Skill into the project's agent folders, or with
--global into your home folder. Without --agent, into every agent folder that
exists here. The skill is a stub that tells the agent when to use Aivi and to
run \`aivi guide\`; it names the aivi version that wrote it, and every aivi
command rewrites a skill aivi installed (in this folder or the home folder)
when that version differs. A skill aivi did not write is replaced only with
--force. AIVI_NO_SKILL_SYNC=1 stops the rewriting.

  --agents-md   also add a short aivi section to AGENTS.md
  --print       print the skill instead of installing it
  --json        one object: for install, "installed" (each with "agent",
                "path" and "action") and "agents_md" (the file, or null); for
                path, "path"; for show and --print, "files" (each file's
                text by its name)`,
  },
  {
    path: "help", summary: "help for a command",
    usage: ["aivi help [COMMAND]"],
    details: "Also `aivi <command> --help`.",
  },
];

/** The groups that take a subcommand: `template list`. */
export const GROUPS: Record<string, string[]> = {
  template: ["list", "view", "edit"],
  skill: ["install", "path", "show"],
};

const SECTIONS: [string, string[]][] = [
  ["Get started", ["setup", "guide"]],
  ["Preview on your phone", ["pair", "status", "render", "dev", "eval", "stop", "serve"]],
  ["Save and release", ["validate", "push", "release", "pull", "link"]],
  ["Templates", ["template list", "template view", "template edit", "categories"]],
  ["Account", ["login", "logout", "whoami"]],
  ["Reference", ["docs", "skill", "help"]],
];

export const EXIT_CODES = `Exit codes: 0 ok; 1 refused (the template has errors, the phone or the person
said no); 2 usage or input; 3 setup needed (no server or phone, not logged in,
an update needed); 4 not found; 5 timed out (try a longer --wait); 6 network
or server error (try again); 130 interrupted.
With --json every command prints one JSON object on stdout (dev and serve: one
per line), and a long wait one JSON progress line on stderr. An error is
{"status": "error", "error": {"code", "message", "next"?}}; "next" is the
command to run next when there is an obvious one.`;

/** `aivi help`: every command, one line each. */
export function overview(version: string): string {
  const width = Math.max(...HELP.map((h) => h.path.length)) + 2;
  const lines = [
    `aivi ${version}: write Aivi custom templates, preview them on your phone, save and release them`,
    "Agents: run `aivi guide` first.",
    "",
    "Usage: aivi <command> [arguments] [flags]",
  ];
  for (const [title, paths] of SECTIONS) {
    lines.push("", `${title}:`);
    for (const p of paths) {
      const h = HELP.find((x) => x.path === p)!;
      lines.push(`  ${h.path.padEnd(width)}${h.summary}`);
    }
  }
  lines.push(
    "",
    "New here: `aivi setup`. Every command takes --json; nothing ever prompts without",
    "a terminal.",
    "A notice from Aivi is shown once (with --json, as \"notice\": \"id\", \"message\" and",
    "\"url\"); AIVI_NO_NOTICE=1 or DO_NOT_TRACK=1 hides them.",
    "",
    EXIT_CODES,
    "",
    "`aivi <command> --help` (or `aivi help <command>`) for its flags.",
  );
  return lines.join("\n");
}

/**
 * The entry for `path`. A group documented as one (`skill`) answers for
 * its commands too: `aivi skill install --help` shows the skill's help.
 */
function helpEntry(path: string): Help | undefined {
  const h = HELP.find((x) => x.path === path);
  if (h) return h;
  const [group, sub] = path.split(" ");
  if (sub !== undefined && GROUPS[group!]?.includes(sub)) return HELP.find((x) => x.path === group);
  return undefined;
}

/** The help for `path` (`render`, `template list`, `template`), or undefined when there is no such command. */
export function helpFor(path: string): string | undefined {
  const h = helpEntry(path);
  if (h) return [`${h.summary[0]!.toUpperCase()}${h.summary.slice(1)}.`, "", "Usage:", ...h.usage.map((u) => `  ${u}`), "", h.details].join("\n");
  const subs = GROUPS[path];
  if (!subs) return undefined;
  return [`aivi ${path} <command>`, "", ...subs.map((s) => HELP.find((x) => x.path === `${path} ${s}`)!).map((x) => `  ${x.usage[0]}\n      ${x.summary}`)].join("\n");
}

/** The step that usually gets past an error, for errors that name none themselves. */
const NEXT: Record<string, string> = {
  not_logged_in: COMMAND.login, unauthorized: COMMAND.login, invalid_token: COMMAND.login,
  no_server: COMMAND.pair, no_phone: `${COMMAND.status} --wait 120`,
  unknown_category: COMMAND.categories,
};

export function nextFor(code: string): string | undefined {
  return NEXT[code];
}

/** A command's usage lines, for a usage error: short, with where the rest is. */
export function usageFor(path: string): string | undefined {
  const h = helpEntry(path);
  if (!h) return undefined;
  return ["Usage:", ...h.usage.map((u) => `  ${u}`), "", `\`aivi ${path} --help\` for more.`].join("\n");
}

/** The command names `aivi` knows at the top level. */
export const TOP_LEVEL = [...new Set(HELP.map((h) => h.path.split(" ")[0]!))];

/**
 * Verbs people and agents reach for that aivi names otherwise, and what
 * they likely mean: suggested, never run (a guessed `save` that ran could
 * save something nobody named). `note` replaces the suggestion where no one
 * command does it.
 */
export const COMMAND_ALIASES: Record<string, { command: string; note?: string }> = {
  save: { command: "push" }, upload: { command: "push" },
  publish: { command: "release" },
  preview: { command: "render" }, check: { command: "render" },
  lint: { command: "validate" },
  watch: { command: "dev" },
  list: { command: "template list" }, ls: { command: "template list" },
  init: { command: "setup" },
  version: { command: "--version" },
  diff: {
    command: "pull",
    note: "`aivi pull TEMPLATE --version V --out old.json` writes a saved version exactly as it was saved; your system's diff then compares it with your file",
  },
};

/** The command a mistyped or guessed one likely means: a verb from COMMAND_ALIASES, else the closest name (`suggest`). */
export function suggestCommand(word: string): { command: string; alias?: { note?: string } } | undefined {
  const alias = Object.hasOwn(COMMAND_ALIASES, word.toLowerCase()) ? COMMAND_ALIASES[word.toLowerCase()] : undefined;
  if (alias) return { command: alias.command, alias: { ...(alias.note ? { note: alias.note } : {}) } };
  const close = suggest(word);
  return close === undefined ? undefined : { command: close };
}

/** A command's one-line summary (`push`: "save a template file as a new draft version"), if it has one. */
export function summaryOf(path: string): string | undefined {
  return HELP.find((h) => h.path === path)?.summary;
}

/** The closest known name to a mistyped one, if any is close (a prefix, or at most 2 edits; 1 for short words). */
export function suggest(word: string, names: string[] = TOP_LEVEL): string | undefined {
  const distance = (a: string, b: string) => {
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
    for (let j = 1; j <= b.length; j++) d[0]![j] = j;
    for (let i = 1; i <= a.length; i++)
      for (let j = 1; j <= b.length; j++) {
        d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
        // Two letters swapped count as one edit (`lsit`).
        if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
      }
    return d[a.length]![b.length]!;
  };
  let best: { name: string; d: number } | undefined;
  for (const name of names) {
    const d = name.startsWith(word) && word.length >= 2 ? 0.5 : distance(word, name);
    if (d <= (word.length <= 4 ? 1 : 2) && (!best || d < best.d)) best = { name, d };
  }
  return best?.name;
}
