# Admin Role Change — Rollback

This change makes `AD_ADMIN_GROUPS` (set to `MTS Admins`) the only source of the
`ADMIN` role, in both IT Ticketing and Maintenance.

## What changed

- `AD_ADMIN_GROUPS=MTS Admins` added to the live `.env` (not tracked by git).
- `resolveItRole()` now maps members of `AD_ADMIN_GROUPS` to IT `ADMIN`.
- `ADMIN` bypasses every IT role gate (same as Maintenance).
- IT `ADMIN` gets the full-visibility dashboard and can be assigned tickets.
- The legacy `Domain Admins, IT Administrators` fallback was removed, so an
  unset `AD_ADMIN_GROUPS` grants no admin.

## Backups taken before the change

- Live env: `M:\Metropolitan Ticketing System\.env.backup-20261214-093509`
- Also: `C:\Users\mmaher\AppData\Local\Temp\opencode\role-backup-20261214-093509\.env.backup`
- Maintenance roles/users: `...\role-backup-20261214-093509\maintenance-*-before.txt`
- Ticketing users: `...\role-backup-20261214-093509\ticketing-users-before.txt`
- Copies also placed in `M:\Metropolitan Ticketing System\backup-*-before.txt`.

## Revert the code

```powershell
cd "M:\Metropolitan Ticketing System"
git revert --no-edit <commit-sha>
# or reset to the previous commit:
# git reset --hard <previous-commit-sha>
```

Then restore the live env and rebuild:

```powershell
Copy-Item ".env.backup-20261214-093509" ".env" -Force
docker compose up -d --build backend web
docker exec mts-backend printenv AD_ADMIN_GROUPS   # expect no output after full revert
```

If the goal is only to disable the new admin group while keeping the code:

```powershell
# remove or change the line in .env, then:
docker compose up -d backend
```

## Restore the database roles (only if needed)

Roles are re-derived from AD at every login, so restoring DB rows is temporary
until the affected users log in again. To restore the pre-change rows anyway:

```powershell
# Maintenance (example: restore roleId from the backup file)
# Ticketing (example: restore role/roleLabel from the backup file)
```

Use `maintenance-users-before.txt` and `ticketing-users-before.txt` as the
source values. Prefer reverting the AD group membership and having users log
in again.

## Revert the AD side

Remove `babdelradi` and `MAbdelnasser` from `MTS Admins`, or remove the group
from `AD_ADMIN_GROUPS` in `.env` and rebuild the backend.
