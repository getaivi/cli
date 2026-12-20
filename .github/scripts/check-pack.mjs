// Fails when the package would ship something unexpected: a file outside
// the allowed folders, or any runtime dependency (the CLI has none).
// Usage: node .github/scripts/check-pack.mjs   (runs `npm pack --dry-run`)
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const ALLOWED = [/^bin\//, /^dist\//, /^lib\//, /^skill\//, /^guide\.md$/, /^README\.md$/, /^LICENSE(\.md)?$/, /^package\.json$/];
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const [pack] = JSON.parse(execFileSync(npm, ["pack", "--dry-run", "--json", "--ignore-scripts"], { encoding: "utf8", shell: process.platform === "win32" }));
const files = pack.files.map((f) => f.path.replaceAll("\\", "/"));
let failed = false;
for (const path of files) {
  if (!ALLOWED.some((re) => re.test(path))) {
    console.error(`unexpected file in the package: ${path}`);
    failed = true;
  }
}
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
for (const field of ["dependencies", "optionalDependencies", "peerDependencies", "bundleDependencies", "bundledDependencies"]) {
  if (pkg[field] && Object.keys(pkg[field]).length > 0) {
    console.error(`package.json has ${field}: the CLI has no runtime dependencies`);
    failed = true;
  }
}
console.log(`${pack.filename}: ${files.length} files`);
for (const path of files) console.log(`  ${path}`);
if (failed) process.exit(1);
