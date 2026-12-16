import { and, asc, eq, ne, sql } from "drizzle-orm";
import { db, schema, type Transaction } from "@/db";
import { MAX_PRODUCTS, productPatchSchema, toCents, type ProductInput, type ProductPatch, type ProductView } from "@/lib/products";
import { type Ctx, InvalidStateError, NotFoundError } from "./context";
import { getBrand, withMemberBrandLock } from "./brands";
import { emitBrandEvent } from "./events";

type ProductRow = typeof schema.products.$inferSelect;

function toView(row: ProductRow): ProductView {
  return {
    id: row.id,
    brandId: row.brandId,
    name: row.name,
    description: row.description,
    materials: row.materials,
    dimensions: row.dimensions,
    weight: row.weight,
    targetUnitCost: row.targetUnitCostCents === null ? null : row.targetUnitCostCents / 100,
    targetMoq: row.targetMoq,
    targetRetailPrice: row.targetRetailPriceCents === null ? null : row.targetRetailPriceCents / 100,
    referenceLinks: row.referenceLinks,
    updatedAt: row.updatedAt,
  };
}

/** Patch fields to column values. Only keys present in the patch are set. */
function toColumns(patch: ProductPatch) {
  const cents = (usd: number | null | undefined) => (usd === undefined ? undefined : usd === null ? null : toCents(usd));
  const columns = {
    // Names show up in one-line summaries, so they can't carry line breaks.
    name: patch.name?.replace(/\s+/g, " "),
    description: patch.description,
    materials: patch.materials,
    dimensions: patch.dimensions,
    weight: patch.weight,
    targetUnitCostCents: cents(patch.targetUnitCost),
    targetMoq: patch.targetMoq,
    targetRetailPriceCents: cents(patch.targetRetailPrice),
    referenceLinks: patch.referenceLinks,
  };
  return Object.fromEntries(Object.entries(columns).filter(([, v]) => v !== undefined)) as Partial<typeof schema.products.$inferInsert>;
}

const sameName = (brandId: string, name: string) =>
  and(eq(schema.products.brandId, brandId), sql`lower(${schema.products.name}) = lower(${name})`);

/** The brand's products, oldest first. Members and operators can read. */
export async function listProducts(ctx: Ctx, brandId: string) {
  const brand = await getBrand(ctx, brandId);
  return listProductsForBrand(brand.id);
}

/** Use only with a brand already authorized for the current caller. */
export async function listProductsForBrand(brandId: string, tx?: Transaction): Promise<ProductView[]> {
  const rows = await (tx ?? db).query.products.findMany({
    where: eq(schema.products.brandId, brandId),
    orderBy: [asc(schema.products.createdAt), asc(schema.products.id)],
  });
  return rows.map(toView);
}

/**
 * Create or update a product. With `productId`, patches that product. Without it, `name` picks the product
 * (case-insensitive): an existing one is patched, otherwise a new one is created. Any team member can.
 * Membership is checked inside the brand lock with the write, so a member removed mid-call can't still write.
 * The lock also serializes one brand's product writes: name checks, the MAX_PRODUCTS count and read-then-update hold.
 */
export async function upsertProduct(
  ctx: Ctx,
  brandId: string,
  input: ProductInput & { productId?: string },
): Promise<ProductView & { created: boolean; changed: boolean }> {
  const { productId, ...fields } = input;
  const values = toColumns(productPatchSchema.parse(fields));

  const { row, created, changed } = await withMemberBrandLock(ctx, brandId, async (tx, brand) => {

    const existing = productId
      ? await tx.query.products.findFirst({
          where: and(eq(schema.products.id, productId), eq(schema.products.brandId, brand.id)),
        })
      : values.name
        ? await tx.query.products.findFirst({ where: sameName(brand.id, values.name) })
        : undefined;
    if (productId && !existing) throw new NotFoundError("Product not found");

    if (existing) {
      // By id, a name is a rename. By name, it only picked the product: "oil" must not re-case "Oil".
      const candidate = productId ? values : { ...values, name: undefined };
      // Keep only fields whose value differs: agents often resend what's already saved.
      const patch = Object.fromEntries(
        Object.entries(candidate).filter(
          ([k, v]) => v !== undefined && JSON.stringify(v) !== JSON.stringify(existing[k as keyof ProductRow]),
        ),
      ) as typeof values;
      if (patch.name) {
        // Same lower() as the unique index; JS case rules differ from Postgres' for some letters.
        const clash = await tx.query.products.findFirst({ where: and(sameName(brand.id, patch.name), ne(schema.products.id, existing.id)) });
        if (clash) throw new InvalidStateError(`Another product is already named "${clash.name}"`);
      }
      if (!Object.keys(patch).length) return { row: existing, created: false, changed: false };
      const [updated] = await tx
        .update(schema.products)
        .set({ ...patch, updatedAt: new Date() })
        .where(eq(schema.products.id, existing.id))
        .returning();
      await emitBrandEvent(brand.id, { type: "products" }, tx);
      return { row: updated, created: false, changed: true };
    }

    if (!values.name) throw new InvalidStateError("Pass productId to change a product, or a name to find or create one");
    const count = await tx.$count(schema.products, eq(schema.products.brandId, brand.id));
    if (count >= MAX_PRODUCTS) {
      throw new InvalidStateError(`A brand can have up to ${MAX_PRODUCTS} products. Remove one before adding another.`);
    }
    const [inserted] = await tx
      .insert(schema.products)
      .values({ ...values, name: values.name, brandId: brand.id })
      .returning();
    await emitBrandEvent(brand.id, { type: "products" }, tx);
    return { row: inserted, created: true, changed: true };
  });

  return { ...toView(row), created, changed };
}

/** Delete a product. Any team member can. */
export async function removeProduct(ctx: Ctx, brandId: string, productId: string): Promise<ProductView> {
  // Same lock as upsertProduct: membership is checked with the delete, and a delete can't land between
  // an upsert's read and its update.
  const removed = await withMemberBrandLock(ctx, brandId, async (tx, brand) => {
    const [row] = await tx
      .delete(schema.products)
      .where(and(eq(schema.products.id, productId), eq(schema.products.brandId, brand.id)))
      .returning();
    if (!row) throw new NotFoundError("Product not found");
    await emitBrandEvent(brand.id, { type: "products" }, tx);
    return row;
  });
  return toView(removed);
}
