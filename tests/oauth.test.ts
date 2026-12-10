import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { checkClientSecret, redirectUriAllowed, sha256, validRedirectUri, verifyPkce } from "@/lib/oauth";
import { ALL_SCOPES, BRAND_SCOPES, consentedScopes, narrowScopes, parseRequestedScopes, parseStoredScopes } from "@/lib/scopes";
import { findTool, toolAllowed, TOOLS, toolsFor } from "@/lib/tools";

describe("PKCE", () => {
  const verifier = randomBytes(40).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");

  it("accepts the matching verifier", () => {
    expect(verifyPkce(verifier, challenge)).toBe(true);
  });

  it("rejects a wrong or malformed verifier", () => {
    expect(verifyPkce(randomBytes(40).toString("base64url"), challenge)).toBe(false);
    expect(verifyPkce("short", challenge)).toBe(false);
  });
});

describe("redirect URIs", () => {
  it("allows https and loopback http only", () => {
    expect(validRedirectUri("https://claude.ai/api/mcp/auth_callback")).toBe(true);
    expect(validRedirectUri("http://localhost:6274/callback")).toBe(true);
    expect(validRedirectUri("http://evil.example/cb")).toBe(false);
    expect(validRedirectUri("https://x.com/cb#frag")).toBe(false);
    expect(validRedirectUri("not a url")).toBe(false);
  });
});

describe("loopback redirect ports", () => {
  const registered = ["http://localhost:5555/callback", "https://claude.ai/api/mcp/auth_callback"];

  it("accepts the exact URI or any port on the same loopback host and path", () => {
    expect(redirectUriAllowed(registered, "http://localhost:5555/callback")).toBe(true);
    expect(redirectUriAllowed(registered, "http://localhost:61234/callback")).toBe(true);
    expect(redirectUriAllowed(registered, "https://claude.ai/api/mcp/auth_callback")).toBe(true);
  });

  it("rejects a different host, path or scheme", () => {
    expect(redirectUriAllowed(registered, "http://127.0.0.1:5555/callback")).toBe(false);
    expect(redirectUriAllowed(registered, "http://localhost:5555/other")).toBe(false);
    expect(redirectUriAllowed(registered, "https://localhost:5555/callback")).toBe(false);
    expect(redirectUriAllowed(registered, "https://claude.ai:8443/api/mcp/auth_callback")).toBe(false);
    expect(redirectUriAllowed(registered, "not a url")).toBe(false);
  });
});

describe("agentForClientName", () => {
  it("maps registered client names to agents", async () => {
    const { agentForClientName } = await import("@/lib/oauth");
    expect(agentForClientName("Claude")).toBe("claude");
    expect(agentForClientName("claude-code (vybd)")).toBe("claude-code");
    expect(agentForClientName("Codex")).toBe("codex");
    expect(agentForClientName("ChatGPT")).toBe("chatgpt");
    expect(agentForClientName("Cursor")).toBe("cursor");
    expect(agentForClientName("MCP Inspector")).toBe("other");
    expect(agentForClientName(null)).toBe("other");
  });
});

describe("scopes", () => {
  it("keeps known scopes in a stable order and drops unknown ones", () => {
    expect(parseRequestedScopes("jobs:approve brand:read openid")).toEqual(["brand:read", "jobs:approve"]);
    expect(parseRequestedScopes("vybd")).toEqual(BRAND_SCOPES);
  });

  it("gives a new request with no known scope brand:read only", () => {
    for (const raw of [null, undefined, "", "openid offline_access", "brand:reed", "work"]) {
      expect(parseRequestedScopes(raw)).toEqual(["brand:read"]);
    }
  });

  it("treats legacy and empty stored scopes as all brand scopes", () => {
    for (const raw of [null, undefined, "", "vybd"]) expect(parseStoredScopes(raw)).toEqual(BRAND_SCOPES);
    expect(parseStoredScopes("brand:read")).toEqual(["brand:read"]);
  });

  it("fails closed on stored scopes it doesn't recognise", () => {
    for (const raw of ["work", "brand:reed", "toString", "constructor", "openid offline_access"]) {
      expect(parseStoredScopes(raw)).toEqual([]);
    }
    expect(parseStoredScopes("work brand:read")).toEqual(["brand:read"]);
  });

  it("narrows on refresh but never widens", () => {
    expect(narrowScopes("brand:read", BRAND_SCOPES)).toEqual(["brand:read"]);
    expect(narrowScopes("brand:read brand:write", ["brand:read"])).toBeNull();
    expect(narrowScopes("openid", BRAND_SCOPES)).toBeNull();
  });

  it("rejects any unknown scope on refresh, even next to a granted one", () => {
    expect(narrowScopes("brand:read bogus", ["brand:read"])).toBeNull();
    expect(narrowScopes("bogus", ["brand:read"])).toBeNull();
    expect(narrowScopes("toString", BRAND_SCOPES)).toBeNull();
    expect(narrowScopes("vybd", BRAND_SCOPES)).toEqual(BRAND_SCOPES);
    expect(narrowScopes("vybd", ["brand:read"])).toBeNull();
  });

  it("grants only requested scopes the founder left ticked", () => {
    expect(consentedScopes(BRAND_SCOPES, ["brand:read", "brand:write"])).toEqual(["brand:read", "brand:write"]);
    expect(consentedScopes(["brand:read"], ["brand:read", "jobs:approve"])).toEqual(["brand:read"]);
    expect(consentedScopes(BRAND_SCOPES, [])).toEqual([]);
  });

  it("offers only scopes that unlock at least one tool", () => {
    for (const s of ALL_SCOPES) expect(TOOLS.some((t) => t.scope === s)).toBe(true);
  });

  it("declares a known scope on every tool", () => {
    for (const t of TOOLS) expect(ALL_SCOPES).toContain(t.scope);
  });

  it("gates tools by scope; web callers without scopes may call anything", () => {
    const update = findTool("update_brand_brief")!;
    expect(toolAllowed(update, ["brand:read"])).toBe(false);
    expect(toolAllowed(update, ["brand:write"])).toBe(true);
    expect(toolAllowed(update, undefined)).toBe(true);
    expect(toolsFor("mcp", ["brand:read"]).every((t) => t.scope === "brand:read")).toBe(true);
    expect(toolsFor("mcp", undefined)).toEqual([]);
    expect(toolsFor("web", undefined).length).toBeGreaterThan(0);
  });
});

describe("checkClientSecret", () => {
  const secret = "secret_test_value_12345";
  const secretHash = sha256(secret);

  it("returns true when client has no secret configured (public client)", () => {
    expect(checkClientSecret({ secretHash: null }, null)).toBe(true);
    expect(checkClientSecret({ secretHash: null }, "any")).toBe(true);
  });

  it("returns true when secret matches using timingSafeEqual", () => {
    expect(checkClientSecret({ secretHash }, secret)).toBe(true);
  });

  it("returns false when secret does not match", () => {
    expect(checkClientSecret({ secretHash }, "wrong_secret")).toBe(false);
    expect(checkClientSecret({ secretHash }, secret.slice(0, -1))).toBe(false);
  });

  it("returns false when secret is missing or null for confidential client", () => {
    expect(checkClientSecret({ secretHash }, null)).toBe(false);
    expect(checkClientSecret({ secretHash }, "")).toBe(false);
  });
});
