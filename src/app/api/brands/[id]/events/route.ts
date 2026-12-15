import { watchBrandAccess } from "@/lib/services/brand-access-stream";
import { getMemberBrand } from "@/lib/services/brands";
import { errorResponse } from "@/lib/http";
import { getCtx } from "@/lib/session";

export const maxDuration = 300; // Clients reconnect and catch up on "ready".

/** Stream committed brand notifications while the viewer is on the team. */
export async function GET(req: Request, ctx: RouteContext<"/api/brands/[id]/events">) {
  const userCtx = await getCtx();
  if (!userCtx) return new Response("Unauthorized", { status: 401 });
  const { id } = await ctx.params;
  try {
    await getMemberBrand(userCtx, id);
  } catch (err) {
    return errorResponse(err);
  }

  const encoder = new TextEncoder();
  let stop = () => {};
  const stream = new ReadableStream({
    async start(controller) {
      let stopped = false;
      let watcher: ReturnType<typeof watchBrandAccess> | undefined;
      function cleanup() {
        if (stopped) return false;
        stopped = true;
        req.signal.removeEventListener("abort", onAbort);
        watcher?.close();
        return true;
      }
      function onAbort() {
        if (cleanup()) controller.close();
      }
      function send(payload: string) {
        if (!stopped) controller.enqueue(encoder.encode(`data: ${payload}\n\n`));
      }
      stop = cleanup;
      req.signal.addEventListener("abort", onAbort, { once: true });
      if (req.signal.aborted) return onAbort();
      try {
        watcher = watchBrandAccess(userCtx, id, {
          onEvent: send,
          onHeartbeat: () => send('{"type":"ping"}'),
          onAccessLost: () => {
            send('{"type":"access_lost"}');
            onAbort();
          },
          onError: (err) => {
            if (cleanup()) controller.error(err);
          },
        });
        await watcher.ready;
        await watcher.check(() => send('{"type":"ready"}'));
      } catch (err) {
        if (cleanup()) controller.error(err);
      }
    },
    cancel() {
      stop();
    },
  });
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" },
  });
}
