import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { anthropic, FALLBACK_PARAMS, MODEL } from "@/lib/anthropic";
import type { AgentRunHelpers } from "./types";

const MAX_TURNS = 12;

/**
 * Claude with web search, forced to finish through a schema-checked submit tool.
 * An invalid result goes back to the model to fix.
 */
export async function runResearchAgent<Result>(opts: {
  /** What the result is called in errors, e.g. "positioning". */
  name: string;
  system: string;
  prompt: string;
  submitTool: Anthropic.Beta.BetaTool;
  resultSchema: z.ZodType<Result>;
  progress: AgentRunHelpers["progress"];
  maxSearches?: number;
}): Promise<Result> {
  const { name, system, prompt, submitTool, resultSchema, progress, maxSearches = 15 } = opts;
  const client = anthropic();
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: prompt }];
  let searches = 0;

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const stream = client.beta.messages.stream({
      model: MODEL,
      max_tokens: 64000,
      ...FALLBACK_PARAMS,
      output_config: { effort: "medium" },
      system,
      tools: [{ type: "web_search_20260209", name: "web_search", max_uses: maxSearches }, submitTool],
      messages,
    });
    const message = await stream.finalMessage();

    const newSearches = message.content.filter((b) => b.type === "server_tool_use").length;
    if (newSearches > 0) {
      searches += newSearches;
      await progress("", `Ran ${searches} searches`);
    }

    if (message.stop_reason === "refusal") throw new Error("The research agent declined this request.");
    if (message.stop_reason === "max_tokens") throw new Error(`The ${name} output was truncated.`);
    messages.push({ role: "assistant", content: message.content });
    if (message.stop_reason === "pause_turn") continue;

    const toolUses = message.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
    if (toolUses.length === 0) {
      messages.push({ role: "user", content: `Finish by calling ${submitTool.name} with the full result.` });
      continue;
    }

    // The API rejects the next turn unless every tool_use gets a tool_result.
    const errors: Anthropic.Beta.BetaToolResultBlockParam[] = [];
    for (const use of toolUses) {
      let content = `Unknown tool. Call ${submitTool.name} with the full result.`;
      if (use.name === submitTool.name) {
        const parsed = resultSchema.safeParse(use.input);
        if (parsed.success) return parsed.data;
        content = `Invalid ${name}: ${z.prettifyError(parsed.error)}. Fix and call ${submitTool.name} again.`;
      }
      errors.push({ type: "tool_result", tool_use_id: use.id, is_error: true, content });
    }
    messages.push({ role: "user", content: errors });
  }
  throw new Error(`The research agent did not finish the ${name}.`);
}
