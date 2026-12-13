/**
 * Backfill Microsoft 365 email addresses for existing users.
 *
 * Login already syncs the real Microsoft 365 mailbox into the database. This
 * script fixes rows that were created before that sync existed (or while AD
 * returned the internal "@metschool.local" address).
 *
 * It updates BOTH databases:
 *   - Ticketing  : "User".email
 *   - Maintenance: users.email
 *
 * Matching mirrors backend/src/services/graph.service.ts:
 *   1. MICROSOFT_USER_ALIASES overrides (e.g. mabdelnasser=mnasser).
 *   2. `<username>@<public domain>` (MICROSOFT_MAIL_DOMAIN / sender domain).
 *   3. The user's current database email, if it is public.
 *   4. Entra Connect onPremises* attributes (hybrid tenants).
 *
 * Requirements:
 *   - The same Graph config as the backend (tenant/client/secret).
 *   - Graph application permission User.Read.All (admin consent).
 *   - DATABASE_URL and MAINTENANCE_DATABASE_URL.
 *
 * Usage:
 *   node sync-m365-emails.js                  # dry run (prints changes only)
 *   node sync-m365-emails.js --apply          # write changes
 *   node sync-m365-emails.js --apply mabdelnasser mmetwaly
 */

const path = require('path');
const fs = require('fs');
const dotenv = require('dotenv');

// Load root .env first (used by docker-compose), then backend/.env as fallback.
for (const f of [path.join(__dirname, '..', '.env'), path.join(__dirname, '.env')]) {
  if (fs.existsSync(f)) dotenv.config({ path: f });
}

const APPLY = process.argv.includes('--apply');
const TARGETS = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));

const tenant = process.env.MICROSOFT_TENANT_ID;
const clientId = process.env.MICROSOFT_CLIENT_ID;
const clientSecret = process.env.MICROSOFT_CLIENT_SECRET;
const adDomain = (process.env.AD_DOMAIN || '').trim().toLowerCase();

if (!tenant || !clientId || !clientSecret) {
  console.error('Missing Graph config. Need MICROSOFT_TENANT_ID, MICROSOFT_CLIENT_ID, MICROSOFT_CLIENT_SECRET.');
  process.exit(2);
}

const SELECT =
  'id,mail,userPrincipalName,onPremisesSamAccountName,onPremisesImmutableId,' +
  'onPremisesUserPrincipalName,proxyAddresses,accountEnabled';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeEmail(value) {
  const text = String(value || '').trim();
  const bracketed = /<([^>]+)>/.exec(text);
  const candidate = (bracketed ? bracketed[1] : text).trim();
  return EMAIL_RE.test(candidate) ? candidate : null;
}

function isInternalDomain(domain) {
  const d = String(domain || '').trim().toLowerCase();
  if (!d) return false;
  if (adDomain && d === adDomain) return true;
  return d.endsWith('.local') || d.endsWith('.internal') || d.endsWith('.lan') || d.endsWith('.corp');
}

function isInternalEmail(value) {
  const email = normalizeEmail(value);
  return email ? isInternalDomain(email.split('@')[1]) : false;
}

function primarySmtp(proxyAddresses) {
  const list = Array.isArray(proxyAddresses) ? proxyAddresses : [];
  const primary = list.find((a) => String(a).startsWith('SMTP:')) || list.find((a) => /^smtp:/i.test(String(a)));
  return primary ? String(primary).slice(5).trim() : null;
}

function pickEmail(user) {
  const candidates = [user.mail, primarySmtp(user.proxyAddresses), user.userPrincipalName];
  for (const candidate of candidates) {
    const email = normalizeEmail(candidate);
    if (email && !isInternalEmail(email)) return email;
  }
  return null;
}

function escapeOData(value) {
  return String(value).replace(/'/g, "''");
}

/** Public Microsoft 365 domains, in priority order. */
function publicMailDomains() {
  const domains = [];
  const add = (value) => {
    for (const part of String(value || '').split(',')) {
      const domain = part.trim().toLowerCase().replace(/^@/, '');
      if (domain && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain) && !isInternalDomain(domain) && !domains.includes(domain)) {
        domains.push(domain);
      }
    }
  };
  add(process.env.MICROSOFT_MAIL_DOMAIN);
  const sender = normalizeEmail(process.env.MICROSOFT_SENDER_EMAIL);
  if (sender) add(sender.split('@')[1]);
  return domains;
}

/** Explicit `adUsername=mailboxLocalPart` overrides. */
function aliasAddress(username, domains) {
  const mapping = process.env.MICROSOFT_USER_ALIASES;
  const key = String(username || '').trim().toLowerCase();
  if (!mapping || !key) return null;

  for (const entry of mapping.split(',')) {
    const separator = entry.indexOf('=');
    if (separator < 0) continue;
    if (entry.slice(0, separator).trim().toLowerCase() !== key) continue;

    const target = entry.slice(separator + 1).trim().replace(/^@/, '');
    if (!target) return null;

    const full = normalizeEmail(target);
    if (full && !isInternalEmail(full)) return full;

    const local = target.split('@')[0];
    return local && domains.length > 0 ? `${local}@${domains[0]}` : null;
  }
  return null;
}

/** Public addresses to probe, most specific first. */
function lookupAddresses(username, currentEmail, domains) {
  const seen = new Set();
  const addresses = [];
  const add = (value) => {
    const normalized = normalizeEmail(value);
    if (!normalized || isInternalEmail(normalized)) return;
    const key = normalized.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    addresses.push(normalized);
  };

  add(aliasAddress(username, domains));
  // Prefer the identity-derived form; a stale database email can be wrong.
  if (username && !username.includes('@')) {
    for (const domain of domains) add(`${username}@${domain}`);
  }
  add(currentEmail);
  return addresses;
}

async function getToken() {
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    scope: 'https://graph.microsoft.com/.default',
    grant_type: 'client_credentials',
  });
  const res = await fetch(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const text = await res.text();
  if (!res.ok) {
    console.error(`Token request FAILED (${res.status}): ${text.slice(0, 600)}`);
    process.exit(1);
  }
  return JSON.parse(text).access_token;
}

async function graphGet(token, query, advanced) {
  const headers = { Authorization: `Bearer ${token}` };
  if (advanced) headers.ConsistencyLevel = 'eventual';

  const res = await fetch(`https://graph.microsoft.com/v1.0${query}`, { headers });
  const text = await res.text();
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      console.error(
        `\nFAILED (${res.status}): directory read denied. Grant "User.Read.All" + admin consent.\n` +
          `Detail: ${text.slice(0, 600)}`
      );
      process.exit(1);
    }
    throw new Error(`Graph request failed (${res.status}): ${text.slice(0, 600)}`);
  }
  return JSON.parse(text).value || [];
}

function pickEnabled(users) {
  return users.find((u) => u.accountEnabled !== false) || users[0] || null;
}

const lookupCache = new Map();

async function lookupEmail(token, username, currentEmail) {
  const key = String(username || '').trim().toLowerCase();
  if (!key) return null;
  const cacheKey = `${key}|${String(currentEmail || '').toLowerCase()}`;
  if (lookupCache.has(cacheKey)) return lookupCache.get(cacheKey);

  const sam = key.includes('@') ? key.split('@')[0] : key;
  const domains = publicMailDomains();
  let email = null;

  for (const address of lookupAddresses(sam, currentEmail, domains)) {
    for (const property of ['userPrincipalName', 'mail']) {
      const filter = `${property} eq '${escapeOData(address)}'`;
      const users = await graphGet(
        token,
        `/users?$filter=${encodeURIComponent(filter)}&$select=${SELECT}&$top=2`
      );
      const match = pickEnabled(users);
      if (match) {
        email = pickEmail(match);
        if (email) break;
      }
    }
    if (email) break;
  }

  if (!email) {
    const filters = [`onPremisesSamAccountName eq '${escapeOData(sam)}'`];
    if (adDomain) {
      filters.push(`onPremisesUserPrincipalName eq '${escapeOData(`${sam}@${adDomain}`)}'`);
    }
    for (const filter of filters) {
      try {
        const users = await graphGet(
          token,
          `/users?$filter=${encodeURIComponent(filter)}&$count=true&$select=${SELECT}&$top=2`,
          true
        );
        const match = pickEnabled(users);
        if (match) {
          email = pickEmail(match);
          if (email) break;
        }
      } catch {
        // Unsupported advanced filter: fall through to the next strategy.
      }
    }
  }

  lookupCache.set(cacheKey, email);
  return email;
}

function wanted(username) {
  if (TARGETS.length === 0) return true;
  return TARGETS.some((target) => String(target).toLowerCase() === String(username).toLowerCase());
}

async function syncDatabase(label, client, users, token) {
  console.log(`\n=== ${label} (${users.length} user(s)) ===`);
  let changed = 0;
  let skipped = 0;
  let failed = 0;

  for (const user of users) {
    if (!wanted(user.username)) continue;

    let email;
    try {
      email = await lookupEmail(token, user.username, user.email);
    } catch (err) {
      console.error(`  ! ${user.username}: lookup failed: ${err.message}`);
      failed++;
      continue;
    }

    if (!email) {
      console.log(`  - ${user.username}: no Microsoft 365 mailbox found`);
      skipped++;
      continue;
    }

    if ((user.email || '').toLowerCase() === email.toLowerCase()) {
      skipped++;
      continue;
    }

    console.log(
      `  ${APPLY ? '+' : '~'} ${user.username}: ${user.email || '(none)'} -> ${email}`
    );

    if (APPLY) {
      try {
        await client.user.update({ where: { id: user.id }, data: { email } });
      } catch (err) {
        console.error(`  ! ${user.username}: update failed: ${err.message}`);
        failed++;
        continue;
      }
    }
    changed++;
  }

  console.log(
    `  ${APPLY ? 'Updated' : 'Would update'}: ${changed}, unchanged/missing: ${skipped}, failed: ${failed}`
  );
  return { changed, failed };
}

(async () => {
  console.log('Microsoft 365 email backfill');
  console.log(`  Mode     : ${APPLY ? 'APPLY (writes changes)' : 'DRY RUN (no writes)'}`);
  console.log(`  Tenant   : ${tenant}`);
  console.log(`  AD domain: ${adDomain || '(not set)'}`);
  console.log(`  Public   : ${publicMailDomains().join(', ') || '(not set — set MICROSOFT_MAIL_DOMAIN)'}`);
  if (TARGETS.length > 0) console.log(`  Targets  : ${TARGETS.join(', ')}`);

  const { PrismaClient } = require('@prisma/client');
  const { PrismaClient: MaintPrismaClient } = require('./maintenance/generated/client');

  const ticketing = new PrismaClient();
  const maintenance = new MaintPrismaClient();
  let token;

  try {
    token = await getToken();

    const itUsers = await ticketing.user.findMany({
      select: { id: true, username: true, email: true },
      orderBy: { username: 'asc' },
    });
    const itResult = await syncDatabase('Ticketing', ticketing, itUsers, token);

    const mntUsers = await maintenance.user.findMany({
      select: { id: true, username: true, email: true },
      orderBy: { username: 'asc' },
    });
    const mntResult = await syncDatabase('Maintenance', maintenance, mntUsers, token);

    const totalChanged = itResult.changed + mntResult.changed;
    const totalFailed = itResult.failed + mntResult.failed;
    console.log(`\nDone. ${APPLY ? 'Updated' : 'Would update'} ${totalChanged} row(s), ${totalFailed} failed.`);
    if (!APPLY && totalChanged > 0) {
      console.log('Re-run with --apply to write these changes.');
    }
    if (totalFailed > 0) process.exitCode = 1;
  } finally {
    await ticketing.$disconnect().catch(() => {});
    await maintenance.$disconnect().catch(() => {});
  }
})().catch((err) => {
  console.error('ERROR:', err.message);
  process.exit(1);
});
