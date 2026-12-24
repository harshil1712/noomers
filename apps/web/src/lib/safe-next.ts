/**
 * The only post-sign-in redirect the app accepts: the OAuth consent route.
 * Anything else — external URLs, protocol-relative, other paths — is dropped
 * so sign-in can never be used as an open redirect.
 */
export function safeConnectNext(value: string | undefined): string | undefined {
  return value?.startsWith("/connect?") ? value : undefined;
}
