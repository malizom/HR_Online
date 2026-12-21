// R2 hardening: credentials and reminders, staff requests, policies and agreements, probation.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { closeDb, platformDb, schema, withFirm } from "@/lib/db";
import { ownerDb, provisionFirm, seedNationalHolidays } from "@/db/seed/provision";
import type { Ctx } from "@/modules/identity/actor";
import * as hr from "@/modules/hr";
import { acknowledge } from "@/modules/admin";
import { completeOnboarding } from "@/modules/onboarding";

vi.useFakeTimers({ toFake: ["Date"] });
vi.setSystemTime(new Date("2026-11-03T08:00:00+02:00"));

let firmId = "";
const ids: Record<string, string> = {};
async function ctxFor(who: string): Promise<Ctx> {
  const [firm] = await platformDb.select().from(schema.firms).where(eq(schema.firms.id, firmId));
  const person = await withFirm(firmId, async tx => (await tx.select().from(schema.people).where(eq(schema.people.id, ids[who])))[0]);
  return { firm, person, actor: { firmId, personId: person.id, kind: "person" }, isManager: who === "manager" };
}

beforeAll(async () => {
  const { db, end } = ownerDb();
  await seedNationalHolidays(db, [2026, 2027]);
  const r = await provisionFirm(db, {
    slug: `r2-${crypto.randomBytes(4).toString("hex")}`, legalName: "R2 Test", displayName: "R2 Test", hosts: [`r2-${crypto.randomUUID()}.test`],
    admin: { firstName: "Hr", lastName: "Admin", email: `hr-${crypto.randomUUID()}@r2.test` },
  });
  firmId = r.firm.id; ids.admin = r.adminId;
  await db.transaction(async tx => {
    await tx.execute(sql`select set_config('app.firm_id', ${firmId}, true)`);
    const mk = async (first: string, reportsToId: string | null, extra: Record<string, unknown> = {}) => (await tx.insert(schema.people).values({
      firmId, firstName: first, lastName: "T", workEmail: `${first.toLowerCase()}-${crypto.randomUUID()}@r2.test`, reportsToId,
      startDate: "2024-02-01", onboardingStatus: "complete", employmentStatus: "active", ...extra,
    }).returning())[0].id;
    ids.manager = await mk("Manager", null, { role: "manager" });
    ids.staff = await mk("Staff", ids.manager, { isAdmittedAttorney: true });
    ids.left = await mk("Left", ids.manager, { deactivatedAt: new Date(), employmentStatus: "offboarded" });
    ids.veteran = await mk("Veteran", ids.manager, { onboardingStatus: "in_review", startDate: "2019-03-01", jobTitle: "Associate" });
    ids.joiner = await mk("Joiner", ids.manager, { onboardingStatus: "in_review", startDate: "2026-10-01", jobTitle: "Associate" });
    // Both have every required document verified, so HR can complete their onboarding.
    const cats = (await tx.select().from(schema.documentCategories)).filter(c => c.isRequired && c.appliesWhen !== "admitted");
    for (const who of ["veteran", "joiner"]) for (const c of cats) await tx.insert(schema.documents).values({ firmId, personId: ids[who], categoryId: c.id, fileName: "x.pdf",
      mime: "application/pdf", sizeBytes: 10, blobPath: `${firmId}/x/${crypto.randomUUID()}`, sha256: "0".repeat(64), status: "verified", createdBy: ids[who] });
  });
  await end();
});
afterAll(async () => { await closeDb(); vi.useRealTimers(); });

describe("credential reminders (F2)", () => {
  it("fall at 90, 60, 30 and 7 days, then once lapsed", () => {
    const step = hr.credentialReminderStep;
    expect([120, 91].map(step)).toEqual([null, null]);
    expect([90, 61].map(step)).toEqual([90, 90]);
    expect([60, 31].map(step)).toEqual([60, 60]);
    expect([30, 8].map(step)).toEqual([30, 30]);
    expect([7, 3, 0].map(step)).toEqual([7, 7, 7]);
    expect(step(-1)).toBe(0);
  });
  it("the 7-day reminder is queued before expiry, for the person and HR, once", async () => {
    await hr.addCredential(await ctxFor("admin"), { personId: ids.staff, kind: "fidelity_fund", title: "FFC 2026", expiresOn: "2026-11-08" });
    await hr.credentialReminders(firmId, "2026-11-03");
    await hr.credentialReminders(firmId, "2026-11-04");
    const rows = await withFirm(firmId, async tx => (await tx.select().from(schema.notifications)).filter(n => n.templateKey === "credential.expiring"));
    expect(rows.map(n => n.recipientId).sort()).toEqual([ids.admin, ids.staff].sort());
    expect(rows.every(n => /:7:/.test(n.dedupeKey))).toBe(true);
  });
  it("counts only verified CPD and FICA training; refuses an expiry before the issue date", async () => {
    await hr.addCredential(await ctxFor("staff"), { kind: "cpd", title: "Ethics seminar", issuedOn: "2026-05-01", hours: 4 });
    await hr.addCredential(await ctxFor("staff"), { kind: "fica_training", title: "RMCP refresher", issuedOn: "2026-06-01" });
    let reg = await hr.credentialRegister(await ctxFor("admin"));
    expect(reg.cpd.find(c => c.personId === ids.staff)).toMatchObject({ hours: 0, unverifiedHours: 4 });
    expect(reg.fica.find(f => f.personId === ids.staff)).toMatchObject({ done: false, awaitingVerification: true });
    for (const c of reg.rows.filter(r => r.personId === ids.staff && !r.verified)) await hr.verifyCredential(await ctxFor("admin"), c.id);
    reg = await hr.credentialRegister(await ctxFor("admin"));
    expect(reg.cpd.find(c => c.personId === ids.staff)).toMatchObject({ hours: 4, unverifiedHours: 0 });
    expect(reg.fica.find(f => f.personId === ids.staff)!.done).toBe(true);
    await expect(hr.addCredential(await ctxFor("admin"), { personId: ids.staff, kind: "course", title: "Drafting course", issuedOn: "2026-05-01", expiresOn: "2026-04-01" })).rejects.toThrow(/before the issue date/);
    await expect(hr.verifyCredential(await ctxFor("admin"), crypto.randomUUID())).rejects.toThrow(/not found/);
    await expect(hr.addCredential(await ctxFor("staff"), { kind: "fidelity_fund", title: "Mine" })).rejects.toThrow(/HR records/);
  });
});

describe("staff requests (M1, E1)", () => {
  it("a manager sees the team's arrangement requests but not their requests to HR", async () => {
    const query = await hr.createRequest(await ctxFor("staff"), { kind: "hr_query", title: "A concern about my manager", details: { message: "Private" } });
    const wfh = await hr.createRequest(await ctxFor("staff"), { kind: "work_arrangement", dateFrom: "2026-11-10", details: { arrangement: "Remote" } });
    const seen = async (who: string) => withFirm(firmId, async tx => (await hr.listRequests(tx, await ctxFor(who))).map(r => r.id));
    expect(await seen("manager")).toContain(wfh.id);
    expect(await seen("manager")).not.toContain(query.id);
    expect(await seen("admin")).toEqual(expect.arrayContaining([query.id, wfh.id]));
    expect(await seen("staff")).toEqual(expect.arrayContaining([query.id, wfh.id]));
    const viaProfile = (await hr.profile(await ctxFor("manager"), ids.staff)).requests.map(r => r.id);
    expect(viaProfile).toContain(wfh.id);
    expect(viaProfile).not.toContain(query.id);
    await expect(hr.decideRequest(await ctxFor("manager"), query.id, "start")).rejects.toThrow();
  });
  it("refuses an end date before the start date", async () => {
    await expect(hr.createRequest(await ctxFor("staff"), { kind: "work_arrangement", dateFrom: "2026-11-12", dateTo: "2026-11-10", details: {} })).rejects.toThrow(/before the start/);
  });
});

describe("policies and agreements (G1–G3, U2)", () => {
  it("acknowledgement progress counts current staff only, and a new version asks everyone again", async () => {
    const v1 = await hr.publishPolicy(await ctxFor("admin"), { title: "Leave policy", body: "Version one of the policy text." });
    // Someone who has since left had acknowledged it.
    await withFirm(firmId, tx => tx.insert(schema.acknowledgements).values({ firmId, ackDocumentId: v1.id, personId: ids.left, documentSha256: v1.sha256, method: "click" }));
    await acknowledge(await ctxFor("staff"), v1.id, {});
    const view = async (who: string) => withFirm(firmId, async tx => (await hr.listPolicies(tx, await ctxFor(who))).find(p => p.title === "Leave policy")!);
    const a = await view("admin");
    expect(a.ackCount).toBe(1);
    expect(a.staffCount).toBe(2);   // manager and staff: not the leaver, and not people still onboarding
    const v2 = await hr.publishPolicy(await ctxFor("admin"), { title: "Leave policy", body: "Version two of the policy text." });
    expect(v2.version).toBe(2);
    expect((await view("staff")).acknowledgedAt).toBeNull();
    await expect(acknowledge(await ctxFor("staff"), v1.id, {})).rejects.toThrow(/not found/);
  });
  it("an agreement is for one person only and cannot be issued to someone who has left", async () => {
    const doc = await hr.issueAgreement(await ctxFor("admin"), { personId: ids.staff, category: "nda", title: "Client confidentiality", body: "The undertaking text goes here." });
    await expect(acknowledge(await ctxFor("manager"), doc.id, {})).rejects.toThrow(/not found/);
    await acknowledge(await ctxFor("staff"), doc.id, { typedName: "Staff T" });
    await expect(hr.issueAgreement(await ctxFor("admin"), { personId: ids.left, category: "nda", title: "Late", body: "The undertaking text goes here." })).rejects.toThrow(/has left/);
    await expect(hr.issueAgreement(await ctxFor("manager"), { personId: ids.staff, category: "nda", title: "No", body: "The undertaking text goes here." })).rejects.toThrow(/Not allowed/);
  });
});

describe("probation (H1)", () => {
  const probations = (who: string) => withFirm(firmId, async tx => tx.select().from(schema.reviews).where(and(eq(schema.reviews.personId, ids[who]), eq(schema.reviews.kind, "probation"))));
  it("starts for a new joiner at onboarding, not for long-serving staff brought in at go-live", async () => {
    await completeOnboarding(await ctxFor("admin"), ids.veteran);
    await completeOnboarding(await ctxFor("admin"), ids.joiner);
    expect((await probations("veteran")).length).toBe(0);
    const [p] = await probations("joiner");
    expect([p.periodStart, p.periodEnd]).toEqual(["2026-10-01", "2026-12-31"]);
    await expect(hr.startReview(await ctxFor("admin"), { personId: ids.joiner, kind: "probation" })).rejects.toThrow(/already has an open probation/);
  });
  it("an extension needs a reason and a later end date; only HR can end employment", async () => {
    const [p] = await probations("joiner");
    await expect(hr.reviewAction(await ctxFor("manager"), p.id, { action: "extend", comment: "More time needed" })).rejects.toThrow(/new probation end date/);
    await expect(hr.reviewAction(await ctxFor("manager"), p.id, { action: "extend", comment: "More time needed", until: "2026-12-01" })).rejects.toThrow(/after the current one/);
    await expect(hr.reviewAction(await ctxFor("manager"), p.id, { action: "terminate", comment: "No" })).rejects.toThrow();
    await hr.reviewAction(await ctxFor("manager"), p.id, { action: "extend", comment: "More time needed", until: "2027-01-31" });
    expect((await ctxFor("joiner")).person.probationEndDate).toBe("2027-01-31");
    expect((await probations("joiner"))[0].outcome).toMatch(/Extended to/);
  });
});
