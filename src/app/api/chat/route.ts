import { z } from "zod";
import { runChatTurn, type ChatEvent } from "@/lib/agent/orchestrator";
import { watchBrandAccess } from "@/lib/services/brand-access-stream";
import { ensureConversation } from "@/lib/services/conversations";
import { ForbiddenError, NotFoundError } from "@/lib/services/context";
import { getCtx } from "@/lib/session";
import { errorResponse } from "@/lib/http";

export const maxDuration = 300;

const body = z.object({ brandId: z.string().uuid(), text: z.string().trim().min(1).max(8000) });

/** Streams one agent turn as server-sent events. */
export async function POST(req: Request) {
  const ctx = await getCtx();
  if (!ctx) return Response.json({ error: "Sign in required" }, { status: 401 });
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Invalid request" }, { status: 400 });
  const { brandId, text } = parsed.data;
  let conversation;
  try {
    conversation = await ensureConversation(ctx, brandId, "web");
  } catch (err) {
    return errorResponse(err);
  }

  const encoder = new TextEncoder();
  const turn = new AbortController();
  let watcher: ReturnType<typeof watchBrandAccess> | undefined;
  const onAbort = () => turn.abort();
  function cleanup() {
    turn.abort();
    watcher?.close();
    req.signal.removeEventListener("abort", onAbort);
  }

  const stream = new ReadableStream({
    async start(controller) {
      const emit = (event: ChatEvent) => {
        if (!turn.signal.aborted) controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      };
      req.signal.addEventListener("abort", onAbort, { once: true });
      if (req.signal.aborted) onAbort();
      try {
        if (!turn.signal.aborted) {
          watcher = watchBrandAccess(ctx, brandId, {
            shouldCheck: (payload) => JSON.parse(payload).type === "membership",
            onEvent: () => {},
            onHeartbeat: () => {},
            onAccessLost: onAbort,
            onError: (err) => {
              console.error("[chat] access check failed", err);
              emit({ type: "error", error: "Couldn’t verify brand access. Try again." });
              onAbort();
            },
          }, { heartbeatMs: 2_000, retryListenerMs: 2_000 });
          // Membership is checked even while the notification connection is unavailable.
          await watcher.check();
        }
        if (!turn.signal.aborted) {
          await runChatTurn({ ctx, brandId, conversationId: conversation!.id, text, emit, signal: turn.signal });
        }
      } catch (err) {
        if (!turn.signal.aborted && !(err instanceof ForbiddenError || err instanceof NotFoundError)) {
          console.error("[chat] turn failed", err);
          emit({ type: "error", error: "Couldn't finish the reply." });
        }
      } finally {
        cleanup();
        try {
          controller.close();
        } catch {
          // The client may have already canceled the stream.
        }
      }
    },
    cancel: cleanup,
  });
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" },
  });
}
