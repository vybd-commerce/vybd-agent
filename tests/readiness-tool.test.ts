import { randomUUID } from "node:crypto";
import { afterAll, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { db, schema, sql } from "@/db";
import { createMcpServer } from "@/lib/mcp/server";
import { createBrand } from "@/lib/services/brands";
import * as builderSync from "@/lib/services/builder-sync";
import { upsertProduct } from "@/lib/services/products";
import { runTool } from "@/lib/tools";

afterAll(() => sql.end());

it("reports readiness over web and read-only MCP using evidence from the requested brand", async () => {
  const [founder, outsider] = await db.insert(schema.users).values([
    { email: `readiness-founder-${randomUUID()}@test.dev` },
    { email: `readiness-outsider-${randomUUID()}@test.dev` },
  ]).returning();
  const ctx = { userId: founder.id, role: "user" } as const;
  const otherCtx = { userId: outsider.id, role: "user" } as const;
  const { id: brandId } = await createBrand(ctx, { name: "Readiness test" });
  const other = await createBrand(otherCtx, { name: "Other brand" });

  await db.insert(schema.briefVersions).values({
    brandId, version: 1, source: "user_edit",
    fields: { oneLiner: "Refillable soap", customer: "Apartment renters", positioning: "Compact refills" },
  });
  await upsertProduct(ctx, brandId, { name: "Soap", targetUnitCost: 3, targetMoq: 100, targetRetailPrice: 15 });
  await db.insert(schema.jobs).values([
    { brandId, type: "positioning", status: "accepted", result: {}, spec: {}, fulfiller: "hybrid" },
    { brandId, type: "customer_research", status: "delivered", result: {}, spec: {}, fulfiller: "agent" },
    { brandId, type: "market_snapshot", status: "delivered", spec: {}, fulfiller: "agent" },
    { brandId: other.id, type: "market_snapshot", status: "accepted", result: {}, spec: {}, fulfiller: "agent" },
  ]);

  const web = await runTool("get_readiness", { brandId }, { ctx, surface: "web" });
  if (!web.ok) throw new Error(web.error);
  expect(web).toMatchObject({
    ok: true,
    headline: "Not ready for supply chain. First unmet check is “Market snapshot delivered”.",
    result: { ready: false, briefStale: false, rules: expect.arrayContaining([{ key: "market_snapshot_delivered", label: "Market snapshot delivered", passed: false, nextAction: expect.any(String) }]) },
  });
  expect(await runTool("get_readiness", { brandId }, { ctx: otherCtx, surface: "web" })).toMatchObject({ ok: false });
  expect(await runTool("get_readiness", { brandId }, { ctx, surface: "mcp", scopes: [] })).toMatchObject({ ok: false });

  await db.insert(schema.jobs).values({
    brandId, type: "market_snapshot", status: "accepted", result: {}, spec: {}, fulfiller: "agent",
  });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(ctx, { scopes: ["brand:read"] });
  const client = new Client({ name: "readiness-test", version: "1.0.0" });
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const response = await client.callTool({ name: "get_readiness", arguments: { brandId } });
    expect(response.isError).not.toBe(true);
    expect(response.content).toEqual([
      { type: "text", text: "Ready for supply chain." },
      { type: "text", text: expect.stringContaining('"ready": true') },
    ]);

    const pullBrief = vi.spyOn(builderSync, "pullBrief").mockResolvedValue({ stale: true });
    try {
      const brief = await runTool("get_brand_brief", { brandId }, { ctx, surface: "web" });
      expect(brief).toMatchObject({ ok: true, result: { usable: true, stale: true } });

      const stale = await client.callTool({ name: "get_readiness", arguments: { brandId } });
      expect(stale.isError).not.toBe(true);
      expect(stale.content).toEqual([
        { type: "text", text: "Ready for supply chain. Based on the last synced brief, which may be out of date." },
        { type: "text", text: expect.stringContaining('"briefStale": true') },
      ]);
    } finally {
      pullBrief.mockRestore();
    }
  } finally {
    await client.close();
  }
});
