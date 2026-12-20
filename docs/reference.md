# aivi reference

Everything `aivi` does, in detail: its commands and flags, the JSON it
prints, exit codes, notices, security and the environment variables it
reads. Start with the [README](../README.md); `aivi help <command>` and
`aivi guide` say the same from the installed CLI, and `aivi docs` prints
the template language reference.

## Install and npx

Node.js 26 or later (an older one stops with `node_update_required`, exit 3).
No runtime dependencies: the phone connection's ML-KEM-768 is Node's own.

From a clone of this repository:

```sh
npm link          # puts `aivi` on your PATH
aivi setup
```

Or without installing: `node bin/aivi.js <command>`. Once the
package is on npm, `npx -y @getaivi/cli setup` does both: run through npx
with no `aivi` on PATH, setup first installs the same version with your
npm (`npm install -g @getaivi/cli`), so the `aivi` its hints, the skill
and `aivi guide` name exists. If npm can't (no permission for its global
folder, or that folder is not on PATH), setup says why and every command
it prints is `npx -y @getaivi/cli ...` instead; `--no-install` skips the
install.

## Set up

```sh
aivi setup
```

One command, safe to run again (what is done is skipped):

0. **The CLI.** Only when run through npx with no `aivi` on PATH: it
   installs the CLI globally with your npm, as [Install](#install-and-npx) says.
1. **Agents.** It finds the coding agents on this computer (Claude Code,
   Codex, Cursor, and the shared `.agents` folder: by their folder in your
   home folder or their command on PATH) and installs the `aivi` skill for
   each in your home folder. The skill is a stub: it tells the agent when
   to use Aivi and to run `aivi guide`, which prints the full instructions
   from the installed CLI. A skill `aivi` did not write is left alone.
2. **Phone.** It pairs the phone as [`aivi pair`](#pair-your-phone) does:
   a preview server in the background and a code to scan in Aivi (Develop >
   Scan Pairing Code). In a terminal it waits up to 120 s for the
   phone (`--wait SEC` to change that).
3. **Test render.** It draws an example template on the phone, to show
   it all works (`--png DIR` keeps the picture).

`--no-skills`, `--no-pair` and `--no-render` skip a step; `--agent
claude,codex` picks the agents instead of looking. When a step can't run,
setup says what to do and exits with the code for it: no phone yet is
exit 3 (`no_phone`, run `aivi status --wait 120`, then `aivi setup`
again); no agent found is not an error, since any agent can run
`aivi guide` without a skill.

Or let your agent do it: "Set up Aivi for me: run `aivi setup`". Without
a terminal, setup does not wait for the phone: its `--json` answer has
the code to show (`steps.pair.qr` and `steps.pair.url`) and `error.next`
says what to run after the person scans it.

## Commands

```
Preview on your phone
  aivi pair                    start the preview server if none runs; print the pairing code
  aivi status                  the server, the phone and its Aivi build, the login, at a glance
  aivi render <file>           draw the file on the phone once: the report and pictures
  aivi dev <file>              draw the file on every save, until Ctrl-C
  aivi eval <expr>...          what an expression gives, evaluated on the phone
  aivi stop                    stop the preview server
  aivi serve                   run the preview server in the foreground

Save and release
  aivi validate <file>         check the file: errors and warnings as file:line:column
  aivi push <file>             save the file (and its sample values) as a new draft version
  aivi release <template>      release a saved version
  aivi pull <template>         write a saved version into a file and link the file to it
  aivi link <file> <template>  link a file to one of your templates, without pulling

Templates
  aivi template list           your templates (--owner others|any, or --all: the ones you got)
  aivi template view <t>       a template and its versions
  aivi template edit <t>       its name, subtitle, description or category
  aivi categories              the categories a template can be filed under

Account
  aivi login | logout | whoami

Get started
  aivi setup                   the agent skill, the phone and a test render, in one go
  aivi guide                   the instructions for agents (agents: run it first)

Reference
  aivi docs [topic]            the template language reference
  aivi skill install|path|show the agent skill
  aivi help [command]          also aivi <command> --help
```

The everyday loop is one word each (`pair`, `dev` or `render`, `push`,
`release`, `pull`), as in wrangler, vercel or fly; the templates you browse
are `template list` and `template view`, as in gh. Every command has one
name. `aivi help <command>` (or `--help`, `-h`) shows its flags and exits
0. A mistake on the command line is caught before anything runs or reaches
the phone, with exit 2 (`usage`) and the closest right name: a mistyped
command, flag (`--famly`) or value from a fixed list (`--family
system_smal`, `--mode drak`, a scenario the template doesn't have), and the
verbs people guess (`save` suggests `aivi push`, `publish` `aivi release`,
`check` and `preview` `aivi render`, `list` `aivi template list`). A
suggestion is never run. With `--json`, `next` is the command line with only
that fixed when the command only reads (`render`, `eval`, `validate`,
`status`, the lists, `docs`), else its `--help`.

A `<template>` is always a template's name (exact, else ignoring case;
two alike are `ambiguous`), its id, or a file linked to it in
`.aivi.json`. A version (`--version`) is always a number (`1.2`), a
version id, `latest` or `released`.

Every command takes `--json` and then prints one JSON object on stdout
(`dev` and `serve`: one per line). A command that waits (for the person to
confirm on the phone, for a phone to connect, for a busy checker) also
says so on stderr, one JSON line per wait, such as
`{"event": "waiting", "for": "confirmation", "phone": "...", "timeout_s": 60}`
(or, while the phone saves and releases without asking, `"for":
"phone_result"` with `"asks": false` and `"without_asking_s"`) or `{"event": "waiting", "for": "phone", "timeout_s": 120}`; stdout keeps
its one object. Without it, results go to stdout and
diagnostics (issues, progress, hints) to stderr. Nothing ever prompts
without a terminal; the only prompt at all is `aivi login` asking for a
token when none is given.

## Pair your phone

```sh
aivi pair
```

This starts a preview server in the background when none is running (in
a process of its own, so it keeps running after the shell that started it
closes), prints a QR code and an `aivi-preview://` link, and returns. In
Aivi, open Develop and tap Scan Pairing Code. The phone and
the laptop must be on the same network, and Aivi needs the Local Network
permission. The code is plain text, without colours or escape sequences,
so it also works where a terminal's colours don't reach, like an agent's
chat. `aivi pair --wait 120` also waits for the phone.

The pairing is saved (in `~/.config/aivi/preview.json`), so after a
restart the phone reconnects by itself. Once a phone has connected (it is
kept with the pairing, by the name and model it gave), `aivi pair` says
`Already paired with "iPhone 18 Pro": no need to scan. Open Template Preview in Aivi
(Develop > Open Template Preview) and it connects.` and shows the code under "To pair another device, scan:";
`--json` has it in `pairedWith` (`name`, `model`, `connected`; null before
any phone). `aivi serve --new-pairing` starts over with no phone. Asked to
"Start the Aivi preview", an agent runs `aivi pair`. `aivi status` shows the server,
the connected phone (its name, model and iOS), the Aivi build on it that
draws every picture and report, the preview features that build lists,
and whether you are logged in. A size, region or picture missing from a
render usually means an older Aivi on the phone, and `aivi status` says
which one it runs. It never shows the pairing code or link, so its
output (`--json` included) is safe to share or keep in an agent's log;
`aivi pair` prints the code again (and says when the phone's Aivi can't
save, release or read templates for this computer); `aivi stop` stops
the server, and with none running ends with exit 0 and
`"stopped": false`.

```
$ aivi status
serving on port 52477 (pid 4242), pairing 6f1c0a9e2b7d4c38
phone: Sam's iPhone (iPhone18,1, iOS 27.0.1) since 2026-12-11T09:41:00.000Z
  renders with Aivi 2.6.0 (1388)
  features: at, limited_island, samples, as_aivi, eval, locale, sessions, cancel, whole_island
sessions: none yet
login: none (the phone path needs none; `aivi login` for the token)
```

Once the phone says whether it asks before a save or release, `aivi
status` adds a line: `saves and releases: asked on the phone`, or
`saves and releases: without asking for 7 h 12 min more` while Save and
Release Without Asking is on. Only the phone turns it on, on the client's
page in Develop, for 8 hours at most; no flag or command here can. While
it is on, `aivi push` and `aivi release` say so instead of "confirm
there", and the phone still makes every call and draws every release
picture.

`render`, `dev` and `eval` name the phone's Aivi and iOS once, beside the
phone's name, and every note that asks to update Aivi says which version
the phone runs.

`aivi serve` is the same server in the foreground, for a terminal tab or
a process manager. It never asks questions. `aivi serve --new-pairing`
makes a new code and disconnects phones paired with the old one.

If the config directory can't be created (a sandbox that blocks
`~/.config`, a read-only home), every command stops with exit code 2 and
an error that names the directory and `AIVI_CONFIG_DIR` (JSON code
`config_dir`). There is no silent fallback, since the pairing secret and
the API token live there: allow the directory in the sandbox, or set
`AIVI_CONFIG_DIR` to a directory of your own, the same for every
`aivi` command.

For the iOS Simulator on the same Mac, use the second link that
`aivi pair` prints (`127.0.0.1`).

### Windows and Linux

No Mac is needed: `aivi` runs on Windows, Linux and macOS, and the
paired iPhone or iPad does the drawing. The pairing link carries the
computer's address on the local network; `aivi` takes the Wi-Fi or
Ethernet adapter over virtual ones (WSL, Hyper-V, VirtualBox, VMware,
Docker, VPN tunnels). If the phone still can't connect, pass the right
address with `aivi pair --host 192.168.1.30` (or `aivi serve --host`).

The first time the preview server listens, Windows Defender Firewall asks
whether Node.js may communicate on networks. Allow it on **private
networks** (home or work); the phone can't connect otherwise. If you
dismissed the prompt, allow Node.js in Windows Security > Firewall &
network protection > Allow an app through firewall, and make sure the
Wi-Fi network is set to Private. On Linux, a firewall such as `ufw` must
let the port through (`aivi status` shows it; `aivi pair --port N` fixes
it).

On Windows the configuration lives in `%APPDATA%\aivi` (unless
`AIVI_CONFIG_DIR` or `XDG_CONFIG_HOME` says otherwise), inside your user
profile, which Windows keeps private to you. The POSIX permission checks
described under [Security](#security) don't apply there; `aivi` talks to
the preview server over a named pipe whose name holds a random id kept in that
folder, so other users of the computer can't guess it.

## Preview while you edit

```sh
aivi dev card.json --values values.json
```

Sends the template on start and again on every save of either file
(also when your editor saves by replacing the file). `--at WHEN`
(see the table below) draws it at another moment; a relative time such as
`+2h` stays relative on every save. The phone shows the
draft and the terminal prints what it found:

```
card.json: ok, 84 ms on Sam's iPhone
  warning: /body/0/children/1: Text is cut off in system_medium
```

If no preview server is running, `dev` starts one for as long as it runs
and prints the pairing code. Ctrl-C stops it (exit 0).

## Render once (for scripts and agents)

```sh
aivi render card.json --values values.json --mode light,dark \
  --png shots/ --json
```

Without `--family` it draws every size and region the template declares;
`--family system_small,accessory_circular` picks some.

Needs a running preview server (`aivi pair`) with a connected phone;
answers within about a second. With `--png`, the phone also sends
pictures: a folder gets `card--system_small--dark.png` and so on; a path
ending in `.png` takes exactly one picture. Each picture's `path` in the
answer opens as it is: with a relative `--png`, the folder as you typed it
and the file's name (`shots/card--system_small--dark.png`, relative to
where you ran `aivi`); with an absolute one, the full path.

| Option | Meaning |
|---|---|
| `--values FILE` | Input values (JSON). Default: the template's own sample values, its default scenario's. |
| `--family F[,F]` | Families to render (repeatable): widget sizes (`system_small`) or, for a template with a Live Activity, its regions (`lock_screen`, `compact_leading`, `compact_trailing`, `minimal`, `expanded_bottom` and so on). Without it, the phone renders every size and region the template declares and sends no pictures; with `--png` or `--mode` but no `--family`, `aivi` asks for every one the template declares (`families` and `activity.regions`), the Dynamic Island's regions once, in dark. |
| `--mode M[,M]` | Modes for each family (repeatable). Default `light`. The Dynamic Island's regions are always drawn dark. |
| `--png PATH` | Write pictures to a folder, or to one `.png` file. |
| `--timeout SEC` | How long the phone may take to draw. Default 15. |
| `--wait SEC` | How long to wait for a phone to connect. Default 0: fail at once. |
| `--at WHEN` | Draw as if it were another moment (`$now`): relative to now (`+2h`, `-30m`, `+1d`, `+1h30m`) or a date-time (`2026-07-17T17:07:00+02:00`; without an offset, this computer's time zone). The values are sent as written. Also on `dev`, where a relative time stays relative on every save. Needs an Aivi that draws at another time; an older one is refused with `unsupported` (exit 3). |
| `--locale TAG` | Draw in another language and region (`de-DE`, `pt-BR`): numbers, dates and `$env.locale` follow it. Default: the phone's. |
| `--hour-cycle C` | `h12` or `h23`: the 12 or 24-hour clock. Default: the locale's. `--locale` and `--hour-cycle` need an Aivi that draws in them; an older one is refused with `unsupported` (exit 3). |
| `--no-interactive` | Draw `$env.interactive` false in every size, as a host that can't send a press does (the Aivi watch app's widgets, a test activity). Default: as the surface would read it, true in the `system` sizes, `accessory_circular`, `accessory_rectangular`, `lock_screen`, `small` and the expanded regions, false elsewhere. `--interactive` says the default. Also on `dev` and `eval`. Sent only to an Aivi that honours it; an older one draws `$env.interactive` false everywhere anyway, and without the flag the report gets a note saying so. |
| `--sample stress` | Draw with long values built from the drawn scenario's: each string `W` repeated to its `maxLength` (at most 256 scalars) when that meets its `minLength`, an enum its longest value, each list its last item repeated to its `maxItems` (at most 64), an optional or null input built from its schema where it can be. Numbers, booleans and formatted strings keep their values. A change is kept only when the values still pass the inputs and stay under 32,768 bytes and 4,096 values. A sample, not a worst case and not a proof. `--json` has `stress`: `values`, `complete` and `kept` (each input that kept its value, with `pointer`, `reason` and `message`). |
| `--show` | Put this render on the phone's screen. Without it a render is drawn offscreen: it answers, but what the phone shows stays as the person left it (a newer version of the file still updates the template there). |
| `--session NAME` | The develop session (see below). Default: the git worktree's folder name, else the template's folder; `AIVI_SESSION` sets it too. |
| `--json` | One JSON object on stdout. |

`--json` output:

```json
{"status": "ok", "session": "garden", "onScreen": "garden", "rttMs": 84,
 "phone": {"name": "Sam's iPhone", "aivi": "2.6.0 (1394)", "system": "iOS 27.0.1"},
 "report": {"errors": [], "warnings": [], "budget": {...}, "label": "...",
            "lets": [{"name": "stale", "value": false, "type": "bool", "steps": 6}],
            "renders": [{"family": "system_small", "mode": "dark", "outcome": "body", "views": 23},
                        {"family": "accessory_inline", "mode": "dark", "outcome": "body", "views": 3,
                         "lets": [{"name": "label", "value": "5h", "type": "string", "steps": 4}]}]},
 "images": [{"family": "system_small", "mode": "dark", "scale": 3, "path": "shots/card--system_small--dark.png",
             "camera_gap": null, "camera_gap_unavailable": "not a picture of the whole Dynamic Island"}],
 "undeclared": ["system_large", "accessory_corner"]}
```

Each entry of `report.renders` has the `interactive` it was drawn with
(`false` for every render from an Aivi from before that field). A picture
of the whole Dynamic Island has `camera`, the camera's rectangle in the
picture's points, and `camera_gap`, the smallest distance from the
regions' content to it, in points to one decimal (0 when content is
inside it). `camera_gap` is null, with `camera_gap_unavailable` naming
why, for every other picture and from an Aivi that doesn't measure it.
Under 4 points `render` warns (and `--json` gives `camera_gap_warning`):
4 points is Aivi's own margin, not a platform guarantee.

`status` is `ok`, `refused` (the phone rejected the template: see
`report`, exit 1), or `error` (with `error.code` and `error.message`).
Each finding in `report.errors` and `report.warnings` keeps the phone's
`path` (a JSON Pointer; under `/values` for the values) and gets `file`,
`line` and `column` (1-based, null when unknown), as `validate` reports
them; without `--json` they print as `file:line:column` with the line.
What is the same for every render is said once. `report.lets` lists the
template's root lets as the first render evaluates them (`name` and what
`aivi eval` gives for it); an entry of `report.renders` has its own `lets`
only for the lets whose result differs in that render (one that reads
`$family`, say), and none when every let is the same. The pictures of the
whole Dynamic Island evaluate no lets. `phone` names the phone that drew it:
`name`, `aivi` (the Aivi version and build) and `system`; `aivi status
--json` has the rest. `aivi dev --json` prints the same object for each
save. With several `--scenario` (or `all`), `session`, `onScreen` and
`phone` are said once beside `scenarios`, and a scenario repeats one only
where it differs.
`undeclared` (and a note without `--json`) names the widget sizes a
template with widgets leaves out: people can add it only in the sizes it
declares. `validate` says the same.

## Check an expression

```sh
aivi eval 'round(2.5)' "format(1234.5, {grouping: true})"
aivi eval 'pressure * 0.75' --template card.json --family accessory_circular --json
```

Each expression goes to the phone, which evaluates it with the renderer's
own code and answers with its value and type, or its error (`code`,
`message`, the `column` it starts at, a `suggestion` for a mistyped name),
as `validate` and `render` report them. Nothing is drawn. Exit 1 when an
expression fails.

| Option | Meaning |
|---|---|
| `--template FILE` | Read the template's inputs (bound to its default scenario's values), root lets and `fn`. Its findings come in `report`. |
| `--values FILE`, `--scenario NAME` | With `--template`: other values, or a scenario's values and instant, as `render` takes them. |
| `--family F`, `--region R` | The size or Live Activity region whose `$family`, `$region`, `$limited`, `$env.width` and `$env.height` the expressions read. Default: the template's first declared family, else its Lock Screen. |
| `--mode light\|dark` | `$env.dark`. Default `light`. |
| `--at WHEN`, `--locale TAG`, `--hour-cycle C` | `$now`, the language and the clock, as on `render`. |
| `--no-interactive` | `$env.interactive` false; default: as the `--family` or `--region` would read it (`true` in `system_small`, `false` in `compact_leading`). |
| `--wait SEC`, `--timeout SEC` | As on `render`. |

`--json` output:

```json
{"status": "ok", "template": "card.json", "rttMs": 41, "phone": {"name": "Sam's iPhone", "aivi": "2.6.0 (1394)", "system": "iOS 27.0.1"},
 "system": {"now": "2026-12-05T08:30:00Z", "family": "system_small", "env": {"width": 158, "height": 158, "...": "..."}},
 "results": [{"expression": "round(2.5)", "value": 3, "type": "number", "steps": 2},
             {"expression": "tmep", "error": {"code": "expr.unknown_name", "message": "unknown name 'tmep'", "offset": 0, "column": 1, "suggestion": "temp"}, "steps": 0}],
 "report": {"errors": [], "warnings": []}}
```

`status` is `failed` when any expression failed. Needs an Aivi that
evaluates expressions; an older one is refused with `unsupported` (exit
3), and a server started by an older `aivi` is asked to restart.

## Push and release

`aivi push` and `aivi release` go through the paired phone when one is
connected and its Aivi can do it: the phone asks (for example: Save
"Garden" to your templates? or: Release 2.0? with what changes), and on
your yes calls the API as the account signed in there. No token is
needed, which suits agents. A dry run (`--dry-run`) is answered without a
question. If you say no, the command ends with exit code 1 and code
`declined`. The person has 60 seconds to answer (`--wait SEC` gives them
longer); if nobody does, the question is closed on the phone and the
command ends with exit code 5 and `outcome_unknown`: the person may have
said yes at the last moment, and a call the phone already made can't be
taken back. `next` then looks at the server (`aivi template view <id>`,
or `aivi template list` after `push --new`) instead of running the
command again, which could save a second draft or a second template. A
dry run that times out changes nothing: it says `timeout`, and `next`
repeats it with `--wait 300`. While custom templates are off in the app, the phone
refuses (`rendering_disabled`).

Otherwise, or with `--via token`, or whenever `AIVI_TOKEN` is set, they
talk to Aivi's API (`https://api.getaivi.app`) with your API token, from
the Settings tab in Aivi; that is the way for CI and scripts.
`--via phone` insists on the phone. With neither a phone nor a token, the
error says to pair or to log in. `aivi validate`, `pull`, `link` and
`template list|view` go through the phone too when its Aivi can (nothing
changes, so nothing is asked), else the token. Every command needs an
active subscription, like the rest of the API. The answers, errors and
`.aivi.json` links are the same either way; `--json` output says which was
used in `via` (`phone` or `token`).

```sh
aivi login                      # asks for the token, checks it, saves it
aivi validate card.json         # what's wrong, as file:line:column
aivi push card.json --new --name "Garden"   # first push: creates the template
aivi push card.json             # later: a new draft version
aivi release card.json --dry-run            # what releasing would mean
aivi release card.json          # release the version pushed last
```

### Log in

`aivi login` reads the token from a hidden prompt, or the first line of
standard input (`pass show aivi | aivi login`), or `--token`, or
`AIVI_TOKEN`. It checks the token with `GET /account` and saves it in
`~/.config/aivi/credentials.json` (or under `XDG_CONFIG_HOME` or
`AIVI_CONFIG_DIR`), readable only by you, next to the preview pairing and
with the same checks. A token the API refuses is not saved; a valid token
without an active subscription is saved with a warning. `aivi logout`
deletes the file. `aivi whoami` shows the API and the subscription of the
token in use (exit 3 when there is none).

`AIVI_TOKEN`, when set, is used instead of the saved token by every
command, which suits CI and agents. Prefer it, or the prompt, to
`--token`: other users on the machine can see command lines.

`AIVI_API_URL` points `aivi` at another backend (plain `http` only for
`localhost`). The saved token belongs to the API it was saved for and is
never sent to another one.

### Validate

```
$ aivi validate card.json
card.json:9:35: error: Unknown function `formt`. (expr.unknown_function, at /body/children/0/text)
            "type": "text", "text": "{formt(temp)} °C"
                                      ^
    did you mean: format
card.json: 1 error, 0 warnings
```

The file is sent as it is on disk (never parsed and written again), and
checked by the same code the app uses. The API reports each issue with a
JSON Pointer and, inside an expression, an offset; `aivi` turns them into
a line and a column (1-based; the column counts characters, that is
Unicode code points). When the pointer names something the file doesn't
have (a missing field), the position is its nearest parent that it does.
JSON errors (a trailing comma, a duplicate key, nesting too deep) are
found in the file locally, since the API reports them at the root.

`validate` is checked by the paired phone's Aivi or, with a token, by
the server. With neither, it stops with exit 3 (`not_logged_in`); the
message says to log in (`aivi login`) or pair (`aivi pair`), and `next` is
`aivi login` with `aivi pair` in `alternatives` (as for every command that
reads templates).

The issues go to stderr and the one-line summary to stdout, as with a
compiler. `--json` prints the API's answer with `status` (`ok` or `invalid`) and
the file name, and a `line` and `column` (or null) on every issue. Exit
code 1 when the template has errors.

#### Checking payloads

```sh
aivi validate card.json --values push.json --values empty.json --json
aivi validate flight.json --scenario "On time" --scenario Delayed --at +2h
aivi validate card.json --sample stress
```

`--values FILE` (repeatable) and `--scenario NAME` (repeatable) check
payloads without a phone, each as one check of its own, in the order
given, at most 16. A values file is checked exactly as a push: against
the inputs, then drawn in every size the way the example lint draws the
sample values. A scenario is its values over the default scenario's, at
its `at`. `--at WHEN` moves `$now` for every check (a relative one counts
from a scenario's `at`, as on `render`); alone, it checks the default
scenario. `--sample stress` checks each check's values lengthened as
`render --sample stress` builds them.

Each check is drawn in the reference locale (`en-x-aivi`, `UTC`, `h23`)
and says its file or scenario, the profile (the capability levels it was
checked at), `$now`, the locale, the time zone, the clock, its issues
and the budget rows (`values`, `views`, `cells`, `path_commands`,
`effects`, `text`, `steps`: the most a render used, and the limit). A
values file's `value.*` issues are placed in that file. Exit 1 when a
check has a `value.*` error, `lint.example_error`, `lint.example_budget`,
or, for a values file, `lint.example_null` (a scenario's is a warning).
With `--json` the checks are in `checks`, each with `name`, `kind`,
`scenario`, `at`, `profile`, `locale`, `time_zone`, `clock`, `valid`,
`errors`, `warnings`, `budget`, `over` and, sampled, `stress`.

Checks go to the server with the token (`POST
/templates/validate?checks=1`). Through the phone (`--via phone`),
`validate` exits 2 with `unsupported`, never a pass.

### Push

`aivi push card.json` saves the file as a new draft version of the
template it is linked to. The first time, pass `--new` to create the
template; `--name` names it, and without it the template is named after
the file, which the output says. To push to a template that already
exists, `aivi link card.json "Garden"` (a name, an id, or another linked
file) or `aivi pull` it first. Errors come back as for `validate`, and
nothing is saved.

The template's sample values (what its picture in Aivi and a new widget
made from it start with) are part of the template: its default scenario,
which sets every required input. Every
template has `scenarios`; with more than one, `default_scenario` names the
default. A template has at most 16 scenarios, which hold at most 16,384
bytes in compact JSON. The backend takes them from the
version when it is saved, and the template shows the released version's.
A push sends no values file; `--values` and `--no-values` are still
accepted, do nothing, and say so.

Which template a file saves to is remembered in `.aivi.json` next to the
file, with the version saved last:

```json
{
  "version": 1,
  "templates": {
    "card.json": {
      "template_id": "7be8a876-ffd4-4385-9949-949e222767cd",
      "api": "https://api.getaivi.app",
      "version_id": "cb1c80f1-9a8a-4931-8d27-9265ef0f889b",
      "hash": "ed7558836f543b8e8e862e0d56ec4f6287b09ea565ed1ee4f3f0487898a97e83",
      "saved_at": "2026-11-18T15:39:41Z"
    }
  }
}
```

It holds ids, never the token. `aivi` reads it only as a plain file of at
most 1 MB (never through a symlink). Templates belong to an account, so when
others work in the same repository with their own accounts, add
`.aivi.json` to `.gitignore`. Delete an entry, or `aivi push FILE --new`, to save the file to a new
template.

### Release

`aivi release card.json` releases the version `push` saved last, and
refuses if the file changed since (push it first, or name a version with
`--version`). It also asks the API for that version and refuses unless
its hash matches the file, so an edited or badly merged `.aivi.json`
can't release other content. `aivi release Garden` (a name or an id)
releases that template's newest draft; `--version 1.2`, a version id,
`latest` or `released` names another. The answer is the release summary:
the version number it gets (computed from what the template accepts and
draws), what changed, which of your widgets and activities need new
values, and how many devices can't draw it until Aivi is updated there.

```
$ aivi release card.json --apply-to-my-widgets
card.json: 2.0 (was 1.0) breaks the contract:
  breaking: Input `history` was removed. (input_removed)
  change: Optional input `humidity` was added. (input_added, at /inputs/1)
  needs new values: widget garden (Garden): history
  2 devices using this template can't draw it until Aivi is updated there
nothing was released: this release breaks what your widgets send; add --acknowledge-breaking to release it and apply it anyway
```

| Option | Meaning |
|---|---|
| `--dry-run` | Show the summary; release nothing. |
| `--apply-to-my-widgets` | Also move your own widgets and activities on this template to the new version. |
| `--acknowledge-breaking` | Needed with `--apply-to-my-widgets` when the release is breaking (the API answers `409` otherwise). Releasing without applying never needs it: nothing changes for anyone until they choose to update. |
| `--version V` | Release this saved version: a number, an id, `latest` or `released`. |
| `--wait SEC` | Through the phone: how long the person has to answer. Default 60. |

### Your templates: list, view, pull, link

To change a template that is already saved (on another computer, by an
agent, in the app), get it back first:

```
$ aivi template list
NAME           ID                                    LATEST  RELEASED  KIND    UPDATED
Office Garden  7be8a876-ffd4-4385-9949-949e222767cd  draft   2.0       widget  2026-11-20 10:00
$ aivi template view "Office Garden"
VERSION  ID                                    CREATED           STATE               BREAKING
draft    0b5c...                               2026-11-21 09:12  draft               -
2.0      cb1c...                               2026-11-20 10:00  released (current)  yes
1.1      9a8a...                               2026-11-18 16:40  released            no
$ aivi pull "Office Garden" --values
wrote /home/sam/garden/office-garden.json: Office Garden draft (0b5c...)
wrote /home/sam/garden/office-garden.values.json: its sample values
```

They work like `push`: through the paired phone when its Aivi can (the
phone reads as the account signed in there and asks nothing, since
nothing changes), otherwise, or with `--via token`, with the API token.
An older Aivi on the phone gets nothing: the command says to update it,
or uses the token when you are logged in.

- `aivi template list` lists yours with the newest version (`draft` when
  one was saved after the last release), the released one, the kinds
  (`widget`, `activity`, empty until a release) and when it last changed.
  `--owner others` lists instead the templates of others your widgets
  and activities use (got with Get in the app), and `--owner any` (or
  `--all`) both, the others marked as such; one that was made private or
  taken down shows as "no longer available". With the token it is one
  `GET /templates?owner=mine|others|any` listing, followed to its last
  page. While custom templates are off on the server, others' templates
  are left out and `--json` says why in `from_others_unavailable`.
- `aivi template view <template>` lists the versions, newest first: the
  number (`draft` for a draft), the id, when it was saved, whether it is
  released (and the current release), and whether a release broke the
  one released before it (a new major number).
- `aivi template edit <template> [--name] [--subtitle] [--description]
  [--category SLUG]` changes what people read about one of your templates,
  as Edit Details in the app does (`PATCH /templates/{id}`, always with the
  token); `""` removes an optional one. `aivi categories` lists the slugs
  `--category` takes (`GET /template-categories`); a slug the server
  doesn't know is refused with `unknown_category`.
- `aivi pull <template>` writes the version exactly as it was saved (the
  file's SHA-256 is the version's hash, checked before writing) to
  `--out FILE`, or a file named after the template in the current
  directory (or the linked file when you name one). By default it is the
  newest version, a draft included; `--version` takes a number (`1.2`),
  a version id, `latest` or `released`. `--values` also writes the
  template's sample values next to it (`card.values.json` for
  `card.json`, what `aivi render --values` reads and `aivi push` saves).
  It refuses to replace a file with other content unless `--force` (a
  file that already has exactly this content is left as it is,
  `"unchanged": true`), and never writes `.aivi.json` itself. Your own
  template is linked in `.aivi.json` as if you had just pushed that
  version, so `aivi push` and `aivi release` continue from it.
- Someone else's template: only its released version, never a draft, and
  only while you may still see it. It is not linked, and a link the file
  had is dropped (so a later push can't put their template into yours):
  `aivi push FILE --new` saves your edits as a template of your own.
- `aivi link <file> <template>` links a file to one of your templates
  without touching the file, so the next `push` adds a draft to it.

### Docs

`aivi docs` prints the language datasheet; `aivi docs <topic>` prints one
piece of it: a datasheet section (`nodes`, `expressions`, `functions`,
`inputs`, `limits` and so on), one node kind's fields from the catalogue
(`aivi docs hstack`, `aivi docs progress_bar`), the shared tables
(`modifiers`, `fields`, `root`, `activity`), an object shape the tables
link to (`frame`, `padding`, `stat_cell`, `paint_object`), the paints
(`paints`: roles, palette names, hex, and how readable each is as
text), how values read as text (`format`, `system-names`), every function
(`functions`, or one: `range`; `fn` for a template's own), how a widget
that reads `$now` moves on (`refresh`), the sizes (`families`), or the example templates
(`examples` lists them; `example-room` prints one as JSON, and
`example-room-values` its sample values). `aivi docs --list` lists
them, each with its kind (`node`, `shape`, `function`, `section`,
`example`) and one line on it (with `--json`, `topics` holds
`{"topic", "kind", "summary"}`), and a topic it doesn't know suggests
look-alikes (`progress` names `progress_bar`; with `--json`, in
`error.suggestions`, and `error.next` runs the one when there is only
one).

The reference comes from the docs site: it publishes what `aivi docs`
prints, one plain Markdown file per topic, at
`https://docs.getaivi.app/custom-templates/topics/` (`index.json` lists
them, `datasheet.md` is the datasheet), generated from the spec when the
site is built. `aivi docs` fetches the file it needs and keeps a copy in
the config folder (`cache/docs/`), so it works offline once it has
fetched a topic; a copy younger than 10 minutes is used without asking,
an older one is checked with its ETag, and when the site can't be reached
the copy is used however old. With neither, it stops with exit code 6
(`docs_unavailable`), naming the URL it tried and the reference's web
page. `AIVI_DOCS_URL` points it at another copy of the site, such as a
preview deploy or a docs dev server on your machine
(`AIVI_DOCS_URL=http://localhost:4321`). Until custom templates launch,
the topics are not on docs.getaivi.app yet, so `aivi docs` needs
`AIVI_DOCS_URL` pointed at a copy that has them. `aivi docs --path` prints where
the reference comes from and where the copy is; `aivi docs --open` opens
the reference's web pages in a browser.

What `aivi docs` prints is written for template authors, who have only
the CLI: where a topic relies on another, it names that topic
(`aivi docs value`, `aivi docs actions`).

## Exit codes and errors

| Exit | Meaning | `error.code` (examples) |
|---|---|---|
| 0 | ok | |
| 1 | Refused: the template has errors, or the phone, the person or the server said no | `template_invalid`, `capability_not_released`, `phone_error`, `declined`, `breaking_change_not_acknowledged`, `version_already_released`, `nothing_to_release`, `unsaved_changes`, `version_mismatch`, `rendering_disabled` |
| 2 | Usage or input: fix the command line or the file | `usage`, `not_linked`, `not_owned`, `file_exists`, `ambiguous`, `version_not_available`, `invalid_request`, `too_large`, `config_dir` |
| 3 | Setup needed: someone has to do something first | `no_server`, `no_phone`, `not_logged_in`, `invalid_token`, `unauthorized`, `subscription_inactive`, `not_signed_in`, `phone_update_required`, `server_update_required`, `node_update_required` |
| 4 | Not found | `not_found`, `version_not_found` |
| 5 | Timed out: the same command with a longer `--wait` may work; after a push or release, check first | `timeout`, `outcome_unknown` |
| 6 | Network or server error: try again later | `network`, `http_error`, `rate_limited`, `checker_unavailable`, `release_conflict`, `hash_mismatch`, `bad_answer`, `disconnected`, `busy`, `docs_unavailable`, `internal` |
| 130 | Interrupted (Ctrl-C) | |

With `--json`, a failure is one object on stdout:

```json
{"status": "error", "error": {"code": "not_linked", "message": "card.json is not linked to a template yet: ...", "next": "aivi push card.json --new --via token"}}
```

`code` is stable; branch on it. `message` is for people. When one command
obviously comes next, it is in `next` (`"aivi login"`, `"aivi pair"`,
`"aivi pull Garden --force"`, `"aivi template view <id>"` after an
`outcome_unknown`), so an
agent can run it or show it. Once a command has talked to Aivi, `next`
and the commands quoted in `message` say `--via phone` or `--via token`
for the way it went, so the check after an `outcome_unknown` looks at
the same account even when `AIVI_TOKEN` belongs to another one. An
argument with a space, a backslash or another special character is in
single quotes, for a POSIX shell or, on Windows, PowerShell (not
cmd.exe). Errors from the API carry what it sent:
`http_status`, `retry_after`, `errors` and `warnings` for
`template_invalid`, `summary` for `breaking_change_not_acknowledged`,
`candidates` for `ambiguous`, `paths` for `file_exists`, and
`alternatives` (other commands that do as well as `next`) for
`not_logged_in`.
`checker_unavailable` is tried twice more after the server's
`Retry-After` before it is reported.

Every `--json` answer (the object with `status`, success or failure) may
also carry a `notice` from Aivi: see [Notices](#notices).

## With an agent

Any agent that runs shell commands can drive the whole loop, pairing
included. Several agents can share one phone: each git worktree is its
own session automatically, the phone's title menu switches between them,
and `aivi status` lists them.

### The guide and the skill

The CLI documents itself: `aivi guide` prints the full instructions for
agents (the workflow below, the exit and issue codes, fixing findings,
releasing, pulling, and which suggested commands are safe to run), from
the installed version, so they always match its commands. `aivi guide
--json` has them by section. `aivi --help` points agents to it.

The [Agent Skill](https://agentskills.io) (`skill/aivi/SKILL.md`) is
optional and tiny: a name, a description that tells an agent when to use
Aivi, and "Run `aivi guide` for current instructions". `aivi setup`
installs it for the agents it finds; to choose:

```sh
aivi skill install --agent claude    # .claude/skills/aivi in this project
aivi skill install --agent codex,cursor --global   # ~/.codex/skills, ~/.cursor/skills
aivi skill install                   # every agent whose folder is already here
aivi skill install --agents-md       # also a short marked block in ./AGENTS.md
```

Agents: `claude`, `codex`, `cursor`, and `agents` (`.agents/skills`). The
skill names the version of `aivi` that wrote it (`metadata.aivi-version`
in its frontmatter). Every `aivi` command checks the skill folders
`skill install` writes, in the current folder and the home folder, and
rewrites a skill that `aivi` wrote when its version differs from its own:
silently, in a few file checks, and never failing the command. It never
touches a skill `aivi` did not write, or anything reached through a
symlink; `AIVI_NO_SKILL_SYNC=1` turns it off. Installing over a skill
`aivi` wrote needs no `--force`; over anything else it does. `--print`
shows the skill instead of writing it, `aivi skill path` says where its
source is, and `aivi skill show` prints it. The `AGENTS.md` block is between
`<!-- aivi:skill:begin -->` and `<!-- aivi:skill:end -->`; installing again
replaces it rather than adding a second.

### The steps

Tell it something like "run `aivi guide`, then preview `card.json` on my
phone"; the guide has these steps and more:

1. **Pair.** `aivi pair --json` starts a preview server in the
   background if none is running and returns at once:

   ```json
   {"status": "ok", "url": "aivi-preview://192.168.1.30:52477?v=1&name=...#...",
    "simulatorUrl": "aivi-preview://127.0.0.1:52477?v=1&name=...#...",
    "qr": "█████████...\n██ ▄▄▄▄▄ █...", "started": true,
    "port": 52477, "pid": 4242, "serverId": "...", "name": "...", "phone": null}
   ```

   If `phone` is already set, skip to step 4. If `pairedWith` is set
   but `phone` is null, the phone is paired and away: ask the person to
   open Template Preview in Aivi (Develop > Open Template Preview), where it connects by itself, and go to step 3.

2. **Show the code to the person.** Put the `qr` text in a fenced code
   block in the reply, with `url` under it, and ask them to scan it in
   Aivi (Develop > Scan Pairing Code). Output of a background
   process or a tool log is not enough: the person has to see it.

3. **Wait for the phone.** Right after showing the code, run
   `aivi status --wait 120 --json`. It returns as soon as the phone
   connects (at once if one already is) with the phone in `phone.device`
   and the Aivi build that draws on it in `phone.app`,
   so the person never has to say "done". Exit code 3 (`no_phone`) means
   nobody connected in time; run it again if they are still scanning.

4. **Render after every change.** To change a template that is already
   saved, start from it, not from memory: `aivi pull "Garden" --values --json`
   writes it (and its sample values) and answers with the paths in
   `files`; edit that file.

   ```sh
   aivi render card.json --values card.values.json --mode light,dark \
     --png shots/ --wait 30 --json
   ```

   It draws every size the template declares, and people can add the
   widget only in those, so the guide asks for every size where the
   content reads well. Fix everything under `report.errors`, consider
   `report.warnings`, open the pictures in `images[].path` to look at
   the result, and
   repeat until `status` is `ok`. `--wait 30` rides out the phone
   reconnecting (after it locked, say). An `aivi dev` running in the
   background does the same on every save, for a person watching the
   phone. To see what one expression gives before writing it, the
   guide says to run `aivi eval 'EXPR' --template card.json --json`
   rather than draw a widget to find out.

5. **Push and release.** `aivi push card.json --new --name "Garden" --json`
   the first time, `aivi push card.json --json` after, and
   `aivi release card.json --json`. Each asks the person on the phone; tell
   them to look there. Exit code 1 with `declined` means they said no;
   exit code 5 means nobody answered within 60 s (run `next`). No token is
   needed while the phone is connected.

6. **Stop.** `aivi stop` when done, unless the person wants to keep the
   server.

The code is drawn with the light modules as blocks, so on a dark
background (most terminals and agent chats) it is an ordinary dark on
light code, and on a light background an inverted one. Apple's QR
detectors read both polarities, and this one holds up much better
against the gaps that line spacing in a chat puts between rows (in our
checks with Apple's detectors the opposite polarity failed there). If a scan still fails, the person can open `url` on the
phone, or `simulatorUrl` in the iOS Simulator on the same Mac.

Each call is one command with JSON on stdout and a meaningful exit code,
so it works the same in every agent. Keep the phone unlocked with
Aivi's preview screen open while the agent works.

A sandboxed agent may not be allowed to write `~/.config/aivi`; see
[Pair your phone](#pair-your-phone) for `AIVI_CONFIG_DIR`. Use the same
value for every command, or `render` won't find the server `pair`
started.

`aivi serve --json` prints one JSON event per line (`listening`,
`phone_connected`, `phone_disconnected`, `phone_rejected`) for tools that
want to follow the connection.

## Notices

Now and then Aivi has something to tell everyone using `aivi`, such as a
new way to use Aivi from AI apps. Once a day at most, a command starts a
check for it in the background: a separate process asks
`GET <API>/cli/notice?version=<this version>` (no token, nothing about
you or your templates besides the CLI's version) and saves the answer in
`notice.json` in the config directory. The command never waits for the
check and never fails because of it; whatever it finds is used from the
next command on. The saved notice belongs to the API it came from: point
`AIVI_API_URL` elsewhere and that API is checked instead.

A notice is shown to you once, on stderr after the command's own output:

```
Aivi: Aivi now works in Claude, ChatGPT and other AI apps.
  https://mcp.getaivi.app
```

With `--json`, every answer carries it while it lasts, so an agent sees
it on every run until it changes (the daily check is still the only
request):

```json
{"status": "ok", "stopped": false, "notice": {"id": "remote-mcp", "message": "Aivi now works in ...", "url": "https://mcp.getaivi.app"}}
```

Which notice there is, and for which CLI versions, is Aivi's call: the
CLI prints what the API sends, made safe to print, and only leaves out an
answer with no `id` or message, or with a link that is not https.

`id` changes with every new notice; `url` may be `null`. An agent should
pass the message on to the person once. `AIVI_NO_NOTICE=1` turns notices
off (no check, no notice), and so do `DO_NOT_TRACK=1` and `CI` being set.

## Security

Pairing exchanges a 256-bit secret through the QR code only. Every
message between the laptop and the phone is encrypted and authenticated
with keys derived from it and from a fresh X25519 exchange on every
connection (AES-256-GCM, counters against replay). Other devices on the
network can neither read your drafts nor send any, and even someone who
later steals the pairing secret cannot decrypt a session they recorded. The commands on your laptop talk to
the preview server over a socket only your user can open, and both ends prove
they hold a key kept in the config directory, so neither talks to a
process that took the socket's or the Windows pipe's name. The config directory
must be yours and closed to others (`aivi` makes it 0700, and refuses a
directory owned by someone else or a symlink), and so must every
directory above it and above a `--png` folder: `aivi` refuses paths that
another user could rename or replace (a directory owned by someone else,
or writable by others without the sticky bit, or a symlink another user
owns, such as one planted in `/tmp`). Pictures are written to a
new file and renamed into place, so a planted symlink is replaced, never
written through. Group-writable directories are refused too, even
for your own group, since a group can have other members. What remains:
other processes running as you can change anything you can; Windows
paths are not checked.

If `aivi` refuses a directory, the error names it and how to fix it:
remove group and other write access (`chmod go-w <dir>`), or, for a
folder that really is shared, set the sticky bit (`chmod +t <dir>`), or
point `aivi` somewhere else (`AIVI_CONFIG_DIR` for the configuration,
another `--png` folder for pictures). Systems with `umask 002` create
group-writable folders by default; `umask 022` avoids that. The protocol is
implemented in `src/protocol.ts`, with test vectors in
`test/fixtures/spec/preview-vectors.json`.

## Programmatic interface

The package has one entry point besides the `aivi` binary:
`@getaivi/cli/staff`, what Aivi's staff CLI builds
its commands from (`runCommand`, the template lookup and API client, the
output and error helpers; `src/staff.ts` lists them). Anything else is
internal. `@getaivi/cli/node-check` is the Node version check the binary
runs first. In a checkout the entry runs the TypeScript sources; in the
package, `dist/` (with type declarations).
