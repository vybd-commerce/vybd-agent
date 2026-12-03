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

  it("spells out brand scopes when a legacy code is exchanged", async () => {
    expect((await tokensFor("vybd")).scope).toBe(BRAND_SCOPES.join(" "));
    expect((await tokensFor(null)).scope).toBe(BRAND_SCOPES.join(" "));
  });
});
