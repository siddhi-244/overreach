## What this changes

<!-- One or two sentences. Link the issue if there is one: "Fixes #123". -->

## How it was tested

<!-- Commands you ran, fixtures you added. -->

## Checklist

- [ ] `pnpm lint && pnpm typecheck && pnpm test` pass
- [ ] New or changed rules have a positive and a negative fixture (see [CONTRIBUTING.md](../CONTRIBUTING.md))
- [ ] Docs updated (`docs/rules.md`, README tables) if behaviour changed
- [ ] `pnpm build:plugin` run and bundles committed, if the hook, guard or anything they import changed
- [ ] No unredacted traces, keys or private data in fixtures
