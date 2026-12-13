import { env } from "../config/env";
import {
  emailDomain,
  firstPublicEmail,
  isInternalDomain,
  isInternalEmail,
  normalizeEmail,
  primarySmtpAddress,
} from "../utils/email";

/**
 * Microsoft Graph integration.
 *
 * Two responsibilities:
 *   1. App-only mail delivery through `/users/{sender}/sendMail` (Mail.Send).
 *   2. Mapping an AD identity to its Microsoft 365 / Entra ID mailbox
 *      (`User.Read.All`) so the application stores the real public email
 *      address instead of the on-prem `@domain.local` address.
 */

const GRAPH_SCOPE = "https://graph.microsoft.com/.default";
const GRAPH_BASE = "https://graph.microsoft.com/v1.0";
const GRAPH_LOGIN_BASE = "https://login.microsoftonline.com";

const USER_SELECT =
  "id,mail,userPrincipalName,onPremisesSamAccountName,onPremisesImmutableId," +
  "onPremisesUserPrincipalName,proxyAddresses,accountEnabled";

const TOKEN_EXPIRY_SAFETY_MS = 60_000;
const MAILBOX_CACHE_TTL_MS = 5 * 60_000;
const GRAPH_REQUEST_TIMEOUT_MS = 10_000;

export interface GraphMailbox {
  /** Entra ID object id (stable across UPN/email renames). */
  id: string;
  /** Public address to use for notifications. */
  email: string;
  mail: string | null;
  userPrincipalName: string | null;
  onPremisesSamAccountName: string | null;
}

export interface GraphLookupIdentity {
  username: string;
  userPrincipalName?: string | null;
  email?: string | null;
  /** Base64 objectGUID (`onPremisesImmutableId`), when available. */
  immutableId?: string | null;
}

interface GraphUserResource {
  id: string;
  mail?: string | null;
  userPrincipalName?: string | null;
  onPremisesSamAccountName?: string | null;
  onPremisesImmutableId?: string | null;
  proxyAddresses?: string[] | null;
  accountEnabled?: boolean | null;
}

interface CachedToken {
  token: string;
  expiresAt: number;
}

interface CachedMailbox {
  value: GraphMailbox | null;
  expiresAt: number;
}

let cachedToken: CachedToken | null = null;
const mailboxCache = new Map<string, CachedMailbox>();
let directoryDisabledReason: string | null = null;
let warnedInternalSender = false;

export function graphCredentialsConfigured(): boolean {
  return Boolean(
    env.MICROSOFT_TENANT_ID && env.MICROSOFT_CLIENT_ID && env.MICROSOFT_CLIENT_SECRET
  );
}

/**
 * The mailbox the application sends *from*. This must be a real Microsoft 365
 * address; an on-prem `@domain.local` address is not a usable Graph mailbox.
 */
export function graphMailSender(): string | null {
  if (!graphCredentialsConfigured()) return null;
  const sender = normalizeEmail(env.MICROSOFT_SENDER_EMAIL);
  if (!sender) return null;

  if (!warnedInternalSender && isInternalEmail(sender, env.AD_DOMAIN)) {
    warnedInternalSender = true;
    console.warn(
      `[graph] MICROSOFT_SENDER_EMAIL='${sender}' is an internal AD address. ` +
        "Microsoft 365 cannot send from it. Set MICROSOFT_SENDER_EMAIL to the " +
        "real Microsoft 365 shared mailbox (public domain)."
    );
  }
  return sender;
}

export function graphMailConfigured(): boolean {
  return Boolean(graphMailSender());
}

/** Whether AD -> Microsoft 365 mailbox resolution is enabled and possible. */
export function graphDirectorySyncEnabled(): boolean {
  return (
    graphCredentialsConfigured() &&
    env.MICROSOFT_SYNC_USER_EMAIL !== false &&
    directoryDisabledReason === null
  );
}

export function getDirectoryDisabledReason(): string | null {
  return directoryDisabledReason;
}

/**
 * Graph requests are bounded so a slow/hung Microsoft endpoint can never block
 * a user's login or a notification indefinitely.
 */
function graphFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(GRAPH_REQUEST_TIMEOUT_MS) });
}

async function getGraphToken(): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now() + TOKEN_EXPIRY_SAFETY_MS) {
    return cachedToken.token;
  }

  const body = new URLSearchParams({
    client_id: env.MICROSOFT_CLIENT_ID!,
    client_secret: env.MICROSOFT_CLIENT_SECRET!,
    scope: GRAPH_SCOPE,
    grant_type: "client_credentials",
  });

  const res = await graphFetch(`${GRAPH_LOGIN_BASE}/${env.MICROSOFT_TENANT_ID}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Graph token request failed (${res.status}): ${detail.slice(0, 300)}`);
  }

  const json = (await res.json()) as { access_token: string; expires_in: number };
  cachedToken = {
    token: json.access_token,
    expiresAt: Date.now() + json.expires_in * 1000,
  };
  return cachedToken.token;
}

/** Sends a plain-text message as `sender` through Microsoft Graph. */
export async function sendGraphMail(
  sender: string,
  to: string[],
  subject: string,
  text: string
): Promise<void> {
  const token = await getGraphToken();
  const res = await graphFetch(`${GRAPH_BASE}/users/${encodeURIComponent(sender)}/sendMail`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      message: {
        subject,
        body: { contentType: "Text", content: text },
        toRecipients: to.map((address) => ({ emailAddress: { address } })),
      },
      saveToSentItems: false,
    }),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    if (res.status === 404) {
      throw new Error(
        `Graph sendMail failed (404): mailbox '${sender}' was not found in Microsoft 365. ` +
          `MICROSOFT_SENDER_EMAIL must be the Microsoft 365 UPN/SMTP address, not the AD ` +
          `'${env.AD_DOMAIN ?? "*.local"}' address. Detail: ${detail.slice(0, 200)}`
      );
    }
    throw new Error(`Graph sendMail failed (${res.status}): ${detail.slice(0, 300)}`);
  }
}

function escapeODataValue(value: string): string {
  return value.replace(/'/g, "''");
}

/**
 * Public Microsoft 365 domains, in priority order. Derived from
 * `MICROSOFT_MAIL_DOMAIN` (comma-separated) and the sender's domain. Internal
 * AD domains (e.g. `metschool.local`) are never used.
 */
function publicMailDomains(): string[] {
  const domains: string[] = [];
  const add = (value: string | null | undefined): void => {
    for (const part of String(value ?? "").split(",")) {
      const domain = part.trim().toLowerCase().replace(/^@/, "");
      if (
        domain &&
        /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain) &&
        !isInternalDomain(domain, env.AD_DOMAIN) &&
        !domains.includes(domain)
      ) {
        domains.push(domain);
      }
    }
  };

  add(env.MICROSOFT_MAIL_DOMAIN);
  add(emailDomain(env.MICROSOFT_SENDER_EMAIL));
  return domains;
}

/**
 * Optional per-user overrides for accounts whose mailbox prefix differs from
 * their AD username, e.g. `MICROSOFT_USER_ALIASES=mabdelnasser=mnasser`.
 * Values may be a bare local part or a full public address.
 */
function aliasAddress(username: string, domains: string[]): string | null {
  const mapping = env.MICROSOFT_USER_ALIASES;
  const key = username.trim().toLowerCase();
  if (!mapping || !key) return null;

  for (const entry of mapping.split(",")) {
    const separator = entry.indexOf("=");
    if (separator < 0) continue;
    if (entry.slice(0, separator).trim().toLowerCase() !== key) continue;

    const target = entry.slice(separator + 1).trim().replace(/^@/, "");
    if (!target) return null;

    const full = normalizeEmail(target);
    if (full && !isInternalEmail(full, env.AD_DOMAIN)) return full;

    const local = target.split("@")[0];
    return local && domains.length > 0 ? `${local}@${domains[0]}` : null;
  }
  return null;
}

/** Public addresses to probe for this identity, most specific first. */
function lookupAddresses(identity: GraphLookupIdentity, domains: string[]): string[] {
  const seen = new Set<string>();
  const addresses: string[] = [];
  const add = (value: string | null | undefined): void => {
    const email = normalizeEmail(value);
    if (!email || isInternalEmail(email, env.AD_DOMAIN)) return;
    const key = email.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    addresses.push(email);
  };

  add(aliasAddress(identity.username, domains));

  // Prefer the identity-derived form: `<sAMAccountName>@<public domain>`.
  // It is safer than trusting AD `mail`, which can be stale or point at a
  // different person.
  const username = identity.username.trim();
  if (username && !username.includes("@")) {
    for (const domain of domains) add(`${username}@${domain}`);
  }

  add(identity.email);
  add(identity.userPrincipalName);
  return addresses;
}

function pickEnabled(users: GraphUserResource[]): GraphUserResource | null {
  return users.find((user) => user.accountEnabled !== false) ?? users[0] ?? null;
}

/**
 * Filters that match the on-premises identity projected by Entra Connect.
 * These require advanced queries (`ConsistencyLevel: eventual` + `$count`).
 */
function onPremisesFilters(identity: GraphLookupIdentity): string[] {
  const filters: string[] = [];
  if (identity.immutableId) {
    filters.push(`onPremisesImmutableId eq '${escapeODataValue(identity.immutableId)}'`);
  }
  const username = identity.username.trim();
  if (username && !username.includes("@")) {
    filters.push(`onPremisesSamAccountName eq '${escapeODataValue(username)}'`);
  }
  const upn = normalizeEmail(identity.userPrincipalName);
  if (upn) {
    filters.push(`onPremisesUserPrincipalName eq '${escapeODataValue(upn)}'`);
  }
  return filters;
}

async function queryDirectory(
  filter: string,
  token: string,
  advanced = false
): Promise<GraphUserResource[]> {
  const url =
    `${GRAPH_BASE}/users?$filter=${encodeURIComponent(filter)}` +
    `&$select=${USER_SELECT}&$top=2` +
    (advanced ? "&$count=true" : "");

  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  // Advanced queries (used for the `onPremises*` properties) require exactly
  // this header; without it Graph rejects the filter with a 400.
  if (advanced) headers.ConsistencyLevel = "eventual";

  const res = await graphFetch(url, { headers });

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Graph user lookup failed (${res.status}): ${detail.slice(0, 300)}`);
  }

  const json = (await res.json()) as { value?: GraphUserResource[] };
  return json.value ?? [];
}

function toMailbox(user: GraphUserResource): GraphMailbox | null {
  const email =
    firstPublicEmail(
      [user.mail, primarySmtpAddress(user.proxyAddresses), user.userPrincipalName],
      env.AD_DOMAIN
    ) ?? null;

  if (!email) return null;

  return {
    id: user.id,
    email,
    mail: normalizeEmail(user.mail),
    userPrincipalName: normalizeEmail(user.userPrincipalName),
    onPremisesSamAccountName: user.onPremisesSamAccountName ?? null,
  };
}

/**
 * Resolves an AD user to the matching Microsoft 365 / Entra ID mailbox.
 *
 * Matching order:
 *   1. Explicit alias (`MICROSOFT_USER_ALIASES`), AD email, UPN and
 *      `sAMAccountName@<public domain>` matched against `userPrincipalName`
 *      and `mail`. Works for cloud-only tenants that expose no `onPremises*`
 *      attributes.
 *   2. `onPremisesImmutableId` (base64 objectGUID), then
 *      `onPremisesSamAccountName`, then `onPremisesUserPrincipalName` for
 *      hybrid tenants where Entra Connect is configured.
 *
 * Failures are non-fatal: callers fall back to the AD profile. A 401/403
 * disables further lookups for this process and logs the missing permission.
 */
export async function lookupM365Mailbox(
  identity: GraphLookupIdentity
): Promise<GraphMailbox | null> {
  if (!graphDirectorySyncEnabled()) return null;

  const cacheKey = (identity.immutableId || identity.username || "").toLowerCase();
  const cached = mailboxCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  const remember = (value: GraphMailbox | null): GraphMailbox | null => {
    mailboxCache.set(cacheKey, {
      value,
      expiresAt: Date.now() + MAILBOX_CACHE_TTL_MS,
    });
    return value;
  };

  try {
    const token = await getGraphToken();
    const domains = publicMailDomains();

    // 1. Cloud-first: match the public address directly.
    for (const address of lookupAddresses(identity, domains)) {
      for (const property of ["userPrincipalName", "mail"] as const) {
        const filter = `${property} eq '${escapeODataValue(address)}'`;
        const match = pickEnabled(await queryDirectory(filter, token));
        const mailbox = match ? toMailbox(match) : null;
        if (mailbox) return remember(mailbox);
      }
    }

    // 2. Hybrid: match the on-premises identity. Individual property failures
    //    (e.g. an unsupported filter) are skipped rather than aborting.
    for (const filter of onPremisesFilters(identity)) {
      let users: GraphUserResource[];
      try {
        users = await queryDirectory(filter, token, true);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (/\((401|403)\)/.test(message)) throw err;
        console.warn(`[graph] ${identity.username}: lookup skipped (${message})`);
        continue;
      }

      const match = pickEnabled(users);
      const mailbox = match ? toMailbox(match) : null;
      if (mailbox) return remember(mailbox);
    }

    // Cache the miss briefly so repeated logins do not hammer Graph.
    return remember(null);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    if (/\((401|403)\)/.test(message)) {
      directoryDisabledReason =
        "Microsoft Graph directory lookup was denied. Grant the app registration the " +
        "application permission 'User.Read.All' and admin consent.";
      console.warn(`[graph] ${directoryDisabledReason} (${message})`);
    } else {
      console.warn(
        `[graph] Microsoft 365 lookup failed for '${identity.username}': ${message}`
      );
    }
    return null;
  }
}
