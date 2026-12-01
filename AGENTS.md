# Repository Guidelines

## Project Structure & Module Organization

`src/game/` contains the simulation engine, line and station data, scenarios, event rules, constants, and shared types. Keep game rules there; `src/components/` contains the React screens and controls. `src/App.tsx` and `src/main.tsx` wire up the app, while `src/index.css` holds global styles. `scripts/sim.ts` is the headless simulation smoke test. Vite writes build output to `dist/`; do not edit generated files there.

## Build, Test, and Development Commands

Use Node 24 and the pinned pnpm version (`pnpm@10.32.1`).

- `pnpm install`: install dependencies from `pnpm-lock.yaml`.
- `pnpm dev`: start the Vite development server. Check the UI at a mobile viewport around 390 px.
- `pnpm typecheck`: run strict TypeScript checks without emitting files.
- `pnpm sim`: simulate a full operating day on all 19 lines and check core engine invariants.
- `pnpm build`: create the production bundle in `dist/`.
- `pnpm preview`: serve the production bundle locally for a final UI check.

## Coding Style & Naming Conventions

Follow the existing TypeScript style: two-space indentation, single quotes, and no semicolons. Use `PascalCase` for React component files and component names (for example, `EventModal.tsx`), `camelCase` for functions and variables, and descriptive names for game actions and state fields. Keep type definitions in `src/game/types.ts` and use `import type` for type-only imports. There is no configured formatter or linter; `pnpm typecheck` is the required static check.

## Testing Guidelines

There is no unit-test framework or coverage target yet. Before submitting engine, scenario, event, or line-data changes, run `pnpm sim`, `pnpm typecheck`, and `pnpm build`. Extend `scripts/sim.ts` with checks for new simulation invariants. For UI changes, inspect a mobile viewport and include a screenshot in the pull request.

## Commit & Pull Request Guidelines

This checkout has no Git history to establish a commit convention. Use a short, imperative subject that names the change, such as `Fix loop-line train spacing`. Pull requests should explain the behavior changed, list the checks run, link a relevant issue when one exists, and include before/after screenshots for visible UI changes. Treat station spacing in `src/game/data.ts` as simulated values, not real track distances.
