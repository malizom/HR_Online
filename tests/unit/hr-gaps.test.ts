// Build-pack additions against a real database (scope register section 10): U2–U7, U9.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { closeDb, platformDb, schema, withFirm } from "@/lib/db";
import { ownerDb, provisionFirm } from "@/db/seed/provision";
import type { Ctx } from "@/modules/identity/actor";
import * as hr from "@/modules/hr";
import { acknowledge, reactivatePerson } from "@/modules/admin";
import { getInstance } from "@/modules/workflow/engine";

let firmId = "";
const ids: Record<string, string> = {};
async function ctxFor(who: string): Promise<Ctx> {
  const [firm] = await platformDb.select().from(schema.firms).where(eq(schema.firms.id, firmId));
  const person = await withFirm(firmId, async tx => (await tx.select().from(schema.people).where(eq(schema.people.id, ids[who])))[0]);
  return { firm, person, actor: { firmId, personId: person.id, kind: "person" }, isManager: who === "director" };
}
const stateOf = (type: string, id: string) => withFirm(firmId, async tx => (await getInstance(tx, type, id))!.state);
async function makeDoc(who: string, category: string) {
  return withFirm(firmId, async tx => {
    const [cat] = await tx.select().from(schema.documentCategories).where(eq(schema.documentCategories.code, category));
    const [d] = await tx.insert(schema.documents).values({ firmId, personId: ids[who], categoryId: cat.id, fileName: "file.pdf", mime: "application/pdf", sizeBytes: 10,
      blobPath: `${ids[who]}/${crypto.randomUUID()}.pdf`, sha256: "0".repeat(64), createdBy: ids[who] }).returning();
    return d.id;
  });
}

beforeAll(async () => {
  const { db, end } = ownerDb();
  const r = await provisionFirm(db, {
    slug: `gap-${crypto.randomBytes(4).toString("hex")}`, legalName: "Gap Test", displayName: "Gap Test", hosts: [`gap-${crypto.randomUUID()}.test`],
    admin: { firstName: "Hr", lastName: "Admin", email: `hr-${crypto.randomUUID()}@gap.test` },
  });
  firmId = r.firm.id; ids.admin = r.adminId;
  await db.transaction(async tx => {
    await tx.execute(sql`select set_config('app.firm_id', ${firmId}, true)`);
    const mk = async (first: string, reportsToId: string | null, extra: Record<string, unknown> = {}) => (await tx.insert(schema.people).values({
      firmId, firstName: first, lastName: "T", workEmail: `${first}-${crypto.randomUUID()}@gap.test`, reportsToId,
      startDate: "2024-02-01", onboardingStatus: "complete", employmentStatus: "active", ...extra,
    }).returning())[0].id;
    ids.director = await mk("Director", null, { role: "manager" });
    ids.admin2 = await mk("Second", ids.director, { role: "admin" });
    ids.staff = await mk("Staff", ids.director);
    ids.other = await mk("Other", ids.director);
    await tx.update(schema.people).set({ reportsToId: ids.director }).where(eq(schema.people.id, ids.admin));
  });
  await end();
});
afterAll(() => closeDb());

describe("payroll inputs (U4)", () => {
  let id = "";
  it("HR enters one; it goes to the person HR reports to, with the amount held exactly", async () => {
    await expect(hr.createPayrollInput(await ctxFor("staff"), { personId: ids.other, kind: "allowance", effectiveDate: "2026-11-01", amount: "100" })).rejects.toThrow(/Not allowed/);
    await expect(hr.createPayrollInput(await ctxFor("admin"), { personId: ids.staff, kind: "allowance", effectiveDate: "2026-11-01", amount: "19.999" })).rejects.toThrow(/rands and cents/);
    const pi = await hr.createPayrollInput(await ctxFor("admin"), { personId: ids.staff, kind: "allowance", effectiveDate: "2026-11-01", amount: "19.99", reference: "Travel" });
    id = pi.id;
    expect(pi.amount).toBe(19.99);
    expect(await stateOf("payroll_input", id)).toBe("pending_approval");
  });
  it("cannot be approved by the person who entered it, nor by another HR administrator who is not the approver", async () => {
    await expect(hr.decidePayrollInput(await ctxFor("admin"), id, "approve")).rejects.toThrow();
    await expect(hr.decidePayrollInput(await ctxFor("admin2"), id, "approve")).rejects.toThrow();
    expect(await stateOf("payroll_input", id)).toBe("pending_approval");
  });
  it("is hidden from staff, visible to the approver, and reaches the payroll change report only once approved", async () => {
    expect(await withFirm(firmId, async tx => hr.listPayrollInputs(tx, await ctxFor("staff")))).toHaveLength(0);
    expect(await withFirm(firmId, async tx => hr.listPayrollInputs(tx, await ctxFor("director")))).toHaveLength(1);
    const before = await hr.payrollChanges(await ctxFor("admin"), { from: "2026-11-01", to: "2026-11-30" });
    expect(before.lines.some(l => l.change === "Allowance")).toBe(false);
    await hr.decidePayrollInput(await ctxFor("director"), id, "approve");
    const after = await hr.payrollChanges(await ctxFor("admin"), { from: "2026-11-01", to: "2026-11-30" });
    expect(after.lines.find(l => l.change === "Allowance")?.quantity).toBe("R 19.99");
  });
  it("refuses an input whose approver would be its own subject", async () => {
    await expect(hr.createPayrollInput(await ctxFor("admin"), { personId: ids.director, kind: "bonus", effectiveDate: "2026-11-01", amount: "500" })).rejects.toThrow(/another HR administrator/);
  });
});

describe("expense receipts (U9) and amounts (U10)", () => {
  it("rejects a malformed amount and locks the receipt once the claim is decided", async () => {
    await expect(hr.createRequest(await ctxFor("staff"), { kind: "expense", amount: "12.345", dateFrom: "2026-11-02", details: {} })).rejects.toThrow(/rands and cents/);
    const req = await hr.createRequest(await ctxFor("staff"), { kind: "expense", amount: "412.80", dateFrom: "2026-11-02", details: {} });
    expect(req.amount).toBe(412.8);
    await hr.attachReceipt(await ctxFor("staff"), req.id, await makeDoc("staff", "RECEIPT"));
    await hr.decideRequest(await ctxFor("director"), req.id, "approve");
    await expect(hr.attachReceipt(await ctxFor("staff"), req.id, await makeDoc("staff", "RECEIPT"))).rejects.toThrow(/already been decided/);
  });
});

describe("an expense claim needs a receipt before it can be approved", () => {
  it("approval is refused and not offered until the claimant attaches their own receipt; declining stays possible", async () => {
    const req = await hr.createRequest(await ctxFor("staff"), { kind: "expense", amount: "150.00", dateFrom: "2026-11-02", details: {} });
    const seen = async () => (await withFirm(firmId, async tx => hr.listRequests(tx, await ctxFor("director")))).find(r => r.id === req.id)!;
    expect((await seen()).needsReceipt).toBe(true);
    expect((await seen()).actions).not.toContain("approve");
    expect((await seen()).actions).toContain("decline");
    await expect(hr.decideRequest(await ctxFor("director"), req.id, "approve")).rejects.toThrow(/no receipt yet/);
    // Somebody else's document cannot be passed off as the receipt (it would open that document to the approver).
    await expect(hr.attachReceipt(await ctxFor("staff"), req.id, await makeDoc("other", "RECEIPT"))).rejects.toThrow(/Receipt not found/);
    await hr.attachReceipt(await ctxFor("staff"), req.id, await makeDoc("staff", "RECEIPT"));
    expect((await seen()).needsReceipt).toBe(false);
    expect((await seen()).actions).toContain("approve");
    await hr.decideRequest(await ctxFor("director"), req.id, "approve");
    // Other request kinds are not affected.
    const ot = await hr.createRequest(await ctxFor("staff"), { kind: "overtime", hours: 2, dateFrom: "2026-11-02", details: {} });
    await hr.decideRequest(await ctxFor("director"), ot.id, "approve");
  });
  it("a claim with no receipt can still be declined", async () => {
    const req = await hr.createRequest(await ctxFor("staff"), { kind: "expense", amount: "20.00", dateFrom: "2026-11-02", details: {} });
    await hr.decideRequest(await ctxFor("director"), req.id, "decline", "No receipt");
  });
});

describe("expense receipts are visible to the approver (K1)", () => {
  it("the assigned approver can open the claim's receipt but no other document of the claimant; colleagues cannot", async () => {
    const receipt = await makeDoc("staff", "RECEIPT");
    const idDoc = await makeDoc("staff", "ID");
    const req = await hr.createRequest(await ctxFor("staff"), { kind: "expense", amount: "80.00", dateFrom: "2026-11-02", details: {} });
    await hr.attachReceipt(await ctxFor("staff"), req.id, receipt);
    const { downloadDocument } = await import("@/modules/documents");
    const allowed = (who: string, doc: string) => withFirm(firmId, async tx => (await tx.select().from(schema.documents).where(eq(schema.documents.id, doc))).length)
      .then(async () => downloadDocument(await ctxFor(who), doc).then(() => true, e => /Not allowed/.test(String(e.message)) ? false : true));
    expect(await allowed("director", receipt)).toBe(true);    // the approver (file bytes are absent in this fixture; access is what is tested)
    expect(await allowed("director", idDoc)).toBe(false);
    expect(await allowed("other", receipt)).toBe(false);
    const seen = await withFirm(firmId, async tx => hr.listRequests(tx, await ctxFor("director")));
    expect(seen.find(r => r.id === req.id)?.receiptId).toBe(receipt);
  });
});

describe("training close-out (U3)", () => {
  it("the owner completes an approved request with a certificate, which creates an unverified course record", async () => {
    const req = await hr.createRequest(await ctxFor("staff"), { kind: "training", title: "Drafting course", details: { provider: "LSSA" } });
    const cert = await makeDoc("staff", "CERT");
    await expect(hr.completeTraining(await ctxFor("staff"), req.id, { documentId: cert, completedOn: "2026-11-02" })).rejects.toThrow(); // not yet approved
    await hr.decideRequest(await ctxFor("director"), req.id, "approve_manager");
    await hr.decideRequest(await ctxFor("admin"), req.id, "approve");
    await expect(hr.completeTraining(await ctxFor("other"), req.id, { documentId: cert, completedOn: "2026-11-02" })).rejects.toThrow(/not found/);
    await hr.completeTraining(await ctxFor("staff"), req.id, { documentId: cert, completedOn: "2026-11-02", hours: 6 });
    expect(await stateOf("hr_request", req.id)).toBe("completed");
    const creds = await withFirm(firmId, tx => tx.select().from(schema.credentials).where(eq(schema.credentials.personId, ids.staff)));
    expect(creds).toHaveLength(1);
    expect(creds[0]).toMatchObject({ kind: "course", title: "Drafting course", provider: "LSSA", verifiedAt: null, documentId: cert });
  });
});

describe("record correction request (U6)", () => {
  it("goes to HR as a service request", async () => {
    const req = await hr.createRequest(await ctxFor("staff"), { kind: "record_update", details: { subject: "Start date", message: "Should be 15 January" } });
    expect(await stateOf("hr_request", req.id)).toBe("open");
    await hr.decideRequest(await ctxFor("admin"), req.id, "complete", undefined, "Corrected.");
    expect(await stateOf("hr_request", req.id)).toBe("completed");
  });
});

describe("HR cases (U5)", () => {
  it("reassigning removes the previous officer's access; officers must be HR administrators", async () => {
    const { id } = await hr.caseCommand(await ctxFor("admin"), { op: "open", personId: ids.staff, kind: "support", summary: "Support plan" }) as { id: string };
    expect(await hr.listCases(await ctxFor("admin2"))).toHaveLength(0);
    await expect(hr.caseCommand(await ctxFor("admin"), { op: "reassign", id, officerIds: [ids.other] })).rejects.toThrow(/HR administrators/);
    await expect(hr.caseCommand(await ctxFor("admin"), { op: "reassign", id, officerIds: [] })).rejects.toThrow(/at least one/);
    await hr.caseCommand(await ctxFor("admin"), { op: "review", id, nextReviewDate: "2026-12-01" });
    await hr.caseCommand(await ctxFor("admin"), { op: "reassign", id, officerIds: [ids.admin2] });
    expect(await hr.listCases(await ctxFor("admin"))).toHaveLength(0);
    const seen = await hr.listCases(await ctxFor("admin2"));
    expect(seen).toHaveLength(1);
    expect(seen[0].nextReviewDate).toBe("2026-12-01");
    await expect(hr.caseCommand(await ctxFor("admin"), { op: "note", id, text: "x" })).rejects.toThrow(/not found/);
  });
});

describe("agreements issued for acknowledgement (U2)", () => {
  it("only the person it is issued to can acknowledge; a re-issue supersedes the earlier version", async () => {
    await expect(hr.issueAgreement(await ctxFor("staff"), { personId: ids.other, category: "nda", title: "Clients", body: "Keep it confidential." })).rejects.toThrow(/Not allowed/);
    const v1 = await hr.issueAgreement(await ctxFor("admin"), { personId: ids.staff, category: "nda", title: "Clients", body: "Keep it confidential.", dueDate: "2026-12-01" });
    await expect(acknowledge(await ctxFor("other"), v1.id, {})).rejects.toThrow(/not found/);
    const v2 = await hr.issueAgreement(await ctxFor("admin"), { personId: ids.staff, category: "nda", title: "Clients", body: "Keep it confidential, always." });
    expect(v2.version).toBe(2);
    await expect(acknowledge(await ctxFor("staff"), v1.id, {})).rejects.toThrow(/not found/); // superseded
    await acknowledge(await ctxFor("staff"), v2.id, {});
    const list = await withFirm(firmId, async tx => hr.listAgreements(tx, await ctxFor("staff"), ids.staff));
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ title: "Confidentiality undertaking: Clients", version: 2 });
    expect(list[0].acknowledgedAt).not.toBeNull();
  });
});

describe("attendance (U1) and reactivation (U7)", () => {
  it("HR records and corrects a day; staff cannot; future dates are refused", async () => {
    await expect(hr.recordAttendance(await ctxFor("staff"), { personId: ids.other, date: "2026-11-02", status: "absent" })).rejects.toThrow(/Not allowed/);
    await expect(hr.recordAttendance(await ctxFor("admin"), { personId: ids.other, date: "2099-01-01", status: "office" })).rejects.toThrow(/today or earlier/);
    await hr.recordAttendance(await ctxFor("admin"), { personId: ids.other, date: "2026-11-02", status: "absent" });
    await hr.recordAttendance(await ctxFor("admin"), { personId: ids.other, date: "2026-11-02", status: "court" });
    const rows = await withFirm(firmId, tx => tx.select().from(schema.attendanceRecords).where(eq(schema.attendanceRecords.personId, ids.other)));
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("court");
  });
  it("reactivating clears the deactivation and writes the history", async () => {
    await expect(reactivatePerson(await ctxFor("admin"), ids.other)).rejects.toThrow(/already active/);
    const { db, end } = ownerDb();
    await db.transaction(async tx => { await tx.execute(sql`select set_config('app.firm_id', ${firmId}, true)`);
      await tx.update(schema.people).set({ deactivatedAt: new Date(), employmentStatus: "offboarded", lastWorkingDay: "2026-10-30" }).where(eq(schema.people.id, ids.other)); });
    await end();
    await expect(reactivatePerson(await ctxFor("staff"), ids.other)).rejects.toThrow(/Not allowed/);
    await reactivatePerson(await ctxFor("admin"), ids.other);
    const [p] = await withFirm(firmId, tx => tx.select().from(schema.people).where(eq(schema.people.id, ids.other)));
    expect(p).toMatchObject({ deactivatedAt: null, employmentStatus: "active", lastWorkingDay: null });
    const ev = await withFirm(firmId, tx => tx.select().from(schema.employmentEvents).where(eq(schema.employmentEvents.personId, ids.other)));
    expect(ev.map(e => e.kind)).toContain("reactivation");
  });
});

describe("full sensitive numbers need a recent sign-in (P10)", () => {
  it("masked details are always available; revealing them is refused once the sign-in is older than 15 minutes or unknown", async () => {
    const { ReauthRequired } = await import("@/modules/identity/recent-auth");
    await hr.updateSensitive(await ctxFor("admin"), ids.staff, { bankName: "Test Bank", bankAccount: "1234567890" });
    const base = await ctxFor("staff");
    const masked = await hr.profile(base, ids.staff);
    expect(masked.revealed).toBe(false);
    expect(masked.sensitive?.bankAccount).not.toBe("1234567890");
    await expect(hr.profile(base, ids.staff, { reveal: true })).rejects.toBeInstanceOf(ReauthRequired);                                          // unknown
    await expect(hr.profile({ ...base, authAt: Date.now() - 16 * 60_000 }, ids.staff, { reveal: true })).rejects.toThrow(/sign in again/);      // too old
    const shown = await hr.profile({ ...base, authAt: Date.now() - 14 * 60_000 }, ids.staff, { reveal: true });
    expect(shown.sensitive?.bankAccount).toBe("1234567890");
    // HR is held to the same rule when opening someone else's numbers; a colleague is never asked to sign in again because they may not see them at all.
    await expect(hr.profile(await ctxFor("admin"), ids.staff, { reveal: true })).rejects.toBeInstanceOf(ReauthRequired);
  });
});

describe("download my information covers everything held about the person (POPIA access)", () => {
  it("includes requests, credentials, reviews, cases and letters; masks numbers unless signed in recently; leaves out HR's notes and other people", async () => {
    const { myInformation } = await import("@/modules/admin");
    await hr.addCredential(await ctxFor("admin"), { personId: ids.staff, kind: "course", title: "Export test course" });
    await withFirm(firmId, tx => tx.insert(schema.hrCases).values({ firmId, caseNo: "C-EXPORT", personId: ids.staff, kind: "grievance", summary: "Summary held by HR", officerIds: [ids.admin],
      notes: [{ at: "2026-11-01", by: "HR", text: "PRIVATE WORKING NOTE" }] as never }));
    const base = await ctxFor("staff");
    const old = await myInformation(base);
    expect(Object.keys(old)).toEqual(expect.arrayContaining(["person", "identityTaxAndBanking", "nextOfKinAndMedicalAid", "documents", "leaveRequests", "leaveLedger", "requestsAndClaims",
      "credentials", "reviews", "hrCases", "letters", "equipment", "attendance", "employmentHistory", "leaving", "payrollChanges"]));
    expect(old.about).toMatch(/masked because you signed in more than 15 minutes ago/);
    expect((old.identityTaxAndBanking as Record<string, string>).bankAccount).not.toBe("1234567890");
    const fresh = await myInformation({ ...base, authAt: Date.now() });
    expect((fresh.identityTaxAndBanking as Record<string, string>).bankAccount).toBe("1234567890");
    expect(fresh.about).not.toMatch(/masked/);
    expect(fresh.requestsAndClaims.some(r => r.kind === "expense" && r.status)).toBe(true);
    expect(fresh.credentials.map(c => c.title)).toContain("Export test course");
    expect(fresh.hrCases).toContainEqual(expect.objectContaining({ caseNo: "C-EXPORT", kind: "grievance" }));
    const text = JSON.stringify(fresh);
    expect(text).not.toMatch(/PRIVATE WORKING NOTE|Summary held by HR/);
    // Nobody else's records: a colleague appears nowhere (the person's own manager is named as who they report to).
    const other = await withFirm(firmId, async tx => (await tx.select().from(schema.people).where(eq(schema.people.id, ids.other)))[0]);
    expect(text).not.toContain(other.workEmail);
    expect(text).not.toContain(other.id);
  });
});
