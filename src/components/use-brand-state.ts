"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { BrandState } from "@/lib/services/brand-state";
import type { Message } from "@/lib/services/conversations";

const REFRESH_DELAY = 120;
const RETRY_DELAYS = [500, 1500];

function createRefreshBatch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

export function createBrandStateRefresher(
  brandId: string,
  onState: (state: BrandState) => void,
  onFailure: (failed: boolean) => void,
  onAccessLost: () => void,
) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  let retries = 0;
  let active: ReturnType<typeof createRefreshBatch> | undefined;
  let queued: ReturnType<typeof createRefreshBatch> | undefined;

  function schedule(delay: number) {
    timer = setTimeout(() => void read(), delay);
  }

  async function read() {
    // A retry starts a fresh read, so it also covers calls queued before it starts.
    if (active && queued) void active.promise.then(queued.resolve);
    active ??= queued;
    queued = undefined;
    let nextState: BrandState | undefined;
    let retryable = false;
    try {
      const response = await fetch(`/api/brands/${brandId}/state`, { cache: "no-store", signal: controller.signal });
      if (!controller.signal.aborted && [401, 403, 404].includes(response.status)) {
        dispose();
        onAccessLost();
        return;
      }
      if (response.ok) nextState = await response.json();
      else retryable = response.status === 408 || response.status === 429 || response.status >= 500;
    } catch {
      retryable = true;
    }
    if (controller.signal.aborted) return;

    if (!nextState && retryable && retries < RETRY_DELAYS.length) {
      schedule(RETRY_DELAYS[retries++]);
      return;
    }

    if (nextState) onState(nextState);
    onFailure(!nextState);
    active?.resolve();
    active = undefined;
    retries = 0;

    // Settle the callers this read covered even if more events arrived during it.
    if (queued) schedule(REFRESH_DELAY);
  }

  function refresh() {
    if (controller.signal.aborted) return Promise.resolve();
    if (queued) return queued.promise;
    queued = createRefreshBatch();
    if (!active) schedule(REFRESH_DELAY);
    return queued.promise;
  }

  function dispose() {
    clearTimeout(timer);
    controller.abort();
    active?.resolve();
    queued?.resolve();
    active = undefined;
    queued = undefined;
  }

  return { refresh, dispose };
}

export function reconcileChatMessages(snapshot: BrandState, acknowledged: Message[]) {
  const ids = new Set(snapshot.messages.map((message) => message.id));
  const pendingChatMessages = acknowledged.filter((message) => !ids.has(message.id));
  if (!pendingChatMessages.length) return { state: snapshot, pendingChatMessages };

  const messages = [...snapshot.messages, ...pendingChatMessages].sort(
    (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
  );
  return { state: { ...snapshot, messages }, pendingChatMessages };
}

/**
 * Brand screen state, kept live: the server pushes a notification for every change to the brand
 * (from this tab, another tab, MCP, the worker or an operator) and we refetch.
 */
export function useBrandState(initial: BrandState) {
  const [{ state, pendingChatMessages }, setView] = useState(() => reconcileChatMessages(initial, []));
  const [flash, setFlash] = useState<{ keys: string[]; at: number }>({ keys: [], at: 0 });
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [accessLost, setAccessLost] = useState(false);
  const brandId = initial.brand.id;
  const refresher = useRef<{ brandId: string; refresh: () => Promise<void> } | null>(null);

  const rememberChatMessage = useCallback((message: Message) => {
    setView((current) => {
      const next = reconcileChatMessages(current.state, [message]);
      if (!next.pendingChatMessages.length) return current;
      return { state: next.state, pendingChatMessages: [...current.pendingChatMessages, message] };
    });
  }, []);

  const refresh = useCallback(() => {
    const current = refresher.current;
    return current?.brandId === brandId ? current.refresh() : Promise.resolve();
  }, [brandId]);

  useEffect(() => {
    let es: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout>;
    let stopped = false;
    const stop = () => {
      stopped = true;
      es?.close();
      es = null;
      clearTimeout(retry);
      refresher.current = null;
      dispose();
    };
    const loseAccess = () => {
      stop();
      setAccessLost(true);
    };
    const { refresh, dispose } = createBrandStateRefresher(brandId, (snapshot) => {
      setView((current) => reconcileChatMessages(snapshot, current.pendingChatMessages));
    }, setRefreshFailed, loseAccess);
    refresher.current = { brandId, refresh };
    const connect = () => {
      if (stopped) return;
      const source = new EventSource(`/api/brands/${brandId}/events`);
      es = source;
      source.onmessage = (e) => {
        if (es !== source) return;
        const event = JSON.parse(e.data) as { type: string; changed?: string[] };
        if (event.type === "ping") return;
        if (event.type === "access_lost") return loseAccess();
        if (event.type === "brief" && event.changed?.length) setFlash({ keys: event.changed, at: Date.now() });
        void refresh(); // Includes ready, to catch up after (re)connect.
      };
      source.onerror = () => {
        if (es !== source) return;
        source.close();
        es = null;
        // EventSource doesn't expose the HTTP status if a reconnect is denied.
        void refresh();
        retry = setTimeout(connect, 2000);
      };
    };
    connect();
    return stop;
  }, [brandId]);

  const hasPendingChatReply = pendingChatMessages.some((message) => message.role === "assistant");
  return { state, refresh, refreshFailed, flash, rememberChatMessage, hasPendingChatReply, accessLost };
}
