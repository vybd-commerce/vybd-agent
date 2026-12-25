import type { DeliveryField, DeliveryForm } from "./types";

type Obj = Record<string, unknown>;
export type Row = Record<string, string>;
/** One list item: the form's values, plus the item it was prefilled from so fields the form doesn't show survive. */
export type Item = { base: Obj; values: Row };

export function getPath(obj: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Obj)[k] : undefined), obj);
}

function setPath(obj: Obj, path: string, value: unknown) {
  const keys = path.split(".");
  let cur = obj;
  // A numeric key is a list index ("options.0.name"), so its parent has to be an array.
  keys.slice(0, -1).forEach((k, i) => (cur = (cur[k] ??= /^\d+$/.test(keys[i + 1]) ? [] : {}) as Obj));
  cur[keys.at(-1)!] = value;
}

function unsetPath(obj: Obj, path: string) {
  const keys = path.split(".");
  const target = keys.length === 1 ? obj : getPath(obj, keys.slice(0, -1).join("."));
  if (target && typeof target === "object") delete (target as Obj)[keys.at(-1)!];
}

function coerce(field: DeliveryField, raw: string) {
  if (field.type === "number") return raw.trim() === "" ? null : Number(raw);
  return raw.trim();
}

export function emptyItem(form: DeliveryForm): Item {
  return { base: {}, values: Object.fromEntries(form.itemFields.map((f) => [f.key, ""])) };
}

/** Form state from an existing result or agent draft, padded to the minimum number of items. */
export function prefill(form: DeliveryForm, existing: Obj): { items: Item[]; extras: Row } {
  const list = Array.isArray(existing[form.listKey]) ? (existing[form.listKey] as Obj[]) : [];
  const items = list.map((r) => ({
    base: r,
    values: Object.fromEntries(
      form.itemFields.map((f) => {
        const v = getPath(r, f.key);
        return [f.key, v == null ? "" : String(v)];
      }),
    ),
  }));
  while (items.length < form.minItems) items.push(emptyItem(form));
  const extras = Object.fromEntries(
    form.extraFields.map((f) => {
      const v = getPath(existing, f.key);
      return [f.key, v == null ? "" : String(v)];
    }),
  );
  return { items, extras };
}

/** The result to deliver: what the form shows, laid over what it was prefilled from. A cleared extra field or number is removed. */
export function buildResult(form: DeliveryForm, existing: Obj, items: Item[], extras: Row): Obj {
  const result: Obj = {
    ...structuredClone(existing),
    [form.listKey]: items.map((r) => {
      const item: Obj = structuredClone(r.base);
      for (const f of form.itemFields) {
        const v = coerce(f, r.values[f.key] ?? "");
        // A cleared number is omitted, not null (z.coerce.number() would read null as 0).
        if (v !== null) setPath(item, f.key, v);
        else unsetPath(item, f.key);
      }
      return item;
    }),
  };
  for (const f of form.extraFields) {
    const v = coerce(f, extras[f.key] ?? "");
    if (v !== null && v !== "") setPath(result, f.key, v);
    else unsetPath(result, f.key);
  }
  return result;
}
