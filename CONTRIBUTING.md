# Contributing to Lattice

Thank you for your interest in Lattice.

## Prerequisites

- **Node.js**: `>=22.13 <24.2 || >=24.22 <25 || >=26.10` (see [README.md](README.md#install) for runtime notes)
- Install dependencies once:

```bash
npm ci
```

## Running Checks and Tests

Run targeted checks for the files you change:

```bash
npm run check                                   # syntax and control-character gate
npm run check:docs                              # documentation links and npm-pack Markdown closure
node --test test/<relevant-suite>.test.mjs      # focused unit/integration tests
```

Pull requests run the full 3-OS CI matrix on GitHub Actions. To run the full product gate locally:

```bash
npm run ci
```

## Pull Request and Scope Principles

- Keep each PR focused on one standalone-complete fix or feature.
- Check [docs/00_product-contract.md](docs/00_product-contract.md) and [docs/architecture/](docs/architecture/) before changing public CLI flags, schemas, or module boundaries, and update the matching documentation in the same PR.
- Add or update focused tests under `test/` for any behavioral change.
- For security vulnerabilities, report privately via [SECURITY.md](SECURITY.md) instead of opening a public issue or PR.

## License

Lattice is licensed under the **[PolyForm Noncommercial License 1.0.0](LICENSE)** (the bundled
structure sensor in `sensor/` remains under the MIT License in [sensor/LICENSE](sensor/LICENSE)).
By submitting a contribution, you agree that your contribution is licensed under the same terms.
