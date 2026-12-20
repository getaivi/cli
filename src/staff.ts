// @getaivi/cli/staff: what Aivi's staff CLI (aivi-staff) builds its
// commands from, so they read templates, act for Aivi, print and refuse
// exactly as aivi's own commands do. It is the only entry point besides
// the `aivi` binary; anything not exported here is internal and may
// change in any release.
//
// A staff command runs inside `runCommand`, which reads --json and --as aivi
// and prints its errors; the helpers read that state.

// Running a command: its flags, output and errors.
export { setProgram } from "./args.ts";
export { CommandError, emit, isJson, notFound, onePositional, out, parse, runCommand, str, usage } from "./templates.ts";
// Templates and the API, as `aivi --as aivi` reaches them.
export { client, findTemplate, reader, viaOf } from "./templates.ts";
export type { ApiClient } from "./api.ts";
// Help and messages as aivi writes them.
export { EXIT_CODES, suggest } from "./commands.ts";
export { safe } from "./text.ts";
