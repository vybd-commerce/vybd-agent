import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, schema, sql } from "@/db";
import { createAuthCode, exchangeToken, registerClient, sha256, verifyAccessToken } from "@/lib/oauth";
import { BRAND_SCOPES } from "@/lib/scopes";

let userId: string;
let clientId: string;
const redirectUri = "http://localhost:5555/callback";

beforeAll(async () => {
  const [u] = await db.insert(schema.users).values({ email: `oauth-scopes-${Date.now()}@test.dev` }).returning();
  userId = u.id;
  const client = await registerClient({ redirect_uris: [redirectUri], client_name: "Scope test" });
  if ("error" in client) throw new Error(client.error);
  clientId = client.client_id;
});

afterAll(async () => {
  await sql.end();
});

async function tokensFor(scope: string | null) {
  const verifier = randomBytes(40).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const code = await createAuthCode({ clientId, userId, redirectUri, codeChallenge: challenge, scope });
  const res = await exchangeToken(
    new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: redirectUri }),
    null,
  );
  if ("error" in res) throw new Error(res.error);
  return res;
}

describe("OAuth token scopes", () => {
  it("issues and verifies exactly the scopes granted at consent, and keeps them on refresh", async () => {
    const res = await tokensFor("brand:read");
    expect(res.scope).toBe("brand:read");
    expect((await verifyAccessToken(`Bearer ${res.access_token}`))?.scopes).toEqual(["brand:read"]);

    const refreshed = await exchangeToken(
      new URLSearchParams({ grant_type: "refresh_token", client_id: clientId, refresh_token: res.refresh_token }),
      null,
    );
    if ("error" in refreshed) throw new Error(refreshed.error);
    expect(refreshed.scope).toBe("brand:read");
  });

  it("narrows scopes on refresh when asked, and refuses to widen them without burning the refresh token", async () => {
    const res = await tokensFor("brand:read brand:write");
    const widen = await exchangeToken(
      new URLSearchParams({ grant_type: "refresh_token", client_id: clientId, refresh_token: res.refresh_token, scope: "jobs:approve" }),
      null,
    );
    expect("error" in widen && widen.error).toBe("invalid_scope");

    const narrowed = await exchangeToken(
      new URLSearchParams({ grant_type: "refresh_token", client_id: clientId, refresh_token: res.refresh_token, scope: "brand:read" }),
      null,
    );
    if ("error" in narrowed) throw new Error(narrowed.error);
    expect(narrowed.scope).toBe("brand:read");
    expect((await verifyAccessToken(`Bearer ${narrowed.access_token}`))?.scopes).toEqual(["brand:read"]);
  });

  it("treats a token issued with the old 'vybd' scope as all brand scopes", async () => {
    const access = `vat_${randomBytes(32).toString("base64url")}`;
    await db.insert(schema.oauthTokens).values({
      accessTokenHash: sha256(access),
      refreshTokenHash: null,
      clientId,
      userId,
      scope: "vybd",
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect((await verifyAccessToken(`Bearer ${access}`))?.scopes).toEqual(BRAND_SCOPES);
  });

  async function legacyRefresh(scope: string | null, createdAt = new Date()) {
    const refresh = `vrt_${randomBytes(32).toString("base64url")}`;
    const [row] = await db
      .insert(schema.oauthTokens)
      .values({
        accessTokenHash: sha256(`vat_${randomBytes(32).toString("base64url")}`),
        refreshTokenHash: sha256(refresh),
        clientId,
        userId,
        scope,
        expiresAt: new Date(Date.now() - 1000),
        createdAt,
      })
      .returning();
    return { refresh, id: row.id };
  }

  const refreshWith = (refresh_token: string, extra: Record<string, string> = {}) =>
    exchangeToken(new URLSearchParams({ grant_type: "refresh_token", client_id: clientId, refresh_token, ...extra }), null);

  it("refreshes a legacy 'vybd' or null token row into all brand scopes, spelled out", async () => {
    for (const scope of ["vybd", null]) {
      const { refresh } = await legacyRefresh(scope);
      const res = await refreshWith(refresh);
      if ("error" in res) throw new Error(res.error);
      expect(res.scope).toBe(BRAND_SCOPES.join(" "));
      expect((await verifyAccessToken(`Bearer ${res.access_token}`))?.scopes).toEqual(BRAND_SCOPES);
    }
  });

  it("issues no token for a stored row holding only an unknown scope", async () => {
    const { refresh } = await legacyRefresh("work");
    const res = await refreshWith(refresh);
    expect("error" in res && res.error).toBe("invalid_scope");
  });

  it("keeps the grant when the refresh scope is blank", async () => {
    const res = await tokensFor("brand:read brand:write");
    const refreshed = await refreshWith(res.refresh_token, { scope: " " });
    if ("error" in refreshed) throw new Error(refreshed.error);
    expect(refreshed.scope).toBe("brand:read brand:write");
  });

  it("rejects an expired refresh token as invalid_grant, whatever scope it asks for", async () => {
    const { refresh } = await legacyRefresh("brand:read", new Date(Date.now() - 40 * 24 * 3600 * 1000));
    const res = await refreshWith(refresh, { scope: "jobs:approve" });
    expect("error" in res && res.error).toBe("invalid_grant");
  });

  it("doesn't let another client burn a refresh token", async () => {
    const other = await registerClient({ redirect_uris: [redirectUri], client_name: "Other client" });
    if ("error" in other) throw new Error(other.error);
    const res = await tokensFor("brand:read");
    const stolen = await exchangeToken(
      new URLSearchParams({ grant_type: "refresh_token", client_id: other.client_id, refresh_token: res.refresh_token }),
      null,
    );
    expect("error" in stolen && stolen.error).toBe("invalid_grant");
    const refreshed = await refreshWith(res.refresh_token);
    if ("error" in refreshed) throw new Error(refreshed.error);
    expect(refreshed.scope).toBe("brand:read");
  });

  it("uses a refresh token once, even when two refreshes race", async () => {
    const res = await tokensFor("brand:read");
    const results = await Promise.all([refreshWith(res.refresh_token), refreshWith(res.refresh_token)]);
    expect(results.filter((r) => !("error" in r))).toHaveLength(1);
  });

  it("spells out brand scopes when a legacy code is exchanged", async () => {
    expect((await tokensFor("vybd")).scope).toBe(BRAND_SCOPES.join(" "));
    expect((await tokensFor(null)).scope).toBe(BRAND_SCOPES.join(" "));
  });
});
