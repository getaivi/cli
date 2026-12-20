// Watches files by watching their folders. Editors and agents often save by
// writing a new file and renaming it over the old one; a watch on the old
// file (its inode) never fires again, a watch on the folder does.
import { watch, type FSWatcher } from "node:fs";
import { basename, dirname, resolve } from "node:path";

export interface Watch { close(): void }

// Windows file names are case-insensitive, and its folder watch reports the
// name as it is on disk, which may differ in case from the one given.
const key = (name: string) => (process.platform === "win32" ? name.toLowerCase() : name);

/** Calls `onChange` once per burst of changes to any of `files`, `debounceMs` after the last one. */
export function watchFiles(files: string[], onChange: () => void, debounceMs = 100): Watch {
  const byDir = new Map<string, Set<string>>();
  for (const f of files.map((p) => resolve(p))) {
    const names = byDir.get(dirname(f)) ?? new Set<string>();
    names.add(key(basename(f)));
    byDir.set(dirname(f), names);
  }
  let timer: NodeJS.Timeout | undefined;
  const fire = () => { clearTimeout(timer); timer = setTimeout(onChange, debounceMs); };
  const watchers: FSWatcher[] = [];
  const close = () => { clearTimeout(timer); watchers.forEach((w) => w.close()); };
  try {
    for (const [dir, names] of byDir) {
      // A null filename (some platforms) could be any file, so it counts.
      const w = watch(dir, (_event, name) => { if (name === null || names.has(key(name.toString()))) fire(); });
      w.on("error", () => {}); // e.g. the folder was deleted; the preview keeps running
      watchers.push(w);
    }
  } catch (e) {
    close(); // a later folder failed: do not leak the watchers already made
    throw e;
  }
  return { close };
}
