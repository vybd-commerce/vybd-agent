/**
 * OAuth scopes for agents connected over MCP. Every tool in the tool table declares the one scope it needs.
 * The web app runs as the signed-in user and isn't limited by scopes.
 * Add a scope here only once a tool declares it: a scope with no tools gives an MCP server with nothing to call.
 */
export const SCOPES = {
  "brand:read": "See your brands, briefs, jobs, lanes and share-page feedback",
  "brand:write": "Create brands and edit briefs, quote jobs, publish share pages, invite people and update lanes and tasks",
  "jobs:approve": "Approve quoted jobs and send you checkout links for paid work (it can’t pay for anything)",
} as const;

export type Scope = keyof typeof SCOPES;

export const ALL_SCOPES = Object.keys(SCOPES) as Scope[];

/** What tokens issued before scopes existed are treated as. */
export const BRAND_SCOPES: Scope[] = ["brand:read", "brand:write", "jobs:approve"];

/** What a new request gets when it asks for nothing we know: least privilege. */
export const DEFAULT_SCOPES: Scope[] = ["brand:read"];

/** The single scope every token used to carry. Still accepted as shorthand for all brand scopes. */
const LEGACY_SCOPE = "vybd";

const isScope = (s: string): s is Scope => s in SCOPES;

/** Known scopes in the string, with `vybd` expanded, in a stable order. Unknown ones (`openid`, `offline_access`, typos) are dropped. */
function known(raw: string | null | undefined): Scope[] {
  const parts = (raw ?? "").split(/\s+/).filter(Boolean);
  const granted = new Set<Scope>(parts.filter(isScope));
  if (parts.includes(LEGACY_SCOPE)) BRAND_SCOPES.forEach((s) => granted.add(s));
  return ALL_SCOPES.filter((s) => granted.has(s));
}

/**
 * Scopes for a new authorization request (consent screen and code).
 * Empty or nothing recognised gets brand:read only, so a typo or a host that sends no scope never gets write or approve.
 */
export function parseRequestedScopes(raw: string | null | undefined): Scope[] {
  const scopes = known(raw);
  return scopes.length ? scopes : [...DEFAULT_SCOPES];
}

/**
 * Scopes stored on a code or token row. Null, empty or `vybd` means all brand scopes,
 * so tokens issued before scopes existed keep working.
 */
export function parseStoredScopes(raw: string | null | undefined): Scope[] {
  const scopes = known(raw);
  return scopes.length ? scopes : [...BRAND_SCOPES];
}

/**
 * A refresh may ask for fewer scopes than were granted (RFC 6749 §6), never more.
 * Returns null when the request names a scope outside the grant, or nothing we know.
 */
export function narrowScopes(requested: string, granted: readonly Scope[]): Scope[] | null {
  const scopes = known(requested);
  if (!scopes.length || scopes.some((s) => !granted.includes(s))) return null;
  return scopes;
}

export const formatScopes = (scopes: readonly Scope[]) => scopes.join(" ");
