/**
 * Q1: Excel (.xlsx) export without a spreadsheet library. An .xlsx file is a ZIP of a few small XML parts; this
 * writes them uncompressed, which every spreadsheet program opens. No I/O and no Node APIs, so it runs in the browser
 * (report downloads) and in tests alike.
 *
 * Cells are written as plain text or numbers, never as formulas, so a value such as "=HYPERLINK(...)" typed into a
 * name field is shown, not run.
 */
export type Cell = string | number | null | undefined;

const enc = new TextEncoder();
const xml = (s: string) => s.replace(/[<>&"]/g, c => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]!))
  // Characters XML 1.0 does not allow would make the whole file unreadable.
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "");

const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A ZIP archive with stored (uncompressed) entries. */
function zip(files: { name: string; data: Uint8Array }[]): Uint8Array {
  const parts: Uint8Array[] = [], central: Uint8Array[] = [];
  let offset = 0;
  const header = (sig: number, size: number) => { const b = new Uint8Array(size), v = new DataView(b.buffer); v.setUint32(0, sig, true); return { b, v }; };
  for (const f of files) {
    const name = enc.encode(f.name), crc = crc32(f.data);
    const local = header(0x04034b50, 30 + name.length);
    local.v.setUint16(4, 20, true); local.v.setUint16(6, 0x0800, true);                   // version, UTF-8 names
    local.v.setUint16(10, 0, true); local.v.setUint16(12, 0x21, true);                    // time, date (1 Jan 1980: files carry no clock)
    local.v.setUint32(14, crc, true); local.v.setUint32(18, f.data.length, true); local.v.setUint32(22, f.data.length, true);
    local.v.setUint16(26, name.length, true); local.b.set(name, 30);
    const cen = header(0x02014b50, 46 + name.length);
    cen.v.setUint16(4, 20, true); cen.v.setUint16(6, 20, true); cen.v.setUint16(8, 0x0800, true); cen.v.setUint16(14, 0x21, true);
    cen.v.setUint32(16, crc, true); cen.v.setUint32(20, f.data.length, true); cen.v.setUint32(24, f.data.length, true);
    cen.v.setUint16(28, name.length, true); cen.v.setUint32(42, offset, true); cen.b.set(name, 46);
    parts.push(local.b, f.data); central.push(cen.b);
    offset += local.b.length + f.data.length;
  }
  const centralSize = central.reduce((n, b) => n + b.length, 0);
  const end = header(0x06054b50, 22);
  end.v.setUint16(8, files.length, true); end.v.setUint16(10, files.length, true); end.v.setUint32(12, centralSize, true); end.v.setUint32(16, offset, true);
  const all = [...parts, ...central, end.b], out = new Uint8Array(all.reduce((n, b) => n + b.length, 0));
  let at = 0; for (const b of all) { out.set(b, at); at += b.length; }
  return out;
}

const colName = (i: number) => { let s = ""; for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };
/** A number only when it reads as one and loses nothing as one: "007", "MVR0001" and 16-digit ids stay text. */
const asNumber = (v: Cell): number | null => {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string" || !/^-?(0|[1-9]\d{0,14})(\.\d+)?$/.test(v)) return null;
  return Number(v);
};

/** One worksheet. The first row is the header: bold, frozen, with a filter. */
export function xlsx(sheetName: string, rows: Cell[][]): Uint8Array {
  const width = Math.max(1, ...rows.map(r => r.length));
  const cols = Array.from({ length: width }, (_, c) => Math.min(60, Math.max(8, ...rows.map(r => String(r[c] ?? "").length + 2))));
  const body = rows.map((r, i) => `<row r="${i + 1}">${r.map((v, c) => {
    const ref = `${colName(c)}${i + 1}`, style = i === 0 ? ' s="1"' : "";
    if (v === null || v === undefined || v === "") return "";
    const n = i === 0 ? null : asNumber(v);
    return n !== null ? `<c r="${ref}"${style}><v>${n}</v></c>` : `<c r="${ref}"${style} t="inlineStr"><is><t xml:space="preserve">${xml(String(v))}</t></is></c>`;
  }).join("")}</row>`).join("");
  const last = `${colName(width - 1)}${Math.max(1, rows.length)}`;
  const name = xml(sheetName.replace(/[\\/?*[\]:]/g, " ").slice(0, 31) || "Sheet1");
  const part = (s: string) => enc.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${s}`);
  return zip([
    { name: "[Content_Types].xml", data: part(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`) },
    { name: "_rels/.rels", data: part(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`) },
    { name: "xl/workbook.xml", data: part(`<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${name}" sheetId="1" r:id="rId1"/></sheets></workbook>`) },
    { name: "xl/_rels/workbook.xml.rels", data: part(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`) },
    { name: "xl/styles.xml", data: part(`<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs></styleSheet>`) },
    { name: "xl/worksheets/sheet1.xml", data: part(`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${cols.map((w, c) => `<col min="${c + 1}" max="${c + 1}" width="${w}" customWidth="1"/>`).join("")}</cols><sheetData>${body}</sheetData>${rows.length > 1 ? `<autoFilter ref="A1:${last}"/>` : ""}</worksheet>`) },
  ]);
}

/** Reads the portal's own CSV exports back into rows (quoted cells, doubled quotes, line breaks inside quotes). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.length > 1 || row[0] !== "") rows.push(row);
  // csvCell() guards formulas with a leading apostrophe; a spreadsheet cell written as text does not need it.
  return rows.map(r => r.map(c => (/^'[=+\-@\t\r]/.test(c) ? c.slice(1) : c)));
}
