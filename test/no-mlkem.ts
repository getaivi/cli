// Preloaded with --import: plays a Node linked against an OpenSSL older
// than 3.5, whose crypto has the ML-KEM functions but can't make the keys.
import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";

const real = crypto.generateKeyPairSync;
crypto.generateKeyPairSync = ((type: string, ...rest: unknown[]) => {
  if (type === "ml-kem-768") throw new Error("Unsupported key type");
  return (real as (...args: unknown[]) => unknown)(type, ...rest);
}) as typeof crypto.generateKeyPairSync;
syncBuiltinESMExports();
