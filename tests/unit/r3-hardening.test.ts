// R3 hardening: confidential cases and their letters, offboarding, assets, reviews.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { closeDb, platformDb, schema, withFirm } from "@/lib/db";
import { ownerDb, provisionFirm, seedNationalHolidays } from "@/db/seed/provision";
import type { Ctx } from "@/modules/identity/actor";
import * as hr from "@/modules/hr";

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
    slug: `r3-${crypto.randomBytes(4).toString("hex")}`, legalName: "R3 Test", displayName: "R3 Test", hosts: [`r3-${crypto.randomUUID()}.test`],
    admin: { firstName: "Hr", lastName: "Admin", email: `hr-${crypto.randomUUID()}@r3.test` },
  });
  firmId = r.firm.id; ids.admin = r.adminId;
  await db.transaction(async tx => {
    await tx.execute(sql`select set_config('app.firm_id', ${firmId}, true)`);
    const mk = async (first: string, reportsToId: string | null, extra: Record<string, unknown> = {}) => (await tx.insert(schema.people).values({
      firmId, firstName: first, lastName: "T", workEmail: `${first.toLowerCase()}-${crypto.randomUUID()}@r3.test`, reportsToId,
      startDate: "2024-02-01", onboardingStatus: "complete", employmentStatus: "active", ...extra,
    }).returning())[0].id;
    ids.admin2 = await mk("Second", null, { role: "admin" });
    ids.manager = await mk("Manager", null, { role: "manager" });
    ids.staff = await mk("Staff", ids.manager, { isFeeEarner: true });
    ids.colleague = await mk("Colleague", ids.manager);
    ids.left = await mk("Left", ids.manager, { deactivatedAt: new Date(), employmentStatus: "offboarded" });
  });
  await end();
});
afterAll(async () => { await closeDb(); vi.useRealTimers(); });

describe("confidential cases (L1, L2)", () => {
  let caseId = "", letterId = "";
  it("only the named officers see a case, and officers must be HR administrators", async () => {
    await expect(hr.caseCommand(await ctxFor("admin"), { op: "open", personId: ids.staff, kind: "disciplinary", summary: "Late filing", officerIds: [ids.manager] })).rejects.toThrow(/active HR administrators/);
    await expect(hr.caseCommand(await ctxFor("admin"), { op: "open", personId: ids.admin, kind: "grievance", summary: "About me" })).rejects.toThrow(/another HR administrator/);
    caseId = (await hr.caseCommand(await ctxFor("admin"), { op: "open", personId: ids.staff, kind: "disciplinary", summary: "Late filing" }) as { id: string }).id;
    expect((await hr.listCases(await ctxFor("admin"))).map(c => c.id)).toContain(caseId);
    expect((await hr.listCases(await ctxFor("admin2"))).length).toBe(0);
    await expect(hr.caseCommand(await ctxFor("admin2"), { op: "note", id: caseId, text: "Peek" })).rejects.toThrow(/not found/);
    await expect(hr.listCases(await ctxFor("manager"))).rejects.toThrow(/Not allowed/);
  });
  it("a case letter is for the person and the officers; another HR administrator cannot find or open it", async () => {
    letterId = (await hr.caseCommand(await ctxFor("admin"), { op: "letter", id: caseId, template: "hearing_notice", extra: { when: "10 Nov" } }) as { letterId: string }).letterId;
    const titles = async (who: string) => (await hr.profile(await ctxFor(who), ids.staff)).letters.map(l => l.id);
    expect(await titles("admin")).toContain(letterId);
    expect(await titles("staff")).toContain(letterId);
    expect(await titles("admin2")).not.toContain(letterId);
    await hr.getLetter(await ctxFor("staff"), letterId);
    await expect(hr.getLetter(await ctxFor("admin2"), letterId)).rejects.toThrow(/Not allowed/);
    await expect(hr.getLetter(await ctxFor("manager"), letterId)).rejects.toThrow(/Not allowed/);
    await expect(hr.generateLetter(await ctxFor("admin2"), { personId: ids.staff, template: "outcome_letter" })).rejects.toThrow(/inside an HR case/);
    // The audit trail, which every HR administrator can read, does not say who the letter is about.
    const events = await withFirm(firmId, async tx => (await tx.select().from(schema.auditEvents)).filter(e => e.subjectId === letterId));
    expect(events.length).toBe(1);
    expect(JSON.stringify(events[0].diff)).not.toContain(ids.staff);
    // An ordinary letter stays visible to HR.
    const ordinary = await hr.generateLetter(await ctxFor("admin"), { personId: ids.staff, template: "employment_letter" });
    expect(await titles("admin2")).toContain(ordinary.id);
  });
  it("handing the case over removes the previous officer's access to the case and its letters", async () => {
    await hr.caseCommand(await ctxFor("admin"), { op: "reassign", id: caseId, officerIds: [ids.admin2] });
    expect((await hr.listCases(await ctxFor("admin"))).length).toBe(0);
    await expect(hr.getLetter(await ctxFor("admin"), letterId)).rejects.toThrow(/Not allowed/);
    await hr.getLetter(await ctxFor("admin2"), letterId);
  });
});

describe("offboarding (N1, N2, J2)", () => {
  let offId = "", assignmentId = "";
  const view = async (who: string) => withFirm(firmId, async tx => (await hr.listOffboardings(tx, await ctxFor(who))).find(o => o.id === offId));
  it("refuses impossible dates, people who have left and a second open offboarding", async () => {
    await hr.assetCommand(await ctxFor("admin"), { op: "create", tag: "LT-01", type: "laptop", description: "ThinkPad" });
    const asset = await withFirm(firmId, async tx => (await tx.select().from(schema.assets))[0]);
    await expect(hr.assetCommand(await ctxFor("admin"), { op: "assign", assetId: asset.id, personId: ids.left })).rejects.toThrow(/has left/);
    await hr.assetCommand(await ctxFor("admin"), { op: "assign", assetId: asset.id, personId: ids.staff });
    assignmentId = (await withFirm(firmId, async tx => (await tx.select().from(schema.assetAssignments))[0])).id;
    const base = { personId: ids.staff, type: "dismissal", noticeDate: "2026-11-02", lastWorkingDay: "2026-11-30" };
    await expect(hr.startOffboarding(await ctxFor("admin"), { ...base, lastWorkingDay: "2026-10-30" })).rejects.toThrow(/before the notice date/);
    await expect(hr.startOffboarding(await ctxFor("admin"), { ...base, personId: ids.left })).rejects.toThrow(/already left/);
    offId = (await hr.startOffboarding(await ctxFor("admin"), base)).id;
    await expect(hr.startOffboarding(await ctxFor("admin"), base)).rejects.toThrow(/already open/);
  });
  it("the leaver cannot mark their own equipment returned; HR can, and it updates the register", async () => {
    const key = `asset:${assignmentId}`;
    await expect(hr.offboardingCommand(await ctxFor("staff"), offId, { op: "check", key })).rejects.toThrow(/Not allowed/);
    const held = async () => withFirm(firmId, async tx => (await tx.select().from(schema.assetAssignments).where(eq(schema.assetAssignments.id, assignmentId)))[0].returnedAt);
    expect(await held()).toBeNull();
    await hr.offboardingCommand(await ctxFor("admin"), offId, { op: "check", key });
    expect(await held()).not.toBeNull();
    await expect(hr.assetCommand(await ctxFor("admin"), { op: "return", assignmentId })).rejects.toThrow(/already been returned/);
  });
  it("a colleague receiving a matter sees their handover but not why the person is leaving", async () => {
    await expect(hr.offboardingCommand(await ctxFor("manager"), offId, { op: "handover", matterRef: "LIT/1", toPersonId: ids.left })).rejects.toThrow(/staying with the firm/);
    await expect(hr.offboardingCommand(await ctxFor("manager"), offId, { op: "handover", matterRef: "LIT/1", toPersonId: ids.staff })).rejects.toThrow(/staying with the firm/);
    await hr.offboardingCommand(await ctxFor("manager"), offId, { op: "handover", matterRef: "LIT/1", toPersonId: ids.colleague });
    const c = (await view("colleague"))!;
    expect([c.type, c.noticeDate, c.checklist.length, c.limited]).toEqual(["", "", 0, true]);
    expect(c.handovers.map(h => h.matterRef)).toEqual(["LIT/1"]);
    expect((await view("manager"))!.type).toBe("dismissal");
    await expect(hr.offboardingCommand(await ctxFor("manager"), offId, { op: "sign_off" })).rejects.toThrow(/must be accepted/);
    await hr.offboardingCommand(await ctxFor("colleague"), offId, { op: "accept", index: c.handovers[0].index });
    await hr.offboardingCommand(await ctxFor("manager"), offId, { op: "sign_off" });
    expect((await view("admin"))!.signedOff).toBe(true);
  });
});

describe("performance reviews (H2)", () => {
  it("need a self-assessment, then feedback with a rating; the rating stays hidden until it is shared", async () => {
    const rv = await hr.startReview(await ctxFor("manager"), { personId: ids.colleague, kind: "annual" });
    await expect(hr.reviewAction(await ctxFor("colleague"), rv.id, { action: "submit_self" })).rejects.toThrow(/self-assessment/);
    await hr.reviewAction(await ctxFor("colleague"), rv.id, { action: "submit_self", selfAssessment: "A solid year." });
    await expect(hr.reviewAction(await ctxFor("manager"), rv.id, { action: "submit_feedback", managerFeedback: "Good." })).rejects.toThrow(/rating/);
    await expect(hr.reviewAction(await ctxFor("colleague"), rv.id, { action: "submit_feedback", managerFeedback: "I am great.", rating: 5 })).rejects.toThrow();
    await hr.reviewAction(await ctxFor("manager"), rv.id, { action: "submit_feedback", managerFeedback: "Good.", rating: 4 });
    const mine = await withFirm(firmId, async tx => (await hr.listReviews(tx, await ctxFor("colleague"))).find(r => r.id === rv.id)!);
    expect(mine.rating).toBe(4);
    const others = await withFirm(firmId, async tx => (await hr.listReviews(tx, await ctxFor("staff"))).map(r => r.id));
    expect(others).not.toContain(rv.id);
  });
});

describe("R3 completion: incapacity process (L4), obligations at offboarding (G5), goals carried forward (H3)", () => {
  it("an incapacity case carries the process steps; each is ticked with a note, and closing early needs a reason", async () => {
    const id = (await hr.caseCommand(await ctxFor("admin"), { op: "open", personId: ids.colleague, kind: "incapacity", summary: "Extended absence after surgery" }) as { id: string }).id;
    const get = async () => (await hr.listCases(await ctxFor("admin"))).find(c => c.id === id)!;
    expect((await get()).steps.map(s => s.key)).toEqual(["investigate", "heard", "alternatives", "support", "outcome"]);
    await expect(hr.caseCommand(await ctxFor("admin"), { op: "step", id, stepKey: "heard" })).rejects.toThrow(/what was done/);
    await hr.caseCommand(await ctxFor("admin"), { op: "step", id, stepKey: "heard", text: "Met on 4 Nov with a colleague present" });
    const c = await get();
    expect(c.steps.find(s => s.key === "heard")).toMatchObject({ done: true, note: "Met on 4 Nov with a colleague present", by: "Hr Admin" });
    expect(c.notes.at(-1)!.text).toMatch(/^Step done: Give the employee the opportunity to state their case/);
    await expect(hr.caseCommand(await ctxFor("admin2"), { op: "step", id, stepKey: "investigate", text: "x" })).rejects.toThrow(/not found/);   // not an officer
    await expect(hr.caseCommand(await ctxFor("admin"), { op: "close", id })).rejects.toThrow(/4 steps are not done/);
    await hr.caseCommand(await ctxFor("admin"), { op: "close", id, text: "Returned to work fully recovered" });
    expect((await get()).notes.at(-1)!.text).toMatch(/Closed with 4 steps outstanding: Returned to work/);
    await expect(hr.caseCommand(await ctxFor("admin"), { op: "step", id, stepKey: "investigate", text: "late" })).rejects.toThrow(/closed/);
    // Poor performance has its own steps; a grievance has none.
    const perf = (await hr.caseCommand(await ctxFor("admin"), { op: "open", personId: ids.colleague, kind: "performance", summary: "Missed deadlines" }) as { id: string }).id;
    const grievance = (await hr.caseCommand(await ctxFor("admin"), { op: "open", personId: ids.colleague, kind: "grievance", summary: "Complaint" }) as { id: string }).id;
    const all = await hr.listCases(await ctxFor("admin"));
    expect(all.find(c => c.id === perf)!.steps.map(s => s.key)).toEqual(["standard", "heard", "support", "time", "review", "alternatives", "outcome"]);
    expect(all.find(c => c.id === grievance)!.steps).toEqual([]);
    await hr.caseCommand(await ctxFor("admin"), { op: "close", id: grievance });
  });
  it("offboarding lists the restraint and confidentiality undertakings on record for HR to remind the leaver of", async () => {
    await hr.issueAgreement(await ctxFor("admin"), { personId: ids.manager, category: "restraint", title: "12 months, Gauteng", body: "The restraint undertaking text." });
    const { id } = await hr.startOffboarding(await ctxFor("admin"), { personId: ids.manager, type: "resignation", noticeDate: "2026-11-02", lastWorkingDay: "2026-11-30" });
    const o = await withFirm(firmId, async tx => (await hr.listOffboardings(tx, await ctxFor("admin"))).find(x => x.id === id)!);
    const item = o.checklist.find(c => c.key === "obligations")!;
    expect(item.owner).toBe("HR");
    expect(item.label).toMatch(/Remind Manager in writing of their continuing obligations: Restraint of trade: 12 months, Gauteng \(issued, not acknowledged\)/);
    // Someone with nothing on record still gets the step, worded as a check of the contract.
    const first = await withFirm(firmId, async tx => (await hr.listOffboardings(tx, await ctxFor("admin"))).find(x => x.personId === ids.staff)!);
    expect(first.checklist.find(c => c.key === "obligations")!.label).toMatch(/none are recorded in the portal/);
  });
  it("a new annual review starts from the goals agreed in the last one", async () => {
    const goals = [{ goal: "Lead two matters", measure: "By June", training: "Advocacy course" }];
    const first = await hr.startReview(await ctxFor("manager"), { personId: ids.colleague, kind: "annual", periodLabel: "2025 review", periodStart: "2025-01-01", periodEnd: "2025-12-31" });
    await hr.reviewAction(await ctxFor("colleague"), first.id, { action: "submit_self", selfAssessment: "Good year.", goals });
    const next = await hr.startReview(await ctxFor("manager"), { personId: ids.colleague, kind: "annual", periodLabel: "2027 review", periodStart: "2027-01-01", periodEnd: "2027-12-31" });
    const seen = await withFirm(firmId, async tx => (await hr.listReviews(tx, await ctxFor("colleague"))).find(r => r.id === next.id)!);
    expect(seen.goals).toEqual(goals);
  });
});
