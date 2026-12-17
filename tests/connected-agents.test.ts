import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { afterAll, expect, it, vi } from "vitest";
import { revokeConnectedAgentAction } from "@/app/actions";
import { POST as callMcp } from "@/app/api/mcp/route";
import { db, schema, sql } from "@/db";
import { createAuthCode, exchangeToken, listConnectedAgents, registerClient, sha256, verifyAccessToken } from "@/lib/oauth";
import { requireCtx } from "@/lib/session";

vi.mock(import("@/auth"), () => ({ REFERRAL_COOKIE: "vybd_ref" as const, signIn: vi.fn(), signOut: vi.fn() }));
vi.mock(import("@/lib/session"), () => ({ requireCtx: vi.fn(), getCtx: vi.fn() }));
vi.mock(import("next/cache"), () => ({ revalidatePath: vi.fn() }));

const redirectUri = "http://localhost:5555/callback";

afterAll(async () => {
  await sql.end();
});

async function newUser() {
  const [user] = await db.insert(schema.users).values({ email: `${randomUUID()}@test.dev` }).returning();
  return { userId: user.id, role: user.role };
}

async function newClient(name?: string) {
  const client = await registerClient({ redirect_uris: [redirectUri], client_name: name });
  if ("error" in client) throw new Error(client.error);
  return client.client_id;
}

async function authorization(userId: string, clientId: string, scope = "brand:read") {
  const verifier = randomBytes(40).toString("base64url");
  const codeChallenge = createHash("sha256").update(verifier).digest("base64url");
  const code = await createAuthCode({ clientId, userId, redirectUri, codeChallenge, scope });
  return new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
  });
}

async function connect(userId: string, clientId: string, scope?: string) {
  const result = await exchangeToken(await authorization(userId, clientId, scope), null);
  if ("error" in result) throw new Error(result.error);
  return result;
}

function refresh(clientId: string, token: string, scope?: string) {
  return exchangeToken(new URLSearchParams({
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: token,
    ...(scope && { scope }),
  }), null);
}

function initialize(access: string) {
  return callMcp(new Request("http://localhost:3000/api/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${access}`,
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } },
    }),
  }));
}

it("lists each client once, combines live scopes and keeps the last MCP use across refresh", async () => {
  const { userId } = await newUser();
  const clientId = await newClient("My agent");
  const writeGrant = await connect(userId, clientId, "brand:read brand:write");
  await connect(userId, clientId, "jobs:approve");

  const [before] = await listConnectedAgents(userId);
  expect(await listConnectedAgents(userId)).toEqual([{
    clientId, name: "My agent", connectedAt: expect.any(Date),
    scopes: ["brand:read", "brand:write", "jobs:approve"], lastUsedAt: null,
  }]);
  const response = await initialize(writeGrant.access_token);
  expect(response.status).toBe(200);
  expect(await response.json()).toHaveProperty("result");

  const [used] = await listConnectedAgents(userId);
  expect(used.lastUsedAt).toBeInstanceOf(Date);
  expect(used.lastUsedAt!.getTime()).toBeGreaterThanOrEqual(before.connectedAt.getTime());
  expect(await refresh(clientId, writeGrant.refresh_token, "brand:read")).toHaveProperty("access_token");
  expect(await listConnectedAgents(userId)).toEqual([{
    ...used, scopes: ["brand:read", "jobs:approve"],
  }]);
  expect(await initialize(writeGrant.access_token)).toHaveProperty("status", 401);
});

it("records first use, skips updates within a minute, and refreshes older usage timestamps", async () => {
  const { userId } = await newUser();
  const clientId = await newClient();
  const { access_token: accessToken } = await connect(userId, clientId);
  const bearer = `Bearer ${accessToken}`;
  const tokens = schema.oauthTokens;
  const byToken = eq(tokens.accessTokenHash, sha256(accessToken));

  expect(await verifyAccessToken(bearer)).toMatchObject({ userId, clientId });
  const [first] = await listConnectedAgents(userId);
  expect(first.lastUsedAt).toBeInstanceOf(Date);

  const recent = new Date(Date.now() - 10_000);
  await db.update(tokens).set({ lastUsedAt: recent }).where(byToken);
  expect(await verifyAccessToken(bearer)).toMatchObject({ userId, clientId });
  expect((await listConnectedAgents(userId))[0].lastUsedAt).toEqual(recent);

  const older = new Date(Date.now() - 120_000);
  await db.update(tokens).set({ lastUsedAt: older }).where(byToken);
  expect(await verifyAccessToken(bearer)).toMatchObject({ userId, clientId });
  expect((await listConnectedAgents(userId))[0].lastUsedAt!.getTime()).toBeGreaterThan(recent.getTime());
});

it("includes refreshable connections and skips unusable grants and clients with consent only", async () => {
  const { userId } = await newUser();
  const clientId = await newClient(" ");
  const staleId = await newClient("Expired");
  const stale = await connect(userId, staleId);
  const live = await connect(userId, clientId);
  await authorization(userId, await newClient("Pending"));
  const tokens = schema.oauthTokens;
  const expired = new Date(Date.now() - 60_000);
  await db.update(tokens).set({ expiresAt: expired })
    .where(eq(tokens.accessTokenHash, sha256(live.access_token)));
  await db.update(tokens).set({ expiresAt: expired, createdAt: new Date(Date.now() - 31 * 86400_000) })
    .where(eq(tokens.accessTokenHash, sha256(stale.access_token)));

  expect(await verifyAccessToken(`Bearer ${live.access_token}`)).toBeNull();
  expect(await listConnectedAgents(userId)).toEqual([{
    clientId, name: "Unnamed agent", connectedAt: expect.any(Date), scopes: ["brand:read"], lastUsedAt: null,
  }]);
});

it("revokes only the signed-in account's grants and outstanding codes and makes the next MCP call return 401", async () => {
  const owner = await newUser();
  const other = await newUser();
  const clientId = await newClient();
  const first = await connect(owner.userId, clientId);
  const second = await connect(owner.userId, clientId);
  const otherGrant = await connect(other.userId, clientId);
  const unrelatedGrant = await connect(owner.userId, await newClient());
  const pending = await authorization(owner.userId, clientId);

  vi.mocked(requireCtx).mockResolvedValue(owner);
  expect(await revokeConnectedAgentAction(clientId)).toBeNull();
  expect(await revokeConnectedAgentAction(clientId)).toBeNull();
  expect(revalidatePath).toHaveBeenCalledWith("/settings");
  expect(await db.query.oauthTokens.findMany({
    where: and(eq(schema.oauthTokens.userId, owner.userId), eq(schema.oauthTokens.clientId, clientId)),
  })).toEqual([]);
  for (const grant of [first, second]) {
    const response = await initialize(grant.access_token);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "invalid_token" });
    expect(await refresh(clientId, grant.refresh_token)).toEqual({ error: "invalid_grant" });
  }
  expect(await exchangeToken(pending, null)).toEqual({ error: "invalid_grant" });
  expect(await initialize(otherGrant.access_token)).toHaveProperty("status", 200);
  expect(await initialize(unrelatedGrant.access_token)).toHaveProperty("status", 200);
  expect(await initialize((await connect(owner.userId, clientId)).access_token)).toHaveProperty("status", 200);
});

it("leaves no usable credentials when revoke races a refresh and a code exchange", async () => {
  const user = await newUser();
  const clientId = await newClient();
  const grant = await connect(user.userId, clientId);
  const pending = await authorization(user.userId, clientId);
  vi.mocked(requireCtx).mockResolvedValue(user);

  const [rotation, exchange, revoked] = await Promise.all([
    refresh(clientId, grant.refresh_token),
    exchangeToken(pending, null),
    revokeConnectedAgentAction(clientId),
  ]);

  expect(revoked).toBeNull();
  for (const result of [grant, rotation, exchange]) {
    if ("access_token" in result && result.access_token) {
      expect(await initialize(result.access_token)).toHaveProperty("status", 401);
    }
  }
  expect(await listConnectedAgents(user.userId)).toEqual([]);
});
