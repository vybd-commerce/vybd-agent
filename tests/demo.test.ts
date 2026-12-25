import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, schema, sql } from "@/db";
import { runDemoTurn } from "@/lib/demo/chat";
import { createBrand } from "@/lib/services/brands";
import { getBrandBrief } from "@/lib/services/brief";
import type { Ctx } from "@/lib/services/context";
import { runTool } from "@/lib/tools";
import { resetFakeBuilder } from "@/lib/builder/client";

let ctx: Ctx;

beforeAll(async () => {
  process.env.BUILDER_MODE = "fake";
  resetFakeBuilder();
  const [u] = await db.insert(schema.users).values({ email: `demo-${Date.now()}@test.dev` }).returning();
  ctx = { userId: u.id, role: "user" };
});

afterAll(async () => {
  delete process.env.BUILDER_MODE;
  await sql.end();
});

describe("demo interview", () => {
  it("fills the whole brief by tapping the first chip each turn, then offers next steps", async () => {
    const brand = await createBrand(ctx, { name: "Demo" });
    let chips: string[] = ["A refillable scalp oil for women with thinning hair"];
    let nextSteps: string[] = [];
    for (let turn = 0; turn < 12 && chips.length; turn++) {
      const answer = chips[0];
      chips = [];
      await runDemoTurn({
        ctx,
        brandId: brand.id,
        text: answer,
        say: async () => {},
        call: async (name, input) => {
          if (name === "suggest_replies") chips = (input.chips as string[]).filter((c) => c !== "Run brand research");
          else if (name === "suggest_next_steps") nextSteps = input.steps as string[];
          else return runTool(name, { ...input, brandId: brand.id }, { ctx, surface: "web" });
        },
      });
    }
    const brief = await getBrandBrief(ctx, brand.id);
    expect(brief.fields.oneLiner).toMatch(/scalp oil/);
    expect(brief.fields.channels).toEqual(["Shopify store", "Instagram"]);
    expect(brief.fields.nameDirections).toEqual(["Rootwell", "Halo", "Crown Oil"]);
    expect(brief.pending).toEqual([]);
    expect(nextSteps).toContain("market_snapshot");
  });

  it("saves customer answers during the interview and quotes customer_research only on explicit requests", async () => {
    const brand = await createBrand(ctx, { name: "Demo Customer" });
    await runTool("update_brand_brief", { brandId: brand.id, fields: { oneLiner: "Scalp oil" }, asking: ["customer"] }, { ctx, surface: "web" });

    const quoted: unknown[] = [];
    await runDemoTurn({
      ctx,
      brandId: brand.id,
      text: "busy moms, my customers are 30–45",
      say: async () => {},
      call: async (name, input) => {
        if (name === "quote_job") quoted.push(input);
        return runTool(name, { ...input, brandId: brand.id }, { ctx, surface: "web" });
      },
    });
    expect(quoted).toEqual([]);
    expect((await getBrandBrief(ctx, brand.id)).fields.customer).toBe("busy moms, my customers are 30–45");

    await runDemoTurn({
      ctx,
      brandId: brand.id,
      text: "research my customers",
      say: async () => {},
      call: async (name, input) => {
        if (name === "quote_job") quoted.push(input);
        return runTool(name, { ...input, brandId: brand.id }, { ctx, surface: "web" });
      },
    });
    expect(quoted).toEqual([{ type: "customer_research" }]);
  });

  it("quotes positioning on explicit requests but not on a bare mention", async () => {
    const brand = await createBrand(ctx, { name: "Demo Positioning" });
    const quotedFor = async (text: string) => {
      const quoted: unknown[] = [];
      await runDemoTurn({
        ctx,
        brandId: brand.id,
        text,
        say: async () => {},
        call: async (name, input) => {
          if (name === "quote_job") quoted.push(input.type);
        },
      });
      return quoted;
    };
    expect(await quotedFor("Run positioning")).toEqual(["positioning"]);
    expect(await quotedFor("start a positioning job")).toEqual(["positioning"]);
    expect(await quotedFor("premium positioning")).toEqual([]);
  });

  it("quotes naming on explicit requests but not on bare mentions in interview answers", async () => {
    const brand = await createBrand(ctx, { name: "Demo Naming" });
    const quotedFor = async (text: string) => {
      const quoted: unknown[] = [];
      await runDemoTurn({
        ctx,
        brandId: brand.id,
        text,
        say: async () => {},
        call: async (name, input) => {
          if (name === "quote_job") quoted.push(input.type);
        },
      });
      return quoted;
    };
    expect(await quotedFor("Check brand names")).toEqual(["naming"]);
    expect(await quotedFor("run naming job")).toEqual(["naming"]);
    expect(await quotedFor("No name ideas yet")).toEqual([]);
    expect(await quotedFor("My brand name is Halo")).toEqual([]);
  });
});
