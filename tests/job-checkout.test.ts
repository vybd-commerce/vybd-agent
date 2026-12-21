import { beforeEach, describe, expect, it, vi } from "vitest";

const { stripeMock, state, txMock, dbMock } = vi.hoisted(() => {
  const stripeMock = {
    checkout: {
      sessions: {
        create: vi.fn(),
        retrieve: vi.fn(),
        expire: vi.fn(),
      },
    },
    refunds: {
      create: vi.fn(),
    },
  };

  const state = {
    jobs: [] as Array<Record<string, unknown>>,
    events: [] as Array<Record<string, unknown>>,
    brand: { id: "brand-1", ownerId: "owner-1", name: "Acme Brand" },
  };

  const txMock = {
    query: {
      jobs: {
        findFirst: vi.fn(async () => state.jobs.at(-1)),
      },
      jobEvents: {
        findFirst: vi.fn(async () => undefined as Record<string, unknown> | undefined),
      },
    },
    select: vi.fn(() => ({
      from: () => ({
        leftJoin: () => ({
          where: () => ({
            orderBy: async () => [],
          }),
        }),
      }),
    })),
    insert: vi.fn(() => ({
      values: (val: Record<string, unknown>) => ({
        returning: async () => {
          const row = { id: `ev-${state.events.length + 1}`, createdAt: new Date(), ...val };
          state.events.push(row);
          return [row];
        },
      }),
    })),
    update: vi.fn(() => ({
      set: (patch: Record<string, unknown>) => ({
        where: () => {
          const current = state.jobs[0];
          if (current) Object.assign(current, patch);
          return {
            returning: async () => (current ? [current] : []),
          };
        },
      }),
    })),
    execute: vi.fn(async () => []),
  };

  const dbMock = {
    ...txMock,
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(txMock)),
  };

  return { stripeMock, state, txMock, dbMock };
});

vi.mock("@/db", () => ({
  db: dbMock,
  schema: {
    jobs: { id: "id", brandId: "brandId", status: "status", createdAt: "createdAt" },
    jobEvents: { jobId: "jobId", kind: "kind", payload: "payload", actorId: "actorId", createdAt: "createdAt" },
    users: { id: "id", name: "name", email: "email" },
  },
}));

vi.mock("@/lib/stripe", () => ({
  appUrl: () => "http://localhost:3000",
  devCheckoutAllowed: () => false,
  stripeConfigured: () => true,
  stripe: () => stripeMock,
}));

vi.mock("@/lib/services/brands", () => ({
  advanceStage: vi.fn(),
  getBrand: vi.fn(async () => state.brand),
  getMemberBrand: vi.fn(async () => state.brand),
  getOwnedBrand: vi.fn(async () => state.brand),
  isMember: vi.fn(async () => false),
  memberName: vi.fn(() => "Owner"),
  withBrandLock: vi.fn(async (_brandId: string, fn: (tx: unknown, brand: unknown) => Promise<unknown>) => fn(txMock, state.brand)),
  withMemberBrandLock: vi.fn(async (_ctx: unknown, _brandId: string, fn: (tx: unknown, brand: unknown) => Promise<unknown>) =>
    fn(txMock, state.brand),
  ),
  withOwnedBrandLock: vi.fn(async (_ctx: unknown, _brandId: string, fn: (tx: unknown, brand: unknown) => Promise<unknown>) =>
    fn(txMock, state.brand),
  ),
}));

vi.mock("@/lib/services/events", () => ({
  emitBrandEvent: vi.fn(),
  emitOpsEvent: vi.fn(),
}));

import { approveJob, markJobPaid } from "@/lib/services/jobs";

const ownerCtx = { userId: "owner-1", role: "user" as const };

describe("job checkout & stale refund handling (mocked Stripe)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const t0 = new Date("2026-12-16T00:00:00Z");
    state.jobs = [
      {
        id: "job-1",
        brandId: "brand-1",
        type: "find_suppliers",
        spec: { products: ["Serum"] },
        status: "quoted",
        priceCents: 14900,
        etaDays: 5,
        fulfiller: "operator",
        operatorId: null,
        result: null,
        agentDraft: null,
        stripeCheckoutSession: null,
        stripePaymentIntent: null,
        agentClaimedAt: null,
        hostRun: false,
        createdAt: t0,
        updatedAt: t0,
      },
    ];
    state.events = [];
  });

  it("reuses an open Stripe checkout session and blocks while a paid session is processing", async () => {
    state.jobs[0].stripeCheckoutSession = "cs_open";
    stripeMock.checkout.sessions.retrieve.mockResolvedValueOnce({
      id: "cs_open",
      status: "open",
      payment_status: "unpaid",
      url: "https://checkout.stripe.test/cs_open",
    });

    const reused = await approveJob(ownerCtx, "job-1");
    expect(reused.checkoutUrl).toBe("https://checkout.stripe.test/cs_open");
    expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();

    stripeMock.checkout.sessions.retrieve.mockResolvedValueOnce({
      id: "cs_open",
      status: "complete",
      payment_status: "paid",
      url: null,
    });
    await expect(approveJob(ownerCtx, "job-1")).rejects.toThrow("Payment is already processing");
  });

  it("rejects approveJob and expires the new session if the quote spec changed before locking", async () => {
    stripeMock.checkout.sessions.create.mockResolvedValueOnce({
      id: "cs_new",
      url: "https://checkout.stripe.test/cs_new",
    });
    txMock.query.jobs.findFirst
      .mockResolvedValueOnce({ ...state.jobs[0] })
      .mockResolvedValueOnce({ ...state.jobs[0], spec: { products: ["Different product"] } });

    await expect(approveJob(ownerCtx, "job-1")).rejects.toThrow("Quote changed while opening checkout");
    expect(stripeMock.checkout.sessions.expire).toHaveBeenCalledWith("cs_new");
  });

  it("rethrows failed stale refunds for Stripe retry without duplicating timeline notes, and succeeds on charge_already_refunded", async () => {
    state.jobs[0].stripeCheckoutSession = "cs_current";
    txMock.query.jobEvents.findFirst.mockImplementation(async () =>
      state.events.find(
        (e) =>
          e.kind === "progress" &&
          (e.payload as Record<string, unknown>).staleSessionId === "cs_stale" &&
          (e.payload as Record<string, unknown>).paymentIntent === "pi_123",
      ),
    );
    stripeMock.refunds.create.mockRejectedValueOnce(new Error("Stripe temporary error"));

    await expect(markJobPaid("job-1", "pi_123", { sessionId: "cs_stale" })).rejects.toThrow("Stripe temporary error");
    expect(state.events).toHaveLength(1);

    stripeMock.refunds.create.mockRejectedValueOnce(Object.assign(new Error("Already refunded"), { code: "charge_already_refunded" }));
    await expect(markJobPaid("job-1", "pi_123", { sessionId: "cs_stale" })).resolves.toMatchObject({ id: "job-1", status: "quoted" });
    expect(state.events).toHaveLength(1);
    expect(stripeMock.refunds.create).toHaveBeenCalledTimes(2);
    expect(stripeMock.refunds.create).toHaveBeenLastCalledWith({
      payment_intent: "pi_123",
      reason: "requested_by_customer",
      metadata: { jobId: "job-1", staleSessionId: "cs_stale" },
    });
  });
});
