// A docs site for the tests: serves a folder as the docs site serves its
// topics (custom-templates/topics/), with ETags and 304s, and counts the
// requests. test/fixtures/docs/ holds some of the real files, as the docs
// site's build writes them;
// index.json lists every topic, so a topic without its file is a 404.
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

export const FIXTURE_DOCS = fileURLToPath(new URL("./fixtures/docs/", import.meta.url));

export class FakeDocs {
  readonly requests: { path: string; ifNoneMatch?: string; status: number }[] = [];
  /** Every request answered with this status instead (a site that is down). */
  failWith?: number;
  private server?: Server;
  url = "";

  readonly root: string;

  constructor(root = FIXTURE_DOCS) { this.root = root; }

  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      const path = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
      const ifNoneMatch = req.headers["if-none-match"];
      const answer = (status: number, body = "", headers: Record<string, string> = {}) => {
        this.requests.push({ path, ...(ifNoneMatch ? { ifNoneMatch } : {}), status });
        res.writeHead(status, headers).end(body);
      };
      if (this.failWith) return answer(this.failWith, "down");
      const file = normalize(join(this.root, path));
      if (!file.startsWith(normalize(this.root))) return answer(404, "not found");
      let body: Buffer;
      try { body = readFileSync(file); } catch { return answer(404, "<html>not found</html>", { "content-type": "text/html" }); }
      const etag = `"${createHash("sha256").update(body).digest("hex").slice(0, 16)}"`;
      if (ifNoneMatch === etag) return answer(304, "", { etag });
      answer(200, body.toString("utf8"), { etag, "content-type": path.endsWith(".json") ? "application/json" : "text/markdown; charset=utf-8" });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    const address = this.server.address() as { port: number };
    this.url = `http://127.0.0.1:${address.port}`;
    return this.url;
  }

  /** Lets the process end while the server is up (test/setup.ts). */
  unref(): void { this.server?.unref(); }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server ? this.server.close(() => resolve()) : resolve());
  }
}

// `node test/fake-docs.ts`: serves the fixtures and prints the URL (CI's packed-package check).
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const docs = new FakeDocs();
  console.log(await docs.start());
}
