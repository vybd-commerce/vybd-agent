import { and, asc, desc, eq, inArray, isNull, sql as dsql } from "drizzle-orm";
import { z } from "zod";
import { db, schema, type Transaction } from "@/db";
import { briefFieldsSchema } from "@/lib/brief";
import { canTransition, reachedStepIndex, jobType } from "@/lib/jobs/registry";
import type { JobStatus, JobTypeDef } from "@/lib/jobs/types";
import type { ProductView } from "@/lib/products";
import { appUrl, devCheckoutAllowed, stripe, stripeConfigured } from "@/lib/stripe";
import type { MessageAttachments } from "@/lib/types";
import { type Ctx, ForbiddenError, InvalidStateError, NotFoundError } from "./context";
import { advanceStage, getBrand, getMemberBrand, getOwnedBrand, isMember, memberName, withBrandLock, withMemberBrandLock, withOwnedBrandLock } from "./brands";
import { builder } from "@/lib/builder/client";
import { demoMode } from "@/lib/demo/script";
import { wakeWorker } from "@/lib/worker-wake";
import { hostResearch } from "@/lib/anthropic";
import { ensureBuilderBrand, pullBrief } from "./builder-sync";
import { latestBrief, updateBrandBrief } from "./brief";
import { listProductsForBrand } from "./products";
import { postToBrand, updateMessageAttachments } from "./conversations";
import { emitBrandEvent, emitOpsEvent } from "./events";

export type Job = typeof schema.jobs.$inferSelect;
export type JobEvent = typeof schema.jobEvents.$inferSelect & { authorName?: string | null };
type Actor = JobEvent["actor"];

async function loadJob(jobId: string, tx?: Transaction) {
  const job = await (tx ?? db).query.jobs.findFirst({ where: eq(schema.jobs.id, jobId) });
  if (!job) throw new NotFoundError("Job not found");
  return job;
}

async function addEvent(jobId: string, kind: JobEvent["kind"], payload: Record<string, unknown>, actor: Actor, actorId?: string, tx?: Transaction) {
  const [event] = await (tx ?? db).insert(schema.jobEvents).values({ jobId, kind, payload, actor, actorId }).returning();
  return event;
}

async function notify(job: Job, tx?: Transaction) {
  await emitBrandEvent(job.brandId, { type: "job", jobId: job.id, status: job.status }, tx);
  await emitOpsEvent({ jobId: job.id, status: job.status }, tx);
}

/** Apply a status change. Guards the state machine with a compare-and-set on the old status. */
async function transition(
  jobId: string,
  to: JobStatus,
  actor: Actor,
  opts: { actorId?: string; set?: Partial<typeof schema.jobs.$inferInsert>; note?: string } = {},
  tx?: Transaction,
) {
  const job = await loadJob(jobId, tx);
  if (!canTransition(job.status, to)) {
    throw new InvalidStateError(`Job is ${job.status}; cannot move to ${to}`);
  }
  const [updated] = await (tx ?? db)
    .update(schema.jobs)
    .set({ ...opts.set, status: to, updatedAt: new Date() })
    .where(and(eq(schema.jobs.id, jobId), eq(schema.jobs.status, job.status)))
    .returning();
  if (!updated) throw new InvalidStateError("Job changed concurrently; retry");
  await addEvent(jobId, "status", { from: job.status, to, ...(opts.note && { note: opts.note }) }, actor, opts.actorId, tx);
  await notify(updated, tx);
  return updated;
}

// ---------- Reads ----------

/** A job as the UI and tools see it. The agent draft is for operators only, so it is dropped unless asked for. */
export function jobView({ agentDraft, ...job }: Job, events: JobEvent[], opts: { withDraft?: boolean } = {}) {
  const def = jobType(job.type);
  const progressSteps = events
    .filter((e) => e.kind === "progress" && e.payload.step)
   .map((e) => String(e.payload.step));
  return {
    ...job,
    title: def.title,
    deliverable: def.deliverable,
    fulfillerLabel: def.fulfillerLabel,
    steps: def.steps,
    reachedStep: reachedStepIndex(def, job.status, progressSteps),
    awaitingHost: job.hostRun && job.status === "in_progress",
    agentDraft: opts.withDraft ? agentDraft : null,
    events,
  };
}
export type JobView = ReturnType<typeof jobView>;

async function loadEvents(jobIds: string[]): Promise<JobEvent[]> {
  if (jobIds.length === 0) return [];
  const rows = await db
    .select({
      event: schema.jobEvents,
      userId: schema.users.id,
      userName: schema.users.name,
      userEmail: schema.users.email,
    })
    .from(schema.jobEvents)
    .leftJoin(schema.users, eq(schema.jobEvents.actorId, schema.users.id))
    .where(jobIds.length === 1 ? eq(schema.jobEvents.jobId, jobIds[0]) : inArray(schema.jobEvents.jobId, jobIds))
    .orderBy(asc(schema.jobEvents.createdAt));
  return rows.map((r) => ({
    ...r.event,
    authorName:
      r.event.actor === "user" && r.userId !== null
        ? memberName({ name: r.userName, email: r.userEmail })
        : null,
  }));
}

export async function getJob(ctx: Ctx, jobId: string) {
  const job = await loadJob(jobId);
  await getBrand(ctx, job.brandId);
  const events = await loadEvents([jobId]);
  await getBrand(ctx, job.brandId);
  return jobView(job, events, { withDraft: ctx.role === "operator" });
}

export async function listJobs(ctx: Ctx, brandId: string) {
  await getBrand(ctx, brandId);
  const jobs = await db
    .select()
    .from(schema.jobs)
    .where(eq(schema.jobs.brandId, brandId))
    .orderBy(desc(schema.jobs.createdAt));
  const events = await loadEvents(jobs.map((j) => j.id));
  await getBrand(ctx, brandId);
  return jobs.map((j) => jobView(j, events.filter((e) => e.jobId === j.id)));
}

// ---------- Founder actions ----------

/** Create a quoted job. Spec fields not given are drafted from the brief. */
export async function quoteJob(ctx: Ctx, brandId: string, type: string, specInput: Record<string, unknown> = {}) {
  // Any member may ask for a quote; only the owner approves and pays.
  await getMemberBrand(ctx, brandId);
  const def = jobType(type);
  await def.precheck?.(brandId);
  const job = await withMemberBrandLock(ctx, brandId, async (tx, brand) => {
    const brief = await latestBrief(brand.id, tx);
    const products = await productsFor(def, brand.id, tx);
    const drafted = def.draftSpec(brief.fields, products) as Record<string, unknown>;
    const spec = finalSpec(def, { ...drafted, ...stripEmpty(specInput) }, products);
    const { priceCents, etaDays } = def.quote(spec);
    const [quoted] = await tx.insert(schema.jobs)
      .values({ brandId: brand.id, type, spec, status: "quoted", priceCents, etaDays, fulfiller: def.fulfiller })
      .returning();
    await addEvent(quoted.id, "status", { from: null, to: "quoted" }, "agent", undefined, tx);
    await notify(quoted, tx);
    return quoted;
  });
  return getJob(ctx, job.id);
}

/** Only job types that use saved products pay for loading them. Read under the caller's lock, like the brief. */
function productsFor(def: JobTypeDef, brandId: string, tx: Transaction) {
  return def.withProducts ? listProductsForBrand(brandId, tx) : Promise.resolve([]);
}

/**
 * Validate a spec and apply the job type's product step. Quotes and spec edits both come through here, so product
 * lines always match the spec they sit in. The result is validated again: the step can drop blank product lines.
 */
function finalSpec(def: JobTypeDef, input: Record<string, unknown>, products: ProductView[], previous?: Record<string, unknown>) {
  const spec = def.specSchema.parse(input);
  return def.specSchema.parse(def.withProducts ? def.withProducts(spec, products, previous) : spec) as Record<string, unknown>;
}

function stripEmpty(input: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(input).filter(([, v]) => v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && v.length === 0)),
  );
}

function quoteUnchanged(before: Job, current: Job) {
  return (
    current.updatedAt.getTime() === before.updatedAt.getTime() &&
    current.priceCents === before.priceCents &&
    JSON.stringify(current.spec) === JSON.stringify(before.spec)
  );
}

async function expireCheckoutSession(sessionId: string | null | undefined) {
  if (!sessionId || !stripeConfigured()) return;
  try {
    await stripe().checkout.sessions.expire(sessionId);
  } catch (err) {
    console.warn(`[stripe] Failed to expire checkout session ${sessionId}:`, err);
  }
}

export async function updateJobSpec(ctx: Ctx, jobId: string, specInput: Record<string, unknown>) {
  const job = await loadJob(jobId);
  const staleSessionId = await withMemberBrandLock(ctx, job.brandId, async (tx, brand) => {
    const current = await loadJob(jobId, tx);
    if (current.status !== "quoted" && current.status !== "draft") throw new InvalidStateError("Spec can only change before approval");
    const def = jobType(current.type);
    // Re-derive product lines too: a swapped product or a changed MOQ must not leave stale saved details behind.
    const spec = finalSpec(def, { ...current.spec, ...specInput }, await productsFor(def, brand.id, tx), current.spec);
    const { priceCents, etaDays } = def.quote(spec);
    await transition(
      jobId,
      "quoted",
      "user",
      { actorId: ctx.userId, set: { spec, priceCents, etaDays, stripeCheckoutSession: null }, note: "Spec edited" },
      tx,
    );
    return current.stripeCheckoutSession;
  });
  await expireCheckoutSession(staleSessionId);
  return getJob(ctx, jobId);
}

/**
 * Approve a quote. Free jobs start immediately. Paid jobs return a Stripe Checkout URL;
 * the job starts when the webhook confirms payment. Never charges silently.
 */
export async function approveJob(ctx: Ctx, jobId: string): Promise<{ job: JobView; checkoutUrl?: string }> {
  const job = await loadJob(jobId);
  const brand = await getOwnedBrand(ctx, job.brandId);
  if (job.status !== "quoted") throw new InvalidStateError(`Job is ${job.status}; only quoted jobs can be approved`);

  // BETA_FREE_JOBS=1: private beta runs every job without checkout.
  if (job.priceCents === 0 || process.env.BETA_FREE_JOBS === "1") {
    await withOwnedBrandLock(ctx, job.brandId, async (tx) => {
      const current = await loadJob(jobId, tx);
      if (current.status !== "quoted") throw new InvalidStateError(`Job is ${current.status}; only quoted jobs can be approved`);
      if (!quoteUnchanged(job, current)) throw new InvalidStateError("Quote changed while approving; retry");
      await transition(jobId, "approved", "user", { actorId: ctx.userId, ...(current.priceCents > 0 && { note: "Free during beta" }) }, tx);
    });
    await startJob(jobId);
    return { job: await getJob(ctx, jobId) };
  }

  const def = jobType(job.type);
  const back = `${appUrl()}/brands/${brand.id}?job=${job.id}`;
  let checkoutUrl: string;
  let sessionId: string | undefined;
  if (devCheckoutAllowed()) {
    checkoutUrl = `${appUrl()}/dev/checkout/${job.id}`;
  } else {
    let existingUrl: string | null = null;
    if (job.stripeCheckoutSession) {
      try {
        const existing = await stripe().checkout.sessions.retrieve(job.stripeCheckoutSession);
        if (existing.status === "complete" || existing.payment_status === "paid") {
          throw new InvalidStateError("Payment is already processing; refresh in a moment");
        }
        if (existing.status === "open" && existing.url) {
          existingUrl = existing.url;
          sessionId = existing.id;
        }
      } catch (err) {
        if (err instanceof InvalidStateError) throw err;
      }
    }
    if (existingUrl) {
      checkoutUrl = existingUrl;
    } else {
      const session = await stripe().checkout.sessions.create({
        mode: "payment",
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: "usd",
              unit_amount: job.priceCents,
              product_data: { name: `${def.title} — ${brand.name}`, description: def.deliverable },
            },
          },
        ],
        metadata: { jobId: job.id, brandId: brand.id },
        payment_intent_data: { metadata: { jobId: job.id } },
        success_url: `${back}&paid=1`,
        cancel_url: back,
      });
      checkoutUrl = session.url!;
      sessionId = session.id;
    }
  }
  let supersededSessionId: string | null = null;
  try {
    supersededSessionId = await withOwnedBrandLock(ctx, brand.id, async (tx) => {
      const current = await loadJob(jobId, tx);
      if (current.status !== "quoted") throw new InvalidStateError(`Job is ${current.status}; only quoted jobs can be approved`);
      if (!quoteUnchanged(job, current)) throw new InvalidStateError("Quote changed while opening checkout; retry");
      const previous = current.stripeCheckoutSession;
      if (sessionId) {
        await tx.update(schema.jobs).set({ stripeCheckoutSession: sessionId }).where(eq(schema.jobs.id, jobId));
      }
      await addEvent(jobId, "progress", { note: "Checkout opened", checkout: true }, "user", ctx.userId, tx);
      return sessionId && previous !== sessionId ? previous : null;
    });
  } catch (err) {
    await expireCheckoutSession(sessionId);
    throw err;
  }
  await expireCheckoutSession(supersededSessionId);
  return { job: await getJob(ctx, jobId), checkoutUrl };
}

async function addStaleRejectionNoteOnce(
  tx: Transaction,
  job: Job,
  note: string,
  sessionId: string | undefined,
  paymentIntent: string | null,
) {
  const existing = await tx.query.jobEvents.findFirst({
    where: and(
      eq(schema.jobEvents.jobId, job.id),
      eq(schema.jobEvents.kind, "progress"),
      dsql`${schema.jobEvents.payload}->>'staleSessionId' = ${sessionId ?? ""}`,
      dsql`coalesce(${schema.jobEvents.payload}->>'paymentIntent', '') = ${paymentIntent ?? ""}`,
    ),
  });
  if (existing) return;
  await addEvent(job.id, "progress", { note, staleSessionId: sessionId ?? "", paymentIntent }, "system", undefined, tx);
  await notify(job, tx);
}

/** Called by the Stripe webhook (or the dev checkout) once payment succeeds. Idempotent. */
export async function markJobPaid(jobId: string, paymentIntent: string | null, opts: { sessionId?: string } = {}) {
  const job = await loadJob(jobId);
  const outcome = await withBrandLock(job.brandId, async (tx) => {
    const current = await loadJob(jobId, tx);
    const mismatchedSession = Boolean(opts.sessionId && current.stripeCheckoutSession !== opts.sessionId);

    if (current.status !== "quoted") {
      if (mismatchedSession && current.stripePaymentIntent !== paymentIntent) {
        await addStaleRejectionNoteOnce(tx, current, "Stale checkout payment rejected", opts.sessionId, paymentIntent);
        return { kind: "refund" as const, job: current };
      }
      return { kind: "already_processed" as const, job: current };
    }

    if (mismatchedSession) {
      await addStaleRejectionNoteOnce(
        tx,
        current,
        "Payment for an outdated quote was rejected and queued for refund",
        opts.sessionId,
        paymentIntent,
      );
      return { kind: "refund" as const, job: current };
    }

    const approved = await transition(jobId, "approved", "system", { set: { stripePaymentIntent: paymentIntent }, note: "Payment received" }, tx);
    return { kind: "approved" as const, job: approved };
  });

  if (outcome.kind === "refund") {
    if (paymentIntent && stripeConfigured()) {
      try {
        // Omit a fixed idempotency key so a transient 5xx isn't replayed by Stripe for 24h;
        // charge_already_refunded below handles retries if a prior attempt actually succeeded.
        await stripe().refunds.create({
          payment_intent: paymentIntent,
          reason: "requested_by_customer",
          metadata: { jobId, staleSessionId: opts.sessionId ?? "" },
        });
      } catch (err) {
        if ((err as { code?: string })?.code === "charge_already_refunded") {
          return outcome.job;
        }
        console.error(`[ops] Failed to refund stale payment ${paymentIntent} for job ${jobId}:`, err);
        throw err;
      }
    } else {
      console.warn(`[ops] Rejected stale checkout session ${opts.sessionId} for job ${jobId}; manual refund required if charged`);
    }
    return outcome.job;
  }

  if (outcome.kind === "already_processed") return outcome.job;
  return startJob(jobId);
}

async function startJob(jobId: string) {
  const job = await transition(jobId, "in_progress", "system");
  const def = jobType(job.type);
  if (def.fulfiller !== "agent") {
    // Notify ops. A real deployment would page/email; the ops console listens on the ops channel.
    console.log(`[ops] New ${def.title} job ${job.id} needs an operator: ${appUrl()}/ops/jobs/${job.id}`);
    await addEvent(jobId, "progress", { note: "Ops notified" }, "system");
  }
  // Operator-only jobs stop here; agent and hybrid jobs also need the agent to run.
  if (def.fulfiller === "operator") return job;
  if (demoMode()) {
    // Demo: no worker process; run in this one. Claimed first so a stray worker skips it.
    await db.update(schema.jobs).set({ agentClaimedAt: new Date() }).where(eq(schema.jobs.id, jobId));
    void import("@/lib/jobs/runner").then((m) => m.runJob(job));
  } else if (def.fulfiller === "agent" && def.researchTask && hostResearch()) {
    // Claimed so the worker skips it; the founder's assistant picks it up over MCP.
    await db.update(schema.jobs).set({ agentClaimedAt: new Date(), hostRun: true }).where(eq(schema.jobs.id, jobId));
    await addEvent(jobId, "progress", { note: "Waiting for your assistant (Claude or Codex) to run the research" }, "system");
  } else {
    wakeWorker();
  }
  return job;
}

export async function cancelJob(ctx: Ctx, jobId: string) {
  const job = await loadJob(jobId);
  const staleSessionId = await withOwnedBrandLock(ctx, job.brandId, async (tx) => {
    const current = await loadJob(jobId, tx);
    if (!["draft", "quoted"].includes(current.status)) throw new InvalidStateError("Only unpaid jobs can be cancelled here");
    await transition(jobId, "cancelled", "user", { actorId: ctx.userId, set: { stripeCheckoutSession: null } }, tx);
    return current.stripeCheckoutSession;
  });
  await expireCheckoutSession(staleSessionId);
  return getJob(ctx, jobId);
}

export async function acceptJob(ctx: Ctx, jobId: string) {
  const job = await loadJob(jobId);
  await withOwnedBrandLock(ctx, job.brandId, (tx) => transition(jobId, "accepted", "user", { actorId: ctx.userId }, tx));
  return getJob(ctx, jobId);
}

/** Message inside the job thread. Brand members and operators both post here. */
export async function postJobMessage(ctx: Ctx, jobId: string, text: string, opts: { asOperator?: boolean } = {}) {
  const job = await loadJob(jobId);
  await withBrandLock(job.brandId, async (tx, brand) => {
    const isTeam = brand.ownerId === ctx.userId || (await isMember(brand.id, ctx.userId, tx));
    const isOperator = ctx.role === "operator";
    if (opts.asOperator && !isOperator) throw new ForbiddenError("Operators only");
    if (!isTeam && !isOperator) throw new ForbiddenError("Not allowed");
    const actor: Actor = opts.asOperator ? "operator" : isTeam ? "user" : "operator";
    const body = text.trim().slice(0, 4000);
    if (!body) throw new InvalidStateError("Empty message");
    await addEvent(jobId, "message", { text: body }, actor, ctx.userId, tx);
    await notify(await loadJob(jobId, tx), tx);
  });
  return getJob(ctx, jobId);
}

// ---------- Operator actions ----------

function requireOperator(ctx: Ctx) {
  if (ctx.role !== "operator") throw new ForbiddenError("Operators only");
}

export async function listOpsJobs(ctx: Ctx, filter: { status?: JobStatus[]; mine?: boolean } = {}) {
  requireOperator(ctx);
  const where = [
    filter.status?.length ? inArray(schema.jobs.status, filter.status) : undefined,
    filter.mine ? eq(schema.jobs.operatorId, ctx.userId) : undefined,
  ].filter(Boolean);
  const rows = await db
    .select({ job: schema.jobs, brandName: schema.brands.name, ownerEmail: schema.users.email })
    .from(schema.jobs)
    .innerJoin(schema.brands, eq(schema.brands.id, schema.jobs.brandId))
    .innerJoin(schema.users, eq(schema.users.id, schema.brands.ownerId))
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(schema.jobs.updatedAt))
    .limit(200);
  return rows.map((r) => ({ ...r.job, brandName: r.brandName, ownerEmail: r.ownerEmail, title: jobType(r.job.type).title }));
}

export async function claimJob(ctx: Ctx, jobId: string) {
  requireOperator(ctx);
  const [job] = await db
    .update(schema.jobs)
    .set({ operatorId: ctx.userId, updatedAt: new Date() })
    .where(and(eq(schema.jobs.id, jobId), isNull(schema.jobs.operatorId)))
    .returning();
  if (!job) throw new InvalidStateError("Job already claimed");
  await addEvent(jobId, "progress", { step: "assigned", note: "Operator assigned" }, "operator", ctx.userId);
  await notify(job);
  return getJob(ctx, jobId);
}

export async function postProgress(ctx: Ctx, jobId: string, input: { step?: string; note: string }) {
  requireOperator(ctx);
  const job = await loadJob(jobId);
  if (input.step && !jobType(job.type).steps.some((s) => s.key === input.step)) {
    throw new InvalidStateError(`Unknown step ${input.step}`);
  }
  await addEvent(jobId, "progress", { ...(input.step && { step: input.step }), note: input.note }, "operator", ctx.userId);
  await db.update(schema.jobs).set({ updatedAt: new Date() }).where(eq(schema.jobs.id, jobId));
  await notify(job);
  return getJob(ctx, jobId);
}

export async function operatorDeliver(ctx: Ctx, jobId: string, result: unknown) {
  requireOperator(ctx);
  const job = await loadJob(jobId);
  // An operator can pick up a job the agent failed on and deliver it by hand.
  if (job.status === "failed") await transition(jobId, "in_progress", "operator", { actorId: ctx.userId, note: "Operator took over" });
  await deliverJob(jobId, result, "operator", ctx.userId);
  return getJob(ctx, jobId);
}

export async function operatorFail(ctx: Ctx, jobId: string, reason: string) {
  requireOperator(ctx);
  await transition(jobId, "failed", "operator", { actorId: ctx.userId, note: reason });
  return getJob(ctx, jobId);
}

// ---------- Delivery (agents and operators) ----------

export class ResultValidationError extends Error {
  status = 422;
}

/** Validate and attach a result, then summarize in chat and attach to the Brand Brain. */
export async function deliverJob(jobId: string, rawResult: unknown, actor: Actor, actorId?: string, tx?: Transaction) {
  const job = await loadJob(jobId, tx);
  const def = jobType(job.type);
  const parsed = def.resultSchema.safeParse(rawResult);
  if (!parsed.success) throw new ResultValidationError(z.prettifyError(parsed.error));
  const result = parsed.data as Record<string, unknown>;

  const delivered = await transition(jobId, "delivered", actor, { actorId, set: { result } }, tx);
  await addEvent(jobId, "result", { summary: def.title }, actor, actorId, tx);
  await addEvent(jobId, "progress", { step: "delivered", note: "Delivered" }, actor, actorId, tx);

  const brief = await latestBrief(job.brandId, tx);
  const { content, proposedEdits } = def.summarize(result, brief.fields);
  const attachments: MessageAttachments = { jobRefs: [jobId] };
  if (proposedEdits?.length) attachments.proposedEdits = proposedEdits;
  await postToBrand(job.brandId, { content, attachments }, tx);
  if (def.stageOnDelivery) await advanceStage(job.brandId, def.stageOnDelivery, tx);
  return delivered;
}

/** The founder's assistant finished a host-run job. Validation errors go back to the assistant to fix. */
export async function submitHostResult(ctx: Ctx, jobId: string, rawResult: unknown) {
  const job = await loadJob(jobId);
  await withMemberBrandLock(ctx, job.brandId, async (tx) => {
    const current = await loadJob(jobId, tx);
    if (!current.hostRun || current.status !== "in_progress") {
      throw new InvalidStateError(`This job is ${current.status} and isn't waiting on your assistant`);
    }
    await deliverJob(jobId, rawResult, "agent", ctx.userId, tx);
  });
  return getJob(ctx, jobId);
}

/** Agent failure. The reason goes to ops; the founder gets a plain status and no internals. */
export async function failJob(jobId: string, reason: string) {
  const job = await transition(jobId, "failed", "agent", { note: reason });
  await postToBrand(job.brandId, {
    content: `The ${jobType(job.type).title.toLowerCase()} hit a problem on our side. A Vybd operator has been notified and will finish it by hand.`,
    attachments: { jobRefs: [jobId] },
  });
  console.log(`[ops] Job ${jobId} failed and needs an operator: ${reason}`);
  return job;
}

/** Apply a proposed brief edit from a job summary message ("Price confirmed"). */
export async function applyProposedEdit(ctx: Ctx, messageId: string, index: number) {
  const msg = await db.query.messages.findFirst({ where: eq(schema.messages.id, messageId) });
  if (!msg) throw new NotFoundError("Message not found");
  const conv = await db.query.conversations.findFirst({ where: eq(schema.conversations.id, msg.conversationId) });
  if (!conv) throw new NotFoundError("Conversation not found");
  const { brandId } = conv;
  await getMemberBrand(ctx, brandId);
  const edits = msg.attachments.proposedEdits ?? [];
  const edit = edits[index];
  if (!edit) throw new NotFoundError("Edit not found");
  if (edit.applied) return msg;
  if (edit.builderProposalId) {
    // Accepting in the builder applies it there; pulling brings it into the cache and the live brief.
    const { actAs, builderBrandId } = await ensureBuilderBrand(brandId);
    await getMemberBrand(ctx, brandId);
    await builder().acceptProposal(actAs, builderBrandId, edit.builderProposalId);
    await pullBrief(brandId);
  } else {
    await updateBrandBrief(ctx, brandId, briefFieldsSchema.parse(edit.patch), "job");
  }
  return withMemberBrandLock(ctx, brandId, async (tx) => {
    const current = await tx.query.messages.findFirst({ where: eq(schema.messages.id, messageId) });
    const proposedEdits = current?.attachments.proposedEdits;
    if (!current || !proposedEdits?.[index]) throw new NotFoundError("Edit not found");
    proposedEdits[index] = { ...proposedEdits[index], applied: true };
    return updateMessageAttachments(messageId, { ...current.attachments, proposedEdits }, tx);
  });
}

// ---------- Worker ----------

/** Atomically claim the next agent job that is ready to run. */
export async function claimNextAgentJob(): Promise<Job | null> {
  const rows = await db.execute<{ id: string }>(dsql`
    update jobs set agent_claimed_at = now()
    where id = (
      select id from jobs
      where status = 'in_progress' and fulfiller in ('agent', 'hybrid') and agent_claimed_at is null
      order by created_at
      for update skip locked
      limit 1
    )
    returning id`);
  const id = rows[0]?.id;
  return id ? loadJob(id) : null;
}

/** A hybrid job's agent finished its draft. Keep it for the operator, who reviews and delivers. */
export async function saveAgentDraft(jobId: string, draft: Record<string, unknown>) {
  // Only while the job is still open: an operator may have delivered, failed or cancelled it meanwhile.
  const saved = await db
    .update(schema.jobs)
    .set({ agentDraft: draft, updatedAt: new Date() })
    .where(and(eq(schema.jobs.id, jobId), eq(schema.jobs.status, "in_progress")))
    .returning({ id: schema.jobs.id });
  if (!saved.length) return false;
  await addAgentProgress(jobId, "", "Agent draft ready for operator review");
  return true;
}

export async function addAgentProgress(jobId: string, step: string, note: string) {
  const job = await loadJob(jobId);
  await addEvent(jobId, "progress", { ...(step && { step }), note }, "agent");
  await notify(job);
}
