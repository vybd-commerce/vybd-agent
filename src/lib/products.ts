import { z } from "zod";

/** With the field limits below, keeps <brand_state>, find_suppliers specs and job tool results a bounded size. */
export const MAX_PRODUCTS = 25;

const MAX_USD = 1_000_000;

/** Money is stored in whole cents, so a fraction of a cent is refused rather than silently rounded. */
const usd = () => z.number().nonnegative().max(MAX_USD).multipleOf(0.01, "Use whole cents: at most 2 decimal places");

// Digits, or thousands grouped by commas exactly every three digits ("1,000", "12,500"). "4,50" and "1,00,0" don't match,
// so a decimal comma can never be read as a thousands separator.
const WHOLE = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)`;
const MONEY_TEXT = new RegExp(String.raw`^\$?${WHOLE}(?:\.\d+)?$`);
const COUNT_TEXT = new RegExp(`^${WHOLE}$`);

/**
 * A number, or a string that is plainly one: weaker models send numbers as text. Money takes "4.5", "$4.50",
 * "$1,250.00"; counts take "500" or "1,000", with no "$" and no decimals. Anything else is rejected, "" included,
 * so a blank never turns into 0. null clears the field.
 */
const numeric = <T extends z.ZodNumber>(num: T, kind: "money" | "count") =>
  z
    .union([
      num,
      z
        .string()
        .trim()
        .regex(kind === "money" ? MONEY_TEXT : COUNT_TEXT, kind === "money" ? "Send an amount in USD, e.g. 4.5" : "Send a whole number, e.g. 500")
        .transform((s) => Number(s.replace(/[$,]/g, "")))
        .pipe(num),
    ])
    .nullable()
    .optional();

/**
 * Product fields as callers send them: money in USD (not cents), every field optional so an update only
 * names what changed. "" clears a text field, null clears a number, [] clears the links.
 */
export const productFieldsSchema = z.object({
  name: z.string().trim().min(1).max(120).describe("Product name, e.g. 'Scalp oil 50ml'. Unique within the brand."),
  description: z.string().trim().max(1000).optional().describe("What it is and what it does."),
  materials: z.string().trim().max(500).optional().describe("Materials, formulation or ingredients."),
  dimensions: z.string().trim().max(100).optional().describe("Size, e.g. '10 x 4 x 4 cm' or '50 ml'."),
  weight: z.string().trim().max(50).optional().describe("Weight, e.g. '120 g'."),
  targetUnitCost: numeric(usd(), "money").describe("Target landed cost per unit in USD."),
  targetMoq: numeric(z.number().int().positive().max(10_000_000), "count").describe("Largest minimum order quantity the founder can take, in units."),
  targetRetailPrice: numeric(usd(), "money").describe("Planned retail price in USD."),
  referenceLinks: z
    .array(z.url({ protocol: /^https?$/ }).max(300))
    .max(5)
    .optional()
    .describe("Up to 5 http(s) links: reference products, competitors, mood boards. Replaces the whole list."),
});

export const productPatchSchema = productFieldsSchema.partial();
export type ProductPatch = z.infer<typeof productPatchSchema>;
/** What callers may send: numbers can also arrive as numeric strings. */
export type ProductInput = z.input<typeof productPatchSchema>;

export type ProductView = {
  id: string;
  brandId: string;
  name: string;
  description: string;
  materials: string;
  dimensions: string;
  weight: string;
  /** USD. */
  targetUnitCost: number | null;
  targetMoq: number | null;
  /** USD. */
  targetRetailPrice: number | null;
  referenceLinks: string[];
  updatedAt: Date;
};

// Amounts are whole cents (the schema refuses fractions), so rounding only removes float noise: 19.99 * 100 = 1998.99…
export const toCents = (amount: number) => Math.round(amount * 100);

export function formatUsd(usd: number) {
  return `$${usd.toFixed(2).replace(/\.00$/, "")}`;
}

export function formatMoq(units: number) {
  return `${units.toLocaleString("en-US")} units`;
}

/** Saved targets a find_suppliers spec can set for every product at once. */
export type SpecTargets = { materials?: boolean; moq?: boolean; unitCost?: boolean };

/**
 * One line per product, used in <brand_state> and as a find_suppliers spec entry, so it must never wrap:
 * any whitespace a field carries collapses to one space. `omit` drops saved targets that a spec sets explicitly,
 * so a line never contradicts the spec it sits in.
 */
export function describeProduct(p: ProductView, omit: SpecTargets = {}) {
  const size = [p.dimensions, p.weight].filter(Boolean).join(", ");
  const parts = [
    p.description,
    !omit.materials && p.materials && `materials: ${p.materials}`,
    size && `size: ${size}`,
    !omit.unitCost && p.targetUnitCost !== null && `target unit cost ${formatUsd(p.targetUnitCost)}`,
    !omit.moq && p.targetMoq !== null && `MOQ ${formatMoq(p.targetMoq)}`,
    p.targetRetailPrice !== null && `retail ${formatUsd(p.targetRetailPrice)}`,
    p.referenceLinks.length > 0 && `references: ${p.referenceLinks.join(" ")}`,
  ].filter(Boolean);
  return `${p.name}${parts.length ? ` — ${parts.join("; ")}` : ""}`.replace(/\s+/g, " ").trim();
}
