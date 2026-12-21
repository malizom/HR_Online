// Pure checks for the build-pack safeguards: money as whole cents (U10) and upload file signatures (U8).
import { describe, expect, it } from "vitest";
import { formatRand, fromCents, toCents } from "@/lib/money";
import { matchesSignature, putDocument } from "@/lib/storage";

describe("money (U10)", () => {
  it("parses rands and cents exactly", () => {
    expect(toCents("412.80")).toBe(41280);
    expect(toCents(412.8)).toBe(41280);
    expect(toCents("1 250,5")).toBe(125050);
    expect(toCents("R 99")).toBe(9900);
    expect(toCents("0.07")).toBe(7);
    expect(toCents("19.99")).toBe(1999);   // 19.99 * 100 is 1998.9999999999998 in floating point
    expect(toCents("1000000.10")).toBe(100000010);
  });
  it("rejects more than two decimals, negatives and text", () => {
    for (const bad of ["1.234", "-5", "abc", "1e3", "1.2.3", "", null, undefined]) expect(toCents(bad)).toBeNull();
  });
  it("adds up without drift and formats", () => {
    const total = [toCents("0.10")!, toCents("0.20")!].reduce((a, b) => a + b, 0);
    expect(total).toBe(30);
    expect(fromCents(total)).toBe(0.3);
    expect(formatRand(125050)).toBe("R 1 250.50");
    expect(formatRand(7)).toBe("R 0.07");
  });
});

describe("upload signatures (U8)", () => {
  const pdf = Buffer.from("%PDF-1.7\n...");
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
  it("accepts files whose content matches the declared type", () => {
    expect(matchesSignature(pdf, "application/pdf")).toBe(true);
    expect(matchesSignature(png, "image/png")).toBe(true);
    expect(matchesSignature(jpg, "image/jpeg")).toBe(true);
  });
  it("rejects a file that only claims to be a PDF", async () => {
    expect(matchesSignature(Buffer.from("MZ\x90 not a pdf"), "application/pdf")).toBe(false);
    expect(matchesSignature(png, "application/pdf")).toBe(false);
    expect(matchesSignature(Buffer.alloc(0), "image/png")).toBe(false);
    const fake = new File([Buffer.from("<script>alert(1)</script>")], "cv.pdf", { type: "application/pdf" });
    await expect(putDocument("00000000-0000-0000-0000-000000000000", "00000000-0000-0000-0000-000000000001", fake)).rejects.toThrow(/not a real PDF/);
  });
});
