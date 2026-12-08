/** Build a CSP frame-ancestors source list from registry domain values only. */
export function tenantFrameAncestorSources(verifiedDomains: readonly string[]): string[] | null {
  if (verifiedDomains.length === 0 || verifiedDomains.length > 100) return null;
  const sources = new Set<string>();
  for (const configured of verifiedDomains) {
    const value = configured.trim().toLowerCase();
    // Verified domain records are hostnames, optionally carrying an HTTP(S) scheme.
    const hostValue = value.replace(/^https?:\/\//, '').replace(/\/$/, '');
    // Keep the CSP allowlist explicit: wildcard registry entries fail closed
    // until each concrete website origin is registered and verified.
    if (hostValue.includes('*')) return null;
    const rawHost = hostValue;
    if (!rawHost || /[;\s/@?#:*]/.test(rawHost)) return null;
    const hostname = rawHost;
    if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(hostname)) return null;
    // Hosted widgets require HTTPS parents and default ports. Do not add scheme,
    // port, or wildcard permissions beyond concrete verified website hosts.
    sources.add(`https://${hostname}`);
  }
  return [...sources].sort();
}
