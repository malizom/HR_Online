// ADR-14: purge at the end of retention. The database functions are the last line of defence, so they are tested
// directly as well as through the nightly job.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import { Pool } from "pg";
import { eq, sql } from "drizzle-orm";
import { closeDb, platformDb, schema, withFirm } from "@/lib/db";
import { ownerDb, provisionFirm, seedNationalHolidays } from "@/db/seed/provision";
import { getBytes, putBytes } from "@/lib/storage";
import type { Ctx } from "@/modules/identity/actor";
import * as hr from "@/modules/hr";
import { accrueAll } from "@/modules/leave";
import { reactivatePerson, retentionReview } from "@/modules/admin";
import { purgeDue, setRetentionHold } from "@/modules/retention";

vi.mock("@/lib/mail", () => ({ sendMail: vi.fn(async () => ({ providerMessageId: "x" })) }));

let firmId = "", otherFirmId = "";
const ids: Record<string, string> = {};
const blobs: Record<string, string> = {};
const firmRow = async () => (await platformDb.select().from(schema.firms).where(eq(schema.firms.id, firmId)))[0];
async function ctxFor(who: string): Promise<Ctx> {
  const person = await withFirm(firmId, async tx => (await tx.select().from(schema.people).where(eq(schema.people.id, ids[who])))[0]);
  return { firm: await firmRow(), person, actor: { firmId, personId: person.id, kind: "person" }, isManager: who === "manager" };
}
const person = (who: string) => withFirm(firmId, async tx => (await tx.select().from(schema.people).where(eq(schema.people.id, ids[who])))[0]);
const count = (table: string, col: string, who: string) => withFirm(firmId, async tx =>
  Number(((await tx.execute(sql`select count(*)::int as n from ${sql.identifier(table)} where ${sql.identifier(col)} = ${ids[who]}::uuid`)).rows[0] as { n: number }).n));
// drizzle wraps a database error in "Failed query"; the function's own reason is the cause.
const purgeFn = (who: string, cls: string, firm = firmId) => withFirm(firm, tx => tx.execute(sql`select pp_purge_person(${ids[who]}::uuid, ${cls}) as r`))
  .catch(e => { throw new Error(String(e?.cause?.message ?? e?.message)); });
/** Thirty days pass: the notices HR has been sent become old enough for the purge to go ahead. */
async function thirtyDaysLater() {
  const { db, end } = ownerDb();
  await db.execute(sql`update audit_events set at = at - interval '31 days' where firm_id = ${firmId}::uuid and action = 'retention.notice'`);
  await end();
}
const leave = (who: string, lastWorkingDay: string) => withFirm(firmId, tx => tx.update(schema.people)
  .set({ deactivatedAt: new Date(`${lastWorkingDay}T16:00:00Z`), lastWorkingDay, employmentStatus: "offboarded" }).where(eq(schema.people.id, ids[who])));

/** Gives a person one of each kind of record that matters: a document with a stored file, a contact, leave, a claim with a receipt, tax details. */
async function fill(who: string) {
  const doc = async (category: string) => {
    const blobPath = `${ids[who]}/${crypto.randomUUID()}.pdf`;
    await putBytes(firmId, blobPath, Buffer.from("%PDF-1.4 test"), "application/pdf");
    return withFirm(firmId, async tx => {
      const [cat] = await tx.select().from(schema.documentCategories).where(eq(schema.documentCategories.code, category));
      const [d] = await tx.insert(schema.documents).values({ firmId, personId: ids[who], categoryId: cat.id, fileName: "file.pdf", mime: "application/pdf", sizeBytes: 10,
        blobPath, sha256: "0".repeat(64), createdBy: ids[who] }).returning();
      return d;
    });
  };
  const idDoc = await doc("ID"), receipt = await doc("RECEIPT");
  blobs[`${who}:id`] = idDoc.blobPath; blobs[`${who}:receipt`] = receipt.blobPath;
  await withFirm(firmId, async tx => {
    await tx.insert(schema.emergencyContacts).values({ firmId, personId: ids[who], name: "Next Of Kin", relationship: "Spouse", phone: "0820000000" });
    await tx.insert(schema.personSensitive).values({ firmId, personId: ids[who], bankName: "Test Bank", taxNumberEnc: Buffer.from("tax"), nationality: "South African", addressEnc: Buffer.from("addr") });
  });
  const claim = await hr.createRequest(await ctxFor(who), { kind: "expense", amount: "100.00", dateFrom: "2019-03-01", details: {} });
  await hr.attachReceipt(await ctxFor(who), claim.id, receipt.id);
  await hr.decideRequest(await ctxFor("manager"), claim.id, "approve");
  await hr.createRequest(await ctxFor(who), { kind: "employment_letter", details: { purpose: "Bank" } });
  await hr.addCredential(await ctxFor("admin"), { personId: ids[who], kind: "course", title: "Drafting" });
}

beforeAll(async () => {
  const { db, end } = ownerDb();
  await seedNationalHolidays(db, [2026, 2027]);
  const mkFirm = (tag: string) => provisionFirm(db, {
    slug: `${tag}-${crypto.randomBytes(4).toString("hex")}`, legalName: "Purge Test", displayName: "Purge Test", hosts: [`${tag}-${crypto.randomUUID()}.test`],
    admin: { firstName: "Hr", lastName: "Admin", email: `hr-${crypto.randomUUID()}@purge.test` },
  });
  const r = await mkFirm("pg"); firmId = r.firm.id; ids.admin = r.adminId;
  otherFirmId = (await mkFirm("pgo")).firm.id;
  await db.transaction(async tx => {
    await tx.execute(sql`select set_config('app.firm_id', ${firmId}, true)`);
    const mk = async (first: string, reportsToId: string | null, extra: Record<string, unknown> = {}) => (await tx.insert(schema.people).values({
      firmId, firstName: first, lastName: "Leaver", workEmail: `${first.toLowerCase()}-${crypto.randomUUID()}@purge.test`, reportsToId, employeeNo: `E-${first}`, phone: "0110000000",
      startDate: "2015-02-01", onboardingStatus: "complete", employmentStatus: "active", ...extra,
    }).returning())[0].id;
    ids.manager = await mk("Manager", null, { role: "manager" });
    for (const who of ["gone", "three", "soon", "held", "cased", "recent", "current"]) ids[who] = await mk(who[0].toUpperCase() + who.slice(1), ids.manager);
  });
  await end();
  for (const who of ["gone", "three", "held"]) await fill(who);
  await accrueAll(firmId, "2026-11-03");          // leave ledger rows for everyone, while they are still employed
  await leave("gone", "2019-06-30");              // both periods ended
  await leave("three", "2023-01-31");             // employment period (3 years) ended, payroll (5 years) not
  await leave("soon", "2024-01-15");              // employment period ends 15 Jan 2027
  await leave("held", "2019-06-30");
  await leave("cased", "2019-06-30");
  await leave("recent", "2026-09-30");
  await withFirm(firmId, tx => tx.insert(schema.hrCases).values({ firmId, caseNo: "C-1", personId: ids.cased, kind: "grievance", summary: "Open matter", officerIds: [ids.admin] }));
});
afterAll(async () => { await closeDb(); });

describe("the purge function refuses anything outside the rules, whoever asks", () => {
  it("refuses a current employee, a leaver inside the period, a hold, an open case, another firm and an unknown class", async () => {
    await expect(purgeFn("current", "employment_record")).rejects.toThrow(/has not left/);
    await expect(purgeFn("recent", "employment_record")).rejects.toThrow(/retention period has not ended/);
    await expect(purgeFn("three", "payroll_related")).rejects.toThrow(/retention period has not ended/);
    await expect(purgeFn("cased", "employment_record")).rejects.toThrow(/open HR case/);
    await expect(purgeFn("gone", "employment_record", otherFirmId)).rejects.toThrow(/not found in this firm/);
    await expect(purgeFn("gone", "everything")).rejects.toThrow(/unknown record class/);
    await expect(purgeFn("gone", "employment_record")).rejects.toThrow(/30 days' notice/);   // period ended, but HR has not been told
    await setRetentionHold(await ctxFor("admin"), { personId: ids.held, reason: "CCMA referral pending" });
    await expect(purgeFn("held", "employment_record")).rejects.toThrow(/on hold/);
  });
  it("applies the legal minimum even if the settings table says less", async () => {
    const { db, end } = ownerDb();
    await db.execute(sql`insert into retention_policies (firm_id, retention_class, years, basis) values (${firmId}::uuid, 'payroll_related', 1, 'after_last_entry')
      on conflict (firm_id, retention_class) do update set years = 1`);
    await expect(purgeFn("three", "payroll_related")).rejects.toThrow(/retention period has not ended/);
    await db.execute(sql`delete from retention_policies where firm_id = ${firmId}::uuid`);
    await end();
  });
  it("the app role may run the functions but still cannot delete, and nobody else may run them", async () => {
    const c = new Pool({ connectionString: process.env.MIGRATION_DATABASE_URL });
    const priv = async (role: string, fn: string) => (await c.query(`select has_function_privilege($1, $2, 'EXECUTE') as ok`, [role, fn])).rows[0].ok;
    expect(await priv("pp_app", "pp_purge_person(uuid, text)")).toBe(true);
    expect(await priv("pp_app", "pp_purge_audit()")).toBe(true);
    expect(await priv("public", "pp_purge_person(uuid, text)")).toBe(false);
    expect(await priv("public", "pp_purge_audit()")).toBe(false);
    const del = await c.query(`select table_name from information_schema.role_table_grants where grantee = 'pp_app' and privilege_type = 'DELETE'`);
    expect(del.rows).toEqual([]);
    await expect(withFirm(firmId, tx => tx.execute(sql`delete from emergency_contacts`))).rejects.toThrow();
    await c.end();
  });
  it("covers every table that holds a person's records", async () => {
    const c = new Pool({ connectionString: process.env.MIGRATION_DATABASE_URL });
    const src = (await c.query(`select pg_get_functiondef('pp_purge_person(uuid, text)'::regprocedure) as s`)).rows[0].s as string;
    const { rows } = await c.query(`select distinct table_name from information_schema.columns where table_schema = 'public'
      and column_name in ('person_id', 'requester_id', 'recipient_id', 'delegator_id') order by 1`);
    const missing = rows.map(r => r.table_name as string).filter(t => !new RegExp(`\\b${t}\\b`).test(src));
    // A new table with a person column must be added to pp_purge_person (or the person's records outlive their retention period).
    expect(missing).toEqual([]);
    await c.end();
  });
});

describe("the nightly job", () => {
  it("warns HR 30 days ahead, purges what is due, skips holds and open cases, and leaves everyone else alone", async () => {
    // First night: HR is told; nothing is removed, even though "gone" has been past both periods for years.
    expect(await purgeDue(firmId, "2026-12-20")).toMatchObject({ purged: 0, noticed: 4 });   // gone ×2, three, soon
    expect((await person("gone")).firstName).toBe("Gone");
    expect(await purgeDue(firmId, "2026-12-21")).toMatchObject({ purged: 0, noticed: 0 });   // still inside the 30 days
    await thirtyDaysLater();
    const stats = await purgeDue(firmId, "2026-12-20");
    expect(stats).toMatchObject({ purged: 3, noticed: 0 });     // gone: both classes; three: employment only; soon: not due yet
    expect(stats.held).toBe(4);                                 // held and cased, two classes each

    // gone: nothing left, the row is a tombstone, the stored files are removed.
    for (const [t, col] of [["documents", "person_id"], ["emergency_contacts", "person_id"], ["leave_ledger", "person_id"], ["hr_requests", "person_id"],
      ["credentials", "person_id"], ["person_sensitive", "person_id"], ["notifications", "recipient_id"]] as const) expect([t, await count(t, col, "gone")]).toEqual([t, 0]);
    const gone = await person("gone");
    expect([gone.firstName, gone.lastName, gone.employeeNo, gone.phone, gone.jobTitle]).toEqual(["Former", "employee", null, null, null]);
    expect(gone.workEmail).toBe(`purged-${ids.gone}@purged.invalid`);
    await expect(getBytes(firmId, blobs["gone:id"])).rejects.toThrow();
    await expect(getBytes(firmId, blobs["gone:receipt"])).rejects.toThrow();

    // three: employment records gone; the claim, its receipt and the tax details stay for the payroll period.
    expect(await count("emergency_contacts", "person_id", "three")).toBe(0);
    expect(await count("leave_ledger", "person_id", "three")).toBe(0);
    expect(await count("credentials", "person_id", "three")).toBe(0);
    expect(await count("hr_requests", "person_id", "three")).toBe(1);
    expect(await count("documents", "person_id", "three")).toBe(1);
    await expect(getBytes(firmId, blobs["three:id"])).rejects.toThrow();
    expect((await getBytes(firmId, blobs["three:receipt"])).length).toBeGreaterThan(0);
    const three = await person("three");
    expect([three.firstName, three.employeeNo, three.phone, !!three.employmentPurgedAt, three.payrollPurgedAt]).toEqual(["Three", "E-Three", null, true, null]);
    const sens = await withFirm(firmId, async tx => (await tx.select().from(schema.personSensitive).where(eq(schema.personSensitive.personId, ids.three)))[0]);
    expect([sens.bankName, sens.nationality, sens.addressEnc, !!sens.taxNumberEnc]).toEqual(["Test Bank", null, null, true]);

    // Untouched: on hold, open case, inside the period, still employed.
    for (const who of ["held", "cased", "soon", "recent", "current"]) expect([who, (await person(who)).employmentPurgedAt]).toEqual([who, null]);
    expect(await count("documents", "person_id", "held")).toBe(2);
    expect(await count("leave_ledger", "person_id", "current")).toBeGreaterThan(0);
    // The manager who approved the purged claims is unaffected.
    expect((await person("manager")).firstName).toBe("Manager");
  });
  it("records the purge with counts and no personal information, and tells HR", async () => {
    const events = await withFirm(firmId, tx => tx.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, "retention.purge")));
    expect(events.length).toBe(3);
    const text = JSON.stringify(events);
    expect(text).not.toMatch(/Gone|Leaver|purge\.test|Test Bank|0820000000/);
    expect(events.find(e => e.subjectId === ids.gone && (e.diff as Record<string, unknown>).class === "employment_record")!.diff).toMatchObject({ documents: 1, credentials: 1, files: 1 });
    const mail = await withFirm(firmId, tx => tx.select().from(schema.notifications).where(eq(schema.notifications.recipientId, ids.admin)));
    expect(mail.filter(m => m.templateKey === "retention.purged").length).toBe(3);
    expect(mail.filter(m => m.templateKey === "retention.notice").map(m => (m.payload as Record<string, string>).person).sort()).toEqual(["Gone Leaver", "Gone Leaver", "Soon Leaver", "Three Leaver"]);
    expect(mail.find(m => m.templateKey === "retention.notice" && (m.payload as Record<string, string>).person === "Soon Leaver")!.payload).toMatchObject({ date: "Tue 19 Jan 2027" });   // 30 days from the notice, which is later than the due date
    expect(mail.find(m => m.templateKey === "retention.notice" && (m.payload as Record<string, string>).person === "Three Leaver")!.payload).toMatchObject({ date: "Tue 19 Jan 2027" });
  });
  it("running it again does nothing more, and sends no second notice", async () => {
    expect(await purgeDue(firmId, "2026-12-20")).toMatchObject({ purged: 0 });
    const mail = await withFirm(firmId, tx => tx.select().from(schema.notifications).where(eq(schema.notifications.recipientId, ids.admin)));
    expect(mail.filter(m => m.templateKey === "retention.notice").length).toBe(4);
    expect(mail.filter(m => m.templateKey === "retention.purged").length).toBe(3);
  });
  it("lifting a hold lets the purge run; holds are HR's alone and only for people who have left", async () => {
    await expect(setRetentionHold(await ctxFor("manager"), { personId: ids.held })).rejects.toThrow(/Not allowed/);
    await expect(setRetentionHold(await ctxFor("admin"), { personId: ids.current, reason: "Keep these please" })).rejects.toThrow(/someone who has left/);
    await expect(setRetentionHold(await ctxFor("admin"), { personId: ids.held, reason: "x" })).rejects.toThrow(/Say why/);
    const review = await retentionReview(await ctxFor("admin"));
    expect(review.rows.find(r => r.personId === ids.held)).toMatchObject({ hold: "CCMA referral pending", employmentPurged: false });
    expect(review.rows.find(r => r.personId === ids.gone)).toMatchObject({ employmentPurged: true, payrollPurged: true });
    expect(review.rows.find(r => r.personId === ids.cased)).toMatchObject({ openCase: true });
    await setRetentionHold(await ctxFor("admin"), { personId: ids.held });
    expect(await purgeDue(firmId, "2026-12-20")).toMatchObject({ purged: 0, noticed: 2 });   // the 30 days start when the hold is lifted
    await thirtyDaysLater();
    expect(await purgeDue(firmId, "2026-12-20")).toMatchObject({ purged: 2 });
    expect((await person("held")).firstName).toBe("Former");
    await expect(setRetentionHold(await ctxFor("admin"), { personId: ids.held, reason: "Too late now" })).rejects.toThrow(/already been purged/);
    await expect(reactivatePerson(await ctxFor("admin"), ids.held)).rejects.toThrow(/Add them as a new staff member/);
    const audit = await withFirm(firmId, tx => tx.select().from(schema.auditEvents).where(eq(schema.auditEvents.subjectId, ids.held)));
    expect(JSON.stringify(audit.filter(a => a.action.startsWith("retention.h") || a.action === "retention.release"))).not.toMatch(/CCMA/);
  });
  it("purges audit, access and sign-in records older than the audit period, but keeps the record of purges", async () => {
    const { db, end } = ownerDb();
    await db.execute(sql`insert into audit_events (firm_id, actor_kind, action, subject_type, at) values
      (${firmId}::uuid, 'system', 'old.event', 'firm', now() - interval '6 years'),
      (${firmId}::uuid, 'system', 'retention.purge', 'person', now() - interval '6 years'),
      (${firmId}::uuid, 'system', 'recent.event', 'firm', now() - interval '4 years')`);
    await end();
    const stats = await purgeDue(firmId, "2026-12-20");
    expect(stats.audit).toMatchObject({ audit_events: 1 });
    const left = (await withFirm(firmId, tx => tx.select({ a: schema.auditEvents.action }).from(schema.auditEvents))).map(r => r.a);
    expect(left).not.toContain("old.event");
    expect(left).toContain("recent.event");
    expect(left.filter(a => a === "retention.purge").length).toBe(6);
  });
});
