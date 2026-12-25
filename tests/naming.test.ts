import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DEMO_NAMING } from "@/lib/demo/script";
import { buildNamingPrompt, naming } from "@/lib/jobs/naming";
import { jobType } from "@/lib/jobs/registry";
import type { JobView } from "@/lib/services/jobs";

vi.mock("@/app/actions", () => ({
  acceptJobAction: vi.fn(),
  approveJobAction: vi.fn(),
  cancelJobAction: vi.fn(),
  editBriefFieldAction: vi.fn(),
  postJobMessageAction: vi.fn(),
  updateJobSpecAction: vi.fn(),
}));

import { JobsTab } from "@/components/jobs-tab";

describe("naming job type (R6)", () => {
  it("is registered and validates 8-12 unique candidates with a not-legal-advice disclaimer", () => {
    const def = jobType("naming");
    expect(def.title).toBe("Naming");
    expect(def.resultSchema.safeParse(DEMO_NAMING).success).toBe(true);

    // Fewer than 8 candidates fails
    expect(
      def.resultSchema.safeParse({
        ...DEMO_NAMING,
        directions: DEMO_NAMING.directions.slice(0, 2),
      }).success,
    ).toBe(false);

    // More than 12 candidates fails
    expect(
      def.resultSchema.safeParse({
        ...DEMO_NAMING,
        directions: [
          ...DEMO_NAMING.directions,
          {
            name: "Extra direction",
            rationale: "Too many names",
            candidates: [
              { ...DEMO_NAMING.directions[0].candidates[0], name: "Extra One" },
              { ...DEMO_NAMING.directions[0].candidates[0], name: "Extra Two" },
              { ...DEMO_NAMING.directions[0].candidates[0], name: "Extra Three" },
              { ...DEMO_NAMING.directions[0].candidates[0], name: "Extra Four" },
            ],
          },
        ],
      }).success,
    ).toBe(false);

    // Duplicate candidate names fail
    const dup = structuredClone(DEMO_NAMING);
    dup.directions[1].candidates[0].name = dup.directions[0].candidates[0].name.toLowerCase();
    expect(def.resultSchema.safeParse(dup).success).toBe(false);

    // Duplicate direction names fail
    const dupDir = structuredClone(DEMO_NAMING);
    dupDir.directions[1].name = dupDir.directions[0].name.toLowerCase();
    expect(def.resultSchema.safeParse(dupDir).success).toBe(false);

    // Missing "not legal advice" disclaimer fails
    expect(
      def.resultSchema.safeParse({
        ...DEMO_NAMING,
        disclaimer: "These results are from web search only.",
      }).success,
    ).toBe(false);

    // Non-.com or URL domainHint.domain fails
    const badDomain = structuredClone(DEMO_NAMING);
    badDomain.directions[0].candidates[0].domainHint.domain = "https://stillroot.io";
    expect(def.resultSchema.safeParse(badDomain).success).toBe(false);

    // topPicks must match actual candidates
    expect(
      def.resultSchema.safeParse({
        ...DEMO_NAMING,
        topPicks: ["DoesNotExist"],
      }).success,
    ).toBe(false);

    expect(def.deliveryForm.listKey).toBe("directions");
    expect(def.deliveryForm.itemFields.some((f) => f.key === "candidates.0.name")).toBe(true);
  });

  it("drafts spec from brief nameDirections and builds prompt + host researchTask with claims", () => {
    const spec = naming.draftSpec(
      {
        oneLiner: "Refillable scalp oil",
        customer: "Women 35-50",
        positioning: "Calm daily ritual",
        nameDirections: ["Rootwell", "Stillroot"],
        channels: ["Shopify store"],
      },
      [],
    );
    expect(spec.existingDirections).toEqual(["Rootwell", "Stillroot"]);

    const prompt = buildNamingPrompt(spec, [
      { section: "naming", kind: "constraint", text: "Avoid clinical words", confidence: 0.9 },
    ]);
    expect(prompt).toContain("Existing name directions in brief: Rootwell, Stillroot");
    expect(prompt).toContain("<brand_knowledge>");
    expect(prompt).toContain("Avoid clinical words");

    const task = naming.researchTask!(spec, {
      claims: [{ section: "naming", kind: "constraint", text: "Avoid clinical words", confidence: 0.9 }],
    });
    expect(task.instructions).toContain("submit_job_result");
    expect(task.instructions).toContain("NOT legal advice");
    expect(task.brief).toContain("Refillable scalp oil");
    expect(task.brief).toContain("Avoid clinical words");
  });

  it("summarizes results using topPicks, merges with existing brief names, excludes conflict_found chips, and renders shortlist UI", () => {
    const summary = naming.summarize(DEMO_NAMING, { nameDirections: ["Custom Idea"] });
    expect(summary.content).toContain("9 names across 3 directions");
    expect(summary.content).toContain("not legal advice");
    expect(summary.proposedEdits?.[0]?.patch).toEqual({
      nameDirections: ["Custom Idea", "Stillroot", "Serein Oil", "Soft Root"],
    });

    // conflict_found candidates are excluded from direction chips (and omitted if all conflict)
    const withConflict = structuredClone(DEMO_NAMING);
    withConflict.directions[0].candidates.forEach((c) => {
      c.conflictCheck.status = "conflict_found" as never;
    });
    withConflict.directions[1].candidates[0].conflictCheck.status = "conflict_found" as never;
    const conflictSummary = naming.summarize(withConflict, {});
    expect(conflictSummary.proposedEdits?.some((e) => e.label === "Shortlist Calm botanical ritual")).toBe(false);
    const refillChip = conflictSummary.proposedEdits?.find((e) => e.label === "Shortlist Refillable vessel");
    expect((refillChip?.patch as { nameDirections: string[] }).nameDirections).not.toContain("Dewdrop Ritual");

    const now = new Date("2026-12-21T00:00:00Z");
    const job: JobView = {
      id: "job-naming-1",
      brandId: "brand-1",
      type: "naming",
      title: "Naming",
      deliverable: naming.deliverable,
      fulfiller: "agent",
      fulfillerLabel: naming.fulfillerLabel,
      steps: naming.steps,
      reachedStep: 2,
      awaitingHost: false,
      agentDraft: null,
      spec: {},
      status: "delivered",
      priceCents: 0,
      etaDays: 1,
      operatorId: null,
      result: DEMO_NAMING as unknown as Record<string, unknown>,
      stripeCheckoutSession: null,
      stripePaymentIntent: null,
      agentClaimedAt: null,
      hostRun: false,
      events: [],
      createdAt: now,
      updatedAt: now,
    };

    const html = renderToStaticMarkup(
      createElement(JobsTab, {
        jobs: [job],
        brandId: "brand-1",
        nameDirections: ["Stillroot"],
        viewerId: "owner-1",
        isOwner: true,
        selectedId: "job-naming-1",
        setSelectedId: () => {},
        editingSpec: false,
        setEditingSpec: () => {},
        onOpenSnapshot: () => {},
      }),
    );

    expect(html).toContain("Not legal advice");
    expect(html).toContain("Calm botanical ritual");
    expect(html).toContain("stillroot.com: .com likely available");
    expect(html).toContain("No obvious conflict");
    expect(html).toContain('aria-label="Shortlist Stillroot"');
    expect(html).toContain("Save shortlist to brief (1)");
  });
});
