import { and, asc, eq, exists, inArray, isNull, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { type Ctx, ForbiddenError, InvalidStateError, NotFoundError } from "./context";
import { getBrand, getMemberBrand, type Brand } from "./brands";
import { emitBrandEvent } from "./events";

// Keep in sync with the backfill in drizzle/0009_lanes.sql.
export const DEFAULT_LANES = [
  { key: "positioning", title: "Positioning" },
  { key: "research", title: "Research" },
  { key: "product", title: "Product" },
  { key: "sourcing", title: "Sourcing" },
] as const;

export type Lane = typeof schema.lanes.$inferSelect;
export type LaneTask = typeof schema.laneTasks.$inferSelect;

/** Called once from createBrand. Existing brands got theirs from the migration. */
export async function createDefaultLanes(brandId: string) {
  await db
    .insert(schema.lanes)
    .values(DEFAULT_LANES.map((l, position) => ({ brandId, ...l, position })))
    .onConflictDoNothing();
}

type Stage = typeof schema.brandStage.enumValues[number];

/** Lanes that need an owner at each stage. An unowned lane outside this list is still a gap once it has open tasks. */
export const STAGE_LANES: Record<Stage, string[]> = {
  brief: ["positioning", "product"],
  validate: ["positioning", "research", "product"],
  source: ["product", "sourcing"],
  store: ["product", "sourcing"],
  launch: ["product", "sourcing"],
};

/** An open task in an owned lane that nobody has ticked for this long counts as stalled. */
export const STALLED_DAYS = 7;

/**
 * Mark the gaps on a brand's lanes: `needsOwner` on unowned lanes the stage needs (or that already have
 * open tasks), and `stalled` on open tasks in owned lanes older than STALLED_DAYS. Lanes split work between
 * people, so a solo founder's brand (`shared: false`) has no gaps. Web chat, MCP and the CLI all read these flags.
 */
export function withGaps<T extends Pick<Lane, "key" | "ownerId"> & { tasks: Pick<LaneTask, "done" | "createdAt">[] }>(
  stage: Stage,
  lanes: T[],
  { shared, now = new Date() }: { shared: boolean; now?: Date },
): (Omit<T, "tasks"> & { needsOwner: boolean; tasks: (T["tasks"][number] & { stalled: boolean })[] })[] {
  const cutoff = now.getTime() - STALLED_DAYS * 86_400_000;
  return lanes.map((lane) => ({
    ...lane,
    needsOwner: shared && lane.ownerId === null && (STAGE_LANES[stage].includes(lane.key) || lane.tasks.some((t) => !t.done)),
    tasks: lane.tasks.map((t) => ({ ...t, stalled: shared && lane.ownerId !== null && !t.done && t.createdAt.getTime() < cutoff })),
  }));
}

/** Lanes with their tasks and gaps (see withGaps), in display order. Operators can read too. */
export async function listLanes(ctx: Ctx, brandId: string) {
  return listLanesForBrand(await getBrand(ctx, brandId));
}

/** Use only with a brand already authorized for the current caller. */
export async function listLanesForBrand(brand: Brand) {
  const [lanes, members] = await Promise.all([
    db.query.lanes.findMany({ where: eq(schema.lanes.brandId, brand.id), orderBy: asc(schema.lanes.position) }),
    db.$count(schema.brandMembers, eq(schema.brandMembers.brandId, brand.id)),
  ]);
  const tasks = lanes.length
    ? await db.query.laneTasks.findMany({
        where: inArray(
          schema.laneTasks.laneId,
          lanes.map((l) => l.id),
        ),
        orderBy: [asc(schema.laneTasks.position), asc(schema.laneTasks.createdAt)],
      })
    : [];
  return withGaps(
    brand.stage,
    lanes.map((lane) => ({ ...lane, tasks: tasks.filter((t) => t.laneId === lane.id) })),
    { shared: members > 1 },
  );
}

/** Load a lane in the requested brand, and check that the caller is on its team. */
async function memberLane(ctx: Ctx, laneId: string, expectedBrandId?: string, notFound = "Lane not found") {
  const lane = await db.query.lanes.findFirst({ where: eq(schema.lanes.id, laneId) });
  if (!lane || (expectedBrandId !== undefined && lane.brandId !== expectedBrandId.toLowerCase())) {
    throw new NotFoundError(notFound);
  }
  const brand = await getMemberBrand(ctx, lane.brandId);
  return { lane, brand };
}

/** Take an unowned lane. The update only matches while owner_id is null, so of two racing claims exactly one wins. */
export async function claimLane(ctx: Ctx, laneId: string, brandId?: string): Promise<Lane> {
  const { lane } = await memberLane(ctx, laneId, brandId);
  const [claimed] = await db
    .update(schema.lanes)
    .set({ ownerId: ctx.userId })
    .where(and(eq(schema.lanes.id, laneId), isNull(schema.lanes.ownerId)))
    .returning();
  if (claimed) {
    await emitBrandEvent(lane.brandId, { type: "lanes" });
    return claimed;
  }
  const current = await db.query.lanes.findFirst({ where: eq(schema.lanes.id, laneId) });
  if (current?.ownerId === ctx.userId) return current;
  throw new InvalidStateError("Someone else already owns this lane");
}

/** Give a lane back. Its owner can, and so can the brand owner. */
export async function releaseLane(ctx: Ctx, laneId: string, brandId?: string): Promise<Lane> {
  const { lane, brand } = await memberLane(ctx, laneId, brandId);
  if (lane.ownerId === null) return lane;
  if (lane.ownerId !== ctx.userId && brand.ownerId !== ctx.userId) {
    throw new ForbiddenError("Only the lane owner or the brand owner can release this lane");
  }
  // Only clear the owner we checked: if the lane changed hands since the read, nothing is updated.
  const [released] = await db
    .update(schema.lanes)
    .set({ ownerId: null })
    .where(and(eq(schema.lanes.id, laneId), eq(schema.lanes.ownerId, lane.ownerId)))
    .returning();
  if (!released) throw new InvalidStateError("This lane changed hands just now. Refresh and try again.");
  await emitBrandEvent(lane.brandId, { type: "lanes" });
  return released;
}

/** Append a task to a lane's checklist. Any member (or their agent) can add. */
export async function addLaneTask(ctx: Ctx, laneId: string, title: string, brandId?: string): Promise<LaneTask> {
  const { lane } = await memberLane(ctx, laneId, brandId);
  const clean = title.trim().slice(0, 200);
  if (!clean) throw new InvalidStateError("Task title is empty");
  const [task] = await db
    .insert(schema.laneTasks)
    .values({
      laneId,
      title: clean,
      position: sql`(select coalesce(max(${schema.laneTasks.position}) + 1, 0) from ${schema.laneTasks} where ${schema.laneTasks.laneId} = ${laneId})`,
    })
    .returning();
  await emitBrandEvent(lane.brandId, { type: "lanes" });
  return task;
}

/** Tick or untick a task. Only the lane's owner can. */
export async function setLaneTaskDone(ctx: Ctx, taskId: string, done: boolean, brandId?: string): Promise<LaneTask> {
  const task = await db.query.laneTasks.findFirst({ where: eq(schema.laneTasks.id, taskId) });
  if (!task) throw new NotFoundError("Task not found");
  const { lane } = await memberLane(ctx, task.laneId, brandId, "Task not found");
  // Ownership is checked in the update itself, so a lane released or reclaimed meanwhile blocks the tick.
  const [updated] = await db
    .update(schema.laneTasks)
    .set({ done, doneBy: done ? ctx.userId : null })
    .where(
      and(
        eq(schema.laneTasks.id, taskId),
        exists(
          db
            .select({ id: schema.lanes.id })
            .from(schema.lanes)
            .where(and(eq(schema.lanes.id, task.laneId), eq(schema.lanes.ownerId, ctx.userId))),
        ),
      ),
    )
    .returning();
  if (!updated) throw new ForbiddenError("Only the lane owner can tick its tasks");
  await emitBrandEvent(lane.brandId, { type: "lanes" });
  return updated;
}
