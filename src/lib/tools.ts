import { z } from "zod";
import { appUrl } from "@/lib/stripe";
import { BRIEF_FIELDS, briefFieldsSchema } from "@/lib/brief";
import { JOB_TYPE_KEYS, jobType } from "@/lib/jobs/registry";
import { createBrand, listBrands } from "@/lib/services/brands";
import { getBrandBrief, updateBrandBrief, type BriefSource } from "@/lib/services/brief";
import type { Ctx } from "@/lib/services/context";
import type { ResearchTaskContext } from "@/lib/jobs/types";
import { createSharePage, getFeedback } from "@/lib/services/feedback";
import { getOrCreateInvite } from "@/lib/services/invites";
import { approveJob, getJob, listJobs, quoteJob, submitHostResult, type JobView } from "@/lib/services/jobs";
import { addLaneTask, claimLane, listLanes, releaseLane, setLaneTaskDone } from "@/lib/services/lanes";
import { listProducts, removeProduct, upsertProduct } from "@/lib/services/products";
import { getReadiness } from "@/lib/services/readiness";
import { MAX_PRODUCTS, productFieldsSchema } from "@/lib/products";
import { type Scope, SCOPES } from "@/lib/scopes";

/**
 * One tool table backs every surface: our web orchestrator calls these as Anthropic tools,
 * and the MCP server exposes the same names, schemas and handlers to Claude, ChatGPT or any agent.
 */
export type ToolSurface = "web" | "mcp";
/**
 * `scopes` is what an OAuth caller's token grants. Only the signed-in web app may leave it out and call anything;
 * an MCP call without scopes is granted nothing.
 */
export type ToolContext = { ctx: Ctx; surface: ToolSurface; scopes?: readonly Scope[] };

type ToolDef<S extends z.ZodObject, R> = {
  name: string;
  description: string;
  input: S;
  /** The OAuth scope a token needs to call this tool. */
  scope: Scope;
  /** Tools scoped to one brand get brandId injected by the web orchestrator. */
  brandScoped?: boolean;
  /** Limit a tool to some surfaces. Default: all. */
  surfaces?: ToolSurface[];
  /** Changes state. MCP calls to these post an activity entry to the brand thread. */
  writes?: boolean;
  handler: (args: z.infer<S>, tc: ToolContext) => Promise<R>;
  headline?: (result: R) => string;
};

function tool<S extends z.ZodObject, R>(def: ToolDef<S, R>) {
  return def;
}

const brandId = z.string().uuid().describe("The brand's id (from list_brands or create_brand).");
const laneId = z.string().uuid().describe("The lane's id from list_lanes.");
const jobTypeEnum = z.enum(JOB_TYPE_KEYS as [string, ...string[]]);

function oneLine(title: string) {
  return title.replace(/\s+/g, " ").trim();
}

function sourceFor(surface: ToolSurface): BriefSource {
  return surface === "mcp" ? "mcp" : "chat";
}

/** True when an MCP caller can deliver a host-run job itself (submit_job_result needs brand:write). */
const canRunHostJobs = ({ surface, scopes }: Pick<ToolContext, "surface" | "scopes">) =>
  surface === "mcp" && Boolean(scopes?.includes("brand:write"));

async function taskContextFor(job: JobView, tc: Pick<ToolContext, "surface" | "scopes">): Promise<ResearchTaskContext | undefined> {
  if (!canRunHostJobs(tc) || !job.awaitingHost) return undefined;
  return jobType(job.type).loadTaskContext?.(job.brandId);
}

/** Strip internals the model doesn't need (events can be long). Hands over a research task only to a caller that can submit it. */
function summarizeJob(
  job: JobView,
  tc: Pick<ToolContext, "surface" | "scopes"> = { surface: "web" },
  taskContext?: ResearchTaskContext,
) {
  const def = jobType(job.type);
  const task = canRunHostJobs(tc) && job.awaitingHost && def.researchTask ? def.researchTask(job.spec as never, taskContext) : null;
  return {
    id: job.id,
    brandId: job.brandId,
    type: job.type,
    title: job.title,
    status: job.status,
    spec: job.spec,
    price: job.priceCents === 0 ? "Free" : `$${(job.priceCents / 100).toFixed(2)}`,
    etaDays: job.etaDays,
    fulfiller: job.fulfillerLabel,
    deliverable: job.deliverable,
    progress: job.steps.map((s, i) => ({ step: s.label, done: i <= job.reachedStep })),
    messages: job.events
      .filter((e) => e.kind === "message")
      .slice(-5)
      .map((e) => ({ from: e.actor, author: e.authorName ?? null, text: e.payload.text })),
    result: job.result,
    ...(task && {
      researchTask: {
        todo: `This job runs on you. Do the research below with your own web search tools, then call submit_job_result with jobId "${job.id}" and the result. Tell the founder you're on it first; it takes a few minutes.`,
        ...task,
      },
    }),
    ...(tc.surface === "web" &&
      job.awaitingHost && { note: "This job runs in the founder's connected assistant (Claude or Codex), not here." }),
    ...(tc.surface === "mcp" &&
      job.awaitingHost &&
      !task && { note: "This job runs on a connected assistant allowed to edit brands, not on this connection." }),
  };
}

export const TOOLS = [
  tool({
    name: "list_brands",
    scope: "brand:read",
    description: "List the signed-in user's brands with their stage. Each brand is a workspace for one idea.",
    input: z.object({}),
    handler: async (_args, { ctx }) =>
      (await listBrands(ctx)).map((b) => ({ id: b.id, name: b.name, stage: b.stage, createdAt: b.createdAt })),
  }),
  tool({
    name: "create_brand",
    scope: "brand:write",
    writes: true,
    description:
      "Create a new brand workspace for an idea. Use a working name if the founder has none yet; it can change later.",
    input: z.object({ name: z.string().max(80).optional().describe("Working name for the brand.") }),
    handler: async (args, { ctx }) => {
      const brand = await createBrand(ctx, args);
      return { id: brand.id, name: brand.name, stage: brand.stage };
    },
  }),
  tool({
    name: "get_brand_brief",
    scope: "brand:read",
    description:
      "Get the brand's current Brand Brief: fields, version, which fields are pending, and whether it is usable (has one-liner, customer and positioning).",
    input: z.object({ brandId }),
    brandScoped: true,
    handler: async (args, { ctx }) => getBrandBrief(ctx, args.brandId),
  }),
  tool({
    name: "update_brand_brief",
    scope: "brand:write",
    writes: true,
    description: `Patch Brand Brief fields as soon as the founder gives you information. Only include fields that changed; send the complete new value for a field (arrays replace). Writes a new brief version. Fields: ${BRIEF_FIELDS.join(", ")}. Use 'asking' to mark which fields your next question is about.`,
    input: z.object({
      brandId,
      fields: briefFieldsSchema.describe("Fields to set. Omit fields you are not changing."),
      asking: z
        .array(z.enum(BRIEF_FIELDS))
        .optional()
        .describe("Fields your next question asks about. Shown as 'Asking now…' in the brief panel."),
    }),
    brandScoped: true,
    handler: async (args, { ctx, surface }) => {
      const res = await updateBrandBrief(ctx, args.brandId, args.fields, sourceFor(surface), {
        pending: args.asking,
      });
      return { version: res.version, changed: Object.keys(res.diff), diff: res.diff, usable: res.usable, fields: res.fields };
    },
  }),
  tool({
    name: "quote_job",
    scope: "brand:write",
    writes: true,
    description: `Quote a unit of work for the brand. Creates a quoted job with price, ETA and who fulfils it; nothing is charged until the founder approves. Types: market_snapshot (${jobType("market_snapshot").deliverable}), customer_research (${jobType("customer_research").deliverable}), positioning (${jobType("positioning").deliverable}), naming (${jobType("naming").deliverable}), find_suppliers (${jobType("find_suppliers").deliverable}), brand_research (${jobType("brand_research").deliverable}). Fill the spec from the brief; anything omitted is drafted from the brief.`,
    input: z.object({
      brandId,
      type: jobTypeEnum,
      spec: z
        .record(z.string(), z.unknown())
        .optional()
        .describe(
          "market_snapshot: {market, notes}. customer_research: {market, notes}. positioning: {market, notes}. naming: {market, style, notes}. find_suppliers: {products[], materials, moq, targetUnitCost, regions[], mustHaves[], notes}; omit products to source every product from list_products, or pass the names of some of them (names only, not the lines from brand_state) and their saved details are filled in. materials, moq and targetUnitCost apply to every product and replace that saved target in each product line; leave them empty to use the saved ones. brand_research: {}.",
        ),
    }),
    brandScoped: true,
    handler: async (args, tc) => summarizeJob(await quoteJob(tc.ctx, args.brandId, args.type, args.spec ?? {}), tc),
  }),
  tool({
    name: "approve_job",
    scope: "jobs:approve",
    writes: true,
    description:
      "Approve a quoted job on the founder's explicit instruction. Free jobs start immediately. Paid jobs return a checkout link the founder must open to pay; never claim payment happened.",
    input: z.object({ jobId: z.string().uuid() }),
    handler: async (args, tc) => {
      const { job, checkoutUrl } = await approveJob(tc.ctx, args.jobId);
      return { ...summarizeJob(job, tc, await taskContextFor(job, tc)), checkoutUrl };
    },
  }),
  tool({
    name: "get_job",
    scope: "brand:read",
    description: "Get a job's status, progress steps, recent messages and result.",
    input: z.object({ jobId: z.string().uuid() }),
    handler: async (args, tc) => {
      const job = await getJob(tc.ctx, args.jobId);
      return summarizeJob(job, tc, await taskContextFor(job, tc));
    },
  }),
  tool({
    name: "submit_job_result",
    scope: "brand:write",
    writes: true,
    description:
      "Deliver a job that runs on you (approve_job or get_job returned researchTask). Pass the full result matching researchTask.resultSchema. If it's rejected, fix what the error names and submit again.",
    input: z.object({
      jobId: z.string().uuid(),
      result: z.record(z.string(), z.unknown()).describe("The finished result, matching researchTask.resultSchema."),
    }),
    surfaces: ["mcp"],
    handler: async (args, tc) => {
      const job = await submitHostResult(tc.ctx, args.jobId, args.result);
      return { ...summarizeJob(job, tc), delivered: true, appUrl: `${appUrl()}/brands/${job.brandId}?job=${job.id}` };
    },
  }),
  tool({
    name: "list_jobs",
    scope: "brand:read",
    description: "List the brand's jobs with status and progress.",
    input: z.object({ brandId }),
    brandScoped: true,
    handler: async (args, tc) =>
      (await listJobs(tc.ctx, args.brandId)).map((j) => ({
        ...summarizeJob(j, tc),
        researchTask: undefined,
        runsOnYou: canRunHostJobs(tc) && j.awaitingHost ? "Call get_job for the research task." : undefined,
        result: undefined,
        messages: undefined,
        hasResult: Boolean(j.result),
      })),
  }),
  tool({
    name: "create_share_page",
    scope: "brand:write",
    writes: true,
    description:
      "Publish the brief as a public page that asks 'would you buy this?', the price people would pay, and an email for launch. Returns the URL to share.",
    input: z.object({ brandId }),
    brandScoped: true,
    handler: async (args, { ctx }) => createSharePage(ctx, args.brandId),
  }),
  tool({
    name: "invite_member",
    scope: "brand:write",
    description:
      "Get the brand's invite link so friends can join and build it together. The link works for anyone, lasts 7 days, and the owner can reset it. Returns the URL to share.",
    input: z.object({ brandId }),
    brandScoped: true,
    handler: async (args, { ctx }) => getOrCreateInvite(ctx, args.brandId),
  }),
  tool({
    name: "list_lanes",
    scope: "brand:read",
    description: "List the brand's lanes with their current owners and task checklists. Call this first to get lane and task IDs before making changes.",
    input: z.object({ brandId }),
    brandScoped: true,
    handler: async ({ brandId }, { ctx }) => listLanes(ctx, brandId),
    headline: (lanes) => {
      if (!lanes.length) return "No lanes yet.";
      const claimed = lanes.filter((lane) => lane.ownerId !== null).length;
      const unowned = lanes.filter((lane) => lane.needsOwner).map((lane) => oneLine(lane.title));
      const stalled = lanes.flatMap((lane) => lane.tasks).filter((t) => t.stalled).length;
      return [
        `${lanes.length} ${lanes.length === 1 ? "lane" : "lanes"}, ${claimed} claimed.`,
        unowned.length && `Needs an owner: ${unowned.join(", ")}.`,
        stalled && `${stalled} stalled ${stalled === 1 ? "task" : "tasks"}.`,
      ]
        .filter(Boolean)
        .join(" ");
    },
  }),
  tool({
    name: "claim_lane",
    scope: "brand:write",
    writes: true,
    description: "Claim an unassigned lane for the signed-in brand teammate.",
    input: z.object({ brandId, laneId }),
    brandScoped: true,
    handler: async ({ brandId, laneId }, { ctx }) => claimLane(ctx, laneId, brandId),
    headline: (lane) => `You own the ${oneLine(lane.title)} lane.`,
  }),
  tool({
    name: "release_lane",
    scope: "brand:write",
    writes: true,
    description: "Make a lane unassigned. The lane owner or brand owner can release it.",
    input: z.object({ brandId, laneId }),
    brandScoped: true,
    handler: async ({ brandId, laneId }, { ctx }) => releaseLane(ctx, laneId, brandId),
    headline: (lane) => `The ${oneLine(lane.title)} lane is unassigned.`,
  }),
  tool({
    name: "add_task",
    scope: "brand:write",
    writes: true,
    description: "Append a task to a lane's checklist. Any brand teammate can add a task.",
    input: z.object({ brandId, laneId, title: z.string().trim().min(1).max(200) }),
    brandScoped: true,
    handler: async ({ brandId, laneId, title }, { ctx }) => addLaneTask(ctx, laneId, title, brandId),
    headline: (task) => `Added “${oneLine(task.title)}”.`,
  }),
  tool({
    name: "update_task",
    scope: "brand:write",
    writes: true,
    description: "Mark a checklist task complete or incomplete. Only the lane owner can do this.",
    input: z.object({
      brandId,
      taskId: z.string().uuid().describe("The task's id from list_lanes or add_task."),
      done: z.boolean().describe("True to mark complete, false to mark incomplete."),
    }),
    brandScoped: true,
    handler: async ({ brandId, taskId, done }, { ctx }) => setLaneTaskDone(ctx, taskId, done, brandId),
    headline: (task) => `Marked “${oneLine(task.title)}” ${task.done ? "complete" : "incomplete"}.`,
  }),
  tool({
    name: "get_readiness",
    scope: "brand:read",
    description: "Check whether a brand is ready for supply chain handoff. Returns each rule's status, the next action, and whether the brief may be out of date.",
    input: z.object({ brandId }),
    brandScoped: true,
    handler: async ({ brandId }, { ctx }) => getReadiness(ctx, brandId),
    headline: ({ rules, briefStale }) => {
      const unmet = rules.find((rule) => !rule.passed);
      const status = unmet ? `Not ready for supply chain. First unmet check is “${unmet.label}”.` : "Ready for supply chain.";
      return briefStale ? `${status} Based on the last synced brief, which may be out of date.` : status;
    },
  }),
  tool({
    name: "list_products",
    scope: "brand:read",
    description:
      "List the products the brand plans to sell: materials, size, target unit cost, MOQ, retail price and reference links. Call this to get product IDs before changing one.",
    input: z.object({ brandId }),
    brandScoped: true,
    handler: async ({ brandId }, { ctx }) => listProducts(ctx, brandId),
    headline: (products) =>
      products.length
        ? `${products.length} ${products.length === 1 ? "product" : "products"}: ${products.map((p) => p.name).join(", ")}.`
        : "No products yet.",
  }),
  tool({
    name: "upsert_product",
    scope: "brand:write",
    writes: true,
    description: `Save a product as soon as the founder describes one. With productId, changes that product. Without it, name picks the product (case-insensitive): an existing one is updated, otherwise a new one is created. Only include fields that changed; "" clears text, null clears a number. Money is in USD. A brand can have up to ${MAX_PRODUCTS} products. find_suppliers quotes use these.`,
    input: productFieldsSchema.partial().extend({
      brandId,
      productId: z.string().uuid().optional().describe("The product's id from list_products. Omit to match or create by name."),
    }),
    brandScoped: true,
    handler: async ({ brandId, ...input }, { ctx }) => upsertProduct(ctx, brandId, input),
    headline: (p) => `${p.created ? "Added" : p.changed ? "Saved" : "No changes to"} ${p.name}.`,
  }),
  tool({
    name: "remove_product",
    scope: "brand:write",
    writes: true,
    description: "Delete a product from the brand. Only on the founder's clear instruction; it can't be undone.",
    input: z.object({ brandId, productId: z.string().uuid().describe("The product's id from list_products.") }),
    brandScoped: true,
    handler: async ({ brandId, productId }, { ctx }) => removeProduct(ctx, brandId, productId),
    headline: (p) => `Removed ${oneLine(p.name)}.`,
  }),
  tool({
    name: "get_feedback",
    scope: "brand:read",
    description: "Aggregated responses from the brand's share page: would-buy counts, price answers and comments.",
    input: z.object({ brandId }),
    brandScoped: true,
    handler: async (args, { ctx }) => getFeedback(ctx, args.brandId),
  }),
] as const;

export type ToolName = (typeof TOOLS)[number]["name"];

export function findTool(name: string, surface?: ToolSurface) {
  const def = TOOLS.find((t) => t.name === name);
  if (!def || (surface && "surfaces" in def && def.surfaces && !(def.surfaces as ToolSurface[]).includes(surface))) return undefined;
  return def;
}

/** True when the caller's token grants the tool's scope. Web callers (no scopes) may call anything. */
export function toolAllowed(tool: { scope: Scope }, scopes?: readonly Scope[]) {
  return !scopes || scopes.includes(tool.scope);
}

/** Scopes to check for a call. Fails closed: only the web surface runs without scopes. */
const effectiveScopes = (surface: ToolSurface, scopes?: readonly Scope[]) => (surface === "web" ? scopes : (scopes ?? []));

/** Tools for a surface, narrowed to what the caller's scopes allow. */
export function toolsFor(surface: ToolSurface, scopes?: readonly Scope[]) {
  const granted = effectiveScopes(surface, scopes);
  return TOOLS.filter(
    (t) => (!("surfaces" in t) || !t.surfaces || (t.surfaces as ToolSurface[]).includes(surface)) && toolAllowed(t, granted),
  );
}

/** Validate input and run a tool. Errors come back as { error } so the model can recover. */
export async function runTool(name: string, rawInput: unknown, tc: ToolContext) {
  const def = findTool(name, tc.surface);
  if (!def) return { ok: false as const, error: `Unknown tool ${name}` };
  if (!toolAllowed(def, effectiveScopes(tc.surface, tc.scopes))) {
    return {
      ok: false as const,
      error: `${name} needs the ${def.scope} permission (“${SCOPES[def.scope]}”), which the founder didn't allow for this connection. The founder can do this in the Vybd web app, or revoke this agent in Settings → Connected agents and reconnect it with that permission selected on the consent screen.`,
    };
  }
  const parsed = def.input.safeParse(rawInput);
  if (!parsed.success) return { ok: false as const, error: `Invalid input: ${z.prettifyError(parsed.error)}` };
  try {
    // The selected definition pairs its input schema, handler, and result formatter.
    const { handler, headline } = def as ToolDef<z.ZodObject, unknown>;
    const result = await handler(parsed.data, tc);
    return { ok: true as const, result, ...(headline && { headline: headline(result) }) };
  } catch (err) {
    return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
  }
}

export function jsonSchemaFor(input: z.ZodObject) {
  return z.toJSONSchema(input, { target: "draft-7", io: "input" }) as Record<string, unknown>;
}
