# Contributing to Lattice

Thank you for your interest in Lattice.

## Prerequisites

- **Node.js**: `>=22.13 <24.2 || >=24.22 <25 || >=26.10` (see [README.md](README.md#install) for runtime notes)
- Install dependencies once:

```bash
npm ci
```

## Running Checks and Tests

`npm test` and `npm run ci` are **diff-scoped** by default via `scripts/ci-scope.mjs` (running only
the suites affected since merge-base). Keep `TMPDIR` outside any Git worktree (for example `/tmp`)
when running tests; tests that create temporary Git repositories fail if `TMPDIR` lies inside a parent
Git working tree.

```bash
npm run check                                   # syntax and control-character gate
npm run check:docs                              # documentation links and npm-pack Markdown closure
node --test test/<relevant-suite>.test.mjs      # focused unit/integration tests
npm run ci                                      # diff-scoped local CI gate
LATTICE_CI_FULL=1 npm run ci                    # full product gate across all suites
```

Pull requests run diff-scoped 3-OS CI on self-hosted runners (`product-full-ci.yml`), widening to the
full matrix when gate inputs or shared entry points change.

## Pull Request and Scope Principles

- Keep each PR focused on one standalone-complete fix or feature.
- Check [docs/00_product-contract.md](docs/00_product-contract.md) and [docs/architecture/](docs/architecture/) before changing public CLI flags, schemas, or module boundaries, and update the matching documentation in the same PR.
- Add or update focused tests under `test/` for any behavioral change.
- For security vulnerabilities, report privately via [SECURITY.md](SECURITY.md) instead of opening a public issue or PR.

## License

Lattice is licensed under the **[PolyForm Noncommercial License 1.0.0](LICENSE)** (the bundled
structure sensor in `sensor/` remains under the MIT License in [sensor/LICENSE](sensor/LICENSE)).
By submitting a contribution, you agree that your contribution is licensed under the same terms.
