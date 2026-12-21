// R2 build: leave liability (B12), record of time worked (B15), secretary pairing (C7) and cover on the calendar (C8).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { closeDb, platformDb, schema, withFirm } from "@/lib/db";
import { ownerDb, provisionFirm, seedNationalHolidays } from "@/db/seed/provision";
import type { Ctx } from "@/modules/identity/actor";
import * as hr from "@/modules/hr";
import { leaveLiability, timeRecord, updatePerson } from "@/modules/admin";
import { runImport } from "@/modules/imports";
import { calendar, decideLeave, requestLeave } from "@/modules/leave";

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
    slug: `rc-${crypto.randomBytes(4).toString("hex")}`, legalName: "RC Test", displayName: "RC Test", hosts: [`rc-${crypto.randomUUID()}.test`],
    admin: { firstName: "Hr", lastName: "Admin", email: `hr-${crypto.randomUUID()}@rc.test` },
  });
  firmId = r.firm.id; ids.admin = r.adminId;
  await db.transaction(async tx => {
    await tx.execute(sql`select set_config('app.firm_id', ${firmId}, true)`);
    const mk = async (first: string, reportsToId: string | null, extra: Record<string, unknown> = {}) => (await tx.insert(schema.people).values({
      firmId, firstName: first, lastName: "T", workEmail: `${first.toLowerCase()}-${crypto.randomUUID()}@rc.test`, reportsToId,
      startDate: "2024-02-01", onboardingStatus: "complete", employmentStatus: "active", ...extra,
    }).returning())[0].id;
    ids.manager = await mk("Manager", null, { role: "manager" });
    ids.attorney = await mk("Attorney", ids.manager, { employeeNo: "E1", isFeeEarner: true });
    ids.secretary = await mk("Secretary", ids.manager, { employeeNo: "E2" });
    ids.partTime = await mk("Parttime", ids.manager, { employeeNo: "E3", workPattern: [1, 2, 3] });
    ids.reception = await mk("Reception", ids.manager, { role: "viewer" });
    ids.future = await mk("Future", ids.manager, { employeeNo: "E9", startDate: "2027-01-04" });
  });
  await end();
  await runImport(await ctxFor("admin"), "balances", "employee_no,leave_code,as_at_date,available_days\nE1,ANN,2026-11-01,10\nE2,ANN,2026-11-01,4.5\nE3,ANN,2026-11-01,-2\n", true);
});
afterAll(async () => { await closeDb(); vi.useRealTimers(); });

describe("leave liability (B12)", () => {
  it("lists annual leave days owed per person on a date, with a total, for HR only", async () => {
    // Opening balances are as at 1 November; by 3 November nothing further has accrued, and nothing before it is added again.
    const r = await leaveLiability(await ctxFor("admin"), { asAt: "2026-11-03" });
    const by = Object.fromEntries(r.rows.map(x => [x.employeeNo, x]));
    expect([by.E1.owed, by.E2.owed]).toEqual([10, 4.5]);
    expect([by.E3.owed, by.E3.overdrawn]).toEqual([0, 2]);      // a negative balance is not a liability
    expect(by.E9).toBeUndefined();                                // not yet employed on that date
    expect(r.total).toBe(r.rows.reduce((s, x) => s + x.owed, 0));
    expect(r.csv.split("\n")[0]).toBe("employee_no,name,department,annual_leave_days_owed,days_overdrawn,cycle_ends");
    expect(r.csv).toMatch(/,Total,,/);
    // One completed month later, one month's accrual has been added (15 days a year).
    const dec = await leaveLiability(await ctxFor("admin"), { asAt: "2026-12-02" });
    expect(dec.rows.find(x => x.employeeNo === "E1")!.owed).toBe(11.25);
    await expect(leaveLiability(await ctxFor("manager"), { asAt: "2026-11-01" })).rejects.toThrow(/Not allowed/);
    await expect(leaveLiability(await ctxFor("admin"), { asAt: "2026-02-30" })).rejects.toThrow(/valid date/);
  });
});

describe("secretary pairing and cover (C7, C8)", () => {
  it("shows who covers an absent attorney and which secretary to call, on the calendar and the reception roster", async () => {
    await updatePerson(await ctxFor("admin"), ids.attorney, { worksWithId: ids.secretary });
    await expect(updatePerson(await ctxFor("admin"), ids.attorney, { worksWithId: ids.attorney })).rejects.toThrow(/themselves/);
    const req = await requestLeave(await ctxFor("attorney"), { type: "annual", start: "2026-11-16", end: "2026-11-18", coverPersonId: ids.partTime,
      coverItems: [{ matterRef: "LIT/7", itemType: "filing_deadline", due: "2026-11-17", notes: "Pleadings due" }] }, "http://x/");
    await decideLeave(await ctxFor("partTime"), req.id, "accept_cover");
    await decideLeave(await ctxFor("manager"), req.id, "approve");
    const entry = await withFirm(firmId, async tx => (await calendar(tx, "2026-11-01")).find(e => e.id === req.id)!);
    expect(entry).toMatchObject({ coveredBy: "Parttime T", worksWith: "Secretary T" });
    expect(JSON.stringify(entry)).not.toMatch(/annual|reason/i);   // still names and dates only
    const row = (await hr.roster(await ctxFor("reception"), "2026-11-16")).people.find(p => p.id === ids.attorney)!;
    expect(row.worksWith).toBe("Secretary T");
    expect((await hr.roster(await ctxFor("reception"), "2026-11-02")).people.find(p => p.id === ids.secretary)!.supports).toEqual(["Attorney T"]);
  });
});

describe("record of time worked (B15)", () => {
  it("derives a line per working day from pattern, holidays, leave and overtime", async () => {
    // 14–20 December 2026: Wednesday the 16th is a public holiday.
    const ot = await hr.createRequest(await ctxFor("secretary"), { kind: "overtime", hours: 3, dateFrom: "2026-12-19", details: {} });
    await hr.decideRequest(await ctxFor("manager"), ot.id, "approve");
    const r = await timeRecord(await ctxFor("admin"), { from: "2026-12-14", to: "2026-12-20" });
    const of = (no: string) => r.csv.trim().split("\n").slice(1).map(l => l.split(",")).filter(c => c[0] === no);
    const sec = of("E2");
    expect(sec.map(c => c[2])).toEqual(["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18", "2026-12-19"]);
    expect(sec.find(c => c[2] === "2026-12-16")![3]).toMatch(/Public holiday/);
    expect(sec.find(c => c[2] === "2026-12-19")!.slice(3)).toEqual(["Not a working day", "0", "3"]);
    expect(r.summary.find(s => s.employeeNo === "E2")).toMatchObject({ ordinaryHours: 32, overtimeHours: 3 });
    // A three-day-a-week person works Monday and Tuesday; Wednesday is the holiday.
    expect(r.summary.find(s => s.employeeNo === "E3")!.ordinaryHours).toBe(16);
    expect(r.summary.find(s => s.employeeNo === "E9")!.ordinaryHours).toBe(0);
    await expect(timeRecord(await ctxFor("manager"), { from: "2026-12-14", to: "2026-12-20" })).rejects.toThrow(/Not allowed/);
    await expect(timeRecord(await ctxFor("admin"), { from: "2026-01-01", to: "2026-12-31" })).rejects.toThrow(/three months/);
  });
});
