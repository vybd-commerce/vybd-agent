import { createHash } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "@/db";
import { BRIEF_FIELDS, type BriefFieldKey, type BriefFields } from "@/lib/brief";
import type { SharePageFeedback } from "@/lib/jobs/types";
import { rateLimit } from "@/lib/rate-limit";
import { appUrl } from "@/lib/stripe";
import type { Ctx } from "./context";
import { NotFoundError, RateLimitError } from "./context";
import { advanceStage, getBrand, getBrandBySlug, isMember, withMemberBrandLock } from "./brands";
import { latestBrief } from "./brief";
import { emitBrandEvent } from "./events";

// Open questions are internal notes and never go public. Everything else is shareable;
// founders hide fields from the Brief tab (brands.share_hidden_fields, default in the schema).
export const SHAREABLE_FIELDS: BriefFieldKey[] = BRIEF_FIELDS.filter((k) => k !== "openQuestions" && k !== "goals");

export function shareUrl(slug: string) {
  return `${appUrl()}/b/${slug}`;
}

/** Publish the brief as a public feedback page. */
export async function createSharePage(ctx: Ctx, brandId: string, opts: { hiddenFields?: string[] } = {}) {
  return withMemberBrandLock(ctx, brandId, async (tx, brand) => {
    const hidden = opts.hiddenFields ?? brand.shareHiddenFields;
    await tx.update(schema.brands)
      .set({ sharePublished: true, shareHiddenFields: hidden })
      .where(eq(schema.brands.id, brand.id));
    await advanceStage(brand.id, "validate", tx);
    await emitBrandEvent(brand.id, { type: "brand" }, tx);
    return { url: shareUrl(brand.slug), slug: brand.slug, hiddenFields: hidden };
  });
}

export function publicFields(fields: BriefFields, hidden: string[]): Partial<BriefFields> {
  return Object.fromEntries(
    SHAREABLE_FIELDS.filter((k) => !hidden.includes(k) && fields[k] !== undefined).map((k) => [k, fields[k]]),
  );
}

export async function getPublicPage(slug: string) {
  const brand = await getBrandBySlug(slug);
  if (!brand || !brand.sharePublished) return null;
  const brief = await latestBrief(brand.id);
  return { brandId: brand.id, name: brand.name, slug: brand.slug, fields: publicFields(brief.fields, brand.shareHiddenFields) };
}

export const feedbackInputSchema = z.object({
  wouldBuy: z.enum(["yes", "maybe", "no"]),
  priceAnswer: z.string().trim().max(200).optional(),
  comment: z.string().trim().max(2000).optional(),
  email: z.union([z.literal(""), z.string().trim().email().max(200)]).optional(),
});

/** Salted so stored hashes can't be reversed to IPs; per brand so they can't be joined across brands. */
export function hashIp(ip: string, brandId: string) {
  return createHash("sha256").update(`${process.env.AUTH_SECRET ?? "vybd"}:${brandId}:${ip}`).digest("hex").slice(0, 32);
}

export const FEEDBACK_RATE_LIMIT = 10;
export const FEEDBACK_WINDOW_SEC = 3600;

export async function submitFeedback(
  slug: string,
  input: z.infer<typeof feedbackInputSchema>,
  who: { ip?: string | null; userId?: string | null } = {},
) {
  const brand = await getBrandBySlug(slug);
  if (!brand || !brand.sharePublished) throw new NotFoundError("Page not found");

  const data = feedbackInputSchema.parse(input);
  const fromTeam = Boolean(who.userId && (brand.ownerId === who.userId || (await isMember(brand.id, who.userId))));
  const ip = who.ip?.trim() || null;
  const ipHash = ip ? hashIp(ip, brand.id) : null;

  if (!fromTeam) {
    const rateKey = ipHash
      ? `feedback:${brand.id}:${ipHash}`
      : who.userId
        ? `feedback:${brand.id}:user:${who.userId}`
        : null;
    if (rateKey) {
      const limit = await rateLimit(rateKey, FEEDBACK_RATE_LIMIT, FEEDBACK_WINDOW_SEC);
      if (!limit.ok) {
        throw new RateLimitError(limit.retryAfter);
      }
    }
  }

  await db.insert(schema.feedback).values({
    brandId: brand.id,
    wouldBuy: data.wouldBuy,
    priceAnswer: data.priceAnswer || null,
    comment: data.comment || null,
    email: data.email || null,
    ipHash,
    fromTeam,
  });
  await emitBrandEvent(brand.id, { type: "feedback" });
}

type FeedbackRow = typeof schema.feedback.$inferSelect;

async function loadFeedbackRows(brandId: string) {
  return db
    .select()
    .from(schema.feedback)
    .where(eq(schema.feedback.brandId, brandId))
    .orderBy(desc(schema.feedback.createdAt));
}

function countByWouldBuy(rows: FeedbackRow[]) {
  const counts = { yes: 0, maybe: 0, no: 0 };
  for (const r of rows) counts[r.wouldBuy]++;
  return counts;
}

/** Keep only non-team answers, and at most the newest answer per ipHash (rows are newest first). */
function dedupedCustomerRows(rows: FeedbackRow[]): FeedbackRow[] {
  const seen = new Set<string>();
  const out: FeedbackRow[] = [];
  for (const r of rows) {
    if (r.fromTeam) continue;
    if (r.ipHash) {
      if (seen.has(r.ipHash)) continue;
      seen.add(r.ipHash);
    }
    out.push(r);
  }
  return out;
}

/**
 * Share-page feedback formatted for research jobs (non-team, deduplicated by ipHash).
 * Unchecked: takes a bare brandId without Ctx; callers must verify brand access first
 * or call from an internal worker job.
 */
export async function getBrandFeedbackForResearchUnchecked(brandId: string): Promise<SharePageFeedback | null> {
  const brand = await db.query.brands.findFirst({ where: eq(schema.brands.id, brandId) });
  if (!brand) return null;
  const customerRows = dedupedCustomerRows(await loadFeedbackRows(brandId));
  if (customerRows.length === 0) return null;
  return {
    shareUrl: shareUrl(brand.slug),
    total: customerRows.length,
    counts: countByWouldBuy(customerRows),
    priceAnswers: customerRows.map((r) => r.priceAnswer).filter((p): p is string => Boolean(p)).slice(0, 15),
    comments: customerRows
      .filter((r) => r.comment)
      .slice(0, 15)
      .map((r) => ({ wouldBuy: r.wouldBuy, comment: r.comment! })),
  };
}

/** Aggregated responses: counts by answer, plus recent comments and price answers. */
export async function getFeedback(ctx: Ctx, brandId: string) {
  await getBrand(ctx, brandId);
  const rows = await loadFeedbackRows(brandId);
  const counts = countByWouldBuy(rows);
  // What the Brand Score counts: no team answers, and only the latest answer per responder (rows are newest first).
  const external = dedupedCustomerRows(rows);
  const counted = {
    total: external.length,
    yes: external.filter((r) => r.wouldBuy === "yes").length,
  };
  const brand = await getBrand(ctx, brandId);
  return {
    published: brand.sharePublished,
    url: brand.sharePublished ? shareUrl(brand.slug) : null,
    hiddenFields: brand.shareHiddenFields,
    total: rows.length,
    counts,
    counted,
    emails: rows.filter((r) => r.email).length,
    priceAnswers: rows.map((r) => r.priceAnswer).filter((p): p is string => Boolean(p)).slice(0, 20),
    comments: rows
      .filter((r) => r.comment)
      .slice(0, 20)
      .map((r) => ({ wouldBuy: r.wouldBuy, comment: r.comment!, createdAt: r.createdAt })),
  };
}
