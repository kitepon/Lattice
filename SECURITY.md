# Security Policy

## Supported Versions

Security fixes are applied to the latest published `@quolu/lattice` release on the `main` branch.

| Version | Supported |
| --- | --- |
| Latest published release (`main`) | Yes |
| Older releases | No |

## Reporting a Vulnerability

Please report suspected security vulnerabilities privately by email to
**[contact@kitepon.dev](mailto:contact@kitepon.dev)**.
Do not open a public GitHub issue for undisclosed security vulnerabilities.

Include:

- The affected `@quolu/lattice` version (`lattice --version`) or commit SHA
- Minimal reproduction steps or proof of concept
- Expected impact and affected surface

## Scope and Response

In scope for this repository:

- Lattice CLI (`bin/lattice.mjs`), runtime adapters (`bin/lattice-scripted-adapter.mjs`, `bin/lattice-work-order-adapter.mjs`), and store/plan/runtime modules (`src/`)
- Bundled `lattice-code-graph` sensor (`sensor/`)
- `stdio` MCP server (`bin/lattice-mcp.mjs`)
- Loopback dashboard (`127.0.0.1`) and optional bridge/hub surfaces

Reports are acknowledged and triaged on a best-effort basis. Confirmed fixes are landed on `main`,
published as a new `@quolu/lattice` release, and recorded in [CHANGELOG.md](CHANGELOG.md).
