// The daily notice check, as its own detached process (see notice.ts):
// started by a command, it outlives it, and nobody waits for it.
import { checkNotice } from "./notice.ts";

try {
  await checkNotice();
} catch {
  // Tried again tomorrow.
}
