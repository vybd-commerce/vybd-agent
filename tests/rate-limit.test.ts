import { afterAll, describe, expect, it, vi } from "vitest";
import { sql } from "@/db";
import { rateLimit, trustedClientIp } from "@/lib/rate-limit";

afterAll(async () => {
  vi.useRealTimers();
  await sql.end();
});

describe("rate limit", () => {
  it("trips after the limit and resets in the next window", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:05Z"));
    const key = `test:${Math.random()}`;
    for (let i = 0; i < 3; i++) expect((await rateLimit(key, 3, 60)).ok).toBe(true);
    const blocked = await rateLimit(key, 3, 60);
    expect(blocked.ok).toBe(false);
    expect(blocked.retryAfter).toBe(55);

    vi.setSystemTime(new Date("2026-01-01T00:01:01Z"));
    expect((await rateLimit(key, 3, 60)).ok).toBe(true);
  });
});

describe("trustedClientIp", () => {
  it("takes the last proxy-appended hop from x-forwarded-for", () => {
    const h = new Headers({ "x-forwarded-for": "1.2.3.4, 198.51.100.9" });
    expect(trustedClientIp(h)).toBe("198.51.100.9");
  });

  it("falls back to x-real-ip and returns null when missing", () => {
    expect(trustedClientIp(new Headers({ "x-real-ip": "203.0.113.7" }))).toBe("203.0.113.7");
    expect(trustedClientIp(new Headers())).toBeNull();
  });
});
