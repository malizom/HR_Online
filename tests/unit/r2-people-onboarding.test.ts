// R2 build: next of kin and medical aid (D9), rights statement (A9), pre-start (A11), global search (R4).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { closeDb, platformDb, schema, withFirm } from "@/lib/db";
import { ownerDb, provisionFirm, seedNationalHolidays } from "@/db/seed/provision";
import type { Ctx } from "@/modules/identity/actor";
import * as hr from "@/modules/hr";
import { activateStarters, startingSoon } from "@/modules/admin";
import { completeOnboarding } from "@/modules/onboarding";
import { requestLeave } from "@/modules/leave";
import { search } from "@/modules/search";
import { uploadDocument } from "@/modules/documents";

vi.useFakeTimers({ toFake: ["Date"] });
vi.setSystemTime(new Date("2026-11-03T08:00:00+02:00"));

let firmId = "";
const ids: Record<string, string> = {};
async function ctxFor(who: string): Promise<Ctx> {
  const [firm] = await platformDb.select().from(schema.firms).where(eq(schema.firms.id, firmId));
  const person = await withFirm(firmId, async tx => (await tx.select().from(schema.people).where(eq(schema.people.id, ids[who])))[0]);
  return { firm, person, actor: { firmId, personId: person.id, kind: "person" }, isManager: who === "manager" };
}
const pdf = (name: string) => new File([Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n")], name, { type: "application/pdf" });

beforeAll(async () => {
  const { db, end } = ownerDb();
  await seedNationalHolidays(db, [2026, 2027]);
  const r = await provisionFirm(db, {
    slug: `po-${crypto.randomBytes(4).toString("hex")}`, legalName: "PO Test", displayName: "PO Test", hosts: [`po-${crypto.randomUUID()}.test`],
    admin: { firstName: "Hr", lastName: "Admin", email: `hr-${crypto.randomUUID()}@po.test` },
  });
  firmId = r.firm.id; ids.admin = r.adminId;
  await db.transaction(async tx => {
    await tx.execute(sql`select set_config('app.firm_id', ${firmId}, true)`);
    const mk = async (first: string, last: string, reportsToId: string | null, extra: Record<string, unknown> = {}) => (await tx.insert(schema.people).values({
      firmId, firstName: first, lastName: last, workEmail: `${first.toLowerCase()}-${crypto.randomUUID()}@po.test`, reportsToId,
      startDate: "2024-02-01", onboardingStatus: "complete", employmentStatus: "active", ...extra,
    }).returning())[0].id;
    ids.manager = await mk("Mpho", "Manager", null, { role: "manager", jobTitle: "Director" });
    ids.staff = await mk("Zinhle", "Dlamini", ids.manager, { jobTitle: "Associate", employeeNo: "ZX77" });
    ids.colleague = await mk("Kagiso", "Colleague", ids.manager, { jobTitle: "Paralegal" });
    ids.reception = await mk("Rea", "Reception", ids.manager, { role: "viewer" });
    ids.left = await mk("Lerato", "Leaver", ids.manager, { deactivatedAt: new Date(), employmentStatus: "offboarded" });
    ids.starter = await mk("Sipho", "Starter", ids.manager, { onboardingStatus: "in_review", employmentStatus: "pre_start", startDate: "2026-11-16", jobTitle: "Associate" });
    const cats = (await tx.select().from(schema.documentCategories)).filter(c => c.isRequired && c.appliesWhen !== "admitted");
    for (const c of cats) await tx.insert(schema.documents).values({ firmId, personId: ids.starter, categoryId: c.id, fileName: "x.pdf",
      mime: "application/pdf", sizeBytes: 10, blobPath: `${firmId}/x/${crypto.randomUUID()}`, sha256: "0".repeat(64), status: "verified", createdBy: ids.starter });
  });
  await end();
});
afterAll(async () => { await closeDb(); vi.useRealTimers(); });

describe("next of kin and medical aid (D9)", () => {
  const kin = { name: "Thandi Dlamini", relationship: "Sister", phone: "082 555 0101" };
  const aid = { scheme: "Discovery Health", plan: "Classic Saver", memberNo: "123456789", dependants: "One spouse" };
  it("are saved only with consent, encrypted, and shown to the person and HR only", async () => {
    await expect(hr.saveOptionalDetails(await ctxFor("staff"), { nextOfKin: kin })).rejects.toThrow(/consent/);
    await hr.saveOptionalDetails(await ctxFor("staff"), { consent: true, nextOfKin: kin, medicalAid: aid });
    const stored = await withFirm(firmId, async tx => (await tx.select().from(schema.personSensitive).where(eq(schema.personSensitive.personId, ids.staff)))[0]);
    expect(Buffer.from(stored.medicalAidEnc!).toString("utf8")).not.toContain("Discovery");
    expect((await hr.profile(await ctxFor("staff"), ids.staff)).optional).toMatchObject({ nextOfKin: kin, medicalAid: aid });
    expect((await hr.profile(await ctxFor("admin"), ids.staff)).optional!.medicalAid).toMatchObject({ memberNo: "123456789" });
    expect((await hr.profile(await ctxFor("manager"), ids.staff)).optional).toBeNull();
    // HR's view is access-logged; the audit entry records which sections were given, never the values.
    const access = await withFirm(firmId, async tx => (await tx.select().from(schema.accessLog)).filter(a => a.resourceId === ids.staff && a.actorId === ids.admin));
    expect(access.length).toBeGreaterThan(0);
    const events = await withFirm(firmId, async tx => (await tx.select().from(schema.auditEvents)).filter(e => e.action === "person.optional_details"));
    expect(JSON.stringify(events)).not.toMatch(/Discovery|Thandi|123456789/);
  });
  it("removing a section or withdrawing consent deletes the details", async () => {
    await hr.saveOptionalDetails(await ctxFor("staff"), { consent: true, nextOfKin: kin });
    expect((await hr.profile(await ctxFor("staff"), ids.staff)).optional).toMatchObject({ nextOfKin: kin, medicalAid: null });
    await hr.withdrawOptionalDetails(await ctxFor("staff"));
    const o = (await hr.profile(await ctxFor("admin"), ids.staff)).optional!;
    expect([o.consentAt, o.nextOfKin, o.medicalAid]).toEqual([null, null, null]);
  });
});

describe("statement of employee rights (A9)", () => {
  it("HR is reminded until it is published; it is displayed to everyone and asks nobody to acknowledge", async () => {
    const reminder = async (who: string) => withFirm(firmId, async tx => (await hr.reminders(tx, await ctxFor(who))).map(r => r.text).join("\n"));
    expect(await reminder("admin")).toMatch(/summary of employee rights/);
    expect(await reminder("staff")).not.toMatch(/summary of employee rights/);
    const doc = await hr.publishPolicy(await ctxFor("admin"), { title: "Your rights at work (BCEA summary) — English", body: "The summary, as prescribed, or where to read it.", notice: "bcea_rights" });
    expect(doc.noticeCode).toBe("bcea_rights");
    expect(await reminder("admin")).not.toMatch(/summary of employee rights/);
    expect(await reminder("staff")).not.toMatch(/Your rights at work/);
    const lib = await withFirm(firmId, async tx => hr.listPolicies(tx, await ctxFor("staff")));
    expect(lib.find(p => p.id === doc.id)!.notice).toBe("bcea_rights");
    const mails = await withFirm(firmId, async tx => (await tx.select().from(schema.notifications)).filter(n => n.dedupeKey.includes(doc.id)));
    expect(mails.length).toBe(0);
    await expect(hr.publishPolicy(await ctxFor("admin"), { title: "Something else", body: "Text of the thing.", notice: "made_up" })).rejects.toThrow();
    // An ordinary policy still asks for acknowledgement.
    await hr.publishPolicy(await ctxFor("admin"), { title: "Leave policy", body: "The policy text goes here." });
    expect(await reminder("staff")).toMatch(/Leave policy/);
  });
});

describe("pre-start onboarding (A11)", () => {
  it("someone onboarded before their first day stays pre-start, cannot take leave before it, and becomes active on the day", async () => {
    const soon = async () => withFirm(firmId, tx => startingSoon(tx, "2026-11-03"));
    expect((await soon()).map(s => [s.name, s.startDate, s.onboarding])).toEqual([["Sipho Starter", "2026-11-16", "in_review"]]);
    await completeOnboarding(await ctxFor("admin"), ids.starter);
    const p = (await ctxFor("starter")).person;
    expect([p.onboardingStatus, p.employmentStatus]).toEqual(["complete", "pre_start"]);
    await expect(requestLeave(await ctxFor("starter"), { type: "family", start: "2026-11-10", end: "2026-11-10" }, "http://x/")).rejects.toThrow(/before your first day/);
    // The preview gives the same reason, so the person is not told only that their balance is short.
    const { previewLeave } = await import("@/modules/leave");
    expect((await previewLeave(await ctxFor("starter"), { type: "annual", start: "2026-11-11", end: "2026-11-12" })).validation).toMatchObject({ ok: false, error: expect.stringMatching(/before your first day/) });
    // Not in the directory until the first day.
    const { directory } = await import("@/modules/people");
    const listed = async (today: string) => (await withFirm(firmId, tx => directory(tx, today))).some(d => d.id === ids.starter);
    expect([await listed("2026-11-03"), await listed("2027-01-01")]).toEqual([false, true]);
    // Not on the roster for a week before they start; shown as not started earlier in their first week.
    expect((await hr.roster(await ctxFor("reception"), "2026-11-02")).people.map(r => r.id)).not.toContain(ids.starter);
    expect((await activateStarters(firmId, "2026-11-15")).started).toBe(0);
    expect((await activateStarters(firmId, "2026-11-16")).started).toBe(1);
    expect((await ctxFor("starter")).person.employmentStatus).toBe("active");
    expect((await activateStarters(firmId, "2026-11-17")).started).toBe(0);
    expect(await soon()).toEqual([]);
  });
});

describe("global search (R4)", () => {
  it("finds people for everyone, but only what each person may open", async () => {
    const mine = await uploadDocument(await ctxFor("staff"), pdf("dlamini-degree.pdf"), "Qualifications");
    const q = await hr.createRequest(await ctxFor("staff"), { kind: "hr_query", title: "Dlamini payslip query", details: { message: "Private" } });
    const run = async (who: string, text: string) => search(await ctxFor(who), text);
    // Staff: colleagues by name or title; their own document and request.
    const s = await run("staff", "dlamini");
    expect(s.people.map(p => p.title)).toEqual(["Zinhle Dlamini"]);
    expect(s.documents.map(d => d.id)).toEqual([mine.id]);
    expect(s.requests.map(r => r.id)).toEqual([q.id]);
    expect((await run("staff", "paralegal")).people.map(p => p.title)).toEqual(["Kagiso Colleague"]);
    // A colleague finds the person, not their document or their request to HR.
    const c = await run("colleague", "dlamini");
    expect([c.people.length, c.documents.length, c.requests.length]).toEqual([1, 0, 0]);
    // Their manager does not see an HR query either.
    expect((await run("manager", "dlamini")).requests).toEqual([]);
    // HR finds all three, and can search by employee number and for people who have left.
    const a = await run("admin", "dlamini");
    expect([a.people.length, a.documents.length, a.requests.length]).toEqual([1, 1, 1]);
    // (The number has letters no random email address can contain: search also matches work email.)
    expect((await run("admin", "ZX77")).people.map(p => p.title)).toEqual(["Zinhle Dlamini"]);
    expect((await run("staff", "ZX77")).people).toEqual([]);
    expect((await run("admin", "leaver")).people[0].detail).toMatch(/Left the firm/);
    expect((await run("staff", "leaver")).people).toEqual([]);
    // Reception finds people only.
    const r = await run("reception", "dlamini");
    expect([r.people.length, r.documents.length, r.requests.length]).toEqual([1, 0, 0]);
    await expect(run("staff", "d")).rejects.toThrow(/two letters/);
  });
});

describe("design doc 06: directory for everyone, departments in settings", () => {
  it("the directory shows who works here and nothing personal", async () => {
    const { directory } = await import("@/modules/people");
    const rows = await withFirm(firmId, tx => directory(tx, "2026-11-03"));
    const names = rows.map(r => r.name);
    expect(names).toEqual(expect.arrayContaining(["Zinhle Dlamini", "Kagiso Colleague", "Mpho Manager"]));
    expect(names).not.toContain("Lerato Leaver");            // has left
    expect(names).not.toContain("Rea Reception");            // calendar viewer account
    expect(Object.keys(rows[0]).sort()).toEqual(["department", "email", "id", "name", "reportsToId", "title"]);
    const { navFor } = await import("@/modules/permissions");
    expect(navFor({ role: "staff", isManager: false, onboardingComplete: true } as never)).toContain("Directory");
    expect(navFor({ role: "admin", isManager: false, onboardingComplete: true } as never)).not.toContain("Directory");
    expect(navFor({ role: "viewer", isManager: false, onboardingComplete: true } as never)).toEqual(["Team calendar", "Roster"]);
  });
  it("HR can add, rename and retire a department, but not one with people in it or a duplicate name", async () => {
    const { allDepartments, saveDepartment } = await import("@/modules/people");
    const list = () => withFirm(firmId, tx => allDepartments(tx));
    await saveDepartment(await ctxFor("admin"), { name: "Tax" });
    await expect(saveDepartment(await ctxFor("admin"), { name: "tax" })).rejects.toThrow(/already a department/);
    await expect(saveDepartment(await ctxFor("staff"), { name: "Mine" })).rejects.toThrow(/Not allowed/);
    const tax = (await list()).find(d => d.name === "Tax")!;
    await saveDepartment(await ctxFor("admin"), { id: tax.id, name: "Tax and Estates", isActive: true });
    await withFirm(firmId, tx => tx.update(schema.people).set({ departmentId: tax.id }).where(eq(schema.people.id, ids.staff)));
    await expect(saveDepartment(await ctxFor("admin"), { id: tax.id, name: "Tax and Estates", isActive: false })).rejects.toThrow(/1 person is still in Tax and Estates/);
    await withFirm(firmId, tx => tx.update(schema.people).set({ departmentId: null }).where(eq(schema.people.id, ids.staff)));
    await saveDepartment(await ctxFor("admin"), { id: tax.id, name: "Tax and Estates", isActive: false });
    expect((await list()).find(d => d.id === tax.id)).toMatchObject({ name: "Tax and Estates", isActive: false, people: 0 });
  });
});

describe("design doc 06 S15: HR sets which documents a new starter uploads", () => {
  it("adds, rewords and retires onboarding documents; the portal's own categories are out of reach", async () => {
    const { onboardingCategories, requiredDocuments, saveCategory } = await import("@/modules/documents");
    const list = () => withFirm(firmId, tx => onboardingCategories(tx));
    const required = async () => (await withFirm(firmId, tx => requiredDocuments(tx, { id: ids.staff, isAdmittedAttorney: false }))).map(r => r.label);
    expect((await list()).map(c => c.code)).not.toContain("RECEIPT");
    await expect(saveCategory(await ctxFor("staff"), { label: "Police clearance" })).rejects.toThrow(/Not allowed/);
    await saveCategory(await ctxFor("admin"), { label: "Police clearance", description: "Issued in the last six months" });
    await expect(saveCategory(await ctxFor("admin"), { label: "police clearance" })).rejects.toThrow(/already a document/);
    const added = (await list()).find(c => c.label === "Police clearance")!;
    expect(added).toMatchObject({ code: "POLICE_CLEARANCE", isRequired: true, appliesWhen: "all", documents: 0 });
    expect(await required()).toContain("Police clearance");
    // For admitted attorneys only: a staff member who is not admitted is no longer asked for it.
    await saveCategory(await ctxFor("admin"), { id: added.id, label: "Police clearance certificate", appliesWhen: "admitted", isRequired: true });
    expect(await required()).not.toContain("Police clearance certificate");
    // Retired: nobody is asked, and nothing is deleted.
    await saveCategory(await ctxFor("admin"), { id: added.id, label: "Police clearance certificate", isRequired: false });
    expect((await list()).find(c => c.id === added.id)).toMatchObject({ isRequired: false, label: "Police clearance certificate" });
    const receipt = await withFirm(firmId, async tx => (await tx.select().from(schema.documentCategories).where(eq(schema.documentCategories.code, "RECEIPT")))[0]);
    await expect(saveCategory(await ctxFor("admin"), { id: receipt.id, label: "Receipts", isRequired: true })).rejects.toThrow(/cannot be changed here/);
  });
});
