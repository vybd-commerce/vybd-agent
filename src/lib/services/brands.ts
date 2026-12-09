import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import { customAlphabet } from "nanoid";
import { db, schema, type DB, type Transaction } from "@/db";
import type { Stage } from "@/lib/types";
import { STAGES } from "@/lib/types";
import { type Ctx, ForbiddenError, InvalidStateError, NotFoundError } from "./context";
import { builder, builderEnabled, BuilderError, builderTransferEnabled } from "@/lib/builder/client";
import { ensureBuilderBrand, ensureBuilderUser } from "./builder-sync";
import { emitBrandEvent } from "./events";
import { createDefaultLanes } from "./lanes";

const slugSuffix = customAlphabet("abcdefghijkmnpqrstuvwxyz23456789", 6);

export type Brand = typeof schema.brands.$inferSelect;

function slugify(name: string) {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 32);
  return `${base || "brand"}-${slugSuffix()}`;
}

/** Brands the caller owns or is a member of, newest first. */
export async function listBrands(ctx: Ctx) {
  const rows = await db
    .select({ brand: schema.brands })
    .from(schema.brands)
    .innerJoin(
      schema.brandMembers,
      and(eq(schema.brandMembers.brandId, schema.brands.id), eq(schema.brandMembers.userId, ctx.userId)),
    )
    .orderBy(desc(schema.brands.createdAt));
  return rows.map((r) => r.brand);
}

export async function createBrand(ctx: Ctx, input: { name?: string }) {
  const name = input.name?.trim() || "Untitled brand";
  const [brand] = await db
    .insert(schema.brands)
    .values({ ownerId: ctx.userId, name, slug: slugify(name) })
    .returning();
  await db.insert(schema.brandMembers).values({ brandId: brand.id, userId: ctx.userId, role: "owner" });
  await db.insert(schema.briefVersions).values({ brandId: brand.id, version: 0, fields: {}, source: "chat" });
  await createDefaultLanes(brand.id);
  // Link the Brand Builder brand now; if the builder is down, the first brief read or write retries.
  if (builderEnabled()) await ensureBuilderBrand(brand.id).catch((err) => console.error("[builder] provision failed", err));
  return brand;
}

async function findMembership(brandId: string, userId: string, connection: DB | Transaction = db) {
  return connection.query.brandMembers.findFirst({
    where: and(eq(schema.brandMembers.brandId, brandId), eq(schema.brandMembers.userId, userId)),
  });
}

export async function isMember(brandId: string, userId: string) {
  return Boolean(await findMembership(brandId, userId));
}

/** Lock the brand before checking roles or changing membership-dependent rows. */
export function withBrandLock<T>(brandId: string, work: (tx: Transaction, brand: Brand) => Promise<T>) {
  return db.transaction(async (tx) => {
    const [brand] = await tx.select().from(schema.brands).where(eq(schema.brands.id, brandId)).for("update");
    if (!brand) throw new NotFoundError("Brand not found");
    return work(tx, brand);
  });
}

export async function requireBrandMembership(ctx: Ctx, brand: Brand, tx?: Transaction) {
  if (brand.ownerId !== ctx.userId && !(await findMembership(brand.id, ctx.userId, tx))) {
    throw new ForbiddenError("Not your brand");
  }
}

export function withMemberBrandLock<T>(ctx: Ctx, brandId: string, work: (tx: Transaction, brand: Brand) => Promise<T>) {
  return withBrandLock(brandId, async (tx, brand) => {
    await requireBrandMembership(ctx, brand, tx);
    return work(tx, brand);
  });
}

function requireBrandOwner(ctx: Ctx, brand: Brand) {
  if (brand.ownerId !== ctx.userId) throw new ForbiddenError("Only the brand owner can do this");
}

export function withOwnedBrandLock<T>(ctx: Ctx, brandId: string, work: (tx: Transaction, brand: Brand) => Promise<T>) {
  return withBrandLock(brandId, (tx, brand) => {
    requireBrandOwner(ctx, brand);
    return work(tx, brand);
  });
}

async function requireRegularMember(brand: Brand, userId: string, tx: Transaction) {
  const target = await findMembership(brand.id, userId, tx);
  if (target?.role !== "member") throw new InvalidStateError("That person is no longer a member. Refresh the team and try again.");
}

async function depart(brandId: string, userId: string, tx: Transaction) {
  await tx.update(schema.lanes).set({ ownerId: null })
    .where(and(eq(schema.lanes.brandId, brandId), eq(schema.lanes.ownerId, userId)));
  await tx.delete(schema.brandMembers)
    .where(and(eq(schema.brandMembers.brandId, brandId), eq(schema.brandMembers.userId, userId)));
}

export function removeBrandMember(ctx: Ctx, brandId: string, userId: string) {
  return withOwnedBrandLock(ctx, brandId, async (tx, brand) => {
    if (userId === ctx.userId) throw new InvalidStateError("Transfer ownership before leaving the brand.");
    await requireRegularMember(brand, userId, tx);
    requireDepartureAllowed(brand, userId);
    await depart(brand.id, userId, tx);
    await tx.update(schema.invites).set({ revokedAt: new Date() })
      .where(and(eq(schema.invites.brandId, brand.id), isNull(schema.invites.revokedAt)));
    await emitBrandEvent(brand.id, { type: "membership" }, tx);
  });
}

export function leaveBrand(ctx: Ctx, brandId: string) {
  return withBrandLock(brandId, async (tx, brand) => {
    await requireBrandMembership(ctx, brand, tx);
    if (brand.ownerId === ctx.userId) throw new InvalidStateError("Transfer ownership before leaving the brand.");
    requireDepartureAllowed(brand, ctx.userId);
    await depart(brand.id, ctx.userId, tx);
    await emitBrandEvent(brand.id, { type: "membership" }, tx);
  });
}

function requireDepartureAllowed(brand: Brand, userId: string) {
  if (brand.pendingBuilderOwnership?.targetUserId === userId) {
    throw new InvalidStateError("Finish the pending ownership transfer before this member can leave or be removed.");
  }
}

async function changeOwner(tx: Transaction, brand: Brand, userId: string) {
  // Backfill the prior owner's role if its membership row is missing on a legacy brand.
  await tx.insert(schema.brandMembers).values({ brandId: brand.id, userId: brand.ownerId, role: "member" })
    .onConflictDoUpdate({
      target: [schema.brandMembers.brandId, schema.brandMembers.userId],
      set: { role: "member" },
    });
  await tx.update(schema.brandMembers).set({ role: "owner" })
    .where(and(eq(schema.brandMembers.brandId, brand.id), eq(schema.brandMembers.userId, userId)));
  await tx.update(schema.brands).set({
    ownerId: userId,
    ...(brand.pendingBuilderOwnership && {
      builderOwnerTransferId: brand.pendingBuilderOwnership.id,
      pendingBuilderOwnership: null,
    }),
  }).where(eq(schema.brands.id, brand.id));
  await emitBrandEvent(brand.id, { type: "membership" }, tx);
}

function prepareOwnershipTransfer(ctx: Ctx, brandId: string, userId: string) {
  return withOwnedBrandLock(ctx, brandId, async (tx, brand) => {
    if (userId === ctx.userId) throw new InvalidStateError("Choose another member to become the owner.");
    await requireRegularMember(brand, userId, tx);
    if (!brand.builderBrandId) {
      await changeOwner(tx, brand, userId);
      return { kind: "complete" } as const;
    }
    if (!builderTransferEnabled()) {
      throw new InvalidStateError("Ownership transfer is unavailable for brands linked to Brand Builder.");
    }
    let pending = brand.pendingBuilderOwnership;
    if (pending) {
      if (pending.targetUserId !== userId) {
        throw new InvalidStateError("Finish the pending ownership transfer before choosing another member.");
      }
    } else {
      const owner = await tx.query.users.findFirst({ where: eq(schema.users.id, brand.ownerId) });
      if (!owner?.builderUserId) throw new InvalidStateError("The current owner's Brand Builder account is missing.");
      const target = await tx.query.users.findFirst({ where: eq(schema.users.id, userId) });
      if (!target?.builderUserId) return { kind: "provision" } as const;
      if (target.builderUserId === owner.builderUserId) {
        throw new InvalidStateError("Choose a member with a different Brand Builder account.");
      }
      pending = {
        id: randomUUID(),
        targetUserId: userId,
        expectedBuilderOwnerId: owner.builderUserId,
        newBuilderOwnerId: target.builderUserId,
      };
      await tx.update(schema.brands).set({ pendingBuilderOwnership: pending }).where(eq(schema.brands.id, brand.id));
      await emitBrandEvent(brand.id, { type: "membership" }, tx);
    }

    return {
      kind: "handoff",
      builderBrandId: brand.builderBrandId,
      input: {
        transferId: pending.id,
        previousTransferId: brand.builderOwnerTransferId,
        expectedOwnerId: pending.expectedBuilderOwnerId,
        newOwnerId: pending.newBuilderOwnerId,
      },
    } as const;
  });
}

export async function transferBrandOwnership(ctx: Ctx, brandId: string, userId: string) {
  let transfer = await prepareOwnershipTransfer(ctx, brandId, userId);
  if (transfer.kind === "provision") {
    await ensureBuilderUser(userId);
    // Membership or ownership may have changed while provisioning.
    transfer = await prepareOwnershipTransfer(ctx, brandId, userId);
  }
  if (transfer.kind === "complete") return;
  if (transfer.kind === "provision") throw new InvalidStateError("Could not provision the new owner's Brand Builder account. Try again.");
  const { builderBrandId, input } = transfer;

  // The committed intent and Builder's idempotency check allow the HTTP request to run
  // without holding a database transaction.
  let rejected = false;
  try {
    await builder().transferOwnership(builderBrandId, input);
  } catch (cause) {
    // Only a rejection from the handoff endpoint can rule out an earlier successful attempt.
    rejected = cause instanceof BuilderError && (
      (cause.status === 404 && cause.code === "not_found") ||
      (cause.status === 409 && cause.code === "owner_changed")
    );
    if (!rejected) {
      console.error("[builder] ownership transfer pending", { brandId, transferId: input.transferId, cause });
      throw new InvalidStateError("Brand Builder could not confirm the transfer. Retry with the same member.");
    }
  }

  const outcome = await withBrandLock(brandId, async (tx, brand) => {
    if (brand.ownerId === userId && brand.builderOwnerTransferId === input.transferId) return "complete";
    if (brand.pendingBuilderOwnership?.id !== input.transferId) {
      if (rejected) return "rejected";
      throw new InvalidStateError("The pending ownership transfer changed. Refresh the team and try again.");
    }

    requireBrandOwner(ctx, brand);
    if (rejected) {
      await tx.update(schema.brands).set({ pendingBuilderOwnership: null }).where(eq(schema.brands.id, brand.id));
      await emitBrandEvent(brand.id, { type: "membership" }, tx);
      return "rejected";
    }

    await requireRegularMember(brand, userId, tx);
    await changeOwner(tx, brand, userId);
    return "complete";
  });
  if (outcome === "rejected") {
    throw new InvalidStateError("Brand Builder rejected the ownership transfer. Refresh the team and try again.");
  }
}

/** Load a brand the caller may read: owner, member, or operator (they fulfil its jobs). */
export async function getBrand(ctx: Ctx, brandId: string): Promise<Brand> {
  if (ctx.role !== "operator") return getMemberBrand(ctx, brandId);
  const brand = await db.query.brands.findFirst({ where: eq(schema.brands.id, brandId) });
  if (!brand) throw new NotFoundError("Brand not found");
  return brand;
}

/** Load a brand the caller works on as part of the team: owner or member. Chat, brief edits, quotes. */
export async function getMemberBrand(ctx: Ctx, brandId: string): Promise<Brand> {
  const [row] = await db.select({ brand: schema.brands, memberId: schema.brandMembers.userId })
    .from(schema.brands)
    .leftJoin(schema.brandMembers, and(eq(schema.brandMembers.brandId, schema.brands.id), eq(schema.brandMembers.userId, ctx.userId)))
    .where(eq(schema.brands.id, brandId));
  if (!row) throw new NotFoundError("Brand not found");
  if (!row.memberId && row.brand.ownerId !== ctx.userId) throw new ForbiddenError("Not your brand");
  return row.brand;
}

export async function getOwnedBrand(ctx: Ctx, brandId: string): Promise<Brand> {
  const brand = await getBrand(ctx, brandId);
  if (brand.ownerId !== ctx.userId) throw new ForbiddenError("Not your brand");
  return brand;
}

export type Member = { userId: string; name: string | null; email: string | null; image: string | null; role: "owner" | "member" };

export function memberName({ name, email }: Pick<Member, "name" | "email">) {
  return name?.trim() || email?.split("@")[0]?.trim() || "Member";
}

/** Everyone on the brand, owner first, then by join date. */
export async function listMembers(brandId: string): Promise<Member[]> {
  const rows = await db
    .select({
      userId: schema.users.id,
      name: schema.users.name,
      email: schema.users.email,
      image: schema.users.image,
      role: schema.brandMembers.role,
      joinedAt: schema.brandMembers.joinedAt,
    })
    .from(schema.brandMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.brandMembers.userId))
    .where(eq(schema.brandMembers.brandId, brandId))
    .orderBy(asc(schema.brandMembers.joinedAt));
  return rows
    .sort((a, b) => (a.role === b.role ? 0 : a.role === "owner" ? -1 : 1))
    .map((m) => ({ userId: m.userId, name: m.name, email: m.email, image: m.image, role: m.role }));
}

export async function getBrandBySlug(slug: string) {
  return db.query.brands.findFirst({ where: eq(schema.brands.slug, slug) });
}

export async function renameBrand(ctx: Ctx, brandId: string, name: string) {
  return withOwnedBrandLock(ctx, brandId, async (tx, brand) => {
    const [updated] = await tx.update(schema.brands)
      .set({ name: name.trim().slice(0, 80) || "Untitled brand" })
      .where(eq(schema.brands.id, brand.id))
      .returning();
    await emitBrandEvent(brand.id, { type: "brand" }, tx);
    return updated;
  });
}

const stageIndex = (s: Stage) => STAGES.findIndex((x) => x.key === s);

/** Move the brand forward to `stage`. Never moves backwards. */
export async function advanceStage(brandId: string, stage: Stage, tx?: Transaction) {
  const connection = tx ?? db;
  const brand = await connection.query.brands.findFirst({ where: eq(schema.brands.id, brandId) });
  if (!brand || stageIndex(brand.stage) >= stageIndex(stage)) return;
  await connection
    .update(schema.brands)
    .set({ stage })
    .where(and(eq(schema.brands.id, brandId), eq(schema.brands.stage, brand.stage)));
  await emitBrandEvent(brandId, { type: "brand" }, tx);
}

export async function setShareSettings(
  ctx: Ctx,
  brandId: string,
  input: { published?: boolean; hiddenFields?: string[] },
) {
  return withOwnedBrandLock(ctx, brandId, async (tx, brand) => {
    const [updated] = await tx.update(schema.brands)
      .set({
        ...(input.published !== undefined && { sharePublished: input.published }),
        ...(input.hiddenFields && { shareHiddenFields: input.hiddenFields }),
      })
      .where(eq(schema.brands.id, brand.id))
      .returning();
    await emitBrandEvent(brand.id, { type: "brand" }, tx);
    return updated;
  });
}
