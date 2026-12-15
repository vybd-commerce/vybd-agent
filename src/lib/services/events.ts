import { sql, type Transaction } from "@/db";
import { sql as query } from "drizzle-orm";

export type BrandEvent =
  | { type: "brief"; version: number; changed: string[] }
  | { type: "job"; jobId: string; status: string }
  | { type: "message"; conversationId: string }
  | { type: "brand" }
  | { type: "membership" }
  | { type: "lanes" }
  | { type: "products" }
  | { type: "feedback" };

// Channel names must be identifiers; uuids contain dashes.
export function brandChannel(brandId: string) {
  return `brand_${brandId.toLowerCase().replaceAll("-", "")}`;
}

export const OPS_CHANNEL = "ops_jobs";

/** Fan out a change to every surface subscribed to this brand (web SSE). */
async function notify(channel: string, event: object, tx?: Transaction) {
  const payload = JSON.stringify(event);
  if (tx) await tx.execute(query`select pg_notify(${channel}, ${payload})`);
  else await sql.notify(channel, payload);
}

export async function emitBrandEvent(brandId: string, event: BrandEvent, tx?: Transaction) {
  await notify(brandChannel(brandId), event, tx);
}

export async function emitOpsEvent(event: { jobId: string; status: string }, tx?: Transaction) {
  await notify(OPS_CHANNEL, event, tx);
}
