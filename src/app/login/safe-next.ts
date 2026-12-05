const DUMMY_ORIGIN = "https://vybd.local";

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Safely parse a redirect target from a `next` query/form param.
 * Accepts relative paths starting with a single '/' (e.g. '/dashboard').
 * Rejects protocol-relative paths ('//'), backslashes, ASCII control characters,
 * and anything that resolves outside the local origin.
 */
export function sanitizeNext(next: unknown): string {
  if (
    typeof next !== "string" ||
    !next.startsWith("/") ||
    next.startsWith("//") ||
    next.includes("\\") ||
    hasControlChar(next)
  ) {
    return "/";
  }
  try {
    const resolved = new URL(next, DUMMY_ORIGIN);
    if (resolved.origin !== DUMMY_ORIGIN) return "/";
    return next;
  } catch {
    return "/";
  }
}
