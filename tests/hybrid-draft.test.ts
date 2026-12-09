import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, schema, sql } from "@/db";
import { JOB_TYPES, jobType } from "@/lib/jobs/registry";
import { runJob } from "@/lib/jobs/runner";
import type { JobTypeDef } from "@/lib/jobs/types";
import { createBrand } from "@/lib/services/brands";
import type { Ctx } from "@/lib/services/context";
import { approveJob, getJob, listJobs, operatorDeliver, quoteJob, saveAgentDraft } from "@/lib/services/jobs";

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

  it("starts the agent when a quoted hybrid job is approved", async () => {
    const brand = await createBrand(founder, { name: "Saltmarsh" });
    const quoted = await quoteJob(founder, brand.id, "test_hybrid");
    process.env.VYBD_DEMO = "1";
    process.env.BETA_FREE_JOBS = "1";
    try {
      const { job } = await approveJob(founder, quoted.id);
      expect(job.status).toBe("in_progress");
      // Demo mode runs the agent without awaiting it. The draft is saved, then the note is logged:
      // wait for the note so both are in place.
      const READY = "Agent draft ready for operator review";
      let seen = await getJob(operator, quoted.id);
      for (let i = 0; i < 50 && !seen.events.some((e) => e.payload.note === READY); i++) {
        await new Promise((r) => setTimeout(r, 50));
        seen = await getJob(operator, quoted.id);
      }
      expect(seen.agentDraft).toEqual(DRAFT);
      const notes = seen.events.map((e) => e.payload.note);
      expect(notes).toContain(READY);
      expect(notes).toContain("Ops notified");
    } finally {
      delete process.env.VYBD_DEMO;
      delete process.env.BETA_FREE_JOBS;
    }
  });

  it("drops a draft that finishes after the job was closed", async () => {
    const brand = await createBrand(founder, { name: "Lateleaf" });
    const [job] = await db
      .insert(schema.jobs)
      .values({ brandId: brand.id, type: "test_hybrid", spec: {}, status: "in_progress", fulfiller: "hybrid" })
      .returning();
    await operatorDeliver(operator, job.id, DRAFT);

    expect(await saveAgentDraft(job.id, { suppliers: [] })).toBe(false);
    const after = await getJob(operator, job.id);
    expect(after.status).toBe("delivered");
    expect(after.agentDraft).toBeNull();
    expect(after.events.some((e) => e.payload.note === "Agent draft ready for operator review")).toBe(false);
  });
});
