# icloud-mcp

Executor 2 app for iCloud Calendar, Contacts and read-only Mail. The Mail service in `bridge/` uses Python’s standard library.

## Commands

- Package manager: `bun`
- Gate before push: `bun run check` (TypeScript, Bun tests with coverage, and the Python mail test)
- Deploy the `bridge/` directory to the Vercel project `icloud-mail-search`. The README names the three production secrets.
- Deploy to Executor Cloud: `executor apps deploy --app <app-id> --files .`

## Rules

| Rule | Enforced by |
| --- | --- |
| Strict TypeScript (`strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`) | `bun run typecheck` |
| Line coverage >= 90%, function coverage >= 90% | `bunfig.toml` + `bun run test` |
| Calendar and Contacts credentials restricted to `https://*.icloud.com` only | `defineProvider` `hosts` + `isAllowedIcloudHost` test |
| Mail service token restricted to the configured HTTPS host, folders opened read-only | `src/mail.ts` and `tests/mail_bridge.py` |
| All write/delete mutations require approval | `approval: always()` in `index.ts` |
| No duplicated code | `nicoslop` |
