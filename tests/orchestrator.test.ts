import { afterAll, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, schema, sql } from "@/db";
import { runChatTurn, type ChatEvent } from "@/lib/agent/orchestrator";
import { streamCompletion } from "@/lib/openrouter";
import { createBrand } from "@/lib/services/brands";
import { ensureConversation } from "@/lib/services/conversations";
import { acceptInvite, getOrCreateInvite } from "@/lib/services/invites";
import { addLaneTask, claimLane, listLanes } from "@/lib/services/lanes";

vi.mock(import("@/lib/openrouter"), async (importOriginal) => ({
  ...await importOriginal(),
  chatProvider: () => "openrouter",
  streamCompletion: vi.fn(),
}));

afterAll(async () => {
  await sql.end();
});

it("exposes lane tools in web chat and uses the active brand for tool calls", async () => {
  const ownerEmailName = `web-lanes-${randomUUID()}`;
  const teammateEmailName = `teammate-${randomUUID()}`;
  const [user, teammate] = await db.insert(schema.users).values([
    { name: " ", email: `${ownerEmailName}@test.dev` },
    { name: "", email: `${teammateEmailName}@test.dev` },
  ]).returning();
  const ctx = { userId: user.id, role: "user" as const };
  const active = await createBrand(ctx, { name: "Active brand" });
  const other = await createBrand(ctx, { name: "Other brand" });
  const { token } = await getOrCreateInvite(ctx, active.id);
  await acceptInvite({ userId: teammate.id, role: "user" }, token);
  const conversation = await ensureConversation(ctx, active.id, "web");
  if (!conversation) throw new Error("Could not create the test conversation");
  const [activeLane] = await listLanes(ctx, active.id);
  const [otherLane] = await listLanes(ctx, other.id);

  const complete = vi.mocked(streamCompletion);
  complete.mockResolvedValueOnce({
    content: "",
    finishReason: "tool_calls",
    toolCalls: [
      { id: "list", type: "function", function: { name: "list_lanes", arguments: "{}" } },
      { id: "claim", type: "function", function: { name: "claim_lane", arguments: JSON.stringify({ laneId: activeLane.id }) } },
      {
        id: "wrong-brand",
        type: "function",
        function: { name: "claim_lane", arguments: JSON.stringify({ brandId: other.id, laneId: otherLane.id }) },
      },
    ],
  });
  complete.mockImplementationOnce(async (_input, onText) => {
    onText("The Positioning lane is yours.");
    return { content: "The Positioning lane is yours.", finishReason: "stop", toolCalls: [] };
  });

  const events: ChatEvent[] = [];
  await runChatTurn({
    ctx,
    brandId: active.id,
    conversationId: conversation.id,
    text: "Show my lanes and claim Positioning.",
    emit: (event) => events.push(event),
  });

  expect(complete).toHaveBeenCalledTimes(2);
  const [{ tools, messages: initialMessages }] = complete.mock.calls[0];
  expect(initialMessages.find(({ role, content }) => role === "user" && content.includes("<brand_state>"))?.content).toContain(
    `Team: ${ownerEmailName} (owner), ${teammateEmailName}. This turn is from ${ownerEmailName}.`,
  );
  const schemas = {
    list_lanes: [],
    claim_lane: ["laneId"],
    release_lane: ["laneId"],
    add_task: ["laneId", "title"],
    update_task: ["taskId", "done"],
  };
  for (const [name, properties] of Object.entries(schemas)) {
    const matches = tools.filter((tool) => tool.function.name === name);
    expect(matches).toHaveLength(1);
    const input = matches[0].function.parameters as { properties: Record<string, unknown>; required?: string[] };
    expect(Object.keys(input.properties)).toEqual(properties);
    expect(input.required ?? []).toEqual(properties);
  }

  const [{ messages }] = complete.mock.calls[1];
  const [list, claim, rejected] = messages.filter((message) => message.role === "tool");
  const [listHeadline, ...listJson] = list.content.split("\n");
  expect(listHeadline).toBe("4 lanes, 0 claimed. Needs an owner: Positioning, Product.");
  expect(JSON.parse(listJson.join("\n"))[0]).toMatchObject({ id: activeLane.id, brandId: active.id });
  const [claimHeadline, ...claimJson] = claim.content.split("\n");
  expect(claimHeadline).toBe("You own the Positioning lane.");
  expect(JSON.parse(claimJson.join("\n"))).toMatchObject({ id: activeLane.id, brandId: active.id, ownerId: user.id });
  expect(rejected.content).toBe("Error: Lane not found");
  expect((await listLanes(ctx, active.id))[0].ownerId).toBe(user.id);
  expect((await listLanes(ctx, other.id))[0].ownerId).toBeNull();
  expect(events.at(-1)).toMatchObject({ type: "done" });
});

it("puts lanes and the one unowned lane in brand_state, and the agent's callout reaches the thread", async () => {
  const stamp = randomUUID();
  const [founder, priya] = await db
    .insert(schema.users)
    .values([{ email: `gap-founder-${stamp}@test.dev`, name: "Asha" }, { email: `gap-priya-${stamp}@test.dev`, name: "Priya" }])
    .returning();
  const ctx = { userId: founder.id, role: "user" as const };
  const brand = await createBrand(ctx, { name: "Gap brand" });
  await acceptInvite({ userId: priya.id, role: "user" }, (await getOrCreateInvite(ctx, brand.id)).token);
  // Validate needs Positioning, Research and Product. Leave Research unowned.
  await db.update(schema.brands).set({ stage: "validate" }).where(eq(schema.brands.id, brand.id));
  const [positioning, , product] = await listLanes(ctx, brand.id);
  await claimLane(ctx, positioning.id);
  await claimLane({ userId: priya.id, role: "user" }, product.id);
  const conversation = await ensureConversation(ctx, brand.id, "web");
  if (!conversation) throw new Error("Could not create the test conversation");

  const callout = "Nobody owns Research yet, and validating needs it. Priya or Asha, want to claim it?";
  const complete = vi.mocked(streamCompletion);
  complete.mockReset();
  complete.mockImplementationOnce(async (_input, onText) => {
    onText(callout);
    return { content: callout, finishReason: "stop", toolCalls: [] };
  });

  const events: ChatEvent[] = [];
  await runChatTurn({ ctx, brandId: brand.id, conversationId: conversation.id, text: "What's next?", emit: (e) => events.push(e) });

  const [{ messages }] = complete.mock.calls[0];
  expect(messages[0].content).toContain("## Team gaps");
  const state = String(messages.at(-1)?.content);
  expect(state).toContain("- Positioning: Asha. Open tasks: none");
  expect(state).toContain("- Research: unowned (needs an owner). Open tasks: none");
  expect(state).toContain("- Product: Priya. Open tasks: none");
  expect(state).toContain("- Sourcing: unowned. Open tasks: none");
  expect(state).toContain("Gaps: nobody owns Research. Not raised yet in this conversation");
  expect(events.at(-1)).toMatchObject({ type: "done", message: { content: callout, attachments: { gapsRaised: "nobody owns Research" } } });

  // Next turn, same gap: the server tells the agent it's already raised, whatever the model would do.
  complete.mockResolvedValueOnce({ content: "Noted.", finishReason: "stop", toolCalls: [] });
  await runChatTurn({ ctx, brandId: brand.id, conversationId: conversation.id, text: "Price is $42.", emit: () => {} });
  const second = String(complete.mock.calls[1][0].messages.at(-1)?.content);
  expect(second).toContain("Gaps: nobody owns Research. Already raised in this conversation");

  // The gap list changes (Sourcing now has open work and no owner): it's flagged again.
  await addLaneTask(ctx, (await listLanes(ctx, brand.id))[3].id, "Get 3 bottle quotes");
  complete.mockResolvedValueOnce({ content: "Noted.", finishReason: "stop", toolCalls: [] });
  await runChatTurn({ ctx, brandId: brand.id, conversationId: conversation.id, text: "Anything else?", emit: () => {} });
  const third = String(complete.mock.calls[2][0].messages.at(-1)?.content);
  expect(third).toContain("Gaps: nobody owns Research, Sourcing. Not raised yet in this conversation");
});

it("doesn't track gaps for a solo founder", async () => {
  const [user] = await db.insert(schema.users).values({ email: `gap-solo-${randomUUID()}@test.dev` }).returning();
  const ctx = { userId: user.id, role: "user" as const };
  const brand = await createBrand(ctx, { name: "Solo brand" });
  const conversation = await ensureConversation(ctx, brand.id, "web");
  if (!conversation) throw new Error("Could not create the test conversation");
  const complete = vi.mocked(streamCompletion);
  complete.mockReset();
  complete.mockResolvedValueOnce({ content: "Hi.", finishReason: "stop", toolCalls: [] });

  await runChatTurn({ ctx, brandId: brand.id, conversationId: conversation.id, text: "Hi", emit: () => {} });

  const state = String(complete.mock.calls[0][0].messages.at(-1)?.content);
  expect(state).toContain("Gaps: not tracked for a solo founder.");
  expect(state).not.toContain("needs an owner");
});
