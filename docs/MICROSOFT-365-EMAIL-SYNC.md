# Microsoft 365 email sync (AD → Entra ID → Graph)

## Problem

Active Directory stores an internal address such as:

```
john@metschool.local
```

Microsoft 365 / Entra ID stores the real mailbox, often on a different public
domain and sometimes with a different prefix:

```
john.doe@metropolitanschool.edu.eg
```

The application used the AD address, so notifications were addressed to (or
sent from) an address Microsoft 365 does not own, e.g.
`support@metschool.local`. Graph cannot send from an on-prem `.local` mailbox.

## What the backend now does

1. **Login-time identity sync** (`src/services/auth.service.ts` +
   `src/services/graph.service.ts`):
   - Resolves the matching Entra ID user, in this order:
     1. `MICROSOFT_USER_ALIASES` override (e.g. `mabdelnasser=mnasser`).
     2. `<sAMAccountName>@<public domain>` (`MICROSOFT_MAIL_DOMAIN` or the
        sender's domain), matched against `userPrincipalName` and `mail`.
     3. The user's AD email/UPN, when it is already a public address.
     4. Hybrid tenants only: `onPremisesImmutableId` (base64 `objectGUID`),
        `onPremisesSamAccountName`, `onPremisesUserPrincipalName`.
   - Uses the Graph `mail` / primary proxy address / UPN as the user's email.
   - Persists it to both the Ticketing `User.email` and Maintenance `users.email`.
   - If Graph is unavailable, login still succeeds and the AD address is kept.
2. **Sender validation** (`src/services/graph.service.ts`):
   - `MICROSOFT_SENDER_EMAIL` must be a real Microsoft 365 mailbox.
   - A `.local` sender logs a clear warning and Graph returns a 404 with an
     actionable message.
3. **Fallback domain** (`src/services/ad.service.ts`):
   - If Graph cannot resolve a user, the fallback address uses
     `MICROSOFT_MAIL_DOMAIN` (or the sender's domain), never `AD_DOMAIN`.

## Required configuration

```dotenv
MICROSOFT_TENANT_ID=<tenant guid>
MICROSOFT_CLIENT_ID=<app registration client id>
MICROSOFT_CLIENT_SECRET=<secret>

# Must be a real Microsoft 365 mailbox (public domain), not @metschool.local
MICROSOFT_SENDER_EMAIL=maintenance@metropolitanschool.edu.eg
MICROSOFT_MAIL_DOMAIN=metropolitanschool.edu.eg
MICROSOFT_SYNC_USER_EMAIL=true

# Exceptions where the mailbox prefix differs from the AD username.
MICROSOFT_USER_ALIASES=mabdelnasser=mnasser
```

Graph **application** permissions (with admin consent):

| Permission | Why |
|---|---|
| `Mail.Send` | Send notification email as the shared mailbox |
| `User.Read.All` | Resolve an AD user to their Microsoft 365 mailbox |

`User.Read.All` is only needed for the identity sync. If it is missing, the
backend logs the reason once and keeps AD emails; set
`MICROSOFT_SYNC_USER_EMAIL=false` to silence the lookup entirely.

## Cloud-only vs hybrid tenants

- **Cloud-only** (this deployment): Entra ID accounts have no `onPremises*`
  attributes, so the directory is matched by the public address
  (`sam@public-domain`, or the alias override). This is why
  `MICROSOFT_USER_ALIASES` exists.
- **Hybrid**: if Entra Connect is added later, the `onPremises*` fallback links
  by `objectGUID`, which also survives renames.

## Verify before changing data

```bash
cd backend

# Show a sample of mailboxes (and any on-premises-synced users)
npm run test:graph:dir

# Check specific AD usernames and which address matched
npm run test:graph:dir -- mabdelnasser mmetwaly

# Send a test message through Graph
npm run test:graph
```

The directory check prints the matched address, Entra object id, `mail`,
`userPrincipalName`, `onPremisesSamAccountName` and the exact email the
application will use.

## Backfill existing rows

New logins self-heal. Existing rows can be fixed in one pass:

```bash
cd backend
npm run sync:m365                 # dry run, prints changes only
npm run sync:m365 -- --apply      # writes to both databases
npm run sync:m365 -- --apply mabdelnasser   # one user only
```

## Notes

- `MICROSOFT_USER_ALIASES` accepts a bare local part (`mnasser`) or a full
  public address (`mnasser@metropolitanschool.edu.eg`); comma-separate entries.
- Stale rows on other domains (for example `@metropolitanschooleg.com`) are
  corrected by the backfill when the user exists on `MICROSOFT_MAIL_DOMAIN`.
- Secrets must stay in `.env`; never commit them.
