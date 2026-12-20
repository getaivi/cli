#!/usr/bin/env node
// In a checkout, Node 26 and later run the TypeScript sources directly
// (type stripping). The package ships them as JavaScript in dist/ instead
// (`npm pack` builds it, without src/): Node strips types only outside
// node_modules, where `npm install` and `npx` put aivi. The version is
// checked first, so an older Node gets a message to update.
import { existsSync } from "node:fs";
import { refusal, tooOld } from "./node-check.js";

if (tooOld(process.versions.node)) {
  const r = refusal(process.versions.node, process.argv.slice(2));
  process[r.stream].write(r.text + "\n");
  process.exitCode = r.exitCode;
} else {
  const source = new URL("../src/cli.ts", import.meta.url);
  const { main } = await import(existsSync(source) ? source.href : new URL("../dist/cli.js", import.meta.url).href);
  process.exitCode = await main(process.argv.slice(2));
}
