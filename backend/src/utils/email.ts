/**
 * Email-address helpers shared by the AD and Microsoft Graph layers.
 *
 * On-prem Active Directory commonly exposes an internal address such as
 * `john@metschool.local`, while the real mailbox lives in Microsoft 365 under
 * a public domain such as `john@metropolitanschool.edu.eg`. These helpers let
 * callers recognise and skip the internal form so the public Microsoft 365
 * address is preferred.
 */

/** Extracts a bare `local@domain` address from a value (handles `Name <addr>`). */
export function normalizeEmail(value: string | null | undefined): string | null {
  if (!value) return null;
  const bracketed = /<([^>]+)>/.exec(value);
  const candidate = (bracketed ? bracketed[1] : value).trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidate) ? candidate : null;
}

/** Returns the lower-cased domain part of an email address. */
export function emailDomain(value: string | null | undefined): string | null {
  const email = normalizeEmail(value);
  return email ? email.split("@")[1].toLowerCase() : null;
}

/**
 * True when a domain is an on-prem / internal namespace that Microsoft 365
 * cannot use as a mailbox address.
 */
export function isInternalDomain(
  domain: string | null | undefined,
  adDomain?: string | null
): boolean {
  if (!domain) return false;
  const normalized = domain.trim().toLowerCase();
  if (!normalized) return false;
  if (adDomain && normalized === adDomain.trim().toLowerCase()) return true;
  return (
    normalized.endsWith(".local") ||
    normalized.endsWith(".internal") ||
    normalized.endsWith(".lan") ||
    normalized.endsWith(".corp")
  );
}

export function isInternalEmail(
  value: string | null | undefined,
  adDomain?: string | null
): boolean {
  return isInternalDomain(emailDomain(value), adDomain);
}

/** Returns the first candidate that is a valid, non-internal address. */
export function firstPublicEmail(
  candidates: Array<string | null | undefined>,
  adDomain?: string | null
): string | null {
  for (const candidate of candidates) {
    const email = normalizeEmail(candidate);
    if (email && !isInternalEmail(email, adDomain)) return email;
  }
  return null;
}

/**
 * Picks the primary SMTP address from Graph `proxyAddresses` (uppercase
 * `SMTP:` marks the primary; lower-case `smtp:` entries are aliases).
 */
export function primarySmtpAddress(
  proxyAddresses: string[] | null | undefined
): string | null {
  const addresses = proxyAddresses ?? [];
  const primary =
    addresses.find((address) => address.startsWith("SMTP:")) ??
    addresses.find((address) => /^smtp:/i.test(address));
  return primary ? normalizeEmail(primary.slice(5)) : null;
}
