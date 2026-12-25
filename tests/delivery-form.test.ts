import { describe, expect, it } from "vitest";
import { buildResult, prefill } from "@/lib/jobs/delivery-form";
import type { DeliveryForm } from "@/lib/jobs/types";

const form: DeliveryForm = {
  listKey: "items",
  listLabel: "Items",
  itemFields: [
    { key: "name", label: "Name" },
    { key: "price", label: "Price", type: "number" },
  ],
  minItems: 2,
  maxItems: 4,
  extraFields: [{ key: "band.low", label: "Low", type: "number" }, { key: "summary", label: "Summary" }],
};

describe("delivery form prefill from an agent draft", () => {
  const draft = {
    items: [{ name: "A", price: 5, source: "https://a.example" }],
    band: { low: 10, high: 20 },
    summary: "Draft summary",
    sources: ["https://s.example"],
  };

  it("fills form fields from the draft and pads to the minimum", () => {
    const { items, extras } = prefill(form, draft);
    expect(items.map((i) => i.values)).toEqual([{ name: "A", price: "5" }, { name: "", price: "" }]);
    expect(extras).toEqual({ "band.low": "10", summary: "Draft summary" });
  });

  it("keeps draft fields the form doesn't show, at the top level and per item", () => {
    const { items, extras } = prefill(form, draft);
    items[0].values.price = "4.5";
    items[1].values = { name: "B", price: "7" };
    const result = buildResult(form, draft, items, extras);
    expect(result).toEqual({
      items: [
        { name: "A", price: 4.5, source: "https://a.example" },
        { name: "B", price: 7 },
      ],
      band: { low: 10, high: 20 },
      summary: "Draft summary",
      sources: ["https://s.example"],
    });
    expect(draft.items[0].price).toBe(5); // the draft itself is not mutated
  });

  it("removes a field the operator cleared", () => {
    const { items, extras } = prefill(form, draft);
    const result = buildResult(form, draft, items, { ...extras, "band.low": "", summary: "" });
    expect(result.band).toEqual({ high: 20 });
    expect(result.summary).toBeUndefined();
  });

  it("omits a cleared number in an item instead of sending null", () => {
    const { items, extras } = prefill(form, draft);
    items[0].values.price = "";
    const result = buildResult(form, draft, items, extras) as { items: Record<string, unknown>[] };
    expect(result.items[0]).toEqual({ name: "A", source: "https://a.example" });
    expect("price" in result.items[0]).toBe(false);
  });

  it("starts empty with no draft", () => {
    const { items, extras } = prefill(form, {});
    expect(items).toHaveLength(2);
    expect(buildResult(form, {}, items, extras)).toEqual({ items: [{ name: "" }, { name: "" }] });
  });

  it("supports nested dotted keys in itemFields", () => {
    const nestedForm: DeliveryForm = {
      listKey: "directions",
      listLabel: "Directions",
      itemFields: [
        { key: "name", label: "Name" },
        { key: "candidates.0.name", label: "Candidate 1" },
        { key: "candidates.0.domainHint.domain", label: "Domain" },
      ],
      minItems: 1,
      maxItems: 2,
      extraFields: [],
    };
    const existing = {
      directions: [{ name: "Calm", candidates: [{ name: "Stillroot", domainHint: { domain: "stillroot.com" } }] }],
    };
    const { items, extras } = prefill(nestedForm, existing);
    expect(items[0].values).toEqual({ name: "Calm", "candidates.0.name": "Stillroot", "candidates.0.domainHint.domain": "stillroot.com" });
    items[0].values["candidates.0.name"] = "Soft Root";
    expect(buildResult(nestedForm, existing, items, extras)).toEqual({
      directions: [{ name: "Calm", candidates: [{ name: "Soft Root", domainHint: { domain: "stillroot.com" } }] }],
    });
  });
});
