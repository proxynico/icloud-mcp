# icloud-mcp

Executor 2 TypeScript app for iCloud Calendar (CalDAV) and Contacts (CardDAV). Zero runtime dependencies beyond Executor's pinned `apps` package.

## Commands

- Package manager: `bun`
- Gate before push: `bun run check` (`bunx tsc --noEmit` + `bun test --bail --coverage`)
- Deploy to Mac mini Executor: `executor apps deploy --app <app-id> --files .`

## Rules

| Rule | Enforced by |
| --- | --- |
| Strict TypeScript (`strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`) | `bun run typecheck` |
| Line coverage >= 90%, function coverage >= 90% | `bunfig.toml` + `bun run test` |
| Credentials restricted to `https://*.icloud.com` only | `defineProvider` `hosts` + `isAllowedIcloudHost` test |
| All write/delete mutations require approval | `approval: always()` in `index.ts` |
| No duplicated code | `nicoslop` |
