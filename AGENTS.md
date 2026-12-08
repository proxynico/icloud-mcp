# icloud-mcp

Executor 2 app for iCloud Calendar, Contacts, and read-only Mail and Notes. The Mail service in `bridge/` uses Python’s standard library.

## Commands

- Package manager: `bun`
- Gate before push: `bun run check` (TypeScript, Bun tests with coverage, and the Python mail test)
- Deploy the `bridge/` directory to the Vercel project `icloud-mail-search`. The README names the three production secrets.
- For Notes, install the helper on the signed-in Mac with `python3 notes/install-mac.py`. Deploy to Executor Cloud with `notes/deploy-cloud.sh <app-id> <notes-host:port>` so the Notes token stays bound to the installed helper.

## Rules

| Rule | Enforced by |
| --- | --- |
| Strict TypeScript (`strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`) | `bun run typecheck` |
| Line coverage >= 90%, function coverage >= 90% | `bunfig.toml` + `bun run test` |
| Calendar and Contacts credentials restricted to `https://*.icloud.com` only | `defineProvider` `hosts` + `isAllowedIcloudHost` test |
| Mail service token restricted to the configured HTTPS host, folders opened read-only | `src/service.ts` and `tests/mail_bridge.py` |
| Notes reads limited to unlocked notes in the configured iCloud account | `notes/reader.js` and `tests/notes.test.ts` |
| All write/delete mutations require approval | `approval: always()` in `index.ts` |
| No duplicated code | `nicoslop` |
