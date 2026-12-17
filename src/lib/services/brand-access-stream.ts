import { listen } from "@/db";
import { getMemberBrand } from "./brands";
import { ForbiddenError, NotFoundError, type Ctx } from "./context";
import { brandChannel } from "./events";

/** Check access independently of the notification connection. */
export function watchBrandAccess(
  ctx: Ctx,
  brandId: string,
  callbacks: {
    onEvent: (payload: string) => void;
    onHeartbeat: () => void;
    onAccessLost: () => void;
    onError: (error: unknown) => void;
    shouldCheck?: (payload: string) => boolean;
  },
  options: { heartbeatMs?: number; retryListenerMs?: number } = {},
) {
  let closed = false;
  let pending = Promise.resolve();
  let retry: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe = () => {};
  let heartbeatPending = false;

  function onNotify(payload: string) {
    if (!closed && (!callbacks.shouldCheck || callbacks.shouldCheck(payload))) {
      void check(() => callbacks.onEvent(payload));
    }
  }

  async function subscribe() {
    try {
      const subscription = await listen(brandChannel(brandId), onNotify);
      unsubscribe = () => void subscription.unlisten().catch(() => {});
      if (closed) unsubscribe();
    } catch (error) {
      if (closed) return;
      if (!options.retryListenerMs) throw error;
      retry = setTimeout(() => void subscribe(), options.retryListenerMs);
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    clearTimeout(retry);
    unsubscribe();
  }

  function check(after?: () => void) {
    pending = pending.then(async () => {
      if (closed) return;
      try {
        await getMemberBrand(ctx, brandId);
        if (!closed) after?.();
      } catch (error) {
        if (closed) return;
        close();
        if (error instanceof ForbiddenError || error instanceof NotFoundError) callbacks.onAccessLost();
        else callbacks.onError(error);
      }
    });
    return pending;
  }

  const heartbeat = setInterval(() => {
    if (heartbeatPending) return;
    heartbeatPending = true;
    void check(callbacks.onHeartbeat).finally(() => { heartbeatPending = false; });
  }, options.heartbeatMs ?? 25_000);
  const ready = subscribe();
  return { ready, check, close };
}
