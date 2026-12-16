import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock(import("@/app/actions"), () => ({
  acceptJobAction: vi.fn(),
  approveJobAction: vi.fn(),
  cancelJobAction: vi.fn(),
  postJobMessageAction: vi.fn(),
  updateJobSpecAction: vi.fn(),
}));

import { QuoteCard } from "@/components/job-cards";
import { JobsTab, JobThread } from "@/components/jobs-tab";
import type { JobView } from "@/lib/services/jobs";

function makeJob(overrides: Partial<JobView> = {}): JobView {
  const now = new Date("2026-01-01T00:00:00Z");
  return {
    id: "job-1",
    brandId: "brand-1",
    type: "find_suppliers",
    spec: { products: ["Scalp oil"] },
    status: "in_progress",
    priceCents: 14900,
    etaDays: 3,
    fulfiller: "operator",
    operatorId: null,
    result: null,
    stripeCheckoutSession: null,
    stripePaymentIntent: null,
    agentClaimedAt: null,
    hostRun: false,
    createdAt: now,
    updatedAt: now,
    title: "Find suppliers",
    deliverable: "3–5 vetted manufacturers",
    fulfillerLabel: "Vybd operator",
    steps: [],
    reachedStep: -1,
    awaitingHost: false,
    agentDraft: null,
    events: [],
    ...overrides,
  };
}

describe("job thread & owner-only UI", () => {
  it("shows each message author and aligns only the viewer's own messages to the right", () => {
    const now = new Date("2026-01-01T00:00:00Z");
    const job = makeJob({
      events: [
        {
          id: "e1",
          jobId: "job-1",
          kind: "message",
          payload: { text: "Owner question" },
          actor: "user",
          actorId: "owner-1",
          authorName: "Owner",
          createdAt: now,
        },
        {
          id: "e2",
          jobId: "job-1",
          kind: "message",
          payload: { text: "Priya note" },
          actor: "user",
          actorId: "member-1",
          authorName: "Priya",
          createdAt: now,
        },
        {
          id: "e3",
          jobId: "job-1",
          kind: "message",
          payload: { text: "Member named Operator" },
          actor: "user",
          actorId: "member-2",
          authorName: "Operator",
          createdAt: now,
        },
        {
          id: "e4",
          jobId: "job-1",
          kind: "message",
          payload: { text: "Operator reply" },
          actor: "operator",
          actorId: "op-1",
          authorName: null,
          createdAt: now,
        },
      ],
    });

    const memberHtml = renderToStaticMarkup(createElement(JobThread, { job, viewerId: "member-1" }));
    expect(memberHtml).toContain("Owner");
    expect(memberHtml).toContain("Priya");
    expect(memberHtml).toContain("Operator");
    expect(memberHtml.match(/Vybd staff/g)).toHaveLength(1);
    expect(memberHtml).toMatch(/justify-end[^>]*><div[^>]*><p[^>]*><span>Priya<\/span><\/p>/);
    expect(memberHtml).not.toMatch(/justify-end[^>]*><div[^>]*><p[^>]*><span>Owner<\/span><\/p>/);

    const operatorHtml = renderToStaticMarkup(createElement(JobThread, { job, asOperator: true }));
    expect(operatorHtml).toContain("Owner");
    expect(operatorHtml).toContain("Priya");
    expect(operatorHtml).toContain("Operator");
    expect(operatorHtml.match(/Vybd staff/g)).toHaveLength(1);
    expect(operatorHtml).toMatch(/justify-end[^>]*><div[^>]*><p[^>]*><span>Operator<\/span><span[^>]*>Vybd staff<\/span><\/p>/);
  });

  it("hides approve, pay, cancel and accept controls from non-owner members", () => {
    const quoted = makeJob({ status: "quoted" });
    const ownerQuoteHtml = renderToStaticMarkup(createElement(QuoteCard, { job: quoted, onEditSpec: () => {}, isOwner: true }));
    expect(ownerQuoteHtml).toContain("Approve &amp; start");
    expect(ownerQuoteHtml).toContain("Cancel quote");

    const memberQuoteHtml = renderToStaticMarkup(createElement(QuoteCard, { job: quoted, onEditSpec: () => {}, isOwner: false }));
    expect(memberQuoteHtml).not.toContain("Approve &amp; start");
    expect(memberQuoteHtml).not.toContain("Continue to payment");
    expect(memberQuoteHtml).not.toContain("Cancel quote");
    expect(memberQuoteHtml).toContain("Edit spec");
    expect(memberQuoteHtml).toContain("Only the brand owner can approve and pay for quotes.");

    const delivered = makeJob({
      status: "delivered",
      result: {
        summary: "Found one",
        suppliers: [
          {
            name: "Acme",
            location: "USA",
            contact: "a@b.c",
            moq: "500",
            unitPrice: "$5",
            leadTime: "4w",
            sampleCost: "$50",
            notes: "",
          },
        ],
      },
    });
    const ownerDetailHtml = renderToStaticMarkup(
      createElement(JobsTab, {
        jobs: [delivered],
        viewerId: "owner-1",
        isOwner: true,
        selectedId: "job-1",
        setSelectedId: () => {},
        editingSpec: false,
        setEditingSpec: () => {},
        onOpenSnapshot: () => {},
      }),
    );
    expect(ownerDetailHtml).toContain("Accept delivery");

    const memberDetailHtml = renderToStaticMarkup(
      createElement(JobsTab, {
        jobs: [delivered],
        viewerId: "member-1",
        isOwner: false,
        selectedId: "job-1",
        setSelectedId: () => {},
        editingSpec: false,
        setEditingSpec: () => {},
        onOpenSnapshot: () => {},
      }),
    );
    expect(memberDetailHtml).not.toContain("Accept delivery");
    expect(memberDetailHtml).toContain("Only the brand owner can accept delivery.");
  });
});
