import { isUsable, type BriefFields } from "@/lib/brief";
import type { JobStatus } from "@/lib/jobs/types";
import type { ProductView } from "@/lib/products";

export const READINESS_JOB_TYPES = ["positioning", "customer_research", "market_snapshot"] as const;

type ReadinessInput = {
  brief: { fields: BriefFields; stale: boolean };
  /** Jobs with a stored result. */
  jobs: readonly { type: string; status: JobStatus }[];
  products: readonly Pick<ProductView, "targetUnitCost" | "targetMoq" | "targetRetailPrice">[];
};

export function computeReadiness({ brief, jobs, products }: ReadinessInput) {
  const completed = (type: (typeof READINESS_JOB_TYPES)[number]) =>
    jobs.some((job) => job.type === type && (job.status === "delivered" || job.status === "accepted"));

  const checks = [
    {
      key: "usable_brief",
      label: "Usable brand brief",
      passed: !brief.stale && isUsable(brief.fields),
      action: brief.stale
        ? "Refresh the brand brief and check readiness again."
        : "Fill in the brand brief's one-liner, customer, and positioning.",
    },
    {
      key: "positioning_accepted",
      label: "Positioning accepted",
      passed: jobs.some((job) => job.type === "positioning" && job.status === "accepted"),
      action: completed("positioning")
        ? "Review and accept the positioning job delivery."
        : "Complete a positioning job, then review and accept its delivery.",
    },
    {
      key: "customer_research_done",
      label: "Customer research completed",
      passed: completed("customer_research"),
      action: "Complete a customer research job to get its findings.",
    },
    {
      key: "product_with_targets",
      label: "Product with sourcing targets",
      passed: products.some((product) =>
        product.targetUnitCost !== null && product.targetMoq !== null && product.targetRetailPrice !== null,
      ),
      action: "Set a target unit cost, MOQ, and target retail price on the same saved product.",
    },
    {
      key: "market_snapshot_delivered",
      label: "Market snapshot delivered",
      passed: completed("market_snapshot"),
      action: "Complete a market snapshot job to get its findings.",
    },
  ] as const;

  const rules = checks.map(({ action, ...rule }) => ({ ...rule, nextAction: rule.passed ? null : action }));
  const next = rules.find((rule) => !rule.passed);
  return { ready: !next, rules, nextAction: next?.nextAction ?? null };
}
