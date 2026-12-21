import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { db, schema } from "@/db";
import { computeReadiness, READINESS_JOB_TYPES } from "@/lib/readiness";
import { getBrand } from "./brands";
import { syncedBrief } from "./brief";
import type { Ctx } from "./context";
import { listProductsForBrand } from "./products";

export async function getReadiness(ctx: Ctx, brandId: string) {
  const brand = await getBrand(ctx, brandId);
  const [brief, jobs, products] = await Promise.all([
    syncedBrief(brand.id),
    db.selectDistinct({ type: schema.jobs.type, status: schema.jobs.status })
      .from(schema.jobs)
      .where(and(
        eq(schema.jobs.brandId, brand.id),
        inArray(schema.jobs.type, READINESS_JOB_TYPES),
        inArray(schema.jobs.status, ["delivered", "accepted"]),
        isNotNull(schema.jobs.result),
      )),
    listProductsForBrand(brand.id),
  ]);
  // The brief can involve a remote sync. Check access again before returning brand data.
  await getBrand(ctx, brand.id);
  return { brandId: brand.id, ...computeReadiness({ brief, jobs, products }) };
}
