import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db, schema, sql } from "@/db";
import { createBrand } from "@/lib/services/brands";
import type { Ctx } from "@/lib/services/context";
import { acceptInvite, getOrCreateInvite } from "@/lib/services/invites";
import { acceptJob, approveJob, cancelJob, getJob, listJobs, markJobPaid, operatorDeliver, postJobMessage, quoteJob, updateJobSpec } from "@/lib/services/jobs";
import { runTool } from "@/lib/tools";

let owner: Ctx;
let priya: Ctx;
let blankNameMember: Ctx;
let stranger: Ctx;
let operator: Ctx;
let blankLocal: string;

beforeAll(async () => {
  const stamp = randomUUID();
  blankLocal = `teammate-${stamp}`;
  const [uOwner, uPriya, uBlank, uStranger, uOp] = await db
    .insert(schema.users)
    .values([
      { email: `owner-${stamp}@test.dev`, name: "Owner" },
      { email: `priya-${stamp}@test.dev`, name: "Priya" },
      { email: `${blankLocal}@test.dev`, name: "" },
      { email: `stranger-${stamp}@test.dev`, name: "Stranger" },
      { email: `op-${stamp}@test.dev`, name: "Ops Staff", role: "operator" },
    ])
    .returning();
  owner = { userId: uOwner.id, role: "user" };
  priya = { userId: uPriya.id, role: "user" };
  blankNameMember = { userId: uBlank.id, role: "user" };
  stranger = { userId: uStranger.id, role: "user" };
  operator = { userId: uOp.id, role: "operator" };
});

afterAll(async () => {
  await sql.end();
});

describe("job threads", () => {
  it("lets any brand member post in a job thread with author attribution, and keeps outsiders out", async () => {
    const brand = await createBrand(owner, { name: "Thread Brand" });
    const { token } = await getOrCreateInvite(owner, brand.id);
    await acceptInvite(priya, token);
    await acceptInvite(blankNameMember, token);

    const job = await quoteJob(priya, brand.id, "find_suppliers", { products: ["Scalp oil"] });
    await approveJob(owner, job.id);
    await markJobPaid(job.id, `pi_${randomUUID()}`);

    await postJobMessage(owner, job.id, "Can we prioritize US suppliers?");
    await postJobMessage(priya, job.id, "Also check 500 unit MOQ.");
    await postJobMessage(blankNameMember, job.id, "Recyclable glass bottles please.");
    await postJobMessage(operator, job.id, "Got it, reaching out today.");

    await expect(postJobMessage(stranger, job.id, "Sneaking in")).rejects.toMatchObject({ status: 403 });

    const fetched = await getJob(priya, job.id);
    const messages = fetched.events.filter((e) => e.kind === "message");
    expect(messages.map((m) => ({
      actor: m.actor,
      actorId: m.actorId,
      authorName: m.authorName,
      text: m.payload.text,
    }))).toEqual([
      { actor: "user", actorId: owner.userId, authorName: "Owner", text: "Can we prioritize US suppliers?" },
      { actor: "user", actorId: priya.userId, authorName: "Priya", text: "Also check 500 unit MOQ." },
      { actor: "user", actorId: blankNameMember.userId, authorName: blankLocal, text: "Recyclable glass bottles please." },
      { actor: "operator", actorId: operator.userId, authorName: null, text: "Got it, reaching out today." },
    ]);

    const [listed] = await listJobs(owner, brand.id);
    expect(listed.events.filter((e) => e.kind === "message").map((m) => m.authorName)).toEqual([
      "Owner",
      "Priya",
      blankLocal,
      null,
    ]);

    const toolRes = await runTool("get_job", { jobId: job.id }, { ctx: priya, surface: "web" });
    expect(toolRes.ok).toBe(true);
    if (toolRes.ok) {
      expect((toolRes.result as { messages: Array<{ from: string; author: string | null; text: string }> }).messages).toEqual([
        { from: "user", author: "Owner", text: "Can we prioritize US suppliers?" },
        { from: "user", author: "Priya", text: "Also check 500 unit MOQ." },
        { from: "user", author: blankLocal, text: "Recyclable glass bottles please." },
        { from: "operator", author: null, text: "Got it, reaching out today." },
      ]);
    }
  });

  it("lets an operator who is also a brand member reply as operator only with asOperator, and blocks spoofing", async () => {
    const brand = await createBrand(owner, { name: "Dual Role Brand" });
    const { token } = await getOrCreateInvite(owner, brand.id);
    await acceptInvite(priya, token);
    await acceptInvite(operator, token);

    const job = await quoteJob(priya, brand.id, "find_suppliers", { products: ["Toner"] });
    await approveJob(owner, job.id);
    await markJobPaid(job.id, `pi_${randomUUID()}`);

    await expect(postJobMessage(priya, job.id, "Pretending to be staff", { asOperator: true })).rejects.toMatchObject({ status: 403 });
    await postJobMessage(operator, job.id, "Posting from brand workspace");
    await postJobMessage(operator, job.id, "Posting from ops console", { asOperator: true });

    const fetched = await getJob(owner, job.id);
    const messages = fetched.events.filter((e) => e.kind === "message");
    expect(messages.map((m) => ({ actor: m.actor, authorName: m.authorName, text: m.payload.text }))).toEqual([
      { actor: "user", authorName: "Ops Staff", text: "Posting from brand workspace" },
      { actor: "operator", authorName: null, text: "Posting from ops console" },
    ]);
  });

  it("rejects stale checkout sessions after a quote spec edit", async () => {
    const brand = await createBrand(owner, { name: "Stale Checkout Brand" });
    const { token } = await getOrCreateInvite(owner, brand.id);
    await acceptInvite(priya, token);

    const job = await quoteJob(priya, brand.id, "find_suppliers", { products: ["Cleanser"] });
    await db.update(schema.jobs).set({ stripeCheckoutSession: "cs_old_session" }).where(eq(schema.jobs.id, job.id));

    await updateJobSpec(priya, job.id, { products: ["Cleanser 200ml"] });
    const afterEdit = await getJob(owner, job.id);
    expect(afterEdit.stripeCheckoutSession).toBeNull();

    await markJobPaid(job.id, "pi_stale_payment", { sessionId: "cs_old_session" });
    const afterStaleWebhook = await getJob(owner, job.id);
    expect(afterStaleWebhook.status).toBe("quoted");
    expect(afterStaleWebhook.events.some((e) => String(e.payload.note ?? "").includes("outdated quote"))).toBe(true);
  });

  it("keeps approve, pay, cancel and accept owner-only", async () => {
    const brand = await createBrand(owner, { name: "Owner Controls" });
    const { token } = await getOrCreateInvite(owner, brand.id);
    await acceptInvite(priya, token);

    const quotedForCancel = await quoteJob(priya, brand.id, "find_suppliers", { products: ["Oil"] });
    await expect(approveJob(priya, quotedForCancel.id)).rejects.toMatchObject({ status: 403, message: "Only the brand owner can do this" });
    await expect(cancelJob(priya, quotedForCancel.id)).rejects.toMatchObject({ status: 403, message: "Only the brand owner can do this" });
    expect((await cancelJob(owner, quotedForCancel.id)).status).toBe("cancelled");

    const job = await quoteJob(priya, brand.id, "find_suppliers", { products: ["Serum"] });
    const { checkoutUrl } = await approveJob(owner, job.id);
    expect(checkoutUrl).toContain(`/dev/checkout/${job.id}`);

    await markJobPaid(job.id, `pi_${randomUUID()}`);
    await operatorDeliver(operator, job.id, {
      suppliers: [
        {
          name: "Acme Labs",
          location: "USA",
          contact: "sales@acmelabs.test",
          moq: "500",
          unitPrice: "$4.20",
          leadTime: "4 weeks",
          sampleCost: "$50",
          notes: "GMP certified",
        },
        {
          name: "Botanica Mfg",
          location: "USA",
          contact: "hello@botanica.test",
          moq: "1000",
          unitPrice: "$3.80",
          leadTime: "5 weeks",
          sampleCost: "$75",
          notes: "Clean beauty specialist",
        },
        {
          name: "Pacific Formulations",
          location: "Canada",
          contact: "team@pacificform.test",
          moq: "300",
          unitPrice: "$4.90",
          leadTime: "3 weeks",
          sampleCost: "$40",
          notes: "Small-batch friendly",
        },
      ],
    });

    await expect(acceptJob(priya, job.id)).rejects.toMatchObject({ status: 403, message: "Only the brand owner can do this" });
    expect((await acceptJob(owner, job.id)).status).toBe("accepted");
  });
});
