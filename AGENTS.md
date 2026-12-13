# Repository Guidelines

## Project Structure & Module Organization

- `web/`: Vite, React, and strict TypeScript frontend. `src/model/` owns events, the pure reducer, and replay; `src/scene/` renders Three.js objects; `src/ui/` contains controls and the 2D schematic. Copy lives in `src/content/`, scenarios in `src/data/`, and served assets in `public/`.
- `telemetry/twin/`: Python 3.12 telemetry, ingestion, redaction, and publication code; tests in `telemetry/tests/`.
- `exporter/`: standard-library Python exporter, Kubernetes manifests, and `tests/`.
- `infra/`: Terraform for dashboard resources. `docs/` holds specifications; `Assets/` holds visual references.

## Build, Test, and Development Commands

Run commands from these directories:

| Directory | Command | Purpose |
| --- | --- | --- |
| `web/` | `pnpm install` | Install frontend dependencies. |
| `web/` | `pnpm dev` | Start Vite at `localhost:5173`. |
| `web/` | `pnpm typecheck` | Check strict TypeScript types. |
| `web/` | `pnpm test` | Run Vitest once. |
| `web/` | `pnpm build` | Typecheck and build production assets. |
| `telemetry/` or `exporter/` | `uv run --group dev pytest` | Run that package's Python tests. |

For offline telemetry, run `uv run --group dev python scripts/make_fixture.py ../web/public/dev-data` from `telemetry/`, then `pnpm dev --mode fixture` from `web/`.

## Coding Style & Naming Conventions

Use two-space indentation, double quotes, and semicolons in TypeScript; four-space indentation and snake_case functions in Python. Use PascalCase React components and camelCase TypeScript functions. No formatter or linter is configured. Keep the reducer pure and idempotent; synchronize event vocabulary in `web/src/model/events.ts` and `telemetry/twin/events.py`.

## Testing Guidelines

Place Vitest tests beside source as `*.test.ts`; Python tests belong in each package's `tests/test_*.py`. No numeric coverage threshold is configured. Cover changed behavior, especially replay invariants, signal timing, schema validation, and redaction. Use fixtures and fake clients for offline checks. Run affected suites and the frontend build before submitting frontend changes.

## Commit & Pull Request Guidelines

History favors descriptive subjects such as `Fix ticket collisions` or `Add guided tour`, without mandatory prefixes. Keep commits focused. PRs should explain behavior changes, reference issues or specs, list validation, and include screenshots for visual changes.

## Security & Configuration

Follow `CLAUDE.md`: the sibling platform repository is read-only; never run its scripts or read its secret files. Propose live platform changes to the owner first. Keep credentials, Terraform state, resource identifiers, job payloads/results, and write endpoints out of public assets. Set `VITE_TWIN_DATA_URL` only to the public telemetry base URL.
