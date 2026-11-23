/**
 * Safely parse a redirect target from a `next` query/form param.
 * Accepts relative paths starting with a single '/' (e.g. '/dashboard').
 * Rejects protocol-relative paths (starting with '//') and backslashes
 * to avoid open-redirect vulnerabilities.
 */
export function sanitizeNext(next: unknown): string {
  if (
    typeof next === "string" &&
    next.startsWith("/") &&
    !next.startsWith("//") &&
    !next.includes("\\")
  ) {
    return next;
  }
  return "/";
}
