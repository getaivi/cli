// Loaded before every test file (`npm test`). The CLIs the tests run never
// rewrite an aivi skill in the real home or project folder (skill.ts,
// syncSkills), and never check for a notice (notice.ts), so no test reaches
// Aivi's API or sees a request it did not make. The tests of each turn it
// back on for their own folders.
process.env.AIVI_NO_SKILL_SYNC = "1";
process.env.AIVI_NO_NOTICE = "1";
// Nor do they reach the docs site: `aivi docs` and setup's test render read
// the fixture docs from a local server (fake-docs.ts), unless a test points
// AIVI_DOCS_URL elsewhere.
import { FakeDocs } from "./fake-docs.ts";
const docs = new FakeDocs();
process.env.AIVI_DOCS_URL = await docs.start();
docs.unref();
