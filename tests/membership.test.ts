import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import Home from "@/app/(app)/page";
import { leaveBrandAction, removeBrandMemberAction, transferBrandOwnershipAction } from "@/app/actions";
import { GET as getEvents } from "@/app/api/brands/[id]/events/route";
import { GET as getState } from "@/app/api/brands/[id]/state/route";
import { POST as postChat } from "@/app/api/chat/route";
import { POST as postMcp } from "@/app/api/mcp/route";
import { TeamTab } from "@/components/team-tab";
import { db, listenSql, schema, sql } from "@/db";
import * as orchestrator from "@/lib/agent/orchestrator";
import { BuilderError, resetFakeBuilder } from "@/lib/builder/client";
import { jobType } from "@/lib/jobs/registry";
import { createAuthCode, exchangeToken, registerClient } from "@/lib/oauth";
import { getCtx, requireCtx } from "@/lib/session";
import { getBrandState } from "@/lib/services/brand-state";
import { createBrand, getBrand, leaveBrand, listBrands, listMembers, removeBrandMember, transferBrandOwnership } from "@/lib/services/brands";
import { getBrandBrief, updateBrandBrief } from "@/lib/services/brief";
import { ensureBuilderBrand } from "@/lib/services/builder-sync";
import { appendMessage, ensureConversation } from "@/lib/services/conversations";
import type { Ctx } from "@/lib/services/context";
import * as events from "@/lib/services/events";
import { createSharePage, getPublicPage } from "@/lib/services/feedback";
import { acceptInvite, getOrCreateInvite, previewInvite, resetInvite } from "@/lib/services/invites";
import { approveJob, quoteJob } from "@/lib/services/jobs";
import { addLaneTask, claimLane, listLanes, setLaneTaskDone } from "@/lib/services/lanes";

vi.mock(import("@/auth"), () => ({ REFERRAL_COOKIE: "vybd_ref" as const, signIn: vi.fn(), signOut: vi.fn() }));
vi.mock(import("@/lib/session"), () => ({ requireCtx: vi.fn(), getCtx: vi.fn() }));

const base = "http://localhost:3000";
let owner: Ctx;
let teammate: Ctx;
let otherMember: Ctx;
let outsider: Ctx;
let operator: Ctx;

beforeAll(async () => {
  const users = await db.insert(schema.users).values([
    ...["Owner", "Priya", "Taylor", "Outsider"].map((name) => ({ name, email: `${randomUUID()}@test.dev` })),
    { role: "operator", name: "Operator", email: `${randomUUID()}@test.dev` },
  ]).returning();
  [owner, teammate, otherMember, outsider, operator] = users.map(({ id, role }) => ({ userId: id, role }));
});

afterAll(async () => {
  await Promise.all([sql.end(), listenSql.end()]);
});

async function teamBrand(...members: Ctx[]) {
  const brand = await createBrand(owner, {});
  const { token } = await getOrCreateInvite(owner, brand.id);
  for (const member of members) await acceptInvite(member, token);
  return { brand, token };
}

function brandRoute(brandId: string) {
  return { params: Promise.resolve({ id: brandId }) };
}

async function state(brandId: string) {
  return getState(new Request(`${base}/api/brands/${brandId}/state`), brandRoute(brandId));
}

function operationGate() {
  const entered = Promise.withResolvers<void>();
  const resumed = Promise.withResolvers<void>();
  return {
    entered: entered.promise,
    resume: resumed.resolve,
    async wait() {
      entered.resolve();
      await resumed.promise;
    },
  };
}

it("removes a member, preserves their work and attribution, and revokes only this brand's links and access", async () => {
  const { brand, token } = await teamBrand(teammate);
  const { brand: other, token: otherToken } = await teamBrand(teammate);
  const [lane, secondLane] = await listLanes(teammate, brand.id);
  const [otherLane] = await listLanes(teammate, other.id);
  await claimLane(teammate, lane.id);
  await claimLane(teammate, secondLane.id);
  await claimLane(teammate, otherLane.id);
  const task = await addLaneTask(teammate, lane.id, "Interview buyers");
  await setLaneTaskDone(teammate, task.id, true);
  const conversation = await ensureConversation(teammate, brand.id);
  const message = await appendMessage(conversation!.id, { role: "user", content: "Three interviews complete.", authorId: teammate.userId });
  await updateBrandBrief(teammate, brand.id, { customer: "New parents" }, "chat");

  vi.mocked(requireCtx).mockResolvedValue(owner);
  expect((await removeBrandMemberAction({ brandId: brand.id, userId: teammate.userId })).ok).toBe(true);
  expect((await listBrands(teammate)).map(({ id }) => id)).toContain(other.id);
  expect((await listBrands(teammate)).map(({ id }) => id)).not.toContain(brand.id);
  const lanes = await listLanes(owner, brand.id);
  expect(lanes.every(({ ownerId }) => ownerId === null)).toBe(true);
  expect(lanes[0].tasks).toMatchObject([{ id: task.id, done: true, doneBy: teammate.userId }]);
  expect((await listLanes(teammate, other.id))[0].ownerId).toBe(teammate.userId);
  expect(await db.query.briefVersions.findMany({ where: eq(schema.briefVersions.brandId, brand.id) }))
    .toEqual(expect.arrayContaining([expect.objectContaining({ authorId: teammate.userId })]));
  expect(await previewInvite(token)).toEqual({ status: "expired" });
  expect(await previewInvite(otherToken)).toMatchObject({ status: "ok" });
  await expect(acceptInvite(teammate, token)).rejects.toThrow(/expired/);
  expect((await getOrCreateInvite(owner, brand.id)).token).not.toBe(token);

  vi.mocked(getCtx).mockResolvedValue(owner);
  const ownerState = await (await state(brand.id)).json();
  expect(ownerState.members).toHaveLength(1);
  expect(ownerState.messages).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: message.id, authorId: teammate.userId }),
  ]));
  expect(ownerState.formerMessageAuthors).toContainEqual({ userId: teammate.userId, name: "Priya", image: null });

  vi.mocked(getCtx).mockResolvedValue(teammate);
  expect((await state(brand.id)).status).toBe(403);
  expect((await state(other.id)).status).toBe(200);
  expect((await postChat(new Request(`${base}/api/chat`, {
    method: "POST", body: JSON.stringify({ brandId: brand.id, text: "Still here?" }),
  }))).status).toBe(403);
});

it("lets a member leave without revoking the invite and prevents the owner from leaving or removing themselves", async () => {
  const { brand, token } = await teamBrand(teammate);
  const [lane] = await listLanes(teammate, brand.id);
  await claimLane(teammate, lane.id);
  vi.mocked(requireCtx).mockResolvedValue(teammate);
  expect((await leaveBrandAction(brand.id)).ok).toBe(true);
  expect((await listLanes(owner, brand.id))[0].ownerId).toBeNull();
  expect(await previewInvite(token)).toMatchObject({ status: "ok" });
  expect(await acceptInvite(teammate, token)).toMatchObject({ joined: true });

  vi.mocked(requireCtx).mockResolvedValue(owner);
  expect(await leaveBrandAction(brand.id)).toMatchObject({ ok: false, error: expect.stringMatching(/transfer ownership/i) });
  expect(await removeBrandMemberAction({ brandId: brand.id, userId: owner.userId })).toMatchObject({ ok: false });
});

it.each(["leave", "removal"])("shows the empty state after last-brand %s without creating a brand", async (departure) => {
  const [user] = await db.insert(schema.users).values({ email: `${randomUUID()}@test.dev` }).returning();
  const member: Ctx = { userId: user.id, role: user.role };
  const { brand } = await teamBrand(member);
  if (departure === "leave") await leaveBrand(member, brand.id);
  else await removeBrandMember(owner, brand.id, member.userId);

  vi.mocked(requireCtx).mockResolvedValue(member);
  const html = renderToStaticMarkup(await Home());
  expect(html).toContain("No brands yet");
  expect(html).toContain("Create a brand");
  expect(await listBrands(member)).toEqual([]);
  expect(await db.query.brands.findFirst({ where: eq(schema.brands.ownerId, member.userId) })).toBeUndefined();
});

it("transfers ownership to an existing member and moves owner permissions without changing lanes or the invite", async () => {
  const { brand, token } = await teamBrand(teammate);
  const [lane, secondLane] = await listLanes(teammate, brand.id);
  await claimLane(teammate, lane.id);
  await claimLane(owner, secondLane.id);
  const job = await quoteJob(owner, brand.id, "market_snapshot");
  vi.mocked(requireCtx).mockResolvedValue(owner);
  expect((await transferBrandOwnershipAction({ brandId: brand.id, userId: teammate.userId })).ok).toBe(true);
  expect((await getBrand(owner, brand.id)).ownerId).toBe(teammate.userId);
  expect(await getOrCreateInvite(teammate, brand.id)).toMatchObject({ token });
  expect((await listLanes(owner, brand.id)).slice(0, 2).map(({ ownerId }) => ownerId)).toEqual([teammate.userId, owner.userId]);
  const roles = await db.query.brandMembers.findMany({ where: eq(schema.brandMembers.brandId, brand.id) });
  expect(roles.map(({ userId, role }) => ({ userId, role }))).toEqual(expect.arrayContaining([
    { userId: owner.userId, role: "member" }, { userId: teammate.userId, role: "owner" },
  ]));
  await expect(resetInvite(owner, brand.id)).rejects.toMatchObject({ status: 403 });
  await expect(approveJob(owner, job.id)).rejects.toMatchObject({ status: 403 });
  await expect(approveJob(teammate, job.id)).resolves.toMatchObject({ job: { status: "in_progress" } });
  await expect(leaveBrand(owner, brand.id)).resolves.toBeUndefined();
  await expect(getBrand(owner, brand.id)).rejects.toMatchObject({ status: 403 });
});

it("rejects cross-brand and unauthorized targets and blocks transfer for a linked brand", async () => {
  const { brand } = await teamBrand(teammate);
  await teamBrand(outsider);
  for (const actor of [teammate, outsider, operator]) {
    await expect(removeBrandMember(actor, brand.id, teammate.userId)).rejects.toMatchObject({ status: 403 });
    await expect(transferBrandOwnership(actor, brand.id, teammate.userId)).rejects.toMatchObject({ status: 403 });
  }
  await expect(leaveBrand(outsider, brand.id)).rejects.toMatchObject({ status: 403 });
  await expect(removeBrandMember(owner, brand.id, outsider.userId)).rejects.toMatchObject({ status: 409 });
  await expect(transferBrandOwnership(owner, brand.id, outsider.userId)).rejects.toMatchObject({ status: 409 });
  await expect(transferBrandOwnership(owner, brand.id, owner.userId)).rejects.toMatchObject({ status: 409 });
  const originalMembers = await listMembers(brand.id);
  await db.update(schema.brands).set({ builderBrandId: randomUUID() }).where(eq(schema.brands.id, brand.id));
  await expect(transferBrandOwnership(owner, brand.id, teammate.userId)).rejects.toThrow("linked to Brand Builder");
  expect((await getBrand(owner, brand.id)).ownerId).toBe(owner.userId);
  expect(await listMembers(brand.id)).toEqual(originalMembers);
});

it("explains the linked transfer restriction in Team while keeping owner removal available", async () => {
  const { brand } = await teamBrand(teammate);
  async function team() {
    return renderToStaticMarkup(createElement(TeamTab, {
      state: await getBrandState(owner, brand.id),
      onRefresh: async () => {},
      onInvite: () => {},
      onLeave: () => {},
      refreshFailed: false,
    }));
  }
  expect(await team()).toContain('aria-label="Transfer ownership to Priya"');
  await db.update(schema.brands).set({ builderBrandId: randomUUID() }).where(eq(schema.brands.id, brand.id));
  const linked = await team();
  expect(linked).not.toContain('aria-label="Transfer ownership to Priya"');
  expect(linked).toContain("Ownership transfer is unavailable for brands linked to Brand Builder.");
  expect(linked).toContain('aria-label="Remove Priya"');
});

it("does not attach a Builder brand provisioned under a concurrently demoted owner", async () => {
  const { brand } = await teamBrand(teammate);
  vi.stubEnv("BUILDER_MODE", "fake");
  const builder = resetFakeBuilder();
  const create = builder.createBrand.bind(builder);
  let entered!: () => void;
  let resume!: () => void;
  const creating = new Promise<void>((resolve) => { entered = resolve; });
  const paused = new Promise<void>((resolve) => { resume = resolve; });
  vi.spyOn(builder, "createBrand").mockImplementationOnce(async (...args) => {
    entered();
    await paused;
    return create(...args);
  });
  try {
    const provisioning = ensureBuilderBrand(brand.id);
    const rejected = expect(provisioning).rejects.toThrow("ownership changed");
    await creating;
    await transferBrandOwnership(owner, brand.id, teammate.userId);
    resume();
    await rejected;
    expect((await getBrand(teammate, brand.id)).builderBrandId).toBeNull();
    const linked = await ensureBuilderBrand(brand.id);
    expect(builder.brands.get(linked.builderBrandId)?.owner).toBe(linked.actAs);
    expect(linked.actAs).toBe((await db.query.users.findFirst({ where: eq(schema.users.id, teammate.userId) }))?.builderUserId);
  } finally {
    resume();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  }
});

it("rolls back lane release and membership deletion when invite revocation fails", async () => {
  const { brand, token } = await teamBrand(teammate);
  const [lane] = await listLanes(teammate, brand.id);
  await claimLane(teammate, lane.id);
  await sql`
    create function c5_reject_invite_change() returns trigger language plpgsql as $$
    begin
      raise exception 'test invite update failed';
    end;
    $$
  `;
  await sql`create trigger c5_reject_invite_change before update on invites for each row execute function c5_reject_invite_change()`;
  try {
    await expect(removeBrandMember(owner, brand.id, teammate.userId)).rejects.toMatchObject({
      cause: expect.objectContaining({ message: "test invite update failed" }),
    });
    expect((await listLanes(teammate, brand.id))[0].ownerId).toBe(teammate.userId);
    expect(await previewInvite(token)).toMatchObject({ status: "ok" });
  } finally {
    await sql`drop trigger c5_reject_invite_change on invites`;
    await sql`drop function c5_reject_invite_change()`;
  }
});

it("rolls back both member roles when the brand ownership update fails", async () => {
  const { brand, token } = await teamBrand(teammate);
  const originalMembers = await listMembers(brand.id);
  await sql`
    create function c5_reject_owner_change() returns trigger language plpgsql as $$
    begin
      raise exception 'test owner update failed';
    end;
    $$
  `;
  await sql`create trigger c5_reject_owner_change before update of owner_id on brands for each row execute function c5_reject_owner_change()`;
  try {
    await expect(transferBrandOwnership(owner, brand.id, teammate.userId)).rejects.toMatchObject({
      cause: expect.objectContaining({ message: "test owner update failed" }),
    });
    expect((await getBrand(owner, brand.id)).ownerId).toBe(owner.userId);
    expect(await listMembers(brand.id)).toEqual(originalMembers);
    expect(await getOrCreateInvite(owner, brand.id)).toMatchObject({ token });
  } finally {
    await sql`drop trigger c5_reject_owner_change on brands`;
    await sql`drop function c5_reject_owner_change()`;
  }
});

it("prevents a publisher waiting on the brand from publishing after removal commits", async () => {
  const { brand } = await teamBrand(teammate);
  const gate = operationGate();
  const emit = events.emitBrandEvent;
  const notification = vi.spyOn(events, "emitBrandEvent").mockImplementation(async (...args) => {
    if (args[0] === brand.id && args[1].type === "membership") await gate.wait();
    await emit(...args);
  });
  const removal = removeBrandMember(owner, brand.id, teammate.userId);
  try {
    await gate.entered;
    const publish = expect(createSharePage(teammate, brand.id)).rejects.toMatchObject({ status: 403 });
    await expect.poll(async () => {
      const [row] = await sql<{ waiting: boolean }[]>`
        select exists (
          select 1 from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock' and query like '%"brands"%'
        ) as waiting
      `;
      return row.waiting;
    }).toBe(true);
    gate.resume();
    await removal;
    await publish;
    expect(await getPublicPage(brand.slug)).toBeNull();
    expect((await getBrand(owner, brand.id)).stage).toBe(brand.stage);
  } finally {
    gate.resume();
    await removal;
    notification.mockRestore();
  }
});

it("does not return a private brief when access is revoked during the Builder read", async () => {
  const { brand } = await teamBrand(teammate);
  await updateBrandBrief(owner, brand.id, { openQuestions: ["Private question"] }, "user_edit");
  vi.stubEnv("BUILDER_MODE", "fake");
  const builder = resetFakeBuilder();
  const gate = operationGate();
  const getBrief = builder.getBrief.bind(builder);
  const suspended = vi.spyOn(builder, "getBrief").mockImplementationOnce(async (...args) => {
    await gate.wait();
    return getBrief(...args);
  });
  try {
    const read = expect(getBrandBrief(teammate, brand.id)).rejects.toMatchObject({ status: 403 });
    await gate.entered;
    await removeBrandMember(owner, brand.id, teammate.userId);
    gate.resume();
    await read;
    expect((await getBrandBrief(owner, brand.id)).fields.openQuestions).toEqual(["Private question"]);
  } finally {
    gate.resume();
    suspended.mockRestore();
    vi.unstubAllEnvs();
  }
});

it("does not save a quote when access is revoked during a job precheck", async () => {
  const { brand } = await teamBrand(teammate);
  const gate = operationGate();
  const precheck = vi.spyOn(jobType("brand_research"), "precheck").mockImplementationOnce(() => gate.wait());
  try {
    const quote = expect(quoteJob(teammate, brand.id, "brand_research")).rejects.toMatchObject({ status: 403 });
    await gate.entered;
    await leaveBrand(teammate, brand.id);
    gate.resume();
    await quote;
    expect(await db.query.jobs.findMany({ where: eq(schema.jobs.brandId, brand.id) })).toEqual([]);
  } finally {
    gate.resume();
    precheck.mockRestore();
  }
});

it("serializes competing transfer/removal, and leaves no stale claim or old-link rejoin after removal", async () => {
  const { brand } = await teamBrand(teammate);
  const outcomes = await Promise.allSettled([
    transferBrandOwnership(owner, brand.id, teammate.userId),
    removeBrandMember(owner, brand.id, teammate.userId),
  ]);
  expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
  const roles = await db.query.brandMembers.findMany({ where: eq(schema.brandMembers.brandId, brand.id) });
  const current = await getBrand(owner, brand.id);
  expect(roles.filter(({ role }) => role === "owner").map(({ userId }) => userId)).toEqual([current.ownerId]);

  const { brand: other, token } = await teamBrand(teammate);
  const [lane, secondLane] = await listLanes(teammate, other.id);
  await claimLane(teammate, lane.id);
  const task = await addLaneTask(teammate, lane.id, "Test completed work");
  const attempts = await Promise.allSettled([
    removeBrandMember(owner, other.id, teammate.userId),
    claimLane(teammate, secondLane.id),
    setLaneTaskDone(teammate, task.id, true),
    acceptInvite(teammate, token),
  ]);
  expect(attempts[0].status).toBe("fulfilled");
  const lanes = await listLanes(owner, other.id);
  expect(lanes.every(({ ownerId }) => ownerId === null)).toBe(true);
  expect(lanes[0].tasks[0]).toMatchObject(attempts[2].status === "fulfilled"
    ? { done: true, doneBy: teammate.userId }
    : { done: false, doneBy: null });
  await expect(getBrand(teammate, other.id)).rejects.toMatchObject({ status: 403 });
  await expect(acceptInvite(teammate, token)).rejects.toThrow(/expired/);
});

it("pushes committed roster changes to teammates and closes the removed member's live stream", async () => {
  const { brand } = await teamBrand(teammate, otherMember);
  const controller = new AbortController();
  async function connect(ctx: Ctx) {
    vi.mocked(getCtx).mockResolvedValue(ctx);
    const response = await getEvents(new Request(`${base}/api/brands/${brand.id}/events`, { signal: controller.signal }), brandRoute(brand.id));
    expect(response.status).toBe(200);
    return response.body!.pipeThrough(new TextDecoderStream()).getReader();
  }
  const kept = await connect(otherMember);
  const removed = await connect(teammate);
  try {
    expect((await kept.read()).value).toContain('"ready"');
    expect((await removed.read()).value).toContain('"ready"');
    await transferBrandOwnership(owner, brand.id, otherMember.userId);
    expect((await kept.read()).value).toContain('"membership"');
    expect((await removed.read()).value).toContain('"membership"');
    await removeBrandMember(otherMember, brand.id, teammate.userId);
    expect((await kept.read()).value).toContain('"membership"');
    expect((await removed.read()).value).toBe('data: {"type":"access_lost"}\n\n');
    expect((await removed.read()).done).toBe(true);
    vi.mocked(getCtx).mockResolvedValue(teammate);
    const reconnect = await getEvents(new Request(`${base}/api/brands/${brand.id}/events`), brandRoute(brand.id));
    expect(reconnect.status).toBe(403);
  } finally {
    controller.abort();
  }
});

it.each(["healthy", "unavailable", "recovers"])("revokes an active chat with a %s notification listener", async (listenerState) => {
  const { brand } = await teamBrand(teammate);
  const subscribe = vi.spyOn(listenSql, "listen");
  if (listenerState === "unavailable") subscribe.mockRejectedValue(new Error("LISTEN unavailable"));
  if (listenerState === "recovers") subscribe.mockRejectedValueOnce(new Error("LISTEN unavailable"));
  const run = vi.spyOn(orchestrator, "runChatTurn").mockImplementationOnce(async ({ signal, emit }) => {
    emit({ type: "text", delta: "Before departure" });
    if (!signal?.aborted) {
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
    }
    emit({ type: "text", delta: "After departure" });
  });
  vi.mocked(getCtx).mockResolvedValue(teammate);
  const response = await postChat(new Request(`${base}/api/chat`, {
    method: "POST", body: JSON.stringify({ brandId: brand.id, text: "What’s next?" }),
  }));
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  try {
    expect((await reader.read()).value).toContain("Before departure");
    if (listenerState === "recovers") {
      await expect.poll(() => subscribe.mock.calls.length, { timeout: 3_500 }).toBe(2);
      await expect(subscribe.mock.results[1].value).resolves.toHaveProperty("unlisten");
    }
    await leaveBrand(teammate, brand.id);
    expect((await reader.read()).done).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    run.mockRestore();
    subscribe.mockRestore();
    await reader.cancel();
  }
}, 8_000);

it("denies private MCP tools with an existing and a refreshed token while preserving another brand", async () => {
  const { brand } = await teamBrand(operator);
  const { brand: other } = await teamBrand(operator);
  const job = await quoteJob(owner, brand.id, "market_snapshot");
  const redirectUri = "http://localhost/callback";
  const client = await registerClient({ redirect_uris: [redirectUri] });
  if (!("client_id" in client) || !client.client_id) throw new Error("OAuth client registration failed");
  const verifier = "c5-verifier".repeat(6);
  const code = await createAuthCode({
    clientId: client.client_id, userId: operator.userId, redirectUri, scope: "brand:read",
    codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
  });
  const credentials = await exchangeToken(new URLSearchParams({
    grant_type: "authorization_code", client_id: client.client_id, code, code_verifier: verifier, redirect_uri: redirectUri,
  }), null);
  if (!("access_token" in credentials) || !credentials.access_token || !credentials.refresh_token) throw new Error("OAuth code exchange failed");

  async function call(token: string, name: string, args = {}) {
    const response = await postMcp(new Request(`${base}/api/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }));
    expect(response.ok).toBe(true);
    const { result } = await response.json();
    expect(result).toBeDefined();
    return result;
  }

  expect((await call(credentials.access_token, "list_lanes", { brandId: brand.id })).isError).not.toBe(true);
  expect((await call(credentials.access_token, "get_job", { jobId: job.id })).isError).not.toBe(true);
  await removeBrandMember(owner, brand.id, operator.userId);
  expect((await call(credentials.access_token, "get_job", { jobId: job.id })).isError).toBe(true);
  expect((await call(credentials.access_token, "get_brand_brief", { brandId: brand.id })).isError).toBe(true);
  expect((await call(credentials.access_token, "list_lanes", { brandId: other.id })).isError).not.toBe(true);

  const refreshed = await exchangeToken(new URLSearchParams({
    grant_type: "refresh_token", client_id: client.client_id, refresh_token: credentials.refresh_token,
  }), null);
  if (!("access_token" in refreshed) || !refreshed.access_token) throw new Error("OAuth refresh failed");
  const list = (await call(refreshed.access_token, "list_brands")).content.at(-1).text;
  expect(JSON.parse(list).map(({ id }: { id: string }) => id)).toContain(other.id);
  expect(JSON.parse(list).map(({ id }: { id: string }) => id)).not.toContain(brand.id);
  expect((await call(refreshed.access_token, "list_lanes", { brandId: brand.id })).isError).toBe(true);
});

it("keeps lane writes and concurrent retries moving while Builder calls are in flight", async () => {
  const [from, to] = (await db.insert(schema.users).values(
    ["Outgoing", "Incoming"].map((name) => ({ name, email: `${randomUUID()}@test.dev` })),
  ).returning()).map(({ id, role }) => ({ userId: id, role }));
  vi.stubEnv("BUILDER_MODE", "fake");
  const remote = resetFakeBuilder();
  const provisioning = operationGate();
  const handoff = operationGate();
  let transfer: Promise<void> | undefined;
  try {
    const brand = await createBrand(from, {});
    const { token } = await getOrCreateInvite(from, brand.id);
    await acceptInvite(to, token);
    const [lane] = await listLanes(to, brand.id);
    const upsert = remote.upsertUser.bind(remote);
    vi.spyOn(remote, "upsertUser").mockImplementationOnce(async (input) => {
      await provisioning.wait();
      return upsert(input);
    });
    const apply = remote.transferOwnership.bind(remote);
    const remoteTransfer = vi.spyOn(remote, "transferOwnership").mockImplementationOnce(async (...args) => {
      await handoff.wait();
      return apply(...args);
    });

    transfer = transferBrandOwnership(from, brand.id, to.userId);
    await provisioning.entered;
    let claimed = false;
    const claim = claimLane(to, lane.id).then(() => { claimed = true; });
    await expect.poll(() => claimed, { timeout: 1000 }).toBe(true);
    await claim;

    provisioning.resume();
    await handoff.entered;
    let taskAdded = false;
    const task = addLaneTask(to, lane.id, "Work continues").then(() => { taskAdded = true; });
    await expect.poll(() => taskAdded, { timeout: 1000 }).toBe(true);
    await task;
    await transferBrandOwnership(from, brand.id, to.userId);

    handoff.resume();
    await transfer;
    expect(remoteTransfer).toHaveBeenCalledTimes(2);
    expect(remoteTransfer.mock.calls[0][1].transferId).toBe(remoteTransfer.mock.calls[1][1].transferId);
    expect((await getBrand(to, brand.id)).ownerId).toBe(to.userId);
  } finally {
    provisioning.resume();
    handoff.resume();
    await transfer?.catch(() => {});
    vi.unstubAllEnvs();
  }
});

it.each([
  [404, "not_found"],
  [409, "owner_changed"],
] as const)("clears a definitively rejected Builder handoff (%s %s)", async (status, code) => {
  const [from, target, next] = (await db.insert(schema.users).values(
    ["Outgoing", "Rejected", "Incoming"].map((name) => ({ name, email: `${randomUUID()}@test.dev` })),
  ).returning()).map(({ id, role }) => ({ userId: id, role }));
  vi.stubEnv("BUILDER_MODE", "fake");
  const remote = resetFakeBuilder();
  try {
    const brand = await createBrand(from, {});
    const { token } = await getOrCreateInvite(from, brand.id);
    await acceptInvite(target, token);
    await acceptInvite(next, token);
    const transfer = vi.spyOn(remote, "transferOwnership")
      .mockRejectedValueOnce(new BuilderError("Definitive rejection", status, code));

    await expect(transferBrandOwnership(from, brand.id, target.userId)).rejects.toThrow("rejected the ownership transfer");
    expect(await getBrand(from, brand.id)).toMatchObject({
      ownerId: from.userId, pendingBuilderOwnership: null, builderOwnerTransferId: null,
    });
    const brief = await updateBrandBrief(from, brand.id, { oneLiner: "Editing still works" }, "user_edit");
    expect(brief.fields.oneLiner).toBe("Editing still works");
    await leaveBrand(target, brand.id);
    await transferBrandOwnership(from, brand.id, next.userId);
    expect(transfer.mock.calls[0][1].transferId).not.toBe(transfer.mock.calls[1][1].transferId);
    expect((await getBrand(next, brand.id)).ownerId).toBe(next.userId);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("resumes a linked transfer after an ambiguous response and after a local rollback", async () => {
  const [from, to, third] = (await db.insert(schema.users).values(
    ["Outgoing", "Incoming", "Other"].map((name) => ({ name, email: `${randomUUID()}@test.dev` })),
  ).returning()).map(({ id, role }) => ({ userId: id, role }));
  vi.stubEnv("BUILDER_MODE", "fake");
  const remote = resetFakeBuilder();
  try {
    const brand = await createBrand(from, {});
    const { token } = await getOrCreateInvite(from, brand.id);
    await acceptInvite(to, token);
    await acceptInvite(third, token);
    const link = await ensureBuilderBrand(brand.id);
    await remote.putBrief(link.actAs, link.builderBrandId, { oneLiner: "A durable brief" });
    const handoff = remote.transferOwnership.bind(remote);
    const transfer = vi.spyOn(remote, "transferOwnership").mockImplementationOnce(async (...args) => {
      await handoff(...args);
      throw new Error("Response dropped after Builder committed");
    });

    await expect(transferBrandOwnership(from, brand.id, to.userId)).rejects.toThrow("Retry with the same member");
    const pending = (await getBrand(from, brand.id)).pendingBuilderOwnership;
    expect(pending?.targetUserId).toBe(to.userId);
    expect((await getBrand(from, brand.id)).ownerId).toBe(from.userId);
    expect((await getBrandState(from, brand.id)).pendingOwnershipTargetId).toBe(to.userId);
    await expect(leaveBrand(to, brand.id)).rejects.toThrow("pending ownership transfer");
    await expect(removeBrandMember(from, brand.id, to.userId)).rejects.toThrow("pending ownership transfer");
    await expect(transferBrandOwnership(from, brand.id, third.userId)).rejects.toThrow("pending ownership transfer");

    const notify = vi.spyOn(events, "emitBrandEvent").mockRejectedValueOnce(new Error("Local commit failed"));
    try {
      await expect(transferBrandOwnership(from, brand.id, to.userId)).rejects.toThrow("Local commit failed");
    } finally {
      notify.mockRestore();
    }
    expect((await getBrand(from, brand.id)).pendingBuilderOwnership).toEqual(pending);
    expect(await listMembers(brand.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ userId: from.userId, role: "owner" }),
      expect.objectContaining({ userId: to.userId, role: "member" }),
    ]));

    await transferBrandOwnership(from, brand.id, to.userId);
    expect(transfer.mock.calls.map(([, input]) => input.transferId)).toEqual(Array(3).fill(pending?.id));
    expect(await getBrand(to, brand.id)).toMatchObject({
      ownerId: to.userId,
      builderBrandId: link.builderBrandId,
      builderOwnerTransferId: pending?.id,
      pendingBuilderOwnership: null,
    });
    const next = await ensureBuilderBrand(brand.id);
    expect(await remote.getBrief(next.actAs, next.builderBrandId))
      .toEqual({ version: 1, fields: { oneLiner: "A durable brief" } });
    await expect(remote.getBrief(link.actAs, link.builderBrandId)).rejects.toMatchObject({ status: 404 });
    await leaveBrand(from, brand.id);
    await expect(getBrand(from, brand.id)).rejects.toMatchObject({ status: 403 });
  } finally {
    vi.unstubAllEnvs();
  }
});
