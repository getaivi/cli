// The entry point of `@getaivi/cli/staff` (src/staff.ts says what it is).
// As bin/aivi.js does: the TypeScript sources in a checkout (Node 26 strips
// their types), the JavaScript in dist/ in a package, which has no src/.
import { existsSync } from "node:fs";

const source = new URL("../src/staff.ts", import.meta.url);
const staff = await import(existsSync(source) ? source.href : new URL("../dist/staff.js", import.meta.url).href);

export const {
  setProgram, CommandError, emit, isJson, notFound, onePositional, out, parse, runCommand, str, usage,
  client, findTemplate, reader, viaOf, EXIT_CODES, suggest, safe,
} = staff;
