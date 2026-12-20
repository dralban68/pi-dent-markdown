# pi-dent-markdown

The `Markdown` tool of pi-dent, as a library: pi-dent consumes `makeMarkdownTool` and
`markdownRuntime`; `extension.ts` registers the tool standalone (specs/markdown-tool.md).

This repository follows the dev repo standard.

## Read first

| Document                 | Holds, and when to read it                                                |
| ------------------------ | ------------------------------------------------------------------------- |
| `specs/markdown-tool.md` | the tool's behaviour — read before any change to `lib/` or `test/`        |
| `docs/markdown.md`       | parser choice and the micromark pin (non-normative) — read before bumping |

## Commands

```sh
pnpm check        # the done-set: typecheck, lint, fmt:check, test
pnpm test
pnpm typecheck
pnpm lint
pnpm fmt          # rewrites files, Markdown included
pnpm fmt:check
```

## Rules

- No host imports: everything host-specific is a parameter of `markdownRuntime`. Identifiers are
  pi-dent's own (`pi-dent.conf`, `~/.pi/pi-dent/`, `PI_DENT_*`).
- pi-dent-agent consumes this package from npm at an exact version: release a change (Releasing),
  then bump the version in pi-dent-agent and run its `pnpm check`.
- On every new release, notify sibling repositories that depend on this package (e.g.,
  `pi-dent-agent`)—via `Fleet` when a session is running there—with the new version so they can
  bump and run their `pnpm check`.
- Published to npm, so package.json is not private: the one accepted dev audit finding.

## Releasing

- npm is published only by pushing to `main`: `.github/workflows/publish.yml` runs `pnpm check`,
  then publishes with provenance through npm trusted publishing (OIDC; no npm token). Never run
  `npm publish` or `pnpm publish` by hand, and never bump `package.json`'s version in a commit.
- When the `package.json` version is already on npm, the workflow bumps the patch version,
  publishes, and pushes a `release: pi-dent-markdown@<version>` commit to `main`: `git pull`
  before the next commit.
- Watch it in one background `Bash` task: `gh run watch <run-id> --exit-status`, then
  `npm view pi-dent-markdown version --prefer-online` every 30 s for up to 20 minutes (npm lags
  the run), then `git pull --rebase` and report the version. A test that times out only on CI:
  `gh run rerun <run-id>` once before treating it as real.
- Never pass `NODE_AUTH_TOKEN` to the publish step: npm holds token publishes for owner approval.
