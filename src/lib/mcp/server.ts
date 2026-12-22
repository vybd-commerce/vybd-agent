import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { INTERVIEW_SCRIPT, JOBS_GUIDE } from "@/lib/agent/prompts";
import { BRIEF_LABELS, type BriefFieldKey } from "@/lib/brief";
import { BRAND_SCOPES, type Scope } from "@/lib/scopes";
import { getMemberBrand } from "@/lib/services/brands";
import type { Ctx } from "@/lib/services/context";
import { logAgentActivity } from "@/lib/services/conversations";
import { appUrl } from "@/lib/stripe";
import { runTool, toolsFor } from "@/lib/tools";

const INTRO = `You are working with Vybd, a workspace where founders shape brand ideas into a living Brand Brief and buy real work on it (market research, supplier sourcing) from Vybd agents and operators. The brief is saved in the founder's Vybd account and shows up live in the Vybd web app.`;

/**
 * The MCP instructions, written for what this token can do: it only names tools the agent can see,
 * and says plainly where to send the founder for the rest.
 */
export function mcpPreamble(scopes: readonly Scope[]) {
  const web = `${appUrl()}/brands/<brandId>`;
  const read = scopes.includes("brand:read");
  const write = scopes.includes("brand:write");
  const approve = scopes.includes("jobs:approve");
  const parts = [INTRO];

  if (read && write) {
    parts.push(
      "Start by calling list_brands. If the founder is describing a new idea, call create_brand with a working name; if it matches an existing brand, use that one. Then run the interview below, writing to the brief with update_brand_brief as you learn things.",
      "Jobs that come back with researchTask run on you: say you're starting, do the research with your own web search, then call submit_job_result. Never invent competitors, prices or URLs.",
    );
  } else if (read) {
    parts.push(
      `This connection is read-only: it can read brands, briefs, products, jobs and lanes but can't change anything. Start by calling list_brands. When the founder wants to create or change something, send them to ${web}.`,
    );
  } else {
    parts.push(`This connection can't read brands, briefs or jobs; only use the tools you've been given. Send the founder to ${appUrl()} for the rest.`);
  }

  if (approve) {
    parts.push("Only call approve_job on the founder's explicit instruction.");
  } else if (write) {
    parts.push(`This connection can't approve jobs. After a quote, send the founder to ${web} to approve it there.`);
  }

  parts.push(`The founder can open any brand in the Vybd web app at ${web} to see the brief, jobs and team; mention it when it helps.`);
  parts.push(
    write
      ? "End every reply with one suggested next step the founder can say yes to. Once the brief is usable, offer: a market snapshot, customer research, a feedback page (create_share_page), finding suppliers, or inviting a friend to build it together (invite_member)."
      : "End every reply with one suggested next step the founder can say yes to.",
  );
  return parts.join("\n\n");
}

export function interviewPrompt(idea?: string, scopes: readonly Scope[] = BRAND_SCOPES) {
  return `${mcpPreamble(scopes)}

${INTERVIEW_SCRIPT}

${JOBS_GUIDE}

${
    scopes.includes("jobs:approve")
      ? "Payments: approve_job returns a checkout link for paid jobs. Give the founder the link to open; never say a payment happened."
      : "Payments: the founder approves and pays for jobs in the Vybd web app; never say a payment happened."
  }${
    idea ? `\n\nThe founder's idea, in their words: ${idea}` : "\n\nAsk the founder what they're thinking of making."
  }`;
}

type Obj = Record<string, unknown>;
const brandLink = (id: unknown) => `${appUrl()}/brands/${String(id)}`;

/** One readable line ahead of the JSON, so CLI hosts (Claude Code, Codex) show something a person can scan. */
export function headline(tool: string, result: unknown): string | null {
  const r = (result ?? {}) as Obj;
  switch (tool) {
    case "list_brands": {
      const list = result as Obj[];
      if (!list.length) return "No brands yet.";
      return `${list.length} brand${list.length === 1 ? "" : "s"}: ${list.map((b) => `${b.name} (${b.stage})`).join(", ")}`;
    }
    case "create_brand":
      return `Created ${r.name}. Open it: ${brandLink(r.id)}`;
    case "get_brand_brief":
      return `Brief v${r.version}${r.usable ? " · usable" : " · still needs one-liner, customer and positioning"}`;
    case "update_brand_brief": {
      const changed = (r.changed as string[] | undefined) ?? [];
      return changed.length ? `Brief v${r.version} · updated ${changed.join(", ")}` : `Brief v${r.version} · no changes`;
    }
    case "quote_job":
    case "approve_job":
    case "get_job":
    case "submit_job_result": {
      const parts = [`${r.title}: ${String(r.status).replace("_", " ")}`, String(r.price ?? "")];
      if (r.checkoutUrl) parts.push(`pay: ${r.checkoutUrl}`);
      if (r.researchTask) parts.push("runs on you: research task below");
      if (r.appUrl) parts.push(`view: ${r.appUrl}`);
      return parts.filter(Boolean).join(" · ");
    }
    case "list_jobs": {
      const list = result as Obj[];
      return list.length ? list.map((j) => `${j.title}: ${String(j.status).replace("_", " ")}`).join("; ") : "No jobs yet.";
    }
    case "create_share_page":
    case "invite_member":
      return r.url ? String(r.url) : null;
    default:
      return null;
  }
}

/** Brand and one-line summary for a state-changing call, as teammates read it in the thread. Null skips the entry. */
export function activityLine(tool: string, args: unknown, result: unknown): { brandId: string; summary: string } | null {
  const a = (args ?? {}) as Obj;
  const r = (result ?? {}) as Obj;
  const brandId = String(a.brandId ?? r.brandId ?? r.id);
  switch (tool) {
    case "create_brand":
      return { brandId, summary: `Created the brand ${r.name}` };
    case "update_brand_brief": {
      const changed = (r.changed as BriefFieldKey[] | undefined) ?? [];
      if (!changed.length) return null;
      return { brandId, summary: `Updated the brief: ${changed.map((k) => BRIEF_LABELS[k] ?? k).join(", ")}` };
    }
    case "quote_job":
      return { brandId, summary: `Quoted ${r.title} · ${r.price}` };
    case "approve_job":
      return { brandId, summary: r.checkoutUrl ? `Approved ${r.title}, waiting on payment` : `Approved ${r.title}` };
    case "submit_job_result":
      return { brandId, summary: `Delivered ${r.title}` };
    case "create_share_page":
      return { brandId, summary: "Published the share page" };
    case "claim_lane":
      return { brandId: String(r.brandId), summary: `Claimed the ${r.title} lane` };
    case "release_lane":
      return { brandId: String(r.brandId), summary: `Released the ${r.title} lane` };
    case "upsert_product":
      if (!r.changed) return null;
      return { brandId: String(r.brandId), summary: `${r.created ? "Added" : "Updated"} the product ${r.name}` };
    case "remove_product":
      return { brandId: String(r.brandId), summary: `Removed the product ${r.name}` };
    case "add_task":
    case "update_task": {
      const title = String(r.title).replace(/\s+/g, " ").trim();
      const summary = tool === "add_task"
        ? `Added task “${title}”`
        : `Marked “${title}” ${r.done ? "complete" : "incomplete"}`;
      return { brandId: brandId.toLowerCase(), summary };
    }
    default:
      return null;
  }
}

/**
 * Build an MCP server bound to one signed-in user. Tools are the same table the web agent uses,
 * narrowed to the token's scopes: tools it can't call aren't listed, and runTool refuses them anyway.
 */
export function createMcpServer(ctx: Ctx, opts: { clientName?: string | null; scopes: readonly Scope[] }) {
  const client = opts.clientName?.trim() || "an AI agent";
  const { scopes } = opts;
  const preamble = mcpPreamble(scopes);
  const has = (...needed: Scope[]) => needed.every((s) => scopes.includes(s));
  // Connected assistants act as teammates. Operator access belongs to the ops console.
  const teamCtx: Ctx = { userId: ctx.userId, role: "user" };
  const server = new McpServer(
    { name: "vybd", version: "1.0.0" },
    { instructions: preamble },
  );

  for (const tool of toolsFor("mcp", scopes)) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.input },
      async (args: unknown) => {
        const res = await runTool(tool.name, args, { ctx: teamCtx, surface: "mcp", scopes });
        if (!res.ok) return { content: [{ type: "text" as const, text: res.error }], isError: true };
        const activity = "writes" in tool && tool.writes ? activityLine(tool.name, args, res.result) : null;
        if (activity) {
          // The change already happened; a failed log must not make the agent retry it.
          await logAgentActivity(activity.brandId, { userId: ctx.userId, client, tool: tool.name, ...activity }).catch((err) =>
            console.error("MCP activity log failed", err),
          );
          try {
            await getMemberBrand(teamCtx, activity.brandId);
          } catch {
            return { content: [{ type: "text" as const, text: "Could not verify access to this brand" }], isError: true };
          }
        }
        const line = res.headline ?? headline(tool.name, res.result);
        return {
          content: [
            ...(line ? [{ type: "text" as const, text: line }] : []),
            { type: "text" as const, text: JSON.stringify(res.result, null, 2) },
          ],
        };
      },
    );
  }

  // Register only the prompts whose steps this token can carry out.
  if (has("brand:read", "brand:write")) server.registerPrompt(
    "start_brand_interview",
    {
      title: "Start a Vybd brand interview",
      description: "Shape a brand idea into a Vybd Brand Brief through a short interview.",
      argsSchema: { idea: z.string().optional().describe("The idea in the founder's own words") },
    },
    ({ idea }) => ({
      messages: [{ role: "user", content: { type: "text", text: interviewPrompt(idea, scopes) } }],
    }),
  );

  if (has("brand:read")) server.registerPrompt(
    "brand_status",
    {
      title: "Where is my brand?",
      description: "Summarize a brand's brief, gaps, jobs and the single best next step.",
      argsSchema: { brand: z.string().optional().describe("Brand name; defaults to the most recent") },
    },
    ({ brand }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `${preamble}

Give me a short status of ${brand ? `my brand "${brand}"` : "my most recent brand"}: call list_brands, then get_brand_brief, list_jobs and list_lanes for it. Reply in under 120 words: what the brief says in one line, which fields are missing, what jobs are running or done, team gaps (lanes with needsOwner: true and tasks with stalled: true, by name, or "none"), and the one next step you'd take. End with the web link ${appUrl()}/brands/<brandId>.`,
          },
        },
      ],
    }),
  );

  if (has("brand:read", "brand:write", "jobs:approve")) server.registerPrompt(
    "run_market_snapshot",
    {
      title: "Run a market snapshot",
      description: "Research 5–10 competitors, a price band and the open lane for a brand, using your own web search.",
      argsSchema: { brand: z.string().optional().describe("Brand name; defaults to the most recent") },
    },
    ({ brand }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `${preamble}

Run a market snapshot for ${brand ? `my brand "${brand}"` : "my most recent brand"}. Steps: list_brands, get_brand_brief (if it isn't usable yet, ask me the missing questions first), quote_job with type market_snapshot, then approve_job (I approve). If the job returns researchTask, do that research yourself with web search and call submit_job_result. If it's rejected, fix and resubmit. Finish with the open lane in one sentence and the web link.`,
          },
        },
      ],
    }),
  );

  if (has("brand:read", "brand:write", "jobs:approve")) server.registerPrompt(
    "run_customer_research",
    {
      title: "Run customer research",
      description: "Research 2–4 customer segments, pains in customers' words with sources, alternatives today, and willingness to pay.",
      argsSchema: { brand: z.string().optional().describe("Brand name; defaults to the most recent") },
    },
    ({ brand }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `${preamble}

Run customer research for ${brand ? `my brand "${brand}"` : "my most recent brand"}. Steps: list_brands, get_brand_brief (if it isn't usable yet, ask me the missing questions first), quote_job with type customer_research, then approve_job (I approve). If the job returns researchTask, use any share-page feedback included in it plus your own web search and call submit_job_result. If it's rejected, fix and resubmit. Finish with the top customer segments, willingness-to-pay range, and the web link.`,
          },
        },
      ],
    }),
  );

  if (has("brand:read", "brand:write", "jobs:approve")) server.registerPrompt(
    "run_positioning",
    {
      title: "Work on positioning",
      description: "Map how competitors position themselves and compare 3 positioning options with trade-offs, proof needed and sources.",
      argsSchema: { brand: z.string().optional().describe("Brand name; defaults to the most recent") },
    },
    ({ brand }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `${preamble}

Work on positioning for ${brand ? `my brand "${brand}"` : "my most recent brand"}. Steps: list_brands, get_brand_brief (if it has no one-liner or customer yet, ask me first), quote_job with type positioning, then approve_job (I approve). If the job returns researchTask, do that research yourself with web search and call submit_job_result. If it's rejected, fix and resubmit. Finish with the 3 options and what each gives up, your recommendation, and the web link. Don't change the brief's positioning until I pick one.`,
          },
        },
      ],
    }),
  );

  if (has("brand:read", "brand:write", "jobs:approve")) server.registerPrompt(
    "run_naming",
    {
      title: "Generate & check brand names",
      description: "Generate 8–12 name candidates grouped by direction with .com availability hints and category conflict checks (not legal advice).",
      argsSchema: { brand: z.string().optional().describe("Brand name; defaults to the most recent") },
    },
    ({ brand }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `${preamble}

Work on brand naming for ${brand ? `my brand "${brand}"` : "my most recent brand"}. Steps: list_brands, get_brand_brief (if it has no one-liner or customer yet, ask me first), quote_job with type naming, then approve_job (I approve). If the job returns researchTask, do that research yourself with web search and call submit_job_result. If it's rejected, fix and resubmit. Finish with the candidates grouped by direction, .com hints, conflict notes (clearly marked as not legal advice), your shortlist recommendation, and the web link. Don't overwrite the brief's nameDirections until I pick a shortlist.`,
          },
        },
      ],
    }),
  );

  return server;
}
