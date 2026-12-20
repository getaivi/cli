// @getaivi/cli/staff, the entry point of Aivi's staff CLI: lib/staff.js
// (what the package exports) hands on exactly what src/staff.ts exports.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as source from "../src/staff.ts";
// @ts-expect-error: plain JavaScript, typed through src/staff.ts.
import * as entry from "../lib/staff.js";

test("the staff entry point exports what src/staff.ts exports, the same objects", () => {
  assert.deepEqual(Object.keys(entry).sort(), Object.keys(source).sort());
  for (const [name, value] of Object.entries(source)) assert.equal((entry as Record<string, unknown>)[name], value, name);
});

test("package.json exports only the staff entry, the Node check and itself", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { exports: Record<string, unknown>; files: string[] };
  assert.deepEqual(Object.keys(pkg.exports), ["./staff", "./node-check", "./package.json"]);
  assert.ok(pkg.files.includes("lib"));
});
