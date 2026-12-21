# Data flow: npm release publication after CI

Owner: product release (`.github/workflows/publish.yml`), no source module. Canonical ownership in
[function-map](function-map.md) (row "Release publication"); the gate it relies on is the
[CI contract](../ci-contract.md). Publication is triggered **explicitly via `workflow_dispatch` on `main` only**
(never automatically on every `main` push), so version bumps landed on `main` during multi-stage audits cannot
publish prematurely before `attested_sha` is locked. Publication re-runs no suite: the tree published is the tree
the `CI` workflow already tested on the push to `main`.

## Functions and ownership

| Step | Input / read | Output / decision | Failure / recovery |
|---|---|---|---|
| Trigger guard (`workflow_dispatch` on `main`) | `github.event_name == 'workflow_dispatch'` and `github.ref == 'refs/heads/main'` | Runs only when a maintainer explicitly dispatches on `main`. PRs and ordinary `main` pushes never start the privileged job | Nothing runs until a maintainer dispatches after `CI` succeeds and audit acceptance locks `attested_sha` |
| Dispatch CI check | `GITHUB_SHA` (= main tip at dispatch), Actions API: `CI` runs with `head_sha`, `event=push`, `branch=main`, `status=success` | Continue when at least one exists | Job fails with the reason; dispatch again after `CI` succeeds on that commit |
| Checkout | `GITHUB_SHA` | Detached HEAD at the commit `CI` tested; `fetch-depth: 0` gives `origin/main` for `verify:release-commit`; no credentials persisted | Checkout failure fails the job |
| Decide | `package.json` name and version; registry `versions` and `dist-tags.latest` (`npm view`); GitHub release `v<version>` (`gh release view`); `HEAD`, `GITHUB_SHA` | Emits separate `npm_publish` and `github_release` flags. `npm_publish=true` only when `HEAD == GITHUB_SHA`, version is not on registry, and version > `latest`. `github_release=true` when `HEAD == GITHUB_SHA` and either `npm_publish=true` or (`version == latest` and `gh release view v<version>` does not exist yet), so re-dispatch after partial failure creates the missing tag/Release idempotently. A non-`x.y.z` version or unreachable registry fails the job | Registry or format failure: re-run the dispatch |
| Install, sensor build, packed smoke | `npm ci`, `npm --prefix sensor ci && build`, `npm pack`, install-only `lattice-dashboard --help` | Runs when `npm_publish=true`; explicit sensor build ensures `sensor/dist` is in the tarball | Failure ends the job before publish |
| Publish + Tag/Release | OIDC `id-token`, `npm publish --access public` (`prepublishOnly` = `verify:release-commit`, `prepack` = sensor build) when `npm_publish=true`; then `gh release create v<version> --target <HEAD> --title v<version> --notes-file` extracted line-by-line from the matching `## <version> —` section of `CHANGELOG.md` when `github_release=true` (`contents: write` scoped to this job) | Version on the npm registry with provenance, plus matching GitHub tag `v<version>` and GitHub Release | `verify:release-commit` rejects an unlanded or dirty tree; missing or empty `## <version> —` section in `CHANGELOG.md` fails the step with an explicit error (no silent fallback to generic notes); if `npm publish` succeeds and `gh release create` fails, fixing `CHANGELOG.md` or re-dispatching skips npm publish and creates the missing tag/Release |

## Cases

| Case | Result |
|---|---|
| Ordinary `main` push (including version bump during audit) | workflow does not run; npm stays on prior `latest` |
| Dispatch on `main` with green `CI` push run, version newer than `latest` | publishes to npm and creates tag `v<version>` + GitHub Release |
| Dispatch on `main` where version equals `latest` or is already on registry | `skipped`, green |
| Dispatch on non-`main` ref | job not started |
| Dispatch without a green `CI` push run on `main` tip | fails with the reason, nothing published |

`CI` on `main` may end green through the covered-by-PR-run skip (`scripts/ci-main-coverage.mjs`, tested merge tree
equals this tree); that still satisfies tree equality and is not treated as untested.

## State and self-exit (guards rule)

```
ordinary main push ---------------------------> not started (prevents premature mid-audit publish)
dispatch, CI not green on tip --CI succeeds---> dispatch again --> decide
no publish needed ----------------------------> skipped (green); next release dispatch decides
registry unreachable / odd version -----------> failed --re-dispatch--> decide
publish rejected -----------------------------> failed --re-dispatch--> published + GitHub Release
```

Guards name what they protect: premature/unverified release during multi-stage audits (`workflow_dispatch`-only
trigger), privileged job on non-`main` ref (ref guard), `latest` moving back and overwriting a version (decide),
provenance naming a different commit (`HEAD == GITHUB_SHA`), and an unlanded or dirty payload
(`verify:release-commit`). Every refusal has a transition out above.
