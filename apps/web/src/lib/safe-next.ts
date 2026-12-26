/**
 * The only post-sign-in redirect the app accepts: the OAuth consent route.
 * Anything else — external URLs, protocol-relative, other paths — is dropped
 * so sign-in can never be used as an open redirect. The router JSON-parses
 * search values, so `?next=1` arrives as a number despite the declared type.
 */
export function safeConnectNext(value: string | undefined): string | undefined {
  const next = String(value);
  return next.startsWith("/connect?") ? next : undefined;
}
