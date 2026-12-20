// Advertises the preview server over Bonjour so a paired phone can find the
// laptop again after its address changes. Uses the system tools (dns-sd on
// macOS, avahi-publish-service on Linux); when neither exists, the pairing
// URL still works and this does nothing.
import { spawn, type ChildProcess } from "node:child_process";
import { BONJOUR_TYPE } from "./protocol.ts";

export interface Advertisement { stop(): void }

export function advertise(name: string, port: number, txt: Record<string, string>): Advertisement {
  const records = Object.entries(txt).map(([k, v]) => `${k}=${v}`);
  const instance = `Aivi preview on ${name}`.slice(0, 63);
  const command: [string, string[]] = process.platform === "darwin"
    ? ["dns-sd", ["-R", instance, BONJOUR_TYPE, "local", String(port), ...records]]
    : ["avahi-publish-service", [instance, BONJOUR_TYPE, String(port), ...records]];
  let child: ChildProcess | undefined;
  try {
    child = spawn(command[0], command[1], { stdio: "ignore" });
    child.on("error", () => { child = undefined; });
    child.unref();
  } catch {
    child = undefined;
  }
  // dns-sd outlives its parent unless killed, so kill it on the way out too.
  const stop = () => { child?.kill(); child = undefined; };
  process.once("exit", stop);
  return { stop: () => { process.off("exit", stop); stop(); } };
}
