# Contributing

## Develop

Node.js 26 or later; there are no runtime dependencies.

```sh
npm ci               # dev tools only: TypeScript and Node types
npm run typecheck
npm test             # node:test, including a fake phone end to end
npm run vectors      # rewrite the protocol test vectors after a deliberate change
node bin/aivi.js     # run the CLI from the checkout (or `npm link` for `aivi`)
```

Node runs the TypeScript sources directly in a checkout. It does not strip
types inside `node_modules`, so `npm pack` also compiles `src/` to
JavaScript in `dist/` (`npm run build` does it by hand), and the package
ships that instead of `src/`: `bin/aivi.js` runs `src/` when it is there,
else `dist/`. CI runs the tests on Linux, macOS and Windows, packs the CLI,
installs the `.tgz` in an empty folder, and runs `aivi --help`, `aivi
guide` and `aivi docs hstack` from it (against the test fixtures served by
`test/fake-docs.ts`).

`aivi docs` fetches the template language reference from
docs.getaivi.app. Until custom templates launch the topics are not there
yet: point it at a copy of the docs site that has them with
`AIVI_DOCS_URL=<url> aivi docs`.

## Shared test fixtures

`test/fixtures/spec/` holds test data shared with the Aivi app and server:
examples of the template API's messages (`wire/`), the validation offset
vectors, the default values vectors and the preview protocol's test
vectors. Aivi checks that its own copies match these, so don't edit them
on their own. After `npm run vectors`, the new `preview-vectors.json` has
to reach Aivi's copy too.

## Pull requests and releases

Pull request titles follow Conventional Commits (`type(scope): subject`,
for example `fix(docs): ...`); pull requests are squash-merged with the
title as the commit subject. The Release workflow (run by hand) computes
the next version and the release notes from those subjects with
git-cliff (`cliff.toml`); `chore`, `ci`, `build`, `test` and `style` never
appear in the notes. It tests and packs once, publishes that tarball to
npm with trusted publishing (staged: approved on npmjs.com), and attaches
it with its SHA-256 to the GitHub release; `release.yaml` lists what must
be set up first.

The package is marked private and unlicensed until it is published.
