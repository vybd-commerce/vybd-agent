/**
 * OAuth scopes for agents connected over MCP. Every tool in the tool table declares the one scope it needs.
 * The web app runs as the signed-in user and isn't limited by scopes.
 */
export const SCOPES = {
  "brand:read": "See your brands, briefs, jobs, lanes and share-page feedback",
  "brand:write": "Create brands and edit briefs, quote jobs, publish share pages, invite people and update lanes and tasks",
  "jobs:approve": "Approve quoted jobs and send you checkout links for paid work (it can’t pay for anything)",
  work: "Find, claim and submit gig work as a contributor",
} as const;

export type Scope = keyof typeof SCOPES;

export const ALL_SCOPES = Object.keys(SCOPES) as Scope[];

/** What a token gets when it asks for nothing we know, and what tokens issued before scopes existed are treated as. */
export const BRAND_SCOPES: Scope[] = ["brand:read", "brand:write", "jobs:approve"];

/** The single scope every token used to carry. Still accepted as shorthand for all brand scopes. */
const LEGACY_SCOPE = "vybd";

const isScope = (s: string): s is Scope => s in SCOPES;

/**
 * Turn a requested or stored scope string into the scopes granted, in a stable order.
 * Unknown scopes (such as `openid` or `offline_access` that some hosts send) are dropped.
 * Null, empty, `vybd` or nothing recognised means all brand scopes, so existing tokens keep working.
 */
export function parseScopes(raw: string | null | undefined): Scope[] {
  const parts = (raw ?? "").split(/\s+/).filter(Boolean);
  const granted = new Set<Scope>(parts.filter(isScope));
  if (parts.includes(LEGACY_SCOPE)) BRAND_SCOPES.forEach((s) => granted.add(s));
  if (!granted.size) return [...BRAND_SCOPES];
  return ALL_SCOPES.filter((s) => granted.has(s));
}

export const formatScopes = (scopes: Scope[]) => scopes.join(" ");
