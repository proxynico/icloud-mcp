# icloud-mcp

An [Executor 2](https://executor.sh) app for **iCloud Calendar (CalDAV)** and **iCloud Contacts (CardDAV)** over HTTPS.

No macOS Calendar/Contacts permission prompts, no local AppleScript helpers, and no Raycast subscription needed — connect one Apple app-specific password once in Executor, and every agent across your machines can read and manage your iCloud calendars and contacts.

## Tools

### Calendar (`tools.icloud.calendar`)
- `listCalendars` — list iCloud calendars (ID, name, color, description), filtering out Reminders (`VTODO`) and scheduling inboxes
- `getEvents` — fetch events in a `from`..`to` date or ISO-8601 range with recurring events expanded by iCloud, optional calendar and text filters
- `getEvent` — fetch a single event by calendar ID/name and UID
- `createEvent` *(requires approval)* — create timed or all-day events
- `updateEvent` *(requires approval)* — patch selected fields while preserving untouched properties and alarms, with `If-Match` ETag safety
- `deleteEvent` *(requires approval)* — delete an event by UID

### Contacts (`tools.icloud.contacts`)
- `list` — list or search contacts across name, organization, phone (any formatting), email, and address, with name matches ranked first
- `get` — fetch full contact details by UID
- `create` *(requires approval)* — create a vCard 3.0 contact
- `update` *(requires approval)* — patch selected fields while preserving untouched properties (including `PHOTO` and addresses)
- `delete` *(requires approval)* — delete a contact by UID

## Security
- Credentials use Executor secret handles restricted to `caldav.icloud.com`, `contacts.icloud.com`, and `*.icloud.com` over HTTPS only.
- Cross-host redirects (such as Apple shard redirects to `pXX-caldav.icloud.com`) are verified to stay on `https://*.icloud.com` before attaching credentials.
- Every write and delete tool requires explicit approval (`approval: always()`).

## Deploy to Executor 2

1. Generate an Apple app-specific password at [account.apple.com](https://account.apple.com) -> **Sign-In and Security** -> **App-Specific Passwords**.
2. Clone and deploy to your Executor 2 server:

```bash
git clone https://github.com/proxynico/icloud-mcp.git
cd icloud-mcp
executor apps create --name "iCloud" --files .
executor apps deploy --app <app-id> --files .
```

To deploy updates later:

```bash
executor apps deploy --app <app-id> --files .
```

3. Connect your Apple ID and app-specific password in Executor’s dashboard for the `icloud` app.

## Development

```bash
bun install
bun run check
```

## License

MIT
