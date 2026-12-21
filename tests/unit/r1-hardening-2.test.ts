// R1 hardening, round 2: email delivery, go-live imports, firm closures and export safety.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { closeDb, platformDb, schema, withFirm } from "@/lib/db";
import { ownerDb, provisionFirm, seedNationalHolidays } from "@/db/seed/provision";
import type { Ctx } from "@/modules/identity/actor";
import { csvCell, isRealDate } from "@/lib/csv";
import { parseCsv, runImport } from "@/modules/imports";
import { dispatchDue, enqueue } from "@/modules/notifications";
import { applyClosure, previewClosure } from "@/modules/settings";
import { balancesFor, requestLeave, todayIn } from "@/modules/leave";

const mail = vi.hoisted(() => ({ fail: false, sent: [] as string[] }));
vi.mock("@/lib/mail", () => ({ sendMail: vi.fn(async (_firm: unknown, m: { to: string }) => { if (mail.fail) throw new Error("Graph sendMail failed: 503"); mail.sent.push(m.to); return { providerMessageId: "x" }; }) }));

vi.useFakeTimers({ toFake: ["Date"] });
vi.setSystemTime(new Date("2026-11-03T08:00:00+02:00"));

let firmId = "";
const ids: Record<string, string> = {};
const firmRow = async () => (await platformDb.select().from(schema.firms).where(eq(schema.firms.id, firmId)))[0];
async function ctxFor(who: string): Promise<Ctx> {
  const person = await withFirm(firmId, async tx => (await tx.select().from(schema.people).where(eq(schema.people.id, ids[who])))[0]);
  return { firm: await firmRow(), person, actor: { firmId, personId: person.id, kind: "person" }, isManager: who === "manager" };
}

beforeAll(async () => {
  const { db, end } = ownerDb();
  await seedNationalHolidays(db, [2026, 2027]);
  const r = await provisionFirm(db, {
    slug: `h2-${crypto.randomBytes(4).toString("hex")}`, legalName: "H2 Test", displayName: "H2 Test", hosts: [`h2-${crypto.randomUUID()}.test`],
    admin: { firstName: "Hr", lastName: "Admin", email: `hr-${crypto.randomUUID()}@h2.test` },
  });
  firmId = r.firm.id; ids.admin = r.adminId;
  await db.transaction(async tx => {
    await tx.execute(sql`select set_config('app.firm_id', ${firmId}, true)`);
    const mk = async (first: string, reportsToId: string | null, extra: Record<string, unknown> = {}) => (await tx.insert(schema.people).values({
      firmId, firstName: first, lastName: "T", workEmail: `${first.toLowerCase()}-${crypto.randomUUID()}@h2.test`, reportsToId,
      startDate: "2024-02-01", onboardingStatus: "complete", employmentStatus: "active", ...extra,
    }).returning())[0].id;
    ids.manager = await mk("Manager", null, { role: "manager" });
    ids.staff = await mk("Staff", ids.manager, { employeeNo: "E100" });
    ids.other = await mk("Other", ids.manager, { employeeNo: "E101" });
    ids.left = await mk("Left", ids.manager, { deactivatedAt: new Date(), employmentStatus: "offboarded" });
  });
  await end();
});
afterAll(async () => { await closeDb(); vi.useRealTimers(); });

describe("email delivery", () => {
  const note = (key: string) => withFirm(firmId, async tx => (await tx.select().from(schema.notifications).where(eq(schema.notifications.dedupeKey, `${key}:email`)))[0]);
  const queue = (key: string, to: string) => withFirm(firmId, tx => enqueue(tx, { firmId, recipientId: ids[to], templateKey: "leave.cancelled", channels: ["email"],
    payload: { requester: "A", type: "annual", start: "1 Dec", end: "2 Dec" }, dedupeKey: key }));
  const dueNow = (key: string) => withFirm(firmId, tx => tx.update(schema.notifications).set({ sendAfter: sql`now() - interval '1 minute'` }).where(eq(schema.notifications.dedupeKey, `${key}:email`)));
  const drain = () => withFirm(firmId, tx => tx.update(schema.notifications).set({ status: "cancelled" }).where(eq(schema.notifications.status, "queued")));

  it("sends each message once even when two dispatchers run together", async () => {
    await drain(); mail.sent.length = 0;
    for (let i = 0; i < 6; i++) await queue(`once-${i}`, "staff");
    const firm = await firmRow();
    const [a, b] = await Promise.all([dispatchDue(firm), dispatchDue(firm)]);
    expect(a.sent + b.sent).toBe(6);
    expect(mail.sent.length).toBe(6);
  });
  it("retries a failed send and gives up only after five attempts", async () => {
    await drain(); await queue("retry", "staff");
    const firm = await firmRow();
    mail.fail = true;
    for (let attempt = 1; attempt <= 4; attempt++) {
      expect((await dispatchDue(firm)).retrying).toBe(1);
      const n = await note("retry");
      expect([n.status, n.attempts]).toEqual(["queued", attempt]);
      expect((await dispatchDue(firm)).retrying).toBe(0);   // waiting, not hammering
      await dueNow("retry");
    }
    expect((await dispatchDue(firm)).failed).toBe(1);
    expect((await note("retry")).status).toBe("failed");
    mail.fail = false;
  });
  it("delivers on a later attempt once the mail service recovers", async () => {
    await drain(); await queue("recover", "staff");
    const firm = await firmRow();
    mail.fail = true; await dispatchDue(firm); mail.fail = false;
    await dueNow("recover");
    expect((await dispatchDue(firm)).sent).toBe(1);
    expect((await note("recover")).status).toBe("sent");
  });
  it("does not email someone whose access has ended", async () => {
    await drain(); mail.sent.length = 0; await queue("gone", "left");
    expect(await dispatchDue(await firmRow())).toMatchObject({ sent: 0, cancelled: 1 });
    expect(mail.sent.length).toBe(0);
  });
});

describe("imports", () => {
  it("reads Excel's South African CSV: byte-order mark, semicolons, slashed dates, decimal commas", async () => {
    expect(parseCsv("\uFEFFfirst_name;last_name;work_email\r\nThandi;Nkosi;t@x.test\r\n")).toEqual([{ first_name: "Thandi", last_name: "Nkosi", work_email: "t@x.test" }]);
    expect(parseCsv('a,b\n"x, y",2\n')).toEqual([{ a: "x, y", b: "2" }]);
    const r = await runImport(await ctxFor("admin"), "balances", "\uFEFFemployee_no;leave_code;as_at_date;available_days\r\nE100;ANN;2026/11/01;12,5\r\n", true);
    expect(r).toMatchObject({ errors: [], applied: 1 });
    const c = await ctxFor("staff");
    const opening = await withFirm(firmId, async tx => (await tx.select().from(schema.leaveLedger).where(eq(schema.leaveLedger.personId, c.person.id))).filter(l => l.entryKind === "opening"));
    expect(opening.map(l => [Number(l.days), l.effectiveDate])).toEqual([[12.5, "2026-11-01"]]);
    // The stated balance is what the person has: accrual from before the date is not added on top, and accrual already
    // written by the nightly job is restated rather than counted twice.
    const annualNow = async (who: string) => { const p = (await ctxFor(who)).person; return withFirm(firmId, async tx => (await balancesFor(tx, p, todayIn())).find(b => b.code === "annual")!.available); };
    expect(await annualNow("staff")).toBe(12.5);
    const { accrueAll } = await import("@/modules/leave");
    await accrueAll(firmId, todayIn());
    expect(await annualNow("other")).toBeGreaterThan(8);          // accrued from the cycle start by the job
    await runImport(await ctxFor("admin"), "balances", "employee_no,leave_code,as_at_date,available_days\nE101,ANN,2026-11-02,6\n", true);
    expect(await annualNow("other")).toBe(6);
  });
  it("reports bad rows by number and applies nothing", async () => {
    const csv = ["employee_no,leave_code,as_at_date,available_days", "E101,ANN,2026-02-31,5", "E101,SICK,2026-11-01,", "E101,SICK,2026-11-01,3", "E999,ANN,2026-11-01,3", "E100,ANN,2026-11-01,4"].join("\n");
    const r = await runImport(await ctxFor("admin"), "balances", csv, true);
    expect(r.applied).toBeUndefined();
    const at = (row: number) => r.errors.filter(e => e.row === row).map(e => e.message).join(" | ");
    expect(at(2)).toMatch(/real date/);
    expect(at(3)).toMatch(/available_days/);
    expect(at(4)).toMatch(/second SICK/);
    expect(at(5)).toMatch(/not found/);
    expect(at(6)).toMatch(/already imported/);
    const c = await ctxFor("other");
    expect(await withFirm(firmId, async tx => (await tx.select().from(schema.leaveLedger).where(eq(schema.leaveLedger.personId, c.person.id))).filter(l => l.entryKind === "opening").length)).toBe(1);   // only the opening balance from the previous test: the rejected file added nothing
  });
  it("lets a second leave type be imported for the same date, and names a missing column", async () => {
    expect(await runImport(await ctxFor("admin"), "balances", "employee_no,leave_code,as_at_date,available_days\nE100,SICK,2026-11-01,20\n", true)).toMatchObject({ errors: [], applied: 1 });
    await expect(runImport(await ctxFor("admin"), "balances", "employee_no,leave_code,available_days\nE100,ANN,3\n", false)).rejects.toThrow(/missing the column as_at_date/);
    await expect(runImport(await ctxFor("staff"), "staff", "first_name,last_name,work_email\nA,B,a@b.test\n", false)).rejects.toThrow(/Not allowed/);
  });
});

describe("firm closures", () => {
  const annual = async (who: string) => { const c = await ctxFor(who); return withFirm(firmId, async tx => (await balancesFor(tx, c.person, todayIn())).find(b => b.code === "annual")!); };
  const shutdown = { name: "December shutdown", start: "2026-12-28", end: "2026-12-31", type: "annual" };
  it("does not deduct days a person has already booked as leave, and cannot be applied twice", async () => {
    // Staff has annual leave booked over the first two shutdown days.
    await requestLeave(await ctxFor("staff"), { type: "annual", start: "2026-12-28", end: "2026-12-29" }, "http://x/");
    const preview = await previewClosure(await ctxFor("admin"), shutdown) as { personId: string; days: number }[];
    expect(preview.find(p => p.personId === ids.staff)!.days).toBe(2);
    expect(preview.find(p => p.personId === ids.other)!.days).toBe(4);
    const before = { staff: await annual("staff"), other: await annual("other") };
    await applyClosure(await ctxFor("admin"), shutdown);
    const after = { staff: await annual("staff"), other: await annual("other") };
    expect(before.other.available - after.other.available).toBe(4);
    expect(before.staff.available - after.staff.available).toBe(2);
    await expect(applyClosure(await ctxFor("admin"), shutdown)).rejects.toThrow(/already covers/);
    await expect(applyClosure(await ctxFor("admin"), { ...shutdown, name: "Again", start: "2026-12-31", end: "2027-01-04" })).rejects.toThrow(/already covers/);
    expect((await annual("other")).available).toBe(after.other.available);
  });
  it("refuses impossible dates and non-HR users", async () => {
    await expect(previewClosure(await ctxFor("admin"), { ...shutdown, start: "2026-02-30", end: "2026-03-02" })).rejects.toThrow(/valid dates/);
    await expect(applyClosure(await ctxFor("manager"), { ...shutdown, start: "2027-06-01", end: "2027-06-02" })).rejects.toThrow(/Only HR/);
  });
});

describe("staff administration", () => {
  it("a person cannot change their own start date, title or attorney status once HR has their details", async () => {
    const { updateOwnProfile } = await import("@/modules/people");
    await expect(updateOwnProfile(await ctxFor("staff"), { name: "Staff T", title: "Partner", start: "2015-01-01", admitted: true })).rejects.toThrow(/with HR/);
    expect((await ctxFor("staff")).person.startDate).toBe("2024-02-01");
  });
  it("the only HR administrator cannot be demoted; with a second one it is allowed", async () => {
    const { updatePerson } = await import("@/modules/admin");
    await expect(updatePerson(await ctxFor("admin"), ids.admin, { role: "staff" })).rejects.toThrow(/only HR administrator/);
    await updatePerson(await ctxFor("admin"), ids.manager, { role: "admin" });
    await updatePerson(await ctxFor("admin"), ids.manager, { role: "manager" });
    expect((await ctxFor("admin")).person.role).toBe("admin");
  });
  it("invitations go once to imported staff who have not been invited, and only HR can send them", async () => {
    const { sendInvitations } = await import("@/modules/people");
    const r = await runImport(await ctxFor("admin"), "staff", "first_name;last_name;work_email;start_date\nNew;One;new.one@h2.test;2027/03/01\nNew;Two;new.two@h2.test;2027/03/01\n", true);
    expect(r).toMatchObject({ errors: [], applied: 2 });
    await expect(sendInvitations(await ctxFor("staff"), "http://x/")).rejects.toThrow(/Not allowed/);
    expect(await sendInvitations(await ctxFor("admin"), "http://x/")).toEqual({ invited: 2, alreadyInvited: 0 });
    expect(await sendInvitations(await ctxFor("admin"), "http://x/")).toEqual({ invited: 0, alreadyInvited: 2 });
    const invites = await withFirm(firmId, async tx => (await tx.select().from(schema.notifications)).filter(n => n.templateKey === "onboarding.invite"));
    expect(invites.length).toBe(2);
  });
});

describe("exports", () => {
  it("stop a spreadsheet from running a name as a formula, and leave numbers alone", () => {
    expect(csvCell("=HYPERLINK(\"http://x\")")).toBe("\"'=HYPERLINK(\"\"http://x\"\")\"");
    expect(csvCell("@cmd")).toBe("'@cmd");
    expect(csvCell("-5.00")).toBe("-5.00");
    expect(csvCell("Van der Merwe, J")).toBe("\"Van der Merwe, J\"");
    expect(isRealDate("2026-02-28") && !isRealDate("2026-02-30") && !isRealDate("2026-13-01")).toBe(true);
  });
});
