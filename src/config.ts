// Where the pairing lives: the secret and the port, kept so a paired phone
// reconnects after the server restarts. The directory must be private to
// the user (0700) and the file too (0600); both are checked, not assumed.
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { SECRET_BYTES, b64url, fromB64url, newSecret } from "./protocol.ts";
import { UnsafePathError, ensurePrivateDir, publish, readPrivateFile, writeFileAtomic } from "./files.ts";

/**
 * AIVI_CONFIG_DIR, else XDG_CONFIG_HOME/aivi, else on Windows
 * %APPDATA%\aivi (inside the user's profile, which Windows keeps private
 * to the user by default), else ~/.config/aivi.
 */
export function configDir(): string {
  if (process.env.AIVI_CONFIG_DIR) return process.env.AIVI_CONFIG_DIR;
  if (process.env.XDG_CONFIG_HOME) return join(process.env.XDG_CONFIG_HOME, "aivi");
  if (process.platform === "win32") return join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "aivi");
  return join(homedir(), ".config", "aivi");
}

/** The config directory cannot be created or opened: a sandbox, a read-only home. */
export class ConfigDirError extends UnsafePathError {
  readonly code = "config_dir";
}

const DENIED = new Set(["EPERM", "EACCES", "EROFS"]);

/**
 * ensurePrivateDir for the config directory, with a message that says
 * what to do when the system refuses it. There is no silent fallback:
 * the pairing secret and the API token live here, and a second location
 * would mean a second pairing.
 */
export function privateConfigDir(dir = configDir()): string {
  try {
    return ensurePrivateDir(dir);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (!code || !DENIED.has(code)) throw e;
    const which = process.env.AIVI_CONFIG_DIR ? `AIVI_CONFIG_DIR (${dir})` : `the aivi config directory ${dir}`;
    throw new ConfigDirError(
      `cannot create or open ${which}: ${code}, the system refused it. ` +
      "It holds the phone pairing and the API token. " +
      "If a sandbox blocks writes there, allow that directory, or set AIVI_CONFIG_DIR to a directory of your own that you can write, " +
      `for example AIVI_CONFIG_DIR=${join(tmpdir(), "aivi")} (a pairing kept in a temporary directory may not survive a restart).`,
    );
  }
}

/** Where `aivi serve` listens for the other commands, and the key both ends prove they hold. */
export interface ControlEndpoint { path: string; key: Buffer }

/**
 * The local control endpoint of a running `aivi serve`, inside a verified
 * private directory. Server and clients both call this, so both check the
 * directory before binding or connecting.
 */
export function controlPath(dir = configDir()): string {
  return controlEndpoint(dir).path;
}

/**
 * The control endpoint and its key. Every control connection is
 * authenticated both ways with the key (control.ts): on Windows that is
 * what keeps other users out, since named pipes share one namespace and
 * file permissions don't cover them; on macOS and Linux the socket's
 * private directory already does, and the key is a second lock.
 */
export function controlEndpoint(dir = configDir()): ControlEndpoint {
  const hash = createHash("sha256").update(dir).digest("hex").slice(0, 16);
  const real = privateConfigDir(dir);
  const key = controlKey(real);
  // The pipe name comes from the key too, so it can't be guessed ahead.
  if (process.platform === "win32") return { path: `\\\\.\\pipe\\aivi-preview-${pipeId(real)}`, key };
  const path = join(real, "preview.sock");
  if (path.length <= 100) return { path, key };
  // Unix socket paths are limited to about 104 bytes. Fall back to a
  // private per-user directory under the temporary directory.
  const runtime = ensurePrivateDir(join(tmpdir(), `aivi-${process.getuid?.() ?? "user"}`));
  return { path: join(runtime, `preview-${hash}.sock`), key };
}

/** This config directory's control key: 32 random bytes, made once (atomically, so racing starts agree), 0600. */
export function controlKey(real: string): Buffer {
  const path = join(real, "control-key");
  publish(path, randomBytes(32).toString("hex"));
  const text = readPrivateFile(path)?.toString("utf8").trim() ?? "";
  if (!/^[0-9a-f]{64}$/.test(text)) throw new UnsafePathError(`${path} is damaged; delete it (aivi makes a new one; restart \`aivi serve\`)`);
  return Buffer.from(text, "hex");
}

/** The id in this config directory's Windows pipe name: from the control key, never stored apart from it. */
export function pipeId(real: string): string {
  return createHash("sha256").update("aivi-control-pipe").update(controlKey(real)).digest("hex").slice(0, 32);
}

/**
 * The phone that last connected with this pairing, as it named itself in
 * `ready`: how `aivi pair` knows a phone is paired while none is connected.
 * A new pairing has none.
 */
export interface PairedPhone { name?: string; model?: string }

export interface PairingConfig { secret: Buffer; port?: number; phone?: PairedPhone }

/** The most characters kept of a phone's name or model. */
const MAX_PHONE_FIELD = 64;

function phoneField(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = [...value.trim()].slice(0, MAX_PHONE_FIELD).join("");
  return text || undefined;
}

/** `name` and `model` from what a phone said (or what the file holds), when it said either. */
export function pairedPhone(device: unknown): PairedPhone | undefined {
  const d = device && typeof device === "object" ? (device as Record<string, unknown>) : {};
  const name = phoneField(d.name);
  const model = phoneField(d.model);
  return name || model ? { ...(name ? { name } : {}), ...(model ? { model } : {}) } : undefined;
}

/** The saved pairing; undefined when there is none. Throws when the file is unsafe. */
export function loadPairing(dir = configDir()): PairingConfig | undefined {
  const real = privateConfigDir(dir);
  const raw = readPrivateFile(join(real, "preview.json"));
  if (!raw) return undefined;
  let data: { secret?: string; port?: number; phone?: unknown };
  try { data = JSON.parse(raw.toString("utf8")); } catch { return undefined; }
  const secret = fromB64url(data?.secret, SECRET_BYTES);
  if (!secret) return undefined;
  const port = Number.isInteger(data.port) && data.port! > 0 && data.port! < 65536 ? data.port : undefined;
  const phone = pairedPhone(data.phone);
  return { secret, port, ...(phone ? { phone } : {}) };
}

export function savePairing(config: PairingConfig, dir = configDir()): void {
  const real = privateConfigDir(dir);
  writeFileAtomic(join(real, "preview.json"), JSON.stringify({ version: 1, secret: b64url(config.secret), port: config.port, ...(config.phone ? { phone: config.phone } : {}) }, null, 2) + "\n", 0o600);
}

/**
 * Records the phone that connected with the pairing `secret` (once per
 * name and model, not every reconnect). Nothing when the saved pairing is
 * another one now. Never throws: this is only for `aivi pair` to say.
 */
export function rememberPhone(secret: Buffer, device: unknown, dir = configDir()): void {
  const phone = pairedPhone(device);
  if (!phone) return;
  try {
    const saved = loadPairing(dir);
    if (!saved || !saved.secret.equals(secret)) return;
    if (saved.phone?.name === phone.name && saved.phone?.model === phone.model) return;
    savePairing({ ...saved, phone }, dir);
  } catch { /* the pairing works without it */ }
}

/** The saved pairing, or a new one when there is none or `fresh` is set. */
export function pairing(fresh: boolean, dir = configDir()): PairingConfig & { created: boolean } {
  const saved = loadPairing(dir);
  if (saved && !fresh) return { ...saved, created: false };
  const created = { secret: newSecret(), port: saved?.port };
  savePairing(created, dir);
  return { ...created, created: true };
}
