// The Node.js this CLI needs, checked before the rest of it loads:
// an older Node gets a plain message and exit 3, not a stack trace. Plain
// JavaScript that any Node with ES modules can run.
//
// Node 26 runs the sources directly (type stripping), and its crypto has
// ML-KEM-768, which keeps the phone connection post-quantum.

export const NODE_MAJOR = 26;

/** True when `version` ("22.22.0", process.versions.node) is older than Node 26. */
export function tooOld(version) {
  const major = Number(/^(\d+)\./.exec(String(version))?.[1]);
  return !(major >= NODE_MAJOR);
}

/**
 * What to say on an older Node, for these arguments: `--json` gets the
 * CLI's error object (code `node_update_required`, exit 3).
 */
export function refusal(version, argv) {
  const message = `aivi needs Node.js ${NODE_MAJOR} or later, and this is Node.js ${version}: install Node.js ${NODE_MAJOR} from nodejs.org (or your package manager), then run the command again`;
  const output = argv.includes("--json")
    ? { stream: "stdout", text: JSON.stringify({ status: "error", error: { code: "node_update_required", message, node: String(version), required: `>=${NODE_MAJOR}` } }) }
    : { stream: "stderr", text: message };
  return { exitCode: 3, ...output };
}
