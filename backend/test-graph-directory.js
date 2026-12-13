/**
 * Microsoft Graph directory / Microsoft 365 identity check.
 *
 * Answers: "For this AD username, which Microsoft 365 mailbox is linked, and
 * what public email address will the application use?"
 *
 * Uses the same app-only client_credentials flow and the same matching rules
 * as backend/src/services/graph.service.ts, so a correct result here means the
 * login-time sync will resolve the same mailbox.
 *
 * Matching order:
 *   1. Explicit alias (MICROSOFT_USER_ALIASES), AD email / UPN, and
 *      `<username>@<public domain>` against userPrincipalName and mail.
 *   2. Entra Connect properties (onPremisesImmutableId / SamAccountName / UPN)
 *      for hybrid tenants.
 *
 * Requirements:
 *   - MICROSOFT_TENANT_ID, MICROSOFT_CLIENT_ID, MICROSOFT_CLIENT_SECRET
 *   - MICROSOFT_MAIL_DOMAIN (or MICROSOFT_SENDER_EMAIL) for the public domain
 *   - Graph application permission User.Read.All (admin consent)
 *
 * Usage:
 *   node test-graph-directory.js                    # list sample M365 users
 *   node test-graph-directory.js mabdelnasser       # look up one username
 *   node test-graph-directory.js mabdelnasser mmetwaly
 */

const path = require('path');
const fs = require('fs');
const dotenv = require('dotenv');

// Load root .env first (used by docker-compose), then backend/.env as fallback.
for (const f of [path.join(__dirname, '..', '.env'), path.join(__dirname, '.env')]) {
  if (fs.existsSync(f)) dotenv.config({ path: f });
}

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
function lookupAddresses(username, email, userPrincipalName, domains) {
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
  // Prefer the identity-derived form; AD `mail` can be stale.
  if (username && !username.includes('@')) {
    for (const domain of domains) add(`${username}@${domain}`);
  }
  add(email);
  add(userPrincipalName);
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
        `\nFAILED (${res.status}): directory read denied.\n` +
          'Grant the app registration the application permission "User.Read.All" and admin consent.\n' +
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

async function lookup(token, username) {
  const user = String(username).trim();
  const sam = (user.includes('@') ? user.split('@')[0] : user).toLowerCase();
  const domains = publicMailDomains();
  const addresses = lookupAddresses(sam, user, user, domains);
  const attempts = [];

  // 1. Cloud-first: match public addresses directly.
  for (const address of addresses) {
    for (const property of ['userPrincipalName', 'mail']) {
      const filter = `${property} eq '${escapeOData(address)}'`;
      const users = await graphGet(
        token,
        `/users?$filter=${encodeURIComponent(filter)}&$select=${SELECT}&$top=2`
      );
      const match = pickEnabled(users);
      attempts.push(`${property}='${address}' -> ${match ? 'MATCH' : 'none'}`);
      if (match) return { user: match, via: `${property}=${address}`, attempts };
    }
  }

  // 2. Hybrid tenants: match the on-premises identity (advanced query).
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
      attempts.push(`${filter} -> ${match ? 'MATCH' : 'none'}`);
      if (match) return { user: match, via: filter, attempts };
    } catch (err) {
      attempts.push(`${filter} -> skipped (${err.message})`);
    }
  }

  return { user: null, via: null, attempts };
}

function printUser(username, result) {
  if (!result.user) {
    console.log(`\n${username}`);
    console.log('  NOT FOUND in Microsoft 365');
    for (const attempt of result.attempts) console.log(`    tried ${attempt}`);
    console.log('  Tip: set MICROSOFT_USER_ALIASES=adUsername=mailboxLocalPart for exceptions.');
    return;
  }
  const user = result.user;
  const email = pickEmail(user);
  console.log(`\n${username}`);
  console.log(`  matched via            : ${result.via}`);
  console.log(`  Entra object id        : ${user.id}`);
  console.log(`  onPrem SAM account     : ${user.onPremisesSamAccountName || '(none)'}`);
  console.log(`  mail                   : ${user.mail || '(none)'}`);
  console.log(`  userPrincipalName      : ${user.userPrincipalName || '(none)'}`);
  console.log(`  proxyAddresses         : ${(user.proxyAddresses || []).join(', ') || '(none)'}`);
  console.log(`  account enabled        : ${user.accountEnabled}`);
  console.log(
    `  -> app will use email  : ${email || '(none — no public address found)'}${email ? '' : ' [LOOKUP WILL FAIL]'}`
  );
}

(async () => {
  console.log('Microsoft Graph directory / Microsoft 365 identity check');
  console.log(`  Tenant   : ${tenant}`);
  console.log(`  ClientId : ${clientId}`);
  console.log(`  AD domain: ${adDomain || '(not set)'}`);
  const domains = publicMailDomains();
  console.log(`  Public   : ${domains.join(', ') || '(not set — set MICROSOFT_MAIL_DOMAIN)'}`);

  const token = await getToken();
  const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));

  if (args.length > 0) {
    for (const username of args) {
      const result = await lookup(token, username);
      printUser(username, result);
    }
  } else {
    // This tenant may be cloud-only (no onPremises* attributes), so show a
    // sample of mailboxes instead of only on-premises-synced users.
    const users = await graphGet(token, `/users?$select=${SELECT}&$top=50`);
    const synced = users.filter((user) => user.onPremisesSamAccountName);
    if (synced.length > 0) {
      console.log(`\nShowing ${synced.length} on-premises-synced user(s) (first 50 fetched):`);
      for (const user of synced) {
        printUser(user.onPremisesSamAccountName || user.userPrincipalName || user.id, {
          user,
          via: 'onPremisesSamAccountName',
          attempts: [],
        });
      }
    } else {
      const sample = users.filter((user) => pickEmail(user)).slice(0, 25);
      console.log(`\nNo on-premises-synced users found (cloud-only tenant).`);
      console.log(`Showing ${sample.length} sample mailbox(es); pass usernames to check them:`);
      for (const user of sample) {
        printUser(user.userPrincipalName || user.id, {
          user,
          via: 'sample',
          attempts: [],
        });
      }
    }
  }
})().catch((err) => {
  console.error('ERROR:', err.message);
  process.exit(1);
});
