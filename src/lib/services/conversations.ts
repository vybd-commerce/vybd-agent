import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { db, schema, type Transaction } from "@/db";
import type { MessageAttachments } from "@/lib/types";
import { type Ctx, NotFoundError } from "./context";
import { getBrand, memberName, requireBrandMembership, withBrandLock, type Member } from "./brands";
import { emitBrandEvent } from "./events";

export type Message = typeof schema.messages.$inferSelect;

export async function listConversations(ctx: Ctx, brandId: string) {
  await getBrand(ctx, brandId);
  const conversations = await db
    .select()
    .from(schema.conversations)
    .where(eq(schema.conversations.brandId, brandId))
    .orderBy(desc(schema.conversations.createdAt));
  await getBrand(ctx, brandId);
  return conversations;
}

/** Latest conversation on the given channel, creating one if none exists. */
export async function ensureConversation(ctx: Ctx, brandId: string, channel: "web" | "mcp" = "web") {
  return withBrandLock(brandId, async (tx, brand) => {
    await requireBrandMembership(ctx, brand, tx);
    return latestConversation(brand.id, channel, true, tx);
  });
}

export async function latestConversation(brandId: string, channel: "web" | "mcp" = "web", create = false, tx?: Transaction) {
  const connection = tx ?? db;
  const existing = await connection.query.conversations.findFirst({
    where: and(eq(schema.conversations.brandId, brandId), eq(schema.conversations.channel, channel)),
    orderBy: desc(schema.conversations.createdAt),
  });
  if (existing || !create) return existing ?? null;
  const [conv] = await connection.insert(schema.conversations).values({ brandId, channel }).returning();
  return conv;
}

export async function getConversation(ctx: Ctx, conversationId: string) {
  const conv = await db.query.conversations.findFirst({ where: eq(schema.conversations.id, conversationId) });
  if (!conv) throw new NotFoundError("Conversation not found");
  await getBrand(ctx, conv.brandId);
  return conv;
}

export async function listMessages(ctx: Ctx, conversationId: string) {
  const conversation = await getConversation(ctx, conversationId);
  const messages = await db
    .select()
    .from(schema.messages)
    .where(eq(schema.messages.conversationId, conversationId))
    .orderBy(asc(schema.messages.createdAt));
  await getBrand(ctx, conversation.brandId);
  return messages;
}

/** Display profiles for people who contributed to these messages and have since left. */
export async function listFormerMessageAuthors(messages: Message[], members: Member[]) {
  const team = new Set(members.map((member) => member.userId));
  const authorIds = [...new Set(messages.flatMap(({ authorId }) => authorId && !team.has(authorId) ? [authorId] : []))];
  if (!authorIds.length) return [];
  const authors = await db.select({
    userId: schema.users.id,
    name: schema.users.name,
    email: schema.users.email,
    image: schema.users.image,
  }).from(schema.users).where(inArray(schema.users.id, authorIds));
  return authors.map((author) => ({ userId: author.userId, name: memberName(author), image: author.image }));
}

export async function appendMessage(
  conversationId: string,
  input: { role: Message["role"]; content: string; attachments?: MessageAttachments; authorId?: string },
  tx?: Transaction,
) {
  const connection = tx ?? db;
  const [msg] = await connection
    .insert(schema.messages)
    .values({ conversationId, role: input.role, authorId: input.authorId, content: input.content, attachments: input.attachments ?? {} })
    .returning();
  const conv = await connection.query.conversations.findFirst({ where: eq(schema.conversations.id, conversationId) });
  if (conv) await emitBrandEvent(conv.brandId, { type: "message", conversationId }, tx);
  return msg;
}

export async function updateMessageAttachments(messageId: string, attachments: MessageAttachments, tx?: Transaction) {
  const [msg] = await (tx ?? db)
    .update(schema.messages)
    .set({ attachments })
    .where(eq(schema.messages.id, messageId))
    .returning();
  return msg;
}

/** Post an agent/system message to the brand's latest web conversation (used by jobs). */
export async function postToBrand(
  brandId: string,
  input: { role?: Message["role"]; content: string; attachments?: MessageAttachments },
  tx?: Transaction,
) {
  const conv = await latestConversation(brandId, "web", true, tx);
  return appendMessage(conv!.id, { role: input.role ?? "assistant", content: input.content, attachments: input.attachments }, tx);
}

/** Record a state-changing MCP tool call in the brand thread, so teammates see who and which agent did it. */
export async function logAgentActivity(
  brandId: string,
  input: { userId: string; client: string; tool: string; summary: string },
) {
  const conv = await latestConversation(brandId, "web", true);
  return appendMessage(conv!.id, {
    role: "system",
    authorId: input.userId,
    content: input.summary,
    attachments: { mcpActivity: { tool: input.tool, client: input.client } },
  });
}
