/**
 * Returns the client address appended by the configured trusted proxies, or
 * null when the header cannot be trusted (too few hops or no header).
 */
export function forwardedClientIp(
  header: string | string[] | undefined,
  hops: number,
): string | null {
  if (hops <= 0) return null;
  const forwarded = Array.isArray(header) ? header.join(",") : header;
  if (!forwarded) return null;
  const parts = forwarded
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  // A chain shorter than the trusted hop count was supplied by the client
  // (or a proxy dropped entries); never select from it.
  if (parts.length < hops) return null;
  return parts[parts.length - hops];
}
