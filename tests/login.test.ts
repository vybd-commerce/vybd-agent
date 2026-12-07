import { describe, expect, it } from "vitest";
import { sanitizeNext } from "@/app/login/safe-next";

describe("sanitizeNext redirect validation", () => {
  it("allows valid relative paths", () => {
    expect(sanitizeNext("/")).toBe("/");
    expect(sanitizeNext("/dashboard")).toBe("/dashboard");
    expect(sanitizeNext("/brand/rootwell?tab=brief")).toBe("/brand/rootwell?tab=brief");
  });

  it("rejects protocol-relative URLs starting with //", () => {
    expect(sanitizeNext("//evil.com")).toBe("/");
    expect(sanitizeNext("//evil.com/phish")).toBe("/");
    expect(sanitizeNext("///triple-slash")).toBe("/");
  });

  it("rejects URLs containing backslashes", () => {
    expect(sanitizeNext("/\\evil.com")).toBe("/");
    expect(sanitizeNext("/path\\with\\backslash")).toBe("/");
    expect(sanitizeNext("\\evil.com")).toBe("/");
  });

  it("rejects URLs containing ASCII control characters", () => {
    expect(sanitizeNext("/\t/evil.com")).toBe("/");
    expect(sanitizeNext("/\r/evil.com")).toBe("/");
    expect(sanitizeNext("/\n/evil.com")).toBe("/");
    expect(sanitizeNext("/dashboard\x00")).toBe("/");
    expect(sanitizeNext("/dashboard\x7f")).toBe("/");
  });

  it("rejects absolute URLs with protocol or domain", () => {
    expect(sanitizeNext("https://evil.com")).toBe("/");
    expect(sanitizeNext("http://evil.com/login")).toBe("/");
    expect(sanitizeNext("javascript:alert(1)")).toBe("/");
    expect(sanitizeNext("evil.com")).toBe("/");
  });

  it("rejects non-string inputs", () => {
    expect(sanitizeNext(null)).toBe("/");
    expect(sanitizeNext(undefined)).toBe("/");
    expect(sanitizeNext(123)).toBe("/");
    expect(sanitizeNext({})).toBe("/");
    expect(sanitizeNext([])).toBe("/");
  });
});
