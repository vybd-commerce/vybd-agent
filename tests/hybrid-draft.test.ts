import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, schema, sql } from "@/db";
import { JOB_TYPES, jobType } from "@/lib/jobs/registry";
import { runJob } from "@/lib/jobs/runner";
import type { JobTypeDef } from "@/lib/jobs/types";
import { createBrand } from "@/lib/services/brands";
import type { Ctx } from "@/lib/services/context";
import { getJob, listJobs, operatorDeliver } from "@/lib/services/jobs";

// No job type is hybrid yet, so register one: find_suppliers' schemas, drafted by an agent.
const supplier = (name: string) => ({
  name,
  contact: `${name.toLowerCase()}@example.com`,
  moq: "500",
  unitPrice: "$5",
  leadTime: "4 weeks",
  sampleCost: "$80",
});
const DRAFT = { suppliers: [supplier("Acme"), supplier("Birch"), supplier("Cobalt")] };

const hybrid: JobTypeDef = {
  ...jobType("find_suppliers"),
  type: "test_hybrid",
  fulfiller: "hybrid",
  run: async () => DRAFT,
};

let founder: Ctx;
let operator: Ctx;

beforeAll(async () => {
  JOB_TYPES.test_hybrid = hybrid;
  const [a, b] = await db
    .insert(schema.users)
    .values([
      { email: `hybrid-founder-${Date.now()}@test.dev` },
      { email: `hybrid-op-${Date.now()}@test.dev`, role: "operator" },
    ])
    .returning();
  founder = { userId: a.id, role: "user" };
  operator = { userId: b.id, role: "operator" };
});

afterAll(async () => {
  delete JOB_TYPES.test_hybrid;
  await sql.end();
});

describe("hybrid job drafts", () => {
  it("keeps the agent draft for the operator, who reviews and delivers it", async () => {
    const brand = await createBrand(founder, { name: "Hollowbrook" });
    const [job] = await db
      .insert(schema.jobs)
      .values({ brandId: brand.id, type: "test_hybrid", spec: {}, status: "in_progress", fulfiller: "hybrid" })
      .returning();

    await runJob(job);

    // The draft is stored, and the job waits for an operator.
    const asOperator = await getJob(operator, job.id);
    expect(asOperator.status).toBe("in_progress");
    expect(asOperator.result).toBeNull();
    expect(asOperator.agentDraft).toEqual(DRAFT);
    expect(asOperator.events.some((e) => e.payload.note === "Agent draft ready for operator review")).toBe(true);

    // The founder never sees the unreviewed draft.
    expect((await getJob(founder, job.id)).agentDraft).toBeNull();
    expect((await listJobs(founder, brand.id)).find((j) => j.id === job.id)?.agentDraft).toBeNull();

    // The operator edits one field and delivers.
    const edited = { suppliers: DRAFT.suppliers.map((s, i) => (i === 0 ? { ...s, unitPrice: "$4.50" } : s)) };
    const delivered = await operatorDeliver(operator, job.id, edited);
    expect(delivered.status).toBe("delivered");
    const result = (await getJob(founder, job.id)).result as typeof DRAFT;
    expect(result.suppliers[0].unitPrice).toBe("$4.50");
    expect(result.suppliers[1]).toMatchObject(DRAFT.suppliers[1]);
  });
});
