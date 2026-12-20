import { describe, expect, it } from "vitest";
import { computeReadiness } from "@/lib/readiness";

const ready = {
  brief: {
    fields: { oneLiner: "Refillable soap", customer: "Apartment renters", positioning: "Compact refills" },
    stale: false,
  },
  jobs: [
    { type: "positioning", status: "accepted" },
    { type: "customer_research", status: "delivered" },
    { type: "market_snapshot", status: "delivered" },
  ],
  products: [{ targetUnitCost: 3, targetMoq: 100, targetRetailPrice: 15 }],
} as const satisfies Parameters<typeof computeReadiness>[0];

describe("supply chain readiness", () => {
  it("passes all five rules when the brand is ready", () => {
    const result = computeReadiness(ready);
    expect(result).toMatchObject({ ready: true, briefStale: false, nextAction: null });
    expect(result.rules).toHaveLength(5);
    expect(result.rules.every((rule) => rule.passed && rule.nextAction === null)).toBe(true);
  });

  it("returns the first unmet rule's action and still reports every rule", () => {
    const result = computeReadiness({ brief: { fields: {}, stale: false }, jobs: [], products: [] });
    expect(result.ready).toBe(false);
    expect(result.rules).toHaveLength(5);
    expect(result.rules.every((rule) => !rule.passed && rule.nextAction)).toBe(true);
    expect(result.nextAction).toBe(result.rules[0].nextAction);
  });

  it.each(["oneLiner", "customer", "positioning"] as const)("requires a nonblank %s in the brief", (key) => {
    const result = computeReadiness({ ...ready, brief: { ...ready.brief, fields: { ...ready.brief.fields, [key]: " \n " } } });
    expect(result.ready).toBe(false);
    expect(result.rules.find((rule) => rule.key === "usable_brief")?.passed).toBe(false);
  });

  it("keeps a usable cached brief passing and flags it as stale", () => {
    const result = computeReadiness({ ...ready, brief: { ...ready.brief, stale: true } });
    expect(result).toMatchObject({ ready: true, briefStale: true, nextAction: null });
    expect(result.rules.find((rule) => rule.key === "usable_brief")?.passed).toBe(true);
  });

  it("reports the missing brief fields when no usable cached brief is available", () => {
    const result = computeReadiness({ ...ready, brief: { fields: {}, stale: true } });
    expect(result).toMatchObject({ ready: false, briefStale: true });
    expect(result.nextAction).toMatch(/one-liner, customer, and positioning/);
  });

  it("requires positioning acceptance and tells the founder to accept a delivered job", () => {
    const result = computeReadiness({
      ...ready,
      jobs: [...ready.jobs.slice(1), { type: "positioning", status: "delivered" }],
    });
    expect(result.rules.find((rule) => rule.key === "positioning_accepted")?.passed).toBe(false);
    expect(result.nextAction).toMatch(/brand owner.*Accept delivery.*Jobs tab/);
  });

  it.each([
    ["customer_research", "customer_research_done"],
    ["market_snapshot", "market_snapshot_delivered"],
  ] as const)("counts only delivered or accepted %s jobs", (type, key) => {
    const otherJobs = ready.jobs.filter((job) => job.type !== type);
    const result = computeReadiness({
      ...ready,
      jobs: [
        ...otherJobs,
        { type, status: "draft" },
        { type, status: "quoted" },
        { type, status: "approved" },
        { type, status: "in_progress" },
        { type, status: "failed" },
        { type, status: "cancelled" },
        { type: "brand_research", status: "accepted" },
      ],
    });
    expect(result.rules.find((rule) => rule.key === key)?.passed).toBe(false);
    expect(computeReadiness({ ...ready, jobs: [...otherJobs, { type, status: "accepted" }, { type, status: "failed" }] }).ready).toBe(true);
  });

  it("requires all three targets on one product and treats zero as a set price", () => {
    const result = computeReadiness({
      ...ready,
      products: [
        { targetUnitCost: 3, targetMoq: 100, targetRetailPrice: null },
        { targetUnitCost: 3, targetMoq: null, targetRetailPrice: 15 },
        { targetUnitCost: null, targetMoq: 100, targetRetailPrice: 15 },
      ],
    });
    expect(result.rules.find((rule) => rule.key === "product_with_targets")?.passed).toBe(false);
    expect(computeReadiness({ ...ready, products: [{ targetUnitCost: 0, targetMoq: 1, targetRetailPrice: 0 }] }).ready).toBe(true);
  });
});
