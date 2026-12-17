import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { anthropic, describeAnthropicError, FALLBACK_PARAMS, MODEL } from "@/lib/anthropic";
import { type BriefDiff, formatValue, BRIEF_FIELDS } from "@/lib/brief";
import { chatProvider, describeOpenRouterError, type ORMessage, type ORTool, streamCompletion } from "@/lib/openrouter";
import { getMemberBrand, listMembers, memberName, requireBrandMembership, withBrandLock, type Member } from "@/lib/services/brands";
import { getBrandBrief } from "@/lib/services/brief";
import type { Ctx } from "@/lib/services/context";
import { appendMessage, listFormerMessageAuthors, listMessages, type Message } from "@/lib/services/conversations";
import { getFeedback } from "@/lib/services/feedback";
import { listJobs, type JobView } from "@/lib/services/jobs";
import { listLanes, STALLED_DAYS } from "@/lib/services/lanes";
import { listProducts } from "@/lib/services/products";
import { describeProduct } from "@/lib/products";
import { scoreFrom } from "@/lib/services/score";
import { GATE_RESPONSES, GATE_YES, UNLOCK_SCORE } from "@/lib/score";
import { jsonSchemaFor, runTool, TOOLS, toolsFor } from "@/lib/tools";
import { DEFAULT_NEXT_STEPS, type MessageAttachments, type NextStep, type NextStepKind } from "@/lib/types";
import { runDemoTurn } from "@/lib/demo/chat";
import { ORCHESTRATOR_SYSTEM } from "./prompts";

export type ChatEvent =
  | { type: "user_message"; message: Message }
  | { type: "text"; delta: string }
  | { type: "tool"; name: string; status: "start" | "done" | "error" }
  | { type: "brief"; version: number; changed: string[] }
  | { type: "job"; jobId: string }
  | { type: "chips"; chips: string[] }
  | { type: "next_steps"; steps: NextStep[] }
  | { type: "done"; message: Message }
  | { type: "error"; error: string; message?: Message };

const NEXT_STEP_KINDS = DEFAULT_NEXT_STEPS.map((s) => s.kind) as [NextStepKind, ...NextStepKind[]];

// UI-only tools for our web chat. MCP hosts render their own UI, so these never leave the orchestrator.
const UI_TOOLS = {
  suggest_replies: {
    description: "Show 2–4 quick-reply chips under your message. The founder taps one to send it as their answer.",
    input: z.object({ chips: z.array(z.string().max(60)).min(1).max(4) }),
  },
  suggest_next_steps: {
    description: "Show next-step cards (market_snapshot, share_page, find_suppliers, invite) under your message.",
    input: z.object({ steps: z.array(z.enum(NEXT_STEP_KINDS)).min(1).max(3) }),
  },
} as const;

// Web chat is scoped to one brand: brand-picking tools are dropped and brandId is injected.
const WEB_TOOLS = toolsFor("web").filter((t) => t.name !== "list_brands" && t.name !== "create_brand");

function buildTools(): Anthropic.Beta.BetaTool[] {
  const domain = WEB_TOOLS.map((t) => {
    const input = "brandScoped" in t && t.brandScoped ? (t.input as z.ZodObject).omit({ brandId: true }) : t.input;
    return {
      name: t.name,
      description: t.description,
      input_schema: jsonSchemaFor(input as z.ZodObject) as Anthropic.Beta.BetaTool.InputSchema,
      eager_input_streaming: true,
    };
  });
  const ui = Object.entries(UI_TOOLS).map(([name, t]) => ({
    name,
    description: t.description,
    input_schema: jsonSchemaFor(t.input) as Anthropic.Beta.BetaTool.InputSchema,
    eager_input_streaming: true,
  }));
  return [...domain, ...ui];
}

const TOOL_DEFS = buildTools();

const OR_TOOLS: ORTool[] = TOOL_DEFS.map((t) => ({
  type: "function",
  function: { name: t.name, description: t.description ?? "", parameters: t.input_schema },
}));

type Gap = { id: string; text: string; lane: string; task?: string };

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Says a lane has no owner. "You own Positioning" or "a Product lane decision" must not match.
const UNOWNED =
  /\b(no owner|no one owns|nobody owns|nobody(?:'s| has| is)? (?:claimed|taken|picked)|unowned|unassigned|unclaimed|needs? an owner|without an owner|(?:hasn't|has not|isn't|is not|not yet|not) (?:been )?claimed|up for grabs)\b/i;
// Says a task has stalled. A bare "this week" or "in 3 days" must not match.
const STALLED =
  /\b(stall(?:ed|ing)?|stuck|overdue|hasn't moved|has not moved|no progress|untouched|(?:open|sitting|waiting) (?:for )?(?:over |more than )?(?:a week|\d+ days|weeks))\b/i;

/**
 * Did this reply flag the gap? Only when one sentence names the lane (or the stalled task) and says what is
 * wrong with it: no owner for a lane gap, stalled for a task gap. Naming the lane or task alone doesn't count,
 * so a reply that only touched on it leaves the gap to be raised on a later turn.
 */
export function mentionsGap(reply: string, gap: Pick<Gap, "lane" | "task">) {
  const lane = new RegExp(String.raw`\b${escape(gap.lane)}\b`, "i");
  return reply.split(/(?<=[.!?\n])\s+/).some((s) => {
    if (!gap.task) return lane.test(s) && UNOWNED.test(s);
    const named = s.toLowerCase().includes(gap.task.toLowerCase()) || lane.test(s);
    return named && STALLED.test(s);
  });
}

/** Longest product line in <brand_state>. */
export const PRODUCT_LINE_MAX = 300;

/**
 * The <brand_state> block for one turn. `raised` holds the ids of gaps already flagged in this conversation
 * (from earlier replies' attachments), so "flag each gap once" is enforced here, not left to the model.
 * Returns the block and the gaps this turn asks the agent to flag.
 */
async function brandState(ctx: Ctx, brandId: string, members: Member[], raised: Set<string>) {
  const [brief, jobs, feedback, lanes, products] = await Promise.all([
    getBrandBrief(ctx, brandId),
    listJobs(ctx, brandId),
    getFeedback(ctx, brandId),
    listLanes(ctx, brandId),
    listProducts(ctx, brandId),
  ]);
  const me = members.find((m) => m.userId === ctx.userId);
  const team =
    members.length > 1
      ? `Team: ${members.map((m) => `${memberName(m)}${m.role === "owner" ? " (owner)" : ""}`).join(", ")}. This turn is from ${me ? memberName(me) : "a member"}.`
      : "Team: solo founder (no one invited yet).";
  const score = scoreFrom({
    fields: brief.fields,
    sharePublished: feedback.published,
    jobs,
    counted: feedback.counted,
    members: members.length,
  });
  const scoreLine = score.unlocked
    ? `Brand Score: ${score.score}/100. Bar cleared; Autopilot reward earned.`
    : `Brand Score: ${score.score}/100 (bar: ${UNLOCK_SCORE} plus ${GATE_RESPONSES} counted responses with ${GATE_YES} "would buy"; gate ${score.gateMet ? "met" : "not met"}). Next quest: ${score.next ? `${score.next.title} (${score.next.detail}): ${score.next.why}` : "none"}. Open quests: ${score.quests
        .filter((q) => !q.done)
        .map((q) => `${q.title} ${q.detail}`)
        .join("; ")}.`;
  const fields = BRIEF_FIELDS.map((k) => `${k}: ${formatValue(brief.fields[k]) || "(empty)"}`).join("\n");
  // Long descriptions and links would bloat every turn; list_products has the full record.
  const clip = (line: string) => (line.length > PRODUCT_LINE_MAX ? `${line.slice(0, PRODUCT_LINE_MAX)}… (more in list_products)` : line);
  const productLines = products.length
    ? products.map((p) => `- ${clip(describeProduct(p))} [${p.id}]`).join("\n")
    : "(none saved yet)";
  const jobLines = jobs.length
    ? jobs.map((j) => `- ${j.title} [${j.id}] ${j.status}${j.priceCents ? ` $${j.priceCents / 100}` : ""}`).join("\n")
    : "(none)";
  const fb = feedback.published
    ? `Share page live at ${feedback.url}: ${feedback.total} responses (yes ${feedback.counts.yes}, maybe ${feedback.counts.maybe}, no ${feedback.counts.no}).`
    : "Share page not published.";
  const shared = members.length > 1;
  const owner = (id: string | null) => {
    if (!id) return "unowned";
    const m = members.find((x) => x.userId === id);
    return m ? memberName(m) : "a former member";
  };
  // listLanes already leaves needsOwner and stalled false on a solo founder's brand. Gaps already raised
  // lose their marker and aren't named again below: restating them is what made models repeat them.
  const laneLines = lanes
    .map((l) => {
      const open = l.tasks.filter((t) => !t.done);
      const shown = open.slice(0, 5).map((t) => `"${t.title}"${t.stalled && !raised.has(`task:${t.id}`) ? " (stalled)" : ""}`);
      const more = open.length > shown.length ? `, +${open.length - shown.length} more` : "";
      const marker = l.needsOwner && !raised.has(`lane:${l.id}`) ? " (needs an owner)" : "";
      return `- ${l.title}: ${owner(l.ownerId)}${marker}. Open tasks: ${shown.length ? shown.join(", ") + more : "none"}`;
    })
    .join("\n");
  const gaps: Gap[] = lanes.flatMap((l) => [
    ...(l.needsOwner ? [{ id: `lane:${l.id}`, text: `nobody owns ${l.title}`, lane: l.title }] : []),
    ...l.tasks
      .filter((t) => t.stalled)
      .map((t) => ({ id: `task:${t.id}`, text: `"${t.title}" in ${l.title} (${owner(l.ownerId)}) open over ${STALLED_DAYS} days`, lane: l.title, task: t.title })),
  ]);
  const fresh = gaps.filter((g) => !raised.has(g.id));
  const old = gaps.filter((g) => raised.has(g.id));
  // The instruction sits next to the data: weaker models follow it here and drop it when it's only in the system prompt.
  const gapLine = !shared
    ? "Gaps: not tracked for a solo founder."
    : !gaps.length
      ? "Gaps: none."
      : [
          fresh.length && `Gaps to raise now (not mentioned yet in this conversation; end your reply with one sentence about them, see Team gaps): ${fresh.map((g) => g.text).join("; ")}.`,
          old.length && `${old.length} other ${old.length === 1 ? "gap was" : "gaps were"} already raised in this conversation: don't bring ${old.length === 1 ? "it" : "them"} up again unless someone asks who owns what.`,
        ]
          .filter(Boolean)
          .join("\n");
  const text = `<brand_state>
Brand: ${brief.name} (stage: ${brief.stage}, brief v${brief.version}, usable: ${brief.usable ? "yes" : "no"})
${fields}

Products:
${productLines}

Jobs:
${jobLines}

${fb}

${team}

Lanes:
${laneLines || "(none)"}
${gapLine}

${scoreLine}
</brand_state>`;
  return { text, toRaise: fresh };
}

/**
 * Rebuild model history from stored messages. Job and operator notes become assistant text.
 * On shared brands, user turns are prefixed with the author's name so the agent can tell people apart.
 */
function toHistory(rows: Message[], names: Map<string, string>): Anthropic.Beta.BetaMessageParam[] {
  const out: Anthropic.Beta.BetaMessageParam[] = [];
  for (const m of rows.slice(-40)) {
    if (!m.content.trim()) continue;
    const role = m.role === "user" ? "user" : "assistant";
    const author = m.role === "user" && m.authorId ? names.get(m.authorId) : undefined;
    const text =
      m.role === "operator"
        ? `(Message from a Vybd operator) ${m.content}`
        : m.role === "system"
          ? `(Note) ${m.content}`
          : author
            ? `[${author}] ${m.content}`
            : m.content;
    const last = out[out.length - 1];
    if (last && last.role === role && typeof last.content === "string") {
      last.content += `\n\n${text}`;
    } else {
      out.push({ role, content: text });
    }
  }
  if (out[0]?.role === "assistant") out.unshift({ role: "user", content: "(conversation start)" });
  return out;
}

/**
 * Run one founder turn: stream the reply, execute tools against the service layer, and persist
 * the assistant message with its attachments (brief diff, job cards, chips, next steps).
 */
export async function runChatTurn(opts: {
  ctx: Ctx;
  brandId: string;
  conversationId: string;
  text: string;
  emit: (e: ChatEvent) => void;
  signal?: AbortSignal;
}) {
  const { ctx, brandId, conversationId, emit } = opts;
  const members = await listMembers(brandId);
  const rows = await listMessages(ctx, conversationId);
  const recentRows = rows.slice(-40);
  const formerAuthors = await listFormerMessageAuthors(recentRows, members);
  const names = new Map(members.map((m) => [m.userId, memberName(m)]));
  for (const author of formerAuthors) names.set(author.userId, author.name);
  const history = toHistory(rows, names.size > 1 ? names : new Map());
  // Include every reply when tracking previously raised lane and task gaps.
  const raised = new Set(rows.flatMap((m) => m.attachments.gapsRaised ?? []));
  const state = await brandState(ctx, brandId, members, raised);
  opts.signal?.throwIfAborted();
  const userMessage = await withBrandLock(brandId, async (tx, brand) => {
    await requireBrandMembership(ctx, brand, tx);
    return appendMessage(conversationId, { role: "user", content: opts.text, authorId: ctx.userId }, tx);
  });
  emit({ type: "user_message", message: userMessage });

  const messages: Anthropic.Beta.BetaMessageParam[] = [
    ...history,
    {
      role: "user",
      content: [
        { type: "text", text: state.text },
        { type: "text", text: opts.text },
      ],
    },
  ];
  if (history.length && history[history.length - 1].role === "user") {
    // Two user turns in a row (e.g. a previous reply failed). The API merges them; keep it explicit.
    messages.splice(history.length, 0, { role: "assistant", content: "(no reply)" });
  }

  let text = "";
  const attachments: MessageAttachments = {};
  const briefDiff: BriefDiff = {};
  const jobRefs: string[] = [];
  let jsonRetries = 0;
  const provider = chatProvider();

  /** Same tool loop as below, over OpenRouter's OpenAI-style API (free models for development). */
  async function openRouterLoop() {
    const or: ORMessage[] = [
      { role: "system", content: ORCHESTRATOR_SYSTEM },
      ...messages.slice(0, -1).map((m) => ({ role: m.role, content: m.content as string })),
      { role: "user", content: `${state.text}\n\n${opts.text}` },
    ];
    for (let turn = 0; turn < 10; turn++) {
      const res = await streamCompletion({ messages: or, tools: OR_TOOLS, signal: opts.signal }, (delta) => {
        text += delta;
        emit({ type: "text", delta });
      });
      if (res.toolCalls.length === 0) break;
      or.push({ role: "assistant", content: res.content || null, tool_calls: res.toolCalls });
      for (const call of res.toolCalls) {
        opts.signal?.throwIfAborted();
        let input: unknown;
        try {
          input = JSON.parse(call.function.arguments || "{}");
        } catch {
          or.push({ role: "tool", tool_call_id: call.id, content: "Error: arguments were not valid JSON. Retry the call." });
          continue;
        }
        const use = { type: "tool_use", id: call.id, name: call.function.name, input } as Anthropic.Beta.BetaToolUseBlock;
        const result = await executeTool(use, { ctx, brandId, emit, attachments, briefDiff, jobRefs });
        const content = typeof result.content === "string" ? result.content : JSON.stringify(result.content);
        or.push({ role: "tool", tool_call_id: call.id, content: result.is_error ? `Error: ${content}` : content });
      }
      if (text && !text.endsWith("\n")) text += "\n\n";
    }
  }

  /** Scripted turn for offline demos (VYBD_DEMO=1); same tool path, no model. */
  async function demoLoop() {
    await runDemoTurn({
      ctx,
      brandId,
      text: opts.text,
      say: async (line) => {
        for (const word of line.match(/\S+\s*/g) ?? []) {
          opts.signal?.throwIfAborted();
          text += word;
          emit({ type: "text", delta: word });
          await new Promise((r) => setTimeout(r, 30));
        }
      },
      call: (name, input) =>
        executeTool({ type: "tool_use", id: `demo_${name}_${Date.now()}`, name, input } as Anthropic.Beta.BetaToolUseBlock, {
          ctx,
          brandId,
          emit,
          attachments,
          briefDiff,
          jobRefs,
        }),
    });
  }

  try {
    if (provider === "demo") await demoLoop();
    else if (provider === "openrouter") await openRouterLoop();
    else for (let turn = 0; turn < 10; turn++) {
      const stream = anthropic().beta.messages.stream(
        {
          model: MODEL,
          max_tokens: 64000,
          ...FALLBACK_PARAMS,
          output_config: { effort: "medium" },
          cache_control: { type: "ephemeral" },
          system: ORCHESTRATOR_SYSTEM,
          tools: TOOL_DEFS,
          messages,
        },
        { signal: opts.signal },
      );
      stream.on("text", (delta) => {
        text += delta;
        emit({ type: "text", delta });
      });

      let message: Anthropic.Beta.BetaMessage;
      try {
        message = await stream.finalMessage();
        jsonRetries = 0;
      } catch (err) {
        // With eager input streaming, unparseable tool JSON rejects here. Retry that turn only.
        if (err instanceof Anthropic.APIError || opts.signal?.aborted || jsonRetries++ >= 2) throw err;
        continue;
      }

      if (message.stop_reason === "refusal") {
        if (!text) {
          text = "I can't help with that one. Want to get back to shaping the brand?";
          emit({ type: "text", delta: text });
        }
        break;
      }
      if (message.stop_reason === "pause_turn") {
        messages.push({ role: "assistant", content: message.content });
        continue;
      }
      const toolUses = message.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
      if (toolUses.length === 0) break;
      if (message.stop_reason === "max_tokens") throw new Error("Reply was cut off.");

      messages.push({ role: "assistant", content: message.content });
      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      for (const use of toolUses) {
        opts.signal?.throwIfAborted();
        results.push(await executeTool(use, { ctx, brandId, emit, attachments, briefDiff, jobRefs }));
      }
      messages.push({ role: "user", content: results });
      if (text && !text.endsWith("\n")) text += "\n\n";
    }
  } catch (err) {
    const aborted = opts.signal?.aborted;
    const error = aborted ? "Stopped." : provider === "openrouter" ? describeOpenRouterError(err) : describeAnthropicError(err);
    if (!aborted) console.error("[chat] turn failed", err);
    const saved = await persist();
    emit({ type: "error", error, message: saved ?? undefined });
    return;
  }

  // Never a dead end: a usable brief with no suggested follow-up gets the default next steps.
  if (!attachments.chips?.length && !attachments.nextSteps?.length) {
    const brief = await getBrandBrief(ctx, brandId);
    if (brief.usable) {
      attachments.nextSteps = DEFAULT_NEXT_STEPS;
      emit({ type: "next_steps", steps: DEFAULT_NEXT_STEPS });
    }
  }
  const saved = await persist();
  if (saved) emit({ type: "done", message: saved });

  async function persist() {
    if (Object.keys(briefDiff).length) attachments.briefDiff = briefDiff;
    if (jobRefs.length) attachments.jobRefs = jobRefs;
    if (!text.trim() && Object.keys(attachments).length === 0) return null;
    // Track the gaps the reply actually mentions.
    const flagged = state.toRaise.filter((g) => mentionsGap(text, g)).map((g) => g.id);
    if (flagged.length) attachments.gapsRaised = flagged;
    return withBrandLock(brandId, async (tx, brand) => {
      await requireBrandMembership(ctx, brand, tx);
      return appendMessage(conversationId, { role: "assistant", content: text.trim(), attachments }, tx);
    });
  }
}

async function executeTool(
  use: Anthropic.Beta.BetaToolUseBlock,
  s: {
    ctx: Ctx;
    brandId: string;
    emit: (e: ChatEvent) => void;
    attachments: MessageAttachments;
    briefDiff: BriefDiff;
    jobRefs: string[];
  },
): Promise<Anthropic.Beta.BetaToolResultBlockParam> {
  await getMemberBrand(s.ctx, s.brandId);
  const ok = (content: unknown): Anthropic.Beta.BetaToolResultBlockParam => ({
    type: "tool_result",
    tool_use_id: use.id,
    content: typeof content === "string" ? content : JSON.stringify(content),
  });
  const fail = (error: string): Anthropic.Beta.BetaToolResultBlockParam => {
    s.emit({ type: "tool", name: use.name, status: "error" });
    return { type: "tool_result", tool_use_id: use.id, is_error: true, content: error };
  };

  if (use.name === "suggest_replies") {
    const parsed = UI_TOOLS.suggest_replies.input.safeParse(use.input);
    if (!parsed.success) return fail(z.prettifyError(parsed.error));
    s.attachments.chips = parsed.data.chips;
    s.emit({ type: "chips", chips: parsed.data.chips });
    return ok("Chips shown.");
  }
  if (use.name === "suggest_next_steps") {
    const parsed = UI_TOOLS.suggest_next_steps.input.safeParse(use.input);
    if (!parsed.success) return fail(z.prettifyError(parsed.error));
    const steps = DEFAULT_NEXT_STEPS.filter((st) => parsed.data.steps.includes(st.kind));
    s.attachments.nextSteps = steps;
    s.emit({ type: "next_steps", steps });
    return ok("Next steps shown.");
  }

  s.emit({ type: "tool", name: use.name, status: "start" });
  const def = TOOLS.find((t) => t.name === use.name);
  const input = { ...(use.input as Record<string, unknown>) };
  if (def && "brandScoped" in def && def.brandScoped) input.brandId = s.brandId;
  const res = await runTool(use.name, input, { ctx: s.ctx, surface: "web" });
  if (!res.ok) return fail(res.error);
  s.emit({ type: "tool", name: use.name, status: "done" });

  if (use.name === "update_brand_brief") {
    const r = res.result as { version: number; changed: string[] };
    const r2 = res.result as { diff: BriefDiff };
    for (const [k, v] of Object.entries(r2.diff)) {
      const key = k as keyof BriefDiff;
      s.briefDiff[key] = { from: s.briefDiff[key]?.from ?? v!.from, to: v!.to };
    }
    s.emit({ type: "brief", version: r.version, changed: r.changed });
  }
  if (use.name === "quote_job" || use.name === "approve_job") {
    const job = res.result as Pick<JobView, "id">;
    if (!s.jobRefs.includes(job.id)) s.jobRefs.push(job.id);
    s.emit({ type: "job", jobId: job.id });
  }
  return ok(res.headline ? `${res.headline}\n${JSON.stringify(res.result, null, 2)}` : res.result);
}
