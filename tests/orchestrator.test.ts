import { afterAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, schema, sql } from "@/db";
import { mentionsGap, PRODUCT_LINE_MAX, runChatTurn, type ChatEvent } from "@/lib/agent/orchestrator";
import { streamCompletion } from "@/lib/openrouter";
import { createBrand } from "@/lib/services/brands";
import { appendMessage, ensureConversation } from "@/lib/services/conversations";
import { acceptInvite, getOrCreateInvite } from "@/lib/services/invites";
import { addLaneTask, claimLane, listLanes } from "@/lib/services/lanes";
import { upsertProduct } from "@/lib/services/products";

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
  expect(state).toContain("Gaps to raise now (not mentioned yet in this conversation; end your reply with one sentence about them, see Team gaps): nobody owns Research.");
  expect(state).not.toContain("Gaps already raised");
  const research = (await listLanes(ctx, brand.id))[1];
  expect(events.at(-1)).toMatchObject({ type: "done", message: { content: callout, attachments: { gapsRaised: [`lane:${research.id}`] } } });

  // A long conversation: the flag is remembered past the 40 messages the model sees.
  for (let i = 0; i < 45; i++) {
    await appendMessage(conversation.id, { role: i % 2 ? "assistant" : "user", content: `Filler ${i}`, authorId: i % 2 ? undefined : founder.id });
  }
  const reply = (text: string) =>
    complete.mockImplementationOnce(async (_input, onText) => {
      onText(text);
      return { content: text, finishReason: "stop", toolCalls: [] };
    });
  const turn = async (text: string) => {
    await runChatTurn({ ctx, brandId: brand.id, conversationId: conversation.id, text, emit: () => {} });
    return String(complete.mock.calls.at(-1)?.[0].messages.at(-1)?.content);
  };
  reply("Noted.");
  const second = await turn("Price is $42.");
  expect(second).toContain("1 other gap was already raised in this conversation: don't bring it up again unless someone asks who owns what.");
  expect(second).toContain("- Research: unowned. Open tasks: none");
  expect(second).not.toContain("nobody owns Research");
  expect(second).not.toContain("Gaps to raise now");

  // A new gap (Sourcing has open work and no owner) is raised on its own; Research stays raised.
  await addLaneTask(ctx, (await listLanes(ctx, brand.id))[3].id, "Get 3 bottle quotes");
  reply("Noted, the price is set.");
  const third = await turn("Anything else?");
  expect(third).toContain("): nobody owns Sourcing.");
  expect(third).toContain("1 other gap was already raised");
  expect(third).not.toContain("nobody owns Research");

  // That reply didn't mention Sourcing, so it isn't recorded as raised and is asked for again.
  reply("Sourcing has no owner yet and it already has a quotes task. Priya, want to claim it?");
  const fourth = await turn("Ok.");
  expect(fourth).toContain("Gaps to raise now");
  expect(fourth).toContain("): nobody owns Sourcing.");
  const rows = await db.select().from(schema.messages).where(eq(schema.messages.conversationId, conversation.id));
  expect(rows.flatMap((m) => m.attachments.gapsRaised ?? []).sort()).toEqual(
    [`lane:${research.id}`, `lane:${(await listLanes(ctx, brand.id))[3].id}`].sort(),
  );
});

describe("mentionsGap", () => {
  const product = { lane: "Product" };
  const quotes = { lane: "Sourcing", task: "Get 3 bottle quotes" };

  it("counts a sentence that names the lane and says nobody owns it", () => {
    for (const reply of [
      "Product lane still needs an owner. Priya could take it.",
      "Nobody has claimed Product yet.",
      "Heads up: Product has no owner.",
      "The Product lane is unassigned, want to take it?",
      "Product isn't claimed yet.",
    ]) {
      expect(mentionsGap(reply, product), reply).toBe(true);
    }
  });

  it("counts a sentence that names the task or lane and says it has stalled", () => {
    for (const reply of [
      '"Get 3 bottle quotes" has been stuck for 9 days.',
      "Sourcing has stalled: nothing ticked in a while.",
      "The bottle task in Sourcing has been open for over a week.",
      '"Get 3 bottle quotes" is overdue.',
    ]) {
      expect(mentionsGap(reply, quotes), reply).toBe(true);
    }
  });

  // Regressions: these name the lane or task without flagging the gap, so the gap stays unraised.
  it("doesn't count a lane that's only named", () => {
    for (const reply of [
      "Got it, you own Positioning.", // a claim, seen in live testing
      "That's a Product lane decision.", // seen in live testing
      "Your product sounds great. Who owns the brief?",
      "Priya owns Product now.",
      "Let's claim shelf space for the product.",
      "Product is next. Nobody owns the price yet.", // the ownership words are about something else
      "Nobody owns that yet. Product looks good.", // split across sentences
    ]) {
      expect(mentionsGap(reply, product), reply).toBe(false);
    }
  });

  it("doesn't count a task that's only named", () => {
    for (const reply of [
      '"Get 3 bottle quotes" is done.',
      '"Get 3 bottle quotes" is due next week.',
      "Sourcing comes later this week.",
      "Sourcing should take about 3 days.",
      '"Get 3 bottle quotes" is in Sourcing. It has stalled.', // stall word in a different sentence
    ]) {
      expect(mentionsGap(reply, quotes), reply).toBe(false);
    }
  });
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

it("lists the brand's saved products in brand_state with their ids", async () => {
  const [user] = await db.insert(schema.users).values({ email: `products-state-${randomUUID()}@test.dev` }).returning();
  const ctx = { userId: user.id, role: "user" as const };
  const brand = await createBrand(ctx, { name: "Products state" });
  const conversation = await ensureConversation(ctx, brand.id, "web");
  if (!conversation) throw new Error("Could not create the test conversation");
  const complete = vi.mocked(streamCompletion);
  const turn = async () => {
    complete.mockReset();
    complete.mockResolvedValueOnce({ content: "Hi.", finishReason: "stop", toolCalls: [] });
    await runChatTurn({ ctx, brandId: brand.id, conversationId: conversation.id, text: "Hi", emit: () => {} });
    return String(complete.mock.calls[0][0].messages.at(-1)?.content);
  };

  expect(await turn()).toContain("Products:\n(none saved yet)");
  const oil = await upsertProduct(ctx, brand.id, { name: "Scalp oil", materials: "Jojoba", targetMoq: 500 });
  expect(await turn()).toContain(`Products:\n- Scalp oil — materials: Jojoba; MOQ 500 units [${oil.id}]\n`);

  // A long record is clipped there; list_products has the rest.
  await upsertProduct(ctx, brand.id, { productId: oil.id, description: "x".repeat(2000) });
  const line = (await turn()).split("\n").find((l) => l.includes(oil.id))!;
  expect(line).toContain("… (more in list_products)");
  expect(line.length).toBeLessThan(PRODUCT_LINE_MAX + 80);
});
