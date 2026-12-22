// Q1: Excel export. The file must open in a spreadsheet program, keep text as text and never carry a formula.
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { crc32, parseCsv, xlsx } from "@/lib/xlsx";
import { csvCell } from "@/lib/csv";

const dir = mkdtempSync(path.join(tmpdir(), "xlsx-"));
const write = (name: string, bytes: Uint8Array) => { const f = path.join(dir, name); writeFileSync(f, bytes); return f; };
const part = (file: string, name: string) => execFileSync("unzip", ["-p", file, name], { encoding: "utf8" });

describe("xlsx", () => {
  it("is a valid ZIP whose checksums verify, with the parts a workbook needs", () => {
    const f = write("a.xlsx", xlsx("Balances", [["Person", "Annual"], ["Ivan Phahle", 12.5]]));
    expect(execFileSync("unzip", ["-t", f], { encoding: "utf8" })).toMatch(/No errors detected/);
    const names = execFileSync("unzip", ["-Z1", f], { encoding: "utf8" }).trim().split("\n");
    expect(names).toEqual(["[Content_Types].xml", "_rels/.rels", "xl/workbook.xml", "xl/_rels/workbook.xml.rels", "xl/styles.xml", "xl/worksheets/sheet1.xml"]);
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
  });
  it("writes numbers as numbers and keeps codes, leading zeros and long ids as text", () => {
    const f = write("b.xlsx", xlsx("Sheet", [["emp", "days", "code", "id", "neg"], ["MVR0001", "12.50", "007", "8805120123087123", "-3"]]));
    const sheet = part(f, "xl/worksheets/sheet1.xml");
    expect(sheet).toContain('<c r="B2"><v>12.5</v></c>');
    expect(sheet).toContain('<c r="E2"><v>-3</v></c>');
    for (const text of ["MVR0001", "007", "8805120123087123"]) expect(sheet).toContain(`<t xml:space="preserve">${text}</t>`);
    expect(sheet).toContain('<c r="A1" s="1" t="inlineStr">');          // header row is styled text
    expect(sheet).toContain('<autoFilter ref="A1:E2"/>');
  });
  it("never writes a formula, and escapes what would break the file", () => {
    const f = write("c.xlsx", xlsx("A/B: <x>", [["name"], ['=HYPERLINK("http://x","click")'], ["Smith & Sons <Pty>"], ["bell\u0007"]]));
    const sheet = part(f, "xl/worksheets/sheet1.xml");
    expect(sheet).not.toContain("<f>");
    expect(sheet).toContain("=HYPERLINK(&quot;http://x&quot;,&quot;click&quot;)");
    expect(sheet).toContain("Smith &amp; Sons &lt;Pty&gt;");
    expect(sheet).toContain("<t xml:space=\"preserve\">bell</t>");
    expect(part(f, "xl/workbook.xml")).toContain('name="A B  &lt;x&gt;"');
  });
  it("reads the portal's CSV exports back, including quoted cells and the formula guard", () => {
    const csv = ["employee_no,name,note", [csvCell("E1"), csvCell('Adams, "Rob"'), csvCell("=SUM(A1)")].join(","), [csvCell("E2"), csvCell("line one\nline two"), csvCell("-5")].join(",")].join("\n") + "\n";
    expect(parseCsv(csv)).toEqual([["employee_no", "name", "note"], ["E1", 'Adams, "Rob"', "=SUM(A1)"], ["E2", "line one\nline two", "-5"]]);
    expect(parseCsv("a,b\r\n1,\r\n")).toEqual([["a", "b"], ["1", ""]]);
  });
});
