import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBrandStateRefresher, reconcileChatMessages } from "@/components/use-brand-state";
import type { BrandState } from "@/lib/services/brand-state";
import type { Message } from "@/lib/services/conversations";

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("brand state refresh", () => {
  const fetchState = vi.fn<typeof fetch>();
  const onState = vi.fn();
  const onFailure = vi.fn();
  let refresher: ReturnType<typeof createBrandStateRefresher>;
  const onAccessLost = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    fetchState.mockReset();
    onState.mockClear();
    onFailure.mockClear();
    vi.stubGlobal("fetch", fetchState);
    onAccessLost.mockClear();
    refresher = createBrandStateRefresher("brand-a", onState, onFailure, onAccessLost);
  });

  afterEach(() => {
    refresher.dispose();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("batches a mutation refresh and nearby SSE notifications into one read", async () => {
    const snapshot = { lanes: [{ ownerId: "owner" }] };
    fetchState.mockResolvedValueOnce(Response.json(snapshot));

    const direct = refresher.refresh();
    await vi.advanceTimersByTimeAsync(60);
    expect(refresher.refresh()).toBe(direct);
    await vi.runAllTimersAsync();
    await direct;

    expect(fetchState).toHaveBeenCalledTimes(1);
    expect(fetchState).toHaveBeenCalledWith("/api/brands/brand-a/state", {
      cache: "no-store",
      signal: expect.any(AbortSignal),
    });
    expect(onState).toHaveBeenCalledExactlyOnceWith(snapshot);
  });

  it("keeps mutation and chat callers waiting for a read started after their change", async () => {
    const response = deferredResponse();
    const older = { lanes: [{ ownerId: null }] };
    const newer = { lanes: [{ ownerId: "current-owner" }] };
    fetchState.mockReturnValueOnce(response.promise).mockResolvedValueOnce(Response.json(newer));

    const first = refresher.refresh();
    await vi.runAllTimersAsync();
    expect(fetchState).toHaveBeenCalledTimes(1);
    const mutation = vi.fn();
    mutation();
    const afterMutation = refresher.refresh();
    const afterChat = refresher.refresh();
    const resumed = vi.fn();
    void afterMutation.then(resumed);
    expect(afterMutation).not.toBe(first);
    expect(afterChat).toBe(afterMutation);
    await vi.runAllTimersAsync();
    expect(fetchState).toHaveBeenCalledTimes(1);

    response.resolve(Response.json(older));
    await vi.advanceTimersByTimeAsync(0);
    await first;
    expect(onState).toHaveBeenCalledExactlyOnceWith(older);
    expect(fetchState).toHaveBeenCalledTimes(1);
    expect(resumed).not.toHaveBeenCalled();

    await vi.runAllTimersAsync();
    await afterMutation;

    expect(fetchState).toHaveBeenCalledTimes(2);
    expect(onState).toHaveBeenCalledTimes(2);
    expect(onState).toHaveBeenLastCalledWith(newer);
    expect(resumed).toHaveBeenCalledTimes(1);
    expect(mutation).toHaveBeenCalledTimes(1);
  });

  it("applies snapshots and settles refreshes while SSE events keep queuing reads", async () => {
    const snapshots = ["first-owner", "second-owner", "third-owner"].map((ownerId) => ({ lanes: [{ ownerId }] }));
    const responses = snapshots.map(() => deferredResponse());
    for (const response of responses) fetchState.mockReturnValueOnce(response.promise);

    let covered = vi.fn();
    void refresher.refresh().then(covered);
    for (const [index, response] of responses.entries()) {
      await vi.advanceTimersByTimeAsync(120);
      expect(fetchState).toHaveBeenCalledTimes(index + 1);

      const settled = vi.fn();
      const refresh = refresher.refresh();
      void refresh.then(settled);
      expect(refresher.refresh()).toBe(refresh);
      expect(settled).not.toHaveBeenCalled();

      response.resolve(Response.json(snapshots[index]));
      await vi.advanceTimersByTimeAsync(0);

      expect(onState).toHaveBeenCalledTimes(index + 1);
      expect(onState).toHaveBeenLastCalledWith(snapshots[index]);
      expect(covered).toHaveBeenCalledTimes(1);
      expect(settled).not.toHaveBeenCalled();
      expect(fetchState).toHaveBeenCalledTimes(index + 1);
      covered = settled;
    }
  });

  it("recovers from HTTP and network failures without a new refresh signal", async () => {
    const snapshot = { lanes: [{ ownerId: "owner" }] };
    fetchState.mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(Response.json(snapshot));

    const mutate = vi.fn().mockResolvedValue(undefined);
    const finished = vi.fn();
    const update = (async () => {
      await mutate();
      await refresher.refresh();
      finished();
    })();
    await vi.advanceTimersByTimeAsync(120);
    expect(onFailure).not.toHaveBeenCalled();
    expect(onState).not.toHaveBeenCalled();
    expect(finished).not.toHaveBeenCalled();
    const duringBackoff = refresher.refresh();
    await vi.advanceTimersByTimeAsync(500);
    expect(onFailure).not.toHaveBeenCalled();
    expect(finished).not.toHaveBeenCalled();

    await vi.runAllTimersAsync();
    await Promise.all([update, duringBackoff]);
    expect(fetchState).toHaveBeenCalledTimes(3);
    expect(onState).toHaveBeenCalledExactlyOnceWith(snapshot);
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(false);
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(finished).toHaveBeenCalledTimes(1);
  });

  it("bounds automatic retries and allows a manual refresh to recover afterward", async () => {
    fetchState.mockImplementation(async () => new Response(null, { status: 503 }));
    const settled = vi.fn();
    void refresher.refresh().then(settled);
    await vi.advanceTimersByTimeAsync(620);
    expect(fetchState).toHaveBeenCalledTimes(2);
    expect(onFailure).not.toHaveBeenCalled();
    expect(settled).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(fetchState).toHaveBeenCalledTimes(3);
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(true);
    expect(settled).toHaveBeenCalledTimes(1);

    fetchState.mockResolvedValueOnce(Response.json({ lanes: [] }));
    void refresher.refresh();
    await vi.runAllTimersAsync();
    expect(fetchState).toHaveBeenCalledTimes(4);
    expect(onFailure).toHaveBeenLastCalledWith(false);
  });

  it("reports a non-retryable error after one read", async () => {
    fetchState.mockResolvedValueOnce(new Response(null, { status: 400 }));
    const refresh = refresher.refresh();
    await vi.runAllTimersAsync();
    await refresh;
    expect(fetchState).toHaveBeenCalledTimes(1);
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(true);
    expect(onState).not.toHaveBeenCalled();
  });

  it("stops refreshing after a denied workspace read and settles callers", async () => {
    fetchState.mockResolvedValueOnce(new Response(null, { status: 403 }));
    const refresh = refresher.refresh();
    await vi.runAllTimersAsync();
    await refresh;
    await refresher.refresh();
    expect(onAccessLost).toHaveBeenCalledTimes(1);
    expect(fetchState).toHaveBeenCalledTimes(1);
    expect(onFailure).not.toHaveBeenCalled();
    expect(onState).not.toHaveBeenCalled();
  });

  it("keeps the acknowledged chat turn through terminal failure and reconciles it by ID on recovery", async () => {
    const sent: Message = {
      id: "user", conversationId: "chat", role: "user", authorId: "owner",
      content: "Tell me what's next", attachments: {}, createdAt: new Date(0),
    };
    const reply: Message = {
      ...sent, id: "reply", role: "assistant", authorId: null,
      content: "Start with a market snapshot", attachments: { chips: ["Show me"] }, createdAt: new Date(1),
    };
    const initial = { messages: [] } as unknown as BrandState;
    let view = reconcileChatMessages(initial, [sent, reply]);
    onState.mockImplementation((snapshot: BrandState) => {
      view = reconcileChatMessages(snapshot, view.pendingChatMessages);
    });
    fetchState.mockImplementation(async () => new Response(null, { status: 503 }));

    const afterChat = refresher.refresh();
    await vi.runAllTimersAsync();
    await afterChat;
    expect(onFailure).toHaveBeenLastCalledWith(true);
    expect(view.state.messages).toEqual([sent, reply]);

    fetchState.mockResolvedValueOnce(Response.json({ messages: [sent] }));
    const stale = refresher.refresh();
    await vi.runAllTimersAsync();
    await stale;
    expect(view.state.messages.map(({ id }) => id)).toEqual([sent.id, reply.id]);
    expect(view.pendingChatMessages).toEqual([reply]);

    const persistedReply = { ...reply, attachments: { chips: ["Start the snapshot"] } };
    fetchState.mockResolvedValueOnce(Response.json({ messages: [sent, persistedReply] }));
    const recovered = refresher.refresh();
    await vi.runAllTimersAsync();
    await recovered;
    expect(onFailure).toHaveBeenLastCalledWith(false);
    expect(view.state.messages.map(({ id }) => id)).toEqual([sent.id, reply.id]);
    expect(view.state.messages[1].attachments).toEqual(persistedReply.attachments);
    expect(view.pendingChatMessages).toEqual([]);
  });

  it("cancels a scheduled retry on disposal", async () => {
    fetchState.mockResolvedValueOnce(new Response(null, { status: 503 }));
    const refresh = refresher.refresh();
    await vi.advanceTimersByTimeAsync(120);
    refresher.dispose();
    await refresh;
    await vi.runAllTimersAsync();
    expect(fetchState).toHaveBeenCalledTimes(1);
  });

  it("aborts an in-flight read and ignores its result on disposal", async () => {
    const response = deferredResponse();
    fetchState.mockReturnValueOnce(response.promise);
    const refresh = refresher.refresh();
    await vi.runAllTimersAsync();
    const queued = refresher.refresh();
    const signal = fetchState.mock.calls[0][1]?.signal;

    refresher.dispose();
    await Promise.all([refresh, queued]);
    expect(signal?.aborted).toBe(true);
    response.resolve(Response.json({ lanes: [] }));
    await vi.runAllTimersAsync();
    expect(onState).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
  });
});
