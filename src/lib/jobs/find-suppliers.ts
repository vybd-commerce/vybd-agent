import { z } from "zod";
import { describeProduct, type ProductView, type SpecTargets } from "@/lib/products";
import { PRICES } from "./prices";
import type { JobTypeDef } from "./types";

// Every way a saved product's line can be rendered, depending on which targets the spec overrides.
const RENDERINGS: SpecTargets[] = [false, true].flatMap((materials) =>
  [false, true].flatMap((moq) => [false, true].map((unitCost) => ({ materials, moq, unitCost }))),
);

/** A line is our own rendering of a saved product, under any combination of spec-wide overrides. */
const isRenderingOf = (p: ProductView, line: string) => RENDERINGS.some((omit) => describeProduct(p, omit) === line);

/**
 * The saved product behind each product line, or null for free text. A line left unchanged from the previous spec
 * keeps its identity: its product by ID (re-rendered from the current catalog), or free text if it was free text or
 * its product has since been deleted. Only new or edited lines are matched to the catalog: by exact name, then by our
 * current rendering. A line someone rewrote by hand matches neither and is kept as typed.
 */
function resolveLines(lines: string[], products: ProductView[], previous?: Partial<SuppliersSpec>) {
  const byId = new Map(products.map((p) => [p.id, p]));
  const norm = (s: string) => s.replace(/\s+/g, " ").toLowerCase();
  const prevLines = previous?.products ?? [];
  const prevIds = previous?.productIds ?? [];
  // A spec without an ID for every line predates productIds, so it has no identities to keep.
  const kept = prevIds.length === prevLines.length ? prevLines.map((line, i) => ({ line, id: prevIds[i] })) : [];
  return lines.map((line) => {
    const prior = kept.findIndex((k) => k.line === line);
    if (prior >= 0) {
      const { id } = kept.splice(prior, 1)[0];
      return { line, saved: (id && byId.get(id)) || undefined };
    }
    const saved = products.find((p) => norm(p.name) === norm(line)) || products.find((p) => isRenderingOf(p, line));
    return { line, saved };
  });
}

export const suppliersSpecSchema = z.object({
  products: z
    .array(z.string())
    .min(1)
    .describe("Products to source, one line each with their saved details, e.g. ['Hair oil 50ml — materials: rosemary oil; MOQ 500 units']."),
  // The three below apply to every product and replace that saved target in the product lines.
  materials: z.string().default("").describe("Formulation or materials requirements for every product."),
  moq: z.string().default("").describe("Max minimum order quantity the founder can handle, e.g. '500 units'."),
  targetUnitCost: z.string().default("").describe("Target landed cost per unit, e.g. '$6'."),
  regions: z.array(z.string()).default([]).describe("Preferred manufacturing regions."),
  mustHaves: z
    .array(z.string())
    .default([])
    .describe("e.g. 'Private label', 'GMP certified', 'US-ready labels'."),
  notes: z.string().default(""),
  productIds: z
    .array(z.string().uuid().nullable())
    .default([])
    .describe("Set by Vybd: the saved product behind each products line, or null for free text. Don't send it."),
});
export type SuppliersSpec = z.infer<typeof suppliersSpecSchema>;

const supplierSchema = z.object({
  name: z.string().min(1),
  location: z.string().default(""),
  contact: z.string().min(1).describe("Contact person, email or phone."),
  moq: z.string().min(1),
  unitPrice: z.string().min(1),
  leadTime: z.string().min(1),
  sampleCost: z.string().min(1),
  url: z.string().default(""),
  notes: z.string().default("").describe("Operator's vetting notes."),
});

export const suppliersResultSchema = z.object({
  suppliers: z.array(supplierSchema).min(3).max(5),
  summary: z.string().default(""),
});
export type SuppliersResult = z.infer<typeof suppliersResultSchema>;

export const findSuppliers: JobTypeDef<SuppliersSpec, SuppliersResult> = {
  type: "find_suppliers",
  title: "Find suppliers",
  deliverable: "3–5 vetted suppliers with contact, MOQ, unit price, lead time and sample cost",
  fulfiller: "operator",
  fulfillerLabel: "Vybd sourcing operator",
  specSchema: suppliersSpecSchema as z.ZodType<SuppliersSpec>,
  resultSchema: suppliersResultSchema as z.ZodType<SuppliersResult>,
  draftSpec: (brief, products = []) =>
    suppliersSpecSchema.parse({
      // Names only: withProducts renders the lines once the caller's fields are merged in.
      products: products.length ? products.map((p) => p.name) : [brief.oneLiner || "Core product"],
      regions: ["US", "China"],
      mustHaves: ["Private label", "US-ready labels"],
      notes: brief.positioning ? `Positioning: ${brief.positioning}` : "",
    }),
  // Runs on every quote and spec edit. Saved targets live only in the product lines; spec-wide materials, MOQ and
  // unit cost hold only values someone set, and each one set replaces that target in every line, so they never disagree.
  withProducts: (spec, products, previous) => {
    const omit: SpecTargets = { materials: Boolean(spec.materials), moq: Boolean(spec.moq), unitCost: Boolean(spec.targetUnitCost) };
    const lines = spec.products.map((line) => line.trim()).filter(Boolean);
    // Saved products dedupe by ID, so two products whose lines read alike both stay; free text dedupes by its text.
    const seen = new Set<string>();
    const out = resolveLines(lines, products, previous).flatMap(({ line, saved }) => {
      const key = saved ? `id:${saved.id}` : `text:${line}`;
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ line: saved ? describeProduct(saved, omit) : line, id: saved?.id ?? null }];
    });
    return { ...spec, products: out.map((o) => o.line), productIds: out.map((o) => o.id) };
  },
  quote: () => PRICES.find_suppliers,
  steps: [
    { key: "spec", label: "Spec drafted" },
    { key: "approval", label: "Awaiting approval" },
    { key: "assigned", label: "Operator assigned" },
    { key: "vetting", label: "Quotes collected and vetted" },
    { key: "delivered", label: "Shortlist delivered" },
  ],
  // Steps a status has completed; the next step shows as current.
  statusStep: { quoted: "spec", approved: "approval", in_progress: "approval", delivered: "delivered", accepted: "delivered" },
  deliveryForm: {
    listKey: "suppliers",
    listLabel: "Suppliers",
    minItems: 3,
    maxItems: 5,
    itemFields: [
      { key: "name", label: "Name" },
      { key: "location", label: "Location" },
      { key: "contact", label: "Contact" },
      { key: "moq", label: "MOQ" },
      { key: "unitPrice", label: "Unit price" },
      { key: "leadTime", label: "Lead time" },
      { key: "sampleCost", label: "Sample cost" },
      { key: "url", label: "Link", type: "url" },
      { key: "notes", label: "Operator notes", type: "textarea" },
    ],
    extraFields: [{ key: "summary", label: "Summary for the founder", type: "textarea" }],
  },
  summarize: (result) => ({
    content: `Your supplier shortlist is in: ${result.suppliers.length} vetted suppliers.${
      result.summary ? `\n\n${result.summary}` : ""
    }\n\nOpen the Jobs tab to see contacts, MOQs, unit prices and sample costs.`,
  }),
  stageOnDelivery: "source",
};
