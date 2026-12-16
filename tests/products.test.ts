import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { and, eq } from "drizzle-orm";
import { db, schema, sql } from "@/db";
import { createMcpServer } from "@/lib/mcp/server";
import { describeProduct, MAX_PRODUCTS, productFieldsSchema, toCents } from "@/lib/products";
import { ALL_SCOPES, type Scope } from "@/lib/scopes";
import { createBrand, withBrandLock } from "@/lib/services/brands";
import type { Ctx } from "@/lib/services/context";
import { latestConversation } from "@/lib/services/conversations";
import { acceptInvite, getOrCreateInvite } from "@/lib/services/invites";
import { quoteJob, updateJobSpec } from "@/lib/services/jobs";
import { listProducts, removeProduct, upsertProduct } from "@/lib/services/products";
import { runTool } from "@/lib/tools";

let owner: Ctx;
let member: Ctx;
let stranger: Ctx;
let operator: Ctx;
const clients: Client[] = [];

beforeAll(async () => {
  const users = await db
    .insert(schema.users)
    .values(["owner", "member", "stranger", "operator"].map((n) => ({ email: `products-${n}-${randomUUID()}@test.dev`, name: n })))
    .returning();
  [owner, member, stranger] = users.slice(0, 3).map((u) => ({ userId: u.id, role: "user" as const }));
  operator = { userId: users[3].id, role: "operator" };
});

afterAll(async () => {
  await Promise.all(clients.map((c) => c.close()));
  await sql.end();
});

/** A brand with the owner and one member on the team. */
async function teamBrand(name = "Products brand") {
  const brand = await createBrand(owner, { name });
  await acceptInvite(member, (await getOrCreateInvite(owner, brand.id)).token);
  return brand.id;
}

const oil = {
  name: "Scalp oil 50ml",
  description: "Lightweight pre-wash oil",
  materials: "Rosemary and jojoba oil",
  dimensions: "50 ml amber glass",
  weight: "120 g",
  targetUnitCost: 4.5,
  targetMoq: 500,
  targetRetailPrice: 28,
  referenceLinks: ["https://example.com/oil"],
};

it("converts every whole-cent amount to the exact cents", () => {
  // Inputs are whole cents (the schema rejects fractions), so float noise like 19.99 * 100 = 1998.99… must not cost a cent.
  const cost = productFieldsSchema.shape.targetUnitCost;
  // Validation must accept every whole-cent amount despite float error, as a number and as text, and store it exactly.
  const wrong: number[] = [];
  for (let cents = 0; cents <= 200_000; cents++) {
    const amount = cents / 100;
    for (const input of [amount, amount.toFixed(2)]) {
      const parsed = cost.safeParse(input);
      if (!parsed.success || toCents(parsed.data!) !== cents) wrong.push(cents);
    }
  }
  expect(wrong).toEqual([]);
  expect(toCents(cost.parse(999_999.99)!)).toBe(99_999_999);
});

describe("products service", () => {
  it("creates a product, stores money in cents and reads it back in dollars", async () => {
    const brandId = await teamBrand();
    const created = await upsertProduct(owner, brandId, oil);
    expect(created).toMatchObject({ ...oil, brandId, created: true, changed: true });
    const [row] = await db.select().from(schema.products).where(eq(schema.products.id, created.id));
    expect(row).toMatchObject({ targetUnitCostCents: 450, targetRetailPriceCents: 2800 });
    expect(await listProducts(member, brandId)).toEqual([expect.objectContaining({ id: created.id, name: oil.name })]);
  });

  it("matches an existing product by name, case-insensitively, instead of duplicating it", async () => {
    const brandId = await teamBrand();
    const first = await upsertProduct(owner, brandId, { name: "Scalp Oil" });
    const again = await upsertProduct(member, brandId, { name: "  scalp oil ", targetMoq: 300 });
    // The name only picked the product; it doesn't re-case the saved one.
    expect(again).toMatchObject({ id: first.id, name: "Scalp Oil", created: false, targetMoq: 300 });
    expect(await listProducts(owner, brandId)).toHaveLength(1);
  });

  it("patches by id: renames, clears fields, and leaves fields it wasn't given alone", async () => {
    const brandId = await teamBrand();
    const { id } = await upsertProduct(owner, brandId, oil);
    const updated = await upsertProduct(owner, brandId, { productId: id, name: "Scalp oil 100ml", targetUnitCost: null, weight: "" });
    expect(updated).toMatchObject({ id, name: "Scalp oil 100ml", targetUnitCost: null, weight: "", materials: oil.materials, targetMoq: 500 });
  });

  it("doesn't touch the row or report a change when nothing differs", async () => {
    const brandId = await teamBrand();
    const created = await upsertProduct(owner, brandId, oil);
    expect(await upsertProduct(owner, brandId, { productId: created.id })).toMatchObject({ changed: false });
    expect(await upsertProduct(owner, brandId, oil)).toMatchObject({ changed: false, updatedAt: created.updatedAt });
    expect(await upsertProduct(owner, brandId, { productId: created.id, name: oil.name, targetMoq: 500 })).toMatchObject({
      changed: false,
      updatedAt: created.updatedAt,
    });
  });

  it("renames by id, including a change of case only", async () => {
    const brandId = await teamBrand();
    const { id } = await upsertProduct(owner, brandId, { name: "scalp oil" });
    expect(await upsertProduct(owner, brandId, { productId: id, name: "Scalp Oil" })).toMatchObject({ name: "Scalp Oil", changed: true });
  });

  it("refuses a rename onto another product's name", async () => {
    const brandId = await teamBrand();
    await upsertProduct(owner, brandId, { name: "Oil" });
    const serum = await upsertProduct(owner, brandId, { name: "Serum" });
    await expect(upsertProduct(owner, brandId, { productId: serum.id, name: "OIL" })).rejects.toThrow('already named "Oil"');
  });

  it("collapses line breaks in names so one-line summaries stay one line", async () => {
    const brandId = await teamBrand();
    const p = await upsertProduct(owner, brandId, { name: "Scalp\noil", description: "Line one\n\nline two" });
    expect(p.name).toBe("Scalp oil");
    expect(describeProduct(p)).toBe("Scalp oil — Line one line two");
  });

  it("rejects fractions of a cent instead of rounding them", async () => {
    const brandId = await teamBrand();
    for (const bad of [10.075, 1.005, 0.001, "10.075", "$1,250.505"]) {
      await expect(upsertProduct(owner, brandId, { name: "X", targetUnitCost: bad })).rejects.toThrow("whole cents");
      await expect(upsertProduct(owner, brandId, { name: "X", targetRetailPrice: bad })).rejects.toThrow("whole cents");
    }
    expect(await listProducts(owner, brandId)).toHaveLength(0);
    const p = await upsertProduct(owner, brandId, { name: "X", targetUnitCost: 10.07, targetRetailPrice: "$10.08" });
    expect(p).toMatchObject({ targetUnitCost: 10.07, targetRetailPrice: 10.08 });
    const [row] = await db.select().from(schema.products).where(eq(schema.products.id, p.id));
    expect(row).toMatchObject({ targetUnitCostCents: 1007, targetRetailPriceCents: 1008 });
  });

  it("reads commas only as thousands grouping, and a dollar sign only on money", async () => {
    const brandId = await teamBrand();
    const p = await upsertProduct(owner, brandId, { name: "Oil", targetUnitCost: "$1,250.50", targetMoq: "12,500" });
    expect(p).toMatchObject({ targetUnitCost: 1250.5, targetMoq: 12500 });
    // "4,50" is a decimal comma, not 450 dollars; "$500" is money, not a quantity.
    for (const [field, bad] of [
      ["targetUnitCost", "4,50"],
      ["targetUnitCost", "1,00,000"],
      ["targetUnitCost", "1,0000"],
      ["targetRetailPrice", ",500"],
      ["targetMoq", "$500"],
      ["targetMoq", "500.0"],
      ["targetMoq", "1,50"],
    ] as const) {
      await expect(upsertProduct(owner, brandId, { productId: p.id, [field]: bad })).rejects.toThrow();
    }
    expect((await listProducts(owner, brandId))[0]).toMatchObject({ targetUnitCost: 1250.5, targetMoq: 12500 });
  });

  it("takes numbers sent as text, but never turns a blank or a word into 0", async () => {
    const brandId = await teamBrand();
    const p = await upsertProduct(owner, brandId, { name: "Oil", targetUnitCost: "4.5", targetMoq: "1,000", targetRetailPrice: " $28 " });
    expect(p).toMatchObject({ targetUnitCost: 4.5, targetMoq: 1000, targetRetailPrice: 28 });
    for (const bad of ["", "  ", "abc", "4.5.1", "-3", "$", "1e3"]) {
      await expect(upsertProduct(owner, brandId, { productId: p.id, targetUnitCost: bad })).rejects.toThrow();
    }
    await expect(upsertProduct(owner, brandId, { productId: p.id, targetMoq: "2.5" })).rejects.toThrow();
    // Untouched by the rejected calls; null still clears.
    expect((await listProducts(owner, brandId))[0].targetUnitCost).toBe(4.5);
    expect(await upsertProduct(owner, brandId, { productId: p.id, targetUnitCost: null })).toMatchObject({ targetUnitCost: null });
  });

  it("validates fields at the service boundary", async () => {
    const brandId = await teamBrand();
    await expect(upsertProduct(owner, brandId, { name: "" })).rejects.toThrow();
    await expect(upsertProduct(owner, brandId, { name: "X", targetUnitCost: -1 })).rejects.toThrow();
    await expect(upsertProduct(owner, brandId, { name: "X", targetMoq: 2.5 })).rejects.toThrow();
    await expect(upsertProduct(owner, brandId, { name: "X", referenceLinks: ["javascript:alert(1)"] })).rejects.toThrow();
    await expect(upsertProduct(owner, brandId, { name: "X", referenceLinks: ["ftp://example.com/x"] })).rejects.toThrow();
    await expect(upsertProduct(owner, brandId, { description: "no name" })).rejects.toThrow("Pass productId");
    expect(await listProducts(owner, brandId)).toHaveLength(0);
  });

  it("lets team members write, operators read, and nobody else in", async () => {
    const brandId = await teamBrand();
    const p = await upsertProduct(member, brandId, { name: "Oil" });
    expect(await listProducts(operator, brandId)).toHaveLength(1);
    await expect(upsertProduct(operator, brandId, { name: "Ops" })).rejects.toThrow("Not your brand");
    await expect(listProducts(stranger, brandId)).rejects.toThrow("Not your brand");
    await expect(upsertProduct(stranger, brandId, { name: "Mine" })).rejects.toThrow("Not your brand");
    await expect(removeProduct(stranger, brandId, p.id)).rejects.toThrow("Not your brand");
    expect(await listProducts(owner, brandId)).toHaveLength(1);
  });

  it("can't reach another brand's product, even for someone on both teams", async () => {
    const brandId = await teamBrand();
    const otherId = await teamBrand("Other brand");
    const theirs = await upsertProduct(owner, otherId, { name: "Theirs" });
    await expect(upsertProduct(owner, brandId, { productId: theirs.id, name: "Hijacked" })).rejects.toThrow("Product not found");
    await expect(removeProduct(owner, brandId, theirs.id)).rejects.toThrow("Product not found");
    expect(await listProducts(owner, otherId)).toEqual([expect.objectContaining({ name: "Theirs" })]);
  });

  it(`caps a brand at ${MAX_PRODUCTS} products, even under concurrent creates`, async () => {
    const brandId = await teamBrand();
    const results = await Promise.allSettled(
      Array.from({ length: MAX_PRODUCTS + 5 }, (_, i) => upsertProduct(owner, brandId, { name: `Product ${i}` })),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(MAX_PRODUCTS);
    expect(await listProducts(owner, brandId)).toHaveLength(MAX_PRODUCTS);
    // Updating an existing product still works at the cap.
    await expect(upsertProduct(owner, brandId, { name: "Product 0", weight: "1 kg" })).resolves.toMatchObject({ created: false });
  });

  it("doesn't duplicate a product when the same name is saved concurrently", async () => {
    const brandId = await teamBrand();
    await Promise.all(Array.from({ length: 5 }, () => upsertProduct(owner, brandId, { name: "Race oil" })));
    expect(await listProducts(owner, brandId)).toHaveLength(1);
  });

  it("answers \"Product not found\" when a remove races an update, never a crash", async () => {
    const brandId = await teamBrand();
    for (let i = 0; i < 10; i++) {
      const p = await upsertProduct(owner, brandId, { name: `Race ${i}` });
      const [update] = await Promise.allSettled([
        upsertProduct(member, brandId, { productId: p.id, weight: "1 kg" }),
        removeProduct(owner, brandId, p.id),
      ]);
      if (update.status === "rejected") expect(String(update.reason)).toContain("Product not found");
    }
    expect(await listProducts(owner, brandId)).toHaveLength(0);
  });

  it("bounds reference links: at most 5, each at most 300 characters", async () => {
    const brandId = await teamBrand();
    const link = (i: number) => `https://example.com/${i}`;
    await expect(upsertProduct(owner, brandId, { name: "X", referenceLinks: [1, 2, 3, 4, 5, 6].map(link) })).rejects.toThrow();
    await expect(upsertProduct(owner, brandId, { name: "X", referenceLinks: [`https://example.com/${"a".repeat(300)}`] })).rejects.toThrow();
    await expect(upsertProduct(owner, brandId, { name: "X", referenceLinks: [1, 2, 3, 4, 5].map(link) })).resolves.toMatchObject({ created: true });
  });

  it("refuses a write from a member removed while the write waited for the brand lock", async () => {
    for (const write of [
      (brandId: string) => upsertProduct(member, brandId, { name: "Late" }),
      (brandId: string) => removeProduct(member, brandId, "00000000-0000-4000-8000-000000000000"),
    ]) {
      const brandId = await teamBrand();
      // Hold the brand lock while removing the member, the way member management does.
      let locked!: () => void;
      let release!: () => void;
      const lockHeld = new Promise<void>((r) => (locked = r));
      const released = new Promise<void>((r) => (release = r));
      const removal = withBrandLock(brandId, async (tx) => {
        await tx
          .delete(schema.brandMembers)
          .where(and(eq(schema.brandMembers.brandId, brandId), eq(schema.brandMembers.userId, member.userId)));
        locked();
        await released;
      });
      await lockHeld;
      const pending = write(brandId);
      await new Promise((r) => setTimeout(r, 100)); // let the write reach the lock and wait there
      release();
      await removal;
      await expect(pending).rejects.toThrow("Not your brand");
      expect(await listProducts(owner, brandId)).toHaveLength(0);
    }
  });

  it("removes a product once", async () => {
    const brandId = await teamBrand();
    const p = await upsertProduct(owner, brandId, oil);
    expect(await removeProduct(member, brandId, p.id)).toMatchObject({ id: p.id, name: oil.name });
    expect(await listProducts(owner, brandId)).toHaveLength(0);
    await expect(removeProduct(owner, brandId, p.id)).rejects.toThrow("Product not found");
  });
});

describe("find_suppliers specs", () => {
  it("falls back to the one-liner when no products are saved", async () => {
    const brandId = await teamBrand();
    const job = await quoteJob(owner, brandId, "find_suppliers");
    expect(job.spec.products).toEqual(["Core product"]);
  });

  it("drafts one line per saved product with its saved details, and no spec-wide targets of its own", async () => {
    const brandId = await teamBrand();
    const p = await upsertProduct(owner, brandId, oil);
    const job = await quoteJob(owner, brandId, "find_suppliers");
    // The saved targets live in the product line only; spec-wide fields hold only values someone set.
    expect(job.spec).toMatchObject({ products: [describeProduct(p)], materials: "", moq: "", targetUnitCost: "" });
    expect(describeProduct(p)).toBe(
      "Scalp oil 50ml — Lightweight pre-wash oil; materials: Rosemary and jojoba oil; size: 50 ml amber glass, 120 g; target unit cost $4.50; MOQ 500 units; retail $28; references: https://example.com/oil",
    );
    // A quote for something else carries nothing of Oil's.
    const other = await quoteJob(owner, brandId, "find_suppliers", { products: ["Shampoo bar"] });
    expect(other.spec).toMatchObject({ products: ["Shampoo bar"], materials: "", moq: "", targetUnitCost: "" });
  });

  it("drops a saved target from the product line when the spec sets that target explicitly", async () => {
    const brandId = await teamBrand();
    await upsertProduct(owner, brandId, oil);
    // MOQ only: the line keeps materials and unit cost, but no longer says "MOQ 500 units" beside an MOQ of 200.
    const moq = await quoteJob(owner, brandId, "find_suppliers", { moq: "200 units" });
    expect(moq.spec).toMatchObject({ moq: "200 units", materials: "", targetUnitCost: "" });
    expect(moq.spec.products).toEqual([
      "Scalp oil 50ml — Lightweight pre-wash oil; materials: Rosemary and jojoba oil; size: 50 ml amber glass, 120 g; target unit cost $4.50; retail $28; references: https://example.com/oil",
    ]);
    // All three set: none of the saved values the spec overrides are left in the line.
    const all = await quoteJob(owner, brandId, "find_suppliers", {
      products: ["scalp oil 50ml"],
      moq: "200 units",
      materials: "Organic jojoba only",
      targetUnitCost: "$3",
    });
    expect(all.spec).toMatchObject({ moq: "200 units", materials: "Organic jojoba only", targetUnitCost: "$3" });
    expect(all.spec.products).toEqual([
      "Scalp oil 50ml — Lightweight pre-wash oil; size: 50 ml amber glass, 120 g; retail $28; references: https://example.com/oil",
    ]);
  });

  it("re-derives product lines when a quote's spec is edited, and keeps explicit values", async () => {
    const brandId = await teamBrand();
    const p = await upsertProduct(owner, brandId, oil);
    const job = await quoteJob(owner, brandId, "find_suppliers");

    // Edit spec replaces Oil with Shampoo Bar, sending every field back the way the spec editor does.
    const swapped = await updateJobSpec(owner, job.id, { ...job.spec, products: ["Shampoo Bar"] });
    expect(swapped.spec).toMatchObject({ products: ["Shampoo Bar"], materials: "", moq: "", targetUnitCost: "" });
    expect(JSON.stringify(swapped.spec)).not.toMatch(/Rosemary|500|4\.50/);

    // Setting an MOQ on an Oil quote takes Oil's saved MOQ out of its line; clearing it puts it back.
    const set = await updateJobSpec(owner, job.id, { products: [describeProduct(p)], moq: "300 units" });
    expect(set.spec.moq).toBe("300 units");
    expect(set.spec.products).toEqual([describeProduct(p, { moq: true })]);
    const cleared = await updateJobSpec(owner, job.id, { ...set.spec, moq: "" });
    expect(cleared.spec).toMatchObject({ moq: "", products: [describeProduct(p)] });

    // An explicit value survives a product swap; a line the founder wrote by hand stays as typed.
    const kept = await updateJobSpec(owner, job.id, { moq: "200 units", products: ["Shampoo Bar", "Scalp oil 50ml, but in 30 ml"] });
    expect(kept.spec).toMatchObject({ moq: "200 units", products: ["Shampoo Bar", "Scalp oil 50ml, but in 30 ml"] });
  });

  // What Edit spec sends back: every field it shows, without the product IDs Vybd keeps for itself.
  const editorFields = (spec: Record<string, unknown>) => Object.fromEntries(Object.entries(spec).filter(([k]) => k !== "productIds"));

  it("keeps a quote's lines tied to their saved products after the catalog entry changes", async () => {
    const brandId = await teamBrand();
    const p = await upsertProduct(owner, brandId, oil);
    const job = await quoteJob(owner, brandId, "find_suppliers");
    expect(job.spec).toMatchObject({ products: [describeProduct(p)], productIds: [p.id] });

    // The saved MOQ changes after the quote, so the quote's line no longer matches any current rendering.
    const updated = await upsertProduct(owner, brandId, { productId: p.id, targetMoq: 1000 });
    const edited = await updateJobSpec(owner, job.id, { ...editorFields(job.spec), moq: "200 units" });
    expect(edited.spec).toMatchObject({ moq: "200 units", productIds: [p.id] });
    expect(edited.spec.products).toEqual([describeProduct(updated, { moq: true })]);
    expect(JSON.stringify(edited.spec.products)).not.toMatch(/MOQ/);

    // Clearing the override brings back the current saved MOQ, not the one the quote started with.
    const cleared = await updateJobSpec(owner, job.id, { ...editorFields(edited.spec), moq: "" });
    expect(cleared.spec.products).toEqual([describeProduct(updated)]);
    expect(describeProduct(updated)).toContain("MOQ 1,000 units");

    // Once the product is deleted, its line stays as it was and is no longer tied to anything.
    await removeProduct(owner, brandId, p.id);
    const orphan = await updateJobSpec(owner, job.id, { ...editorFields(cleared.spec), moq: "300 units" });
    expect(orphan.spec).toMatchObject({ products: cleared.spec.products, productIds: [null] });
  });

  it("keeps both products when one's name reads like the other's line", async () => {
    const brandId = await teamBrand();
    const light = await upsertProduct(owner, brandId, { name: "Oil", description: "Light" });
    const named = await upsertProduct(owner, brandId, { name: "Oil — Light" });
    expect(describeProduct(light)).toBe(named.name);

    const all = await quoteJob(owner, brandId, "find_suppliers");
    expect(all.spec).toMatchObject({ products: ["Oil — Light", "Oil — Light"], productIds: [light.id, named.id] });
    // Editing the quote keeps both, each still tied to its own product.
    const edited = await updateJobSpec(owner, all.id, { ...editorFields(all.spec), moq: "200 units" });
    expect(edited.spec.productIds).toEqual([light.id, named.id]);

    // An exact name wins over another product's line, and one product named twice is one line.
    const one = await quoteJob(owner, brandId, "find_suppliers", { products: ["oil  —  light", "Oil — Light"] });
    expect(one.spec).toMatchObject({ products: ["Oil — Light"], productIds: [named.id] });
  });

  it("keeps a deleted product's line, untied, when an edit leaves it unchanged", async () => {
    const brandId = await teamBrand();
    const light = await upsertProduct(owner, brandId, { name: "Oil", description: "Light" });
    const named = await upsertProduct(owner, brandId, { name: "Oil — Light" });
    const all = await quoteJob(owner, brandId, "find_suppliers");
    expect(all.spec.productIds).toEqual([light.id, named.id]);

    // Oil is deleted. Its line now reads exactly like the surviving product's, but a notes-only edit keeps both lines.
    await removeProduct(owner, brandId, light.id);
    const edited = await updateJobSpec(owner, all.id, { ...editorFields(all.spec), notes: "Prefer US suppliers" });
    expect(edited.spec).toMatchObject({ products: ["Oil — Light", "Oil — Light"], productIds: [null, named.id], notes: "Prefer US suppliers" });

    // And they stay that way through further edits.
    const again = await updateJobSpec(owner, all.id, { ...editorFields(edited.spec), notes: "" });
    expect(again.spec.productIds).toEqual([null, named.id]);
  });

  it("keeps an unchanged free-text line as typed when a matching product is saved later", async () => {
    const brandId = await teamBrand();
    const job = await quoteJob(owner, brandId, "find_suppliers", { products: ["Shampoo Bar"] });
    expect(job.spec).toMatchObject({ products: ["Shampoo Bar"], productIds: [null] });

    const bar = await upsertProduct(owner, brandId, { name: "Shampoo Bar", materials: "Coconut oil", targetMoq: 300 });
    const notes = await updateJobSpec(owner, job.id, { ...editorFields(job.spec), notes: "Plastic-free packaging" });
    expect(notes.spec).toMatchObject({ products: ["Shampoo Bar"], productIds: [null] });

    // A new or edited line is matched to the catalog: retyping the line ties it to the saved product.
    const retyped = await updateJobSpec(owner, job.id, { ...editorFields(notes.spec), products: ["shampoo bar"] });
    expect(retyped.spec).toMatchObject({ products: [describeProduct(bar)], productIds: [bar.id] });
  });

  it("matches every line to the catalog when a stored spec has no product IDs", async () => {
    const brandId = await teamBrand();
    const p = await upsertProduct(owner, brandId, oil);
    const job = await quoteJob(owner, brandId, "find_suppliers");
    // A spec saved before productIds existed.
    const { productIds: _ids, ...legacy } = job.spec;
    void _ids;
    await db.update(schema.jobs).set({ spec: legacy }).where(eq(schema.jobs.id, job.id));
    const edited = await updateJobSpec(owner, job.id, { notes: "x" });
    expect(edited.spec).toMatchObject({ products: [describeProduct(p)], productIds: [p.id] });
  });

  it("leaves spec-wide targets empty when several products are saved", async () => {
    const brandId = await teamBrand();
    await upsertProduct(owner, brandId, oil);
    await upsertProduct(owner, brandId, { name: "Serum", targetMoq: 1000 });
    const job = await quoteJob(owner, brandId, "find_suppliers");
    expect(job.spec).toMatchObject({ moq: "", targetUnitCost: "", materials: "" });
    expect(job.spec.products).toHaveLength(2);
  });

  it("fills in saved details for products the caller names, keeps other names and the caller's own fields", async () => {
    const brandId = await teamBrand();
    const p = await upsertProduct(owner, brandId, oil);
    await upsertProduct(owner, brandId, { name: "Serum" });
    const job = await quoteJob(member, brandId, "find_suppliers", { products: ["scalp oil 50ml", "Shampoo bar"], moq: "200 units" });
    expect(job.spec).toMatchObject({ products: [describeProduct(p, { moq: true }), "Shampoo bar"], moq: "200 units" });
    // Naming one product twice yields one line; blank lines are dropped.
    const twice = await quoteJob(member, brandId, "find_suppliers", { products: ["Serum", "serum ", "  "] });
    expect(twice.spec.products).toEqual(["Serum"]);
  });
});

describe("product tools over MCP", () => {
  async function connect(ctx: Ctx, scopes: readonly Scope[] = ALL_SCOPES) {
    const server = createMcpServer(ctx, { clientName: "Claude Code", scopes });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1.0.0" });
    clients.push(client);
    await Promise.all([server.connect(a), client.connect(b)]);
    return client;
  }

  async function activity(brandId: string) {
    const conv = await latestConversation(brandId, "web");
    if (!conv) return [];
    const rows = await db.select().from(schema.messages).where(eq(schema.messages.conversationId, conv.id));
    return rows.filter((m) => m.attachments.mcpActivity).map((m) => m.content);
  }

  it("lists, saves and removes products, and logs only real changes to the brand thread", async () => {
    const brandId = await teamBrand();
    const client = await connect(member);
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await client.callTool({ name, arguments: args });
      const blocks = res.content as { text: string }[];
      return { error: res.isError === true, headline: blocks[0].text, json: res.isError ? null : JSON.parse(blocks.at(-1)!.text) };
    };

    expect((await call("list_products", { brandId })).headline).toBe("No products yet.");
    const saved = await call("upsert_product", { brandId: brandId.toUpperCase(), name: "Oil", targetUnitCost: 3 });
    expect(saved.headline).toBe("Added Oil.");
    const same = await call("upsert_product", { brandId, productId: saved.json.id });
    expect(same.json).toMatchObject({ changed: false });
    await call("upsert_product", { brandId, name: "oil", targetMoq: 100 });
    expect((await call("list_products", { brandId })).headline).toBe("1 product: Oil.");
    expect((await call("remove_product", { brandId, productId: saved.json.id })).headline).toBe("Removed Oil.");

    const bad = await call("upsert_product", { brandId, name: "X", referenceLinks: ["javascript:alert(1)"] });
    expect(bad.error).toBe(true);

    const entries = await activity(brandId);
    expect(entries).toHaveLength(3);
    expect(entries).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Added the product Oil"),
        expect.stringContaining("Updated the product Oil"),
        expect.stringContaining("Removed the product Oil"),
      ]),
    );

    // Numbers sent as text get through MCP's own input validation too; a blank doesn't.
    expect((await call("upsert_product", { brandId, name: "Y", targetUnitCost: "$4.50", targetMoq: "1,000" })).error).toBe(false);
    expect((await call("upsert_product", { brandId, name: "Z", targetUnitCost: "" })).error).toBe(true);
    expect(await listProducts(owner, brandId)).toEqual([expect.objectContaining({ name: "Y", targetUnitCost: 4.5, targetMoq: 1000 })]);
  });

  it("gives a read-only token list_products but not the write tools", async () => {
    const client = await connect(owner, ["brand:read"]);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("list_products");
    expect(names).not.toContain("upsert_product");
    expect(names).not.toContain("remove_product");
    const brandId = await teamBrand();
    const res = await runTool("upsert_product", { brandId, name: "Sneaky" }, { ctx: owner, surface: "mcp", scopes: ["brand:read"] });
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining("brand:write") });
    expect(await listProducts(owner, brandId)).toHaveLength(0);
  });
});
